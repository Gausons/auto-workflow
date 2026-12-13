import path from 'node:path';
import { attachmentPrompt, decodeAttachments, saveAttachments } from './taskWorkspace.js';
import { collectChatDelivery, discardChatDelivery, prepareChatDelivery, type ChatDelivery, type ChatDeliveryReport } from './chatDelivery.js';
import type { PreparedContextBrief } from '../shared/contextBriefTypes.js';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile, rename, realpath, rm, stat } from 'node:fs/promises';
import { CodexRunner, pickNativeDirectory } from './codexExecution.js';
import { boundedOutput } from './executionOutput.js';
import { syncRemoteGit, type GitReadClaim, type GitSnapshot } from './remoteGitWorker.js';
import { insideRemoteDirectory, resolveRemoteDirectory } from './remoteDirectory.js';
import { localAgentEnvironment } from './localExecution.js';
import { isAdditionalAcpAgent } from '../shared/acpAgents.js';
import { isExecutionTerminal } from '../shared/executionState.js';
import { AcpPreferredRunner, AcpTaskRunner, AgentRunnerSet, configuredAcpAgents } from './acpAgent.js';
import { contextPrompt, freezeContext, readContext, type ContextDelivery, type ContextEntry, type SessionContext } from './contextCompiler.js';
import { verifyBundle, verifySnapshot } from '@auto-workflow/context-engine';
import { detachSnapshot, restoreDetachedSnapshot, verifyDetachedManifest } from '@auto-workflow/context-engine/detached-bundle';
import { loadOrFreezeCapture } from '@auto-workflow/context-engine/capture-journal';
import type { AgentProject, ContextCoverage, ExecutionControl, PromptImageReference, RemoteContextHandoff, TaskCenterData } from '../shared/taskTypes.js';

interface RemoteJob {
  id: string; status?: string; deviceId?: string; projectId?: string; cwd?: string; agent?: string;
  sessionId?: string | null; threadId?: string | null; output?: string;
  historySessionId?: string; resumeThreadId?: string; resumeSessionId?: string; collaborationId?: string;
  collaborationSessionNotCreated?: true;
  protocol?: 'acp' | 'legacy';
  releaseStatus?: 'releasing' | 'released' | 'failed';
  request?: unknown; message?: string; desktopMessage?: string; control?: ExecutionControl | null; controlAck?: string; controlError?: string | null;
  conversationId?: string; contextDigest?: string; remoteContext?: RemoteContextHandoff; userMessage?: string;
  contextSourceDeviceId?: string;
  contextManifestVersion?: 3 | 4;
  contextTransferError?: string;
  directoryRequestId?: string;
  prompt?: string; contextMarkdownPath?: string; promptImages?: PromptImageReference[]; contextSourcePartial?: boolean;
  contextCoverage?: ContextCoverage;
  contextBrief?: PreparedContextBrief;
  attachments?: Array<{ path: string; name?: string; size?: number; sha256?: string }>;
  chatDelivery?: true;
  contextEvents?: unknown[];
  contextEvidenceError?: string;
}
type ChatReceipt = { digest: string } | { acknowledged: true };
type JournalEntry = RemoteJob & { reported?: true; chatReceipt?: ChatReceipt & { reported: boolean } };
type Request = (method: string, body?: unknown, endpoint?: string) => unknown;
interface RemoteRunner {
  projects(root: string): Promise<AgentProject[]>;
  start(job: RemoteJob): Promise<unknown> | unknown;
  respond(id: string, input: unknown): Promise<unknown>;
  stop(id: string): Promise<unknown>;
  reconcile(job: RemoteJob): Promise<unknown>;
  close(): void | Promise<void>;
}
interface WorkerOptions {
  environment?: NodeJS.ProcessEnv;
  request: Request;
  onPending?: () => void;
  signal?: AbortSignal;
  deviceId: string;
  directory: string;
  workspace: string;
  runnerFactory?: (update: (job: RemoteJob) => void) => unknown;
  directoryPicker?: (workspace: string) => Promise<string>;
  contextSource?: { catalog(): Promise<{ sessions: Array<{ id: string; sessionId?: string; agent: string; cwd: string; archived?: boolean }> }>; delivery: ContextDelivery };
}
type ErrorLike = Error & { code?: string };
const asError = (value: unknown): ErrorLike => value instanceof Error ? value as ErrorLike : new Error(String(value));
const isRemoteJob = (value: unknown): value is RemoteJob => Boolean(value && typeof value === 'object' && 'id' in value && typeof value.id === 'string');
// Older servers and pre-upgrade jobs must keep their original v3 wire format.
const manifestVersion = (job: RemoteJob) => job.contextManifestVersion === 4 ? 4 : 3;
const transferUrl = (job: RemoteJob, deviceId: string) =>
  `/api/conversations/${job.conversationId}/transfer?executionId=${job.id}&deviceId=${deviceId}&format=manifest-v${manifestVersion(job)}`;
