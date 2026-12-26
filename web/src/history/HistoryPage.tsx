import { FollowToggle, SessionWindow } from '../windowShare/WindowShare.js';
import { PageHeading } from '../components/PageHeading.js';
import { SafeMarkdown } from '../components/SafeMarkdown.js';
import { CascadeMenu, type CascadeOption } from '../components/CascadeMenu.js';
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { apiRequest, hasSessionToken } from '../api/client.js';
import { preferenceRecord, useBrowserPreference } from '../api/browserPreference.js';
import { HistoryComposer } from './HistoryComposer.js';
import { TaskSessionStart } from './TaskSessionStart.js';
import { InheritedContext } from './InheritedContext.js';
import { HistoryTranscript } from './HistoryTranscript.js';
import { canContinueHistory, isWorkbenchExecutionHistory } from './historyCapabilities.js';
import type { HistoryFilterDevice, HistoryMessage, Session, TaskCenterData } from '../../../shared/taskTypes.js';
import { useTaskCenterUpdates } from '../tasks/taskCenterUpdates.js';
import { agentDisplayName } from '../../../shared/agentLabels.js';
import type { InheritedContextInfo } from '../../../shared/contextPreviewTypes.js';
import styles from './HistoryPage.module.css';

interface HistorySession extends Session { createdAt: string; messageCount: number }
interface HistoryDetailResponse { session: HistorySession; messages: HistoryMessage[]; total: number; offset?: number; turnPage?: { total: number; count: number; before: number | null }; inherited?: InheritedContextInfo }
interface HistoryProvider { id: string; label: string; status: string; skipped?: number }
interface HistoryListResponse {
  search?: { mode: 'keyword' | 'hybrid'; warning?: string };
  offset: number; limit: number; total: number; scope: string; providers: HistoryProvider[];
  deviceFilters?: HistoryFilterDevice[];
  sessions: HistorySession[];
}
interface HistoryFilters { offset: number; deviceId: string; agent: string; query: string; workspace: string }
type HistorySelection = Pick<HistoryFilters, 'deviceId' | 'agent' | 'workspace'>;
const defaultFilters: HistorySelection = { deviceId: '', agent: '', workspace: '' };
const filterLevels = ['设备', 'Agent', '项目'];
function historyPreference(value: unknown) {
  const record = preferenceRecord(value);
  return { deviceId: typeof record.deviceId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(record.deviceId) ? record.deviceId : '', agent: typeof record.agent === 'string' && record.agent.length <= 100 ? record.agent : '', workspace: typeof record.workspace === 'string' && record.workspace.length <= 2000 ? record.workspace : '' };
}
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
async function readHistory<T>(path: string, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('读取历史会话超时，请重试。')), 30_000);
  try {
    const data = await apiRequest<T>(path, { signal: controller.signal });
    // An abort while reading the JSON body can also end up as an empty response.
    controller.signal.throwIfAborted();
    return data;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}
const statusLabels: Record<string, string> = { ready: '等待输入', preparing: '正在准备上下文', queued: '等待执行', launching: '正在连接', running: '正在回复', waiting: '等待处理', failed: '执行失败', completed: '本轮结束', interrupted: '已中断', error: '发生错误', unknown: '运行状态未知' };
const sourceLabels: Record<string, string> = { available: '可读取', missing: '未找到历史目录', unconfigured: '未配置', error: '无法读取目录' };
const statusLabel = (value: unknown) => statusLabels[String(value)] || '运行状态未知';
const time = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : '时间未知';
const directoryName = (value: string | undefined) => value?.split(/[\\/]/).filter(Boolean).at(-1) || value || '未知工作区';
const projectName = (path: string) => path === '__unknown__' ? '未知项目' : directoryName(path);
function recordNote(session: HistorySession) {
  if (isWorkbenchExecutionHistory(session)) return ' · 工作台执行记录';
  if (!session.partial || session.recordMode === 'excerpt') return '';
  return session.recordMode === 'synced' ? ' · 已同步部分记录' : ' · 部分记录';
}

