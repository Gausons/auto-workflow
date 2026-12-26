import type { VectorSearch } from './vectorSearch.js';
import { createHash, randomUUID } from 'node:crypto';
import { resolveLocalDirectory } from './localExecution.js';
import { hostname } from 'node:os';
import { isAdditionalAcpAgent } from '../shared/acpAgents.js';
import { agentDisplayName } from '../shared/agentLabels.js';
import { taskContent } from '../shared/taskContent.js';
import { isCollaborationRunUnresolved } from '../shared/collaborationTypes.js';
import { isExecutionUnresolved } from '../shared/executionState.js';
import type { AgentProject, Execution, HistoryFilterDevice, HistoryMessage, RemoteContextHandoff, Session, TaskCenterData } from '../shared/taskTypes.js';
import { cleanContextEntries, contextPrompt, freezeContext, readContext, type ContextDelivery, type ContextEntry, type SessionContext } from './contextCompiler.js';
import type { SummaryResult } from './contextModelSummary.js';
import { normalizedContextPreview } from './contextPreview.js';
import type { InheritedContextInfo } from '../shared/contextPreviewTypes.js';
import type { Environment } from './issueSources/types.js';
import { deliverRecord } from './sessionDelivery/records.js';
import { httpError } from './rbac.js';
import { remoteContinuationProject } from './remoteSession.js';
import { paginateHistoryTurns } from './historyPagination.js';
import { remoteHistorySummary } from './remoteHistory.js';
import { executionMatchesSession, executionSession, nativeSessionKey, sameNativeSession, sessionExecutionResult, publicExecution } from './sessionIdentity.js';
import { verifyBundle, verifySnapshot } from '@auto-workflow/context-engine';
import { detachSnapshot, restoreDetachedSnapshot, verifyDetachedManifest, type DetachedManifest } from '@auto-workflow/context-engine/detached-bundle';

type Database = ReturnType<typeof import('./database.js').openDatabase>;
type ManagedSession = Session & {
  source: 'conversation';
  taskId: string;
  contextId: string;
  sourceSessionId: string;
};
type CatalogSession = Pick<Session, 'id' | 'agent' | 'title' | 'cwd' | 'updatedAt'> & {
  sessionId: string;
  nativeId?: string | null;
  workspaces?: string[];
  model?: string;
  branch?: string;
};
interface HistoryCatalog {
  sessions: CatalogSession[];
  providers?: Array<{ id: string; label?: string; status?: string; skipped?: number }>;
  scope?: string;
}
interface ConversationServices {
  database: Database;
  tenantId: string;
  history: { catalog(): Promise<HistoryCatalog> };
  delivery: ContextDelivery;
  execution: {
    targets(): Promise<{ projects: AgentProject[] }>;
    launch(job: Execution): void;
  };
  contextRoot: string;
  summarize?: (snapshot: SessionContext, entries: ContextEntry[], root: string) => Promise<SummaryResult>;
  environment?: Environment;
  vectorSearch?: VectorSearch;
}
interface ConversationInput {
  requestId?: unknown;
  message?: unknown;
  targetAgent?: unknown;
  deviceId?: unknown;
  projectId?: unknown;
  cwd?: unknown;
  directoryRequestId?: unknown;
  model?: unknown;
  reasoningEffort?: unknown;
}
interface ConversationSource {
  session: Session;
  entries: ContextEntry[];
  sources: string[];
  partial: boolean;
  aliases: string[];
}

const now = () => new Date().toISOString();
const contextSourceDevice = (session: Session) => session.contextTransferred ? 'local' : session.contextSourceDeviceId || session.deviceId || 'local';
const workbenchHistory = (session: Session) => session.source === 'agentExecution' && isAdditionalAcpAgent(session.agent) && session.recordMode !== 'synced';
const matchingHistory = (data: TaskCenterData, session: Session) => data.sessions.find(other =>
  other.source !== 'conversation' && !executionSession(other) && sameNativeSession(session, other));
const workbenchJobs = (data: TaskCenterData, session: Session) => data.executions.filter(job =>
  executionMatchesSession(job, session) && job.sessionId === session.nativeId && job.cwd === session.cwd);

function historyExecutions(data: TaskCenterData) {
  const messages = new Map<string, number>();
  const native = new Map<string, Execution[]>();
  for (const job of data.executions || []) {
    if (job.conversationId) {
      messages.set(job.conversationId, (messages.get(job.conversationId) || 0) + (job.output ? 2 : 1));
      continue;
    }
    const nativeId = job.sessionId || job.threadId;
    if (!nativeId) continue;
    const key = nativeSessionKey({ deviceId: job.deviceId, agent: job.agent || 'codex', nativeId });
    const group = native.get(key) || [];
    group.push(job);
    native.set(key, group);
  }
  return { messages, native };
}

function workbenchSummary(data: TaskCenterData, session: Session, jobs: Execution[]): Session {
  const { excerpt, ...metadata } = sessionExecutionResult(session, { ...data, executions: jobs });
  return { ...metadata, agentLabel: session.agentLabel || agentDisplayName(session.agent), canContinue: false, partial: true, recordMode: undefined,
    turnCount: jobs.length, messageCount: jobs.reduce((count, job) => count + (job.output ? 2 : 1), 0) };
}
function sourceTask(data: TaskCenterData, origin: ConversationSource) {
  const aliases = new Set([...origin.aliases, ...data.sessions.filter(session => sameNativeSession(session, origin.session)).map(session => session.id)]);
  const owners = data.tasks.filter(candidate => candidate.sessionIds.some(sessionId => aliases.has(sessionId)));
  if (owners.length > 1) throw httpError(409, '来源会话关联了多个任务，请先核对会话归属');
  return owners[0];
}
function checkManualResolution(before: TaskCenterData, current: TaskCenterData, taskId: string) {
  // A deliberate new action after resolution is allowed. An outstanding action
  // from before the operator's decision must not resume automatically.
  const previous = new Set(before.executions.filter(job => job.taskId === taskId).map(job => job.manualResolution?.requestId));
  if (current.executions.some(job => job.taskId === taskId && job.manualResolution && !previous.has(job.manualResolution.requestId))) {
    throw httpError(409, '来源执行已人工核对，本次操作未发送，请确认后重新提交');
  }
}
const workspaceCounts = (counts: Map<string, number>) => [...counts].map(([path, count]) => ({ path, count })).sort((a, b) => a.path.localeCompare(b.path));

