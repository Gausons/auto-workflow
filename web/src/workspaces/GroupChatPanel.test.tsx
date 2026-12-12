import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import type { GroupChatRoom } from '../../../shared/groupChatTypes.js';
import { GroupChatPanel } from './GroupChatPanel.js';

const clients: QueryClient[] = [];
const roomId = '01234567-1234-4567-8456-123456789abc';
const chats = '/api/workspaces/chats';
const path = `${chats}/${roomId}`;
const link = `${location.origin}/space?view=chats&room=${roomId}&workspace=team-1`;
const button = (name: string) => screen.getByRole('button', { name });
const collaboration = '允许 Agent 互相 @';
afterEach(() => { cleanup(); clients.forEach(client => client.clear()); clients.length = 0; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function setup(options: { viewer?: boolean; empty?: boolean; failure?: boolean; running?: boolean; local?: boolean; directoryStatus?: string; pendingDirectory?: boolean; authentication?: boolean; claudeFirst?: boolean } = {}) {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  let exists = !options.empty;
  const room: GroupChatRoom = {
    id: roomId, name: '方案讨论', revision: 1, createdBy: 'owner', createRequestId: 'create-id', createFingerprint: '', createdAt: '', updatedAt: '',
    participants: ['codex', 'claude'].map(agent => ({ id: agent, name: agent, responsibility: '', agent, deviceId: 'remote', projectId: agent, cwd: '/repo' })),
    messages: [
      { id: 'message-1', roundId: 'round-1', role: 'user', authorId: 'me', authorName: '小王', text: '如何改进架构？', status: 'completed', createdAt: '' },
      { id: 'message-2', roundId: 'round-1', role: 'agent', authorId: 'codex', authorName: 'codex', text: '<script>不可信输出</script>', status: options.running ? 'running' : 'completed', executionId: 'execution-1', taskId: 'task-1', createdAt: '' }
    ], round: { id: 'round-1', actorId: 'me', status: options.running ? 'running' : 'completed' }
  };
  if (options.empty) { room.participants = []; room.messages = []; room.name = '聊天室 1'; }
  if (options.claudeFirst) { room.participants[0].name = 'Agent 1'; room.participants[0].agent = 'claude'; room.messages[1].authorName = 'Agent 1'; }
  if (options.authentication) { room.messages[1].status = 'unknown'; room.messages[1].detail = 'Authentication required'; room.round!.status = 'blocked'; }
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    let data: unknown;
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      requests.push({ path: input, body });
      if (input === '/api/task-center/directory-picker') return Response.json({ status: options.pendingDirectory ? 'pending' : options.directoryStatus || 'completed', requestId: '11111111-1111-4111-8111-111111111111', cwd: '/selected/repo', message: '设备选择失败' });
      if (options.failure) return Response.json({ message: '执行提交状态待核对' }, { status: 503 });
      exists = true;
      data = { id: room.id };
      if (input === `${path}/participants`) {
        const participant = { ...body.participant as GroupChatRoom['participants'][number], id: 'new', agent: 'codex' };
        room.participants.push(participant); room.revision++;
        data = { id: room.id, participant };
      }
    } else if (input.startsWith('/api/task-center/directory-picker?')) data = { status: options.directoryStatus || 'completed', cwd: '/selected/repo' };
    else if (input === chats) data = { rooms: exists ? [room] : [] };
    else if (input === '/api/task-center/codex') data = { projects: [
      { id: 'codex', agent: 'codex' }, { id: 'claude', agent: 'claude' },
      { id: 'acp:deepseekharness', agent: 'deepseekharness', name: 'DeepSeek Harness' }
    ].map(project => ({ ...project, deviceId: options.local ? 'local' : 'remote', deviceName: '研发设备', cwd: '/repo', online: true })) };
    else data = { room };
    return Response.json(data);
  });
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }); clients.push(client);
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/space?view=chats&unrelated=private']}>
    <GroupChatPanel workspaceId="team-1" canExecute={!options.viewer} />
  </MemoryRouter></QueryClientProvider>);
  return { requests, fetchMock, room, client };
}

