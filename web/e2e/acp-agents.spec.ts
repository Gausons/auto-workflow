import { expect, test } from '@playwright/test';

test('device setup includes only the selected extra agents in either deployment command', async ({ page, request }) => {
  const registered = await request.post('/api/auth/register', { data: { username: `setup-${Date.now()}`, password: 'Test-ACP-Setup-2026' } });
  expect(registered.status()).toBe(201);
  const { token } = await registered.json() as { token: string };
  await page.goto('/devices');
  await page.evaluate(value => sessionStorage.setItem('bugflow.sessionToken', value), token);
  await page.goto('/devices');
  await page.getByRole('button', { name: '连接设备', exact: true }).click();
  await page.getByText('额外启用 Agent（可选）', { exact: true }).click();
  const choices = page.getByRole('group', { name: '额外启用的 Agent' });
  await expect(choices.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await choices.getByRole('checkbox', { name: 'Pi', exact: true }).check();
  await choices.getByRole('checkbox', { name: 'DeepSeek Harness' }).check();
  await page.getByRole('button', { name: '生成并复制部署命令' }).click();
  const command = page.getByLabel('一键部署命令');
  await expect(command).toHaveValue(/ --service --acp-agents=pi,deepseekharness$/);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('combobox', { name: '部署模式' }).selectOption('background');
  await choices.getByRole('checkbox', { name: 'Pi', exact: true }).uncheck();
  await expect(command).toHaveValue(/^npx .* --acp-agents=deepseekharness$/);
  await expect(page.getByRole('status')).toContainText('请重新复制');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a remote Pi task can hand off recorded messages to DeepSeek Harness without redispatch', async ({ page, request }) => {
  const registered = await request.post('/api/auth/register', { data: { username: `acp-${Date.now()}`, password: 'Test-ACP-Dispatch-2026' } });
  expect(registered.status()).toBe(201);
  const { token } = await registered.json() as { token: string };
  const headers = { Authorization: `Bearer ${token}` };
  const deviceId = 'acp-device', name = '测试开发机';
  const agents = ['deepseekharness', 'pi'];
  const projects = agents.map(agent => ({ agent, id: 'acp:' + agent, protocol: 'acp', name: agent, cwd: '/fixture/repo' }));
  expect((await request.post('/api/task-center', { headers, data: {
    action: 'heartbeat', deviceId, name, agents, codexProjects: projects, sessions: []
  } })).ok()).toBeTruthy();
  await page.goto('/tasks');
  await page.evaluate(value => sessionStorage.setItem('bugflow.sessionToken', value), token);
  await page.goto('/tasks/new');
  async function selectAgent(label: string) {
    await page.getByRole('button', { name: '执行位置', exact: true }).click();
    const picker = page.getByRole('group', { name: '选择执行位置' });
    await picker.getByRole('button', { name, exact: true }).hover();
    await picker.getByRole('button', { name: label, exact: true }).hover();
    await picker.getByRole('button', { name: 'repo', exact: true }).click();
  }
  await selectAgent('Pi');
  await page.getByRole('textbox', { name: '任务描述' }).fill('核对项目');
  const started = page.waitForResponse(response => response.url().endsWith('/api/task-center/execute'));
  await page.getByRole('button', { name: '创建并发送任务' }).click();
  const { executionId } = await (await started).json();
  const action = '/api/task-center/execution-action';
  const claim = await request.post(action, { headers, data: { action: 'claim', executionId } });
  expect(await claim.json()).toMatchObject({ job: { agent: 'pi', projectId: 'acp:pi' } });
  expect((await request.post(action, { headers, data: { action: 'report', executionId,
    report: { status: 'completed', sessionId: 'pi-test-session', output: '已核对项目目录' }
  } })).ok()).toBeTruthy();
  await page.goto('/tasks');
  await page.getByRole('button', { name: '继续任务', exact: true }).click();
  await expect(page.getByText('已核对项目目录', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /带上下文新开会话/ }).click();
  await selectAgent('DeepSeek Harness');
  const forked = page.waitForResponse(response => response.url().endsWith('/continue-as-new'));
  await page.getByRole('button', { name: '创建会话', exact: true }).click();
  const response = await forked;
  expect(response.ok()).toBeTruthy();
  expect(response.request().postDataJSON()).toMatchObject({ targetAgent: 'deepseekharness', projectId: 'acp:deepseekharness', message: '' });
  const snapshot = await (await request.get('/api/task-center', { headers })).json();
  expect(snapshot.executions).toHaveLength(1);
});
