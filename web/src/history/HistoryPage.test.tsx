import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { historyTurnPage } from '../../../shared/historyTurns.js';
import { HistoryPage } from './HistoryPage.js';

const id = 'a'.repeat(64);
const session = { id, sessionId: id, agent: 'codex', agentLabel: 'Codex', deviceId: 'local', title: '<script>不可信标题</script>', cwd: '/repo/work', status: 'ready', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:01:00.000Z', messageCount: 1 };
const deviceFilters = [
  { id: 'local', name: '本机', agents: [{ id: 'codex', label: 'Codex', workspaces: [{ path: '/repo/work', count: 1 }] }] },
  { id: 'remote', name: '远端开发机', agents: [{ id: 'deepseekharness', label: 'DeepSeek Harness', workspaces: [{ path: '/a/work', count: 1 }, { path: '/b/work', count: 2 }] }] }
];
const list = { offset: 0, limit: 30, total: 1, scope: 'workspace', providers: [{ id: 'codex', label: 'Codex', status: 'available' }], deviceFilters, sessions: [session] };

function renderHistory(route = '#history', props: { fromTask?: boolean; taskId?: string } = {}) {
  location.hash = route;
  sessionStorage.setItem('bugflow.sessionToken', 'test-token');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData(['app', 'bootstrap'], { tenant: { id: 'tenant-1' }, user: { id: 'user-1', username: 'owner' } });
  render(<QueryClientProvider client={client}><HistoryPage {...props} /></QueryClientProvider>);
}

describe('HistoryPage', () => {
  afterEach(() => { cleanup(); sessionStorage.clear(); localStorage.clear(); location.hash = ''; vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it.each([
    { deviceId: 'local', agent: 'pi', name: 'Pi', canExecute: true },
    { deviceId: 'remote', agent: 'deepseekharness', name: 'DeepSeek Harness', canExecute: false }
  ])('opens the workbench execution for $agent without assuming a native transcript', async ({ deviceId, agent, name, canExecute }) => {
    const execution = { ...session, id: '9'.repeat(64), source: 'agentExecution', deviceId, agent, agentLabel: agent,
      partial: true, canContinue: false, excerpt: '过时的执行片段', messageCount: 2 };
    const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path === '/api/task-center') return Response.json({ sessions: [execution] });
      if (path.startsWith('/api/agent-sessions?')) return Response.json({ ...list, sessions: [execution] });
      if (path.startsWith(`/api/agent-sessions/${execution.id}?`)) return Response.json({
        session: execution, messages: [{ role: 'user', text: '检查项目' }, { role: 'assistant', text: '**检查完成**' }], total: 2
      });
      if (path === '/api/task-center/codex') return Response.json({ projects: [
        { id: 'acp:deepseekharness', deviceId, agent: 'deepseekharness', cwd: execution.cwd }
      ] });
      if (path === '/api/task-center/git') return Response.json({ repository: false });
      if (path.endsWith('/continue-as-new')) return Response.json({ sessionId: 'b'.repeat(64) });
      return Response.json({ permissions: [canExecute ? 'work.execute' : 'read'] });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderHistory(`#history/${execution.id}`, { fromTask: true });

    expect(await screen.findByText('检查完成')).toBeTruthy();
    expect(screen.getByText('检查项目')).toBeTruthy();
    expect(screen.getByText(`${name} · work`)).toBeTruthy();
    expect((await screen.findByRole('button', { name: /工作台执行记录/ })).textContent).toContain(name);
    expect(screen.getByText(/仅展示工作台保存的执行内容/)).toBeTruthy();
    expect(screen.queryByText(/部分记录损坏|本机原始会话暂不可用|过时的执行片段/)).toBeNull();
    expect(screen.getByText('只读')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([path, init]) => path.endsWith('/continue') || init?.method === 'POST')).toBe(false);
    if (!canExecute) {
      expect(screen.queryByRole('button', { name: /带上下文新开会话/ })).toBeNull();
      return;
    }
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /带上下文新开会话/ }));
    expect((await screen.findByLabelText('执行位置')).textContent).toContain('DeepSeek Harness');
    await user.click(screen.getByRole('button', { name: '创建会话' }));
    const requests = fetchMock.mock.calls.filter(([path]) => path.endsWith('/continue-as-new'));
    expect(requests).toHaveLength(1);
    expect(requests[0][0]).toBe(`/api/sessions/${execution.id}/continue-as-new`);
    expect(JSON.parse(String(requests[0][1]?.body))).toMatchObject({ projectId: 'acp:deepseekharness', targetAgent: 'deepseekharness', message: '' });
  });

  it.each(['local', 'remote'])('shows a saved task excerpt when the original %s transcript is unavailable', async deviceId => {
    const execution = { ...session, deviceId, source: 'agentExecution', excerpt: '上轮检查了 **登录状态**',
      ...(deviceId === 'remote' && { id: 'execution', historyId: id }) };
    const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => Response.json(
      path === '/api/task-center' ? { sessions: [execution] }
        : path.startsWith('/api/agent-sessions?') ? list
          : path.startsWith(`/api/agent-sessions/${id}?`) ? { session: { ...session, deviceId, recordMode: 'excerpt' }, messages: [], total: 0 }
            : { permissions: ['read'] }));
    vi.stubGlobal('fetch', fetchMock);
    renderHistory(`#history/${id}`, { fromTask: true });
    expect(await screen.findByText('任务保存的执行片段')).toBeTruthy();
    expect(screen.getByText('登录状态')).toBeTruthy();
    expect(screen.getByText(deviceId === 'local' ? /本机原始会话暂不可用/ : /尚未同步远程会话正文/)).toBeTruthy();
    expect(screen.queryByText('此会话暂无可显示的对话。')).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it.each(['viewer', 'foreign', 'unknown', 'missing', 'collaboration', 'completed'])('prevents a first send for a %s task link', async scenario => {
    const task = { id: 'task', title: '已有任务', content: '核对现有功能', sessionIds: scenario === 'missing' ? [id] : [],
      status: scenario === 'completed' ? 'completed' : 'ready', collaborationId: scenario === 'collaboration' ? 'team' : undefined };
    const snapshot = { tasks: [task], sessions: [], executions: scenario === 'unknown' ? [{ taskId: task.id, status: 'unknown' }] : [] };
    const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => Response.json(path === '/api/task-center' ? snapshot
      : path.startsWith('/api/agent-sessions?') ? list : { permissions: [scenario === 'viewer' ? 'read' : 'work.execute'] }));
    vi.stubGlobal('fetch', fetchMock);
    renderHistory('#history', { taskId: scenario === 'foreign' ? 'other-tenant-task' : task.id });
    await screen.findByText(scenario === 'foreign' ? /当前空间中未找到该任务/ : task.content);
    expect(screen.queryByRole('button', { name: '发送消息' })).toBeNull();
    expect(fetchMock.mock.calls.some(([path, init]) => path === '/api/task-center/codex' || init?.method === 'POST')).toBe(false);
  });

  it.each([409, 503])('preserves the first message without repeating a failed start (%i)', async status => {
    const task = { id: 'task', revision: 4, title: '待执行', content: '检查页面', sessionIds: [], status: 'ready' };
    const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path === '/api/task-center/execute') return Response.json({ message: status === 409 ? '任务已更新' : '连接中断' }, { status });
      if (path === '/api/task-center/codex') return Response.json({ projects: [{ id: 'project', cwd: '/repo', deviceId: 'local' }] });
      if (path === '/api/task-center') return Response.json({ tasks: [task], sessions: [], executions: [] });
      return Response.json(path.startsWith('/api/agent-sessions?') ? list : { permissions: ['work.execute'] });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderHistory('#history', { taskId: task.id });
    const user = userEvent.setup();
    await screen.findByLabelText('执行位置');
    const input = screen.getByRole('textbox', { name: '补充指令' });
    await user.type(input, '先检查登录页');
    const send = screen.getByRole('button', { name: '发送消息' });
    await user.click(send);
    expect((await screen.findByRole('alert')).textContent).toContain(status === 409 ? '任务已更新' : '提交结果待核对');
    expect(input).toHaveProperty('value', '先检查登录页');
    expect(send).toHaveProperty('disabled', status === 503);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('restores device, agent and project after remounting without persisting search or pagination', async () => {
    const identity = { tenant: { id: 'tenant-1' }, user: { id: 'user-1', username: 'owner' }, permissions: ['read'] };
    const fetchMock = vi.fn(async (path: string) => Response.json(path.startsWith('/api/agent-sessions?') ? list : identity));
    vi.stubGlobal('fetch', fetchMock);
    renderHistory();
    const user = userEvent.setup();
    await screen.findByRole('button', { name: /不可信标题/ });
    await user.click(screen.getByRole('button', { name: '会话筛选' }));
    expect(screen.queryByRole('group', { name: 'Agent' })).toBeNull();
    await user.hover(screen.getByRole('button', { name: '本机' }));
    await user.hover(screen.getByRole('button', { name: 'Codex' }));
    await user.click(screen.getByRole('button', { name: 'work (1)' }));
    await user.type(screen.getByPlaceholderText('搜索会话…'), '临时搜索');
    await user.click(screen.getByRole('button', { name: '刷新会话' }));
    cleanup();
    fetchMock.mockClear();
    renderHistory();
    await screen.findByRole('button', { name: /不可信标题/ });
    expect(screen.getByRole('button', { name: '会话筛选' }).textContent).toContain('本机 · Codex · work');
    expect(screen.getByPlaceholderText('搜索会话…')).toHaveProperty('value', '');
    const path = fetchMock.mock.calls.find(([url]) => url.startsWith('/api/agent-sessions?'))?.[0];
    expect(new URL(path!, 'http://test').searchParams).toEqual(new URLSearchParams({ offset: '0', limit: '30', deviceId: 'local', agent: 'codex', q: '', workspace: '/repo/work', includeFilters: '1' }));
  });

  it('resets lower levels on device changes and distinguishes same-name projects', async () => {
    localStorage.setItem('bugflow.preference.["tenant-1","user-1","history-filters"]', JSON.stringify({ agent: 'codex', workspace: '/repo/work' }));
    const fetchMock = vi.fn().mockImplementation((path: string) => Promise.resolve(Response.json(path.startsWith('/api/agent-sessions?') ? list : { permissions: ['read'] })));
    vi.stubGlobal('fetch', fetchMock);
    renderHistory();
    const user = userEvent.setup();
    await screen.findByRole('button', { name: /不可信标题/ });
    const filter = screen.getByRole('button', { name: '会话筛选' });
    expect(filter.textContent).toContain('全部设备 · Codex · work');
    await user.click(filter);
    await user.hover(screen.getByRole('button', { name: '本机' }));
    expect(screen.getByRole('button', { name: 'Codex' })).toBeTruthy();
    await user.hover(screen.getByRole('button', { name: '远端开发机' }));
    expect(screen.queryByRole('button', { name: 'Codex' })).toBeNull();
    await user.hover(screen.getByRole('button', { name: 'DeepSeek Harness' }));
    await user.click(screen.getByRole('button', { name: 'work (2)，/b/work' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('deviceId=remote&agent=deepseekharness&q=&workspace=%2Fb%2Fwork'), expect.anything()));
    await user.click(filter);
    await user.hover(screen.getByRole('button', { name: '远端开发机' }));
    await user.click(screen.getByRole('button', { name: '全部 Agent' }));
    expect(filter.textContent).toContain('远端开发机');
    expect(filter.textContent).not.toContain('DeepSeek Harness');
  });

  it('shows a safe session list and opens the existing hash address', async () => {
    const fetchMock = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? list : { permissions: ['read'] }), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    renderHistory();

    const button = await screen.findByRole('button', { name: /不可信标题/ });
    expect(document.querySelector('script')).toBeNull();
    await userEvent.setup().click(button);
    expect(location.hash).toBe(`#history/${id}`);
  });

  it('renders transcript text safely and keeps the composer read-only for a viewer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? list
      : path.startsWith(`/api/agent-sessions/${id}`) ? { session, messages: [{ role: 'user', text: '<img src=x onerror=alert(1)>' }], total: 1 }
        : { permissions: ['read'] }), { status: 200 }))));
    renderHistory(`#history/${id}`);

    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByText('只读')).toBeTruthy();
    expect(screen.getByText('已显示 1 / 1 条记录')).toBeTruthy();
  });

  it('loads the latest ten turns, prepends ten on upward scrolling and retries without losing the transcript', async () => {
    const messages = Array.from({ length: 23 }, (_, index) => [{ role: 'user', text: `问题 ${index}` }, { role: 'assistant', text: `回答 ${index}` }]).flat();
    let fail = true;
    const fetchMock = vi.fn().mockImplementation((path: string) => {
      if (path.startsWith('/api/agent-sessions?')) return Promise.resolve(new Response(JSON.stringify(list)));
      if (path.startsWith(`/api/agent-sessions/${id}?`)) {
        const url = new URL(path, 'http://test');
        expect(url.searchParams.get('turns')).toBe('10');
        const before = url.searchParams.get('before');
        if (before !== null && fail) { fail = false; return Promise.resolve(new Response(JSON.stringify({ error: '模拟断网' }), { status: 503 })); }
        return Promise.resolve(new Response(JSON.stringify({ session, ...historyTurnPage(messages, before === null ? undefined : Number(before)) })));
      }
      return Promise.resolve(new Response(JSON.stringify({ permissions: ['read'] })));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderHistory(`#history/${id}`);
    await screen.findByText('问题 13');
    expect(screen.queryByText('问题 12')).toBeNull();
    expect(screen.getByText('回答 22')).toBeTruthy();
    expect(screen.getByText('已显示 10 / 23 轮问答')).toBeTruthy();
    const scroll = document.querySelector('.history-chat-scroll')!;
    fireEvent.scroll(scroll);
    await screen.findByRole('alert');
    expect(screen.getByText('回答 22')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: '加载更早的 10 轮问答' }));
    await screen.findByText('问题 3');
    expect(screen.queryByText('问题 2')).toBeNull();
    expect(screen.getByText('已显示 20 / 23 轮问答')).toBeTruthy();
    const questions = [...document.querySelectorAll('.history-message.user')].map(node => node.textContent);
    expect(questions).toEqual(Array.from({ length: 20 }, (_, index) => `用户问题 ${index + 3}`));
    await userEvent.setup().click(screen.getByRole('button', { name: '加载更早的 10 轮问答' }));
    await screen.findByText('问题 0');
    expect(screen.getByText('已显示 23 / 23 轮问答')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '加载更早的 10 轮问答' })).toBeNull();
  });

  it('sends the selected agent and search text to the history endpoint', async () => {
    const fetchMock = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? list : { permissions: ['read'] }), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    renderHistory();
    const user = userEvent.setup();

    await screen.findByRole('button', { name: /不可信标题/ });
    await user.click(screen.getByRole('button', { name: '会话筛选' }));
    await user.click(screen.getByRole('button', { name: '本机' }));
    await user.click(screen.getByRole('button', { name: 'Codex' }));
    await user.click(screen.getByRole('button', { name: '全部项目' }));
    await user.type(screen.getByPlaceholderText('搜索会话…'), '回归');
    await user.click(screen.getByRole('button', { name: '刷新会话' }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([path]) => String(path).includes('agent=codex') && String(path).includes('q=%E5%9B%9E%E5%BD%92'))).toBe(true));
  });

  it('shows execution failures beside synced user messages without reporting success', async () => {
    const remote = { ...session, deviceId: 'remote', status: 'failed', recordMode: 'synced', executionError: 'model_not_found: <script>模型不支持</script>', syncedRange: { format: 2, offset: 0, total: 1, sourcePartial: false, truncated: false } };
    vi.stubGlobal('fetch', vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? { ...list, sessions: [remote] }
      : path.startsWith(`/api/agent-sessions/${id}`) ? { session: remote, messages: [{ role: 'user', text: '你好' }], total: 1 }
        : { permissions: ['read'] }), { status: 200 }))));
    renderHistory(`#history/${id}`);
    expect((await screen.findByRole('alert')).textContent).toContain('本轮执行失败：model_not_found');
    expect(await screen.findByText('你好')).toBeTruthy();
    expect(document.querySelector('script')).toBeNull();
    expect(screen.queryByText(/来源连接器仍在同步旧版/)).toBeNull();
  });

  it.each([true, false])('labels remote excerpts without reporting corrupt records (has excerpt: %s)', async hasExcerpt => {
    const remote = { ...session, deviceId: 'remote', partial: true, recordMode: 'excerpt', messageCount: hasExcerpt ? 1 : 0 };
    vi.stubGlobal('fetch', vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? { ...list, sessions: [remote] }
      : path.startsWith(`/api/agent-sessions/${id}`) ? { session: remote, messages: hasExcerpt ? [{ role: 'assistant', text: 'user: 问题\n\nassistant: 答复' }] : [], total: hasExcerpt ? 1 : 0 }
        : { permissions: ['read'] }), { status: 200 }))));
    renderHistory(`#history/${id}`);

    expect(await screen.findByText(hasExcerpt ? /此会话当前只有文本摘要/ : /尚未同步远程会话正文/)).toBeTruthy();
    expect(await screen.findByRole('button', { name: hasExcerpt ? /仅同步摘要/ : /正文未同步/ })).toBeTruthy();
    expect(screen.getByText(hasExcerpt ? '已显示同步摘要 · 非完整历史' : '暂无同步摘要')).toBeTruthy();
    expect(screen.queryByText(/部分记录损坏/)).toBeNull();
    expect(screen.queryByText(/已显示 \d+ \/ \d+ 条记录/)).toBeNull();
    expect(screen.queryByRole('button', { name: /条记录/ })).toBeNull();
    if (hasExcerpt) expect(screen.getByText('查看旧版文本摘要').closest('details')).toHaveProperty('open', false);
  });

  it.each([
    { deviceId: 'local', canContinue: undefined, archived: false, allowed: true },
    { deviceId: 'remote', canContinue: true, archived: false, allowed: true },
    { deviceId: 'remote', canContinue: false, archived: false, allowed: false },
    { deviceId: 'remote', canContinue: true, archived: true, allowed: false }
  ])('uses the same continuation capability for the header and composer: %j', async capability => {
    const selected = { ...session, ...capability };
    vi.stubGlobal('fetch', vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? { ...list, sessions: [selected] }
      : path.endsWith('/continue') ? { execution: null, executions: [] }
        : path.startsWith(`/api/agent-sessions/${id}`) ? { session: selected, messages: [], total: 0 }
          : path === '/api/task-center/codex' ? { projects: [] }
            : { permissions: ['work.execute'] }), { status: 200 }))));
    renderHistory(`#history/${id}`);

    expect(await screen.findByText(capability.allowed ? '可续聊' : '只读')).toBeTruthy();
    await userEvent.setup().type(screen.getByRole('textbox', { name: '发送消息' }), '继续检查');
    expect(screen.getByRole('button', { name: '发送消息' })).toHaveProperty('disabled', !capability.allowed);
    await userEvent.setup().clear(screen.getByRole('textbox', { name: '发送消息' }));
  });

  it.each(['local', 'remote'])('keeps partial record warnings for actual transcripts on %s devices', async deviceId => {
    const partial = { ...session, deviceId, source: 'conversation', managed: true, partial: true };
    vi.stubGlobal('fetch', vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? { ...list, sessions: [partial] }
      : path.startsWith(`/api/agent-sessions/${id}`) ? { session: partial, messages: [{ role: 'user', text: '可用的原始消息' }], total: 1 }
        : { permissions: ['read'] }), { status: 200 }))));
    renderHistory(`#history/${id}`);

    expect(await screen.findByText(/部分记录损坏/)).toBeTruthy();
    expect(screen.getByText('已显示 1 / 1 条记录')).toBeTruthy();
    expect(await screen.findByRole('button', { name: /1 条记录.*部分记录/ })).toBeTruthy();
    expect(screen.queryByText(/当前仅展示远程设备同步的文本摘要/)).toBeNull();
  });

  it.each(['local', 'remote'])('renders user, assistant, tools and images with the same transcript UI on %s', async deviceId => {
    const selected = { ...session, deviceId, partial: deviceId === 'remote', recordMode: deviceId === 'remote' ? 'synced' : undefined, syncedRange: { offset: 10, total: 14, sourcePartial: false, truncated: false }, messageCount: 14 };
    const messages = [
      { role: 'user', text: '<script>查看截图</script>', images: [{ dataUrl: 'data:image/png;base64,aGVsbG8=', alt: '截图' }] },
      { role: 'tool_call', name: 'read_file', text: '读取源码', callId: 'call' },
      { role: 'tool_result', text: '工具输出', callId: 'call' },
      { role: 'assistant', text: '**检查完成**' }
    ];
    vi.stubGlobal('fetch', vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? { ...list, sessions: [selected] }
      : path.startsWith(`/api/agent-sessions/${id}`) ? { session: selected, messages, total: messages.length }
        : { permissions: ['read'] }), { status: 200 }))));
    renderHistory(`#history/${id}`);
    expect(await screen.findByText('<script>查看截图</script>')).toBeTruthy();
    expect(screen.getByRole('img', { name: '截图' })).toBeTruthy();
    expect(screen.getByText('使用了 1 次工具')).toBeTruthy();
    expect(screen.getByText('检查完成').tagName).toBe('STRONG');
    expect(document.querySelector('script')).toBeNull();
    expect(screen.queryByText(/部分记录损坏/)).toBeNull();
    if (deviceId === 'remote') expect(screen.getByText(/已同步第 11–14 条，共 14 条记录/)).toBeTruthy();
  });

  it('reuses the shell identity, recent snapshot and list when opening a conversation', async () => {
    location.hash = '#history';
    sessionStorage.setItem('bugflow.sessionToken', 'test-token');
    const client = new QueryClient();
    client.setQueryData(['app', 'bootstrap'], { permissions: ['read'] });
    client.setQueryData(['task-center', 'snapshot'], { devices: [], sessions: [] });
    const fetchMock = vi.fn(async (path: string) => Response.json(path.startsWith('/api/agent-sessions?') ? list
      : { session, messages: [], total: 0, permissions: ['read'] }));
    vi.stubGlobal('fetch', fetchMock);
    const page = (key: string) => <QueryClientProvider client={client}><HistoryPage key={key} /></QueryClientProvider>;
    const view = render(page('list'));
    await screen.findByRole('button', { name: /不可信标题/ });
    location.hash = '#history/' + id;
    view.rerender(page(id));
    await screen.findByText('此会话暂无可显示的对话。');
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      expect.stringMatching(/^\/api\/agent-sessions\?/), expect.stringContaining('/api/agent-sessions/' + id)
    ]);
  });

  it('stops waiting on a stalled response and lets the user retry', async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (!path.startsWith('/api/agent-sessions?')) return Response.json({ permissions: ['read'] });
      if (++attempts > 1) return Response.json(list);
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
    try {
      renderHistory();
      expect(screen.getByText('正在读取历史会话…')).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_010); });
    } finally { vi.useRealTimers(); }
    expect((await screen.findByRole('alert')).textContent).toContain('读取历史会话超时');
    expect(attempts).toBe(1);
    await userEvent.setup().click(screen.getByRole('button', { name: '重试' }));
    await screen.findByRole('button', { name: /不可信标题/ });
    expect(attempts).toBe(2);
  });

  it('refreshes the list even when search filters have not changed', async () => {
    const fetchMock = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? list : { permissions: ['read'] }), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    renderHistory();

    await screen.findByRole('button', { name: /不可信标题/ });
    await userEvent.setup().click(screen.getByRole('button', { name: '刷新会话' }));

    await waitFor(() => expect(fetchMock.mock.calls.filter(([path]) => String(path).startsWith('/api/agent-sessions?'))).toHaveLength(2));
  });

  it('refreshes the open transcript after the connector upgrades from excerpts to structured messages', async () => {
    let upgraded = false;
    const remote = { ...session, deviceId: 'remote', partial: true, recordMode: 'excerpt' };
    vi.stubGlobal('fetch', vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? { ...list, sessions: [remote] }
      : path.startsWith(`/api/agent-sessions/${id}`) ? upgraded
        ? { session: { ...remote, recordMode: 'synced', syncedRange: { offset: 0, total: 2, sourcePartial: false, truncated: false } }, messages: [{ role: 'user', text: '同步后的问题' }, { role: 'assistant', text: '同步后的回复' }], total: 2 }
        : { session: remote, messages: [{ role: 'assistant', text: 'user: 旧摘要' }], total: 1 }
        : { permissions: ['read'] }), { status: 200 }))));
    renderHistory(`#history/${id}`);
    await screen.findByText('查看旧版文本摘要');
    upgraded = true;
    await userEvent.setup().click(screen.getByRole('button', { name: '刷新会话' }));
    expect(await screen.findByText('同步后的问题')).toBeTruthy();
    expect(screen.getByText('同步后的回复')).toBeTruthy();
    expect(screen.queryByText('查看旧版文本摘要')).toBeNull();
  });

  it('preserves a React composer draft across history navigation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.startsWith('/api/agent-sessions?') ? list
      : path.startsWith(`/api/agent-sessions/${id}`) ? { session, messages: [], total: 0 }
        : path === '/api/task-center/codex' ? { projects: [] }
          : { permissions: ['work.execute'] }), { status: 200 }))));
    renderHistory(`#history/${id}`);

    await screen.findByRole('heading', { name: '<script>不可信标题</script>' });
    await userEvent.setup().type(screen.getByRole('textbox', { name: '发送消息' }), '保留这段草稿');
    location.hash = '#tasks';
    await waitFor(() => expect(screen.queryByRole('heading', { name: '<script>不可信标题</script>' })).toBeNull());
    location.hash = `#history/${id}`;
    await screen.findByRole('heading', { name: '<script>不可信标题</script>' });

    expect(screen.getByRole('textbox', { name: '发送消息' })).toHaveProperty('value', '保留这段草稿');
  });
});