it('creates an empty room in one click, copies only the shareable link and starts with a human message', async () => {
  const { fetchMock, requests } = setup({ empty: true }); const user = userEvent.setup();
  await user.click(button('新增聊天室'));
  expect(await screen.findByRole('heading', { name: '聊天室 1' })).toBeTruthy();
  expect(requests).toEqual([{ path: chats, body: { requestId: expect.stringMatching(/^[a-f0-9-]{36}$/) } }]);
  expect(await navigator.clipboard.readText()).toBe(link);
  expect(screen.queryByLabelText('执行目标')).toBeNull();
  await user.type(screen.getByLabelText('聊天消息'), '大家好{Enter}');
  await waitFor(() => expect(requests[1]).toMatchObject({ path: `${path}/messages`, body: { message: '大家好', participantIds: [], revision: 1 } }));
  expect(fetchMock.mock.calls.some(([url]) => url === '/api/task-center/codex')).toBe(false);
});

it('offers manual copy after clipboard denial and lets the user copy again without recreating', async () => {
  const { requests } = setup({ empty: true }); const user = userEvent.setup();
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('clipboard denied'));
  await user.click(button('新增聊天室'));
  expect(await screen.findByLabelText('聊天室链接')).toHaveProperty('value', link);
  await user.click(await screen.findByRole('button', { name: '复制链接' }));
  expect(await screen.findByText('链接已复制')).toBeTruthy();
  expect(await navigator.clipboard.readText()).toBe(link);
  expect(requests).toHaveLength(1);
});

it('lets the first human message add and mention an Agent from an empty room', async () => {
  const { requests } = setup({ empty: true }); const user = userEvent.setup();
  await user.click(button('新增聊天室'));
  await user.type(await screen.findByLabelText('聊天消息'), '@');
  expect(screen.getByText(/添加 Agent 后即可/)).toBeTruthy();
  await user.click(button('添加 Agent'));
  await user.selectOptions(await screen.findByLabelText('执行目标'), JSON.stringify(['remote', 'codex']));
  await user.click(button('加入聊天室'));
  const input = await screen.findByLabelText('聊天消息');
  expect(input).toHaveProperty('value', '@Codex ');
  expect(screen.queryByLabelText(collaboration)).toBeNull();
  expect(button('发送')).toHaveProperty('disabled', true);
  await user.type(input, '检查构建');
  await user.click(button('发送'));
  await waitFor(() => expect(requests[2]).toMatchObject({ path: `${path}/messages`, body: { message: '@Codex 检查构建', participantIds: ['new'], revision: 2 } }));
});

it('reuses the creation request only after a deliberate retry', async () => {
  const { requests } = setup({ empty: true, failure: true }); const user = userEvent.setup();
  await user.click(button('新增聊天室'));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '执行提交状态待核对');
  expect(requests).toHaveLength(1);
  await user.click(button('新增聊天室'));
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]).toEqual(requests[1]);
});

it('shows untrusted agent output as text, opens the original execution and sends plain chat with no Agent', async () => {
  const { requests } = setup(); const user = userEvent.setup();
  expect(await screen.findByText('<script>不可信输出</script>')).toBeTruthy();
  expect(document.querySelector('script')).toBeNull();
  const listener = vi.fn(); window.addEventListener('bugflow:open-task', listener);
  await user.click(button('查看执行'));
  expect(listener.mock.calls[0][0].detail.taskId).toBe('task-1'); window.removeEventListener('bugflow:open-task', listener);
  await user.type(screen.getByLabelText('聊天消息'), '同事的邮箱 test@codex.com{Shift>}{Enter}{/Shift}请核对');
  await user.click(button('发送'));
  await waitFor(() => expect(requests[0]).toMatchObject({ path: `${path}/messages`, body: { message: '同事的邮箱 test@codex.com\n请核对', revision: 1, participantIds: [] } }));
  await waitFor(() => expect(screen.getByLabelText('聊天消息')).toHaveProperty('value', ''));
});

