import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rememberTask, TaskPage } from './TaskPage.js';

const task = { id: 'task-1', title: '<script>任务</script>', status: 'ready', revision: 7, contextVersion: 3, content: '修复登录', sessionIds: [], events: [], createdAt: '2026-09-27T00:00:00.000Z', updatedAt: '2026-09-27T00:00:00.000Z' };
const snapshot = { tasks: [task], sessions: [], devices: [], handoffs: [], executions: [] };

function setup(permissions = ['work.execute'], data: unknown = snapshot, postStatus = 200, searchResult?: { ids: string[]; mode: string; warning?: string }) {
  location.hash = '#tasks';
  sessionStorage.setItem('bugflow.sessionToken', 'test-token');
  const fetchMock = vi.fn().mockImplementation((path: string, init?: RequestInit) => Promise.resolve(new Response(JSON.stringify(init?.method === 'POST'
    ? postStatus === 200 ? {} : { message: '任务版本已变化' }
    : path.startsWith('/api/search?') ? searchResult : path === '/api/bootstrap' ? { permissions, search: { vectorEnabled: Boolean(searchResult) } } : data), { status: init?.method === 'POST' ? postStatus : 200 })));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><BrowserRouter><TaskPage /></BrowserRouter></QueryClientProvider>);
  return Object.assign(fetchMock, { client });
}

