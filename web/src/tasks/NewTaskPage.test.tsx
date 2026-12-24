import { mockSpeechRecognition, SpeechRecognitionMock } from '../test/speechRecognitionMock.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewTaskPage } from './NewTaskPage.js';
import type { AgentProject } from '../../../shared/taskTypes.js';

const sessionId = 'a'.repeat(64);
const snapshot = { tasks: [], sessions: [{ id: sessionId, title: '来源会话', deviceId: 'local' }], devices: [], handoffs: [], executions: [] };
const targets = { projects: [{ id: 'project-1', deviceId: 'local', deviceName: '本机', name: 'Codex', cwd: '/repo', commonDirectories: ['/repo/work', '/repo/other'], online: true, defaultModel: 'model-1', models: [{ id: 'model-1', name: '模型一', defaultReasoningEffort: 'low', reasoningEfforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] }, { id: 'gpt-6-sol', name: 'GPT-6-Sol', defaultReasoningEffort: 'low', reasoningEfforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] }] }] };

function setup(permissions = ['work.execute'], failExecute = false, remote = false, localError: string | null = null, online = true, localExecutionEnabled = true, empty = false, projects?: AgentProject[]) {
  location.hash = '#new-task';
  sessionStorage.setItem('bugflow.sessionToken', 'test-token');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData(['app', 'bootstrap'], { tenant: { id: 'tenant-1' }, user: { id: 'user-1', username: 'owner' }, permissions });
  const completeGit = (id: string) => client.setQueryData(['task-center', 'snapshot'], { ...snapshot, gitRequests: [{ id, status: 'completed' }] });
  const fetchMock = vi.fn().mockImplementation((path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const status = path === '/api/task-center/execute' && failExecute ? 409 : 200;
    if (path === '/api/task-center/git' && remote && body.action !== 'create') queueMicrotask(() => completeGit(body.requestId));
    const payload = path === '/api/bootstrap' ? { permissions }
      : path === '/api/task-center/codex' ? projects ? { projects } : empty ? { projects: [], localError, localExecutionEnabled } : remote ? { localError, localExecutionEnabled, projects: [{ ...targets.projects[0], online, deviceId: 'remote', deviceName: '开发机', gitBranches: true }] } : targets
        : path.startsWith('/api/task-center/git?') ? { status: 'completed', result: { repository: true, current: 'remote/main', changes: 0, branches: ['remote/main'] } }
        : path === '/api/task-center/git' && remote ? { id: body.requestId, status: 'pending' }
        : path === '/api/task-center/git' && projects && body.deviceId !== 'local' ? { id: body.requestId, status: 'completed', result: { repository: true, current: 'main', changes: 0, branches: ['main'] } }
        : path === '/api/task-center/git' ? { repository: true, current: body.cwd === '/repo/work' ? 'feature/work' : 'main', changes: 0, branches: ['main', 'feature/work'] }
        : path === '/api/task-center' && init?.method !== 'POST' ? snapshot
          : path === '/api/task-center' && body.action === 'create' ? { taskId: 'task-1', revision: 1 }
            : path === '/api/task-center/execute' ? failExecute ? { message: 'Agent 未启动' } : { executionId: 'job-1' } : {};
    return Promise.resolve(new Response(JSON.stringify(payload), { status }));
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<QueryClientProvider client={client}><NewTaskPage /></QueryClientProvider>);
  return Object.assign(fetchMock, { completeGit });
}

function mockPreviewUrls() {
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(file: File) { return 'blob:' + file.name; }
    static revokeObjectURL = revokeObjectURL;
  });
  return revokeObjectURL;
}

