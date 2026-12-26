import { createHash, randomUUID } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { mkdir, readFile, writeFile, rename, realpath } from 'node:fs/promises';
import path from 'node:path';
import timers from 'node:timers/promises';
import { createAgentHistory } from './agentHistory/index.js';
import { defaultHistoryAdapters } from './agentHistory/adapters.js';
import { createSessionDelivery } from './sessionDelivery/index.js';
import { RemoteCodexWorker } from './remoteCodexWorker.js';
import { runDeviceControl, watchDeviceUpdates } from './deviceControlClient.js';
import { sendDeviceWindow, supportsWindowCapture } from './deviceWindow.js';
import { retryDeviceConnection, withDeviceConnectionTimeout } from './deviceReconnect.js';
import { deviceFetch } from './deviceTransport.js';
import type { ExecutionFeedback, SendExecutionFeedback } from '../shared/realtime.js';
import { bindDeviceConnection } from './deviceConnectionIdentity.js';
import { normalizeRemoteHistory, FULL_HISTORY_BYTES } from './remoteHistory.js';
import { isAdditionalAcpAgent } from '../shared/acpAgents.js';
import type { AgentProject, ReasoningEffort, RemoteHistory, TaskCenterData } from '../shared/taskTypes.js';
import type { Environment } from './issueSources/types.js';
import type { HistoryEntry, HistorySession } from './agentHistory/types.js';
import type { SessionImage } from '../shared/historyImageTypes.js';

interface History {
  catalog(): Promise<{ providers: Array<{ id: string }>; sessions: HistorySession[] }>;
  detail?(id: string, params?: URLSearchParams): Promise<{ messages: HistoryEntry[]; total?: number; session?: HistorySession }>;
  snapshot?(id: string): Promise<{ messages: HistoryEntry[]; total: number; session: HistorySession }>;
  images?(id: string): Promise<SessionImage[]>;
}
type Request = (method: string, body?: unknown, endpoint?: string) => Promise<unknown>;
interface SyncOptions {
  request: Request; history: History; deviceId: string; name: string; outputDir: string;
  includeExcerpts?: boolean; codexProjects?: AgentProject[]; resumeCodex?: boolean; sessionIndex?: Record<string, string>;
  currentAgents?: () => string[];
}
interface DeviceSession { nativeId: string; agent: string; agentLabel: string; title: string; cwd: string; status: string; createdAt: string; updatedAt: string; excerpt: string; archived: boolean; model: string; branch: string; remoteHistory?: RemoteHistory; historyUpload?: { digest: string; offset: number; size: number; chunk: string } }
type ErrorLike = Error & { code?: string; status?: number };
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asError = (value: unknown): ErrorLike => value instanceof Error ? value as ErrorLike : new Error(String(value));

async function responseError(response: Response, fallback: string) {
  const result = record(await response.json().catch(() => null));
  return Object.assign(new Error(String(result.message || `${fallback}（HTTP ${response.status}）`)), { status: response.status });
}

function reportConnectionRetry(error: unknown, waitMs: number, secrets: Array<string | undefined>) {
  let message = asError(error).message;
  for (const secret of secrets) if (secret) message = message.replaceAll(secret, '[已隐藏]');
  console.warn(`设备连接暂不可用：${message}；${(waitMs / 1000).toFixed(1)} 秒后自动重连`);
}

export function deviceStateDirectory(environment: Environment, identity: { origin: string; tenantId: string; userId: string }, root = process.cwd()) {
  if (environment.WORKBENCH_DEVICE_DIR) return path.resolve(root, environment.WORKBENCH_DEVICE_DIR);
  const connection = `${identity.origin}\0${identity.tenantId}\0${identity.userId}`;
  return path.resolve(root, '.workflow-data', 'devices', createHash('sha256').update(connection).digest('hex').slice(0, 24));
}

