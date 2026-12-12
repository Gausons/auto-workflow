import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { GroupChatRoom } from '../../shared/groupChatTypes.js';
import type { Execution } from '../../shared/taskTypes.js';

function longReply(title: string, summary: string) {
  return [
    `### ${title}`, '', summary, '',
    '- **灰度范围** 限定为测试环境',
    '- 核对 `release.json` 和 [发布说明](https://example.com/release)', '',
    '参考 [发布手册](./docs/release.md)', '',
    '```json', '{"rollout": 10}', '```', '',
    '| 模块 | 环境 | 检查项 | 负责人 | 验收条件 |',
    '| --- | --- | --- | --- | --- |',
    ...Array.from({ length: 24 }, (_, i) => `| 服务 ${i + 1} | 测试 | 权限隔离 | 研发组 | 回滚验证通过 |`)
  ].join('\n');
}

test('team members share files, read long Markdown replies and run tasks only with mentioned Agents', async ({ page, request, context }, testInfo) => {
  test.setTimeout(60_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const owner = await request.post('/api/auth/register', { data: { username: `group-chat-${Date.now()}`, password: 'Group-Chat-E2E-Password-2026' } });
  expect(owner.status()).toBe(201);
  const account = await owner.json() as { token: string };
  const team = await request.post('/api/workspaces', { headers: { Authorization: `Bearer ${account.token}` }, data: { name: 'Agent 协作团队', requestId: crypto.randomUUID() } });
  const { id: teamId } = await team.json() as { id: string };
  const switched = await request.post('/api/workspaces/switch', { headers: { Authorization: `Bearer ${account.token}` }, data: { tenantId: teamId } });
  const { token } = await switched.json() as { token: string };
  const headers = { Authorization: `Bearer ${token}` };
  const deviceHeaders = { Authorization: `Bearer ${account.token}` };
  const devices = [
    { deviceId: 'chat-fixture', name: '测试研发设备', agent: 'codex' },
    { deviceId: 'review-fixture', name: '测试评审设备', agent: 'claude' }
  ];
  for (const { deviceId, name, agent } of devices) {
    const heartbeat = await request.post('/api/task-center', { headers: deviceHeaders, data: {
      action: 'heartbeat', deviceId, name, agents: [agent], capabilities: { taskAttachments: true }, sessions: [],
      codexProjects: [{ id: agent, name: `${agent} 项目`, agent, protocol: 'acp', cwd: '/fixture/repo' }]
    } });
    expect(heartbeat.ok()).toBeTruthy();
  }
  const existingDevice = { action: 'heartbeat', deviceId: 'existing-team-device', name: '已连接的设备', agents: [], sessions: [] };
  for (const auth of [deviceHeaders, headers]) {
    expect((await request.post('/api/task-center', { headers: auth, data: existingDevice })).ok()).toBeTruthy();
  }
  await page.goto('/devices'); await page.evaluate(value => sessionStorage.setItem('bugflow.sessionToken', value), token); await page.reload();
  await page.getByRole('button', { name: '添加我的设备', exact: true }).click();
  await expect(page.getByRole('listitem').filter({ hasText: existingDevice.name })).toContainText('已直接连接到团队');
  for (const { name } of devices) {
    await page.getByRole('button', { name: `添加 ${name}`, exact: true }).click();
    await expect(page.getByRole('article', { name })).toBeVisible();
  }
  await page.getByRole('link', { name: '协作空间', exact: true }).click();
  await page.getByRole('button', { name: '群组聊天室', exact: true }).click();
  const createRoom = async () => {
    const created = page.waitForResponse(response => response.url().endsWith('/api/workspaces/chats') && response.request().method() === 'POST');
    await page.getByRole('button', { name: /新增聊天室/ }).click();
    const { id } = await (await created).json() as { id: string };
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(id);
    const link = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    expect(link.origin).toBe(new URL(page.url()).origin);
    expect(link.pathname).toBe('/space');
    expect(Object.fromEntries(link.searchParams)).toEqual({ view: 'chats', room: id, workspace: teamId });
    expect(link.hash).toBe('');
    return { id, link: link.href };
  };
  const { id: roomId, link } = await createRoom();
  const detail = async () => (await (await request.get(`/api/workspaces/chats/${roomId}`, { headers })).json() as { room: GroupChatRoom }).room;
  await expect(page.getByRole('heading', { name: '聊天室 1', exact: true })).toBeVisible();
  const composer = page.getByLabel('聊天消息', { exact: true });
  const send = page.getByRole('button', { name: '发送', exact: true });
  const log = page.getByRole('log', { name: '聊天记录' });
  const opening = '今天先确认灰度发布的范围。';
  await composer.fill(opening);
  await send.click();
  await expect(log).toContainText(opening);
  expect(await detail()).toMatchObject({ participants: [], messages: [{ role: 'user', text: opening }] });

  const sharedFile = { name: '原始记录.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 255, 128, 13, 10]) };
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '添加文件', exact: true }).click();
  await (await chooser).setFiles([sharedFile, { name: '草稿.txt', mimeType: 'text/plain', buffer: Buffer.from('不发送') }]);
  await page.getByRole('button', { name: '移除 草稿.txt', exact: true }).click();
  await expect(composer).toHaveValue('');
  await send.click();
  const downloadFile = log.getByRole('button', { name: `下载 ${sharedFile.name}`, exact: true });
  await expect(downloadFile).toBeVisible();
  expect((await detail()).messages.at(-1)).toMatchObject({ role: 'user', text: '', attachments: [{ name: sharedFile.name }] });
  await expect(send).toBeDisabled();

  const addAgent = page.getByRole('button', { name: '添加 Agent', exact: true });
  const join = page.getByRole('button', { name: '加入聊天室', exact: true });
  const cwd = page.getByLabel('工作目录', { exact: true });
  await addAgent.click();
  await page.getByLabel('执行目标').selectOption(JSON.stringify(['chat-fixture', 'codex']));
  await page.getByLabel('显示名称').fill('方案设计师');
  await expect(cwd).toHaveValue('/fixture/repo');
  const directoryResponse = page.waitForResponse(response => response.url().endsWith('/api/task-center/directory-picker') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '选择目录', exact: true }).click();
  const { requestId: directoryRequestId } = await (await directoryResponse).json() as { requestId: string };
  expect((await request.post('/api/task-center/directory-action', { headers: deviceHeaders, data: { action: 'claim', requestId: directoryRequestId } })).ok()).toBeTruthy();
  expect((await request.post('/api/task-center/directory-action', { headers: deviceHeaders, data: { action: 'report', requestId: directoryRequestId, cwd: '/fixture/selected-project' } })).ok()).toBeTruthy();
  await expect(cwd).toHaveValue('/fixture/selected-project');
  await join.click();
  const designer = page.getByRole('button', { name: '@方案设计师', exact: true });
  const reviewer = page.getByRole('button', { name: '@安全评审员', exact: true });
  await expect(designer).toBeVisible();
  await addAgent.click();
  await page.getByLabel('执行目标').selectOption(JSON.stringify(['review-fixture', 'claude']));
  await page.getByLabel('显示名称').fill('安全评审员');
  await cwd.fill('/fixture/repo/review');
  await page.getByLabel('职责（可选）').fill('检查权限与隔离');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1100 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.screenshot({ path: testInfo.outputPath(`group-chat-create-${width}.png`), fullPage: true });
  }
  await join.click();
  await expect(reviewer).toBeVisible();
  await expect(composer).toHaveValue('');
  await composer.fill('先在测试环境验证。');
  await send.click();
  await expect(log).toContainText('先在测试环境验证。');
  expect((await detail()).messages.map(message => message.role)).toEqual(['user', 'user', 'user']);
  const taskFile = { name: '发布清单.md', mimeType: 'text/markdown', buffer: Buffer.from('检查目标设备的权限配置') };
  await page.getByLabel('聊天附件', { exact: true }).setInputFiles(taskFile);
  await expect(page.getByRole('button', { name: `移除 ${taskFile.name}`, exact: true })).toBeVisible();
  await composer.fill('@方案设计师 @安全评审员 请编写并检查发布清单');
  await send.click();
  const stop = page.getByRole('button', { name: '停止执行', exact: true });
  await expect(stop).toBeVisible();
  await expect(log.getByRole('button', { name: `下载 ${taskFile.name}`, exact: true })).toBeVisible();
  await expect(composer).toBeEnabled();
  await composer.fill('@安全评审员 请再次检查');
  await expect(send).toBeDisabled();
  await composer.clear();
  const replies = [
    { width: 390, title: '发布方案', summary: '建议先灰度发布并准备回滚方案。' },
    { width: 1440, title: '安全评审', summary: '同意灰度，发布前补充权限隔离检查。' }
  ];
  const bottomGap = () => log.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight);
  for (const [index, { width, title, summary }] of replies.entries()) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 778 });
    let executionId = '';
    await expect.poll(async () => { executionId = (await detail()).messages.filter(message => message.role === 'agent')[index]?.executionId || ''; return Boolean(executionId); }).toBe(true);
    const claimed = await request.post('/api/task-center/execution-action', { headers: deviceHeaders, data: { action: 'claim', executionId } });
    expect(claimed.ok()).toBeTruthy();
    const job = (await claimed.json() as { job: Execution }).job;
    expect(job.deviceId).toBe(devices[index].deviceId);
    expect(job.agent).toBe(index ? 'claude' : 'codex');
    expect(job.cwd).toBe(index ? '/fixture/repo/review' : '/fixture/selected-project');
    expect(job.prompt).toContain(opening);
    expect(job.prompt).toContain('请编写并检查发布清单');
    expect(job.attachments).toMatchObject([{ name: taskFile.name, size: taskFile.buffer.length }]);
    const files = await request.post('/api/task-center/execution-action', { headers: deviceHeaders, data: { action: 'attachments', executionId } });
    expect(files.ok()).toBeTruthy();
    expect(await files.json()).toEqual({ files: [{ name: taskFile.name, data: taskFile.buffer.toString('base64') }] });
    if (!index) expect(job.directoryRequestId).toBe(directoryRequestId);
    if (index) expect(job.prompt).toContain('建议先灰度发布并准备回滚方案。');
    const output = longReply(title, summary);
    const reported = await request.post('/api/task-center/execution-action', { headers: deviceHeaders, data: { action: 'report', executionId, report: { status: 'completed', output, message: '测试 Agent 回复完成', sessionId: `group-chat-fixture-${index}` } } });
    expect(reported.ok()).toBeTruthy();
    const heading = log.getByRole('heading', { name: title, exact: true });
    const reply = log.getByRole('article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    await expect(heading).toBeVisible();
    await expect(reply).toContainText(summary);
    await expect(reply.getByRole('listitem')).toHaveCount(2);
    await expect(reply.locator('li strong')).toHaveText('灰度范围');
    await expect(reply.locator('li code')).toHaveText('release.json');
    await expect(reply.locator('p code')).toHaveText('./docs/release.md');
    await expect(reply.getByRole('link')).toHaveCount(1);
    await expect(reply.locator('pre code')).toHaveText('{"rollout": 10}');
    await expect(reply.getByRole('link', { name: '发布说明' })).toHaveAttribute('href', 'https://example.com/release');
    await expect(reply.getByRole('table').getByRole('row')).toHaveCount(25);
    // A rendered heading can still be clipped above the scrollable conversation.
    await expect.poll(() => heading.evaluate(element => {
      const viewport = element.closest('[role="log"]')!.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
    })).toBe(true);
    expect(await log.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThan(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.screenshot({ path: testInfo.outputPath(`group-chat-${width}.png`), fullPage: true });
    const jump = page.getByRole('button', { name: '回到底部', exact: true });
    expect(await jump.evaluate(element => element.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
      await log.evaluate(element => element.getBoundingClientRect().top)
    );
    await jump.click();
    await expect.poll(bottomGap).toBeLessThan(2);
  }
  await expect(stop).toBeHidden();
  await expect(page.getByLabel('完成通知').getByRole('button', { name: /关闭完成通知/ })).toHaveCount(0);
  const second = await createRoom();
  expect(second.id).not.toBe(roomId);
  // A link opened from the member's personal space should preserve the intended
  // room across a full workspace switch and never select a different room.
  await page.evaluate(value => sessionStorage.setItem('bugflow.sessionToken', value), account.token);
  await page.goto(second.link);
  await page.getByRole('button', { name: '切换并进入聊天室' }).click();
  await expect(page.getByRole('heading', { name: '聊天室 2', exact: true })).toBeVisible();
  await expect(page).toHaveURL(second.link);
  await expect(log).not.toContainText(opening);
  await page.goto(link);
  await expect(designer).toHaveAttribute('title', /\/fixture\/selected-project/);
  await expect(log).toContainText('同意灰度，发布前补充权限隔离检查。');
  const attachment = page.waitForResponse(response => response.request().method() === 'GET'
    && new URL(response.url()).pathname.startsWith(`/api/workspaces/chats/${roomId}/attachments/`));
  const downloading = page.waitForEvent('download');
  await downloadFile.click();
  expect(await (await attachment).json()).toMatchObject({ name: sharedFile.name, data: sharedFile.buffer.toString('base64') });
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(sharedFile.name);
  expect(await readFile(await download.path())).toEqual(sharedFile.buffer);
  await reviewer.click();
  await expect(composer).toHaveValue(/@安全评审员/);
  await composer.fill(`${await composer.inputValue()} 请核对回滚步骤`);
  await send.click();
  await expect(stop).toBeVisible();
  const current = await detail();
  expect(current.messages.filter(message => message.roundId === current.round?.id && message.role === 'agent').map(message => message.authorName)).toEqual(['安全评审员']);
  await expect.poll(bottomGap).toBeLessThan(2);
  const stopped = page.waitForResponse(response => response.url().endsWith(`/api/workspaces/chats/${roomId}/stop`) && response.request().method() === 'POST');
  await stop.click();
  const stopResponse = await stopped;
  expect(stopResponse.ok(), await stopResponse.text()).toBeTruthy();
  await expect(composer).toBeEnabled();
  await expect.poll(async () => (await detail()).round?.status).toBe('stopped');
  await page.getByRole('button', { name: '查看执行' }).first().click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByRole('heading', { name: '聊天室 1 · 方案设计师', exact: true, level: 2 })).toBeVisible();
});