it('renders formatted Agent replies safely while keeping team messages literal', async () => {
  const { room, client } = setup();
  await screen.findByRole('log');
  room.messages[0].text = '### 原样显示 **文本**';
  room.messages[1].text = [
    '### 验证情况', '- **已通过**', '- 参考 [示例.html](./示例.html)', '',
    '[文档](https://example.com) [不可信](javascript:alert) <img src=x onerror=alert(1)>'
  ].join('\n');
  await act(async () => { await client.invalidateQueries({ queryKey: ['group-chats'] }); });
  const log = screen.getByRole('log');
  expect(await within(log).findByRole('heading', { name: '验证情况' })).toBeTruthy();
  expect(within(log).getByText('### 原样显示 **文本**')).toBeTruthy();
  expect(within(log).getAllByRole('listitem')).toHaveLength(2);
  expect(within(log).getByText('已通过').tagName).toBe('STRONG');
  expect(within(log).getByText('./示例.html').tagName).toBe('CODE');
  expect(within(log).getByRole('link').getAttribute('rel')).toBe('noopener noreferrer');
  expect(log.querySelector('img')).toBeNull();
});

it('sends only the files kept by the user, including binary files without a message', async () => {
  const { requests } = setup(); const user = userEvent.setup();
  const picker = await screen.findByLabelText('聊天附件');
  const open = vi.spyOn(picker, 'click');
  await user.click(button('添加文件'));
  expect(open).toHaveBeenCalledOnce();
  await user.upload(picker, [new File(['delete'], '删除.txt'), new File([new Uint8Array([0, 255])], '数据.bin')]);
  await user.click(button('移除 删除.txt'));
  await user.click(button('发送'));
  await waitFor(() => expect(requests[0]).toMatchObject({ path: `${path}/messages`, body: {
    message: '', participantIds: [], attachments: [{ name: '数据.bin', data: 'AP8=' }]
  } }));
  await waitFor(() => expect(screen.queryByLabelText('待发送附件')).toBeNull());
  expect(button('发送')).toHaveProperty('disabled', true);
});

it('supports dropping and pasting files, and requires task instructions with a mention', async () => {
  const { requests } = setup(); const user = userEvent.setup();
  const input = await screen.findByLabelText('聊天消息');
  fireEvent.drop(input, { dataTransfer: { files: [new File(['one'], 'one.md')] } });
  fireEvent.paste(input, { clipboardData: { files: [new File(['two'], 'two.png')] } });
  await user.click(button('@codex'));
  expect(button('发送')).toHaveProperty('disabled', true);
  await user.type(input, '检查附件{Enter}');
  await waitFor(() => expect(requests[0].body).toMatchObject({
    participantIds: ['codex'], message: '@codex 检查附件', attachments: [{ name: 'one.md', data: btoa('one') }, { name: 'two.png', data: btoa('two') }]
  }));
});

it('rejects excessive files without losing the previous selection', async () => {
  const { requests } = setup(); const user = userEvent.setup();
  const picker = await screen.findByLabelText('聊天附件');
  await user.upload(picker, new File(['a'], '保留.txt'));
  const large = new File([new Uint8Array(5 * 1024 * 1024 + 1)], '过大.bin');
  await user.upload(picker, large);
  expect(screen.getByRole('alert').textContent).toContain('单个不超过 5 MB');
  expect(screen.queryByText('过大.bin')).toBeNull();
  expect(button('发送')).toHaveProperty('disabled', true);
  await user.click(button('知道了'));
  expect(button('发送')).toHaveProperty('disabled', false);
  await user.upload(picker, Array.from({ length: 10 }, () => new File(['a'], 'extra.txt')));
  expect(screen.getByRole('alert').textContent).toContain('最多 10 个附件');
  expect(screen.getByText('保留.txt')).toBeTruthy();
  await user.click(button('移除 保留.txt'));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(requests).toHaveLength(0);
});

it('retains files on failure, reuses the request ID on retry and resets it when the files change', async () => {
  const { requests } = setup({ failure: true }); const user = userEvent.setup();
  const picker = await screen.findByLabelText('聊天附件');
  await user.upload(picker, new File(['1'], '说明.md'));
  await user.click(button('发送'));
  await screen.findByRole('alert');
  expect(button('移除 说明.md')).toBeTruthy();
  expect(requests).toHaveLength(1);
  await user.click(button('发送'));
  await waitFor(() => expect(requests[1]).toEqual(requests[0]));
  await screen.findByRole('alert');
  await user.click(button('移除 说明.md'));
  await user.upload(picker, new File(['2'], '说明.md'));
  await user.click(button('发送'));
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2].body.requestId).not.toBe(requests[0].body.requestId);
});