function historyOptions(devices: HistoryFilterDevice[]): CascadeOption<HistorySelection>[] {
  return [{ id: '', label: '全部设备', value: defaultFilters }, ...devices.map(device => ({
    id: device.id, label: device.name,
    children: [{ id: '', label: '全部 Agent', value: { ...defaultFilters, deviceId: device.id } }, ...device.agents.map(agent => {
      const scope = { deviceId: device.id, agent: agent.id };
      const names = new Map<string, number>();
      for (const { path } of agent.workspaces) {
        const name = projectName(path);
        names.set(name, (names.get(name) || 0) + 1);
      }
      return { id: agent.id, label: agent.label, children: [
        { id: '', label: '全部项目', value: { ...scope, workspace: '' } },
        ...agent.workspaces.map(({ path, count }) => {
          const name = projectName(path);
          return { id: path, label: name + ' (' + count + ')', detail: (names.get(name) || 0) > 1 ? path : undefined, value: { ...scope, workspace: path } };
        })
      ] };
    })]
  }))];
}

const currentRoute = () => ({ active: /^\/history(?:\/|$)/.test(location.pathname) || /^#history(?:\/|$)/.test(location.hash), id: /^\/history\/([a-f0-9]{64})$/.exec(location.pathname)?.[1] || /^#history\/([a-f0-9]{64})$/.exec(location.hash)?.[1] || null });

function ExecutionExcerpt({ content }: { content: string }) {
  return <section aria-label="任务执行记录"><p className="history-meta">任务保存的执行片段</p><SafeMarkdown content={content} /></section>;
}

function HistoryDetail({ id, canExecute, fromTask, executionExcerpt }: { id: string; canExecute: boolean; fromTask: boolean; executionExcerpt?: string }) {
  const detail = useInfiniteQuery({
    queryKey: ['history', 'detail', id, 'turns'],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam, signal }) => readHistory<HistoryDetailResponse>(`/api/agent-sessions/${encodeURIComponent(id)}?turns=10${pageParam === null ? '' : `&before=${pageParam}`}`, signal),
    retry: false,
    getNextPageParam: lastPage => lastPage.turnPage?.before ?? undefined
  });
  const first = detail.data?.pages[0];
  const session = first?.session;
  const loadedMessages = [...(detail.data?.pages || [])].reverse().flatMap(page => page.messages);
  const messages = loadedMessages;

  const syncHistory = async (currentId: string) => {
    if (currentId !== id) return null;
    const result = await detail.refetch();
    if (result.error) throw result.error;
    return [...(result.data?.pages || [])].reverse().flatMap(page => page.messages);
  };

  const scrollRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const loadingOlder = useRef(false);
  const positioned = useRef(false);
  const resizeMetrics = useRef({ height: 0, contentHeight: 0 });
  const oldest = detail.data?.pages.at(-1);
  const recordOffset = (session?.syncedRange?.offset || 0) + (oldest?.offset || 0);
  const displayedTurns = detail.data?.pages.reduce((count, page) => count + (page.turnPage?.count || 0), 0) ?? 0;
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    if (anchor.current) {
      scroll.scrollTop = anchor.current.top + scroll.scrollHeight - anchor.current.height;
      anchor.current = null;
      resizeMetrics.current = { height: scroll.clientHeight, contentHeight: scroll.scrollHeight };
    } else if (!positioned.current) {
      scroll.scrollTop = scroll.scrollHeight;
      positioned.current = true;
    }
  }, [messages.length, recordOffset]);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || typeof ResizeObserver === 'undefined') return;
    resizeMetrics.current = { height: scroll.clientHeight, contentHeight: scroll.scrollHeight };
    const observer = new ResizeObserver(() => {
      // Image metadata and image bytes arrive after the transcript. Decide
      // whether to follow using the dimensions before those insertions.
      const { contentHeight, height } = resizeMetrics.current;
      const follow = contentHeight - scroll.scrollTop - height < 100;
      resizeMetrics.current = { height: scroll.clientHeight, contentHeight: scroll.scrollHeight };
      if (follow) scroll.scrollTop = scroll.scrollHeight;
    });
    observer.observe(scroll);
    if (scroll.firstElementChild) observer.observe(scroll.firstElementChild);
    return () => observer.disconnect();
  }, [Boolean(first)]);
  const loadOlder = async () => {
    if (!detail.hasNextPage || detail.isFetching || loadingOlder.current) return;
    const scroll = scrollRef.current;
    if (!scroll) return;
    loadingOlder.current = true;
    anchor.current = { height: scroll.scrollHeight, top: scroll.scrollTop };
    try {
      const result = await detail.fetchNextPage();
      if (result.isFetchNextPageError) anchor.current = null;
    } finally { loadingOlder.current = false; }
  };

  if (detail.isPending) return <div className="history-detail" role="status">正在读取会话…</div>;
  if (!first || !session) return <div className="history-detail" role="alert">加载失败：{errorMessage(detail.error)} <button className="button secondary" type="button" onClick={() => detail.refetch()}>重试</button></div>;
  const duration = Math.max(0, Date.parse(session.updatedAt) - Date.parse(session.createdAt));
  const durationText = Number.isFinite(duration) ? `${Math.floor(duration / 60000)} 分钟 ${Math.floor(duration / 1000) % 60} 秒` : '未知';
  const canContinue = canExecute && canContinueHistory(session);
  const range = session.syncedRange;
  const transcript = <HistoryTranscript session={session} messages={messages} recordOffset={first.turnPage ? recordOffset : undefined} />;

  return <div className="history-detail" aria-live="polite">
    <header className="history-chat-header"><div><h2>{session.title}</h2><span>{agentDisplayName(session.agent, session.agentLabel)} · {directoryName(session.cwd)}</span></div><span className="history-readonly">{canContinue ? '可续聊' : '只读'}</span></header>
    <SessionWindow session={session} id={id} />
    <div className={`history-chat-scroll ${styles.scroll}`} ref={scrollRef} onScroll={event => { if (event.currentTarget.scrollTop <= 80) void loadOlder(); }} onWheel={event => { if (event.deltaY < 0 && event.currentTarget.scrollTop <= 80) void loadOlder(); }}><div className="history-chat-content">
      <details className="history-session-info"><summary>会话信息<span>›</span></summary><dl className="history-info">
        <dt>会话 ID</dt><dd>{session.sessionId || session.id}</dd><dt>工作目录</dt><dd>{session.workspaces?.join('、') || session.cwd || '未知'}</dd>
        <dt>模型 / 分支</dt><dd>{session.model || '未知'} / {session.branch || '未知'}</dd><dt>记录状态</dt><dd>{statusLabel(session.status)}</dd>
        <dt>创建 / 更新</dt><dd>{time(session.createdAt)} / {time(session.updatedAt)}</dd>
        <dt>会话跨度</dt><dd>{durationText}</dd>
      </dl></details>
      {session.recordMode === 'synced' && range && <details className="history-record-status"><summary>已同步 {first.total} / {range.total} 条记录</summary><p>{first.total ? `已同步第 ${range.offset + 1}–${range.offset + first.total} 条，共 ${range.total} 条记录。` : '此远程会话暂无可显示的记录。'}{session.partial ? '当前展示已同步内容，完整历史请在来源设备查看。' : ''}{range.truncated ? '部分文本或图片超过同步上限或无法预览，已标注缺失内容。' : ''}</p></details>}
      {session.executionError && <p role="alert">本轮执行失败：{session.executionError}</p>}
      {session.recordMode === 'excerpt'
        ? <p className="history-meta">{first.total > 0 ? '此会话当前只有文本摘要，尚无按消息同步的正文。请确认来源设备在线并开启正文同步，再刷新会话。' : '尚未同步远程会话正文，请确认来源设备连接器在线且已开启摘要同步，或在来源设备查看完整会话。'}</p>
        : isWorkbenchExecutionHistory(session) ? <p className="history-meta">仅展示工作台保存的执行内容，可能缺少原始会话中的消息或工具记录。</p>
        : (session.recordMode === 'synced' ? range?.sourcePartial : session.partial) && <p className="history-warning">部分记录损坏、尚未写完或超出读取上限，当前展示部分内容。</p>}
      {detail.hasNextPage && <button className="button secondary" type="button" disabled={detail.isFetchingNextPage} onClick={() => void loadOlder()}>{detail.isFetchingNextPage ? '正在加载更早的问答…' : '加载更早的 10 轮问答'}</button>}
      {detail.isFetchNextPageError && <p role="alert">更早的问答加载失败：{errorMessage(detail.error)}，请重试。</p>}
      {first.inherited && <InheritedContext id={id} info={first.inherited} />}
      {session.recordMode === 'excerpt' && messages.length > 0
        ? <details className="history-legacy-excerpt" open={fromTask}><summary>查看旧版文本摘要</summary>{transcript}</details>
        : session.recordMode === 'excerpt' && !first.total && executionExcerpt ? <ExecutionExcerpt content={executionExcerpt} /> : transcript}
      <div className="history-chat-footer"><span>{session.recordMode === 'excerpt' ? (first.total > 0 ? '已显示同步摘要 · 非完整历史' : '暂无同步摘要') : first.turnPage ? `已显示 ${displayedTurns} / ${first.turnPage.total} 轮问答` : `已显示 ${messages.length} / ${first.total} 条${session.recordMode === 'synced' ? '已同步' : ''}记录`}</span></div>
      <div id="historyLiveOutput" />
    </div></div>
    <HistoryComposer session={session} historyMessages={messages} canEdit={canExecute} syncHistory={syncHistory} />
  </div>;
}