function historyDeviceFilters(sessions: readonly { deviceId: string; agent: string; workspaces?: string[] }[], devices: { id: string; name: string }[], labels: Map<string, string>): HistoryFilterDevice[] {
  const groups = new Map(devices.map(device => [device.id, new Map<string, Map<string, number>>()]));
  for (const session of sessions) {
    const agents = groups.get(session.deviceId || 'local');
    if (!agents) continue;
    const counts = agents.get(session.agent) || new Map<string, number>();
    agents.set(session.agent, counts);
    for (const cwd of session.workspaces?.length ? session.workspaces : ['__unknown__']) counts.set(cwd, (counts.get(cwd) || 0) + 1);
  }
  return devices.map(device => ({ ...device, agents: [...groups.get(device.id)!].map(([id, counts]) => ({ id, label: labels.get(id) || agentDisplayName(id), workspaces: workspaceCounts(counts) })).sort((a, b) => a.label.localeCompare(b.label)) }));
}
const requestKey = (input: ConversationInput) => {
  if (typeof input?.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.requestId)) throw httpError(400, '发送标识无效');
  return input.requestId;
};
const messageText = (value: unknown, optional = false) => {
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || value.length > 12000 || (!optional && !value.trim())) throw httpError(400, '请输入 1–12000 字符的消息');
  return value.trim();
};