it('lets viewers request a file from this room and reports an incomplete download', async () => {
  const { room, client, fetchMock } = setup({ viewer: true }); const user = userEvent.setup();
  await screen.findByRole('log');
  room.messages[0].attachments = [{ id: 'file-1', name: '文档.txt', size: 3, sha256: 'digest' }];
  await act(async () => { await client.invalidateQueries({ queryKey: ['group-chats'] }); });
  const download = await screen.findByRole('button', { name: '下载 文档.txt' });
  fetchMock.mockResolvedValueOnce(Response.json({ name: '文档.txt', data: btoa('x') }));
  await user.click(download);
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '附件内容不完整，请重试');
  expect(fetchMock.mock.calls.some(([url]) => url === `${path}/attachments/file-1`)).toBe(true);
  expect(download).toHaveProperty('disabled', false);
  expect(screen.queryByLabelText('聊天附件')).toBeNull();
});

const report = { id: 'returned', name: '报告.md', size: 3, sha256: 'report-digest' };
const source = { id: 'shared', name: '数据.csv', size: 8, sha256: 'input-digest' };

it('offers other Agents beside a referenced file and only fills the draft until the member sends it', async () => {
  const { room, fetchMock, requests } = setup(); const user = userEvent.setup();
  room.messages[1].attachments = [report];
  const input = await screen.findByLabelText('聊天消息');
  await user.click(button('引用 报告.md'));
  const files = within(screen.getByLabelText('消息附件'));
  expect(files.queryByRole('button', { name: '交给 @codex' })).toBeNull();
  await user.click(files.getByRole('button', { name: '交给 @claude' }));
  expect(input).toHaveProperty('value', '@claude ');
  expect(document.activeElement).toBe(input);
  expect(button('发送')).toHaveProperty('disabled', true);
  expect(files.queryByRole('button', { name: '交给 @claude' })).toBeNull();
  expect(requests).toHaveLength(0);
  expect(screen.getByRole('checkbox', { name: collaboration })).toHaveProperty('checked', false);
  await user.type(input, '复核{Enter}');
  await waitFor(() => expect(requests[0].body).toMatchObject({
    message: '@claude 复核', participantIds: ['claude'], attachmentIds: [report.id]
  }));
  expect(requests[0].body.agentMentionIds).toBeUndefined();
  expect(fetchMock.mock.calls.some(([url]) => url.includes('/attachments/'))).toBe(false);
});

it('adds a file recipient without replacing a selection in the existing draft or duplicating mentions', async () => {
  const { room, requests } = setup(); const user = userEvent.setup();
  room.messages[0].attachments = [source];
  const input = await screen.findByLabelText('聊天消息');
  await user.type(input, '@codex 核对数据{Control>}a{/Control}');
  await user.click(button('引用 数据.csv'));
  expect(screen.queryByRole('button', { name: '交给 @codex' })).toBeNull();
  await user.click(button('交给 @claude'));
  expect(input).toHaveProperty('value', '@codex 核对数据 @claude ');
  expect(screen.queryByLabelText('选择接收附件的 Agent')).toBeNull();
  expect(requests).toHaveLength(0);
});

it('keeps the agreed Agent list fixed when another joins and resets consent after sending', async () => {
  const { room, client, requests } = setup(); const user = userEvent.setup();
  const input = await screen.findByLabelText('聊天消息');
  expect(screen.queryByLabelText(collaboration)).toBeNull();
  await user.type(input, '@claude 设计');
  await user.click(screen.getByLabelText(collaboration));
  const scope = screen.getByLabelText('本轮协作范围');
  for (const word of ['@codex', '@claude', '原消息附件', '交付文件']) expect(scope.textContent).toContain(word);
  room.participants.push({ ...room.participants[0], id: 'new', name: '小李' });
  room.revision++;
  await act(async () => { await client.invalidateQueries({ queryKey: ['group-chats'] }); });
  await screen.findByRole('button', { name: '@小李' });
  expect(screen.getByLabelText('本轮协作范围').textContent).not.toContain('小李');
  await user.click(button('发送'));
  await waitFor(() => expect(requests[0].body).toMatchObject({
    participantIds: ['claude'], agentMentionIds: ['codex', 'claude'], revision: 2
  }));
  await waitFor(() => expect(screen.queryByLabelText(collaboration)).toBeNull());
  await user.click(button('@codex'));
  expect(screen.getByLabelText(collaboration)).toHaveProperty('checked', false);
});

