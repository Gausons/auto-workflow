import { randomUUID } from 'node:crypto';
import { agentDisplayName } from '../shared/agentLabels.js';
import { taskContent, taskTitle } from '../shared/taskContent.js';
import { isExecutionUnresolved } from '../shared/executionState.js';
import { hostname } from 'node:os';
import { localExecutionEnabled } from './localExecution.js';
import { syncedSessionId, executionSession, nativeSessionKey, indexSessionResults, publicExecution, executionResult } from './sessionIdentity.js';
import { findCollaboration, requireFinishedCollaborationRuns } from './collaborationValidation.js';
import { httpError } from './rbac.js';
import { validateRemoteHistory, remoteHistorySummary } from './remoteHistory.js';
import { sortTasks, taskCenterDelta, type TaskCenterChangeIds } from '../shared/taskCenterSync.js';
import type { Actor, AgentProject, Device, DeviceHistorySource, Handoff, HandoffMode, HandoffStatus, RemoteHistory, Session, Task, TaskCenterData, TaskContext, TaskStatus } from '../shared/taskTypes.js';

const statuses: TaskStatus[] = ['waiting', 'error', 'running', 'ready', 'review', 'completed'];
const contextKeys: Array<keyof TaskContext> = ['goal', 'constraints', 'decisions', 'next', 'files'];
type InputRecord = Record<string, unknown>;
interface TaskCenterDatabase {
  workspaceDevices?: { reserved(team: string, deviceId: string): boolean };
  readTaskCenter(tenantId: string, options?: { compact: boolean }): TaskCenterData;
  readTaskCenterChanges?(tenantId: string, since: number, compact?: boolean): { data: TaskCenterData; reset: boolean; changes: TaskCenterChangeIds };
  mutateTaskCenter<T>(tenantId: string, update: (data: TaskCenterData) => T, historySelection?: string[]): T;
  stageRemoteSessionHistory(tenantId: string, sessionId: string, value: unknown): RemoteHistory | null;
  setRemoteSessionHistory(tenantId: string, sessionId: string, history: RemoteHistory | null): void;
}
interface HistoryCatalog {
  providers: Array<{ id: string; label?: string; status?: DeviceHistorySource['status']; skipped?: number }>;
  sessions: Array<Partial<Session> & Pick<Session, 'id' | 'agent' | 'title' | 'cwd' | 'updatedAt'>>;
}
interface TaskCenterHistory { catalog(): Promise<HistoryCatalog> }
interface TaskCommand extends InputRecord {
  action?: string;
  taskId?: string;
  revision?: number;
  title?: unknown;
  content?: unknown;
  context?: InputRecord;
  status?: string;
  sessionId?: string;
  targetTaskId?: string;
  targetRevision?: number;
  deviceId?: unknown;
  name?: unknown;
  agents?: unknown;
  codexProjects?: unknown;
  capabilities?: unknown;
  sessions?: unknown;
  mode?: string;
  agent?: unknown;
  targetSessionId?: string;
  instruction?: unknown;
  includeFiles?: boolean;
  includeSources?: boolean;
  handoffId?: string;
  note?: unknown;
  source?: InputRecord;
}
interface LocalCatalog { device: Device; sessions: Session[] }

const isRecord = (value: unknown): value is InputRecord => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = 12000) => {
  if (typeof value !== 'string' || value.length > max) throw httpError(400, `文本格式无效或超过 ${max} 字符`);
  return value.trim();
};
const required = (value: unknown, max = 12000) => { const s = text(value, max); if (!s) throw httpError(400, '请填写必填内容'); return s; };
const find = <T extends { id: string }>(items: T[], id: unknown): T => { const item = items.find(v => v.id === id); if (!item) throw httpError(404, '记录不存在'); return item; };
const now = () => new Date().toISOString();
const online = (device: Device) => device.id === 'local' || Date.now() - Date.parse(device.lastSeen) < 90000;
const event = (task: Task, message: string) => { task.events.unshift({ id: randomUUID(), at: now(), message }); task.updatedAt = now(); task.events = task.events.slice(0, 200); };
const taskContext = (value: InputRecord | Partial<TaskContext> = {}, title = ''): TaskContext => {
  const record = value as InputRecord;
  return Object.fromEntries(contextKeys.map(key => [key, text(record[key] ?? (key === 'goal' ? title : ''))])) as unknown as TaskContext;
};
const inputRecord = (value: unknown): InputRecord => isRecord(value) ? value : {};