export function createConversations({ database, tenantId, history, delivery, execution, contextRoot, summarize, vectorSearch, environment = {} }: ConversationServices) {
  const read = () => database.readTaskCenter(tenantId);
  const readManaged = () => database.readTaskCenter(tenantId, { historyIds: [] });
  const managed = (id: string, data = readManaged()) => data.sessions.find((session): session is ManagedSession => session.id === id && session.source === 'conversation');
  const remoteSource = (session: ManagedSession, data: TaskCenterData): RemoteContextHandoff => {
    let id = session.sourceSessionId;
    let sourceFreezeId = session.id;
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const source = data.sessions.find(item => item.id === id);
      if (!source) break;
      if (source.source !== 'conversation') {
        if (source.deviceId !== (session.contextSourceDeviceId || session.deviceId) || !source.nativeId) break;
        return { sourceNativeId: source.nativeId, sourceAgent: source.agent, sourceDeviceId: source.deviceId,
          sourceCwd: source.cwd, sourceSessionId: source.id, sourceFreezeId, contextDigest: '' };
      }
      // An unsent conversation has never captured a source on the connector.
      // Keep the current capture boundary until an ancestor actually executed.
      if (data.executions.some(job => job.conversationId === source.id)) sourceFreezeId = source.id;
      id = source.sourceSessionId || '';
    }
    throw httpError(409, '远端原始会话来源不可核对，无法生成完整交接文件');
  };
  const jobsFor = (data: TaskCenterData, id: string) => data.executions.filter(job => job.conversationId === id);
  function checkedTransfer(id: string, executionId: string, action: 'read' | 'upload', actor: { id?: string }, selectedDeviceId: unknown, data = read()) {
    const job = data.executions?.find(item => item.id === executionId && item.conversationId === id);
    if (!job || !job.contextSourceDeviceId || job.contextSourceDeviceId === job.deviceId || !managed(id, data)) throw httpError(404, '跨设备交接不存在');
    const deviceId = action === 'upload' ? job.contextSourceDeviceId : job.deviceId;
    const device = data.devices.find(item => item.id === deviceId);
    if (deviceId === 'local' || !actor.id || !device || device.owner !== actor.id || selectedDeviceId !== deviceId) throw httpError(403, '当前账号无权访问该设备的交接包');
    if (action === 'upload' && (!job.remoteContext || job.remoteContext.sourceDeviceId !== deviceId)) throw httpError(409, '交接来源不在该设备');
    return job as Execution & { contextSourceDeviceId: string };
  }
  function bindTransferredContext(data: TaskCenterData, job: Execution, snapshot: SessionContext) {
    const session = job.conversationId && managed(job.conversationId, data);
    if (!session || session.taskId !== job.taskId || session.deviceId !== job.deviceId) throw httpError(409, '交接会话归属已变更');
    if (!session.contextTransferred || session.contextId !== job.id) {
      if (job.status !== 'queued' || session.contextId !== job.contextId) throw httpError(409, '执行已不再等待交接包');
      session.contextId = job.id;
      session.contextTransferred = true;
      session.partial = snapshot.partial;
      session.updatedAt = now();
    }
    if (job.status === 'queued') delete job.contextTransferError;
  }
  const clean = (value: unknown): Record<string, unknown> => {
    const record = deliverRecord('context', value, environment).record;
    return record && typeof record === 'object' && !Array.isArray(record) ? record as Record<string, unknown> : {};
  };
  function busy(data: TaskCenterData, taskId: string) {
    return data.executions.some(job => job.taskId === taskId && isExecutionUnresolved(job)) ||
      data.handoffs.some(handoff => handoff.taskId === taskId && handoff.mode === 'continue' && ['pending', 'received'].includes(handoff.status));
  }
  function currentMessages(jobs: Execution[]): HistoryMessage[] {
    return jobs.flatMap(job => [
      { role: 'user', text: job.conversationId ? job.userMessage : job.prompt, timestamp: job.createdAt, turnId: job.id },
      ...(job.output ? [{ role: 'assistant', text: job.output, timestamp: job.updatedAt, turnId: job.id }] : [])
    ]);
  }
  async function source(id: string, data = read()): Promise<ConversationSource> {
    const own = managed(id, data);
    const saved = data.sessions.find(session => session.id === id);
    if (saved && !own && (saved.deviceId !== 'local' || workbenchHistory(saved))) {
      const owner = data.sessions.find(session => session.source === 'conversation' && sameNativeSession(session, saved));
      if (owner) return source(owner.id, data);
    }
    // Without a native history adapter, only the workbench has the recorded
    // turns. Keep the execution device for target selection, but freeze here.
    const recorded = own || (saved && workbenchHistory(saved) && !matchingHistory(data, saved) ? { ...saved, contextSourceDeviceId: 'local' } : undefined);
    if (recorded) {
      if (own?.preparationError) throw httpError(409, own.preparationError);
      const prior = own ? database.readSessionContext(tenantId, own.contextId) : { entries: [], sources: [], partial: true };
      if (!prior) throw httpError(409, '继承上下文不可用');
      const entries: ContextEntry[] = [...prior.entries];
      const jobs = own ? jobsFor(data, id) : workbenchJobs(data, recorded);
      if (!own && !jobs.length) throw httpError(404, '会话执行记录不可用');
      for (const job of jobs) {
        if (job.contextEvidenceError) throw httpError(409, job.contextEvidenceError);
        entries.push({ role: 'user', text: JSON.stringify([{ type: 'text', text: String(clean({ text: own ? job.userMessage : job.prompt })?.text || '') }]), source: id, timestamp: job.createdAt, turnId: job.id });
        for (const event of job.contextEvents || []) {
          const value = clean(event);
          const callId = value.toolCallId ?? value.call_id ?? value.id;
          entries.push({ role: value.sessionUpdate === 'tool_call' ? 'tool_call' : 'tool_result', text: JSON.stringify(value), source: id, turnId: job.id,
            ...(typeof callId === 'string' ? { callId } : {}) });
        }
        if (job.output) entries.push({ role: 'assistant', text: JSON.stringify([{ type: 'text', text: String(clean({ text: job.output })?.text || '') }]), source: id, timestamp: job.updatedAt, turnId: job.id });
        const statuses: Record<string, string> = { completed: '执行已结束，任务验收及测试结果需另核对', failed: '执行失败', interrupted: '执行已停止，可能存在未完成工作', unknown: '执行结果待核对，不得自动重发' };
        entries.push({ role: 'reference', source: `execution:${job.id}`, turnId: job.id, timestamp: job.updatedAt,
          text: String(clean({ text: `执行状态：${statuses[job.status] || '执行尚未结束'}（${job.status}）\n执行标识：${job.id}\n状态说明：${job.message || '未提供'}\n连接释放：${job.releaseStatus || 'unknown'}\n上下文版本：${job.contextVersion}\n工作目录：${job.cwd}\n状态更新时间：${job.updatedAt}\n仅记录执行状态，不代表测试通过；代码版本需核对。` }).text || '') });
      }
      return { session: recorded, entries, sources: [...prior.sources, id], partial: prior.partial, aliases: [id] };
    }
    if (saved?.deviceId && saved.deviceId !== 'local') {
      return { session: saved, entries: [{ role: 'reference', text: saved.excerpt ? String(clean({ text: saved.excerpt })?.text || '') : '完整原始会话将在来源设备的连接器上读取', source: id }], sources: [id], partial: true, aliases: [id] };
    }
    const catalog = await history.catalog();
    const original = catalog.sessions.find(session => session.id === id || (saved && session.sessionId === saved.nativeId && session.agent === saved.agent));
    if (!original) throw httpError(404, '会话来源不存在或无法读取');
    const owner = data.sessions.find(session => session.source === 'conversation' && session.deviceId === 'local' && session.agent === original.agent && session.nativeId === original.sessionId);
    if (owner) return source(owner.id, data);
    const result = await readContext(delivery, original.id);
    const aliases = [id, original.id, ...data.sessions.filter(session => session.deviceId === 'local' && session.agent === original.agent && session.nativeId === original.sessionId).map(session => session.id)];
    return { session: { ...original, nativeId: original.sessionId, deviceId: 'local' }, ...result, sources: [original.id], aliases };
  }
  let preparing = false, closed = false;
  const service = {
    close() { closed = true; },
    has: (id: string) => Boolean(managed(id)),
    list() { return readManaged().sessions.filter(session => session.source === 'conversation'); },
    async historyList(params = new URLSearchParams(), compact = false) {
      const offset = Number(params.get('offset') || 0), limit = Number(params.get('limit') || 30);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw httpError(400, '分页参数无效');
      const q = (params.get('q') || '').trim().toLowerCase(), agent = params.get('agent') || '', workspace = params.get('workspace') || '', deviceId = params.get('deviceId') || '';
      if (q.length > 200) throw httpError(400, '搜索词不能超过 200 字符');
      if (deviceId && !/^[a-zA-Z0-9_-]{1,80}$/.test(deviceId)) throw httpError(400, '设备标识无效');
      const catalog = await history.catalog(), data = database.readTaskCenter(tenantId, { compact });
      const continued = data.sessions.filter(session => session.source === 'conversation');
      const nativeKeys = new Set(continued.filter(session => session.nativeId).map(nativeSessionKey));
      const imported = new Set(data.sessions.filter(session => session.nativeId && session.source !== 'conversation' && !executionSession(session)).map(nativeSessionKey));
      const stored = data.sessions.filter(session => (session.deviceId !== 'local' || workbenchHistory(session)) && session.source !== 'conversation' && !nativeKeys.has(nativeSessionKey(session)))
        .filter(session => !executionSession(session) || !imported.has(nativeSessionKey(session)));
      const { messages, native } = historyExecutions(data);
      const added = [...continued, ...stored].flatMap(session => {
        const fields = { sessionId: session.nativeId, workspaces: session.cwd ? [session.cwd] : [], model: session.model || '', branch: session.branch || '' };
        const executions = native.get(nativeSessionKey(session));
        if (workbenchHistory(session)) {
          const jobs = executions ? workbenchJobs({ ...data, executions }, session) : [];
          return jobs.length ? [{ ...workbenchSummary(data, session, jobs), ...fields }] : [];
        }
        const conversation = session.source === 'conversation';
        const result = !conversation && executions ? sessionExecutionResult(session, { ...data, executions }) : session;
        return [{ ...remoteHistorySummary(result), ...fields,
          recordMode: conversation ? undefined : session.recordMode === 'synced' ? 'synced' as const : 'excerpt' as const,
          messageCount: conversation ? messages.get(session.id) ?? 0 : session.syncedRange?.total ?? (session.excerpt ? 1 : 0) }];
      });
      const sessions = [...catalog.sessions.filter(session => !nativeKeys.has(nativeSessionKey({ deviceId: 'local', agent: session.agent, nativeId: session.sessionId }))).map(session => ({ ...session, deviceId: 'local' })), ...added];
      const providers = [...(catalog.providers || [])];
      for (const session of added) if (!providers.some(provider => provider.id === session.agent)) {
        const label = isAdditionalAcpAgent(session.agent) ? agentDisplayName(session.agent) : session.agentLabel || session.agent;
        providers.push({ id: session.agent, label, status: 'available' });
      }
      if (agent && !providers.some(provider => provider.id === agent)) throw httpError(400, '不支持的 Agent');
      const deviceNames = new Map(data.devices.map(device => [device.id, device.name]));
      deviceNames.set('local', hostname());
      const hidden = new Set(data.hiddenDeviceIds);
      const devices = [...new Set(sessions.map(session => session.deviceId || 'local'))]
        .filter(id => !hidden.has(id))
        .map(id => ({ id, name: deviceNames.get(id) || id })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      const deviceSessions = deviceId ? sessions.filter(session => (session.deviceId || 'local') === deviceId) : sessions;
      const availableAgents = new Set(deviceSessions.map(session => session.agent));
      const labels = new Map(providers.map(({ id, label }) => [id, label && label !== id ? label : agentDisplayName(id)]));
      const agents = [...labels].filter(([id]) => availableAgents.has(id)).map(([id, label]) => ({ id, label }));
      const agentSessions = agent ? deviceSessions.filter(session => session.agent === agent) : deviceSessions;
      const counts = new Map<string, number>();
      for (const session of agentSessions) for (const cwd of session.workspaces?.length ? session.workspaces : ['__unknown__']) counts.set(cwd, (counts.get(cwd) || 0) + 1);
      const candidates = agentSessions.filter(session => !workspace || (workspace === '__unknown__' ? !session.workspaces?.length : session.workspaces?.includes(workspace)))
        .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)) || left.id.localeCompare(right.id));
      const text = (session: typeof candidates[number]) => [session.title, session.cwd, session.nativeId, session.sessionId, session.model, session.branch].filter(Boolean).join(' ');
      const search = vectorSearch && q ? await vectorSearch.search('history', q, candidates.map(session => ({ id: session.id, text: text(session) }))) : undefined;
      const byId = new Map(candidates.map(session => [session.id, session]));
      let matches = search ? search.ids.flatMap(id => byId.get(id) || []) : candidates.filter(session => !q || text(session).toLowerCase().includes(q));
      if (search) {
        const current = await history.catalog(), saved = database.readTaskCenter(tenantId, { compact: true });
        const visible = new Map([...current.sessions, ...saved.sessions.filter(session => session.source === 'conversation' || session.deviceId !== 'local' || workbenchHistory(session))].map(session => [session.id, session]));
        matches = matches.filter(session => {
          const live = visible.get(session.id);
          return live && live.title === session.title && live.cwd === session.cwd && live.updatedAt === session.updatedAt;
        });
      }
      return { ...(search ? { search: { mode: search.mode, warning: search.warning } } : {}),
        ...(params.get('includeFilters') === '1' && { deviceFilters: historyDeviceFilters(sessions, devices, labels) }),
        sessions: matches.slice(offset, offset + limit), total: matches.length, offset, limit, providers, devices, agents, scope: catalog.scope, workspace, workspaces: workspaceCounts(counts) };
    },
    remoteDetail(id: string, params = new URLSearchParams(), compact = false) {
      const data = database.readTaskCenter(tenantId, { compact });
      const source = data.sessions.find(session => session.id === id && (session.deviceId !== 'local' || workbenchHistory(session)) && session.source !== 'conversation');
      if (!source) return null;
      const body = executionSession(source) ? matchingHistory(data, source) || source : source;
      const offset = Number(params.get('offset') || 0), limit = Number(params.get('limit') || 100);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw httpError(400, '分页参数无效');
      if (workbenchHistory(body)) {
        const jobs = workbenchJobs(data, body);
        if (!jobs.length) throw httpError(404, '会话执行记录不可用');
        const session = { ...workbenchSummary(data, body, jobs), sessionId: body.nativeId };
        const messages = currentMessages(jobs);
        if (params.has('turns')) return { session, ...paginateHistoryTurns(messages, params) };
        return { session, messages: messages.slice(offset, offset + limit), total: messages.length, offset, limit };
      }
      const s = sessionExecutionResult(body, data);
      if (s.recordMode === 'synced') {
        const preview = database.readRemoteSessionHistory(tenantId, s.id, params.has('turns') ? 0 : offset, params.has('turns') ? 10000 : limit);
        if (!preview) throw httpError(503, '远程会话正文暂不可用，请重新同步来源设备历史');
        if (params.has('turns')) return { session: { ...s, sessionId: s.nativeId, canContinue: Boolean(remoteContinuationProject(data, s)), syncedRange: preview.range }, ...paginateHistoryTurns(preview.messages, params) };
        return { session: { ...s, sessionId: s.nativeId, canContinue: Boolean(remoteContinuationProject(data, s)), syncedRange: preview.range }, messages: preview.messages, total: preview.total, offset, limit };
      }
      const messages = s.excerpt ? [{ role: 'assistant', text: s.excerpt, timestamp: s.updatedAt }] : [];
      if (params.has('turns')) return { session: { ...s, recordMode: 'excerpt' as const, sessionId: s.nativeId, canContinue: Boolean(remoteContinuationProject(data, s)), partial: true }, ...paginateHistoryTurns(messages, params) };
      return { session: { ...s, recordMode: 'excerpt' as const, sessionId: s.nativeId, canContinue: Boolean(remoteContinuationProject(data, s)), partial: true }, messages: messages.slice(offset, offset + limit), total: messages.length, offset, limit };
    },
    detail(id: string, params = new URLSearchParams()) {
      const data = database.readTaskCenter(tenantId, { compact: true }), session = managed(id, data);
      if (!session) throw httpError(404, '会话不存在');
      const offset = Number(params.get('offset') || 0), limit = Number(params.get('limit') || 100);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw httpError(400, '分页参数无效');
      const messages = currentMessages(jobsFor(data, id)), context = database.readSessionContext(tenantId, session.contextId);
      const inheritedCount = context ? cleanContextEntries(context.entries).length : 0;
      const inherited: InheritedContextInfo & { digest?: string } = {
        sourceSessionId: session.sourceSessionId,
        sourceTitle: session.contextSourceTitle || data.sessions.find(item => item.id === session.sourceSessionId)?.title || session.title,
        count: inheritedCount,
        partial: context?.partial || false,
        digest: context?.digest,
        briefId: jobsFor(data, id).find(job => job.contextBrief)?.contextBrief?.intentDigest,
        availability: session.status === 'preparing' ? 'pending' : !session.contextTransferred && (session.contextSourceDeviceId || session.deviceId) !== 'local' ? 'remote' : 'ready',
        ...(session.contextCoverage ? { coverage: session.contextCoverage } : {})
      };
      if (params.has('turns')) return { session: { ...session, managed: true, sessionId: session.nativeId }, inherited, ...paginateHistoryTurns(messages, params) };
      return { session: { ...session, managed: true, sessionId: session.nativeId }, messages: messages.slice(offset, offset + limit), total: messages.length, offset, limit,
        inherited };
    },
    contextPreview(id: string, params = new URLSearchParams()) {
      const session = managed(id);
      if (!session) throw httpError(404, '会话不存在');
      const context = database.readSessionContext(tenantId, session.contextId);
      if (!context) throw httpError(409, '继承上下文不可用');
      const offset = Number(params.get('offset') || 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw httpError(400, '分页参数无效');
      const brief = jobsFor(read(), id).find(job => job.contextBrief)?.contextBrief;
      return { ...normalizedContextPreview(cleanContextEntries(context.entries), offset), ...(brief ? { brief } : {}) };
    },
    inherited(id: string, params = new URLSearchParams()) {
      const session = managed(id);
      if (!session) throw httpError(404, '会话不存在');
      const context = database.readSessionContext(tenantId, session.contextId);
      if (!context) throw httpError(409, '继承上下文不可用');
      const offset = Number(params.get('offset') || 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw httpError(400, '分页参数无效');
      const entries = cleanContextEntries(context.entries);
      return { messages: entries.slice(offset, offset + 100).map(entry => ({ ...entry, role: ['user', 'assistant', 'tool_call', 'tool_result'].includes(entry.role) ? entry.role : 'tool_result' })), total: entries.length, offset, digest: context.digest };
    },
    transfer(id: string, executionId: string, action: 'read' | 'upload', actor: { id?: string }, input?: { deviceId?: unknown; context?: unknown; bundle?: unknown; manifest?: unknown; probe?: unknown; format?: unknown; readyOnly?: unknown; failure?: unknown }) {
      const data = read();
      const job = checkedTransfer(id, executionId, action, actor, input?.deviceId, data);
      const contextId = job.contextSourceDeviceId === 'local' ? job.contextId! : job.id;
      if (action === 'upload') {
        if (input?.probe !== undefined) {
          let manifest: DetachedManifest;
          try { manifest = verifyDetachedManifest(input.probe); }
          catch { throw httpError(400, '交接清单格式或摘要无效'); }
          if (!manifest.snapshot.sources.includes(job.remoteContext!.sourceSessionId)) throw httpError(400, '交接清单缺少原始来源');
          const sealed = database.readContextManifest(tenantId, executionId);
          const existing = database.readSessionContext(tenantId, contextId);
          if ((sealed && sealed.manifestDigest !== manifest.manifestDigest) ||
              (existing && (existing.digest !== manifest.snapshot.digest || existing.id !== manifest.snapshot.id)) ||
              (job.status !== 'queued' && !sealed)) throw httpError(409, '交接记录已冻结，不能覆盖');
          const missingObjects: string[] = [];
          for (const item of manifest.objects) {
            const stored = database.readContextObjectMetadata(tenantId, executionId, item.digest);
            if (!stored) missingObjects.push(item.digest);
            else if (stored.mimeType !== item.mimeType || stored.bytes !== item.bytes) throw httpError(409, '已上传交接对象与清单不一致');
          }
          if (sealed && missingObjects.length) throw httpError(409, '已封存交接清单缺少对象');
          return { ready: true, missingObjects };
        }
        if (job.status !== 'queued' && !database.readSessionContext(tenantId, contextId)) throw httpError(409, '执行已不再等待交接包');
        if (typeof input?.failure === 'string') {
          if (!input.failure || input.failure.length > 2000) throw httpError(400, '交接失败信息无效');
          if (database.readSessionContext(tenantId, contextId)) return { ready: true };
          const failure = input.failure;
          const failed = database.recordContextTransferFailure(tenantId, executionId, job.contextSourceDeviceId, job.deviceId, contextId, job.contextDigest || '', failure, current => {
            const saved = checkedTransfer(id, executionId, action, actor, input.deviceId, current);
            if (saved.status !== 'queued') throw httpError(409, '执行已不再等待交接包');
            saved.contextTransferError = failure;
          });
          return failed ? { ready: false, failed: true } : { ready: true };
        }
        let value: SessionContext;
        let manifest: DetachedManifest | null = null;
        try {
          if (input?.manifest) {
            manifest = verifyDetachedManifest(input.manifest);
            const objects = new Map(manifest.objects.map(item => [item.digest, database.readContextObject(tenantId, executionId, item.digest)?.bytes]));
            if ([...objects.values()].some(item => !item)) throw new Error('交接对象尚未上传完整');
            value = restoreDetachedSnapshot(manifest, objects as Map<string, Uint8Array>);
          } else value = input?.bundle ? verifyBundle(input.bundle).snapshot : verifySnapshot(input?.context);
          if (input?.bundle && input.context && verifySnapshot(input.context).digest !== value.digest) throw new Error('交接包和旧版快照不一致');
        } catch { throw httpError(400, '交接快照校验失败'); }
        if (!value.sources.includes(job.remoteContext!.sourceSessionId)) throw httpError(400, '交接快照缺少原始来源');
        const existing = database.readSessionContext(tenantId, contextId);
        if (existing && existing.digest !== value.digest) throw httpError(409, '交接快照已冻结，不能覆盖');
        database.recordContextTransfer(tenantId, executionId, job.contextSourceDeviceId, job.deviceId, existing || value, contextId, manifest || undefined, current => {
          const saved = checkedTransfer(id, executionId, action, actor, input?.deviceId, current);
          bindTransferredContext(current, saved, existing || value);
          if (manifest) saved.contextManifestVersion = manifest.schemaVersion;
        });
        return { ready: true, digest: value.digest };
      }
      const snapshot = database.readSessionContext(tenantId, contextId);
      if (!snapshot) return { ready: false };
      // Recover queued uploads left by older servers between receipt and session writes.
      const session = managed(id, data)!;
      const unbound = job.contextSourceDeviceId !== 'local' && (!session.contextTransferred || session.contextId !== contextId);
      const bundle = database.recordContextTransfer(tenantId, executionId, job.contextSourceDeviceId, job.deviceId, snapshot, undefined, undefined, unbound ? current => {
        const saved = checkedTransfer(id, executionId, action, actor, input?.deviceId, current);
        bindTransferredContext(current, saved, snapshot);
      } : undefined);
      if (input?.format === 'manifest-v3' || input?.format === 'manifest-v4') {
        let manifest = database.readContextManifest(tenantId, executionId);
        if (!manifest) {
          const detached = detachSnapshot(snapshot, input.format === 'manifest-v4' ? 4 : 3);
          for (const item of detached.objects) database.saveContextObject(tenantId, executionId, item.digest, item.mimeType, item.data);
          database.saveContextManifest(tenantId, executionId, detached.manifest);
          manifest = detached.manifest;
        }
        if (input.readyOnly === '1') return { ready: true };
        if (input.format === 'manifest-v3' && manifest.schemaVersion === 4) {
          // An older reader always prepends a data URI. Re-encode the exact
          // frozen snapshot for that reader without changing the sealed receipt.
          const compatible = detachSnapshot(snapshot, 3).manifest;
          const available = new Set(manifest.objects.map(item => item.digest));
          if (compatible.objects.some(item => !available.has(item.digest))) return { ready: true, context: snapshot };
          return { ready: true, manifest: compatible };
        }
        return { ready: true, manifest };
      }
      return { ready: true, ...(input?.readyOnly === '1' ? {} : input?.format === 'bundle-v2' ? { bundle } : { context: snapshot }) };
    },
    transferObject(id: string, executionId: string, action: 'read' | 'upload', actor: { id?: string }, input: { deviceId?: unknown; digest: string; mimeType?: string; data?: Uint8Array }) {
      const job = checkedTransfer(id, executionId, action, actor, input.deviceId);
      if (!/^[a-f0-9]{64}$/.test(input.digest)) throw httpError(400, '交接对象标识无效');
      if (action === 'upload') {
        if (job.status !== 'queued' && !database.readContextManifest(tenantId, executionId)) throw httpError(409, '执行已不再等待交接对象');
        try { database.saveContextObject(tenantId, executionId, input.digest, input.mimeType || '', input.data || new Uint8Array()); }
        catch { throw httpError(400, '交接对象格式、摘要或大小无效'); }
        return { ready: true };
      }
      const manifest = database.readContextManifest(tenantId, executionId);
      if (!manifest?.objects.some(item => item.digest === input.digest)) throw httpError(404, '交接对象不存在');
      const object = database.readContextObject(tenantId, executionId, input.digest);
      if (!object) throw httpError(409, '交接对象尚未就绪');
      return object;
    },
    status(id: string) {
      if (!managed(id)) throw httpError(404, '会话不存在');
      const executions = jobsFor(read(), id).map(job => ({ ...publicExecution(job), prompt: job.userMessage }));
      const session = managed(id);
      if (!session) throw httpError(404, '会话不存在');
      const unresolved = session.status === 'preparing' && read().executions.find(job => job.taskId === session.taskId && job.status === 'unknown');
      if (unresolved) return { executions, execution: { ...publicExecution(unresolved), message: '来源执行结果待核对，确认结束后将自动继续准备上下文', prompt: '' } };
      return { executions, execution: session.preparationError ? { status: 'failed', message: session.preparationError, prompt: session.pendingMessage || '' } : session.status === 'preparing' ? { status: 'queued', message: '等待来源本轮结束，随后自动带上上下文', prompt: '' } : executions.at(-1) || null };
    },
    async create(id: string, input: ConversationInput, actor: { id?: string } = {}) {
      const requestId = requestKey(input), message = messageText(input.message, true);
      if (typeof input.targetAgent !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.targetAgent)) throw httpError(400, '请选择目标 Agent');
      const targetAgent = input.targetAgent;
      if (input.deviceId !== undefined && (typeof input.deviceId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.deviceId))) throw httpError(400, '目标设备格式无效');
      if (input.projectId !== undefined && (typeof input.projectId !== 'string' || input.projectId.length > 500)) throw httpError(400, '执行目标格式无效');
      if (input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.length > 2000)) throw httpError(400, '工作目录格式无效');
      if (input.directoryRequestId !== undefined && (typeof input.directoryRequestId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.directoryRequestId))) throw httpError(400, '目录选择标识无效');
      if (input.model !== undefined && (typeof input.model !== 'string' || input.model.length > 200)) throw httpError(400, '模型格式无效');
      if (input.reasoningEffort !== undefined && (typeof input.reasoningEffort !== 'string' || input.reasoningEffort.length > 80)) throw httpError(400, '思考强度格式无效');
      const projectId = typeof input.projectId === 'string' ? input.projectId : '';
      const targetDeviceId = typeof input.deviceId === 'string' ? input.deviceId : '';
      const requestedCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
      const directoryRequestId = typeof input.directoryRequestId === 'string' ? input.directoryRequestId : '';
      const model = typeof input.model === 'string' ? input.model.trim() : '';
      const reasoningEffort = typeof input.reasoningEffort === 'string' ? input.reasoningEffort.trim() : '';
      const fingerprint = createHash('sha256').update(JSON.stringify([id, targetAgent, targetDeviceId, projectId, requestedCwd, directoryRequestId, model, reasoningEffort, message])).digest('hex');
      const repeated = read().sessions.find(session => session.createRequestId === requestId);
      if (repeated) {
        if (repeated.createFingerprint !== fingerprint) throw httpError(409, '发送标识已用于另一请求');
        if (message && repeated.status !== 'preparing') await this.send(repeated.id, { requestId, message });
        return { sessionId: repeated.id, taskId: repeated.taskId };
      }
      // Execution completion can race both source capture and target discovery.
      const before = read();
      const origin = await source(id, before);
      const originDeviceId = origin.session.deviceId || 'local';
      const allProjects = (await execution.targets()).projects.filter(project => (project.agent || 'codex') === targetAgent && project.deviceId === (targetDeviceId || originDeviceId));
      const project = projectId ? allProjects.find(item => item.id === projectId) : allProjects.find(item => item.cwd === origin.session.cwd) || allProjects[0];
      if (!project) throw httpError(projectId ? 400 : 422, projectId ? '请选择可用执行目标' : `来源设备上没有可用的 ${agentDisplayName(targetAgent)}，请配置该 Agent 后重试`);
      const deviceId = project.deviceId || 'local';
      const sourceDeviceId = originDeviceId;
      const contextSourceDeviceId = contextSourceDevice(origin.session);
      const sourceSessionId = origin.session.source === 'conversation' ? origin.session.id : id;
      if (deviceId !== sourceDeviceId && !requestedCwd) throw httpError(400, '跨设备交接请明确选择目标设备的工作目录');
      const selectedModel = (project.models || []).find(item => item.id === (model || project.defaultModel));
      if (model && !selectedModel) throw httpError(400, '所选模型不属于目标 Agent');
      const efforts = selectedModel?.reasoningEfforts?.length ? selectedModel.reasoningEfforts : project.reasoningEfforts || [];
      if (reasoningEffort && !efforts.some(item => item.id === reasoningEffort)) throw httpError(400, '所选思考强度不受当前模型支持');
      let cwd = requestedCwd || (deviceId === sourceDeviceId ? origin.session.cwd : '') || project.cwd;
      if (deviceId !== 'local' && cwd !== project.cwd) {
        const selection = read().directoryRequests?.find(item => item.id === directoryRequestId);
        if (!selection || selection.status !== 'completed' || selection.requestedBy !== actor.id || selection.deviceId !== deviceId || selection.projectId !== project.id || selection.cwd !== cwd) throw httpError(409, '请在目标设备重新选择工作目录');
      }
      if (deviceId === 'local') cwd = resolveLocalDirectory(project.cwd, cwd, 409);
      let snapshot = freezeContext(origin.entries, origin.sources, origin.partial);
      const result = database.mutateTaskCenter(tenantId, data => {
        const duplicate = data.sessions.find(session => session.createRequestId === requestId);
        if (duplicate) {
          if (duplicate.createFingerprint !== fingerprint) throw httpError(409, '发送标识已用于另一请求');
          return { sessionId: duplicate.id, taskId: duplicate.taskId, duplicate: true };
        }
        let task = sourceTask(data, origin);
        const assignment = task?.collaborationId ? task : undefined;
        if (task) {
          const taskId = task.id;
          checkManualResolution(before, data, taskId);
          if (data.executions.some(job => job.taskId === taskId && job.status === 'unknown')) throw httpError(409, '来源执行结果待核对，请先核对原会话');
        }
        const waiting = task && (busy(data, task.id) || before.tasks.find(candidate => candidate.id === task.id)?.revision !== task.revision);
        if (assignment && (waiting || data.executions.some(job => job.taskId === assignment.id && isCollaborationRunUnresolved(job)))) throw httpError(409, '请等待原分工执行结束并核对结果后，再带上下文新开会话');
        if (task) {
          const taskId = task.id;
          snapshot = freezeContext([{ role: 'reference', text: String(clean({ text: `任务状态：${task.status}；任务版本：${task.revision}；上下文版本：${task.contextVersion}\n${taskContent(task)}` })?.text || ''), source: `task:${taskId}` }, ...snapshot.entries.filter(entry => entry.source !== `task:${taskId}`)], snapshot.sources, snapshot.partial);
        }
        if (!task || assignment) {
          task = { id: randomUUID(), title: origin.session.title, content: origin.session.title, status: 'ready', revision: 1, contextVersion: 1,
            sessionIds: assignment ? [] : [id], ...(assignment ? { parentTaskId: assignment.id } : {}), events: [], createdAt: now(), updatedAt: now() };
          data.tasks.push(task);
        }
        database.saveSessionContext(tenantId, snapshot);
        const sessionId = createHash('sha256').update(randomUUID()).digest('hex');
        data.sessions.push({ id: sessionId, source: 'conversation', managed: true, taskId: task.id, sourceSessionId, contextSourceTitle: origin.session.title, contextSourceDeviceId, contextId: snapshot.id, createRequestId: requestId, createFingerprint: fingerprint,
          agent: targetAgent, agentLabel: agentDisplayName(targetAgent), model: model || undefined, reasoningEffort: reasoningEffort || undefined,
          deviceId, projectId: project.id, directoryRequestId: directoryRequestId || undefined, appServerProjectId: project.appServerProjectId, protocol: project.protocol || 'legacy', cwd, nativeId: null,
          title: origin.session.title, status: waiting ? 'preparing' : 'ready', pendingMessage: message, pendingRequestId: requestId, partial: snapshot.partial, createdAt: now(), updatedAt: now(), excerpt: '' });
        task.sessionIds.push(sessionId); task.revision++; task.updatedAt = now();
        task.events.unshift({ id: randomUUID(), at: now(), message: `带上下文新开 ${targetAgent} 会话` });
        return { sessionId, taskId: task.id, duplicate: false };
      });
      const created = managed(result.sessionId);
      if (!created) throw httpError(409, '会话创建失败');
      if (message && created.status !== 'preparing') await this.send(result.sessionId, { requestId, message });
      return { sessionId: result.sessionId, taskId: result.taskId };
    },
    async send(id: string, input: ConversationInput) {
      if (closed) throw httpError(503, '服务正在关闭');
      const requestId = requestKey(input), message = messageText(input.message);
      const data = read(), session = managed(id, data);
      if (!session) throw httpError(404, '会话不存在');
      if (session.preparationError) throw httpError(409, session.preparationError);
      if (session.status === 'preparing') throw httpError(409, '正在等待来源会话结束，稍后自动准备好上下文');
      const prior = data.executions.find(job => job.requestId === requestId);
      if (prior) {
        if (prior.conversationId !== id || prior.userMessage !== message) throw httpError(409, '发送标识已用于另一条消息');
        return { executionId: prior.id, taskId: session.taskId };
      }
      const snapshot = database.readSessionContext(tenantId, session.contextId);
      if (!snapshot) throw httpError(409, '继承上下文不可用');
      const first = !session.nativeId;
      // A cancelled first turn can already have a sealed snapshot, but no native session yet.
      const contextSourceDeviceId = contextSourceDevice(session);
      const crossDevice = first && contextSourceDeviceId !== session.deviceId;
      const compiled = first && session.deviceId === 'local' && !crossDevice ? await contextPrompt(snapshot, message, contextRoot, 120000, true, summarize) : { prompt: message, compacted: false, images: [], markdownPath: '', preparedBrief: undefined };
      if (closed) throw httpError(503, '服务正在关闭');
      const remote = first && contextSourceDeviceId !== 'local' ? remoteSource(session, data) : null;
      const job = database.mutateTaskCenter(tenantId, current => {
        const duplicate = current.executions.find(candidate => candidate.requestId === requestId);
        if (duplicate) {
          if (duplicate.conversationId !== id || duplicate.userMessage !== message) throw httpError(409, '发送标识已用于另一条消息');
          return { ...duplicate, replay: true };
        }
        const s = managed(id, current);
        if (!s) throw httpError(404, '会话不存在');
        if (s.preparationError) throw httpError(409, s.preparationError);
        const task = current.tasks.find(candidate => candidate.id === s.taskId);
        if (!task) throw httpError(409, '会话关联任务不存在');
        checkManualResolution(data, current, task.id);
        if (busy(current, task.id)) throw httpError(409, '请等待当前执行完成，结果未知时先核对原会话');
        if (s.status === 'preparing' || s.taskId !== session.taskId || s.nativeId !== session.nativeId ||
            s.contextId !== session.contextId || contextSourceDevice(s) !== contextSourceDeviceId) throw httpError(409, '会话已更新，请重试');
        const j: Execution = { id: randomUUID(), requestId, conversationId: id, sourceSessionId: s.sourceSessionId, ...(first ? { contextSourceDeviceId } : {}), contextId: s.contextId, contextDigest: snapshot.digest,
          ...(crossDevice ? { contextManifestVersion: 4 } : {}),
          contextCompacted: compiled.compacted, taskId: task.id, contextVersion: task.contextVersion, userMessage: message, prompt: compiled.prompt,
          ...(compiled.preparedBrief ? { contextBrief: compiled.preparedBrief } : {}),
          ...(s.deviceId === 'local' && compiled.markdownPath ? { contextMarkdownPath: compiled.markdownPath } : {}),
          ...(s.deviceId === 'local' && compiled.markdownPath ? { contextCoverage: { records: cleanContextEntries(snapshot.entries).length, images: compiled.images.length, partial: snapshot.partial } } : {}),
          ...(remote ? { remoteContext: { ...remote, contextDigest: snapshot.digest } } : {}),
          ...(compiled.images.length ? { promptImages: compiled.images } : {}),
          agent: s.agent, agentLabel: s.agentLabel, deviceId: s.deviceId, cwd: s.cwd, projectId: s.projectId, directoryRequestId: s.directoryRequestId, appServerProjectId: s.appServerProjectId, protocol: s.protocol, model: s.model || null, reasoningEffort: s.reasoningEffort || null,
          ...(s.nativeId ? s.protocol === 'acp' ? { resumeSessionId: s.nativeId } : { resumeThreadId: s.nativeId } : {}),
          title: s.title, status: 'queued', createdAt: now(), updatedAt: now(), output: '', message: '已提交消息', sessionId: null, threadId: null, turnId: null };
        (current.executions ||= []).push(j); s.pendingMessage = ''; s.pendingRequestId = null; s.status = 'queued'; s.updatedAt = now(); task.status = 'running'; task.revision++;
        return j;
      });
      if (!job.replay && !(job.deviceId === 'local' && crossDevice)) execution.launch(job);
      return { executionId: job.id, taskId: session.taskId };
    },
    async preparePending() {
      if (preparing || closed) return;
      preparing = true;
      try {
        for (const job of database.readConversationExecutionCandidates(tenantId).filter(item => item.deviceId === 'local' && item.contextSourceDeviceId && item.contextSourceDeviceId !== 'local' && !item.resumeSessionId && !item.resumeThreadId && item.status === 'queued')) {
          if (closed || !job.conversationId) return;
          const transferred = database.readSessionContext(tenantId, job.id);
          if (!transferred && !job.contextTransferError) continue;
          try {
            if (job.contextTransferError) throw new Error(job.contextTransferError);
            if (!transferred) throw new Error('跨设备交接包不可用');
            const compiled = await contextPrompt(transferred, job.userMessage || '', contextRoot, 120000, true, summarize);
            if (closed) return;
            const ready = database.mutateTaskCenter(tenantId, data => {
              const saved = data.executions.find(item => item.id === job.id);
              if (!saved || saved.status !== 'queued') return null;
              bindTransferredContext(data, saved, transferred);
              Object.assign(saved, { prompt: compiled.prompt, promptImages: compiled.images, contextMarkdownPath: compiled.markdownPath, contextBrief: compiled.preparedBrief, contextSourcePartial: transferred.partial,
                contextCoverage: { records: cleanContextEntries(transferred.entries).length, images: compiled.images.length, partial: transferred.partial },
                message: '交接包已送达，正在启动本机 Agent', updatedAt: now() });
              return structuredClone(saved);
            });
            if (ready) execution.launch(ready);
          } catch (caught: unknown) {
            if (closed) return;
            database.mutateTaskCenter(tenantId, data => {
              const saved = data.executions.find(item => item.id === job.id);
              if (saved?.status === 'queued') { saved.status = 'failed'; saved.message = `跨设备交接失败：${caught instanceof Error ? caught.message : String(caught)}`; saved.updatedAt = now(); }
              const session = managed(job.conversationId!, data);
              if (session && saved?.status === 'failed') { session.status = 'error'; session.preparationError = saved.message; }
              const task = data.tasks.find(item => item.id === job.taskId);
              if (task && saved?.status === 'failed') { task.status = 'error'; task.revision++; task.updatedAt = now(); }
            });
          }
        }
        for (const pending of database.readConversationSessionCandidates(tenantId).filter((session): session is ManagedSession => session.source === 'conversation' && (session.status === 'preparing' || (session.status === 'ready' && Boolean(session.pendingMessage))))) {
          if (busy(read(), pending.taskId)) continue;
          try {
            if (pending.status === 'ready') {
              await service.send(pending.id, { message: pending.pendingMessage, requestId: pending.pendingRequestId });
              continue;
            }
            const sourceRevision = read().tasks.find(candidate => candidate.id === pending.taskId)?.revision;
            const origin = await source(pending.sourceSessionId);
            if (closed) return;
            const task = read().tasks.find(candidate => candidate.id === pending.taskId);
            if (!task) throw httpError(409, '会话关联任务不存在');
            const updated = freezeContext([{ role: 'reference', text: String(clean({ text: `任务状态：${task.status}；任务版本：${task.revision}；上下文版本：${task.contextVersion}\n${taskContent(task)}` })?.text || ''), source: `task:${task.id}` }, ...origin.entries.filter((e: ContextEntry) => e.source !== `task:${task.id}`)], origin.sources, origin.partial);
            const ready = database.mutateTaskCenter(tenantId, data => {
              const session = managed(pending.id, data);
              if (!session) return false;
              if (session.status !== 'preparing' || busy(data, session.taskId) || data.tasks.find(candidate => candidate.id === session.taskId)?.revision !== sourceRevision) return false;
              if (session.taskId !== pending.taskId || sourceTask(data, origin)?.id !== session.taskId) throw httpError(409, '来源会话归属已变更，请核对后重新创建');
              database.saveSessionContext(tenantId, updated);
              session.contextId = updated.id;
              session.contextSourceDeviceId = contextSourceDevice(origin.session);
              session.status = 'ready'; session.updatedAt = now();
              return true;
            });
            if (ready && pending.pendingMessage) await service.send(pending.id, { message: pending.pendingMessage, requestId: pending.pendingRequestId });
          } catch (error: unknown) {
            if (closed) return;
            const message = error instanceof Error ? error.message : String(error);
            database.mutateTaskCenter(tenantId, data => {
              const session = managed(pending.id, data);
              if (session && !session.preparationError && session.pendingRequestId === pending.pendingRequestId &&
                  (session.status === 'preparing' || session.status === 'ready')) {
                session.status = 'error'; session.preparationError = message;
              }
            });
          }
        }
      } finally { preparing = false; }
    }
  };
  return service;
}
