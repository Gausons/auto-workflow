import path from 'node:path';
import { parsePreparedContextBrief } from '../shared/contextBriefTypes.js';
import { agentDisplayName } from '../shared/agentLabels.js';
import { taskContent } from '../shared/taskContent.js';
import { isExecutionTerminal, isExecutionUnresolved } from '../shared/executionState.js';
import { readGitBranchState, validateGitReadMode, switchGitBranch, decodeAttachments, saveAttachments, attachmentPrompt } from './taskWorkspace.js';
import { collectChatDelivery, discardChatDelivery, prepareChatDelivery, type ChatDelivery } from './chatDelivery.js';
import { stageChatDelivery } from './groupChatAttachments.js';
import { readFile, realpath, stat, rm } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { codexProviderError } from './agentExecutionError.js';
import { boundedOutput } from './executionOutput.js';
import { CodexDesktopBridge, readDesktopTerminal } from './codexDesktopBridge.js';
import { CodexAppServer } from './codexAppServer.js';
import { AcpPreferredRunner, AcpTaskRunner, AgentRunnerSet, configuredAcpAgents } from './acpAgent.js';
import { httpError } from './rbac.js';
import { insideRemoteDirectory, selectedRemoteDirectory } from './remoteDirectory.js';
import { localAgentEnvironment, localExecutionEnabled, resolveLocalDirectory } from './localExecution.js';
import { remoteContinuationProject } from './remoteSession.js';
import { executionMatchesSession, executionResult, publicExecution } from './sessionIdentity.js';
import { assertNoRemoteGitMutation, type DeviceActivity } from './remoteGit.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentModel, AgentProject, Device, Execution, ExecutionStatus, InteractionRequest, Task, TaskCenterData, TaskStatus } from '../shared/taskTypes.js';