// Handoffs can reference multiple linked sources. Other task commands use at most
// one existing history. Keep heartbeat input and ownership checks in the transaction.
function commandHistoryIds(input: TaskCommand): string[] | undefined {
  if (input.action === 'handoff') return undefined;
  if (input.action !== 'heartbeat') return typeof input.sessionId === 'string' ? [input.sessionId.trim()] : [];
  if (typeof input.deviceId !== 'string' || input.deviceId.length > 80 ||
      !Array.isArray(input.sessions) || input.sessions.length > 100) return [];
  const ids: string[] = [];
  for (const s of input.sessions) {
    if (isRecord(s) && typeof s.agent === 'string' && s.agent.length <= 80 && typeof s.nativeId === 'string' && s.nativeId.length <= 250) {
      ids.push(syncedSessionId(input.deviceId.trim(), s.agent.trim(), s.nativeId.trim()));
    }
  }
  return ids;
}

export function createTaskCenter({ database, tenantId, history, environment = {}, localHandoffAgents }: {
  database: TaskCenterDatabase; tenantId: string; history: TaskCenterHistory; environment?: Record<string, string | undefined>;
  localHandoffAgents?: () => Promise<string[]>;
}) {
  const canExecuteLocally = localExecutionEnabled(environment);
  async function catalog(): Promise<LocalCatalog> {
    const result = await history.catalog();
    const historySources = result.providers.map(provider => ({
      id: provider.id, label: provider.label || provider.id, status: provider.status || 'unknown',
      sessionCount: result.sessions.filter(session => session.agent === provider.id).length, skipped: provider.skipped || 0
    }));
    return {
      device: { id: 'local', name: hostname(), agents: historySources.filter(source => source.status === 'available' || source.sessionCount > 0).map(source => source.id), historySources, localExecutionEnabled: canExecuteLocally, lastSeen: now(), transport: 'manual' },
      sessions: result.sessions.map(s => ({ ...s, deviceId: 'local', nativeId: s.sessionId || s.id, historyId: s.id, excerpt: '' }))
    };
  }
  function snapshot(local: LocalCatalog, data = database.readTaskCenter(tenantId)): TaskCenterData {
    const correctedTasks = new Set<string>();
    const executions = (data.executions || []).map(job => {
      const result = publicExecution(executionResult(job));
      // Task status follows the last appended turn, not the last receipt.
      if (job.status === 'completed' && result.status === 'failed') correctedTasks.add(job.taskId);
      else correctedTasks.delete(job.taskId);
      // Chat uploads are downloaded through their room, never via runner-local paths.
      return result.attachments?.length && result.userMessage
        ? { ...result, prompt: result.userMessage, attachments: undefined } : result;
    });
    const applyResult = indexSessionResults(executions);
    const synthetic = new Set(data.sessions.filter(s => s.nativeId && (executionSession(s) || s.source === 'conversation')).map(nativeSessionKey));
    const imported = new Map<string, string>();
    const allSessions = [...local.sessions, ...data.sessions];
    for (const s of allSessions) {
      if (!s.nativeId || executionSession(s) || s.source === 'conversation') continue;
      const key = nativeSessionKey(s);
      if (synthetic.has(key) && !imported.has(key)) imported.set(key, s.historyId || s.id);
    }
    const sessions = allSessions.filter(s => executionSession(s) || s.source === 'conversation' || !synthetic.has(nativeSessionKey(s)))
      .map(s => applyResult(executionSession(s) ? { ...s, historyId: imported.get(nativeSessionKey(s)) } : s));
    // Directed handoff documents and request metadata are served by the team collaboration API.
    const { collaborations: _collaborations, ...publicData } = data;
    return { ...publicData, devices: [local.device, ...data.devices].map(d => ({ ...d, online: online(d), cardHidden: data.hiddenDeviceIds?.includes(d.id) || false })),
      executions, sessions: sessions.map(remoteHistorySummary), tasks: sortTasks(data.tasks.map(task => {
        const corrected = correctedTasks.has(task.id) && task.status === 'review';
        return { ...task, ...(corrected ? { status: 'error' as const } : {}), content: taskContent(task) };
      })) };
  }
  async function command(rawInput: unknown, actor: Actor, registered?: (deviceId: string) => void) {
    if (!isRecord(rawInput)) throw httpError(400, '请求必须是对象');
    const input = rawInput as TaskCommand;
    if (input.context !== undefined && (!input.context || typeof input.context !== 'object' || Array.isArray(input.context))) throw httpError(400, '上下文格式无效');
    const heartbeat = input.action === 'heartbeat';
    const historySelection = commandHistoryIds(input);
    const local = heartbeat ? undefined : await catalog();
    // Only an explicit local handoff can require discovery. Read-only snapshots
    // and connector heartbeats must not start adapters on the server.
    if (local && canExecuteLocally && localHandoffAgents && input.action === 'handoff' && input.deviceId === 'local' &&
        typeof input.agent === 'string' && !local.device.agents.includes(input.agent)) {
      local.device.agents.push(...await localHandoffAgents());
    }
    return database.mutateTaskCenter(tenantId, data => {
      const allSessions = local ? [...local.sessions, ...data.sessions] : data.sessions;
      const allDevices = local ? [local.device, ...data.devices] : data.devices;
      const taskFor = () => find(data.tasks, input.taskId);
      const editable = (task: Task) => { if (input.revision !== task.revision) throw httpError(409, '任务已在其他位置更新，请刷新后重试'); };
      const requireIdleSource = (task: Task) => {
        if (task.status === 'running' || data.executions?.some(job => job.taskId === task.id && isExecutionUnresolved(job))) {
          throw httpError(409, '请先在原 Agent 停止或完成当前步骤，并核对执行和连接释放状态');
        }
      };
      const saveTask = (titleValue: unknown, context: InputRecord | Partial<TaskContext> = {}, contentValue?: unknown) => {
        let title = titleValue, content = contentValue === undefined ? undefined : required(contentValue, 64000);
        if (content !== undefined) title = taskTitle(content);
        const normalizedTitle = required(title, 120);
        const task: Task = { id: randomUUID(), title: normalizedTitle, status: 'ready', revision: 1, contextVersion: 1,
          context: taskContext(context, normalizedTitle),
          sessionIds: [], events: [], createdAt: now(), updatedAt: now() };
        if (content !== undefined) { task.content = content; delete task.context; }
        if (input.source?.type === 'defect') task.source = { type: 'defect', id: required(input.source.id, 250), code: text(input.source.code ?? '', 120) };
        event(task, '创建任务'); data.tasks.push(task); return task;
      };
      const attach = (task: Task, id: unknown) => {
        const session = find(allSessions, id);
        if (data.tasks.some(t => t.id !== task.id && t.sessionIds.includes(session.id))) throw httpError(409, '会话已归属其他任务，请使用引用信息');
        if (!task.sessionIds.includes(session.id)) { task.sessionIds.push(session.id); event(task, `关联会话：${session.title}`); }
        return session;
      };
      switch (input.action) {
        case 'remove-device-card':
        case 'restore-device-card': {
          const id = required(input.deviceId, 80);
          const device = find(allDevices, id);
          if (device.id !== 'local' && device.owner !== actor.id) throw httpError(403, '设备属于其他账号');
          const hidden = new Set(data.hiddenDeviceIds || []);
          if (input.action === 'remove-device-card') hidden.add(id); else hidden.delete(id);
          data.hiddenDeviceIds = [...hidden];
          return { deviceId: id };
        }
        case 'create': {
          const task = saveTask(input.title, input.context, input.content);
          if (input.sessionId) attach(task, input.sessionId);
          return { taskId: task.id, revision: task.revision };
        }
        case 'update': {
          const task = taskFor(); editable(task);
          if (data.executions?.some(j => j.taskId === task.id && isExecutionUnresolved(j))) throw httpError(409, 'Agent 正在执行或结果待核对，请先处理执行记录');
          const previousContent = taskContent(task);
          const content = input.content !== undefined ? required(input.content, 64000) : undefined;
          if (task.collaborationId) {
            const collaboration = findCollaboration(data, task.collaborationId);
            if (input.status === 'completed') requireFinishedCollaborationRuns(data, collaboration, task.id);
            if (input.context !== undefined || (input.title !== undefined && input.title !== task.title)) throw httpError(400, '请通过任务正文更新协作目标或分工职责');
            const contentChanged = content !== undefined && content !== previousContent;
            if (contentChanged) {
              if (collaboration.parentTaskId === task.id) {
                collaboration.goal = required(content, 8000);
              } else {
                const part = collaboration.participants.find(item => item.taskId === task.id);
                if (!part) throw httpError(409, '分工任务的归属无法核对');
                part.responsibility = required(content, 2000);
              }
            }
            if (contentChanged || (input.status === 'completed') !== (task.status === 'completed')) {
              collaboration.revision++;
              collaboration.updatedAt = now();
            }
          } else {
            task.title = content !== undefined ? taskTitle(content) : required(input.title ?? task.title, 120);
          }
          if (!statuses.includes(input.status as TaskStatus)) throw httpError(400, '任务状态无效');
          if (data.handoffs.some(h => h.taskId === task.id && h.mode === 'continue' && ['pending', 'received'].includes(h.status))) throw httpError(409, '请先完成或取消当前交接，再修改任务');
          if (content !== undefined) {
            if (content !== previousContent) task.contextVersion++;
            task.content = content; delete task.context;
          } else if (input.context !== undefined) {
            const context = taskContext(input.context);
            if (JSON.stringify(context) !== JSON.stringify(task.context)) { task.context = context; delete task.content; task.contextVersion++; }
          }
          task.status = input.status as TaskStatus; task.revision++; event(task, `${input.status === 'completed' ? '用户标记任务完成' : '更新任务'} · 上下文 v${task.contextVersion}`); return { taskId: task.id };
        }
        case 'link': {
          const task = taskFor(); editable(task); attach(task, input.sessionId); task.revision++; return { taskId: task.id };
        }
        case 'unlink':
        case 'move': {
          const task = taskFor(); editable(task);
          const sessionId = required(input.sessionId, 250);
          if (!task.sessionIds.includes(sessionId)) throw httpError(404, '会话不属于此任务');
          const busy = (id: string) => data.executions?.some(j => j.taskId === id && isExecutionUnresolved(j)) || data.handoffs.some(h => (h.taskId === id || h.destinationTaskId === id) && ['pending', 'received'].includes(h.status));
          if (busy(task.id)) throw httpError(409, '请先处理当前执行或交接，再调整归属');
          let target: Task | undefined;
          if (input.action === 'move') {
            target = find(data.tasks, input.targetTaskId);
            if (target.id === task.id) throw httpError(400, '请选择其他任务');
            if (target.revision !== input.targetRevision || busy(target.id)) throw httpError(409, '目标任务已更新或正在执行，请刷新后重试');
          }
          const session = allSessions.find(s => s.id === sessionId);
          if (session?.source === 'conversation') {
            if (!target) throw httpError(409, '工作台新会话需要保留任务归属，请移动到其他任务');
            session.taskId = target.id;
            for (const job of data.executions || []) if (job.conversationId === session.id) job.taskId = target.id;
          }
          task.sessionIds = task.sessionIds.filter(id => id !== sessionId);
          task.revision++; event(task, `解除会话关联：${session?.title || sessionId}`);
          if (target) { target.sessionIds.push(sessionId); target.revision++; event(target, `从任务「${task.title}」移入会话：${session?.title || sessionId}`); }
          return { taskId: target?.id || task.id };
        }
        case 'heartbeat': {
          const id = required(input.deviceId, 80);
          if (!/^[a-zA-Z0-9_-]+$/.test(id) || id === 'local') throw httpError(400, '设备标识无效');
          let device = data.devices.find(d => d.id === id);
          if (device?.sharedFromPersonal || (!device && database.workspaceDevices?.reserved(tenantId, id))) throw httpError(409, '此设备通过个人空间连接');
          if (device && device.owner !== actor.id) throw httpError(403, '设备属于其他账号');
          if (!Array.isArray(input.agents) || input.agents.length > 20) throw httpError(400, 'Agent 列表无效');
          const devicePatch: Device = { id, owner: actor.id, name: required(input.name, 120), agents: input.agents.map(agent => required(agent, 80)), lastSeen: now(), transport: 'connector' };
          if (!device) { device = devicePatch; data.devices.push(device); } else Object.assign(device, devicePatch);
          const capabilities = inputRecord(input.capabilities);
          device.capabilities = {
            resumeCodex: capabilities.resumeCodex === true, gitBranches: capabilities.gitBranches === true,
            taskAttachments: capabilities.taskAttachments === true, collaborationSessions: capabilities.collaborationSessions === true
          };
          if (input.codexProjects !== undefined) {
            if (!Array.isArray(input.codexProjects) || input.codexProjects.length > 100) throw httpError(400, 'Codex 项目列表无效');
            device.codexProjects = input.codexProjects.map(value => { const p = inputRecord(value); return ({
              id: required(p?.id, 100), name: required(p?.name, 120), cwd: required(p?.cwd, 2000), protocol: p?.protocol === 'acp' ? 'acp' : 'legacy', agent: text(p?.agent ?? 'codex', 80) || 'codex', appServerProjectId: p?.appServerProjectId === null ? null : text(p?.appServerProjectId ?? '', 100) || undefined,
              models: Array.isArray(p?.models) ? p.models.slice(0, 30).map(value => { const model = inputRecord(value); return ({ id: required(model?.id, 120), name: required(model?.name || model?.id, 120), description: text(model?.description || '', 500), defaultReasoningEffort: text(model?.defaultReasoningEffort || '', 40), reasoningEfforts: Array.isArray(model?.reasoningEfforts) ? model.reasoningEfforts.slice(0, 10).map(value => { const effort = inputRecord(value); return ({ id: required(effort?.id, 40), name: required(effort?.name || effort?.id, 80), description: text(effort?.description || '', 500) }); }) : [] }); }) : [],
              defaultModel: text(p?.defaultModel || '', 120), defaultReasoningEffort: text(p?.defaultReasoningEffort || '', 40),
              reasoningEfforts: Array.isArray(p?.reasoningEfforts) ? p.reasoningEfforts.slice(0, 10).map(value => { const effort = inputRecord(value); return ({ id: required(effort?.id, 40), name: required(effort?.name || effort?.id, 80), description: text(effort?.description || '', 500) }); }) : []
            }); });
          }
          if (!Array.isArray(input.sessions) || input.sessions.length > 100) throw httpError(400, '每批最多同步 100 个会话');
          for (const value of input.sessions) {
            if (!isRecord(value)) throw httpError(400, '会话格式无效');
            const s = value;
            const nativeId = required(s.nativeId, 250), agent = required(s.agent, 80);
            if (!device.agents.includes(agent)) throw httpError(400, '会话 Agent 不属于设备');
            const id = syncedSessionId(device.id, agent, nativeId);
            const createdAt = typeof s.createdAt === 'string' && Number.isFinite(Date.parse(s.createdAt)) ? new Date(s.createdAt).toISOString() : undefined;
            const updatedAt = typeof s.updatedAt === 'string' && Number.isFinite(Date.parse(s.updatedAt)) ? new Date(s.updatedAt).toISOString() : now();
            if (s.historyUpload !== undefined && s.remoteHistory !== undefined) throw httpError(400, '历史上传格式冲突');
            const staged = s.historyUpload === undefined ? null : database.stageRemoteSessionHistory(tenantId, id, s.historyUpload);
            const old = data.sessions.findIndex(session => session.id === id);
            if (s.historyUpload !== undefined && !staged && old >= 0) continue;
            const remoteHistory = staged || (s.remoteHistory === undefined ? undefined : validateRemoteHistory(s.remoteHistory));
            const item: Session = { id, nativeId, deviceId: device.id, agent, agentLabel: text(s.agentLabel ?? agent, 120), title: required(s.title, 120), cwd: text(s.cwd ?? '', 2000), createdAt,
              model: text(s.model ?? '', 500), branch: text(s.branch ?? '', 500), remoteHistory,
              status: text(s.status ?? 'unknown', 80), archived: s.archived === true, updatedAt,
              excerpt: text(s.excerpt ?? '', 23000), partial: true };
            if (s.historyUpload === undefined || staged) database.setRemoteSessionHistory(tenantId, id, remoteHistory ?? null);
            const summary = remoteHistorySummary(item);
            if (remoteHistory && old >= 0) summary.syncedImageCount = data.sessions[old].syncedImageCount;
            if (old < 0) data.sessions.push(summary); else data.sessions[old] = summary;
          }
          registered?.(id);
          return { deviceId: id };
        }
        case 'handoff': {
          const task = taskFor(); editable(task);
          if (task.collaborationId) throw httpError(409, '请进入协作空间，通过交接文档向其他分工传递信息');
          if (!['continue', 'branch', 'reference'].includes(input.mode || '')) throw httpError(400, '交接方式无效');
          const mode = input.mode as HandoffMode;
          const device = find(allDevices, input.deviceId), agent = required(input.agent, 80);
          if (!device.agents.includes(agent)) throw httpError(400, '目标 Agent 不存在');
          if (mode === 'continue') requireIdleSource(task);
          if (input.mode === 'continue' && data.handoffs.some(h => h.taskId === task.id && h.mode === 'continue' && ['pending', 'received'].includes(h.status))) throw httpError(409, '已有待完成的接续，请先处理或取消');
          let targetSessionId: string | null = null;
          if (input.mode === 'reference') {
            const target = find(allSessions, input.targetSessionId);
            if (target.deviceId !== device.id || target.agent !== agent) throw httpError(400, '请选择目标位置上的会话');
            targetSessionId = target.id;
          }
          const instruction = required(input.instruction);
          let destination = task;
          if (input.mode === 'branch') { destination = saveTask(`${task.title.slice(0, 110)} · 分支`, task.context, typeof task.content === 'string' ? task.content : undefined); destination.parentTaskId = task.id; }
          const context: TaskContext = task.context ? { ...task.context } : taskContext({}, task.title);
          if (!input.includeFiles) context.files = '';
          const sources = input.includeSources ? task.sessionIds.map(id => allSessions.find(session => session.id === id)).filter((session): session is Session => Boolean(session)).map(session => ({ id: session.id, title: session.title, deviceId: session.deviceId, agent: session.agent, nativeId: session.nativeId, cwd: session.cwd, excerpt: session.excerpt, updatedAt: session.updatedAt })) : [];
          const h: Handoff = { id: randomUUID(), taskId: task.id, destinationTaskId: destination.id, mode, deviceId: device.id, agent,
            targetSessionId, sourceSessionId: task.sessionIds.at(-1) || null, status: 'pending', createdAt: now(), updatedAt: now(), sourceRevision: task.revision,
            packet: { title: task.title, contextVersion: task.contextVersion, content: typeof task.content === 'string' ? task.content : taskContent({ ...task, context }), context, instruction,
              sources,
              limitations: '传递任务摘要和已同步片段；不自动复制文件、不恢复 Agent 内部状态、不自动执行指令。请核对工作目录、文件版本及权限。' } };
          data.handoffs.push(h); task.revision++; event(task, `准备${({ continue: '接续', branch: '分支', reference: '引用' } as Record<string, string>)[h.mode]} → ${device.name} / ${agentDisplayName(agent)}`);
          return { taskId: destination.id, handoffId: h.id };
        }
        case 'ack': {
          const h = find(data.handoffs, input.handoffId), task = find(data.tasks, h.destinationTaskId);
          if (!['received', 'started', 'cancelled', 'failed'].includes(input.status || '')) throw httpError(400, '交接状态无效');
          if (h.status === input.status) return { handoffId: h.id };
          if (['started', 'cancelled', 'failed'].includes(h.status)) throw httpError(409, '交接已结束');
          if (input.status === 'started' && (h.status !== 'received' || h.mode === 'reference')) throw httpError(409, '请先确认接收，引用信息不改变执行状态');
          if (input.status === 'received' && h.status !== 'pending') throw httpError(409, '交接状态已变化');
          if (input.status === 'started') {
            if (h.mode === 'continue') requireIdleSource(task);
            const session = find(allSessions, input.sessionId);
            if (session.deviceId !== h.deviceId || session.agent !== h.agent) throw httpError(400, '请选择目标设备和 Agent 上的新会话');
            if (task.sessionIds.includes(session.id)) throw httpError(409, '请选择新接续会话，不能使用已关联的原会话');
            attach(task, session.id); h.sessionId = session.id; task.status = 'running';
          }
          h.status = input.status as HandoffStatus; h.updatedAt = now(); h.note = text(input.note ?? '', 2000);
          task.revision++;
          const message = h.mode === 'reference' && h.status === 'received' ? '引用信息已接收' : ({ received: '上下文已接收，等待执行', started: '目标会话已开始执行', cancelled: '交接已取消', failed: '交接失败' } as Record<string, string>)[h.status];
          event(task, `${message}${h.note ? '：' + h.note : ''}`);
          return { handoffId: h.id };
        }
        default: throw httpError(400, '不支持的操作');
      }
    }, historySelection);
  }
  return { snapshot: async (compact = false) => snapshot(await catalog(), database.readTaskCenter(tenantId, { compact })), command,
    changes: async (since: number, compact = false) => {
      const local = await catalog();
      const change = database.readTaskCenterChanges?.(tenantId, since, compact);
      const view = snapshot(local, change?.data), changed = { ...change?.changes };
      // Alias metadata and execution status depend on other rows. Keep deltas
      // consistent with a fresh snapshot when those dependencies change.
      if (changed.executions?.length) changed.sessions = [...new Set([...(changed.sessions || []), ...view.sessions.map(s => s.id)])];
      if (changed.executions?.length) changed.tasks = [...new Set([...(changed.tasks || []), ...view.tasks.map(task => task.id)])];
      return taskCenterDelta(view, since, changed, change?.reset ?? true);
    }
  };
}
