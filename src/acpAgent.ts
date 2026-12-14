import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as acp from '@agentclientprotocol/sdk';
import { httpError } from './rbac.js';
import { resolveCodexExecutable } from './codexExecutable.js';
import { agentAuthenticationMessage } from '../shared/agentAuthentication.js';
import { codexProviderError } from './agentExecutionError.js';
import { boundedOutput } from './executionOutput.js';
import { agentDisplayName } from '../shared/agentLabels.js';
import { isAdditionalAcpAgent } from '../shared/acpAgents.js';
import { resolveAcpLaunch } from './acpConfig.js';
import type { AgentProject, Execution, ExecutionStatus, PromptImageReference } from '../shared/taskTypes.js';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Environment } from './issueSources/types.js';
export { configuredAcpAgents, resolveAcpLaunch } from './acpConfig.js';

type Launch = { command: string; args: string[] };
type ErrorLike = Error & { code?: string };
interface RunnerJob {
  id: string; status?: string; agent?: string; agentLabel?: string; protocol?: string; projectId?: string;
  title?: string; cwd?: string; prompt?: string; resumeSessionId?: string; sessionId?: string | null;
  model?: string | null; reasoningEffort?: string | null; conversationId?: string; collaborationId?: string; output?: string;
  contextEvents?: unknown[]; request?: unknown; desktopOpened?: boolean; desktopMessage?: string; updatedAt?: string;
  promptImages?: PromptImageReference[]; contextMarkdownPath?: string;
  [key: string]: unknown;
}
type RunnerProject = Partial<AgentProject> & { id: string };
type SelectOption = Extract<acp.SessionConfigOption, { type: 'select' }>;
type Catalog = { models: Array<{ id: string; name: string; description: string; reasoningEfforts?: Catalog['reasoningEfforts']; defaultReasoningEffort?: string }>; defaultModel: string; reasoningEfforts: Array<{ id: string; name: string; description: string }>; defaultReasoningEffort: string };
interface PendingPermission { params: acp.RequestPermissionRequest; resolve: (value: acp.RequestPermissionResponse) => void }
interface RunnerInput { decision?: string }
interface RunnerLike {
  projects?(root: string): Promise<RunnerProject[]>;
  start?(job: RunnerJob): Promise<unknown> | unknown;
  respond?(id: string, input: RunnerInput): Promise<unknown>;
  stop?(id: string): Promise<unknown>;
  reconcile?(job: RunnerJob): Promise<unknown>;
  close(): void | Promise<void>;
}
interface ConnectionLike extends EventEmitter {
  closed: boolean; promptStarted: boolean; sessionId?: string | null;
  initialize(timeoutMs?: number): Promise<unknown>;
  newSession(cwd: string): Promise<acp.NewSessionResponse>;
  loadSession(sessionId: string, cwd: string): Promise<acp.NewSessionResponse>;
  configure(session: acp.NewSessionResponse, modelId?: string | null, reasoningEffort?: string | null): Promise<acp.SessionConfigOption[]>;
  catalog(session: acp.NewSessionResponse): Promise<Catalog>;
  closeSession(): Promise<void>;
  preparePrompt?(text: string, images?: PromptImageReference[], markdownPath?: string): Promise<() => Promise<acp.PromptResponse>>;
  prompt(text: string, images?: PromptImageReference[], markdownPath?: string): Promise<acp.PromptResponse>;
  capabilities?: acp.AgentCapabilities;
  supportsImages?(): boolean;
  respond(decision: string): void;
  cancel(): Promise<void>;
  close(): void;
}

const asError = (error: unknown): ErrorLike => error instanceof Error ? error as ErrorLike : new Error(String(error));
const authenticationRequired = (error: unknown) => error instanceof acp.RequestError && error.code === -32000 || error instanceof Error && /^Authentication required(?:\s*[:：].*)?$/is.test(error.message.trim());
const canRestore = (capabilities?: acp.AgentCapabilities) => Boolean(capabilities?.loadSession || capabilities?.sessionCapabilities?.resume);

function childEnvironment(agent: string, environment: Environment): Environment {
  const result = { ...environment };
  // The official Codex adapter otherwise starts conservatively in read-only mode.
  if (agent === 'codex' && !result.INITIAL_AGENT_MODE) result.INITIAL_AGENT_MODE = 'agent';
  if (agent === 'codex' && !result.CODEX_PATH) result.CODEX_PATH = resolveCodexExecutable({ environment });
  return result;
}

function textFromUpdate(update: acp.SessionUpdate) {
  return update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text'
    ? String(update.content.text || '') : '';
}

