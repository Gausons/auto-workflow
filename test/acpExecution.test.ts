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
import type { AgentProject, TaskCenterData } from '../shared/taskTypes.js';

function testCenter() {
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
  return { data, database, history, owner, tenantId, deviceId, center };
}

test('remote ACP catalogs fit heartbeat limits without losing defaults or shortening IDs', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { data, history, owner, deviceId, center } = testCenter();
  const choices = (count: number) => Array.from({ length: count }, (_, i) => ({
    id: String(i), name: '名'.repeat(140), description: '介'.repeat(499) + '🌟'
  }));
  const invalidModel = { id: 'm'.repeat(121), name: 'model' };
  const invalidEffort = { id: 'e'.repeat(41), name: 'effort' };
  const projects: AgentProject[] = [
    { id: 'acp:pi', name: 'Pi', agent: 'pi', protocol: 'acp', cwd: root,
      models: [invalidModel, ...choices(30), { id: 'last', name: '名'.repeat(140), reasoningEfforts: choices(11), defaultReasoningEffort: '10' }], defaultModel: 'last',
      reasoningEfforts: [invalidEffort, ...choices(11)], defaultReasoningEffort: '10' },
    { id: 'acp:deepseekharness', name: 'DeepSeek Harness', agent: 'deepseekharness', protocol: 'acp', cwd: root,
      models: [invalidModel], defaultModel: invalidModel.id, reasoningEfforts: [invalidEffort], defaultReasoningEffort: invalidEffort.id },
    { id: 'codex', name: 'Codex', agent: 'codex', cwd: root, models: [{ id: 'existing', name: 'Existing' }] }
  ];
  const original = structuredClone(projects);
  await syncDeviceOnce({
    deviceId, name: '开发机', outputDir: root, history, codexProjects: projects,
    request: async (method, body) => {
      if (method === 'GET') return center.snapshot();
      const result = await center.command(body, owner);
      const [pi, , codex] = (body as { codexProjects: AgentProject[] }).codexProjects;
      assert.equal(pi.models?.length, 30);
      assert.equal(pi.reasoningEfforts?.length, 10);
      assert.deepEqual(codex, original[2]);
      return result;
    }
  });
  assert.deepEqual(projects, original);
  const [pi, harness] = data.devices[0].codexProjects!;
  assert.equal(pi.defaultModel, 'last');
  assert.equal(pi.defaultReasoningEffort, '10');
  const selected = pi.models?.find(model => model.id === 'last');
  assert.equal(selected?.name.length, 120);
  assert.ok(selected.reasoningEfforts?.some(effort => effort.id === '10'));
  assert.equal(pi.reasoningEfforts?.find(effort => effort.id === '10')?.name.length, 80);
  assert.equal(pi.models?.[0].description, '介'.repeat(499));
  assert.deepEqual([harness.models, harness.reasoningEfforts, harness.defaultModel, harness.defaultReasoningEffort], [[], [], '', '']);
});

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
  const { data, database, history, owner, tenantId, deviceId, center } = testCenter();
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