export function HistoryPage({ taskId, fromTask = false }: { taskId?: string | null; fromTask?: boolean }) {
  const queryClient = useQueryClient();
  const [route, setRoute] = useState(currentRoute);
  const [selection, setSelection] = useBrowserPreference('history-filters', defaultFilters, historyPreference);
  const [filters, setFilters] = useState<HistoryFilters>(() => ({ offset: 0, query: '', ...selection }));
  const [draft, setDraft] = useState('');
  useEffect(() => {
    const update = () => setRoute(currentRoute());
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  const snapshot = useQuery({
    queryKey: ['task-center', 'snapshot'],
    queryFn: ({ signal }) => apiRequest<TaskCenterData>('/api/task-center', { signal }),
    enabled: route.active && hasSessionToken(), staleTime: 15_000, refetchOnWindowFocus: false
  });
  useTaskCenterUpdates(route.active, snapshot.data?.syncVersion);
  const list = useQuery({
    queryKey: ['history', 'list', filters],
    queryFn: ({ signal }) => readHistory<HistoryListResponse>(`/api/agent-sessions?${new URLSearchParams({ offset: String(filters.offset), limit: '30', deviceId: filters.deviceId, agent: filters.agent, q: filters.query, workspace: filters.workspace, includeFilters: '1' })}`, signal),
    enabled: route.active && hasSessionToken(),
    staleTime: 15_000, retry: false,
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false
  });
  const identity = useQuery({
    queryKey: ['app', 'bootstrap'],
    queryFn: ({ signal }) => apiRequest<{ permissions?: string[] }>('/api/bootstrap', { signal }),
    refetchOnMount: query => !query.state.data?.permissions,
    enabled: route.active && hasSessionToken(),
    refetchOnWindowFocus: false
  });
  const deviceHidden = Boolean(snapshot.data?.devices?.some(device => device.id === filters.deviceId && device.cardHidden));
  useEffect(() => {
    if (!deviceHidden) return;
    setFilters(previous => ({ ...previous, ...defaultFilters, offset: 0 }));
    setSelection(defaultFilters);
  }, [deviceHidden]);
  if (!route.active) return null;
  const data = list.isPlaceholderData ? undefined : list.data;
  const changeFilters = (next: Partial<HistoryFilters>) => {
    setFilters(previous => ({ ...previous, ...next, offset: 0 }));
    const { deviceId, agent, workspace } = { ...filters, ...next };
    if (deviceId !== filters.deviceId || agent !== filters.agent || workspace !== filters.workspace) setSelection({ deviceId, agent, workspace });
    if (route.id) location.hash = 'history';
  };
  const sourceText = data && `${data.scope === 'all' ? '全部本地工作区' : '仅配置的工作目录'} · ${data.providers.map(provider => `${provider.label}：${sourceLabels[provider.status] || provider.status}${provider.skipped ? `（${provider.skipped} 项未能读取）` : ''}`).join(' · ')}`;
  const snapshotDevices = snapshot.data?.devices || [];
  const hidden = new Set(snapshotDevices.filter(device => device.cardHidden).map(device => device.id));
  const deviceOptions = (list.data?.deviceFilters || []).filter(device => !hidden.has(device.id));
  const deviceNames = new Map([...snapshotDevices, ...deviceOptions].map(device => [device.id, device.name]));
  const selectedDevice = deviceOptions.find(device => device.id === filters.deviceId);
  const selectedAgent = selectedDevice?.agents.find(agent => agent.id === filters.agent);
  const filterLabel = [filters.deviceId ? deviceNames.get(filters.deviceId) || filters.deviceId : '全部设备',
    filters.agent && (selectedAgent?.label || agentDisplayName(filters.agent)), filters.workspace && projectName(filters.workspace)].filter(Boolean).join(' · ');
  const canExecute = identity.data?.permissions?.includes('work.execute') === true;
  function selectedConversation() {
    if (route.id) {
      // A local execution may be visible before its native transcript has been indexed.
      const execution = snapshot.data?.sessions?.find(item => (item.id === route.id || item.historyId === route.id)
        && ['agentExecution', 'codexExecution'].includes(item.source || ''));
      if (execution?.deviceId === 'local' && !execution.historyId && !isWorkbenchExecutionHistory(execution)) {
        return <div className="history-detail">
          <header className="history-chat-header"><h2>{execution.title}</h2><span className="history-readonly">只读</span></header>
          <SessionWindow session={execution} id={route.id} />
          <div className="history-chat-scroll"><div className="history-chat-content">
            <p className="history-warning">本机原始会话暂不可用。 <button type="button" className="button secondary" disabled={snapshot.isFetching} onClick={() => void snapshot.refetch()}>重新读取</button></p>
            {execution.executionError && <p role="alert">本轮执行失败：{execution.executionError}</p>}
            {execution.excerpt && <ExecutionExcerpt content={execution.excerpt} />}
          </div></div>
        </div>;
      }
      const id = execution?.historyId || route.id;
      return <HistoryDetail key={id} id={id} canExecute={canExecute} fromTask={fromTask} executionExcerpt={fromTask ? execution?.excerpt : undefined} />;
    }
    if (taskId) {
      if (snapshot.isPending || identity.isPending) return <div className="history-detail" role="status">正在读取任务…</div>;
      if (snapshot.isError || identity.isError) return <div className="history-detail" role="alert">加载失败：{errorMessage(snapshot.error || identity.error)} <button type="button" className="button secondary" onClick={() => { void snapshot.refetch(); void identity.refetch(); }}>重试</button></div>;
      return <TaskSessionStart taskId={taskId} data={snapshot.data} canExecute={canExecute} />;
    }
    return null;
  }
  return <>
    <PageHeading title="会话" description="Agent 历史记录"><FollowToggle /></PageHeading>
    <div className="history-layout" data-from-task={fromTask}>
      <aside className="history-browser" aria-label="历史会话列表">
        <form className="history-filters" onSubmit={event => {
          event.preventDefault();
          const query = draft.trim();
          if (query === filters.query && filters.offset === 0) {
            void list.refetch();
            if (route.id) void queryClient.invalidateQueries({ queryKey: ['history', 'detail', route.id] });
          }
          else changeFilters({ query });
        }}>
          <label className="history-search">搜索会话<input value={draft} onChange={event => setDraft(event.target.value)} placeholder="搜索会话…" maxLength={200} /></label>
          <CascadeMenu options={historyOptions(deviceOptions)} levels={filterLevels} label={filterLabel}
            buttonLabel="会话筛选" menuLabel="历史会话筛选" className={styles.filter}
            selected={[filters.deviceId, filters.agent, filters.workspace]} onSelect={changeFilters} />
          <button className="button secondary" type="submit">刷新会话</button>
        </form>
        {data?.search?.warning && <p role="alert">{data.search.warning}</p>}
        <p role={list.isError ? 'alert' : 'status'} aria-live="polite">{list.isPending || list.isPlaceholderData ? '正在读取历史会话…' : list.isError ? `加载失败：${errorMessage(list.error)}` : data?.total ? `共 ${data.total} 个会话，${data.search?.mode === 'hybrid' ? '关键词优先，包含语义相关结果' : '按最近更新时间排序'}` : '没有匹配的会话，试试其他筛选条件或搜索词。'}</p>
        {list.isError && <button className="button secondary" type="button" onClick={() => list.refetch()}>重试</button>}
        <div className="history-list">{data?.sessions.map(session => <button className="history-card" type="button" key={session.id} aria-pressed={session.id === route.id} onClick={() => { location.hash = `history/${session.id}`; }}>
          <strong>{session.title}</strong><span className="history-meta">{[deviceNames.get(session.deviceId), agentDisplayName(session.agent, session.agentLabel), time(session.updatedAt)].filter(Boolean).join(' · ')}</span>
          <span>{statusLabel(session.status)} · {session.recordMode === 'excerpt' ? (session.messageCount > 0 ? '仅同步摘要' : '正文未同步') : session.turnCount !== undefined ? `${session.turnCount} 轮问答` : `${session.messageCount} 条记录`}{session.managed ? ' · 已继承上下文' : ''}{session.archived ? ' · 已归档' : ''}{recordNote(session)}</span>
          <span className="history-meta">{directoryName(session.cwd)}{session.branch ? ` · ${session.branch}` : ''}</span>
        </button>)}</div>
        <div className="history-pagination"><button className="button secondary" type="button" disabled={!data || data.offset === 0} aria-label="上一页" onClick={() => setFilters(previous => ({ ...previous, offset: Math.max(0, previous.offset - 30) }))}>←</button>
          <span>{data?.total ? `${data.offset + 1}–${Math.min(data.offset + data.limit, data.total)} / ${data.total}` : '0 / 0'}</span>
          <button className="button secondary" type="button" disabled={!data || data.offset + data.limit >= data.total} aria-label="下一页" onClick={() => setFilters(previous => ({ ...previous, offset: previous.offset + 30 }))}>→</button></div>
        <details className="history-source-details"><summary>数据来源</summary><p className="history-meta">{sourceText}</p></details>
      </aside>
      {selectedConversation() ?? <div className="history-detail" aria-live="polite"><div className="history-empty"><svg aria-hidden="true" width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M20 5H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2v4l5-4h9a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2ZM7 10h10m-10 4h6" /></svg><h2>从一个会话开始</h2><p>选择历史会话，查看对话与工作过程</p></div></div>}
    </div>
  </>;
}