it('clears consent when addressing an Agent outside the list or clearing the draft', async () => {
  const { room, client, requests } = setup(); const user = userEvent.setup();
  const input = await screen.findByLabelText('聊天消息');
  await user.type(input, '@claude 核对');
  await user.click(screen.getByLabelText(collaboration));
  room.participants.push({ ...room.participants[0], id: 'new', name: '小李' });
  await act(async () => { await client.invalidateQueries({ queryKey: ['group-chats'] }); });
  await user.click(await screen.findByRole('button', { name: '@小李' }));
  expect(screen.getByLabelText(collaboration)).toHaveProperty('checked', false);
  await user.click(screen.getByLabelText(collaboration));
  await user.clear(input);
  await user.type(input, '普通消息{Enter}');
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0].body.agentMentionIds).toBeUndefined();
});

it('keeps collaboration on explicit retries and changes the request ID after revocation', async () => {
  const { requests } = setup({ failure: true }); const user = userEvent.setup();
  await user.type(await screen.findByLabelText('聊天消息'), '@codex 检查');
  await user.click(screen.getByLabelText(collaboration));
  await user.click(button('发送'));
  await screen.findByRole('alert');
  expect(requests[0].body.agentMentionIds).toEqual(['codex', 'claude']);
  await user.click(button('发送'));
  await waitFor(() => expect(requests[1]).toEqual(requests[0]));
  await screen.findByRole('alert');
  await user.click(screen.getByLabelText(collaboration));
  await user.click(button('发送'));
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2].body.agentMentionIds).toBeUndefined();
  expect(requests[2].body.requestId).not.toEqual(requests[0].body.requestId);
});

it('shows the requesting Agent, their delivered files and a safe collaboration note to viewers', async () => {
  const { room } = setup({ viewer: true });
  room.messages[1].attachments = [report];
  room.messages.push({
    id: 'message-3', role: 'agent', roundId: 'round-1', authorId: 'claude', authorName: 'claude', text: '已复核',
    status: 'completed', createdAt: '', replyToId: 'message-2', mentionNote: '无法继续 <img src=x>'
  });
  const origin = await screen.findByLabelText('协作来源');
  expect(origin.textContent).toContain('由 @codex 发起');
  expect(origin.textContent).toContain('报告.md');
  expect(screen.getByLabelText('协作提示').textContent).toContain('无法继续 <img src=x>');
  expect(screen.getByRole('log').querySelector('img')).toBeNull();
  expect(screen.queryByLabelText(collaboration)).toBeNull();
});

it('shows ordinary filenames in full and keeps the extension and accessible name of long files', async () => {
  const { room } = setup(); const user = userEvent.setup();
  const name = '灰度发布与回滚方案.html';
  const long = `灰度发布-${'历史记录'.repeat(20)}-2026.tar.gz`;
  room.messages[1].attachments = [{ ...report, name }, { ...source, name: long }];
  const files = within(await screen.findByLabelText('消息附件'));
  expect(files.getByText(name)).toBeTruthy();
  expect(files.getByTitle(long).textContent).toMatch(/^灰度发布-.*….*-2026\.tar\.gz$/);
  expect(button(`下载 ${long}`)).toBeTruthy();
  await user.click(button(`引用 ${long}`));
  const pending = within(screen.getByLabelText('待发送附件'));
  expect(pending.getByTitle(long).textContent).toBe(files.getByTitle(long).textContent);
  expect(button(`移除 ${long}`)).toBeTruthy();
});

it('lets viewers download Agent files and shows delivery issues separately from task status', async () => {
  const { room, fetchMock } = setup({ viewer: true }); const user = userEvent.setup();
  room.messages[1].attachments = [report];
  room.messages[1].deliveryError = '连接器不支持回传 <script>示例</script>';
  const download = await screen.findByRole('button', { name: '下载 报告.md' });
  expect(screen.getByText('已完成')).toBeTruthy();
  expect(screen.getByText(/连接器不支持回传 <script>示例<\/script>/)).toBeTruthy();
  expect(document.querySelector('script')).toBeNull();
  expect(screen.queryByRole('button', { name: '引用 报告.md' })).toBeNull();
  fetchMock.mockResolvedValueOnce(Response.json({ message: '附件已失效' }, { status: 409 }));
  await user.click(download);
  expect(await screen.findByText('附件已失效')).toBeTruthy();
  expect(fetchMock.mock.calls.some(([url]) => url === `${path}/attachments/returned`)).toBe(true);
});

