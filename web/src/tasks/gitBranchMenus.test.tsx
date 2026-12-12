import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewTaskPage } from './NewTaskPage.js';
import { HistoryComposer } from '../history/HistoryComposer.js';

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

const state = (current: string, changes: number | null) => ({ repository: true, current, changes, branches: ['main', 'feature/work'] });
let sessionIndex = 0;

function setup(page: 'task' | 'history', remote: boolean, initialPending = false) {
  location.hash = '#new-task';
  sessionStorage.setItem('bugflow.sessionToken', 'test-token');
  const initial = deferredResponse(), refresh = deferredResponse(), detail = deferredResponse(), mutation = deferredResponse();
  const deviceId = remote ? 'remote' : 'local';
  const project = { id: 'p', deviceId, name: 'Codex', cwd: '/repo', commonDirectories: ['/repo/work'], online: true, gitBranches: true };
  const response = (current = 'main', changes: number | null = 0) => Response.json(remote ? { status: 'completed', result: state(current, changes) } : state(current, changes));
  let reads = 0;
  let refreshSignal: AbortSignal | null | undefined;
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/task-center/git') {
      const body = JSON.parse(String(init?.body)) as { action: string; cwd: string };
      if (body.action !== 'list') return mutation.promise;
      if (++reads === 1) return initialPending ? initial.promise : Promise.resolve(response('main', null));
      refreshSignal = init?.signal;
      return reads === 2 ? refresh.promise : detail.promise;
    }
    return Promise.resolve(Response.json(url === '/api/task-center/codex' ? { projects: [project] }
      : url === '/api/bootstrap' ? { permissions: ['work.execute'] }
        : { tasks: [], sessions: [], devices: [], executions: [], handoffs: [] }));
  });
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  render(<QueryClientProvider client={client}>{page === 'task' ? <NewTaskPage />
    : <HistoryComposer session={{ id: `branch-menu-${++sessionIndex}`, agent: 'codex', deviceId, cwd: '/repo', title: '测试会话', updatedAt: '' }} historyMessages={[]} canEdit syncHistory={async () => []} />}</QueryClientProvider>);
  const gitBodies = () => fetchMock.mock.calls.filter(([url]) => url === '/api/task-center/git').map(([, init]) => JSON.parse(String(init?.body)));
  return { initial, refresh, detail, mutation, response, fetchMock, gitBodies, client, refreshSignal: () => refreshSignal };
}

afterEach(() => { cleanup(); sessionStorage.clear(); location.hash = ''; vi.unstubAllGlobals(); });