export async function resolveDeviceStateDirectory(environment: Environment, identity: { origin: string; tenantId: string; userId: string }, root = process.cwd()) {
  if (environment.WORKBENCH_DEVICE_DIR) return deviceStateDirectory(environment, identity, root);
  const legacy = path.resolve(root, '.workflow-data', 'device');
  try {
    const saved = record(JSON.parse(await readFile(path.join(legacy, 'connection.json'), 'utf8')));
    if (saved.origin === identity.origin && saved.tenantId === identity.tenantId && saved.userId === identity.userId) return legacy;
  } catch (caught: unknown) {
    const error = asError(caught);
    if (error.code !== 'ENOENT') throw caught;
  }
  return deviceStateDirectory(environment, identity, root);
}

export function deviceConnectorDefaults(environment: Environment) {
  return {
    execute: environment.WORKBENCH_EXECUTE_CODEX !== 'false',
    includeExcerpts: environment.WORKBENCH_SYNC_EXCERPTS !== 'false',
    workspace: environment.CODEX_WORKSPACE_DIR || homedir()
  };
}

// A transport only: receiving a packet never launches a process or marks it started.
const sessionFingerprint = (session: HistorySession, includeExcerpts: boolean) => createHash('sha256').update(JSON.stringify({
  format: 5, messageCount: session.messageCount, partial: session.partial, model: session.model, branch: session.branch,
  nativeId: session.sessionId || session.id, agent: session.agent, title: session.title, cwd: session.cwd,
  status: session.status, createdAt: session.createdAt, updatedAt: session.updatedAt, archived: session.archived === true, includeExcerpts
})).digest('hex');

function historyChunk(payload: string, offset: number, digest = createHash('sha256').update(payload).digest('hex')) {
  let end = Math.min(payload.length, offset + 100000);
  if (end < payload.length && /[\uD800-\uDBFF]/.test(payload[end - 1])) end--;
  return { digest, offset, size: payload.length, chunk: payload.slice(offset, end) };
}

function executionCapabilities(enabled: boolean) {
  return { resumeCodex: enabled, gitBranches: enabled, taskAttachments: enabled, collaborationSessions: enabled };
}

// Match the task center's heartbeat limits. IDs go back to the agent verbatim,
// so drop unrepresentable choices rather than shortening an execution target.
function heartbeatOptions<T extends ReasoningEffort>(options: T[] | undefined, current: string | undefined, kind: 'model' | 'effort') {
  const [limit, idLength, nameLength] = kind === 'model' ? [30, 120, 120] : [10, 40, 80];
  const valid = (id: string) => id.length > 0 && id.length <= idLength && id === id.trim() && !/[\u0000\uD800-\uDFFF]/u.test(id);
  const display = (text: string, length: number) => text.trim().slice(0, length)
    .replace(/[\uD800-\uDBFF]$/u, '').replace(/[\u0000\uD800-\uDFFF]/gu, '\uFFFD');
  const selected = options?.filter(option => valid(option.id)).slice(0, limit);
  const defaultId = current && valid(current) ? current : undefined;
  const preferred = defaultId && options?.find(option => option.id === defaultId);
  if (selected && preferred && !selected.includes(preferred)) selected[limit - 1] = preferred;
  return {
    defaultId,
    choices: selected?.map(option => ({
      ...option, name: display(option.name, nameLength) || option.id, description: display(option.description || '', 500)
    }))
  };
}

function heartbeatEfforts(source: Pick<AgentProject, 'reasoningEfforts' | 'defaultReasoningEffort'>) {
  const efforts = heartbeatOptions(source.reasoningEfforts, source.defaultReasoningEffort, 'effort');
  return { reasoningEfforts: efforts.choices, defaultReasoningEffort: efforts.defaultId };
}

function heartbeatProject(project: AgentProject): AgentProject {
  if (!isAdditionalAcpAgent(project.agent)) return project;
  const models = heartbeatOptions(project.models, project.defaultModel, 'model');
  return {
    ...project, ...heartbeatEfforts(project), defaultModel: models.defaultId,
    models: models.choices?.map(model => ({ ...model, ...heartbeatEfforts(model) }))
  };
}

function deviceAgents(providers: Array<{ id: string }>, projects: AgentProject[] = []) {
  return [...new Set([...providers.map(provider => provider.id), ...projects.map(project => project.agent || 'codex')])];
}