it('references room files alongside new uploads without downloading them or changing the task', async () => {
  const { room, fetchMock, requests } = setup(); const user = userEvent.setup();
  room.messages[0].attachments = [source];
  room.messages[1].attachments = [report];
  const input = await screen.findByLabelText('聊天消息');
  await user.click(button('@claude'));
  await user.click(button('引用 报告.md'));
  expect(button('引用 报告.md')).toHaveProperty('disabled', true);
  await user.click(button('引用 报告.md'));
  await user.upload(screen.getByLabelText('聊天附件'), new File(['new'], '备注.txt'));
  await user.click(button('引用 数据.csv'));
  const pending = within(screen.getByLabelText('待发送附件'));
  expect(pending.getAllByRole('button').map(item => item.getAttribute('aria-label'))).toEqual(['移除 备注.txt', '移除 报告.md', '移除 数据.csv']);
  await user.click(button('移除 数据.csv'));
  expect(button('引用 数据.csv')).toHaveProperty('disabled', false);
  expect(button('发送')).toHaveProperty('disabled', true);
  await user.type(input, '核对报告{Enter}');
  await waitFor(() => expect(requests[0]).toMatchObject({ path: `${path}/messages`, body: {
    message: '@claude 核对报告', participantIds: ['claude'], attachmentIds: [report.id], attachments: [{ name: '备注.txt', data: btoa('new') }]
  } }));
  await waitFor(() => expect(screen.queryByLabelText('待发送附件')).toBeNull());
  expect(button('引用 报告.md')).toHaveProperty('disabled', false);
  expect(fetchMock.mock.calls.some(([url]) => url.includes('/attachments/'))).toBe(false);
});

it('sends references alone and preserves their order and request ID until the draft changes', async () => {
  const { room, requests } = setup({ failure: true }); const user = userEvent.setup();
  room.messages[0].attachments = [source];
  room.messages[1].attachments = [report];
  await user.click(await screen.findByRole('button', { name: '引用 报告.md' }));
  await user.click(button('引用 数据.csv'));
  await user.click(button('发送'));
  await screen.findByRole('alert');
  expect(requests[0].body).toMatchObject({ message: '', participantIds: [], attachmentIds: [report.id, source.id] });
  expect(requests[0].body.attachments).toBeUndefined();
  await user.click(button('发送'));
  await waitFor(() => expect(requests[1]).toEqual(requests[0]));
  await screen.findByRole('alert');
  await user.click(button('移除 报告.md'));
  await user.click(button('发送'));
  await waitFor(() => expect(requests[2].body.attachmentIds).toEqual([source.id]));
  expect(requests[2].body.requestId).not.toBe(requests[0].body.requestId);
});

it('counts referenced files and uploads together against size and quantity limits', async () => {
  const { room, requests } = setup(); const user = userEvent.setup();
  const mb = 1024 * 1024;
  room.messages[1].attachments = [{ ...report, size: 5 * mb }, { ...source, size: 5 * mb }];
  const picker = await screen.findByLabelText('聊天附件');
  await user.click(button('引用 报告.md'));
  await user.upload(picker, new File(['a'], '备注.txt'));
  await user.click(button('引用 数据.csv'));
  expect(screen.getByRole('alert').textContent).toContain('总计不超过 10 MB');
  expect(button('发送')).toHaveProperty('disabled', true);
  expect(screen.queryByRole('button', { name: '移除 数据.csv' })).toBeNull();
  await user.click(button('移除 备注.txt'));
  await user.click(button('引用 数据.csv'));
  expect(button('发送')).toHaveProperty('disabled', false);
  await user.upload(picker, Array.from({ length: 9 }, () => new File([], '空文件')));
  expect(screen.getByRole('alert').textContent).toContain('最多 10 个附件');
  expect(within(screen.getByLabelText('待发送附件')).getAllByRole('listitem')).toHaveLength(2);
  expect(requests).toHaveLength(0);
});