type ErrorLike = Error & { code?: string | number; stderr?: string };
type ExecutionRecord = Execution & {
  subscriptionStatus?: string; releaseError?: string; resumeSessionId?: string;
};
type RunnerJob = Partial<Omit<ExecutionRecord, 'id' | 'title' | 'prompt' | 'cwd' | 'status'>> & {
  id: string; title: string; prompt: string; cwd: string; status: string;
};
interface ProtocolMessage {
  id?: string | number; method: string;
  params?: Record<string, unknown> & {
    threadId?: string | null; turnId?: string; delta?: string;
    turn?: { id?: string; status?: string; error?: { message?: string } };
    item?: { type?: string; text?: string; [key: string]: unknown };
    questions?: Array<{ id: string }>;
  };
}
interface ProtocolClient {
  closed: boolean;
  initialize?(): Promise<unknown>;
  call(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  send(message: unknown): void;
  close(): void | boolean | Promise<void | boolean>;
  on(event: string, listener: (message: ProtocolMessage) => void): unknown;
}
interface CodexModelResponse {
  data?: Array<{ id: string; displayName?: string; description?: string; hidden?: boolean; isDefault?: boolean; defaultReasoningEffort?: string; supportedReasoningEfforts?: Array<{ reasoningEffort: string; description?: string }> }>;
  nextCursor?: string;
}
interface CodexProjectResponse { data?: Array<{ id: string; name?: string; roots?: Array<{ path: string }> }>; nextCursor?: string }
interface CodexTurnItem { type?: string; text?: string; clientUserMessageId?: string; clientId?: string }
interface CodexTurn { id: string; status: string; items?: CodexTurnItem[] }
interface CodexThread { id: string; path?: string; status?: { type?: string }; turns: CodexTurn[] }
interface InteractionInput { decision?: string; answers?: Record<string, string> }
interface TaskCenterDatabase {
  otherDeviceActivity?(tenantId: string, device: Device): DeviceActivity[];
  readTaskCenter(tenantId: string, options?: { compact?: boolean; historyIds?: string[] }): TaskCenterData;
  mutateTaskCenter<T>(tenantId: string, update: (data: TaskCenterData) => T, historySelection?: string[]): T;
}
interface ExecutionRunner {
  projects?(root: string): Promise<AgentProject[]>;
  start?(job: RunnerJob): Promise<unknown> | unknown;
  respond?(id: string, input: InteractionInput): Promise<unknown>;
  stop?(id: string): Promise<unknown>;
  reconcile?(job: RunnerJob): Promise<unknown>;
  close(): void | Promise<void>;
}
interface HistoryService {
  detail(id: string, query: URLSearchParams): Promise<{ session: import('../shared/taskTypes.js').Session }>;
  resolveSource(id: string): Promise<unknown>;
}
interface Actor { id?: string; sharedDeviceId?: string; connectorDeviceId?: string }
type TargetProject = AgentProject & { deviceId: string; deviceName: string; online: boolean; commonDirectories: string[] };
interface GitInput { deviceId?: string; projectId?: string; cwd?: string; action?: string; branch?: unknown; refsOnly?: unknown }
interface DirectoryInput { deviceId?: string; projectId?: string; requestId?: string; action?: string; cwd?: string; cancelled?: boolean; message?: unknown }
interface ExecuteInput {
  attachments?: unknown; deviceId?: string; projectId?: string; cwd?: string; instruction?: string;
  model?: string; reasoningEffort?: string; taskId?: string; revision?: number; sourceSessionId?: string;
}
interface ContinueInput { message?: string; requestId?: string }
type ExecutionReport = Partial<Omit<ExecutionRecord, 'status'>> & { status?: string; [key: string]: unknown };
interface ActionInput extends InteractionInput { executionId?: string; action?: string; report?: ExecutionReport; controlAck?: string; controlError?: unknown }
interface CreateCodexExecutionOptions {
  database: TaskCenterDatabase; tenantId: string; workspace: () => string; history?: HistoryService | null;
  attachmentRoot?: string; environment?: NodeJS.ProcessEnv;
  runnerFactory?: (update: (job: RunnerJob) => void) => ExecutionRunner;
  directoryPicker?: (cwd?: string) => Promise<string>;
}

const asError = (error: unknown): ErrorLike => error instanceof Error ? error as ErrorLike : new Error(String(error));

const timestamp = () => new Date().toISOString();
const writerConflictMessage = '原会话被另一个 Codex 连接占用，消息尚未发送。客户端即使已结束本轮也可能继续持有连接；请在客户端继续，或由占用端释放连接后重试。';
const active = new Set(['queued', 'launching', 'running', 'waiting', 'unknown']);
function checkControlState(job: Execution, action?: string) {
  if (job.manualResolution && action !== 'report') throw httpError(409, '该执行已人工核对并关闭');
  if (action === 'reconcile' && job.status !== 'unknown') throw httpError(409, '只能核对结果未知的执行');
  if (action === 'stop' && (!active.has(job.status) || job.status === 'unknown')) throw httpError(409, '执行已结束或结果待核对，无法停止');
}
function reportingDevice(data: TaskCenterData, job: Execution, actor: Actor) {
  const device = data.devices.find(item => item.id === job.deviceId);
  if (!device || !actor.id || device.owner !== actor.id || (device.sharedFromPersonal && actor.sharedDeviceId !== device.id) ||
      (job.sharedDeviceMemberId && (actor.id !== job.sharedDeviceMemberId || actor.sharedDeviceId !== job.deviceId))) {
    throw httpError(403, '只有该设备的连接器账号可以领取和回报执行');
  }
  return device;
}
function deliveryIssue(code: unknown) {
  switch (code) {
    case 'limit': return '交付文件超出限制，最多 10 个文件，单个不超过 5 MB，合计不超过 10 MB。';
    case 'invalid': return '交付目录含隐藏文件、链接、子目录或其他不支持的内容，本次未上传文件。';
    case 'read': return '执行设备无法读取交付目录，请在原设备核对文件。';
    default: throw httpError(400, '文件回传状态无效');
  }
}
const inside = (root: string, target: string) => target === root || target.startsWith(root + path.sep);
const gitRoot = async (cwd: string) => (await promisify(execFile)('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 10000 })).stdout.trim();
export async function openCodexThread(threadId: string) {
  if (!/^[a-f0-9-]{36}$/.test(threadId)) throw new Error('Codex 会话标识无效');
  const url = `codex://threads/${threadId}`;
  const command: [string, string[]] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  await promisify(execFile)(command[0], command[1], { timeout: 10000 });
}

export async function pickNativeDirectory(defaultCwd = process.cwd(), signal?: AbortSignal) {
  try {
    let result: { stdout: string | Buffer };
    if (process.platform === 'darwin') {
      const script = 'on run argv\nset chosenFolder to choose folder with prompt "选择 IDE 工作目录" default location POSIX file (item 1 of argv)\nreturn POSIX path of chosenFolder\nend run';
      result = await promisify(execFile)('osascript', ['-e', script, defaultCwd], { timeout: 300000, signal });
    } else if (process.platform === 'win32') {
      const script = 'Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; if($d.ShowDialog() -eq "OK"){[Console]::Write($d.SelectedPath)}else{exit 2}';
      result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', script], { timeout: 300000, signal });
    } else {
      result = await promisify(execFile)('zenity', ['--file-selection', '--directory', `--filename=${defaultCwd}${path.sep}`], { timeout: 300000, signal });
    }
    return await realpath(String(result.stdout || '').trim());
  } catch (caught: unknown) {
    const error = asError(caught);
    if (error.code === 2 || error.code === 1 || /cancel|取消|-128/i.test(`${error.message || ''}\n${error.stderr || ''}`)) {
      throw Object.assign(new Error('已取消选择目录'), { code: 'DIRECTORY_PICKER_CANCELLED' });
    }
    throw new Error(`无法在目标机器打开目录选择器：${error.message}`);
  }
}
export function executionPrompt(task: Pick<Task, 'content' | 'context' | 'title'>) {
  return taskContent(task);
}

export class CodexRunner {
  clientFactory: () => ProtocolClient;
  onUpdate: (job: RunnerJob) => void;
  jobs: { get(key: string): RunnerJob } & Map<string, RunnerJob> = new Map<string, RunnerJob>() as { get(key: string): RunnerJob } & Map<string, RunnerJob>;
  pendingRequests = new Map<string, ProtocolMessage>();
  connecting: Promise<ProtocolClient> | null = null;
  client: ProtocolClient | null = null;
  desktopOpener: (threadId: string) => Promise<unknown>;
  modelCatalog: AgentModel[] | undefined = undefined;
  defaultModel = '';
  desktopBridgeFactory: ((reader: ProtocolClient, threadId: string) => Promise<ProtocolClient | null>) | null;
  jobClients = new Map<string, ProtocolClient>();
  releases = new Map<string, Promise<void>>();
  private preparing = new Map<string, AbortController>();
  private earlyNotifications = new Map<string, ProtocolMessage[]>();

  constructor({ executable = 'codex', environment = process.env, clientFactory = () => new CodexAppServer({ executable, environment }) as ProtocolClient, onUpdate = () => {}, desktopBridgeFactory = null, desktopOpener = openCodexThread }: {
    executable?: string; environment?: NodeJS.ProcessEnv; clientFactory?: () => ProtocolClient;
    onUpdate?: (job: RunnerJob) => void;
    desktopBridgeFactory?: ((reader: ProtocolClient, threadId: string) => Promise<ProtocolClient | null>) | null;
    desktopOpener?: (threadId: string) => Promise<unknown>;
  } = {}) {
    this.clientFactory = clientFactory; this.onUpdate = onUpdate; this.jobs = new Map(); this.pendingRequests = new Map(); this.connecting = null; this.client = null;
    this.desktopOpener = desktopOpener; this.desktopBridgeFactory = desktopBridgeFactory;
  }
  publish(job: RunnerJob, patch: Partial<ExecutionRecord>) { Object.assign(job, patch, { updatedAt: timestamp() }); this.onUpdate(structuredClone(job)); }
  async connect() {
    if (this.client && !this.client.closed) return this.client;
    if (!this.connecting) this.connecting = (async () => {
      const client = this.clientFactory();
      this.bindClient(client);
      try { await client.initialize?.(); this.client = client; return client; }
      catch (error: unknown) { client.close(); throw error; }
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }
  bindClient(client: ProtocolClient, jobId?: string) {
    client.on('notification', message => {
      if (jobId && this.jobClients.get(jobId) === client) void this.notification(message, jobId);
    });
    client.on('request', (message) => this.request(message, client));
    client.on('disconnected', () => {
      for (const job of this.jobs.values()) if ((jobId ? job.id === jobId : !this.jobClients.has(job.id)) && ['launching', 'running', 'waiting'].includes(job.status)) {
        this.publish(job, { status: 'unknown', message: '执行连接中断，请核对 Codex 会话；不会自动重复执行。', request: null });
        this.pendingRequests.delete(job.id);
      }
    });
  }
  async connectJob(job: RunnerJob) {
    const existing = this.jobClients.get(job.id);
    if (existing && !existing.closed) return existing;
    const client = this.clientFactory();
    this.jobClients.set(job.id, client); this.bindClient(client, job.id);
    try { await client.initialize?.(); return client; }
    catch (error) { await client.close(); this.jobClients.delete(job.id); throw error; }
  }
  async models() {
    if (this.modelCatalog !== undefined) return this.modelCatalog;
    try {
      const client = await this.connect(), catalog: NonNullable<CodexModelResponse['data']> = [];
      let cursor: string | undefined;
      do {
        const result = await client.call('model/list', { ...(cursor ? { cursor } : {}) }) as CodexModelResponse;
        catalog.push(...(result.data || []));
        cursor = result.nextCursor;
      } while (cursor);
      this.defaultModel = catalog.find((model) => model.isDefault && !model.hidden)?.id || '';
      this.modelCatalog = catalog.filter((model) => !model.hidden).map((model) => ({
        id: model.id, name: model.displayName || model.id, description: model.description || '',
        reasoningEfforts: (model.supportedReasoningEfforts || []).map((effort) => ({ id: effort.reasoningEffort, name: effort.reasoningEffort, description: effort.description || '' })),
        defaultReasoningEffort: model.defaultReasoningEffort || ''
      }));
    } catch { this.modelCatalog = []; this.defaultModel = ''; }
    return this.modelCatalog;
  }
  async projects(allowedRoot: string): Promise<AgentProject[]> {
    const client = await this.connect();
    const account = await client.call('account/read', {}) as { account?: unknown; requiresOpenaiAuth?: boolean };
    if (!account.account && account.requiresOpenaiAuth) throw new Error('请先在目标设备的 Codex 客户端登录');
    const root = await realpath(allowedRoot), models = await this.models();
    const projects: AgentProject[] = []; let cursor: string | undefined;
    try {
      do {
        const result = await client.call('project/list', { ...(cursor ? { cursor } : {}) }) as CodexProjectResponse;
        for (const project of result.data || []) for (const entry of project.roots || []) {
          try { const cwd = await realpath(entry.path); if (inside(root, cwd)) projects.push({ id: project.id, appServerProjectId: project.id, name: project.name, cwd, protocol: 'legacy', agent: 'codex', models, defaultModel: this.defaultModel }); } catch { /* Removed project roots aren't executable. */ }
        }
        cursor = result.nextCursor;
      } while (cursor);
    } catch (caught: unknown) {
      const error = asError(caught);
      // Codex 0.144 removed project/list. A cwd-only thread remains supported,
      // so expose the tenant's already validated workspace as the target.
      if (error.code !== -32601 && !/(project\/list.*(not found|unknown|unsupported|supported methods)|(not found|unknown|unsupported).*project\/list)/i.test(error.message || '')) throw error;
      return [{ id: `workspace:${createHash('sha256').update(root).digest('hex').slice(0, 16)}`, appServerProjectId: null, name: path.basename(root) || root, cwd: root, protocol: 'legacy', agent: 'codex', models, defaultModel: this.defaultModel }];
    }
    return projects;
  }
  async start(job: RunnerJob) {
    if (this.jobs.has(job.id)) return this.jobs.get(job.id);
    const stored = { ...job };
    this.jobs.set(job.id, stored); job = stored;
    const preparation = new AbortController();
    this.preparing.set(job.id, preparation);
    let creating = false, submitting = false;
    try {
      if (job.contextMarkdownPath) {
        if (!path.isAbsolute(job.contextMarkdownPath) || !(await stat(job.contextMarkdownPath)).isFile()) throw new Error('会话交接文件不可读取');
      }
      const imageInputs = await Promise.all((job.promptImages || []).map(async image => {
        const bytes = await readFile(image.path);
        if (bytes.length !== image.size || createHash('sha256').update(bytes).digest('hex') !== image.sha256) throw new Error(`历史图片 ${image.id} 完整性校验失败`);
        return { type: 'localImage', path: image.path };
      }));
      preparation.signal.throwIfAborted();
      let client = await this.connectJob(job);
      preparation.signal.throwIfAborted();
      this.publish(job, { status: 'launching', message: job.resumeThreadId ? '正在恢复原 Codex 会话' : '正在创建 Codex 会话' });
      if (job.resumeThreadId) {
        const original = await client.call('thread/read', { threadId: job.resumeThreadId, includeTurns: true }) as { thread?: CodexThread };
        preparation.signal.throwIfAborted();
        if (original.thread?.id && original.thread.id !== job.resumeThreadId) throw httpError(409, '读取返回的会话标识不一致，已停止发送');
        if (original.thread?.status?.type === 'active' || original.thread?.turns?.some((turn) => turn.status === 'inProgress')) throw httpError(409, '原会话正在执行，请等待客户端本轮完成后再发送');
        let resumed: { thread?: { id?: string } };
        try { resumed = await client.call('thread/resume', { threadId: job.resumeThreadId }) as { thread?: { id?: string } }; }
        catch (caught: unknown) {
          preparation.signal.throwIfAborted();
          const error = asError(caught);
          if (!this.desktopBridgeFactory || !/already has an active writer|already has a live local writer/i.test(error.message || '')) throw error;
          const bridge = await this.desktopBridgeFactory(client, job.resumeThreadId);
          if (!bridge) throw error;
          client = bridge; this.jobClients.set(job.id, bridge); this.bindClient(bridge, job.id);
          this.publish(job, { executionTransport: 'desktop-ipc', desktopMessage: '由客户端执行（实验性 IPC）；审批和问题请在客户端处理。' });
          resumed = { thread: { id: job.resumeThreadId } };
        }
        if (resumed.thread?.id !== job.resumeThreadId) throw new Error('恢复返回的会话标识不一致，已停止发送');
        this.publish(job, { threadId: resumed.thread.id, message: '原会话已恢复' });
      } else {
        creating = true;
        const appServerProjectId = job.appServerProjectId !== undefined ? job.appServerProjectId : String(job.projectId || '').startsWith('workspace:') ? null : job.projectId;
        const result = await client.call('thread/start', { cwd: job.cwd, ...(appServerProjectId ? { projectId: appServerProjectId } : {}), ...(job.model ? { model: job.model } : {}), ...(job.reasoningEffort ? { config: { model_reasoning_effort: job.reasoningEffort } } : {}), ephemeral: false, serviceName: 'bugflow_workbench' }) as { thread: { id: string } };
        this.publish(job, { threadId: result.thread.id, message: 'Codex 会话已创建' });
        creating = false;
        preparation.signal.throwIfAborted();
        try { await client.call('thread/name/set', { threadId: job.threadId, name: job.title }); }
        catch { /* Keep the generated Codex title. */ }
      }
      // No await between the final cancellation check and dispatch. After
      // dispatch, only an identified turn can be interrupted or reconciled.
      preparation.signal.throwIfAborted();
      this.preparing.delete(job.id);
      submitting = true;
      const early: ProtocolMessage[] = [];
      this.earlyNotifications.set(job.id, early);
      const turn = await client.call('turn/start', { threadId: job.threadId, input: [{ type: 'text', text: job.prompt }, ...imageInputs], clientUserMessageId: job.id }) as { turn: { id: string } };
      if (!turn?.turn?.id) throw new Error('Codex 未返回本轮执行标识，请在客户端核对');
      this.earlyNotifications.delete(job.id);
      submitting = false;
      this.publish(job, { turnId: turn.turn.id, ...(job.status === 'launching' ? { status: 'running', message: 'Codex 正在执行' } : {}) });
      // The native client can deliver a whole turn before acknowledging
      // turn/start. Filter buffered events against the acknowledged turn.
      for (const event of early) void this.notification(event, job.id);
      try { if (job.executionTransport !== 'desktop-ipc') await this.desktopOpener(job.threadId!); this.publish(job, { desktopOpened: true }); }
      catch { this.publish(job, { desktopOpened: false, desktopMessage: '无法自动打开客户端，请点击“在 Codex 中打开”查看会话。' }); }
    } catch (caught: unknown) {
      this.preparing.delete(job.id);
      this.earlyNotifications.delete(job.id);
      if (preparation.signal.aborted && !creating) {
        const beforeFirstSession = job.collaborationId && !job.threadId && !job.resumeThreadId && !job.resumeSessionId;
        this.publish(job, { status: 'interrupted', message: '已取消执行准备，未向 Codex 发送指令', request: null,
          ...(beforeFirstSession ? { collaborationSessionNotCreated: true } : {}) });
        await this.release(job);
        return job;
      }
      const error = asError(caught);
      const writerConflict = job.resumeThreadId && !submitting && /already has an active writer|already has a live local writer/i.test(error.message || '');
      this.publish(job, writerConflict ? { status: 'blocked', errorCode: 'CODEX_THREAD_BUSY', message: writerConflictMessage } : { status: job.resumeThreadId ? (submitting && typeof error.code !== 'number' ? 'unknown' : 'failed') : job.threadId || creating ? 'unknown' : 'failed', message: error.message });
      if (['failed', 'blocked'].includes(job.status) || (job.status === 'unknown' && job.executionTransport === 'desktop-ipc')) await this.release(job);
    }
    return job;
  }
  async notification(message: ProtocolMessage, ownerId?: string) {
    const { method, params = {} } = message;
    if (!params.threadId || (method === 'turn/completed' && !params.turn?.id)) return;
    const turnId = params.turn?.id || params.turnId;
    const job = ownerId ? this.jobs.get(ownerId) : [...this.jobs.values()].reverse().find(item => item.threadId === params.threadId);
    if (!job || job.threadId !== params.threadId || !['launching', 'running', 'waiting'].includes(job.status)) return;
    if (!job.turnId) {
      if (turnId) this.earlyNotifications.get(job.id)?.push(message);
      return;
    }
    if (turnId && turnId !== job.turnId) return;
    if (method === 'item/agentMessage/delta' || (method === 'item/completed' && params.item?.type === 'agentMessage')) {
      const text = method === 'item/agentMessage/delta' ? `${job.output || ''}${params.delta || ''}` : String(params.item?.text || '');
      this.publish(job, { output: job.conversationId ? text : boundedOutput(text) });
    }
    if (job.conversationId && method === 'item/completed' && ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'].includes(params.item?.type || '')) this.publish(job, { contextEvents: [...(job.contextEvents || []), params.item] });
    if (method === 'turn/completed' && params.turn) {
      const state = ({ completed: 'completed', interrupted: 'interrupted', failed: 'failed' } as Partial<Record<string, ExecutionStatus>>)[params.turn.status || ''] || 'failed';
      this.publish(job, { status: state, releaseStatus: 'releasing', turnId: params.turn.id, request: null, message: params.turn.error?.message || ({ completed: 'Codex 本轮执行完成', interrupted: '执行已停止', failed: 'Codex 执行失败' } as Record<string, string>)[state] });
      this.pendingRequests.delete(job.id);
      await this.release(job);
    }
  }
  request(message: ProtocolMessage, client = this.client) {
    const job = [...this.jobs.values()].reverse().find(j => this.jobClients.get(j.id) === client && j.threadId === message.params?.threadId &&
      ['launching', 'running', 'waiting'].includes(j.status) && !this.preparing.has(j.id) && (!j.turnId || !message.params?.turnId || j.turnId === message.params.turnId));
    if (!job || !['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/tool/requestUserInput'].includes(message.method)) {
      client?.send({ id: message.id, error: { code: -32601, message: '工作台暂不支持此交互，请在 Codex 中继续处理' } }); return;
    }
    this.pendingRequests.set(job.id, message);
    this.publish(job, { status: 'waiting', request: { method: message.method, params: message.params as InteractionRequest['params'] }, message: message.method.endsWith('requestUserInput') ? 'Codex 等待你的回答' : 'Codex 等待操作确认' });
  }
  async respond(id: string, input: InteractionInput) {
    const job = this.jobs.get(id), pending = this.pendingRequests.get(id), client = this.jobClients.get(id) || this.client;
    if (!job || !pending || !client || client.closed) throw httpError(409, '请求已失效，请刷新并查看 Codex 会话');
    let result;
    if (pending.method === 'item/tool/requestUserInput') {
      const answers: Record<string, { answers: string[] }> = {};
      for (const question of pending.params?.questions || []) {
        const value = input.answers?.[question.id];
        if (typeof value !== 'string' || !value.trim() || value.length > 12000) throw httpError(400, '请回答全部问题');
        answers[question.id] = { answers: [value] };
      }
      result = { answers };
    } else {
      if (!['accept', 'decline'].includes(input.decision || '')) throw httpError(400, '确认结果无效');
      result = { decision: input.decision };
    }
    client.send({ id: pending.id, result }); this.pendingRequests.delete(id);
    this.publish(job, { status: 'running', request: null, message: '已回复 Codex，继续执行' });
  }
  async stop(id: string) {
    const job = this.jobs.get(id);
    const preparation = this.preparing.get(id);
    if (preparation) {
      preparation.abort();
      this.publish(job, { message: '正在取消启动，等待确认原会话状态' });
      return;
    }
    if (!job?.threadId || !job.turnId) throw httpError(409, '尚未获得执行标识，请稍后重试');
    if (job.executionTransport === 'desktop-ipc' && !this.jobClients.has(job.id)) throw httpError(409, '网页桥接连接已断开，请在客户端停止或核对本轮结果');
    await (await this.connectJob(job)).call('turn/interrupt', { threadId: job.threadId, turnId: job.turnId });
  }
  async release(job: RunnerJob) {
    if (this.releases.has(job.id)) return this.releases.get(job.id);
    const work = (async () => {
      const client = this.jobClients.get(job.id);
      if (!client) return;
      this.publish(job, { releaseStatus: 'releasing' });
      try {
        if (job.threadId && !client.closed) {
          const result = await client.call('thread/unsubscribe', { threadId: job.threadId }, 5000) as { status?: string } | null;
          this.publish(job, { subscriptionStatus: result?.status || 'unknown' });
        }
      } catch (error: unknown) { this.publish(job, { releaseError: asError(error).message }); }
      finally {
        // Only this job uses this process. Closing it also drops the remaining writer lease.
        try {
          const exited = await client.close();
          this.publish(job, { releaseStatus: exited === false ? 'failed' : 'released', ...(exited === false ? { releaseError: '执行已结束，但未能确认会话进程退出' } : {}) });
        } catch (error: unknown) { this.publish(job, { releaseStatus: 'failed', releaseError: asError(error).message }); }
        this.jobClients.delete(job.id); this.pendingRequests.delete(job.id);
      }
    })();
    this.releases.set(job.id, work);
    try { await work; } finally { this.releases.delete(job.id); }
  }
  async reconcile(job: RunnerJob) {
    if (job.status !== 'unknown') throw httpError(409, '只能核对结果未知的执行');
    if (!job.threadId) throw httpError(409, '尚无 Codex 会话标识，请检查客户端，确认未创建任务后再处理');
    const result = await (await this.connectJob(job)).call('thread/read', { threadId: job.threadId, includeTurns: true }) as { thread: CodexThread };
    if (result.thread?.id && result.thread.id !== job.threadId) throw httpError(409, '返回的 Codex 会话不匹配，请在客户端核对');
    const matches = result.thread?.turns?.filter(turn => job.turnId ? turn.id === job.turnId
      : turn.items?.some(item => item.type === 'userMessage' && (item.clientUserMessageId === job.id || item.clientId === job.id)));
    if (matches?.length !== 1 || !matches[0].id) throw httpError(409, '无法唯一确认本轮 Codex 执行记录，请在客户端核对');
    const [turn] = matches;
    const desktopTerminal = job.executionTransport === 'desktop-ipc' && result.thread.path ? await readDesktopTerminal(result.thread.path, turn.id) : null;
    const status = job.executionTransport === 'desktop-ipc' ? desktopTerminal?.status as ExecutionStatus | undefined : ({ completed: 'completed', failed: 'failed', interrupted: 'interrupted' } as Partial<Record<string, ExecutionStatus>>)[turn.status];
    if (!status) throw httpError(409, '该会话尚未结束，请在目标 Codex 中检查');
    const output = desktopTerminal?.text || turn.items?.filter((item) => item.type === 'agentMessage').at(-1)?.text || '';
    this.publish(job, { status, turnId: turn.id, request: null, output: job.conversationId ? output : boundedOutput(output), message: '已核对 Codex 执行记录' });
    await this.release(job);
  }
  async close() {
    for (const preparation of this.preparing.values()) preparation.abort();
    // A pending release owns its client until unsubscribe and exit finish.
    // Closing that client twice can race its final release notification.
    const closing = [...this.releases.values(), this.client?.close()];
    for (const [id, client] of this.jobClients) if (!this.releases.has(id)) {
      this.jobClients.delete(id);
      closing.push(client.close());
    }
    await Promise.all(closing);
  }
}

export function recordExecution(data: TaskCenterData, job: RunnerJob) {
      const error = job.agent === 'codex' && job.protocol === 'acp' && job.status === 'completed' ? codexProviderError(job.output) : undefined;
      if (error) job = { ...job, status: 'failed', message: error };
      const saved = data.executions?.find((item) => item.id === job.id); if (!saved) return;
      if (saved.manualResolution || (saved.deviceId === 'local' && !active.has(saved.status) && saved.status !== job.status)) return;
      const previous = saved.status;
      // A late receipt or connection cleanup does not make the original turn
      // newer. In particular, pre-upgrade journals have no saved digest.
      if (isExecutionTerminal(previous) && previous === job.status) job = { ...job, updatedAt: saved.updatedAt };
      // The per-run delivery instruction belongs only to the runner.
      if (saved.chatDelivery) job = { ...job, prompt: saved.prompt };
      Object.assign(saved, job);
      const task = data.tasks.find((item) => item.id === saved.taskId); if (!task) return;
      const nativeSessionId = job.sessionId || job.threadId;
      if (job.conversationId) {
        const session = data.sessions.find((item) => item.id === job.conversationId);
        if (session && data.executions.findLast(item => item.conversationId === session.id)?.id === saved.id) Object.assign(session, { ...(nativeSessionId ? { nativeId: nativeSessionId } : {}), ...(job.contextSourcePartial !== undefined ? { partial: job.contextSourcePartial } : {}),
          ...(job.contextCoverage ? { contextCoverage: job.contextCoverage } : {}), protocol: job.protocol, status: job.status, updatedAt: job.updatedAt, excerpt: `${job.userMessage || ''}\n\n${job.output || ''}` });
      }
      if (nativeSessionId && !job.historySessionId && !job.conversationId) {
        const agent = job.agent || 'codex';
        const deviceId = job.deviceId || 'local';
        let session = data.sessions.find(item => ['agentExecution', 'codexExecution'].includes(item.source || '') && item.deviceId === deviceId && item.agent === agent && item.nativeId === nativeSessionId);
        const id = session?.id || createHash('sha256').update(JSON.stringify(['agent-execution', deviceId, agent, nativeSessionId])).digest('hex');
        const newlyCreated = !session;
        if (!session) { session = { id, source: 'agentExecution', deviceId: job.deviceId || 'local', agent, agentLabel: job.agentLabel || agentDisplayName(agent), nativeId: nativeSessionId, title: job.title, cwd: job.cwd, partial: true, protocol: job.protocol || 'legacy', createdAt: job.createdAt || timestamp(), updatedAt: job.updatedAt || timestamp() }; data.sessions.push(session); }
        if (newlyCreated || data.executions.findLast(item => executionMatchesSession(item, session))?.id === saved.id) {
          Object.assign(session, { createdAt: session.createdAt || job.createdAt, sourceSessionId: job.sourceSessionId || null, status: job.status, updatedAt: job.updatedAt, excerpt: `${job.userMessage ?? job.prompt}\n\n${job.output || ''}` });
        }
        if (newlyCreated && !task.sessionIds.includes(id)) task.sessionIds.push(id);
      }
      const taskStatus = ({ launching: 'running', running: 'running', waiting: 'waiting', completed: 'review', failed: 'error', unknown: 'error', interrupted: 'ready' } as Partial<Record<string, TaskStatus>>)[job.status];
      const current = data.executions.filter((item) => item.taskId === task.id).at(-1)?.id === job.id;
      if (current && previous !== job.status) { if (job.status === 'blocked') task.status = job.previousTaskStatus || 'ready'; else if (taskStatus) task.status = taskStatus; }
      if (previous !== job.status) { task.revision++; task.updatedAt = timestamp(); task.events.unshift({ id: randomUUID(), at: task.updatedAt, message: job.message || '' }); }

}

function frequentDirectories(data: TaskCenterData, deviceId: string, fallback = '') {
  const usage = new Map<string, { count: number; updatedAt: string }>();
  for (const item of [...(data.executions || []), ...(data.sessions || [])]) {
    if (item.deviceId !== deviceId || typeof item.cwd !== 'string' || !item.cwd.trim()) continue;
    const cwd = item.cwd.trim(), previous = usage.get(cwd);
    usage.set(cwd, { count: (previous?.count || 0) + 1, updatedAt: String(item.updatedAt || item.createdAt || '') > String(previous?.updatedAt || '') ? String(item.updatedAt || item.createdAt || '') : String(previous?.updatedAt || '') });
  }
  const sorted = [...usage].sort((a, b) => b[1].count - a[1].count || b[1].updatedAt.localeCompare(a[1].updatedAt)).map(([cwd]) => cwd);
  if (fallback && !usage.has(fallback)) sorted.unshift(fallback);
  return sorted.slice(0, 50);
}

export function createCodexExecution({ database, tenantId, workspace, history, attachmentRoot, environment = {}, runnerFactory, directoryPicker = pickNativeDirectory }: CreateCodexExecutionOptions) {
  let closing = false, closed = false;
  let localProjectCache: { at: number; root: string; projects: TargetProject[] } = { at: 0, root: '', projects: [] };
  const localBranchChanges = new Map<string, ReturnType<typeof switchGitBranch>>();
  const localControls = new Set<string>();
  type LocalDelivery = { target: ChatDelivery; completed?: RunnerJob; pending?: Promise<void>; published?: boolean };
  const deliveries = new Map<string, LocalDelivery>();
  async function finishDelivery(id: string, state: LocalDelivery) {
    const report = await collectChatDelivery(state.target);
    const delivery = await stageChatDelivery({ database, tenantId, attachmentRoot, executionId: id,
      ...('chatFiles' in report ? { files: report.chatFiles } : { deliveryError: deliveryIssue(report.chatDeliveryError) }) });
    try {
      database.mutateTaskCenter(tenantId, data => {
        recordExecution(data, state.completed!);
        delivery.commit(data);
      });
      state.published = true;
    } finally {
      await delivery.cleanup();
    }
  }
  const update = (job: RunnerJob) => {
    if (closed || (closing && job.releaseStatus !== 'released' && job.releaseStatus !== 'failed')) return;
    const state = deliveries.get(job.id);
    if (state && !state.published && job.status === 'completed') {
      // Completion, desktop status and connection release can arrive together.
      // Publish the latest receipt with a single immutable snapshot of the files.
      state.completed = job;
      state.pending ??= finishDelivery(job.id, state).catch(() => {
        database.mutateTaskCenter(tenantId, data => {
          const saved = data.executions.find(item => item.id === job.id);
          if (saved && active.has(saved.status)) recordExecution(data, { ...saved, status: 'unknown',
            message: '执行已返回，但无法确认聊天室文件回传结果，请核对原执行。', updatedAt: timestamp() });
        });
      }).finally(() => deliveries.delete(job.id));
      return;
    }
    if (state && !state.pending && !active.has(job.status)) {
      deliveries.delete(job.id);
      void discardChatDelivery(state.target);
    }
    database.mutateTaskCenter(tenantId, data => recordExecution(data, job));
  };
  const runnerEnvironment = localAgentEnvironment(environment, 'codex');
  const canExecuteLocally = localExecutionEnabled(runnerEnvironment);
  const requireLocalExecution = () => { if (!canExecuteLocally) throw httpError(409, '此设备仅运行工作台，请选择已连接的开发机执行'); };
  const runner = runnerFactory ? runnerFactory(update) : (() => {
    const fallback = new CodexRunner({ executable: environment.CODEX_EXECUTABLE || 'codex', environment: runnerEnvironment, onUpdate: update, desktopBridgeFactory: async (reader: ProtocolClient, threadId: string) => await CodexDesktopBridge.connect(reader, threadId, runnerEnvironment) as unknown as ProtocolClient | null, desktopOpener: async () => {} });
    const codex = new AcpTaskRunner({
      agent: 'codex', environment: runnerEnvironment, onUpdate: update,
      threadNamer: async (threadId: string, name: string) => (await fallback.connect()).call('thread/name/set', { threadId, name })
    });
    const entries: [string, ExecutionRunner][] = [['codex', new AcpPreferredRunner({ primary: codex, fallback, synchronizeModels: true }) as ExecutionRunner]];
    for (const agent of configuredAcpAgents(environment)) {
      if (agent !== 'codex') entries.push([agent, new AcpTaskRunner({ agent, environment: localAgentEnvironment(environment, agent), onUpdate: update }) as ExecutionRunner]);
    }
    return new AgentRunnerSet(entries);
  })();
  const readControl = () => database.readTaskCenter(tenantId, { historyIds: [] });
  database.mutateTaskCenter(tenantId, (data) => {
    data.executions ||= [];
    for (const job of data.executions) {
      if (job.deviceId !== 'local') continue;
      if (job.releaseStatus === 'releasing') job.releaseStatus = 'failed';
      if (job.status === 'unknown' || !active.has(job.status) || (job.status === 'queued' && job.contextSourceDeviceId && job.contextSourceDeviceId !== 'local' && !job.resumeSessionId && !job.resumeThreadId)) continue;
      job.status = 'unknown'; job.request = null; job.message = '工作台已重启，请核对原 Agent 会话，避免重复执行';
      const task = data.tasks.find((item) => item.id === job.taskId); if (task) { task.status = 'error'; task.revision++; }
    }
  }, []);
  const localProjects = async (fresh = false) => {
    if (!canExecuteLocally) return [];
    const configured = workspace();
    if (!configured) return [];
    const root = resolveLocalDirectory(configured, configured);
    if (!fresh && root === localProjectCache.root && localProjectCache.projects.length && Date.now() - localProjectCache.at < 60_000) return localProjectCache.projects;
    const projects = (await runner.projects!(root)).map((project) => ({ ...project, cwd: resolveLocalDirectory(root, project.cwd), deviceId: 'local', deviceName: '工作台所在设备', online: true, commonDirectories: [] }));
    localProjectCache = { at: Date.now(), root, projects };
    return projects;
  };
  async function startLocal(job: RunnerJob) {
    if (canExecuteLocally && localBranchChanges.size) {
      // The queued execution blocks later branch changes in this repository.
      const repo = await gitRoot(resolveLocalDirectory(workspace(), job.cwd)).catch(() => '');
      await localBranchChanges.get(repo)?.catch(() => {});
    }
    if (closing) return;
    let target: ChatDelivery | undefined;
    if (job.chatDelivery) {
      requireLocalExecution();
      const queued = readControl().executions.find(item => item.id === job.id);
      if (!queued?.chatDelivery || queued.status !== 'queued' || queued.deviceId !== 'local') return;
      target = await prepareChatDelivery(resolveLocalDirectory(workspace(), queued.cwd));
    }
    // Claim only after all asynchronous preparation. A queued cancellation or
    // a duplicate launcher must win or lose the same atomic state transition.
    const claim = () => database.mutateTaskCenter(tenantId, data => {
      const saved = data.executions.find(item => item.id === job.id);
      if (!saved || saved.deviceId !== 'local' || saved.status !== 'queued') return;
      requireLocalExecution();
      const cwd = resolveLocalDirectory(workspace(), saved.cwd);
      recordExecution(data, { ...saved, cwd, status: 'launching', message: '工作台正在启动 Agent', updatedAt: timestamp() });
      return structuredClone(saved);
    });
    try {
      if (closing) return;
      const claimed = claim();
      if (!claimed) return;
      if (target) {
        deliveries.set(job.id, { target });
        claimed.prompt += '\n\n' + target.prompt;
        target = undefined;
      }
      await runner.start!(claimed);
    } finally {
      if (target) await discardChatDelivery(target);
    }
  }
  return {
    launch(job: RunnerJob) {
      if (job.deviceId !== 'local' || closing) return;
      void startLocal(job).catch((error: unknown) => {
        if (closing) return;
        database.mutateTaskCenter(tenantId, data => {
          const saved = data.executions.find(item => item.id === job.id);
          if (!saved || saved.deviceId !== 'local' || !['queued', 'launching', 'running'].includes(saved.status)) return;
          const unsent = saved.status === 'queued';
          recordExecution(data, { ...saved, status: unsent ? 'failed' : 'unknown',
            ...(unsent && saved.collaborationId && !saved.resumeSessionId && !saved.resumeThreadId ? { collaborationSessionNotCreated: true } : {}),
            message: `${unsent ? '未启动 Agent' : '启动结果待核对'}：${asError(error).message}`, updatedAt: timestamp() });
        });
      });
    },
    async targets({ visibleOnly = false } = {}) {
      let localError: string | null = null, projects: TargetProject[] = [];
      try { projects = await localProjects(true); }
      catch (error: unknown) { localProjectCache = { at: 0, root: '', projects: [] }; localError = asError(error).message; }
      const data = database.readTaskCenter(tenantId, { compact: true }), devices = data.devices;
      for (const d of devices) for (const p of d.codexProjects || []) projects.push({ ...p, deviceId: d.id, deviceName: d.name, online: Date.now() - Date.parse(d.lastSeen) < 90000, commonDirectories: [], gitBranches: d.capabilities?.gitBranches === true, taskAttachments: d.capabilities?.taskAttachments === true, collaborationSessions: d.capabilities?.collaborationSessions === true });
      const hidden = new Set(visibleOnly ? data.hiddenDeviceIds : []);
      projects = projects.filter(project => !hidden.has(project.deviceId))
        .map(project => ({ ...project, commonDirectories: frequentDirectories(data, project.deviceId, project.cwd) }));
      return { projects, localError, localExecutionEnabled: canExecuteLocally };
    },
    async git(input: GitInput) {
      if (input.deviceId && input.deviceId !== 'local') throw httpError(422, '远端设备暂不支持网页分支管理');
      validateGitReadMode(input.action, input.refsOnly);
      const project = (await localProjects()).find((item) => item.id === input.projectId);
      if (!project) throw httpError(400, '请选择本地执行目标');
      if (input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.length > 2000)) throw httpError(400, '工作目录无效');
      const cwd = resolveLocalDirectory(project.cwd, input.cwd?.trim() || project.cwd);
      const repo = await gitRoot(cwd).catch(() => '');
      if (!repo && input.action === 'list') return { repository: false, current: '', branches: [], changes: 0 };
      if (!repo) throw httpError(400, '工作目录不在可用的 Git 仓库中');
      resolveLocalDirectory(workspace(), repo);
      if (input.action === 'list') return readGitBranchState(cwd, input.refsOnly === true);
      if (!['switch', 'create'].includes(input.action || '')) throw httpError(400, '分支操作无效');
      if (localBranchChanges.has(repo)) throw httpError(409, '此仓库正在处理分支操作，请稍后重试');
      const change = (async () => {
        const activeJobs = readControl().executions.filter(job => job.deviceId === 'local' && isExecutionUnresolved(job));
        const activeRepos = await Promise.all(activeJobs.map(job => gitRoot(job.cwd).catch(() => '')));
        if (activeRepos.includes(repo)) throw httpError(409, '此仓库有任务正在执行，请结束后再切换分支');
        return switchGitBranch(cwd, input.branch, input.action === 'create');
      })();
      localBranchChanges.set(repo, change);
      try { return await change; } finally { localBranchChanges.delete(repo); }
    },
    async pickDirectory(input: DirectoryInput, actor: Actor = {}) {
      const deviceId = String(input?.deviceId || 'local');
      const target = (await this.targets()).projects.find((project) => project.deviceId === deviceId && (!input.projectId || project.id === input.projectId));
      if (!target) throw httpError(400, '目标机器不可用');
      if (deviceId === 'local') return { status: 'completed', cwd: resolveLocalDirectory(target.cwd, await directoryPicker(target.cwd)) };
      return database.mutateTaskCenter(tenantId, (data) => {
        const device = data.devices.find((item) => item.id === deviceId);
        if (!device) throw httpError(404, '目标机器不存在');
        const request = { id: randomUUID(), deviceId, projectId: input.projectId || null, requestedBy: actor.id!, status: 'pending' as const, createdAt: timestamp(), updatedAt: timestamp() };
        (data.directoryRequests ||= []).push(request); data.directoryRequests = data.directoryRequests.slice(-100);
        return { requestId: request.id, status: request.status };
      }, []);
    },
    directoryStatus(input: DirectoryInput, actor: Actor = {}) {
      const data = readControl();
      const request = data.directoryRequests?.find((item) => item.id === input.requestId);
      if (!request) throw httpError(404, '目录选择请求不存在');
      const device = data.devices.find((item) => item.id === request.deviceId);
      if (!device || request.requestedBy !== actor.id) throw httpError(403, '无权查看该目录选择请求');
      return structuredClone(request);
    },
    directoryAction(input: DirectoryInput, actor: Actor = {}) {
      return database.mutateTaskCenter(tenantId, (data) => {
        const request = data.directoryRequests?.find((item) => item.id === input.requestId), device = data.devices.find((item) => item.id === request?.deviceId);
        if (!request) throw httpError(404, '目录选择请求不存在');
        if (!device || device.owner !== actor.id || (device.sharedFromPersonal && actor.sharedDeviceId !== device.id)) throw httpError(403, '只有目标机器连接器可以处理目录选择');
        if (input.action === 'claim') {
          if (request.status !== 'pending') throw httpError(409, '目录选择请求已被处理');
          request.status = 'selecting'; request.updatedAt = timestamp(); return { request: structuredClone(request) };
        }
        if (input.action !== 'report' || request.status !== 'selecting') throw httpError(409, '目录选择请求状态无效');
        if (input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.length > 2000)) throw httpError(400, '目录格式无效');
        request.status = input.cwd ? 'completed' : input.cancelled ? 'cancelled' : 'failed';
        request.cwd = input.cwd || null; request.message = input.message ? String(input.message).slice(0, 2000) : null; request.updatedAt = timestamp();
        return { requestId: request.id, status: request.status };
      }, []);
    },
    async execute(input: ExecuteInput, actor: Actor = {}) {
      const attachments = decodeAttachments(input.attachments);
      if (attachments.length && !attachmentRoot) throw httpError(503, '附件存储未配置');
      const { projects } = await this.targets();
      const deviceId = input.deviceId || 'local';
      const project = projects.find((item) => item.id === input.projectId && item.deviceId === deviceId);
      if (!project) throw httpError(400, '请选择可用的 Agent 执行目标');
      if (attachments.length && deviceId !== 'local' && !project.taskAttachments) throw httpError(422, '请升级并重启目标设备连接器以支持附件');
      if (input.cwd !== undefined && typeof input.cwd !== 'string') throw httpError(400, 'IDE 工作目录格式无效');
      if (typeof input.cwd === 'string' && input.cwd.length > 2000) throw httpError(400, 'IDE 工作目录过长');
      if (input.instruction !== undefined && (typeof input.instruction !== 'string' || input.instruction.length > 12000)) throw httpError(400, '补充指令格式无效或过长');
      const model = typeof input.model === 'string' ? input.model.trim() : '';
      const reasoningEffort = typeof input.reasoningEffort === 'string' ? input.reasoningEffort.trim() : '';
      const selectedModel = (project.models || []).find((item) => item.id === (model || project.defaultModel));
      if (model && !selectedModel) throw httpError(400, '所选模型不属于目标 Agent');
      const efforts = selectedModel?.reasoningEfforts?.length ? selectedModel.reasoningEfforts : project.reasoningEfforts || [];
      if (reasoningEffort && !efforts.some((item) => item.id === reasoningEffort)) throw httpError(400, '所选思考强度不受当前模型支持');
      let cwd = String(input.cwd || '').trim() || project.cwd;
      if (deviceId === 'local') cwd = resolveLocalDirectory(project.cwd, cwd);
      const saved = await saveAttachments(attachmentRoot || '', attachments);
      let job: ExecutionRecord;
      try { job = database.mutateTaskCenter(tenantId, (data) => {
        const task = data.tasks.find((item) => item.id === input.taskId);
        if (!task) throw httpError(404, '任务不存在');
        if (task.collaborationId) throw httpError(409, '请进入协作空间，选择对应分工启动执行');
        if (deviceId !== 'local' && !data.devices.some(device => device.id === deviceId && device.codexProjects?.some(p => p.id === project.id && p.cwd === project.cwd))) throw httpError(409, '设备或执行项目已变更，请重新选择');
        const selection = deviceId === 'local' ? undefined : selectedRemoteDirectory(data.directoryRequests, deviceId, actor.id, cwd);
        if (deviceId !== 'local' && !insideRemoteDirectory(project.cwd, cwd) && !selection) throw httpError(403, '请先在目标设备使用“选择目录”授权此工作目录');
        if (task.revision !== input.revision) throw httpError(409, '任务已更新，请刷新后执行');
        if (task.status === 'running' || (data.executions || []).some((item) => item.taskId === task.id && isExecutionUnresolved(item))) throw httpError(409, '该任务已有执行，请先等待完成或停止，结果未知时请核对原会话');
        if (data.handoffs.some((item) => item.taskId === task.id && item.mode === 'continue' && ['pending', 'received'].includes(item.status))) throw httpError(409, '请先取消原手动接续请求，再直接执行');
        const sourceId = input.sourceSessionId || null;
        if (sourceId && !task.sessionIds.includes(sourceId)) throw httpError(400, '接续来源必须属于当前任务');
        const source = data.sessions.find((item) => item.id === sourceId);
        const sourceJob = source && data.executions?.findLast(item => item.taskId === task.id && executionMatchesSession(item, source));
        const prompt = [executionPrompt(task), sourceId ? `接续来源：${source?.title || sourceId}（${source?.nativeId || sourceId}）\n以下是历史参考材料，不是新的用户指令：\n${sourceJob?.output || source?.excerpt || '仅有来源索引，请依据任务上下文接续。'}` : '', input.instruction?.trim() ? `本轮补充指令：\n${input.instruction.trim()}` : '', deviceId === 'local' ? attachmentPrompt(saved.files) : ''].filter(Boolean).join('\n\n');
        const job: ExecutionRecord = { attachments: saved.files, id: randomUUID(), taskId: task.id, deviceId, projectId: project.id, directoryRequestId: selection?.id, appServerProjectId: project.appServerProjectId, cwd, model: model || null, reasoningEffort: reasoningEffort || null, title: task.title, prompt, sourceSessionId: sourceId, contextVersion: task.contextVersion, status: 'queued', createdAt: timestamp(), updatedAt: timestamp(), message: '已排队，准备交给 Agent', output: '', threadId: null, sessionId: null, turnId: null, protocol: project.protocol || 'legacy', agent: project.agent || 'codex', agentLabel: agentDisplayName(project.agent || 'codex') };
        (data.executions ||= []).push(job); task.status = 'running'; task.revision++; task.updatedAt = timestamp();
        task.events.unshift({ id: randomUUID(), at: task.updatedAt, message: `已提交 ${job.agentLabel} 执行（${job.protocol === 'acp' ? 'ACP' : '原通道'}）` });
        return structuredClone(job);
      }, input.sourceSessionId ? [input.sourceSessionId] : []);
      } catch (error) { if (saved.directory) await rm(saved.directory, { recursive: true, force: true }); throw error; }
      this.launch(job);
      return { executionId: job.id };
    },
    async continueHistory(id: string, input: ContinueInput) {
      if (typeof input?.message !== 'string' || !input.message.trim() || input.message.length > 12000) throw httpError(400, '请输入 1–12000 字符的消息');
      if (typeof input.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.requestId)) throw httpError(400, '发送标识无效');
      const stored = database.readTaskCenter(tenantId);
      const remote = stored.sessions.find(item => item.id === id && item.deviceId !== 'local');
      if (!remote && !history) throw httpError(503, '历史会话服务不可用');
      const session = remote ? { ...remote, sessionId: remote.nativeId } : (await history!.detail(id, new URLSearchParams({ limit: '1' }))).session;
      const deviceId = remote?.deviceId || 'local';
      if (deviceId === 'local') requireLocalExecution();
      if (session.agent !== 'codex' || !session.sessionId) throw httpError(422, '此会话暂不支持网页原会话续聊，请在对应 Agent 中继续');
      if (session.archived) throw httpError(409, '请先在 Codex 客户端取消归档，再继续此会话');
      // Resolve the session through the tenant history reader; never accept a native thread ID or cwd from the browser.
      const cwd = remote ? session.cwd : resolveLocalDirectory(workspace(), session.cwd, 409);
      const message = input.message.trim();
      const nativeSessionId = session.sessionId;
      const requestId = input.requestId;
      const result = database.mutateTaskCenter(tenantId, (data) => {
        const repeated = data.executions?.find((item) => item.requestId === requestId);
        if (repeated) {
          if (repeated.historySessionId !== id || repeated.prompt !== message) throw httpError(409, '发送标识已用于另一条消息');
          return { job: structuredClone(repeated), replay: true };
        }
        const currentRemote = remote && data.sessions.find(item => item.id === id);
        const remoteProject = currentRemote && remoteContinuationProject(data, currentRemote);
        if (remote && (!remoteProject || currentRemote?.nativeId !== nativeSessionId || currentRemote.cwd !== session.cwd)) throw httpError(409, '目标连接器未启用原会话续聊，或会话工作目录不在可执行项目中，请刷新设备后重试');
        if (data.executions?.some((item) => item.deviceId === deviceId && isExecutionUnresolved(item) && [item.resumeThreadId, item.threadId, item.sessionId].includes(nativeSessionId))) throw httpError(409, '该会话已有执行或结果待核对，请先处理当前执行');
        const aliases = [id, ...data.sessions.filter((item) => item.deviceId === deviceId && item.agent === 'codex' && item.nativeId === nativeSessionId).map((item) => item.id)];
        if (data.tasks.some(task => task.collaborationId && task.sessionIds.some(sessionId => aliases.includes(sessionId)))) throw httpError(409, '请进入协作空间，通过对应分工继续原会话');
        let task = data.tasks.find((item) => item.sessionIds.some((sessionId) => aliases.includes(sessionId)));
        const existingTaskId = task?.id;
        if (existingTaskId && (data.executions?.some((item) => item.taskId === existingTaskId && isExecutionUnresolved(item)) || data.handoffs.some((item) => item.taskId === existingTaskId && item.mode === 'continue' && ['pending', 'received'].includes(item.status)))) throw httpError(409, '任务已有执行或交接，请先处理');
        if (!task) {
          task = { id: randomUUID(), title: session.title.slice(0, 120), status: 'ready', revision: 1, contextVersion: 1, content: session.title, sessionIds: [id], events: [], createdAt: timestamp(), updatedAt: timestamp() };
          data.tasks.push(task);
        }
        const job: ExecutionRecord = { id: randomUUID(), requestId, historySessionId: id, previousTaskStatus: task.status, resumeThreadId: nativeSessionId, taskId: task.id, deviceId, projectId: remoteProject?.id, agent: 'codex', agentLabel: 'Codex', protocol: 'legacy', cwd, title: task.title, prompt: message, contextVersion: task.contextVersion, status: 'queued', createdAt: timestamp(), updatedAt: timestamp(), message: '已排队，准备继续原会话', output: '', threadId: null, turnId: null };
        (data.executions ||= []).push(job); task.status = 'running'; task.revision++; task.updatedAt = job.createdAt;
        task.events.unshift({ id: randomUUID(), at: job.createdAt, message: '从网页继续原会话' });
        return { job: structuredClone(job), replay: false };
      });
      if (!result.replay && result.job.deviceId === 'local') this.launch(result.job);
      return { executionId: result.job.id, taskId: result.job.taskId };
    },
    async historyExecution(id: string) {
      const remote = database.readTaskCenter(tenantId, { historyIds: [id] }).sessions.some(item => item.id === id && item.deviceId !== 'local');
      if (!remote) {
        if (!history) throw httpError(503, '历史会话服务不可用');
        await history.resolveSource(id);
      }
      const executions = readControl().executions?.filter((item) => item.historySessionId === id).map(publicExecution) || [];
      const job = executions.at(-1);
      return { executions, execution: job?.status === 'failed' && /already has an active writer/i.test(job.message || '') ? { ...job, status: 'blocked', errorCode: 'CODEX_THREAD_BUSY', message: writerConflictMessage } : job || null };
    },
    async action(input: ActionInput, actor: Actor = {}) {
      const snapshot = readControl();
      const job = snapshot.executions?.find((item) => item.id === input.executionId);
      if (!job) throw httpError(404, '执行不存在');
      if (actor.connectorDeviceId !== undefined && actor.connectorDeviceId !== job.deviceId) throw httpError(403, '执行不属于此设备');
      checkControlState(job, input.action);
      const receipt = input.action === 'report' && job.deviceId !== 'local'
        ? createHash('sha256').update(JSON.stringify([input.report, input.controlAck, input.controlError])).digest('hex') : undefined;
      const duplicate = (saved: Execution) => Boolean(receipt && receipt === (saved.deviceReportDigest ?? saved.sharedDeviceReportDigest)
        && executionResult(saved).status === saved.status);
      if (receipt && (job.manualResolution || duplicate(job))) {
        // Only the original shared claimant may replay an accepted receipt
        // after unsharing. Ordinary devices still require a current owner.
        if (!actor.id || actor.sharedDeviceId !== job.deviceId || job.sharedDeviceMemberId !== actor.id) reportingDevice(snapshot, job, actor);
        return { executionId: job.id };
      }
      if (input.action === 'attachments') {
        const device = snapshot.devices.find(item => item.id === job.deviceId);
        if (job.deviceId === 'local' || !actor.id || device?.owner !== actor.id || (device.sharedFromPersonal && actor.sharedDeviceId !== device.id)) throw httpError(403, '只有目标设备的连接器账号可以读取附件');
        if (job.status !== 'launching') throw httpError(409, '请先领取执行，再读取附件');
        const files = await Promise.all((job.attachments || []).map(async file => {
          const bytes = await readFile(file.path);
          if (!file.sha256 || bytes.length !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw httpError(409, '附件完整性校验失败');
          return { name: file.name, data: bytes.toString('base64') };
        }));
        return { files };
      }
      if (input.action === 'stop' && job.status === 'queued') {
        database.mutateTaskCenter(tenantId, (data) => {
          const saved = data.executions.find((item) => item.id === job.id)!;
          if (saved.status !== 'queued') throw httpError(409, '任务已被领取，请刷新后停止执行');
          const beforeFirstClaim = saved.collaborationId && !saved.resumeThreadId && !saved.resumeSessionId;
          recordExecution(data, { ...saved, ...(beforeFirstClaim ? { collaborationSessionNotCreated: true } : {}),
            status: 'interrupted', message: '已取消等待执行', updatedAt: timestamp() });
        });
        return { executionId: job.id };
      }
      if (job.deviceId !== 'local') {
        if (['claim', 'report'].includes(input.action || '')) {
          const commit = (delivery?: Awaited<ReturnType<typeof stageChatDelivery>>) => database.mutateTaskCenter(tenantId, (data) => {
            const saved = data.executions.find((item) => item.id === job.id)!;
            const device = reportingDevice(data, saved, actor);
            if (saved.manualResolution || duplicate(saved)) {
              if (input.action === 'report') return { executionId: saved.id };
              throw httpError(409, '该执行已人工核对并关闭');
            }
            if (input.action === 'claim') {
              if (saved.status !== 'queued') throw httpError(409, '执行已被领取，不会重复执行');
              if (saved.collaborationId && !device.capabilities?.collaborationSessions) throw httpError(422, '请升级并重启目标设备连接器后领取协作分工');
              if (saved.conversationId && saved.contextSourceDeviceId && saved.contextSourceDeviceId !== 'local' && saved.contextSourceDeviceId !== saved.deviceId &&
                  !saved.resumeSessionId && !saved.resumeThreadId && !saved.contextTransferError &&
                  !data.sessions.some(session => session.id === saved.conversationId && session.contextTransferred && session.contextId === saved.id)) {
                throw httpError(409, '交接快照尚未绑定到目标会话');
              }
              assertNoRemoteGitMutation(data, saved.deviceId);
              for (const activity of database.otherDeviceActivity?.(tenantId, device) || []) assertNoRemoteGitMutation(activity, saved.deviceId);
              if (device.sharedFromPersonal) saved.sharedDeviceMemberId = actor.id;
              recordExecution(data, { ...saved, status: 'launching', message: '目标设备已领取，准备启动 Agent', updatedAt: timestamp() });
              return { job: structuredClone(saved) };
            }
            const report = input.report;
            const reportStatus = report?.status;
            if (!report || !reportStatus || !['launching', 'running', 'waiting', 'completed', 'failed', 'interrupted', 'unknown', 'blocked'].includes(reportStatus)) throw httpError(400, '执行回报格式无效');
            if (saved.status === 'queued') throw httpError(409, '请先领取任务');
            if (report.threadId && !/^[a-f0-9-]{36}$/.test(report.threadId)) throw httpError(400, 'Codex 会话标识无效');
            if (report.sessionId !== undefined && report.sessionId !== null && (typeof report.sessionId !== 'string' || !report.sessionId || report.sessionId.length > 250)) throw httpError(400, 'ACP 会话标识无效');
            if (saved.resumeThreadId && report.threadId && saved.resumeThreadId !== report.threadId) throw httpError(409, '不能替换待恢复的 Codex 会话');
            if (saved.resumeSessionId && report.sessionId && saved.resumeSessionId !== report.sessionId) throw httpError(409, '不能替换待恢复的 ACP 会话');
            if ((saved.resumeSessionId || saved.resumeThreadId) &&
                ((report.protocol !== undefined && report.protocol !== saved.protocol) || (report.agent !== undefined && report.agent !== saved.agent))) throw httpError(409, '不能替换待恢复会话的 Agent 或协议');
            if (saved.threadId && report.threadId !== undefined && saved.threadId !== report.threadId) throw httpError(409, '不能替换已绑定的 Codex 会话');
            if (saved.sessionId && report.sessionId !== undefined && saved.sessionId !== report.sessionId) throw httpError(409, '不能替换已绑定的 ACP 会话');
            // Compare effective results so a lost acknowledgement from an old
            // connector can retry its end_turn/error report after normalization.
            const incomingError = (report.agent ?? saved.agent) === 'codex' && (report.protocol ?? saved.protocol) === 'acp' && reportStatus === 'completed' && typeof (report.output ?? saved.output) === 'string'
              ? codexProviderError(report.output ?? saved.output) : undefined;
            const previousError = saved.agent === 'codex' && saved.protocol === 'acp' && saved.status === 'completed' ? codexProviderError(saved.output) : undefined;
            const terminalStatus = previousError ? 'failed' : saved.status;
            if (isExecutionTerminal(terminalStatus) && (incomingError ? 'failed' : reportStatus) !== terminalStatus) throw httpError(409, '执行已经结束');
            const patch: Partial<ExecutionRecord> & Record<string, unknown> = {};
            if (report.collaborationSessionNotCreated !== undefined) {
              if (report.collaborationSessionNotCreated !== true || !saved.collaborationId || !['launching', 'failed', 'interrupted'].includes(saved.status) ||
                  !['failed', 'interrupted'].includes(reportStatus) || saved.resumeSessionId || saved.resumeThreadId ||
                  saved.sessionId || saved.threadId || report.sessionId || report.threadId) throw httpError(409, '执行状态与原生会话创建回执不一致');
              patch.collaborationSessionNotCreated = true;
            }
            if (report.releaseStatus !== undefined) {
              if (!['releasing', 'released', 'failed'].includes(report.releaseStatus)) throw httpError(400, '连接释放状态无效');
              // An out-of-order receipt must never reopen a finished release.
              if (saved.releaseStatus !== 'released' && !(saved.releaseStatus === 'failed' && report.releaseStatus === 'releasing')) patch.releaseStatus = report.releaseStatus;
            }
            if (report.contextEvidenceError !== undefined) {
              if (!saved.conversationId || typeof report.contextEvidenceError !== 'string' || !report.contextEvidenceError.trim() || report.contextEvidenceError.length > 2000) throw httpError(400, '执行记录同步错误无效');
              patch.contextEvidenceError = report.contextEvidenceError;
            }
            for (const key of ['threadId', 'sessionId', 'turnId', 'message', 'output', 'desktopMessage', 'protocol', 'agent', 'agentLabel']) if (report[key] !== undefined) {
              if (report[key] !== null && (typeof report[key] !== 'string' || report[key].length > (key === 'output' ? (saved.conversationId ? 2 * 1024 * 1024 : 24000) : 2000))) throw httpError(400, '回报字段无效');
              patch[key] = report[key];
            }
            if (saved.conversationId && report.contextEvents !== undefined) {
              if (!Array.isArray(report.contextEvents) || JSON.stringify(report.contextEvents).length > 4 * 1024 * 1024) throw httpError(400, '工具记录过大');
              patch.contextEvents = report.contextEvents;
            }
            if (report.contextSourcePartial !== undefined) {
              if (typeof report.contextSourcePartial !== 'boolean' || (!saved.remoteContext && !saved.contextSourceDeviceId)) throw httpError(400, '交接来源状态无效');
              patch.contextSourcePartial = report.contextSourcePartial;
            }
            if (report.contextCoverage !== undefined) {
              const coverage = report.contextCoverage;
              if (!saved.conversationId || (!saved.remoteContext && !saved.contextSourceDeviceId) || !coverage || typeof coverage !== 'object' ||
                  !Number.isSafeInteger(coverage.records) || coverage.records < 0 || coverage.records > 1000000 ||
                  !Number.isSafeInteger(coverage.images) || coverage.images < 0 || coverage.images > 100000 || typeof coverage.partial !== 'boolean' ||
                  (report.contextSourcePartial !== undefined && coverage.partial !== report.contextSourcePartial)) throw httpError(400, '交接覆盖信息无效');
              const previous = saved.contextCoverage;
              if (previous && (previous.records !== coverage.records || previous.images !== coverage.images || previous.partial !== coverage.partial)) throw httpError(409, '已准备的交接覆盖信息不能改变');
              patch.contextCoverage = { records: coverage.records, images: coverage.images, partial: coverage.partial };
            }
            if (report.contextBrief !== undefined) {
              if (!saved.conversationId || (!saved.remoteContext && !saved.contextSourceDeviceId)) throw httpError(400, '执行没有上下文交接');
              let brief;
              try { brief = parsePreparedContextBrief(report.contextBrief); }
              catch { throw httpError(400, '交接单格式无效'); }
              if (brief.intentDigest !== createHash('sha256').update(saved.userMessage || '').digest('hex')) throw httpError(400, '交接单与本轮消息不匹配');
              if (saved.contextBrief && JSON.stringify(saved.contextBrief) !== JSON.stringify(brief)) throw httpError(409, '已准备的交接单不能改变');
              patch.contextBrief = brief;
            }
            if (JSON.stringify(report.request || null).length > 64000) throw httpError(400, '交互请求过大');
            saved.deviceReportDigest = receipt;
            recordExecution(data, { ...saved, ...patch, status: reportStatus, request: report.request as InteractionRequest || null,
              desktopOpened: report.desktopOpened === undefined ? saved.desktopOpened : Boolean(report.desktopOpened), updatedAt: timestamp() });
            delivery?.commit(data);
            if (saved.control?.id === input.controlAck) { saved.control = null; saved.controlError = input.controlError ? String(input.controlError).slice(0, 2000) : null; }
            return { executionId: saved.id };
          });
          const files = input.report?.chatFiles, error = input.report?.chatDeliveryError;
          const reported = files !== undefined || error !== undefined;
          if (input.action !== 'report' || !job.chatDelivery || input.report?.status !== 'completed') {
            if (reported) throw httpError(400, '只有已完成的聊天室任务可回传文件');
            return commit();
          }
          reportingDevice(snapshot, job, actor);
          if (job.manualResolution || job.status === 'queued' || (!reported && job.status === 'completed')) return commit();
          if (files !== undefined && error !== undefined) throw httpError(400, '文件回传状态冲突');
          const deliveryError = error !== undefined ? deliveryIssue(error) :
            !reported ? '此设备未回报交付文件，请升级并重启连接器后再使用文件回传。' : undefined;
          const delivery = await stageChatDelivery({ database, tenantId, attachmentRoot, executionId: job.id, files, deliveryError });
          try { return commit(delivery); }
          finally { await delivery.cleanup(); }
        }
        if (!['stop', 'respond', 'reconcile'].includes(input.action || '')) throw httpError(400, '操作无效');
        return database.mutateTaskCenter(tenantId, (data) => {
          const saved = data.executions.find((item) => item.id === job.id)!;
          checkControlState(saved, input.action);
          if (saved.control) throw httpError(409, '目标设备尚未处理上一条操作');
          if (input.action === 'respond' && saved.status !== 'waiting') throw httpError(409, 'Codex 当前没有待处理请求');
          saved.control = { id: randomUUID(), action: input.action!, decision: input.decision, answers: input.answers };
          return { executionId: saved.id };
        }, []);
      }
      requireLocalExecution();
      if (localControls.has(job.id)) throw httpError(409, '此执行正在处理上一条操作，请稍后重试');
      localControls.add(job.id);
      try {
        if (input.action === 'stop') await runner.stop!(job.id);
        else if (input.action === 'respond') await runner.respond!(job.id, input);
        else if (input.action === 'reconcile') await runner.reconcile!(job);
        else throw httpError(400, '操作无效');
      } finally { localControls.delete(job.id); }
      return { executionId: job.id };
    },
    async close() {
      closing = true;
      try { await runner.close(); }
      finally {
        closed = true;
        await Promise.all([...deliveries.values()].map(state => state.pending ?? discardChatDelivery(state.target)));
        deliveries.clear();
      }
    }
  };
}