export async function syncDeviceOnce({ request, history, deviceId, name, outputDir, includeExcerpts = false, codexProjects, resumeCodex = false, sessionIndex, currentAgents }: SyncOptions) {
  const catalog = await history.catalog();
  const getAgents = currentAgents || (() => deviceAgents(catalog.providers, codexProjects));
  const sessions: Array<{ value: DeviceSession; key: string; fingerprint: string; historyId: string; upload?: string; historyTotal?: number; source: HistorySession; prepared?: boolean }> = [];
  const currentKeys = new Set<string>();
  // A native session can have multiple rollout files. Use the newest source
  // consistently for both the preview and images, including unchanged sessions.
  for (const s of [...catalog.sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))) {
    const nativeId = s.sessionId || s.id;
    const key = `${s.agent}\0${nativeId}`;
    if (currentKeys.has(key)) continue;
    currentKeys.add(key);
    const fingerprint = sessionFingerprint(s, includeExcerpts);
    if (sessionIndex?.[key] === fingerprint) continue;
    sessions.push({ key, fingerprint, historyId: s.id, source: s, value: { nativeId, agent: s.agent, agentLabel: s.agentLabel, title: s.title.slice(0, 120), cwd: s.cwd, status: s.status, createdAt: s.createdAt, updatedAt: s.updatedAt, excerpt: '', archived: s.archived === true, model: s.model, branch: s.branch } });
  }
  // Prepare only the next bounded request, rather than retaining every full
  // session in memory during an initial backfill.
  async function prepare(item: typeof sessions[number]) {
    const s = item.source;
    let excerpt = '';
    let remoteHistory: RemoteHistory | undefined;
    if (includeExcerpts) {
      if (!history.detail) throw new Error('历史服务不支持读取会话详情');
      let result = history.snapshot ? await history.snapshot(s.id) : await history.detail(s.id, new URLSearchParams({ offset: '0', limit: '200' }));
      const records = [...result.messages];
      while (!history.snapshot && result.total !== undefined && records.length < result.total) {
        const next = await history.detail(s.id, new URLSearchParams({ offset: String(records.length), limit: '200' }));
        if (!next.messages.length || next.total !== result.total || next.session?.updatedAt !== result.session?.updatedAt) throw new Error('历史记录在同步期间变化，请重新同步');
        records.push(...next.messages);
        if (records.length > 10000) throw new Error('会话记录超过同步读取上限');
      }
      result = { ...result, messages: records };
      const messages = history.images ? records.map(message => ({ ...message, images: message.images.map(image => image.dataUrl
        ? { external: true, alt: '图片单独同步，可在「会话图片」中查看。' } : image) })) : records;
      remoteHistory = normalizeRemoteHistory({ format: 2, messages, offset: 0, total: Math.max(result.session?.messageCount ?? result.total ?? records.length, records.length), sourcePartial: result.session?.partial ?? s.partial, truncated: false });
      excerpt = result.messages.filter(message => ['user', 'assistant'].includes(message.role)).map(message => `${message.role}: ${message.text || ''}`).join('\n\n').slice(-23000);
    }
    const serialized = remoteHistory && JSON.stringify(remoteHistory);
    if (serialized && Buffer.byteLength(serialized) > FULL_HISTORY_BYTES) throw new Error('会话正文超过 64 MiB 同步上限');
    const upload = serialized && Buffer.byteLength(serialized) > 700000 ? serialized : undefined;
    const historyTotal = remoteHistory?.total;
    const historyUpload = upload ? historyChunk(upload, 0) : undefined;
    Object.assign(item, { upload, historyTotal, prepared: true });
    Object.assign(item.value, { excerpt, remoteHistory: upload ? undefined : remoteHistory, historyUpload });
  }

  let firstHeartbeat = true;
  for (let i = 0; i < sessions.length || firstHeartbeat;) {
    const batch: typeof sessions = [];
    const body = { action: 'heartbeat', deviceId, name, agents: getAgents(), capabilities: executionCapabilities(resumeCodex), sessions: [] as DeviceSession[], ...(firstHeartbeat && codexProjects !== undefined ? { codexProjects: codexProjects.map(heartbeatProject) } : {}) };
    if (Buffer.byteLength(JSON.stringify(body)) > 900000) throw new Error('设备项目配置超过同步请求上限');
    do {
      const item = sessions[i + batch.length];
      if (!item) break;
      if (!item.prepared) await prepare(item);
      if (batch.length && item.upload) break;
      body.sessions.push(item.value);
      if (Buffer.byteLength(JSON.stringify(body)) > 900000) {
        body.sessions.pop();
        if (!batch.length && body.codexProjects === undefined) throw new Error('单条设备历史超过同步请求上限');
        break;
      }
      batch.push(item);
      if (item.upload) break;
    } while (batch.length < 20);
    // Discovery may have published a new Agent while this history batch was prepared.
    if (currentAgents) body.agents = currentAgents();
    await request('POST', body);
    for (const item of batch) {
      if (item.upload) {
        let offset = item.value.historyUpload!.chunk.length;
        while (offset < item.upload.length) {
          const historyUpload = historyChunk(item.upload, offset, item.value.historyUpload!.digest);
          await request('POST', { action: 'heartbeat', deviceId, name, agents: getAgents(), capabilities: executionCapabilities(resumeCodex), sessions: [{ ...item.value, historyUpload }] });
          offset += historyUpload.chunk.length;
        }
      }
      if (includeExcerpts && history.images) {
        // Original image bytes are synchronized separately from text records.
        const sessionId = createHash('sha256').update(`${deviceId}\0${item.value.agent}:${item.value.nativeId}`).digest('hex');
        const images = await history.images(item.historyId);
        const saved = new Set<string>();
        let offset = 0;
        while (images.length) {
          const page = await request('GET', undefined, `/api/agent-sessions/${sessionId}/images?offset=${offset}&limit=50`) as { images: Array<{ id: string }>; total: number };
          for (const image of page.images) saved.add(image.id);
          offset += page.images.length;
          if (offset >= page.total || !page.images.length) break;
        }
        for (const image of images) {
          // The source can grow after its heartbeat. Publish those new records
          // on the next sync before uploading their images; keep this boundary.
          if (image.record > item.historyTotal!) continue;
          if (!saved.has(image.id)) await request('POST', { deviceId, nativeId: item.value.nativeId, agent: item.value.agent, image }, '/api/task-center/history-images');
        }
      }
      // Only acknowledge after all image writes succeed. Retrying a partial
      // upload lists the saved objects and sends only the missing images.
      if (sessionIndex) sessionIndex[item.key] = item.fingerprint;
      item.upload = undefined;
      item.value = { ...item.value, remoteHistory: undefined, historyUpload: undefined };
    }
    firstHeartbeat = false;
    i += batch.length;
  }
  if (sessionIndex) for (const key of Object.keys(sessionIndex)) if (!currentKeys.has(key)) delete sessionIndex[key];
  const snapshot = await request('GET') as TaskCenterData;
  const pending = snapshot.handoffs.filter(handoff => handoff.deviceId === deviceId && handoff.status === 'pending');
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  let received = 0;
  for (const h of pending) {
    if (!/^[a-f0-9-]{36}$/.test(h.id)) throw new Error('交接包标识无效');
    const target = snapshot.sessions.find(session => session.id === h.targetSessionId);
    const packet = { ...h, targetNativeSessionId: target?.nativeId || null };
    const filename = path.join(outputDir, h.id + '.json');
    const staging = filename + '.pending';
    await writeFile(staging, JSON.stringify(packet, null, 2), { mode: 0o600 });
    await rename(staging, filename);
    await request('POST', { action: 'ack', handoffId: h.id, status: 'received', note: '设备连接器已保存交接包；尚未启动 Agent' });
    received++;
  }
  return { sessions: catalog.sessions.length, received };
}