it('completes a typed @, previews the actual targets, deduplicates and preserves mention order', async () => {
  const { requests } = setup(); const user = userEvent.setup();
  const input = await screen.findByLabelText('聊天消息');
  await user.type(input, '@cl');
  await user.click(button('@claude'));
  expect(input).toHaveProperty('value', '@claude ');
  expect(button('发送')).toHaveProperty('disabled', true);
  await user.type(input, '@codex，@claude 请执行测试');
  expect(screen.getByText(/将执行任务/).textContent).toContain('Claude Code · remote · /repo → Codex · remote · /repo');
  await user.click(button('发送'));
  await waitFor(() => expect(requests[0].body.participantIds).toEqual(['claude', 'codex']));
});

it('requires a fresh edit if a new participant would turn an existing draft into a task', async () => {
  const { requests, room, client } = setup(); const user = userEvent.setup();
  const input = await screen.findByLabelText('聊天消息');
  await user.type(input, '@小李 我们来讨论一下');
  room.participants.push({ ...room.participants[0], id: 'new', name: '小李' });
  await act(async () => { await client.invalidateQueries({ queryKey: ['group-chats'] }); });
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('核对执行目标'));
  expect(button('发送')).toHaveProperty('disabled', true);
  expect(requests).toHaveLength(0);
});

it('preserves failed drafts and reuses the request ID only on an explicit retry', async () => {
  const { requests } = setup({ failure: true }); const user = userEvent.setup();
  await user.type(await screen.findByLabelText('聊天消息'), '@codex 继续'); await user.click(button('发送'));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '执行提交状态待核对');
  expect(requests).toHaveLength(1); expect(screen.getByLabelText('聊天消息')).toHaveProperty('value', '@codex 继续');
  await user.click(button('发送'));
  await waitFor(() => expect(requests).toHaveLength(2)); expect(requests[1]).toEqual(requests[0]);
});

it('keeps a draft after a transient refresh failure but hides cached messages when access is revoked', async () => {
  const { fetchMock, client } = setup(); const user = userEvent.setup();
  await user.type(await screen.findByLabelText('聊天消息'), '@codex 核对变更');
  async function refresh(status: number) {
    fetchMock.mockResolvedValueOnce(Response.json({ message: '无法刷新' }, { status }));
    await act(async () => { await client.invalidateQueries({ queryKey: ['group-chats', 'team-1', roomId] }); });
  }
  await refresh(503);
  expect(await screen.findByText('无法刷新')).toBeTruthy();
  expect(screen.getByLabelText('聊天消息')).toHaveProperty('value', '@codex 核对变更');
  await refresh(403);
  await waitFor(() => expect(screen.queryByLabelText('聊天消息')).toBeNull());
  expect(screen.queryByText('如何改进架构？')).toBeNull();
});

it('blocks further tasks during execution while allowing human messages and stopping by round ID', async () => {
  const { requests } = setup({ running: true }); const user = userEvent.setup();
  const input = await screen.findByLabelText('聊天消息');
  await user.type(input, '@codex 新任务');
  expect(button('发送')).toHaveProperty('disabled', true);
  await user.clear(input); await user.type(input, '补充背景');
  await user.click(button('发送'));
  await waitFor(() => expect(requests[0].body.participantIds).toEqual([]));
  await user.click(button('停止执行'));
  await waitFor(() => expect(requests[1]).toEqual({ path: `${path}/stop`, body: { revision: 1, roundId: 'round-1' } }));
});

it('viewers read group history without write controls or target discovery', async () => {
  const { fetchMock } = setup({ viewer: true });
  expect(await screen.findByText('如何改进架构？')).toBeTruthy();
  for (const name of ['新增聊天室', '添加 Agent', '发送']) expect(screen.queryByRole('button', { name })).toBeNull();
  expect(screen.queryByLabelText('聊天消息')).toBeNull();
  expect(fetchMock.mock.calls.some(([url]) => url === '/api/task-center/codex')).toBe(false);
});

async function openAgent(options: Parameters<typeof setup>[0] = {}) {
  const result = setup(options); const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: '添加 Agent' }));
  const target = await screen.findByLabelText('执行目标');
  expect(screen.getByRole('option', { name: '研发设备 · DeepSeek Harness · /repo' })).toHaveProperty('value', JSON.stringify([options.local ? 'local' : 'remote', 'acp:deepseekharness']));
  await user.selectOptions(target, JSON.stringify([options.local ? 'local' : 'remote', 'codex']));
  return { ...result, user, target };
}