function isSelectOption(option: acp.SessionConfigOption | undefined): option is SelectOption { return option?.type === 'select'; }

function flatOptions(option: acp.SessionConfigOption | undefined): acp.SessionConfigSelectOption[] {
  if (!isSelectOption(option)) return [];
  return (option.options || []).flatMap((item) => 'options' in item && Array.isArray(item.options) ? item.options : [item as acp.SessionConfigSelectOption]);
}

function configurationCatalog(configOptions: acp.SessionConfigOption[] = []): Catalog {
  const model = configOptions.find((option) => option.type === 'select' && (option.category === 'model' || option.id === 'model'));
  const effort = configOptions.find((option) => option.type === 'select' && (option.category === 'thought_level' || ['reasoning_effort', 'effort'].includes(option.id)));
  return {
    models: flatOptions(model).map((item) => ({ id: item.value, name: item.name, description: item.description || '' })),
    defaultModel: isSelectOption(model) ? model.currentValue : '',
    reasoningEfforts: flatOptions(effort).map((item) => ({ id: item.value, name: item.name, description: item.description || '' })),
    defaultReasoningEffort: isSelectOption(effort) ? effort.currentValue : ''
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); }
    );
  });
}

export class AcpAgentConnection extends EventEmitter {
  agent: string; launch: Launch; environment: Environment; child: ChildProcessWithoutNullStreams;
  connection?: acp.ClientConnection; context?: acp.ClientContext;
  capabilities: acp.AgentCapabilities = {};
  sessionId: string | null = null; closed = false; promptStarted = false;
  pendingPermission: PendingPermission | null = null; processFailure: Error | null = null;

  constructor({ agent, launch, cwd, environment = process.env, spawnProcess = spawn }: { agent: string; launch: Launch; cwd?: string; environment?: Environment; spawnProcess?: typeof spawn }) {
    super();
    this.agent = agent; this.launch = launch; this.environment = environment;
    // Some CLIs read .env before session/new. Start them in the authorized
    // workspace, keeping relative executable paths anchored to the launcher.
    const workspace = isAdditionalAcpAgent(agent) ? cwd : undefined;
    const command = workspace && path.basename(launch.command) !== launch.command ? path.resolve(launch.command) : launch.command;
    this.child = spawnProcess(command, launch.args, {
      cwd: workspace, env: childEnvironment(agent, environment), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
    }) as ChildProcessWithoutNullStreams;
    this.child.stderr.on('data', (chunk: Buffer) => this.emit('diagnostic', chunk.toString()));
    this.child.on('error', (error) => { this.processFailure = error; this.emit('processFailure', error); });
    this.child.on('exit', (code, signal) => {
      if (!this.closed) {
        const error = Object.assign(new Error('ACP Agent 连接已关闭'), { code, signal });
        this.closed = true; this.processFailure = error; this.emit('processFailure', error); this.emit('disconnected', error);
      }
    });
  }

  processFailurePromise() {
    if (this.processFailure) return Promise.reject(this.processFailure);
    return new Promise((_, reject) => this.once('processFailure', reject));
  }

  async initialize(timeoutMs = 10000) {
    const stream = acp.ndJsonStream(
      Writable.toWeb(this.child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>
    );
    const app = acp.client({ name: 'bugflow-workbench' })
      .onNotification(acp.methods.client.session.update, (ctx) => {
        this.emit('update', ctx.params);
      })
      .onRequest(acp.methods.client.session.requestPermission, (ctx): Promise<acp.RequestPermissionResponse> => this.permission(ctx.params));
    this.connection = app.connect(stream);
    this.context = this.connection.agent;
    const request = this.context.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { session: { configOptions: {} } },
      clientInfo: { name: 'bugflow-workbench', title: 'Agent 任务工作台', version: '0.4.0' }
    });
    const result = await withTimeout(Promise.race([request, this.processFailurePromise()]), timeoutMs, 'ACP initialize 响应超时') as acp.InitializeResponse;
    if (result.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error(`ACP 协议版本不兼容：${result.protocolVersion}`);
    this.capabilities = result.agentCapabilities || {};
    return result;
  }

  async loadSession(sessionId: string, cwd: string) {
    if (!canRestore(this.capabilities)) throw httpError(409, '当前 Agent 不支持恢复已关闭的会话，请用其他 Agent 新开会话继续');
    // Choose once, before sending. A failed restoration must never start a new session.
    const method = this.capabilities.loadSession ? acp.methods.agent.session.load : acp.methods.agent.session.resume;
    const result = await this.context!.request(method, { sessionId, cwd: await realpath(cwd), mcpServers: [] });
    this.sessionId = sessionId;
    return { ...result, sessionId };
  }