describe('NewTaskPage', () => {

  it('appends pasted images, keeps text paste native and only sends remaining attachments on submit', async () => {
    const revoke = mockPreviewUrls();
    const fetchMock = setup();
    await screen.findByText('main');
    const user = userEvent.setup();
    const input = screen.getByLabelText('任务描述');
    await user.upload(screen.getByLabelText('任务附件'), new File(['notes'], 'notes.txt'));
    await user.click(input);
    await user.paste('参考截图');
    const image = new File(['one'], '截图.png', { type: 'image/png' });
    const second = new File(['two'], '第二张.png', { type: 'image/png' });
    expect(fireEvent.paste(input, { clipboardData: { files: [image, new File(['private'], 'other.txt')] } })).toBe(false);
    fireEvent.paste(input, { clipboardData: { files: [], items: [{ kind: 'file', type: second.type, getAsFile: () => second }] } });
    expect(input).toHaveProperty('value', '参考截图');
    expect(fetchMock.mock.calls.some(([path, init]) => path === '/api/task-center' && init?.method === 'POST')).toBe(false);
    await user.click(screen.getByRole('button', { name: '移除 截图.png' }));
    expect(revoke).toHaveBeenCalledWith('blob:截图.png');
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));
    await screen.findByText('任务已创建并提交 Agent。');
    const execution = fetchMock.mock.calls.find(([path]) => path === '/api/task-center/execute');
    expect(JSON.parse(String(execution?.[1]?.body)).attachments).toEqual([
      { name: 'notes.txt', data: btoa('notes') }, { name: '第二张.png', data: btoa('two') }
    ]);
    expect(screen.queryByText('第二张.png')).toBeNull();
    expect(revoke).toHaveBeenCalledWith('blob:第二张.png');
  });

  it('checks pasted images against the existing attachment limits without losing the draft', async () => {
    mockPreviewUrls();
    setup();
    await screen.findByText('main');
    const input = screen.getByLabelText('任务描述');
    const file = new File(['one'], '截图.png', { type: 'image/png' });
    fireEvent.paste(input, { clipboardData: { files: [file] } });
    fireEvent.paste(input, { clipboardData: { files: Array(10).fill(file) } });
    expect(screen.getByRole('alert').textContent).toContain('最多 10 个附件');
    expect(screen.getAllByText('截图.png')).toHaveLength(1);
  });

  it('opens the add menu and uploads removable files with the task', async () => {
    const fetchMock = setup();
    await screen.findByText('main');
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: '添加文件或模式' });
    await user.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const picker = vi.spyOn(screen.getByLabelText('任务附件'), 'click');
    await user.click(screen.getByRole('button', { name: '添加文件' }));
    expect(picker).toHaveBeenCalledOnce();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await user.upload(screen.getByLabelText('任务附件'), [new File(['notes'], 'notes.txt'), new File(['remove'], 'remove.txt')]);
    await user.click(screen.getByRole('button', { name: '移除 remove.txt' }));
    await user.type(screen.getByLabelText('任务描述'), '读取参考文件');
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));
    await screen.findByText('任务已创建并提交 Agent。');
    const execution = fetchMock.mock.calls.find(([path]) => path === '/api/task-center/execute');
    expect(JSON.parse(String(execution?.[1]?.body)).attachments).toEqual([{ name: 'notes.txt', data: btoa('notes') }]);
    expect(screen.queryByText('notes.txt')).toBeNull();
  });

  it('submits goal and planning instructions together and clears modes after creation', async () => {
    const fetchMock = setup();
    await screen.findByText('main');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('任务描述'), '修复登录');
    await user.click(screen.getByRole('button', { name: '添加文件或模式' }));
    await user.click(screen.getByRole('button', { name: /目标/ }));
    await user.type(screen.getByLabelText('任务目标'), '登录成功，回归测试通过');
    await user.click(screen.getByRole('button', { name: '添加文件或模式' }));
    await user.click(screen.getByRole('button', { name: /计划模式/ }));
    expect(fetchMock.mock.calls.some(([path, init]) => path === '/api/task-center' && init?.method === 'POST')).toBe(false);
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));
    await screen.findByText('任务已创建并提交 Agent。');
    const create = fetchMock.mock.calls.find(([path, init]) => path === '/api/task-center' && init?.method === 'POST');
    expect(JSON.parse(String(create?.[1]?.body)).content).toContain('## 目标\n\n登录成功，回归测试通过');
    expect(JSON.parse(String(create?.[1]?.body)).content).toContain('等待用户确认计划后再执行');
    expect(screen.queryByLabelText('任务目标')).toBeNull();
    expect(screen.queryByRole('button', { name: '关闭计划模式' })).toBeNull();
  });

  it('closes the menu with Escape and outside clicks and removes disabled modes from submission', async () => {
    const fetchMock = setup();
    await screen.findByText('main');
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: '添加文件或模式' });
    await user.click(trigger);
    await user.tab();
    await user.keyboard('{Escape}');
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await user.click(trigger);
    await user.click(screen.getByLabelText('任务描述'));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: /目标/ }));
    await user.type(screen.getByLabelText('任务目标'), '已取消的目标');
    await user.click(screen.getByRole('button', { name: '关闭目标' }));
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: /计划模式/ }));
    await user.click(screen.getByRole('button', { name: '关闭计划模式' }));
    await user.type(screen.getByLabelText('任务描述'), '普通任务');
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));
    await screen.findByText('任务已创建并提交 Agent。');
    const create = fetchMock.mock.calls.find(([path, init]) => path === '/api/task-center' && init?.method === 'POST');
    expect(JSON.parse(String(create?.[1]?.body)).content).toBe('普通任务');
  });

  it('keeps modes available on old remote connectors and explains why attachments need an upgrade', async () => {
    setup(['work.execute'], false, true);
    await screen.findByLabelText('执行位置');
    fireEvent.paste(screen.getByLabelText('任务描述'), { clipboardData: { files: [new File(['one'], '截图.png', { type: 'image/png' })] } });
    expect(screen.getByRole('alert').textContent).toContain('请升级并重启该设备连接器以支持附件');
    expect(screen.queryByText('截图.png')).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: '添加文件或模式' }));
    expect(screen.getByRole('button', { name: '添加文件' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('group', { name: '添加文件或模式' }).textContent).toContain('请升级并重启该设备连接器以支持附件');
    expect(screen.getByRole('button', { name: /计划模式/ })).toHaveProperty('disabled', false);
  });

  it('uploads files to a remote target advertising attachment support', async () => {
    const fetchMock = setup(['work.execute'], false, false, null, true, true, false, [{ ...targets.projects[0], deviceId: 'remote', taskAttachments: true, gitBranches: true }]);
    await screen.findByText('main');
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('任务附件'), new File(['remote'], 'remote.txt'));
    await user.type(screen.getByLabelText('任务描述'), '远端附件');
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));
    await screen.findByText('任务已创建并提交 Agent。');
    const execute = fetchMock.mock.calls.find(([path]) => path === '/api/task-center/execute');
    expect(JSON.parse(String(execute?.[1]?.body))).toMatchObject({ deviceId: 'remote', attachments: [{ name: 'remote.txt', data: btoa('remote') }] });
  });

  it('inserts recognized speech into the draft without creating or executing a task', async () => {
    mockSpeechRecognition();
    const fetchMock = setup();
    await screen.findByText('main');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('任务描述'), '已有描述');
    await user.click(screen.getByRole('button', { name: '语音输入' }));
    const recognition = SpeechRecognitionMock.instances.at(-1)!;
    act(() => { recognition.result(['修复登录问题', true]); recognition.onend?.(); });
    expect(screen.getByLabelText('任务描述')).toHaveProperty('value', '已有描述\n修复登录问题');
    expect(fetchMock.mock.calls.some(([path, init]) => init?.method === 'POST' && ['/api/task-center', '/api/task-center/execute'].includes(path))).toBe(false);
  });

  afterEach(() => { cleanup(); sessionStorage.clear(); localStorage.clear(); history.replaceState(null, '', '/'); vi.unstubAllGlobals(); });

  it('selects a different ACP agent in the same repository without reusing the previous model', async () => {
    const fetchMock = setup(['work.execute'], false, false, null, true, true, false, [
      { ...targets.projects[0], id: 'acp:pi', agent: 'pi', name: 'Pi' },
      { id: 'acp:deepseekharness', agent: 'deepseekharness', name: 'DeepSeek Harness', deviceId: 'local', deviceName: '本机', cwd: '/repo' }
    ]);
    const user = userEvent.setup();
    const target = await screen.findByRole('button', { name: '执行位置' });
    expect(target.textContent).toContain('本机 · Pi · repo');
    await user.click(screen.getByLabelText('模型与思考强度'));
    await user.selectOptions(screen.getByLabelText('模型'), 'gpt-6-sol');
    await user.click(target);
    await user.hover(screen.getByRole('button', { name: '本机' }));
    await user.hover(screen.getByRole('button', { name: 'DeepSeek Harness' }));
    await user.click(screen.getByRole('button', { name: 'repo' }));
    expect(target.textContent).toContain('本机 · DeepSeek Harness · repo');
    await user.type(screen.getByLabelText('任务描述'), '检查项目');
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));
    await screen.findByText('任务已创建并提交 Agent。');
    const executions = fetchMock.mock.calls.filter(([path]) => path === '/api/task-center/execute');
    expect(executions).toHaveLength(1);
    expect(JSON.parse(String(executions[0][1].body))).toMatchObject({ deviceId: 'local', projectId: 'acp:deepseekharness', model: '', reasoningEffort: '' });
  });

  it('restores the target by identity when targets reorder, with directory, model and effort', async () => {
    const other = { ...targets.projects[0], id: 'other', deviceId: 'other-device', deviceName: '另一设备' };
    setup(['work.execute'], false, false, null, true, true, false, [other, ...targets.projects]);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '执行位置' }));
    expect(screen.queryByRole('group', { name: 'Agent' })).toBeNull();
    await user.hover(screen.getByRole('button', { name: '本机' }));
    expect(screen.queryByRole('group', { name: '项目' })).toBeNull();
    await user.hover(screen.getByRole('button', { name: 'Codex' }));
    await user.click(screen.getByRole('button', { name: 'repo' }));
    await user.click(screen.getByLabelText('工作目录：/repo'));
    await user.click(screen.getByRole('button', { name: '/repo/work' }));
    await user.click(screen.getByLabelText('模型与思考强度'));
    await user.selectOptions(screen.getByLabelText('模型'), 'gpt-6-sol');
    fireEvent.change(screen.getByRole('slider', { name: '思考强度' }), { target: { value: '1' } });
    cleanup();
    const fetchMock = setup(['work.execute'], false, false, null, true, true, false, [...targets.projects, other]);
    await screen.findByText('feature/work');
    expect(screen.getByLabelText('执行位置').textContent).toContain('本机 · Codex · repo');
    expect(screen.getByLabelText('工作目录：/repo/work')).toBeTruthy();
    await user.click(screen.getByLabelText('模型与思考强度'));
    expect(screen.getByLabelText('模型')).toHaveProperty('value', 'gpt-6-sol');
    expect(screen.getByRole('slider', { name: '思考强度' }).getAttribute('aria-valuetext')).toBe('高');
    expect(fetchMock.mock.calls.filter(([path]) => path === '/api/task-center/git').every(([, init]) => JSON.parse(String(init?.body)).action === 'list')).toBe(true);
    await user.type(screen.getByLabelText('任务描述'), '保存执行配置');
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));
    await screen.findByText('任务已创建并提交 Agent。');
    expect(screen.getByLabelText('工作目录：/repo/work')).toBeTruthy();
  });

  it('requires an explicit replacement when the remembered target disappears', async () => {
    setup();
    await screen.findByText('main');
    cleanup();
    const other = { ...targets.projects[0], deviceId: 'other-device', deviceName: '另一设备', gitBranches: true };
    const fetchMock = setup(['work.execute'], false, false, null, true, true, false, [other]);
    await screen.findByText('上次选择的执行位置已不可用，请重新选择。');
    expect(fetchMock.mock.calls.some(([path]) => path === '/api/task-center/git')).toBe(false);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '执行位置' }));
    await user.click(screen.getByRole('button', { name: '另一设备' }));
    await user.click(screen.getByRole('button', { name: 'Codex' }));
    await user.click(screen.getByRole('button', { name: 'repo' }));
    await screen.findByText('main');
    expect(screen.getByLabelText('工作目录：/repo')).toBeTruthy();
  });

  it('lets an explicit device link override the remembered target and directory', async () => {
    setup();
    await screen.findByText('main');
    await userEvent.setup().click(screen.getByLabelText('工作目录：/repo'));
    fireEvent.click(screen.getByRole('button', { name: '/repo/work' }));
    await screen.findByText('feature/work');
    cleanup();
    history.replaceState(null, '', '/?deviceId=other-device');
    const other = { ...targets.projects[0], deviceId: 'other-device', deviceName: '另一设备', gitBranches: true };
    const fetchMock = setup(['work.execute'], false, false, null, true, true, false, [...targets.projects, other]);
    await screen.findByText('main');
    expect(screen.getByLabelText('执行位置').textContent).toContain('另一设备 · Codex · repo');
    expect(screen.getByLabelText('工作目录：/repo')).toBeTruthy();
    const reads = fetchMock.mock.calls.filter(([path]) => path === '/api/task-center/git').map(([, init]) => JSON.parse(String(init?.body)));
    expect(reads).toEqual([expect.objectContaining({ action: 'list', projectId: 'project-1', deviceId: 'other-device', cwd: '' })]);
  });

  it('does not fall back to the remembered device when an explicit device link is unavailable', async () => {
    setup();
    await screen.findByText('main');
    cleanup();
    history.replaceState(null, '', '/?deviceId=missing-device');
    const fetchMock = setup();
    await screen.findByText('该设备暂未提供可执行项目，请先检查连接器。');
    expect(screen.getByLabelText('执行位置').textContent).toContain('选择执行位置');
    expect(fetchMock.mock.calls.some(([path]) => path === '/api/task-center/git')).toBe(false);
    expect(screen.getByRole('button', { name: '创建并发送任务' })).toHaveProperty('disabled', true);
  });

  it('starts branch loading with the app permissions without duplicating bootstrap', async () => {
    const fetchMock = setup();
    await screen.findByText('main');
    expect(fetchMock.mock.calls.some(([path]) => path === '/api/bootstrap')).toBe(false);
  });

  it('denies viewers a create action and does not expose the branch menu', async () => {
    const fetchMock = setup(['read']);
    expect(await screen.findByText('当前账号没有创建任务权限。')).toBeTruthy();
    expect(screen.getByRole('button', { name: '创建并发送任务' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: '添加文件或模式' })).toHaveProperty('disabled', true);
    await screen.findByRole('button', { name: '执行位置' });
    expect(screen.queryByLabelText('Git 分支')).toBeNull();
    expect(fetchMock.mock.calls.some(([path]) => path === '/api/bootstrap')).toBe(false);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('does not show unrelated local errors while a remote target is selected', async () => {
    setup(['work.execute'], false, true, '未找到 Codex 可执行文件');
    expect((await screen.findByRole('button', { name: '执行位置' })).textContent).toContain('开发机 · Codex · repo');
    expect(screen.queryByText(/未找到 Codex 可执行文件/)).toBeNull();
  });

  it('explains an offline target without attempting to read its branches', async () => {
    const fetchMock = setup(['work.execute'], false, true, null, false, false);
    expect(await screen.findByText(/所选设备离线，任务提交后将等待连接器上线/)).toBeTruthy();
    await userEvent.setup().click(screen.getByLabelText('Git 分支'));
    expect(screen.getByText('设备连接后可读取和管理分支。')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([path]) => path.startsWith('/api/task-center/git'))).toBe(false);
    expect(screen.queryByText(/分支读取失败/)).toBeNull();
  });

  it('offers device setup instead of an error when the server only runs the workbench', async () => {
    setup(['work.execute'], false, false, null, true, false, true);
    expect(await screen.findByText(/请先连接开发机；也可先创建任务/)).toBeTruthy();
    expect(screen.getByRole('link', { name: '连接设备' }).getAttribute('href')).toBe('/devices');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps genuine local failures visible when no targets are available', async () => {
    setup(['work.execute'], false, false, 'Codex 登录已失效', true, true, true);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Codex 登录已失效');
  });

  it('shows the current branch before opening the menu and refreshes it when the directory changes', async () => {
    const fetchMock = setup();
    const user = userEvent.setup();
    expect(await screen.findByText('main')).toBeTruthy();
    await user.click(screen.getByLabelText('工作目录：/repo'));
    fireEvent.change(screen.getByLabelText('工作目录'), { target: { value: '/repo/work' } });
    expect(await screen.findByText('feature/work')).toBeTruthy();
    const lists = fetchMock.mock.calls.filter(([path]) => path === '/api/task-center/git').map(([, init]) => JSON.parse(String(init?.body)));
    expect(lists).toContainEqual({ action: 'list', refsOnly: true, projectId: 'project-1', deviceId: 'local', cwd: '' });
    expect(lists).toContainEqual({ action: 'list', refsOnly: true, projectId: 'project-1', deviceId: 'local', cwd: '/repo/work' });
  });

  it('switches known directories immediately and reuses fresh per-directory branches', async () => {
    const fetchMock = setup();
    await screen.findByText('main');
    await userEvent.setup().click(screen.getByLabelText('工作目录：/repo'));
    fireEvent.click(screen.getByRole('button', { name: '/repo/work' }));
    await screen.findByText('feature/work');
    fireEvent.click(screen.getByRole('button', { name: '使用默认目录' }));
    expect(screen.getByLabelText('Git 分支').textContent).toContain('main');
    fireEvent.click(screen.getByRole('button', { name: '/repo/work' }));
    expect(screen.getByLabelText('Git 分支').textContent).toContain('feature/work');
    const reads = fetchMock.mock.calls.filter(([path]) => path === '/api/task-center/git');
    expect(reads).toHaveLength(2);
  });

  it('reuses the default directory result when its absolute path is selected explicitly', async () => {
    const fetchMock = setup(['work.execute'], false, false, null, true, true, false,
      [{ ...targets.projects[0], commonDirectories: ['/repo'] }]);
    await screen.findByText('main');
    await userEvent.setup().click(screen.getByLabelText('工作目录：/repo'));
    fireEvent.click(screen.getByRole('button', { name: '/repo' }));
    expect(screen.getByLabelText('工作目录')).toHaveProperty('value', '/repo');
    expect(screen.getByLabelText('Git 分支').textContent).toContain('main');
    expect(fetchMock.mock.calls.filter(([path]) => path === '/api/task-center/git')).toHaveLength(1);
  });

  it('shows remote branches and sends create operations to the selected device', async () => {
    const fetchMock = setup(['work.execute'], false, true);
    const user = userEvent.setup();
    await screen.findByText('remote/main', {}, { timeout: 4000 });
    await user.click(screen.getByLabelText('Git 分支'));
    await screen.findByLabelText('新分支名称', {}, { timeout: 4000 });
    await user.type(screen.getByLabelText('新分支名称'), 'feature/remote');
    await user.click(screen.getByRole('button', { name: '创建并切换' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/task-center/git' && JSON.parse(String(init?.body)).action === 'create')).toBe(true));
    const create = fetchMock.mock.calls.find(([url, init]) => url === '/api/task-center/git' && JSON.parse(String(init?.body)).action === 'create');
    expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({ deviceId: 'remote', projectId: 'project-1', branch: 'feature/remote' });
    expect(screen.getByLabelText('执行位置').getAttribute('aria-disabled')).toBe('true');
    fetchMock.completeGit(JSON.parse(String(create?.[1]?.body)).requestId);
    await waitFor(() => expect(screen.queryByText('正在切换分支…')).toBeNull(), { timeout: 4000 });
  });

  it('creates once and executes with selected target, directory, model and effort', async () => {
    const fetchMock = setup();
    const user = userEvent.setup();
    await screen.findByRole('button', { name: '执行位置' });
    await user.type(screen.getByLabelText('任务描述'), '修复登录');
    await user.click(screen.getByLabelText('工作目录：/repo'));
    await user.type(screen.getByLabelText('工作目录'), '/repo/work');
    await user.click(screen.getByLabelText('模型与思考强度'));
    await user.selectOptions(screen.getByLabelText('模型'), 'gpt-6-sol');
    fireEvent.change(screen.getByRole('slider', { name: '思考强度' }), { target: { value: '1' } });
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));

    const writesForTask = () => fetchMock.mock.calls.filter(([path, init]) => init?.method === 'POST' && ['/api/task-center', '/api/task-center/execute'].includes(path));
    await waitFor(() => expect(writesForTask()).toHaveLength(2));
    const writes = writesForTask().map(([, init]) => JSON.parse(String(init.body)));
    expect(writes[0]).toEqual({ action: 'create', content: '修复登录', sessionId: null });
    expect(writes[1]).toMatchObject({ taskId: 'task-1', revision: 1, projectId: 'project-1', deviceId: 'local', cwd: '/repo/work', model: 'gpt-6-sol', reasoningEffort: 'high' });
  });

  it('allows a reasoning effort with the default model', async () => {
    const fetchMock = setup();
    const user = userEvent.setup();
    await screen.findByRole('button', { name: '执行位置' });
    await user.type(screen.getByLabelText('任务描述'), '检查默认模型');
    await user.click(screen.getByLabelText('模型与思考强度'));
    const slider = screen.getByRole('slider', { name: '思考强度' });
    expect(slider).toHaveProperty('disabled', false);
    fireEvent.change(slider, { target: { value: '1' } });
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([path]) => path === '/api/task-center/execute')).toHaveLength(1));
    const execute = fetchMock.mock.calls.find(([path]) => path === '/api/task-center/execute');
    expect(JSON.parse(String(execute?.[1]?.body))).toMatchObject({ model: '', reasoningEffort: 'high' });
  });

  it('reports an execution failure without recreating the task', async () => {
    const fetchMock = setup(['work.execute'], true);
    const user = userEvent.setup();
    await screen.findByRole('button', { name: '执行位置' });
    await user.type(screen.getByLabelText('任务描述'), '修复登录');
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '任务已创建，但 Agent 启动失败：Agent 未启动');
    expect(fetchMock.mock.calls.filter(([path, init]) => path === '/api/task-center' && init?.method === 'POST')).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([path]) => path === '/api/task-center/execute')).toHaveLength(1);
  });

  it.each([500, 202])('treats an unconfirmed execution response (HTTP %i) as uncertain without retrying', async status => {
    const fetchMock = setup();
    const user = userEvent.setup();
    await screen.findByText('main');
    await user.type(screen.getByLabelText('任务描述'), '修复登录');
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((path: string, init?: RequestInit) => path === '/api/task-center/execute'
      ? Promise.resolve(Response.json({ message: '服务器未返回执行标识' }, { status })) : original(path, init));
    await user.click(screen.getByRole('button', { name: '创建并发送任务' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/任务已创建.*待核对.*避免重复发送/);
    expect(fetchMock.mock.calls.filter(([path]) => path === '/api/task-center/execute')).toHaveLength(1);
  });

  it('prefills from a source session without executing until submit', async () => {
    const fetchMock = setup();
    await screen.findByRole('button', { name: '执行位置' });
    window.dispatchEvent(new CustomEvent('bugflow:create-task-from-session', { detail: { sessionId } }));
    expect(await screen.findByDisplayValue('来源会话')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([path, init]) => init?.method === 'POST' && ['/api/task-center', '/api/task-center/execute'].includes(path))).toBe(false);
  });
});
