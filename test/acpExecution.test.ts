import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createCodexExecution } from '../src/codexExecution.js';
import { syncDeviceOnce } from '../src/deviceConnector.js';
import { RemoteCodexWorker } from '../src/remoteCodexWorker.js';
import { createTaskCenter } from '../src/taskCenter.js';
import type { TaskCenterData } from '../shared/taskTypes.js';

test('Pi and DeepSeek Harness dispatch once to the selected local or remote ACP adapter', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-execution-'));
  const fixture = fileURLToPath(new URL('./fixtures/conversation-agent.mjs', import.meta.url));
  const log = (agent: string) => path.join(root, agent + '.jsonl');
  const args = (agent: string) => JSON.stringify([fixture, '--record-prompts', log(agent)]);
  const environment = {
    PATH: root, CODEX_EXECUTABLE: path.join(root, 'missing-codex'), ACP_CODEX_ENABLED: 'false', ACP_CLAUDE_ENABLED: 'false',
    ACP_PI_EXECUTABLE: process.execPath, ACP_PI_ARGS: args('pi'),
    ACP_DEEPSEEKHARNESS_EXECUTABLE: process.execPath, ACP_DEEPSEEKHARNESS_ARGS: args('deepseekharness')
  };
  const data: TaskCenterData = { devices: [], tasks: [], sessions: [], executions: [], handoffs: [] };
  const database: Parameters<typeof createTaskCenter>[0]['database'] = {
    readTaskCenter: () => structuredClone(data),
    mutateTaskCenter: (_, update) => update(data),
    stageRemoteSessionHistory: () => assert.fail('unexpected history upload'),
    setRemoteSessionHistory: () => assert.fail('unexpected history sync')
  };
  const history = { catalog: async () => ({ providers: [{ id: 'codex' }], sessions: [] }) };
  const owner = { id: 'owner' }, tenantId = 'default', deviceId = 'remote';
  const center = createTaskCenter({ database, tenantId, history });
  const service = createCodexExecution({ database, tenantId, environment, workspace: () => root });
  const worker = new RemoteCodexWorker({
    environment, deviceId, workspace: root, directory: path.join(root, 'journal'),
    request: (method, body) => method === 'GET' ? center.snapshot() : service.action(body as Parameters<typeof service.action>[0], owner)
  });
  t.after(async () => { worker.close(); service.close(); await rm(root, { recursive: true, force: true }); });

  await syncDeviceOnce({
    deviceId, name: '开发机', outputDir: path.join(root, 'inbox'), history, codexProjects: await worker.projects(), resumeCodex: true,
    request: (method, body) => method === 'GET' ? center.snapshot() : center.command(body, owner)
  });
  assert.deepEqual(data.devices[0].agents.toSorted(), ['codex', 'deepseekharness', 'pi']);
  const { projects } = await service.targets();
  const agents = [['pi', 'Pi'], ['deepseekharness', 'DeepSeek Harness']];
  for (const device of ['local', 'remote']) {
    const targets = projects.filter(project => project.deviceId === device);
    assert.equal(targets.length, agents.length);
    for (const [agent, name] of agents) {
      const project = targets.find(item => item.agent === agent);
      assert.ok(project);
      assert.equal(project.id, 'acp:' + agent);
      assert.equal(project.name, name);
      assert.equal(project.protocol, 'acp');
      const task = await center.command({ action: 'create', content: device + '/' + agent }, owner);
      const input = { taskId: task.taskId, revision: task.revision, deviceId: device, projectId: project.id };
      const { executionId } = await service.execute(input, owner);
      assert.equal(data.executions.find(job => job.id === executionId)?.agentLabel, name);
      await assert.rejects(service.execute(input, owner), { statusCode: 409 });
      if (device === 'remote') await assert.rejects(service.action({ action: 'claim', executionId }, { id: 'other' }), { statusCode: 403 });
    }
  }
  await assert.rejects(worker.validateTarget({ id: 'mismatch', agent: 'pi', projectId: 'acp:deepseekharness', cwd: root }, data), /待执行项目/);
  await Promise.all([worker.sync(), worker.sync()]);
  for (let i = 0; i < 200 && data.executions.some(job => ['launching', 'running'].includes(job.status)); i++) {
    await delay(25);
    await worker.flush();
  }
  await worker.sync();
  assert.equal(data.executions.length, 4);
  for (const job of data.executions) {
    assert.equal(job.status, 'completed', job.message);
    assert.equal(job.output, '同一会话第 1 轮：' + job.prompt);
    const session = data.sessions.find(item => item.nativeId === job.sessionId);
    assert.equal(session?.agent, job.agent);
    assert.equal(session?.agentLabel, job.agentLabel);
    assert.equal(session?.deviceId, job.deviceId);
  }
  for (const [agent] of agents) {
    const prompts = (await readFile(log(agent), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(prompts.sort(), ['local/' + agent, 'remote/' + agent]);
  }
});
