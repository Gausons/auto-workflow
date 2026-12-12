import { expect, test } from '@playwright/test';
import type { GroupChatRoom } from '../../shared/groupChatTypes.js';
import type { Execution } from '../../shared/taskTypes.js';

test('team members open a copied chat link, talk freely and run tasks only with mentioned Agents', async ({ page, request, context }, testInfo) => {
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
      action: 'heartbeat', deviceId, name, agents: [agent], sessions: [],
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
  expect((await detail()).messages.map(message => message.role)).toEqual(['user', 'user']);
  await composer.fill('@方案设计师 @安全评审员 请编写并检查发布清单');
  await send.click();
  const stop = page.getByRole('button', { name: '停止执行', exact: true });
  await expect(stop).toBeVisible();
  await expect(composer).toBeEnabled();
  await composer.fill('@安全评审员 请再次检查');
  await expect(send).toBeDisabled();
  await composer.clear();
  for (const [index, output] of ['建议先灰度发布并准备回滚方案。', '同意灰度，发布前补充权限隔离检查。'].entries()) {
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
    if (!index) expect(job.directoryRequestId).toBe(directoryRequestId);
    if (index) expect(job.prompt).toContain('建议先灰度发布并准备回滚方案。');
    const reported = await request.post('/api/task-center/execution-action', { headers: deviceHeaders, data: { action: 'report', executionId, report: { status: 'completed', output, message: '测试 Agent 回复完成', sessionId: `group-chat-fixture-${index}` } } });
    expect(reported.ok()).toBeTruthy();
    await expect(log).toContainText(output);
  }
  await expect(stop).toBeHidden();
  await expect(page.getByLabel('完成通知').getByRole('button', { name: /关闭完成通知/ })).toHaveCount(0);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1100 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.screenshot({ path: testInfo.outputPath(`group-chat-${width}.png`), fullPage: true });
  }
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
  await reviewer.click();
  await expect(composer).toHaveValue(/@安全评审员/);
  await composer.fill(`${await composer.inputValue()} 请核对回滚步骤`);
  await send.click();
  await expect(stop).toBeVisible();
  const current = await detail();
  expect(current.messages.filter(message => message.roundId === current.round?.id && message.role === 'agent').map(message => message.authorName)).toEqual(['安全评审员']);
  await expect.poll(() => log.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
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