describe.each(['task', 'history'] as const)('%s branch menu', page => {
  async function openMode() {
    if (page === 'history') await userEvent.setup().click(screen.getByRole('button', { name: /带上下文新开会话/ }));
  }

  it.each([false, true])('allows switching during a slow refresh without accepting its stale result (remote=%s)', async remote => {
    const fixture = setup(page, remote);
    await openMode();
    await waitFor(() => expect(screen.getByLabelText('Git 分支').textContent).toContain('main'));
    await userEvent.setup().click(screen.getByLabelText('Git 分支'));
    await screen.findByText('正在刷新分支…');
    expect(fixture.gitBodies()[0]).toMatchObject({ action: 'list', refsOnly: true });
    expect(fixture.gitBodies()[1]).not.toHaveProperty('refsOnly');
    expect(screen.getByText('当前：main · 未提交：统计中…')).toBeTruthy();
    const branch = screen.getByRole('button', { name: 'feature/work' });
    expect(branch).toHaveProperty('disabled', false);
    await userEvent.setup().click(branch);
    await screen.findByText('正在切换分支…');
    expect(screen.getByLabelText('执行位置').getAttribute('aria-disabled')).toBe('true');
    await waitFor(() => expect(fixture.refreshSignal()?.aborted).toBe(true));
    expect(fixture.fetchMock.mock.calls.filter(([url, init]) => url === '/api/task-center/git' && JSON.parse(String(init?.body)).action === 'switch')).toHaveLength(1);
    await act(async () => { fixture.mutation.resolve(fixture.response('feature/work')); });
    await waitFor(() => expect(screen.getByLabelText('Git 分支').textContent).toContain('feature/work'));
    await act(async () => { fixture.refresh.resolve(fixture.response()); });
    expect(screen.getByLabelText('Git 分支').textContent).toContain('feature/work');
    expect(screen.queryByText('正在切换分支…')).toBeNull();
    expect(fixture.gitBodies()).toHaveLength(3);
    expect(fixture.gitBodies()[2]).not.toHaveProperty('refsOnly');
    fixture.client.clear();
  });

  it('keeps cached options with an explicit warning when refreshing fails', async () => {
    const fixture = setup(page, true);
    await openMode();
    await waitFor(() => expect(screen.getByLabelText('Git 分支').textContent).toContain('main'));
    await userEvent.setup().click(screen.getByLabelText('Git 分支'));
    await screen.findByText('正在刷新分支…');
    await act(async () => { fixture.refresh.resolve(Response.json({ message: '连接器暂不可用' }, { status: 502 })); });
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '分支刷新失败：连接器暂不可用；当前显示上次读取结果。');
    expect(screen.getByRole('button', { name: 'feature/work' })).toHaveProperty('disabled', false);
    expect(screen.getByText('当前：main · 未提交：未统计')).toBeTruthy();
    expect(fixture.gitBodies()).toHaveLength(2);
    fixture.client.clear();
  });

  it('does not repeat a pending read when an older connector already included the count', async () => {
    const fixture = setup(page, true, true);
    await openMode();
    await userEvent.setup().click(await screen.findByLabelText('Git 分支'));
    expect(await screen.findByText('正在读取分支…')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'feature/work' })).toBeNull();
    await act(async () => { fixture.initial.resolve(fixture.response()); });
    expect(await screen.findByRole('button', { name: 'feature/work' })).toBeTruthy();
    expect(screen.getByText('当前：main · 未提交：0 项')).toBeTruthy();
    expect(fixture.gitBodies()).toHaveLength(1);
    fixture.client.clear();
  });

  it.each([true, false])('shows refs immediately when opened during the initial read and loads the count once (remote=%s)', async remote => {
    const fixture = setup(page, remote, true);
    await openMode();
    await userEvent.setup().click(await screen.findByLabelText('Git 分支'));
    await screen.findByText('正在读取分支…');
    expect(fixture.gitBodies()).toHaveLength(1);
    await act(async () => { fixture.initial.resolve(fixture.response('main', null)); });
    await screen.findByText('当前：main · 未提交：统计中…');
    expect(screen.getByRole('button', { name: 'feature/work' })).toHaveProperty('disabled', false);
    const [initial, full] = fixture.gitBodies();
    expect(initial).toMatchObject({ action: 'list', refsOnly: true });
    expect(full).toMatchObject({ action: 'list', cwd: initial.cwd });
    expect(full).not.toHaveProperty('refsOnly');
    if (remote) expect(full).toMatchObject({ readScope: initial.readScope, readSequence: initial.readSequence + 1 });
    await act(async () => { fixture.refresh.resolve(fixture.response('main', 3)); });
    await screen.findByText('当前：main · 未提交：3 项');
    expect(fixture.gitBodies()).toHaveLength(2);
    fixture.client.clear();
  });

  it('loads the new directory first and refreshes its count if the menu opens while typing settles', async () => {
    const fixture = setup(page, true);
    const user = userEvent.setup();
    await openMode();
    await screen.findByText('main');
    await user.click(screen.getByLabelText('工作目录：/repo'));
    fireEvent.change(screen.getByLabelText('工作目录'), { target: { value: '/repo/work' } });
    await user.click(screen.getByLabelText('Git 分支'));
    await screen.findByText('正在读取分支…');
    await waitFor(() => expect(fixture.gitBodies()).toHaveLength(2));
    expect(fixture.gitBodies()[1]).toMatchObject({ cwd: '/repo/work', refsOnly: true });
    await act(async () => { fixture.refresh.resolve(fixture.response('feature/work', null)); });
    await screen.findByText('当前：feature/work · 未提交：统计中…');
    expect(fixture.gitBodies()[2]).toMatchObject({ cwd: '/repo/work', action: 'list' });
    expect(fixture.gitBodies()[2]).not.toHaveProperty('refsOnly');
    await act(async () => { fixture.detail.resolve(fixture.response('feature/work', 2)); });
    await screen.findByText('当前：feature/work · 未提交：2 项');
    expect(fixture.gitBodies()).toHaveLength(3);
    fixture.client.clear();
  });

  it('supersedes an in-flight directory read and keeps showing the selected directory', async () => {
    const fixture = setup(page, true, true);
    const user = userEvent.setup();
    await openMode();
    const reads = () => fixture.fetchMock.mock.calls.filter(([url]) => url === '/api/task-center/git');
    await waitFor(() => expect(reads()).toHaveLength(1));
    await user.click(screen.getByLabelText('工作目录：/repo'));
    await user.click(screen.getByRole('button', { name: /\/repo\/work/ }));
    await waitFor(() => expect(reads()).toHaveLength(2));
    const [initial, selected] = reads().map(([, init]) => JSON.parse(String(init?.body)));
    expect(selected).toMatchObject({ cwd: '/repo/work', readScope: initial.readScope, readSequence: initial.readSequence + 1 });
    expect(initial.readScope).toMatch(/^[a-f0-9-]{36}$/);
    expect(reads()[0]![1]?.signal?.aborted).toBe(true);
    await act(async () => { fixture.refresh.resolve(fixture.response('feature/work')); });
    await waitFor(() => expect(screen.getByLabelText('Git 分支').textContent).toContain('feature/work'));
    await act(async () => { fixture.initial.resolve(fixture.response('main')); });
    expect(screen.getByLabelText('Git 分支').textContent).toContain('feature/work');
    fixture.client.clear();
  });
});