const withoutNativeSession = (job: RemoteJob) => job.collaborationId && !job.sessionId && !job.threadId && !job.resumeSessionId && !job.resumeThreadId
  ? { collaborationSessionNotCreated: true as const } : {};

// Journals the last known native thread before reconnecting. Uncertain launches
// are reported for review rather than retried and possibly duplicated.
export class RemoteCodexWorker {
  pending: Map<string, RemoteJob>; saved: Map<string, RemoteJob>; published: Set<string>; queue: Promise<void>; loaded: boolean; storageError: unknown; runner: RemoteRunner; update: (job: RemoteJob) => void;
  request: Request; directoryPicker: (workspace: string) => Promise<string>; deviceId: string; directory: string; workspace: string;
  contextSource?: WorkerOptions['contextSource'];
  signal?: AbortSignal;
  private invoked = new Set<string>();
  private selections = new Set<string>();
  private deliveries = new Map<string, ChatDelivery>();
  private chatReceipts = new Map<string, ChatReceipt>();

  constructor({ request, signal, onPending, deviceId, directory, workspace, runnerFactory, directoryPicker = root => pickNativeDirectory(root, signal), contextSource, environment = process.env }: WorkerOptions) {
    this.request = request; this.deviceId = deviceId; this.directory = directory; this.workspace = workspace; this.directoryPicker = directoryPicker; this.contextSource = contextSource;
    this.signal = signal;
    this.pending = new Map(); this.saved = new Map(); this.published = new Set(); this.queue = Promise.resolve(); this.loaded = false;
    const update = (job: RemoteJob) => {
      const journal = structuredClone(job);
      this.saved.set(job.id, structuredClone(journal));
      this.queue = this.queue.then(() => this.persist(journal)).then(() => {
        this.pending.set(journal.id, journal); onPending?.();
      }).catch((error: unknown) => { this.storageError = error; });
    };
    this.runner = (runnerFactory ? runnerFactory(update) : (() => {
      const fallback = new CodexRunner({ executable: environment.CODEX_EXECUTABLE || 'codex', environment, onUpdate: update, desktopOpener: async () => {} });
      const codex = new AcpTaskRunner({ agent: 'codex', environment, onUpdate: update,
        threadNamer: async (threadId: string, name: string) => (await fallback.connect()).call('thread/name/set', { threadId, name }) });
      const entries: Array<[string, AcpPreferredRunner | AcpTaskRunner]> = [['codex', new AcpPreferredRunner({ primary: codex, fallback, synchronizeModels: true })]];
      for (const agent of configuredAcpAgents(environment)) {
        if (agent === 'codex') continue;
        const agentEnv = isAdditionalAcpAgent(agent) ? localAgentEnvironment(environment, agent) : environment;
        entries.push([agent, new AcpTaskRunner({ agent, environment: agentEnv, onUpdate: update })]);
      }
      return new AgentRunnerSet(entries);
    })()) as RemoteRunner;
    this.update = update;
  }
  async persist(job: RemoteJob, reported = false) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, job.id + '.json');
    const delivery = this.deliveries.get(job.id);
    if (delivery && job.status === 'completed') {
      // Freeze the first completion before publishing it. Later release updates
      // and retries reuse those bytes without retaining every file in memory.
      this.deliveries.delete(job.id);
      const bytes = JSON.stringify(await collectChatDelivery(delivery));
      await writeFile(file + '.delivery.pending', bytes, { mode: 0o600 });
      await rename(file + '.delivery.pending', file + '.delivery');
      this.chatReceipts.set(job.id, { digest: createHash('sha256').update(bytes).digest('hex') });
    } else if (delivery && ['interrupted', 'failed', 'blocked'].includes(job.status || '')) {
      this.deliveries.delete(job.id);
      await discardChatDelivery(delivery);
    }
    const receipt = this.chatReceipts.get(job.id);
    const journal: JournalEntry = receipt ? { ...job, chatReceipt: { ...receipt, reported } } : reported ? { ...job, reported: true } : job;
    await writeFile(file + '.pending', JSON.stringify(journal), { mode: 0o600 });
    await rename(file + '.pending', file);
  }
  private async readChatReceipt(id: string): Promise<ChatDeliveryReport | undefined> {
    const receipt = this.chatReceipts.get(id);
    if (receipt && 'acknowledged' in receipt) return;
    if (receipt) {
      try {
        const bytes = await readFile(path.join(this.directory, id + '.json.delivery'), 'utf8');
        if (createHash('sha256').update(bytes).digest('hex') === receipt.digest) return JSON.parse(bytes) as ChatDeliveryReport;
      } catch { /* A missing receipt must never trigger a fresh directory scan. */ }
    }
    return { chatDeliveryError: 'read' };
  }
  private async removeChatReceipt(id: string) {
    try { await rm(path.join(this.directory, id + '.json.delivery'), { force: true }); }
    catch { console.warn(`执行 ${id} 的文件已送达，临时副本清理失败，连接器重启时将重试`); }
  }
  private async acknowledgeReport(report: RemoteJob, completedDelivery: boolean) {
    // A release/control update may have been journaled while uploading. Keep
    // that newer status pending, but never upload the acknowledged bytes again.
    const current = this.pending.get(report.id);
    if (!current) return;
    if (!completedDelivery) {
      if (current === report) await this.persist(current, true);
      return;
    }
    const previous = this.chatReceipts.get(report.id);
    this.chatReceipts.set(report.id, { acknowledged: true });
    await this.persist(current, current === report);
    if (previous && 'digest' in previous) await this.removeChatReceipt(report.id);
  }
  private projectDiscovery = 0;
  private gitRoots?: { at: number; projects: Pick<AgentProject, 'id' | 'cwd'>[] };
  async projects() {
    const discovery = ++this.projectDiscovery;
    try {
      const projects = await this.runner.projects(this.workspace);
      if (discovery === this.projectDiscovery) this.gitRoots = { at: Date.now(), projects: projects.map(({ id, cwd }) => ({ id, cwd })) };
      return projects;
    } catch (error) {
      if (discovery === this.projectDiscovery) this.gitRoots = undefined;
      throw error;
    }
  }
  async validateTarget(job: RemoteJob, snapshot: TaskCenterData) {
    const project = (await this.projects()).find(item => item.id === job.projectId && (item.agent || 'codex') === (job.agent || 'codex'));
    const selection = snapshot.directoryRequests?.find(item => item.id === job.directoryRequestId);
    if (!project || !job.cwd) throw new Error('待执行项目不在本机允许的工作目录内');
    const selectedRoot = selection?.status === 'completed' && selection.deviceId === this.deviceId ? selection.cwd : null;
    const cwd = await resolveRemoteDirectory(job.cwd, [project.cwd, ...(selectedRoot ? [selectedRoot] : [])]);
    if (!(await stat(cwd)).isDirectory()) throw new Error('目标工作目录已不可用');
    if (job.historySessionId) {
      if (job.agent !== 'codex' || !job.resumeThreadId || !this.contextSource) throw new Error('原会话恢复信息不完整');
      const source = (await this.contextSource.catalog()).sessions.find(item => item.agent === 'codex' && item.sessionId === job.resumeThreadId);
      if (!source || source.archived || await realpath(source.cwd) !== await realpath(job.cwd)) throw new Error('原会话不存在、已归档或工作目录不匹配；未发送消息');
    }
    return cwd;
  }
  async originalContext(meta: RemoteContextHandoff, conversationId: string, sourceId: string) {
    if (!/^[a-f0-9]{64}$/.test(meta.sourceFreezeId)) throw new Error('远端来源快照标识无效');
    const root = path.join(this.directory, 'context');
    const file = path.join(root, `source-${meta.sourceFreezeId}.json`);
    const load = async () => {
      const saved = JSON.parse(await readFile(file, 'utf8')) as { sourceNativeId?: string; sourceAgent?: string; context?: SessionContext };
      if (saved.sourceNativeId !== meta.sourceNativeId || saved.sourceAgent !== meta.sourceAgent) throw new Error('远端冻结来源校验失败');
      try { return verifySnapshot(saved.context); } catch { throw new Error('远端冻结来源校验失败'); }
    };
    try { return await load(); }
    catch (caught: unknown) { if ((caught as NodeJS.ErrnoException).code !== 'ENOENT') throw caught; }
    if (meta.sourceFreezeId !== conversationId) throw new Error('远端冻结来源已丢失，不能改读变动后的原会话');
    if (!this.contextSource) throw new Error('远端历史服务不可用');
    const original = await readContext(this.contextSource.delivery, sourceId);
    if (!original.entries.length) throw new Error('远端原始会话没有可读取的记录');
    const context = freezeContext(original.entries, [sourceId], original.partial);
    await mkdir(root, { recursive: true, mode: 0o700 });
    try { await writeFile(file, JSON.stringify({ sourceNativeId: meta.sourceNativeId, sourceAgent: meta.sourceAgent, context }), { flag: 'wx', mode: 0o600 }); }
    catch (caught: unknown) { if ((caught as NodeJS.ErrnoException).code !== 'EEXIST') throw caught; return load(); }
    return context;
  }
  async sourceSnapshot(job: RemoteJob) {
    const meta = job.remoteContext;
    if (!meta || !this.contextSource || !job.conversationId || !job.userMessage || !job.contextDigest ||
      meta.sourceDeviceId !== this.deviceId || meta.contextDigest !== job.contextDigest || !/^[a-f0-9]{64}$/.test(meta.contextDigest)) throw new Error('远端交接元数据无效');
    const catalog = await this.contextSource.catalog();
    const source = catalog.sessions.find(item => item.agent === meta.sourceAgent && item.cwd === (meta.sourceCwd || job.cwd) && (item.sessionId || item.id) === meta.sourceNativeId);
    if (!source && meta.sourceFreezeId === job.conversationId) throw new Error('远端原始会话不存在，无法生成完整交接文件');
    const original = await this.originalContext(meta, job.conversationId, source?.id || '');
    const inherited: ContextEntry[] = [];
    for (let offset = 0, total = 1; offset < total;) {
      const page = await this.request('GET', undefined, `/api/conversations/${job.conversationId}/inherited?offset=${offset}`) as { messages?: ContextEntry[]; total?: number; digest?: string };
      if (page.digest !== meta.contextDigest || !Number.isSafeInteger(page.total) || page.total! < 0 || page.total! > 100000 || !Array.isArray(page.messages)) throw new Error('远端交接快照校验失败');
      total = page.total!;
      if (!page.messages.length && offset < total) throw new Error('远端交接快照缺少记录');
      for (const entry of page.messages) {
        if (!entry || !['user', 'assistant', 'tool_call', 'tool_result'].includes(entry.role) || typeof entry.text !== 'string' || typeof entry.source !== 'string') throw new Error('远端交接记录格式无效');
        inherited.push(entry);
      }
      offset += page.messages.length;
    }
    const supplemental = inherited.filter(entry => entry.source !== meta.sourceSessionId);
    return freezeContext([...original.entries, ...supplemental], [...original.sources, meta.sourceSessionId, ...new Set(supplemental.map(entry => entry.source))], original.partial);
  }
  async outboundSnapshot(job: RemoteJob) {
    const identity = createHash('sha256').update(JSON.stringify([job.id, job.conversationId, job.deviceId,
      job.contextSourceDeviceId, job.contextDigest, job.remoteContext])).digest('hex');
    return loadOrFreezeCapture(path.join(this.directory, 'context'), job.id, identity, () => this.sourceSnapshot(job));
  }
  async prepareContext(job: RemoteJob) {
    if (!job.conversationId || !job.userMessage || job.resumeSessionId || job.resumeThreadId) return job;
    let snapshot: SessionContext;
    if (job.contextSourceDeviceId && job.contextSourceDeviceId !== this.deviceId) {
      const result = await this.request('GET', undefined, transferUrl(job, this.deviceId)) as { ready?: boolean; context?: SessionContext; bundle?: unknown; manifest?: unknown };
      if (!result.ready || (!result.context && !result.bundle && !result.manifest)) throw new Error('跨设备交接包尚未送达');
      try {
        if (result.manifest) {
          const manifest = verifyDetachedManifest(result.manifest);
          const objects = new Map<string, Uint8Array>();
          for (const item of manifest.objects) {
            const raw = await this.request('GET', undefined, `/api/conversations/${job.conversationId}/transfer/objects/${item.digest}?executionId=${job.id}&deviceId=${this.deviceId}`);
            if (!(raw instanceof Uint8Array)) throw new Error('交接对象响应不是原始字节');
            objects.set(item.digest, raw);
          }
          snapshot = restoreDetachedSnapshot(manifest, objects);
        } else snapshot = result.bundle ? verifyBundle(result.bundle).snapshot : verifySnapshot(result.context);
      }
      catch { throw new Error('跨设备交接包校验失败'); }
    } else if (job.remoteContext) snapshot = await this.sourceSnapshot(job);
    else return job;
    const compiled = await contextPrompt(snapshot, job.userMessage, path.join(this.directory, 'context'));
    return { ...job, prompt: compiled.prompt, promptImages: compiled.images, contextMarkdownPath: compiled.markdownPath, contextBrief: compiled.preparedBrief, contextSourcePartial: snapshot.partial,
      contextCoverage: { records: snapshot.entries.length, images: compiled.images.length, partial: snapshot.partial } };
  }
  private flushing: Promise<void> | null = null;
  flush(): Promise<void> {
    if (!this.flushing) this.flushing = this.flushOnce().finally(() => { this.flushing = null; });
    return this.flushing;
  }
  private async flushOnce() {
    await this.queue; if (this.storageError) throw this.storageError;
    for (const [id, report] of this.pending) {
      // The full report remains in the durable journal. Evidence overflow must
      // neither block terminal status nor silently become a complete handoff.
      let wire = { ...report };
      if (report.conversationId && (JSON.stringify(report.contextEvents || []).length > 4 * 1024 * 1024 ||
          (report.output?.length || 0) > 2 * 1024 * 1024 || Buffer.byteLength(JSON.stringify(report)) > 7 * 1024 * 1024)) {
        const warning = '执行记录超过同步限制，完整记录保留在来源设备连接器日志中；记录未完整同步，暂不能带上下文新开会话。';
        wire = { ...report, contextEvents: [], output: '[执行正文未完整同步，请在来源设备核对完整记录]', contextEvidenceError: warning,
          message: `${report.message || ''}；${warning}`.slice(-2000) };
        // Images are already represented by the prepared handoff and coverage.
        delete wire.promptImages;
        delete wire.prompt;
      }
      for (const field of ['message', 'desktopMessage', 'controlError', 'contextEvidenceError'] as const) {
        if (wire[field]) wire[field] = boundedOutput(wire[field], 2000);
      }
      if (!wire.conversationId && wire.output) wire.output = boundedOutput(wire.output);
      const completedDelivery = report.chatDelivery === true && report.status === 'completed';
      if (completedDelivery) Object.assign(wire, await this.readChatReceipt(id));
      try {
        await this.request('POST', { action: 'report', executionId: id, report: wire, controlAck: wire.controlAck, controlError: wire.controlError }, '/api/task-center/execution-action');
        if (completedDelivery || isExecutionTerminal(report.status || '')) {
          this.queue = this.queue.then(() => this.acknowledgeReport(report, completedDelivery)).catch((error: unknown) => { this.storageError = error; });
          await this.queue;
          if (this.storageError) throw this.storageError;
        }
      } catch (error) {
        const rejected = error as { status?: number; statusCode?: number };
        const status = rejected?.status ?? rejected?.statusCode;
        // A rejected payload stays in the journal. A corrected update (or a
        // connector restart) can retry it without replaying the Agent command.
        if (!status || ![400, 404, 409, 413, 422].includes(status)) throw error;
        console.warn(`执行 ${id} 的回报被拒绝（HTTP ${status}），完整记录保留在连接器日志中，请核对该执行`);
      }
      if (this.pending.get(id) === report) this.pending.delete(id);
    }
  }
  private controls = new Map<string, string>();
  private loading: Promise<void> | null = null;
  private controlSync: Promise<void> | null = null;
  private syncing: Promise<void> | null = null;
  sync(includeGit = true): Promise<void> {
    if (!this.syncing) this.syncing = this.syncOnce(includeGit).finally(() => { this.syncing = null; });
    return this.syncing;
  }
  private load(): Promise<void> {
    if (!this.loading) this.loading = this.loadOnce().catch(error => { this.loading = null; throw error; });
    return this.loading;
  }
  private async loadOnce() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!this.loaded) {
      const files = new Set(await readdir(this.directory));
      for (const file of files) {
        if (/^control-[a-f0-9-]{36}\.json$/.test(file)) {
          const receipt: unknown = JSON.parse(await readFile(path.join(this.directory, file), 'utf8'));
          if (!receipt || typeof receipt !== 'object' || !('id' in receipt) || typeof receipt.id !== 'string' || !/^[a-f0-9-]{36}$/.test(receipt.id)) throw new Error('控制操作回执无效');
          this.controls.set(file.slice(8, -5), receipt.id);
          continue;
        }
        if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
        const parsed: unknown = JSON.parse(await readFile(path.join(this.directory, file), 'utf8'));
        if (!isRemoteJob(parsed)) continue;
        const { chatReceipt, reported, ...job } = parsed as JournalEntry;
        if (job.id + '.json' !== file || job.deviceId !== this.deviceId) continue;
        const releaseInterrupted = job.releaseStatus === 'releasing';
        if (releaseInterrupted) job.releaseStatus = 'failed';
        if (typeof job.status === 'string' && ['launching', 'running', 'waiting'].includes(job.status)) { job.status = 'unknown'; job.request = null; job.message = '连接器已重启，请核对原 Agent 会话，不会重复执行'; }
        this.saved.set(job.id, job);
        if (job.chatDelivery === true && chatReceipt) {
          if ('acknowledged' in chatReceipt && chatReceipt.acknowledged === true) {
            this.chatReceipts.set(job.id, { acknowledged: true });
            if (files.has(file + '.delivery')) await this.removeChatReceipt(job.id);
            if (chatReceipt.reported === true && !releaseInterrupted) continue;
          } else if ('digest' in chatReceipt) this.chatReceipts.set(job.id, { digest: chatReceipt.digest });
        }
        if (reported === true && isExecutionTerminal(job.status || '') && !releaseInterrupted) continue;
        this.pending.set(job.id, job);
      }
      this.loaded = true;
    }
  }
  syncControls(): Promise<void> {
    if (!this.controlSync) this.controlSync = this.controlsOnce().finally(() => { this.controlSync = null; });
    return this.controlSync;
  }
  private async prepareAttachments(job: RemoteJob): Promise<RemoteJob> {
    if (!job.attachments?.length) return job;
    const response = await this.request('POST', { action: 'attachments', executionId: job.id }, '/api/task-center/execution-action') as { files?: unknown };
    if (!Array.isArray(response?.files)) throw new Error('附件下载响应无效');
    const files = decodeAttachments(response.files);
    if (files.length !== job.attachments.length) throw new Error('附件数量不匹配');
    for (const [index, file] of files.entries()) {
      const expected = job.attachments[index]!;
      if (file.name !== expected.name || file.bytes.length !== expected.size || createHash('sha256').update(file.bytes).digest('hex') !== expected.sha256) throw new Error('附件完整性校验失败');
    }
    const saved = await saveAttachments(path.join(this.directory, 'attachments'), files);
    return { ...job, attachments: saved.files, prompt: [job.prompt, attachmentPrompt(saved.files)].filter(Boolean).join('\n\n') };
  }
  private async controlsOnce() {
    await this.load();
    const snapshot = await this.request('GET') as TaskCenterData;
    for (const job of snapshot.executions.filter(candidate => candidate.deviceId === this.deviceId)) {
      const current = this.saved.get(job.id);
      if (!job.control || !current || current.controlAck === job.control.id) continue;
      if (!/^[a-f0-9-]{36}$/.test(job.id)) throw new Error('执行标识无效');
      if (this.controls.get(job.id) === job.control.id) {
        this.update({ ...current, controlAck: job.control.id, controlError: '操作处理结果待核对；不会自动重复提交' });
        continue;
      }
      const receiptPath = path.join(this.directory, `control-${job.id}.json`);
      await writeFile(receiptPath + '.pending', JSON.stringify({ id: job.control.id }), { mode: 0o600 });
      await rename(receiptPath + '.pending', receiptPath);
      this.controls.set(job.id, job.control.id);
      try {
        if (job.control.action === 'stop' && current.status === 'launching' && !this.invoked.has(job.id)) {
          this.update({ ...current, ...withoutNativeSession(current), status: 'interrupted', request: null, message: '已取消执行准备，未向 Agent 发送指令' });
        } else if (job.control.action === 'stop') await this.runner.stop(job.id);
        else if (job.control.action === 'respond') await this.runner.respond(job.id, job.control);
        else if (job.control.action === 'reconcile') await this.runner.reconcile(current);
        this.update({ ...current, ...this.saved.get(job.id), controlAck: job.control.id, controlError: null });
      } catch (caught: unknown) { this.update({ ...this.saved.get(job.id)!, controlAck: job.control.id, controlError: asError(caught).message }); }
    }
    await this.flush();
  }
  private gitSync: Promise<void> | null = null;
  syncGit(readId?: string): Promise<void> {
    if (!this.gitSync) this.gitSync = this.syncGitOnce(readId).finally(() => { this.gitSync = null; });
    return this.gitSync;
  }
  private async syncGitOnce(readId?: string) {
    if (readId) {
      const started = Date.now();
      let snapshot: GitSnapshot;
      try {
        snapshot = await this.request('POST', { action: 'claim-read', deviceId: this.deviceId, requestId: readId }, '/api/task-center/git-action') as GitSnapshot;
      } catch (error) {
        // The pending read may have been superseded, claimed or revoked.
        if (error instanceof Error && 'status' in error && (error.status === 409 || error.status === 404)) return;
        throw error;
      }
      return this.processGit(snapshot, { id: readId, started });
    }
    const params = new URLSearchParams({ deviceId: this.deviceId, scope: 'git' });
    const snapshot = await this.request('GET', undefined, `/api/task-center/device-state?${params}`) as TaskCenterData;
    await this.processGit(snapshot);
  }
  private processGit(snapshot: GitSnapshot, claim?: GitReadClaim) {
    return syncRemoteGit({ request: this.request, deviceId: this.deviceId, directory: this.directory, projects: async request => {
      // Reuse only this worker's own recent discovery, never a root supplied by
      // the server alone. Mutations and execution always rediscover targets.
      const recent = this.gitRoots;
      if (request.action === 'list' && recent && Date.now() - recent.at < 60_000) {
        const published = snapshot.devices?.find(d => d.id === this.deviceId)?.codexProjects;
        const project = recent.projects.find(p => p.id === request.projectId);
        if (project && published?.some(p => p.id === project.id && p.cwd === project.cwd)) {
          const [root, cwd] = await Promise.all([realpath(this.workspace), realpath(project.cwd)]);
          if (cwd !== project.cwd || !insideRemoteDirectory(root, cwd)) throw new Error('分支工作目录未经目标设备授权');
          return [project];
        }
      }
      return this.projects();
    } }, snapshot, claim);
  }
  private async syncOnce(includeGit: boolean) {
    await this.load();
    await this.flush();
    await this.syncControls();
    const snapshot = await this.request('GET') as TaskCenterData;
    if (includeGit) await this.processGit(snapshot);
    for (const job of snapshot.executions.filter(candidate => candidate.contextSourceDeviceId === this.deviceId && candidate.deviceId !== this.deviceId && candidate.status === 'queued' && candidate.remoteContext && !this.published.has(candidate.id))) {
      if (!job.conversationId) continue;
      try {
        const context = await this.outboundSnapshot(job);
        const detached = detachSnapshot(context, manifestVersion(job));
        const probe = await this.request('POST', { executionId: job.id, deviceId: this.deviceId, probe: detached.manifest },
          `/api/conversations/${job.conversationId}/transfer`) as { missingObjects?: unknown };
        const known = new Set(detached.objects.map(item => item.digest));
        if (!Array.isArray(probe?.missingObjects) || probe.missingObjects.some(item => typeof item !== 'string' || !known.has(item)) ||
            new Set(probe.missingObjects).size !== probe.missingObjects.length) throw new Error('交接对象查询响应无效');
        const missing = new Set(probe.missingObjects as string[]);
        for (const item of detached.objects.filter(item => missing.has(item.digest))) await this.request('POST', item.data,
          `/api/conversations/${job.conversationId}/transfer/objects/${item.digest}?executionId=${job.id}&deviceId=${this.deviceId}&mimeType=${encodeURIComponent(item.mimeType)}`);
        await this.request('POST', { executionId: job.id, deviceId: this.deviceId, manifest: detached.manifest }, `/api/conversations/${job.conversationId}/transfer`);
      } catch (caught: unknown) {
        const transient = caught as ErrorLike & { status?: number };
        if (typeof transient.status === 'number' && (transient.status >= 500 || [408, 429].includes(transient.status)) ||
            ['AbortError', 'TimeoutError', 'TypeError'].includes(transient.name) ||
            ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH'].includes(transient.code || '')) throw caught;
        await this.request('POST', { executionId: job.id, deviceId: this.deviceId, failure: asError(caught).message.slice(0, 2000) }, `/api/conversations/${job.conversationId}/transfer`);
      }
      this.published.add(job.id);
    }
    for (const selection of (snapshot.directoryRequests || []).filter(item => item.deviceId === this.deviceId && item.status === 'pending').slice(0, 1)) {
      await this.request('POST', { action: 'claim', requestId: selection.id }, '/api/task-center/directory-action');
      this.selections.add(selection.id);
      try {
        const cwd = await this.directoryPicker(this.workspace);
        await this.request('POST', { action: 'report', requestId: selection.id, cwd }, '/api/task-center/directory-action');
        this.selections.delete(selection.id);
      } catch (caught: unknown) {
        // HTTP has already been aborted. Publish cancellation during shutdown,
        // when final reports can use a fresh request instead of the stopped one.
        if (this.signal?.aborted) throw caught;
        const error = asError(caught);
        await this.request('POST', { action: 'report', requestId: selection.id, cancelled: error.code === 'DIRECTORY_PICKER_CANCELLED', message: error.message }, '/api/task-center/directory-action');
        this.selections.delete(selection.id);
      }
    }
    for (const job of snapshot.executions.filter(candidate => candidate.deviceId === this.deviceId)) {
      if (!/^[a-f0-9-]{36}$/.test(job.id)) throw new Error('执行标识无效');
      if (job.status === 'queued' && !this.saved.has(job.id)) {
        if (job.contextSourceDeviceId && job.contextSourceDeviceId !== this.deviceId && !job.resumeSessionId && !job.resumeThreadId && !job.contextTransferError) {
          const transfer = await this.request('GET', undefined, transferUrl(job, this.deviceId) + '&readyOnly=1') as { ready?: boolean };
          if (!transfer.ready) continue;
        }
        const claimedResult = await this.request('POST', { action: 'claim', executionId: job.id }, '/api/task-center/execution-action') as { job?: unknown };
        if (!isRemoteJob(claimedResult.job)) throw new Error('领取执行返回无效');
        const claimed = claimedResult.job;
        if (claimed.id !== job.id || claimed.deviceId !== this.deviceId) throw new Error('领取执行的设备或标识不匹配');
        // Persist the claim before invoking thread/start. A crash here remains unknown.
        this.update(claimed); await this.queue; if (this.storageError) throw this.storageError;
        if (claimed.contextTransferError) {
          this.update({ ...claimed, status: 'failed', request: null, message: `跨设备交接失败：${claimed.contextTransferError}` });
          continue;
        }
        let prepared: RemoteJob;
        try {
          const cwd = await this.validateTarget(claimed, snapshot);
          prepared = await this.prepareAttachments(await this.prepareContext(claimed));
          const delivery = claimed.chatDelivery === true ? await prepareChatDelivery(cwd) : undefined;
          if (this.saved.get(job.id)?.status === 'interrupted' || this.signal?.aborted) {
            await discardChatDelivery(delivery);
            continue;
          }
          if (delivery) {
            this.deliveries.set(job.id, delivery);
            prepared = { ...prepared, prompt: [prepared.prompt, delivery.prompt].filter(Boolean).join('\n\n') };
          }
          this.update(prepared); await this.queue; if (this.storageError) throw this.storageError;
        }
        catch (caught: unknown) {
          if (this.saved.get(job.id)?.status === 'interrupted' || this.signal?.aborted) continue;
          this.update({ ...claimed, ...withoutNativeSession(claimed), status: 'failed', request: null, message: `远端执行准备失败：${asError(caught).message}` });
          continue;
        }
        if (this.saved.get(job.id)?.status === 'interrupted' || this.signal?.aborted) continue;
        this.invoked.add(job.id);
        try { await this.runner.start(prepared); }
        catch (caught: unknown) {
          this.update({ ...this.saved.get(job.id)!, status: 'unknown', request: null, message: `启动结果待核对：${asError(caught).message}；不会自动重试` });
        }
      } else if (['launching', 'running', 'waiting'].includes(job.status) && !this.saved.has(job.id)) {
        this.update({ ...job, status: 'unknown', request: null, message: '本机没有这次执行的运行记录，请核对 Agent 会话' });
      } else if (isExecutionTerminal(job.status) && job.releaseStatus === 'releasing' && !this.saved.has(job.id)) {
        // A lost journal cannot prove that the process exited. Report only
        // cleanup uncertainty, keeping the accepted output and chat delivery.
        this.update({ id: job.id, deviceId: this.deviceId, status: job.status, releaseStatus: 'failed' });
      }
    }
    await this.flush();
    await this.syncControls();
  }
  async shutdown() {
    await this.close();
    for (const job of this.saved.values()) if (['launching', 'running', 'waiting'].includes(job.status || '')) {
      this.update({ ...job, status: 'unknown', request: null, message: '连接器已退出，请核对原 Agent 会话；不会自动重复执行' });
    }
    await this.flush();
    for (const requestId of this.selections) {
      await this.request('POST', { action: 'report', requestId, cancelled: true, message: '连接器已退出，目录选择已取消' }, '/api/task-center/directory-action');
      this.selections.delete(requestId);
    }
  }
  close() {
    const closing = this.runner.close();
    this.queue = this.queue.then(async () => {
      for (const delivery of this.deliveries.values()) await discardChatDelivery(delivery);
      this.deliveries.clear();
    });
    return closing;
  }
}