  async newSession(cwd: string, timeoutMs = 15000) {
    const result = await withTimeout(this.context!.request(acp.methods.agent.session.new, {
      cwd: await realpath(cwd), mcpServers: []
    }), timeoutMs, 'ACP session/new 响应超时') as acp.NewSessionResponse;
    this.sessionId = result.sessionId;
    return result;
  }

  async configure(session: acp.NewSessionResponse, modelId?: string | null, reasoningEffort?: string | null) {
    if (!session.configOptions && (modelId || reasoningEffort)) throw new Error('Agent 未返回会话配置，无法确认所选模型或思考强度，已停止发送');
    let options = session.configOptions || [];
    const apply = async (category: string, aliases: string[], value?: string) => {
      if (!value) return;
      const option = options.find((item) => item.type === 'select' && (item.category === category || aliases.includes(item.id)));
      if (!option) throw new Error(`当前 Agent 不支持${category === 'model' ? '模型' : '思考强度'}选择`);
      if (isSelectOption(option) && option.currentValue === value) return;
      if (!flatOptions(option).some((item) => item.value === value)) throw new Error(`${option.name} 不支持选项：${value}`);
      const response = await this.context!.request(acp.methods.agent.session.setConfigOption, { sessionId: this.sessionId!, configId: option.id, value });
      options = response.configOptions || options;
    };
    await apply('model', ['model'], modelId || undefined);
    await apply('thought_level', ['reasoning_effort', 'effort'], reasoningEffort || undefined);
    // Changing one option can reset another. Confirm the final pair before dispatch.
    if (modelId || reasoningEffort) {
      const current = configurationCatalog(options);
      if (modelId && current.defaultModel !== modelId) throw new Error('Agent 未确认所选模型，已停止发送');
      if (reasoningEffort && current.defaultReasoningEffort !== reasoningEffort) throw new Error('Agent 未确认所选思考强度，已停止发送');
    }
    return options;
  }

  async catalog(session: acp.NewSessionResponse): Promise<Catalog> {
    const base = configurationCatalog(session.configOptions || []), models: Catalog['models'] = [];
    // A multi-provider CLI may offer hundreds of models and persist changes.
    // Use its announced options and validate the chosen pair in configure().
    if (isAdditionalAcpAgent(this.agent)) return base;
    const modelOption = (session.configOptions || []).find((item) => item.type === 'select' && (item.category === 'model' || item.id === 'model'));
    for (const model of base.models) {
      let options = session.configOptions || [];
      try {
        if (!modelOption) throw new Error('当前 Agent 未返回模型配置项');
        const response = await this.context!.request(acp.methods.agent.session.setConfigOption, { sessionId: this.sessionId!, configId: modelOption.id, value: model.id });
        options = response.configOptions || options;
      } catch { /* Keep the model visible even if live capability discovery fails. */ }
      const effort = configurationCatalog(options);
      models.push({ ...model, reasoningEfforts: effort.reasoningEfforts, defaultReasoningEffort: effort.defaultReasoningEffort });
    }
    return { ...base, models };
  }

  async closeSession() {
    if (this.sessionId && this.capabilities.sessionCapabilities?.close) {
      await withTimeout(this.context!.request(acp.methods.agent.session.close, { sessionId: this.sessionId }), 5000, 'ACP session/close 响应超时');
    }
  }

  supportsImages() { return this.capabilities.promptCapabilities?.image === true; }

  async preparePrompt(text: string, images: PromptImageReference[] = [], markdownPath?: string) {
    if (!this.sessionId) throw new Error('ACP 会话尚未创建');
    const sessionId = this.sessionId;
    const prompt: acp.ContentBlock[] = [{ type: 'text', text }];
    if (markdownPath) {
      if (!path.isAbsolute(markdownPath)) throw new Error('会话交接文件路径无效');
      const file = await stat(markdownPath);
      if (!file.isFile()) throw new Error('会话交接文件不可读取');
      prompt.push({ type: 'resource_link', name: path.basename(markdownPath), uri: pathToFileURL(markdownPath).href, mimeType: 'text/markdown', size: file.size });
    }
    if (this.supportsImages()) for (const image of images) {
      const bytes = await readFile(image.path);
      if (bytes.length !== image.size || createHash('sha256').update(bytes).digest('hex') !== image.sha256) throw new Error(`历史图片 ${image.id} 完整性校验失败`);
      prompt.push({ type: 'text', text: `历史图片 ${image.id}（${image.mimeType}，SHA-256 ${image.sha256}）` });
      prompt.push({ type: 'image', data: bytes.toString('base64'), mimeType: image.mimeType });
    }
    return () => {
      if (this.closed || this.sessionId !== sessionId) throw new Error('ACP 会话已失效');
      this.promptStarted = true;
      return this.context!.request(acp.methods.agent.session.prompt, { sessionId, prompt });
    };
  }