describe('TaskPage', () => {
  afterEach(() => { cleanup(); sessionStorage.clear(); history.replaceState(null, '', '/'); rememberTask(''); vi.unstubAllGlobals(); });

  it('offers local ACP handoff targets without a history provider and submits their stable id', async () => {
    const user = userEvent.setup();
    const fetchMock = setup(['work.execute'], { ...snapshot,
      devices: [{ id: 'local', name: '本机', online: true, localExecutionEnabled: true, agents: ['codex'] }],
      projects: [{ id: 'acp:deepseekharness', deviceId: 'local', agent: 'deepseekharness' }, { id: 'remote', deviceId: 'other', agent: 'pi' }]
    });
    await user.click(await screen.findByRole('button', { name: '转交 / 分支' }));
    await user.selectOptions(screen.getByRole('combobox', { name: '执行位置' }), await screen.findByRole('option', { name: '本机 / DeepSeek Harness · 在线' }));
    expect(screen.queryByRole('option', { name: /Pi/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: '保存接续请求' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST' && JSON.parse(init.body).agent === 'deepseekharness')).toBe(true));
  });

  it('opens the latest linked history directly, without configuring or starting an execution', async () => {
    const historyId = 'a'.repeat(64);
    const latest = { id: 'execution', historyId, source: 'agentExecution', title: '最近更新', updatedAt: task.updatedAt };
    const fetchMock = setup(['work.execute'], {
      ...snapshot, tasks: [{ ...task, sessionIds: ['execution', 'older', 'unavailable'] }],
      sessions: [latest, { id: 'older', title: '后关联的旧记录', updatedAt: '2026-09-26T00:00:00Z' },
        { id: 'unrelated', title: '其他任务', updatedAt: '2026-09-28T00:00:00Z' }]
    });
    await userEvent.setup().click(await screen.findByRole('button', { name: '继续任务' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(location.pathname).toBe(`/history/${historyId}`);
    expect(fetchMock.mock.calls.some(([path, init]) => path === '/api/task-center/codex' || init?.method === 'POST')).toBe(false);
  });

  it('prefers the last linked session on equal timestamps and uses its own id without an alias', async () => {
    const id = 'b'.repeat(64);
    setup(['work.execute'], {
      ...snapshot, tasks: [{ ...task, sessionIds: ['previous', id] }],
      sessions: [{ id, title: '新会话', updatedAt: task.updatedAt }, { id: 'previous', title: '之前的会话', updatedAt: task.updatedAt }]
    });
    await userEvent.setup().click(await screen.findByRole('button', { name: '继续任务' }));
    expect(location.pathname).toBe(`/history/${id}`);
  });

  it('counts recent replies to a linked history alias, excluding activity in other tasks', async () => {
    const historyId = 'c'.repeat(64);
    setup(['work.execute'], {
      ...snapshot, tasks: [{ ...task, sessionIds: [historyId, 'other'] }],
      sessions: [{ id: 'execution', historyId, title: '刚续聊的会话', updatedAt: task.updatedAt },
        { id: 'other', title: '另一个会话', updatedAt: '2026-09-28T00:00:00Z' }],
      executions: [
        { id: 'reply', taskId: task.id, historySessionId: historyId, status: 'completed', updatedAt: '2026-09-29T00:00:00Z' },
        { id: 'unrelated', taskId: 'other-task', conversationId: 'other', status: 'completed', updatedAt: '2026-09-30T00:00:00Z' }
      ]
    });
    await userEvent.setup().click(await screen.findByRole('button', { name: '继续任务' }));
    expect(location.pathname).toBe(`/history/${historyId}`);
  });

  it('renders untrusted title literally and removes mutation controls for a viewer', async () => {
    setup(['read']);
    expect(await screen.findByRole('heading', { name: '<script>任务</script>' })).toBeTruthy();
    expect(document.querySelector('script')).toBeNull();
    expect(screen.queryByRole('link', { name: /设备与 Agent/ })).toBeNull();
    expect(screen.getByRole('link', { name: /未归属会话/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '编辑任务' })).toBeNull();
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull();
  });

  it('keeps the task session link while opening synced history and showing an execution failure', async () => {
    setup(['work.execute'], { ...snapshot, tasks: [{ ...task, status: 'error', sessionIds: ['execution-session'] }], sessions: [{ id: 'execution-session', historyId: 'synced-history', source: 'agentExecution', deviceId: 'remote', agent: 'codex', title: '失败会话', cwd: '/repo', status: 'failed', executionError: '当前执行通道不支持模型', updatedAt: task.updatedAt }] });
    await screen.findByText('失败会话');
    expect(screen.getByRole('link', { name: '打开会话 / 切换 Agent', hidden: true }).getAttribute('href')).toBe('#history/synced-history');
    expect(screen.getByText('本轮执行失败：当前执行通道不支持模型')).toBeTruthy();
    expect(screen.queryByText('本轮已完成')).toBeNull();
  });

  it('opens the collaboration from an assigned task and keeps the fixed execution target', async () => {
    setup(['work.execute'], { ...snapshot, tasks: [{ ...task, collaborationId: 'shared-work' }] });
    const link = await screen.findByRole('link', { name: '查看协作任务' });
    expect(link.getAttribute('href')).toBe('/space?collaboration=shared-work');
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull();
    expect(screen.queryByRole('button', { name: '转交 / 分支' })).toBeNull();
  });

  it('updates with the current revision and never retries a conflict', async () => {
    const fetchMock = setup(['work.execute'], snapshot, 409);
    const user = userEvent.setup();
    await screen.findByRole('button', { name: '编辑任务' });
    await user.click(screen.getByRole('button', { name: '编辑任务' }));
    await user.clear(screen.getByLabelText('任务内容 · Markdown'));
    await user.type(screen.getByLabelText('任务内容 · Markdown'), '新内容');
    await user.click(screen.getByRole('button', { name: '保存任务' }));

    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '任务版本已变化');
    expect(screen.getByLabelText('任务内容 · Markdown')).toHaveProperty('value', '新内容');
    const writes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(JSON.parse(String(writes[0]?.[1]?.body))).toEqual({ action: 'update', taskId: 'task-1', revision: 7, content: '新内容', status: 'ready' });
  });

  it('saves the task opened for editing when a different task moves to the top', async () => {
    const other = { ...task, id: 'other', title: '另一个任务', revision: 2, content: '其他内容' };
    const data = { ...snapshot, tasks: [task, other] };
    const request = setup(['work.execute'], data);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '编辑任务' }));
    await user.type(screen.getByLabelText('任务内容 · Markdown'), '草稿');
    await act(async () => {
      request.client.setQueryData(['task-center', 'snapshot'], { ...data, tasks: [task, { ...other, status: 'waiting' }] });
    });
    const list = within(screen.getByRole('complementary', { name: '任务列表' }));
    await list.findByRole('button', { name: /另一个任务.*等待输入/ });
    expect(list.getByRole('button', { name: /<script>任务/, pressed: true })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保存任务' }));
    const posts = request.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]![1].body)).toMatchObject({ taskId: task.id, revision: 7, content: '修复登录草稿' });
  });

  it('retains a conflicting draft when the edited task leaves the filter and blocks stale submissions', async () => {
    const request = setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '进行中' }));
    await user.click(screen.getByRole('button', { name: '编辑任务' }));
    await user.type(screen.getByLabelText('任务内容 · Markdown'), '草稿');
    await act(async () => {
      request.client.setQueryData(['task-center', 'snapshot'], { ...snapshot,
        tasks: [{ ...task, revision: 8, status: 'completed', content: '他人的更新' }] });
    });
    expect((await screen.findByRole('alert')).textContent).toContain('任务已在其他位置更新');
    expect(screen.getByLabelText('任务内容 · Markdown')).toHaveProperty('value', '修复登录草稿');
    const save = screen.getByRole('button', { name: '保存任务' });
    expect(save).toHaveProperty('disabled', true);
    await user.click(save);
    expect(request.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('keeps the draft even if refreshing after a version conflict fails', async () => {
    const request = setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '编辑任务' }));
    await user.type(screen.getByLabelText('任务内容 · Markdown'), '草稿');
    request.mockResolvedValueOnce(Response.json({ message: '任务版本已变化' }, { status: 409 }))
      .mockRejectedValueOnce(new Error('网络中断'));
    await user.click(screen.getByRole('button', { name: '保存任务' }));
    await screen.findByText(/任务版本已变化.*任务刷新失败/);
    expect(screen.getByLabelText('任务内容 · Markdown')).toHaveProperty('value', '修复登录草稿');
    expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('keeps unknown executions visible for manual reconciliation instead of resubmission', async () => {
    const data = { ...snapshot, executions: [{ id: 'job-1', taskId: 'task-1', status: 'unknown', message: '状态不确定', contextVersion: 3, deviceId: 'local', cwd: '/repo', title: '任务', prompt: '修复', createdAt: '2026-09-27T00:00:00.000Z', updatedAt: '2026-09-27T00:00:00.000Z' }] };
    const fetchMock = setup(['work.execute'], data);
    const user = userEvent.setup();
    await screen.findByRole('button', { name: '核对执行结果' });
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '核对执行结果' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1));
    expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body))).toEqual({ executionId: 'job-1', action: 'reconcile' });
  });

  it('lets an approver explicitly close an unknown ACP run without dispatching another prompt', async () => {
    const job = { id: 'acp-job', taskId: task.id, status: 'unknown', agent: 'claude', protocol: 'acp', sessionId: 'native-123',
      deviceId: 'local', cwd: '/repo', title: '任务', prompt: '第一轮', createdAt: task.createdAt, updatedAt: task.updatedAt };
    const request = setup(['work.execute', 'work.approve'], { ...snapshot, executions: [job] });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '人工核对' }));
    expect(screen.getByText(/native-123/)).toBeTruthy();
    await user.type(screen.getByRole('textbox', { name: '核对依据' }), '已在原设备确认停止');
    const submit = screen.getByRole('button', { name: '按中断处理' });
    await user.click(submit);
    expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    await user.click(screen.getByRole('checkbox', { name: /确认原执行已停止/ }));
    await user.click(submit);
    const posts = request.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]![0]).toBe('/api/task-center/resolve-unknown');
    expect(JSON.parse(posts[0]![1].body)).toEqual({ requestId: expect.stringMatching(/^[a-f0-9-]{36}$/), executionId: job.id,
      taskId: task.id, revision: task.revision, updatedAt: job.updatedAt, confirmedStopped: true, evidence: '已在原设备确认停止' });
  });

  it('allows an approver to confirm a failed release on a completed session without changing its result', async () => {
    const job = { id: 'legacy-job', taskId: task.id, status: 'completed', agent: 'codex', protocol: 'legacy', threadId: 'thread-123',
      deviceId: 'local', cwd: '/repo', title: '任务', prompt: '第一轮', createdAt: task.createdAt, updatedAt: task.updatedAt, releaseStatus: 'failed' };
    const request = setup(['work.execute', 'work.approve'], { ...snapshot, tasks: [{ ...task, status: 'review', sessionIds: ['session'] }],
      sessions: [{ id: 'session', title: '已完成会话', nativeId: job.threadId, agent: 'codex', deviceId: 'local' }], executions: [job] });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '人工确认连接已释放' }));
    expect(screen.getByText(/thread-123/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull();
    const submit = screen.getByRole('button', { name: '确认连接已释放' });
    expect(submit).toHaveProperty('disabled', true);
    await user.type(screen.getByRole('textbox', { name: '核对依据' }), '已检查原进程退出');
    await user.click(screen.getByRole('checkbox', { name: /确认连接已释放/ }));
    await user.click(submit);
    const posts = request.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]![0]).toBe('/api/task-center/resolve-unknown');
    expect(JSON.parse(posts[0]![1].body)).toEqual({ requestId: expect.stringMatching(/^[a-f0-9-]{36}$/), executionId: job.id,
      taskId: task.id, revision: task.revision, updatedAt: job.updatedAt, confirmedReleased: true, evidence: '已检查原进程退出' });
  });

  it('keeps an operator from bypassing a failed release', async () => {
    const job = { id: 'failed-release', taskId: task.id, status: 'failed', releaseStatus: 'failed', deviceId: 'remote' };
    setup(['work.execute'], { ...snapshot, executions: [job] });
    expect(await screen.findByText(/请联系管理员核对原设备上的连接/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '人工确认连接已释放' })).toBeNull();
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull();
  });

  it('offers stop while the Agent is still launching', async () => {
    const job = { id: 'starting', taskId: task.id, status: 'launching', deviceId: 'local', cwd: '/repo', title: '任务', prompt: '检查', createdAt: task.createdAt, updatedAt: task.updatedAt };
    const request = setup(['work.execute'], { ...snapshot, executions: [job] });
    await userEvent.setup().click(await screen.findByRole('button', { name: '停止执行' }));
    const posts = request.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]![1].body)).toEqual({ action: 'stop', executionId: job.id });
  });

  it('explains a legacy Agent authentication error while preserving its unknown status and avoiding resubmission', async () => {
    const data = { ...snapshot, tasks: [{ ...task, status: 'error' }], executions: [{ id: 'auth-job', taskId: 'task-1', agent: 'codex', status: 'unknown', message: 'Authentication required', contextVersion: 3, deviceId: 'remote', cwd: '/repo', title: '群聊 Agent', prompt: '讨论', createdAt: task.createdAt, updatedAt: task.updatedAt }] };
    const fetchMock = setup(['work.execute'], data);
    expect(await screen.findByText(/目标设备上的 Codex 需要认证/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '核对执行结果' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('shows the actual Claude engine for a group participant called Agent 1 in execution and session details', async () => {
    setup(['work.execute'], { ...snapshot, tasks: [{ ...task, status: 'error', sessionIds: ['claude-session'] }], sessions: [{ id: 'claude-session', source: 'agentExecution', agent: 'claude', agentLabel: 'Agent 1', title: '群聊', deviceId: 'remote', cwd: '/repo', status: 'unknown', updatedAt: task.updatedAt }], executions: [{ id: 'claude-job', taskId: task.id, agent: 'claude', agentLabel: 'Agent 1', protocol: 'acp', status: 'unknown', message: 'Authentication required', contextVersion: 3, deviceId: 'remote', cwd: '/repo', title: '群聊', prompt: '讨论', createdAt: task.createdAt, updatedAt: task.updatedAt }] });
    expect(await screen.findByText(/目标设备上的 Claude Code 需要认证/)).toBeTruthy();
    expect(screen.getAllByText(/Agent 1（Claude Code）/)).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '人工核对' })).toBeNull();
    expect(screen.getByText(/请联系管理员/)).toBeTruthy();
  });

  it('submits one explicit response to a waiting Agent request', async () => {
    const data = { ...snapshot, executions: [{ id: 'job-2', taskId: 'task-1', status: 'waiting', contextVersion: 3, deviceId: 'local', cwd: '/repo', title: '任务', prompt: '修复', createdAt: '2026-09-27T00:00:00.000Z', updatedAt: '2026-09-27T00:00:00.000Z', request: { method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q1', question: '是否继续？' }] } } }] };
    const fetchMock = setup(['work.execute'], data);
    const user = userEvent.setup();
    await screen.findByRole('button', { name: '处理待办' });
    await user.click(screen.getByRole('button', { name: '处理待办' }));
    await user.type(screen.getByLabelText('是否继续？'), '继续');
    await user.click(screen.getByRole('button', { name: '发送回复' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1));
    expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body))).toEqual({ executionId: 'job-2', action: 'respond', answers: { q1: '继续' } });
  });
});

describe('TaskPage browsing', () => {
  afterEach(() => { cleanup(); sessionStorage.clear(); location.hash = ''; vi.unstubAllGlobals(); });

  it('orders by most recent linked activity after waiting tasks and counts only unassigned sessions', async () => {
    const data = { ...snapshot, tasks: [
      { ...task, title: '执行任务' }, { ...task, id: 'linked', title: '关联任务', sessionIds: ['s', 'gone'] },
      { ...task, id: 'waiting', title: '待处理任务', status: 'waiting' }
    ], sessions: [{ id: 's', updatedAt: '2026-10-01T00:00:00Z' }, { id: 'free', updatedAt: '2026-10-04T00:00:00Z' }],
      executions: [{ id: 'recent', taskId: task.id, updatedAt: '2026-10-02T00:00:00Z' }, { id: 'older', taskId: task.id, updatedAt: task.updatedAt }] };
    const request = setup(['read'], data);
    const list = within(await screen.findByRole('complementary', { name: '任务列表' }));
    const titles = () => list.getAllByRole('button', { name: /任务.*段会话/ }).map(button => button.querySelector('strong')?.textContent);
    expect(titles()).toEqual(['待处理任务', '执行任务', '关联任务']);
    expect(screen.getByRole('link', { name: /未归属会话/ }).textContent).toContain('1');
    await act(async () => {
      request.client.setQueryData(['task-center', 'snapshot'], { ...data, sessions: [{ id: 's', updatedAt: '2026-10-03T00:00:00Z' }] });
    });
    await waitFor(() => expect(titles()).toEqual(['待处理任务', '关联任务', '执行任务']));
    expect(screen.getByRole('link', { name: /未归属会话/ }).textContent).toContain('0');
  });

  it('combines status and session searches and keeps the detail inside the visible results', async () => {
    const user = userEvent.setup();
    setup(['work.execute'], { ...snapshot, tasks: [task,
      { ...task, id: 'waiting', title: '等待确认部署', status: 'waiting', sessionIds: ['session'] },
      { ...task, id: 'done', title: '已交付文档', status: 'completed' },
      { ...task, id: 'error', title: '构建失败', status: 'error' },
      { ...task, id: 'review', title: '等待验收', status: 'review' }
    ], sessions: [{ id: 'session', title: '检查服务', cwd: '/projects/deploy', agent: 'codex', deviceId: 'local' }] });
    expect(await screen.findByRole('heading', { name: '等待确认部署' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '待处理' }));
    expect(screen.getByText('3 个任务')).toBeTruthy();
    await user.type(screen.getByRole('textbox', { name: '搜索任务与会话' }), '/projects/deploy');
    expect(screen.getByText('1 个任务')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '等待确认部署' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '已完成' }));
    expect(screen.queryByRole('heading', { name: '等待确认部署' })).toBeNull();
    expect(screen.queryByRole('button', { name: '编辑任务' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(screen.getByRole('heading', { name: '已交付文档' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '重新打开任务' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '进行中' }));
    expect(screen.getByRole('heading', { name: task.title })).toBeTruthy();
  });

  it('preserves selection when returning from the mobile detail and resets empty searches', async () => {
    const user = userEvent.setup();
    setup(['work.execute'], { ...snapshot, tasks: [task, { ...task, id: 'second', title: '第二个任务' }] });
    await user.click(await screen.findByRole('button', { name: /第二个任务/ }));
    expect(screen.getByRole('heading', { name: '第二个任务' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '返回任务列表' }));
    expect(screen.getByRole('button', { name: /第二个任务/ }).getAttribute('aria-pressed')).toBe('true');
    await user.type(screen.getByRole('textbox', { name: '搜索任务与会话' }), '不存在的任务');
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(screen.getByRole('heading', { name: '第二个任务' })).toBeTruthy();
  });

  it('shows a failed footer action without a dialog and does not retry it', async () => {
    const fetchMock = setup(['work.execute'], snapshot, 409);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '标记任务完成' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '任务版本已变化');
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });
});


describe('TaskPage semantic search', () => {
  afterEach(() => { cleanup(); sessionStorage.clear(); location.hash = ''; vi.unstubAllGlobals(); });
  it('adds semantic matches, retains status filtering and clears results as the query changes', async () => {
    const fetchMock = setup(['read'], { ...snapshot, tasks: [task, { ...task, id: 'done', title: '归档事项', status: 'completed' }] }, 200,
      { ids: ['task-1', 'done'], mode: 'hybrid' });
    const user = userEvent.setup();
    await screen.findByRole('heading', { name: task.title });
    await user.type(screen.getByRole('textbox', { name: '搜索任务与会话' }), '身份认证');
    expect(await screen.findByText('已包含语义相关结果')).toBeTruthy();
    expect(screen.getByRole('heading', { name: task.title })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '已完成' }));
    expect(screen.getByRole('heading', { name: '归档事项' })).toBeTruthy();
    expect(screen.getByText('1 个任务')).toBeTruthy();
    await user.type(screen.getByRole('textbox', { name: '搜索任务与会话' }), '其他');
    expect(screen.queryByRole('heading', { name: '归档事项' })).toBeNull();
    const calls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/search?'));
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0][0], 'http://test').searchParams.get('q')).toBe('身份认证');
  });
});