it('adds one Agent with a confirmed remote directory grant and optional responsibility', async () => {
  const { requests, user } = await openAgent({ pendingDirectory: true });
  expect(screen.getByLabelText('工作目录')).toHaveProperty('value', '/repo');
  await user.click(button('选择目录'));
  await waitFor(() => expect(screen.getByLabelText('工作目录')).toHaveProperty('value', '/selected/repo'), { timeout: 4500 });
  await user.type(screen.getByLabelText('职责（可选）'), '检查权限');
  await user.click(button('加入聊天室'));
  expect(await screen.findByRole('button', { name: '@Codex' })).toBeTruthy();
  expect(requests[1]).toMatchObject({ path: `${path}/participants`, body: { revision: 1, requestId: expect.stringMatching(/^[a-f0-9-]{36}$/), participant: {
    name: 'Codex', deviceId: 'remote', projectId: 'codex', responsibility: '检查权限', cwd: '/selected/repo', directoryRequestId: '11111111-1111-4111-8111-111111111111'
  } } });
  expect(requests.filter(item => item.path === '/api/task-center/directory-picker')).toHaveLength(1);
});

it('resets directory grants when changing targets and editing paths', async () => {
  const { requests, user, target } = await openAgent();
  await user.click(button('选择目录'));
  await user.selectOptions(target, JSON.stringify(['remote', 'claude']));
  expect(screen.getByLabelText('工作目录')).toHaveProperty('value', '/repo');
  await user.click(button('选择目录'));
  await user.clear(screen.getByLabelText('工作目录'));
  expect(button('加入聊天室')).toHaveProperty('disabled', true);
  await user.type(screen.getByLabelText('工作目录'), '/repo/edited');
  await user.click(button('加入聊天室'));
  await waitFor(() => expect(requests[2].body.participant).toEqual({ name: 'Claude Code', responsibility: '', deviceId: 'remote', projectId: 'claude', cwd: '/repo/edited' }));
});

it.each(['cancelled', 'failed'])('keeps the previous directory when the picker is %s', async status => {
  const { requests, user } = await openAgent({ directoryStatus: status });
  await user.click(button('选择目录'));
  expect(await screen.findByText(status === 'cancelled' ? '已取消选择目录' : '设备选择失败')).toBeTruthy();
  expect(screen.getByLabelText('工作目录')).toHaveProperty('value', '/repo');
  expect(requests).toHaveLength(1);
});

it('uses the local native picker and can restore the default directory', async () => {
  const { user } = await openAgent({ local: true });
  await user.click(button('选择目录'));
  await waitFor(() => expect(screen.getByLabelText('工作目录')).toHaveProperty('value', '/selected/repo'));
  await user.click(button('使用默认目录'));
  expect(screen.getByLabelText('工作目录')).toHaveProperty('value', '/repo');
});

it('cancels a pending directory selection without applying a late result to a new form', async () => {
  const { user, requests } = await openAgent({ pendingDirectory: true });
  await user.click(button('选择目录'));
  expect(await screen.findByText('请在目标设备选择并确认工作目录。')).toBeTruthy();
  expect(button('加入聊天室')).toHaveProperty('disabled', true);
  await user.click(button('取消'));
  expect(screen.queryByLabelText('执行目标')).toBeNull();
  await user.click(button('添加 Agent'));
  await user.selectOptions(await screen.findByLabelText('执行目标'), JSON.stringify(['remote', 'codex']));
  expect(screen.getByLabelText('工作目录')).toHaveProperty('value', '/repo');
  expect(requests).toHaveLength(1);
});

it.each([['Codex', false], ['Claude Code', true]] as const)('explains %s authentication failures and blocks further tasks until verified', async (engine, claudeFirst) => {
  const { requests } = setup({ authentication: true, claudeFirst }); const user = userEvent.setup();
  expect(await screen.findByText(new RegExp(`目标设备上的 ${engine} 需要认证`))).toBeTruthy();
  if (claudeFirst) expect(screen.getByText('Agent 1（Claude Code）', { exact: true })).toBeTruthy();
  await user.type(screen.getByLabelText('聊天消息'), '@claude 请执行');
  expect(button('发送')).toHaveProperty('disabled', true);
  expect(button('查看执行')).toBeTruthy();
  expect(requests).toHaveLength(0);
});
