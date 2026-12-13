import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

// The suite shares one registration budget. Use an isolated team per case.
let ownerToken: string;
test.beforeAll(async ({ request }) => {
  const registration = await request.post('/api/auth/register', { data: { username: `launch-${Date.now()}`, password: 'Task-Startup-Test-2026' } });
  expect(registration.status()).toBe(201);
  ownerToken = (await registration.json() as { token: string }).token;
});

async function prepareTask(page: Page, request: APIRequestContext) {
  const owner = { Authorization: `Bearer ${ownerToken}` };
  const team = await request.post('/api/workspaces', { headers: owner, data: { name: '任务回归', requestId: randomUUID() } });
  expect(team.status()).toBe(201);
  const { id } = await team.json() as { id: string };
  const switched = await request.post('/api/workspaces/switch', { headers: owner, data: { tenantId: id } });
  expect(switched.status()).toBe(200);
  const { token } = await switched.json() as { token: string };
  const headers = { Authorization: `Bearer ${token}` };
  expect((await request.post('/api/task-center', { headers, data: { action: 'heartbeat', deviceId: 'fixture', name: '测试设备',
    agents: ['codex'], codexProjects: [{ id: 'project', name: 'Codex', cwd: '/fixture/repo', agent: 'codex' }], sessions: [] } })).ok()).toBeTruthy();
  const created = await request.post('/api/task-center', { headers, data: { action: 'create', title: '原有任务' } });
  expect(created.ok()).toBeTruthy();
  const { taskId, revision } = await created.json() as { taskId: string; revision: number };
  await page.goto('/tasks');
  await page.evaluate(value => sessionStorage.setItem('bugflow.sessionToken', value), token);
  return { headers, taskId, revision };
}

for (const lostReply of [false, true]) test(`task details show a ${lostReply ? 'lost' : 'rejected'} launch response without resubmission`, async ({ page, request }) => {
  const { headers } = await prepareTask(page, request);
  let launches = 0;
  await page.route('**/api/task-center/execute', async route => {
    launches++;
    if (!lostReply) return route.fulfill({ status: 409, json: { message: '设备已变更' } });
    // The fixture has no worker. Commit a queued run, then lose only the reply to the browser.
    expect((await route.fetch()).status()).toBe(202);
    await route.abort('connectionreset');
  });
  await page.goto('/tasks/new');
  await expect(page.getByRole('button', { name: '执行位置', exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: '任务描述' }).fill('验证启动提示');
  await page.getByRole('button', { name: '创建并发送任务' }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  const detail = page.getByRole('region', { name: '任务详情' });
  await expect(detail.getByRole('heading', { name: '验证启动提示' })).toBeVisible();
  await expect(detail.getByRole('alert')).toContainText(lostReply ? /待核对.*避免重复发送/ : /启动失败.*设备已变更/);
  await page.getByRole('button', { name: /原有任务/ }).click();
  await expect(detail.getByRole('alert')).toHaveCount(0);
  const data = await (await request.get('/api/task-center', { headers })).json();
  expect(data.tasks).toHaveLength(2);
  expect(data.executions).toHaveLength(lostReply ? 1 : 0);
  expect(launches).toBe(1);
});

test('confirming a failed release preserves the completed turn without dispatching a new one', async ({ page, request }) => {
  const { headers, taskId, revision } = await prepareTask(page, request);
  const started = await request.post('/api/task-center/execute', { headers, data: { taskId, revision, deviceId: 'fixture', projectId: 'project' } });
  expect(started.status()).toBe(202);
  const { executionId } = await started.json() as { executionId: string };
  const action = '/api/task-center/execution-action';
  expect((await request.post(action, { headers, data: { action: 'claim', executionId } })).ok()).toBeTruthy();
  const report = { status: 'completed', output: '已完成本轮检查', releaseStatus: 'failed', threadId: randomUUID() };
  expect((await request.post(action, { headers, data: { action: 'report', executionId, report } })).ok()).toBeTruthy();
  const writes: string[] = [];
  page.on('request', req => { if (req.method() === 'POST' && req.url().includes('/api/task-center')) writes.push(new URL(req.url()).pathname); });
  await page.reload();
  await page.getByRole('button', { name: '人工确认连接已释放' }).click();
  await expect(page.getByRole('button', { name: '继续任务' })).toHaveCount(0);
  const dialog = page.getByRole('dialog', { name: '人工核对连接释放' });
  await expect(dialog).toContainText(report.threadId);
  await dialog.getByLabel('核对依据').fill('已检查原设备连接已释放');
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: '确认连接已释放' }).click();
  await expect(page.getByRole('button', { name: '继续任务' })).toBeVisible();
  expect(writes).toEqual(['/api/task-center/resolve-unknown']);
  const data = await (await request.get('/api/task-center', { headers })).json();
  expect(data.executions).toEqual([expect.objectContaining({ id: executionId, ...report, releaseStatus: 'released' })]);
});

test('live task reorder and concurrent edits keep the draft bound to the original revision', async ({ page, request }) => {
  const { headers, taskId, revision } = await prepareTask(page, request);
  await page.reload();
  await page.getByRole('button', { name: '编辑任务' }).click();
  const draft = page.getByLabel('任务内容 · Markdown');
  await draft.fill('我还在编辑');
  expect((await request.post('/api/task-center', { headers, data: { action: 'create', title: '新任务排在前面' } })).ok()).toBeTruthy();
  await expect(page.getByRole('button', { name: /新任务排在前面/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: '原有任务' })).toBeVisible();
  expect((await request.post('/api/task-center', { headers, data: { action: 'update', taskId, revision, status: 'ready', content: '其他成员已修改' } })).ok()).toBeTruthy();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('任务已在其他位置更新');
  await expect(draft).toHaveValue('我还在编辑');
  await expect(page.getByRole('button', { name: '保存任务' })).toBeDisabled();
});