  async prompt(text: string, images: PromptImageReference[] = [], markdownPath?: string) {
    const send = await this.preparePrompt(text, images, markdownPath);
    return send();
  }

  permission(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    if (this.pendingPermission) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    return new Promise<acp.RequestPermissionResponse>(resolve => {
      this.pendingPermission = { params, resolve };
      this.emit('permission', params);
    });
  }

  respond(decision: string) {
    if (!this.pendingPermission) throw new Error('ACP 当前没有待处理的授权请求');
    const { params, resolve } = this.pendingPermission;
    const allowed = decision === 'accept' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
    const option = params.options.find((item) => allowed.includes(item.kind));
    this.pendingPermission = null;
    resolve(option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } });
  }

  async cancel() {
    if (this.pendingPermission) {
      const pending = this.pendingPermission; this.pendingPermission = null;
      pending.resolve({ outcome: { outcome: 'cancelled' } });
    }
    if (this.sessionId) await this.context!.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.connection?.close();
    this.child?.kill('SIGTERM');
  }
}

export async function probeAcpAgent(agent: string, environment: Environment = process.env, connectionFactory?: (options: { agent: string; launch: Launch; environment: Environment }) => unknown) {
  const launch = resolveAcpLaunch(agent, environment);
  if (!launch) return false;
  const connection = (connectionFactory ? connectionFactory({ agent, launch, environment }) : new AcpAgentConnection({ agent, launch, environment })) as ConnectionLike;
  try { await connection.initialize(5000); return true; }
  catch { return false; }
  finally { connection.close(); }
}

export function acpProject(root: string, agent = 'codex', configuration: Partial<AgentProject> = {}): AgentProject {
  return { id: `acp:${agent}`, name: agentDisplayName(agent), cwd: path.resolve(root), protocol: 'acp', agent, ...configuration };
}

const activeStatuses = new Set(['launching', 'running', 'waiting']);
const now = () => new Date().toISOString();
const maxIdleReloadable = 8;
const idleReloadableMs = 15 * 60_000;
const discoveryRetryMs = 30_000;
interface LiveSession {
  connection: ConnectionLike;
  configOptions?: acp.SessionConfigOption[];
  idleTimer?: NodeJS.Timeout;
}

/** ACP implementation of the task-center runner. One process is kept for each
 * active session so permissions and cancellation remain bidirectional. */