interface ConnectorOptions {
  environment?: Environment; once?: boolean; renewable?: boolean; stateRoot?: string; signal?: AbortSignal;
  onStateDirectory?: (directory: string, identity: { origin: string; tenantId: string; userId: string }) => Promise<() => Promise<void>>;
  onReady?: () => void | Promise<void>;
}

export async function runDeviceConnector(options: ConnectorOptions = {}) {
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  options.signal?.addEventListener('abort', stop, { once: true });
  if (options.signal?.aborted) stop();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { await connectDevice({ ...options, signal: stopping.signal }); }
  finally {
    stopping.abort();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    options.signal?.removeEventListener('abort', stop);
  }
}

async function connectDevice({ environment = { ...process.env }, once = false, renewable = false, stateRoot = process.cwd(), signal, onStateDirectory, onReady }: ConnectorOptions & { signal: AbortSignal }) {
  signal?.throwIfAborted();
  const defaults = deviceConnectorDefaults(environment);
  if (defaults.execute && once) throw new Error('Agent 执行模式需要保持连接器运行；如需单次同步，请设置 WORKBENCH_EXECUTE_CODEX=false');
  if (!environment.WORKBENCH_URL) throw new Error('请设置 WORKBENCH_URL，连接参数见 README「多设备执行」');
  const base = new URL(environment.WORKBENCH_URL);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error('工作台地址无效');
  let token = environment.WORKBENCH_TOKEN;
  if (!token) {
    if (!environment.WORKBENCH_USERNAME || !environment.WORKBENCH_PASSWORD) throw new Error('请设置 WORKBENCH_USERNAME 和 WORKBENCH_PASSWORD，或 WORKBENCH_TOKEN');
    const result = await withDeviceConnectionTimeout(signal, async attemptSignal => {
      const response = await deviceFetch(new URL('/api/auth/login', base), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: environment.WORKBENCH_USERNAME, password: environment.WORKBENCH_PASSWORD }), signal: attemptSignal });
      if (!response.ok) throw await responseError(response, '登录失败');
      return record(await response.json());
    });
    if (typeof result.token !== 'string') throw new Error('登录响应缺少令牌');
    token = result.token;
  }
  const readIdentity = () => withDeviceConnectionTimeout(signal, async attemptSignal => {
    const response = await deviceFetch(new URL('/api/auth/session', base), { headers: { Authorization: `Bearer ${token}` }, signal: attemptSignal, ...(renewable ? { redirect: 'error' } : {}) });
    if (!response.ok) throw await responseError(response, '连接器身份检查失败');
    return record(await response.json());
  });
  const identity = once ? await readIdentity() : await retryDeviceConnection(readIdentity, {
    signal, onRetry: (error, wait) => reportConnectionRetry(error, wait, [token, environment.WORKBENCH_PASSWORD])
  });
  const tenantId = record(identity.tenant).id, userId = record(identity.user).id;
  if (typeof tenantId !== 'string' || typeof userId !== 'string' || !Array.isArray(identity.permissions) || !identity.permissions.includes('work.execute')) throw new Error('接入设备需要操作员或管理员权限');
  const connectionIdentity = { origin: base.origin, tenantId, userId };
  const directory = await resolveDeviceStateDirectory(environment, connectionIdentity, stateRoot);
  signal?.throwIfAborted();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stateDir = await realpath(directory);
  await bindDeviceConnection(stateDir, connectionIdentity);
  const release = await onStateDirectory?.(stateDir, connectionIdentity);
  const user = record(identity.user);
  const windowAccount = !user.isWorkspaceMember && environment.WORKBENCH_WINDOW_SHARING !== 'false' && supportsWindowCapture(base)
    ? typeof user.username === 'string' ? user.username : userId : undefined;
  try { await runAuthenticatedConnector({ environment, once, renewable, signal, onReady, defaults, base, token, stateDir, windowAccount }); }
  finally { await release?.(); }
}