export class AcpTaskRunner {
  retained = new Map<string, LiveSession>();
  private preparing = new Map<string, () => void>();
  private discovery?: Promise<void>;
  private retryDiscoveryAt = 0;
  agent: string; environment: Environment; onUpdate: (job: Execution) => void;
  connectionFactory?: (options: { agent: string; launch: Launch; environment: Environment }) => unknown;
  desktopOpener: (sessionId: string) => Promise<unknown>; threadNamer: (sessionId: string, name: string) => Promise<unknown>;
  jobs: { get(key: string): RunnerJob } & Map<string, RunnerJob> = new Map<string, RunnerJob>() as { get(key: string): RunnerJob } & Map<string, RunnerJob>;
  connections = new Map<string, ConnectionLike>(); available: boolean | undefined = undefined; configuration: Catalog | undefined = undefined;
  constructor({ agent = 'codex', environment = process.env, onUpdate = () => {}, connectionFactory, desktopOpener = async () => {}, threadNamer = async () => {} }: {
    agent?: string; environment?: Environment; onUpdate?: (job: Execution) => void;
    connectionFactory?: (options: { agent: string; launch: Launch; environment: Environment }) => unknown;
    desktopOpener?: (sessionId: string) => Promise<unknown>; threadNamer?: (sessionId: string, name: string) => Promise<unknown>;
  } = {}) {
    this.agent = agent; this.environment = environment; this.onUpdate = onUpdate; this.connectionFactory = connectionFactory; this.desktopOpener = desktopOpener; this.threadNamer = threadNamer;
  }
  publish(job: RunnerJob, patch: Partial<RunnerJob> & Record<string, unknown>) {
    Object.assign(job, patch, { updatedAt: now() });
    // Retain just the receipt for duplicate start calls. Large prompts,
    // assistant output and tool events already live in the execution record.
    if (patch.status && !activeStatuses.has(patch.status)) {
      const { id, status, sessionId, resumeSessionId, collaborationSessionNotCreated } = job;
      this.jobs.set(id, { id, status, sessionId, resumeSessionId, collaborationSessionNotCreated });
    }
    this.onUpdate(structuredClone(job) as unknown as Execution);
  }
  private takeSession(id: string) {
    const session = this.retained.get(id);
    if (!session) return;
    this.retained.delete(id);
    clearTimeout(session.idleTimer);
    if (!session.connection.closed) return session;
  }
  private retainSession(id: string, session: LiveSession) {
    const { connection } = session;
    if (connection.closed) return;
    // An idle adapter may still notify configuration changes. Drop all listeners
    // capturing the previous job, so late output cannot rewrite its final state.
    connection.removeAllListeners('update');
    connection.removeAllListeners('permission');
    connection.removeAllListeners('disconnected');
    connection.on('update', ({ update }: acp.SessionNotification) => {
      if (update.sessionUpdate === 'config_option_update') session.configOptions = update.configOptions;
    });
    connection.once('disconnected', () => { if (this.retained.get(id) === session) this.takeSession(id); });
    this.retained.set(id, session);
    if (!canRestore(connection.capabilities)) return;
    session.idleTimer = setTimeout(() => {
      if (this.retained.get(id) === session) this.takeSession(id)?.connection.close();
    }, idleReloadableMs);
    session.idleTimer.unref();
    const idle = [...this.retained].filter(([, item]) => canRestore(item.connection.capabilities));
    if (idle.length > maxIdleReloadable) this.takeSession(idle[0][0])?.connection.close();
  }
  private markUnavailable() {
    this.available = false;
    this.retryDiscoveryAt = Date.now() + discoveryRetryMs;
  }
  private async discover(cwd: string, launch: Launch) {
    const connection = (this.connectionFactory ? this.connectionFactory({ agent: this.agent, launch, environment: this.environment }) : new AcpAgentConnection({ agent: this.agent, launch, cwd, environment: this.environment })) as ConnectionLike;
    try {
      await connection.initialize(5000);
      const session = await connection.newSession(cwd);
      this.configuration = await connection.catalog(session);
      try { await connection.closeSession(); } catch { /* Empty discovery sessions may not have a persisted transcript. */ }
      this.available = true;
    } catch (error) {
      if (authenticationRequired(error)) throw Object.assign(new Error(agentAuthenticationMessage('Authentication required', this.agent)), { code: 'AGENT_AUTH_REQUIRED' });
      this.markUnavailable();
    } finally { connection.close(); }
  }
  async projects(root: string) {
    const cwd = await realpath(root);
    if (!this.available && Date.now() >= this.retryDiscoveryAt) {
      const launch = resolveAcpLaunch(this.agent, this.environment);
      // Only share the discovery handshake. Never retry an execution or a session restore.
      if (launch) await (this.discovery ??= this.discover(cwd, launch).finally(() => { this.discovery = undefined; }));
    }
    if (!this.available) throw Object.assign(new Error(`${agentDisplayName(this.agent)} 未提供可用的 ACP 服务`), { code: 'ACP_UNAVAILABLE' });
    return [acpProject(cwd, this.agent, this.configuration)];
  }
  async start(input: RunnerJob) {
    if (this.jobs.has(input.id)) return this.jobs.get(input.id);
    const job: RunnerJob = { ...input, agent: input.agent || this.agent, protocol: 'acp' };
    this.jobs.set(job.id, job);
    const agent = job.agent || this.agent;
    const launch = resolveAcpLaunch(agent, this.environment);
    if (!launch) throw new Error('ACP Agent 未配置');
    if (job.resumeSessionId && [...this.connections.keys()].some(id => {
      const current = this.jobs.get(id);
      return current.sessionId === job.resumeSessionId || current.resumeSessionId === job.resumeSessionId;
    })) {
      this.publish(job, { status: 'failed', message: '原 ACP 会话正在执行，请等待当前执行结束后再发送' });
      return job;
    }
    const retained = job.resumeSessionId ? this.takeSession(job.resumeSessionId) : undefined;
    const connection = retained?.connection ?? (this.connectionFactory
      ? this.connectionFactory({ agent: job.agent!, launch, environment: this.environment })
      : new AcpAgentConnection({ agent: job.agent!, launch, cwd: job.cwd, environment: this.environment })) as ConnectionLike;
    const live: LiveSession = retained || { connection };
    this.connections.set(job.id, connection);
    connection.removeAllListeners("update"); connection.removeAllListeners("permission"); connection.removeAllListeners("disconnected");
    const active = () => this.connections.get(job.id) === connection;
    let creatingSession = false, stopRequested = false, promptDispatched = false, observedActivity = false;
    const stopPreparation = () => {
      if (!active()) return;
      stopRequested = true;
      // A session/new request may already have reached the adapter. Wait for
      // its receipt before claiming the collaboration has no native session.
      if (creatingSession) return;
      this.preparing.delete(job.id);
      this.connections.delete(job.id);
      connection.close();
      const beforeFirstSession = job.collaborationId && !job.sessionId && !job.resumeSessionId;
      this.publish(job, { status: 'interrupted', request: null, ...(beforeFirstSession ? { collaborationSessionNotCreated: true } : {}),
        message: '已取消执行准备，未向 Agent 发送指令' });
    };
    this.preparing.set(job.id, stopPreparation);
    const authenticationFailure = (error: unknown) => {
      const cause = asError(error);
      if (!authenticationRequired(cause)) return false;
      const rejected = cause instanceof acp.RequestError && cause.code === -32000 && !observedActivity && !job.output && !job.contextEvents?.length;
      const beforeFirstSession = rejected && job.collaborationId && !job.sessionId && !job.resumeSessionId && !promptDispatched;
      this.publish(job, { status: rejected ? 'failed' : 'unknown', request: null, ...(beforeFirstSession ? { collaborationSessionNotCreated: true } : {}),
        message: `${agentAuthenticationMessage('Authentication required', agent)}${rejected ? 'Agent 已明确拒绝请求。' : '执行结果仍需在原 Agent 会话中核对。'}` });
      return true;
    };
    connection.on('update', ({ update }: acp.SessionNotification) => {
      if (!active()) return;
      if (update.sessionUpdate === 'config_option_update') live.configOptions = update.configOptions;
      if (!promptDispatched) return;
      observedActivity = true;
      const value = textFromUpdate(update);
      if (value) {
        const output = `${job.output || ''}${value}`;
        this.publish(job, { output: job.conversationId ? output : boundedOutput(output) });
      }
      if (job.conversationId && ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) this.publish(job, { contextEvents: [...(job.contextEvents || []), update] });
    });
    connection.on('permission', (params: acp.RequestPermissionRequest) => {
      if (!active()) return;
      observedActivity = true;
      this.publish(job, { status: 'waiting', request: { method: 'session/request_permission', params }, message: `${job.agentLabel || job.agent} 等待操作确认` });
    });
    connection.on('disconnected', () => {
      if (!active() || !activeStatuses.has(job.status || '')) return;
      // A lost prompt response can settle after an operator has already checked
      // the original execution. Never let it overwrite the unknown outcome.
      if (promptDispatched) this.connections.delete(job.id);
      this.publish(job, { status: 'unknown', request: null, message: 'ACP 连接中断；不会自动重复执行。' });
    });
    try {
      this.publish(job, { status: 'launching', message: `正在通过 ACP 创建 ${job.agentLabel || job.agent} 会话` });
      if (!retained) await connection.initialize();
      if (!active()) return job;
      creatingSession = !job.resumeSessionId;
      if (!job.cwd) throw new Error('ACP 工作目录未配置');
      const session: acp.NewSessionResponse = job.resumeSessionId
        ? retained ? { sessionId: job.resumeSessionId, configOptions: retained.configOptions } : await connection.loadSession(job.resumeSessionId, job.cwd)
        : await connection.newSession(job.cwd);
      creatingSession = false;
      if (!active()) return job;
      if (job.resumeSessionId && job.resumeSessionId !== session.sessionId) throw new Error('恢复返回的会话标识不一致，已停止发送');
      if (job.collaborationId) this.publish(job, { sessionId: session.sessionId });
      if (stopRequested) { stopPreparation(); return job; }
      live.configOptions = await connection.configure({ ...session, configOptions: session.configOptions ?? live.configOptions }, job.model, job.reasoningEffort);
      if (!active()) return job;
      if (!job.resumeSessionId && job.agent === 'codex' && /^[a-f0-9-]{36}$/.test(session.sessionId)) {
        try { await this.threadNamer(session.sessionId, job.title || '未命名任务'); } catch { /* The session still works without a custom title. */ }
        if (!active()) return job;
        try { await this.desktopOpener(session.sessionId); job.desktopOpened = true; }
        catch { job.desktopOpened = false; job.desktopMessage = 'Codex 会话已创建，但无法自动在客户端打开。'; }
        if (!active()) return job;
      }
      // File checks may yield. The final cancellation check and protocol send
      // must happen in the same turn, after all context files have been read.
      const send = connection.preparePrompt
        ? await connection.preparePrompt(job.prompt!, job.promptImages, job.contextMarkdownPath)
        : () => connection.prompt(job.prompt!, job.promptImages, job.contextMarkdownPath);
      if (!active()) return job;
      this.publish(job, { sessionId: session.sessionId, status: 'running', message: `${job.agentLabel || job.agent} 正在通过 ACP 执行` });
      if (!active()) return job;
      this.preparing.delete(job.id);
      promptDispatched = true;
      void send().then((result) => {
        if (!active()) return;
        const error = agent === 'codex' ? codexProviderError(job.output) : undefined;
        const status = error ? 'failed' : result.stopReason === 'end_turn' ? 'completed' : result.stopReason === 'cancelled' ? 'interrupted' : 'failed';
        this.publish(job, { status, request: null, ...(job.promptImages?.length ? { contextImageDelivery: connection.supportsImages?.() ? 'native' : 'file-reference' } : {}), message: error || (status === 'completed' ? 'ACP 本轮执行完成' : `ACP 执行结束：${result.stopReason}`) });
        this.connections.delete(job.id);
        if (job.conversationId && status === 'completed') this.retainSession(session.sessionId, live);
        else connection.close();
      }).catch((error: unknown) => {
        if (!active()) return;
        if (!authenticationFailure(error)) this.publish(job, { status: 'unknown', request: null, message: asError(error).message });
        this.connections.delete(job.id); connection.close();
      });
    } catch (caught: unknown) {
      if (!active()) return job;
      this.preparing.delete(job.id);
      const error = asError(caught);
      if (authenticationFailure(error)) {
        this.connections.delete(job.id); connection.close();
        return job;
      }
      this.connections.delete(job.id); connection.close();
      if (promptDispatched || creatingSession && (job.conversationId || job.collaborationId || stopRequested)) {
        this.publish(job, { status: 'unknown', request: null, message: error.message });
        return job;
      }
      if (job.resumeSessionId) {
        this.publish(job, { status: "failed", request: null, message: error.message });
        return job;
      }
      if (connection.sessionId) {
        this.publish(job, { status: 'failed', request: null, message: error.message });
        return job;
      }
      this.markUnavailable();
      if (!connection.promptStarted) {
        this.jobs.delete(job.id);
        throw Object.assign(error, { code: 'ACP_UNAVAILABLE' });
      }
      this.publish(job, { status: 'unknown', request: null, message: error.message });
    }
    return job;
  }
  async respond(id: string, input: RunnerInput) {
    const job = this.jobs.get(id), connection = this.connections.get(id);
    if (!job || !connection) throw httpError(409, 'ACP 请求已失效，请刷新执行状态');
    if (!['accept', 'decline'].includes(input.decision || '')) throw httpError(400, '确认结果无效');
    connection.respond(input.decision!);
    this.publish(job, { status: 'running', request: null, message: '已回复 Agent，继续通过 ACP 执行' });
  }
  async stop(id: string) {
    const connection = this.connections.get(id);
    if (!connection) throw httpError(409, 'ACP 会话当前未连接');
    const cancelPreparation = this.preparing.get(id);
    if (cancelPreparation) return cancelPreparation();
    await connection.cancel();
  }
  async reconcile() {
    throw httpError(409, 'ACP v1 不提供通用的已结束执行查询；请在 Agent 中核对会话');
  }
  close() {
    const connections = [...this.connections.values()];
    this.preparing.clear(); this.connections.clear();
    this.jobs.clear();
    for (const connection of connections) connection.close();
    for (const id of this.retained.keys()) this.takeSession(id)?.connection.close();
  }
}

export class AcpPreferredRunner {
  primary: RunnerLike; fallback: RunnerLike; routes = new Map<string, string>();
  synchronizeModels: boolean; primaryModelIds = new Set<string>(); synchronizedDefaultModel = '';
  constructor({ primary, fallback, synchronizeModels = false }: { primary: RunnerLike; fallback: RunnerLike; synchronizeModels?: boolean }) {
    this.primary = primary; this.fallback = fallback; this.synchronizeModels = synchronizeModels;
  }
  async projects(root: string) {
    try {
      const projects = await this.primary.projects!(root);
      if (!this.synchronizeModels) return projects;
      this.primaryModelIds = new Set(projects.flatMap((project) => (project.models || []).map((model) => model.id)));
      try {
        const fallbackProjects = await this.fallback.projects!(root);
        if (!fallbackProjects.length) return projects;
        return projects.map((project) => {
          const catalog = fallbackProjects.find((candidate) => candidate.cwd === project.cwd) || fallbackProjects[0];
          if (!catalog?.models?.length) return project;
          const defaultModel = catalog.models.some((model) => model.id === project.defaultModel) ? project.defaultModel : catalog.defaultModel;
          this.synchronizedDefaultModel = defaultModel || '';
          const defaultReasoningEffort = catalog.models.find((model) => model.id === defaultModel)?.defaultReasoningEffort || project.defaultReasoningEffort || catalog.defaultReasoningEffort;
          return { ...project, models: catalog.models, defaultModel, defaultReasoningEffort, reasoningEfforts: catalog.reasoningEfforts, appServerProjectId: catalog.appServerProjectId };
        });
      } catch { return projects; }
    }
    catch (caught: unknown) { const error = asError(caught); if (error.code !== 'ACP_UNAVAILABLE') throw error; return this.fallback.projects!(root); }
  }
  route(jobOrId: RunnerJob | string) {
    const protocol = typeof jobOrId === 'object' ? jobOrId.protocol : this.routes.get(jobOrId);
    return protocol === 'acp' ? this.primary : this.fallback;
  }
  async start(job: RunnerJob) {
    if (this.synchronizeModels && job.protocol === 'acp' && !job.resumeSessionId) {
      const selectedModel = job.model || this.synchronizedDefaultModel;
      if (selectedModel && this.primaryModelIds.size && !this.primaryModelIds.has(selectedModel)) {
        const legacyJob = { ...job, model: selectedModel, protocol: 'legacy', projectId: undefined };
        this.routes.set(job.id, 'legacy');
        return this.fallback.start!(legacyJob);
      }
      if (!job.model && selectedModel) job = { ...job, model: selectedModel };
    }
    this.routes.set(job.id, job.protocol || 'legacy');
    try { return await this.route(job).start!(job); }
    catch (caught: unknown) {
      const error = asError(caught);
      if (job.resumeSessionId || job.protocol !== 'acp' || error.code !== 'ACP_UNAVAILABLE') throw error;
      const legacyJob = { ...job, protocol: 'legacy', projectId: undefined, message: `ACP 不可用，回退 ${job.agentLabel || job.agent || 'Agent'} 原执行通道` };
      this.routes.set(job.id, 'legacy');
      return this.fallback.start!(legacyJob);
    }
  }
  async respond(id: string, input: RunnerInput) { return this.route(id).respond!(id, input); }
  async stop(id: string) { return this.route(id).stop!(id); }
  async reconcile(job: RunnerJob) { return this.route(job).reconcile!(job); }
  async close() { await Promise.all([this.primary.close(), this.fallback.close()]); }
}