async function runAuthenticatedConnector({ environment, once, renewable, signal, onReady, defaults, base, token, stateDir, windowAccount }: {
  environment: Environment; once: boolean; renewable: boolean; signal?: AbortSignal; onReady?: ConnectorOptions['onReady'];
  defaults: ReturnType<typeof deviceConnectorDefaults>; base: URL; token: string; stateDir: string; windowAccount?: string;
}) {
  let deviceId;
  try { deviceId = (await readFile(path.join(stateDir, 'id'), 'utf8')).trim(); }
  catch (caught: unknown) { const error = asError(caught); if (error.code !== 'ENOENT') throw error; deviceId = randomUUID(); await writeFile(path.join(stateDir, 'id'), deviceId, { flag: 'wx', mode: 0o600 }); }
  const history = createAgentHistory({ environment, workspace: () => defaults.workspace });
  const delivery = createSessionDelivery({ history, environment });
  const stopping = new AbortController();
  const abort = () => stopping.abort();
  let shuttingDown = false, heartbeatAgents = deviceAgents(defaultHistoryAdapters);
  const request: Request = async (method, body, endpoint = '/api/task-center') => {
    const binary = body instanceof Uint8Array;
    const controller = new AbortController(), abort = () => controller.abort();
    const timer = setTimeout(abort, endpoint.includes('/transfer') ? 180000 : 60000);
    if (!shuttingDown) {
      stopping.signal.addEventListener('abort', abort, { once: true });
      if (stopping.signal.aborted) abort();
    }
    try {
      const response = await deviceFetch(new URL(endpoint, base), { method, ...(renewable ? { redirect: 'error' } : {}),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': binary ? 'application/octet-stream' : 'application/json' },
        ...(body !== undefined ? { body: binary ? Buffer.from(body) : JSON.stringify(body) } : {}),
        signal: controller.signal });
      if (!response.ok) throw await responseError(response, '请求失败');
      if (method === 'GET' && endpoint.includes('/transfer/objects/')) return new Uint8Array(await response.arrayBuffer());
      return record(await response.json());
    } finally { clearTimeout(timer); stopping.signal.removeEventListener('abort', abort); }
  };
  const outputDir = path.join(stateDir, 'inbox');
  const sessionIndexFile = path.join(stateDir, 'session-sync-index.json');
  let sessionIndex: Record<string, string> = {};
  try {
    const saved = JSON.parse(await readFile(sessionIndexFile, 'utf8')) as unknown;
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) sessionIndex = Object.fromEntries(Object.entries(saved).filter(([key, value]) => key.length <= 500 && typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)).slice(0, 100_000));
  } catch (caught: unknown) { if (asError(caught).code !== 'ENOENT') console.warn('会话增量索引不可用，将执行一次完整同步'); }
  const deviceParams = new URLSearchParams({ deviceId });
  let feedback: SendExecutionFeedback | undefined, wakeControls = () => {};
  const workerRequest: Request = async (method, body, endpoint) => {
    if (!shuttingDown && method === 'POST' && endpoint === '/api/task-center/execution-action' && record(body).action === 'report') {
      // Delivery files can total 10 MiB before base64 encoding, above the
      // WebSocket frame limit. Send the original receipt once over HTTP.
      const files = record(record(body).report).chatFiles;
      if (Array.isArray(files) && files.length) return request(method, body, endpoint);
      if (!feedback) throw new Error('WebSocket 尚未连接，执行回报保留待重试');
      return feedback(body as ExecutionFeedback);
    }
    return request(method, body, method === 'GET' && !endpoint ? `/api/task-center/device-state?${deviceParams}` : endpoint);
  };
  const agentEnvironment = { ...environment };
  delete agentEnvironment.WORKBENCH_TOKEN;
  delete agentEnvironment.WORKBENCH_USERNAME;
  delete agentEnvironment.WORKBENCH_PASSWORD;
  const worker = defaults.execute ? new RemoteCodexWorker({ environment: agentEnvironment, request: workerRequest, signal: stopping.signal, onPending: () => wakeControls(), deviceId, directory: path.join(stateDir, 'executions'), workspace: defaults.workspace, contextSource: { catalog: () => history.catalog(), delivery } }) : null;
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  console.log(`设备：${environment.WORKBENCH_DEVICE_NAME || hostname()}；模式：${worker ? '远程执行' : '仅同步'}；交接包目录：${outputDir}`);
  const reportError = (caught: unknown) => {
    const error = asError(caught);
    if ((typeof error.status === 'number' && [401, 403].includes(error.status)) || once) { stopping.abort(); throw error; }
    let message = error.message;
    for (const secret of [token, environment.WORKBENCH_PASSWORD]) if (secret) message = message.replaceAll(secret, '[已隐藏]');
    console.error(`同步未完成：${message}；稍后重试`);
  };
  const heartbeat = async (projects?: AgentProject[]) => {
    const body = { action: 'heartbeat', deviceId, name: environment.WORKBENCH_DEVICE_NAME || hostname(),
      agents: projects ? deviceAgents(defaultHistoryAdapters, projects) : heartbeatAgents,
      sessions: [], capabilities: executionCapabilities(Boolean(worker)),
      ...(projects && { codexProjects: projects.map(heartbeatProject) }) };
    if (Buffer.byteLength(JSON.stringify(body)) > 900000) throw new Error('设备项目配置超过同步请求上限');
    await request('POST', body);
    if (projects) heartbeatAgents = body.agents;
  };
  const syncHistory = async () => {
    const result = await syncDeviceOnce({ request, history, deviceId, name: environment.WORKBENCH_DEVICE_NAME || hostname(), outputDir,
      includeExcerpts: defaults.includeExcerpts, codexProjects: worker ? undefined : [], resumeCodex: Boolean(worker), sessionIndex,
      currentAgents: () => heartbeatAgents });
    const stagingIndex = sessionIndexFile + '.pending';
    await writeFile(stagingIndex, JSON.stringify(sessionIndex), { mode: 0o600 });
    await rename(stagingIndex, sessionIndexFile);
    console.log(`同步 ${result.sessions} 个会话，接收 ${result.received} 个交接包`);
  };
  const syncLoop = async (sync: () => Promise<void>) => {
    do {
      if (stopping.signal.aborted) return;
      try { await sync(); } catch (error) { if (!stopping.signal.aborted) reportError(error); }
      if (once || stopping.signal.aborted) return;
      await timers.setTimeout(30_000, undefined, { signal: stopping.signal }).catch(error => { if (!stopping.signal.aborted) throw error; });
    } while (!stopping.signal.aborted);
  };
  const loops: Promise<void>[] = [];
  const retryOptions = {
    signal: stopping.signal,
    onRetry: (error: unknown, wait: number) => reportConnectionRetry(error, wait, [token, environment.WORKBENCH_PASSWORD])
  };
  const renewSession = () => retryDeviceConnection(async () => {
    await request('POST', {}, '/api/auth/device-session/renew');
  }, retryOptions);
  const renewLoop = async () => {
    while (!stopping.signal.aborted) {
      try { await timers.setTimeout(12 * 60 * 60 * 1000, undefined, { signal: stopping.signal }); }
      catch (error) { if (stopping.signal.aborted) return; throw error; }
      try { await renewSession(); }
      catch (error) { if (!stopping.signal.aborted) throw error; }
    }
  };
  try {
    if (!once) {
      stopping.signal.throwIfAborted();
      if (renewable) await renewSession();
      await retryDeviceConnection(heartbeat, retryOptions);
      stopping.signal.throwIfAborted();
      await onReady?.();
    }
    if (renewable) loops.push(renewLoop());
    if (worker) {
      // History backfills can take minutes. Publish executable targets independently
      // and keep the lightweight presence heartbeat free of slow Agent probes.
      loops.push(syncLoop(async () => heartbeat(await worker.projects())));
      loops.push(runDeviceControl({ signal: stopping.signal, work: () => worker.sync(false), git: readId => worker.syncGit(readId), controls: () => worker.syncControls(), heartbeat,
        onControlsWake: wake => { wakeControls = wake; },
        onError: reportError,
        subscribe: (wake, signal) => watchDeviceUpdates({ url: new URL('/api/realtime', base), token, deviceId, signal, wake,
          onWindowRequest: windowAccount ? (requestId, agent) => {
            if (!heartbeatAgents.includes(agent)) return;
            void sendDeviceWindow({ base, token, deviceId, account: windowAccount, requestId, agent, signal })
              .catch(() => console.warn('无法建立窗口共享连接，请稍后重试'));
          } : undefined,
          onFeedback: send => { feedback = send; },
          onReady: () => console.log('设备 WebSocket 已连接，正在核对控制状态并补报心跳'),
          onError: () => console.warn('设备 WebSocket 暂不可用，继续每 3 秒补查控制请求，执行回报保留待重连') }) }));
    }
    loops.push(syncLoop(syncHistory));
    await Promise.all(loops);
  } finally {
    stopping.abort();
    await Promise.allSettled(loops);
    signal?.removeEventListener('abort', abort);
    shuttingDown = true;
    await worker?.shutdown();
  }
}