/** Routes task-center jobs across every locally available Agent while keeping
 * one runner (and therefore one permission/cancellation channel) per Agent. */
export class AgentRunnerSet {
  runners: Map<string, RunnerLike>; routes = new Map<string, string>();
  constructor(entries: Iterable<[string, RunnerLike]>) { this.runners = new Map(entries); }
  async projects(root: string): Promise<AgentProject[]> {
    const results = await Promise.allSettled([...this.runners.values()].map(runner => runner.projects!(root)));
    const projects = results.flatMap(result => result.status === 'fulfilled' ? result.value : []) as AgentProject[];
    if (projects.length) return projects;
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    const failure = failures.find(result => asError(result.reason).code === 'AGENT_AUTH_REQUIRED') || failures[0];
    throw failure?.reason || new Error('未发现可用的 Agent 执行目标');
  }
  runner(agent: string) {
    const runner = this.runners.get(agent);
    if (!runner) throw httpError(400, `Agent ${agent} 不可用`);
    return runner;
  }
  async start(job: RunnerJob) { const agent = job.agent || 'codex'; this.routes.set(job.id, agent); return this.runner(agent).start!(job); }
  async respond(id: string, input: RunnerInput) { return this.runner(this.routes.get(id) || 'codex').respond!(id, input); }
  async stop(id: string) { return this.runner(this.routes.get(id) || 'codex').stop!(id); }
  async reconcile(job: RunnerJob) { return this.runner(job.agent || this.routes.get(job.id) || 'codex').reconcile!(job); }
  async close() { await Promise.all([...this.runners.values()].map(runner => runner.close())); }
}
