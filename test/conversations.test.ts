import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, rawDatabase } from '../scripts/testing/database.js';
import { createAgentHistory } from '../src/agentHistory/index.js';
import { createSessionDelivery } from '../src/sessionDelivery/index.js';
import { createConversations } from '../src/conversations.js';
import { createCodexExecution } from '../src/codexExecution.js';
import { resolveUnknownExecution } from '../src/executionResolution.js';
import { createTaskCenter } from '../src/taskCenter.js';
import { createHistoryImages } from '../src/historyImages.js';
import { RemoteCodexWorker } from '../src/remoteCodexWorker.js';
import { detachSnapshot, restoreDetachedSnapshot } from '@auto-workflow/context-engine/detached-bundle';
import { contextPrompt, freezeContext, readContext } from '../src/contextCompiler.js';
import { permissionForRoute } from '../src/rbac.js';
import { syncDeviceOnce } from '../src/deviceConnector.js';
import { contextEntryText } from '../shared/contextContent.js';
import { applyTaskCenterDelta } from '../shared/taskCenterSync.js';
type ExecutionOptions = Parameters<typeof createCodexExecution>[0];
type Update = Parameters<NonNullable<ExecutionOptions['runnerFactory']>>[0];
type RunnerJob = Parameters<Update>[0];
const line = (row: unknown) => JSON.stringify(row) + '\n';
const message = (text: string, role = 'user') => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } });
async function linkedContext(markdownPath: string, exported = false) {
  const guide = await readFile(markdownPath, 'utf8');
  const filename = /\]\((full-[a-f0-9-]+-v2\.md)\)/.exec(guide)?.[1];
  assert.ok(filename, 'reading guide links to complete evidence');
  return readFile(path.join(path.dirname(markdownPath), exported ? filename.replace(/^full-/, 'export-') : filename), 'utf8');
}
async function fixture(t: TestContext, agents = ['codex', 'claude']) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'conversation-'));
  const records = path.join(root, 'records'); await mkdir(records);
  const file = path.join(records, 'session.jsonl');
  await writeFile(file, line({ type: 'session_meta', payload: { id: 'source-native', cwd: root } }) + line(message('保持原接口兼容')) + line(message('先定位问题，再补充测试', 'assistant')));
  const environment = { IDE_HISTORY_CODEX_DIR: records, IDE_HISTORY_CLAUDE_DIR: path.join(root, 'absent'), SECRET: 'secret-for-context-test' };
  const database = openDatabase(path.join(root, 'data.database-key')); database.createTenant({ id: 'default', token: 'x'.repeat(32) }); database.createTenant({ id: 'other', token: 'y'.repeat(32) });
  const history = createAgentHistory({ environment, workspace: () => root });
  const delivery = createSessionDelivery({ history, environment });
  const source = (await history.catalog()).sessions[0]!.id;
  let update: Update = () => {}; const launched: RunnerJob[] = [];
  const execution = createCodexExecution({ database, tenantId: 'default', workspace: () => root, history, runnerFactory: notify => {
    update = notify;
    return { projects: async () => agents.map(agent => ({ id: agent, agent, protocol: 'acp' as const, cwd: root, models: [{ id: 'test-model', name: 'Test Model', reasoningEfforts: [{ id: 'low', name: '低' }] }] })), start: async job => { launched.push(job); update({ ...job, status: 'running', sessionId: job.resumeSessionId || randomUUID() }); }, close() {} };
  } });
  const options = { database, tenantId: 'default', history, delivery, execution, environment, contextRoot: path.join(root, 'context') };
  const service = createConversations(options);
  t.after(async () => { execution.close(); database.close(); await rm(root, { recursive: true, force: true }); });
  const finish = (output = '已补充测试，全部通过') => { const job = database.readTaskCenter('default').executions.at(-1); assert.ok(job); update({ ...job, status: 'completed', output }); };
  return { root, file, database, history, delivery, source, execution, options, service, launched, finish };
}

test('parallel context compilation can reuse the same image and snapshot files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'parallel-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const snapshot = freezeContext([{ role: 'user', source: 'source', text: JSON.stringify([
    { type: 'input_image', image_url: 'data:image/png;base64,' + png }
  ]) }], ['source']);
  const results = await Promise.all(['甲', '乙', '甲', '乙'].map(message => contextPrompt(snapshot, message, root)));
  assert.ok(results[0]?.images.length);
  assert.equal(results[0]?.markdownPath, results[2]?.markdownPath);
  assert.match(results[0]!.prompt, /甲$/);
  assert.match(results[1]!.prompt, /乙$/);
  assert.deepEqual(await readFile(results[0]!.images[0]!.path), Buffer.from(png, 'base64'));
});

test('a collaboration session continues through its assignment, while an explicit contextual fork gets a separate task', async t => {
  const f = await fixture(t);
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  const { taskId } = await center.command({ action: 'create', title: '接口分工', sessionId: f.source }, { id: 'member' });
  assert.ok(taskId);
  const collaborationId = randomUUID(), sourceRun = randomUUID();
  f.database.mutateTaskCenter('default', data => {
    const task = data.tasks.find(item => item.id === taskId)!;
    task.collaborationId = collaborationId;
    data.executions.push({
      id: sourceRun, taskId, contextVersion: 1, deviceId: 'local', cwd: f.root, title: task.title, prompt: '执行分工',
      status: 'running', createdAt: task.createdAt, updatedAt: task.updatedAt
    });
  });
  const branch = { requestId: randomUUID(), targetAgent: 'claude' };
  await assert.rejects(f.service.create(f.source, branch), /原分工执行/);
  f.database.mutateTaskCenter('default', data => { data.executions.find(job => job.id === sourceRun)!.status = 'completed'; });
  await assert.rejects(f.execution.continueHistory(f.source, { requestId: randomUUID(), message: '继续' }), /进入协作空间/);
  const fork = await f.service.create(f.source, branch);
  assert.notEqual(fork.taskId, taskId);
  assert.deepEqual(await f.service.create(f.source, branch), fork);
  const data = f.database.readTaskCenter('default');
  const assignment = data.tasks.find(task => task.id === taskId)!;
  const ordinary = data.tasks.find(task => task.id === fork.taskId)!;
  assert.deepEqual(assignment.sessionIds, [f.source]);
  assert.equal(ordinary.parentTaskId, taskId);
  assert.equal(ordinary.collaborationId, undefined);
  assert.deepEqual(ordinary.sessionIds, [fork.sessionId]);
  assert.equal(data.sessions.find(session => session.id === fork.sessionId)?.sourceSessionId, f.source);
  assert.equal(f.launched.length, 0);
});

test('local Pi history shows only matching workbench messages and forks a redacted partial snapshot', async t => {
  const f = await fixture(t, ['pi', 'deepseekharness']);
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  const task = await center.command({ action: 'create', content: '检查接口' }, { id: 'owner' });
  await f.execution.execute({ ...task, projectId: 'pi' });
  f.finish('结论来自 Pi secret-for-context-test');
  const session = f.database.readTaskCenter('default').sessions[0]!;
  f.database.mutateTaskCenter('default', data => {
    data.sessions[0]!.agentLabel = '开发';
    const job = data.executions[0]!;
    for (const patch of [{ deviceId: 'other' }, { agent: 'claude' }, { sessionId: 'different' }, { conversationId: 'managed' }, { cwd: '/another-project' }]) {
      data.executions.push({ ...job, ...patch, id: randomUUID(), output: '不可串入' });
    }
  });
  const service = createConversations({ ...f.options, vectorSearch: {
    search: async () => ({ ids: [session.id], mode: 'hybrid' }), close: async () => {}
  } });
  const listed = await service.historyList(new URLSearchParams({ deviceId: 'local', agent: 'pi', q: '接口' }));
  assert.deepEqual(listed.sessions.map(item => [item.id, 'messageCount' in item && item.messageCount]), [[session.id, 2]]);
  assert.doesNotMatch(JSON.stringify(listed), /结论来自/);
  const detail = service.remoteDetail(session.id, new URLSearchParams({ turns: '1' }))!;
  assert.equal(detail.session.agentLabel, '开发');
  assert.equal(detail.session.partial, true);
  assert.equal(detail.session.canContinue, false);
  assert.equal(detail.session.recordMode, undefined);
  assert.deepEqual(detail.messages.map(item => item.role), ['user', 'assistant']);
  assert.equal(detail.messages[0].text, '检查接口');
  assert.deepEqual(service.remoteDetail(session.id, new URLSearchParams({ offset: '1' }))?.messages, detail.messages.slice(1));
  const fork = await service.create(session.id, { requestId: randomUUID(), targetAgent: 'deepseekharness' });
  assert.equal(fork.taskId, task.taskId);
  assert.equal(service.detail(fork.sessionId).inherited.partial, true);
  const inherited = JSON.stringify(service.inherited(fork.sessionId));
  assert.match(inherited, /结论来自 Pi \[redacted\]/);
  assert.doesNotMatch(inherited, /不可串入|secret-for-context-test/);
  assert.equal(f.launched.length, 1, 'opening and creating an unsent fork do not run the source again');
  const foreign = createConversations({ ...f.options, tenantId: 'other' });
  assert.equal(foreign.remoteDetail(session.id), null);
  await assert.rejects(foreign.create(session.id, { requestId: randomUUID(), targetAgent: 'pi' }), { statusCode: 404 });
});

test('remote DeepSeek Harness execution can switch Agents without requesting an unavailable native log', async t => {
  const f = await fixture(t), owner = { id: 'owner' }, nativeId = randomUUID();
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  await center.command({ action: 'heartbeat', deviceId: 'A', name: '开发机', agents: ['deepseekharness'], sessions: [],
    codexProjects: [{ id: 'dsh', name: 'DeepSeek Harness', agent: 'deepseekharness', cwd: f.root, protocol: 'acp' }] }, owner);
  const task = await center.command({ action: 'create', content: '核对实现' }, owner);
  const { executionId } = await f.execution.execute({ ...task, deviceId: 'A', projectId: 'dsh' }, owner);
  await f.execution.action({ action: 'claim', executionId }, owner);
  const report = (status: string) => f.execution.action({ action: 'report', executionId, report: { status, sessionId: nativeId, output: '远端执行回复' } }, owner);
  await report('unknown');
  const session = (await f.service.historyList(new URLSearchParams({ deviceId: 'A' }))).sessions[0]!;
  const request = { requestId: randomUUID(), targetAgent: 'claude', deviceId: 'local', cwd: f.root, message: '复查' };
  await assert.rejects(f.service.create(session.id, request), /结果待核对/);
  await report('completed');
  assert.deepEqual(f.service.remoteDetail(session.id)?.messages.map(item => item.text), ['核对实现', '远端执行回复']);
  const fork = await f.service.create(session.id, request);
  assert.deepEqual(await f.service.create(session.id, request), fork);
  assert.equal(f.launched.length, 1);
  assert.equal(f.launched[0].remoteContext, undefined);
  assert.equal(f.launched[0].contextCoverage?.partial, true);
  assert.match(await linkedContext(f.launched[0].contextMarkdownPath!), /远端执行回复/);
  f.finish();
  const sameDevice = await f.service.create(session.id, { requestId: randomUUID(), targetAgent: 'deepseekharness', message: '再看一遍' });
  const queued = f.database.readTaskCenter('default').executions.at(-1)!;
  assert.equal(queued.deviceId, 'A');
  assert.equal(queued.contextSourceDeviceId, 'local');
  assert.throws(() => f.service.transfer(sameDevice.sessionId, queued.id, 'read', { id: 'other' }, { deviceId: 'A' }), { statusCode: 403 });
  const packet = f.service.transfer(sameDevice.sessionId, queued.id, 'read', owner, { deviceId: 'A' });
  assert.match(JSON.stringify(packet), /远端执行回复/);
});

test('remote history identifies excerpts for existing records without changing transcript completeness or tenant scope', async t => {
  const f = await fixture(t);
  const excerpt = 'user: 历史问题\n\nassistant: 历史回复';
  f.database.mutateTaskCenter('default', data => data.sessions.push(
    { id: 'remote-excerpt', nativeId: 'native', deviceId: 'remote', agent: 'codex', title: '远端摘要', cwd: f.root, updatedAt: new Date().toISOString(), partial: true, excerpt },
    { id: 'remote-empty', deviceId: 'remote', agent: 'codex', title: '远端无正文', cwd: f.root, updatedAt: new Date().toISOString(), partial: true }
  ));
  const created = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude' });
  const list = await f.service.historyList();
  for (const id of ['remote-excerpt', 'remote-empty']) {
    const listed = list.sessions.find(session => session.id === id);
    assert.ok(listed && 'recordMode' in listed);
    assert.equal(listed.recordMode, 'excerpt');
    const detail = f.service.remoteDetail(id);
    assert.equal(detail?.session.recordMode, 'excerpt');
    assert.equal(detail?.session.partial, true);
    assert.equal(detail?.total, id === 'remote-excerpt' ? 1 : 0);
  }
  assert.equal(f.service.remoteDetail('remote-excerpt')?.messages[0]?.text, excerpt);
  assert.equal(f.service.remoteDetail('remote-excerpt', new URLSearchParams({ offset: '1' }))?.messages.length, 0);
  for (const id of [f.source, created.sessionId]) {
    const listed = list.sessions.find(session => session.id === id);
    assert.ok(listed);
    assert.ok(!('recordMode' in listed) || listed.recordMode === undefined);
  }
  const foreign = createConversations({ ...f.options, tenantId: 'other', history: { catalog: async () => ({ sessions: [] }) } });
  assert.equal(foreign.remoteDetail('remote-excerpt'), null);
  assert.equal((await foreign.historyList()).sessions.length, 0);
  assert.equal(f.launched.length, 0);
});

test('turn-paginated remote excerpts expose native continuation only for eligible sessions', async t => {
  const f = await fixture(t);
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  for (const excerpt of ['', 'user: 继续检查']) {
    for (const condition of ['eligible', 'sync-only', 'unmatched-directory', 'archived'] as const) {
      const nativeId = randomUUID();
      await center.command({ action: 'heartbeat', deviceId: 'remote', name: '开发机', agents: ['codex'],
        capabilities: { resumeCodex: condition !== 'sync-only' },
        codexProjects: [{ id: 'codex', name: 'Codex', agent: 'codex', cwd: condition === 'unmatched-directory' ? path.join(f.root, 'other') : f.root }],
        sessions: [{ nativeId, agent: 'codex', title: '远端摘要', cwd: f.root, excerpt, archived: condition === 'archived' }]
      }, { id: 'owner' });
      const session = f.database.readTaskCenter('default').sessions.find(item => item.nativeId === nativeId)!;
      const paged = f.service.remoteDetail(session.id, new URLSearchParams({ turns: '10' }))!;
      assert.equal(paged.session.canContinue, condition === 'eligible', `${condition}, excerpt: ${Boolean(excerpt)}`);
      assert.equal(paged.session.canContinue, f.service.remoteDetail(session.id)?.session.canContinue);
      assert.equal(paged.session.recordMode, 'excerpt');
      assert.equal(paged.session.partial, true);
      assert.equal(paged.total, excerpt ? 1 : 0);
    }
  }
  assert.equal(f.launched.length, 0, 'reading continuation capability never starts an Agent');
});

test('execution and synced native history appear once, retain task links and show the failed execution beside structured messages', async t => {
  const f = await fixture(t);
  const nativeId = randomUUID(), executionId = randomUUID(), owner = { id: 'owner' };
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  await center.command({ action: 'heartbeat', deviceId: 'remote', name: '远端', agents: ['codex', 'claude'], sessions: [
    { nativeId, agent: 'codex', title: '你好', cwd: f.root, remoteHistory: { format: 2, offset: 0, total: 1, sourcePartial: false, truncated: false, messages: [{ role: 'user', text: '你好' }] } },
    { nativeId, agent: 'claude', title: '不同 Agent 的会话', cwd: f.root }
  ] }, owner);
  const imported = f.database.readTaskCenter('default').sessions.find(item => item.nativeId === nativeId && item.agent === 'codex')!;
  const { taskId } = await center.command({ action: 'create', title: '你好' }, owner);
  assert.ok(taskId);
  const syntheticId = 'e'.repeat(64);
  f.database.mutateTaskCenter('default', data => {
    data.sessions.push({ id: syntheticId, nativeId, deviceId: 'remote', agent: 'codex', source: 'agentExecution', title: '你好', cwd: f.root, status: 'failed', excerpt: '你好\n\n模型不支持', updatedAt: new Date().toISOString() });
    data.tasks.find(item => item.id === taskId)!.sessionIds.push(syntheticId);
    data.executions.push({ id: executionId, taskId, contextVersion: 1, deviceId: 'remote', agent: 'codex', protocol: 'acp', sessionId: nativeId, title: '你好', prompt: '你好', cwd: f.root, status: 'failed', message: '当前执行通道不支持该模型', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  });
  const listed = (await f.service.historyList()).sessions.filter(item => item.sessionId === nativeId);
  assert.equal(listed.length, 2, 'one entry per Agent; execution/history aliases must collapse');
  const codex = listed.find(item => item.agent === 'codex')!;
  assert.equal(codex.id, imported.id); assert.ok('recordMode' in codex); assert.equal(codex.recordMode, 'synced'); assert.equal(codex.status, 'failed');
  const detail = f.service.remoteDetail(imported.id)!;
  assert.deepEqual(detail.messages.map(item => item.text), ['你好']);
  assert.equal(detail.session.status, 'failed'); assert.match(detail.session.executionError || '', /不支持该模型/);
  assert.equal(f.service.remoteDetail(syntheticId)?.session.id, imported.id, 'existing execution links resolve to synced messages');
  const snapshot = await center.snapshot();
  assert.deepEqual(snapshot.tasks.find(item => item.id === taskId)?.sessionIds, [syntheticId]);
  assert.equal(snapshot.sessions.find(item => item.id === syntheticId)?.historyId, imported.id);
  assert.equal(f.database.readTaskCenter('default').sessions.filter(item => item.nativeId === nativeId && item.agent === 'codex').length, 2, 'source rows and existing IDs are retained');
  assert.equal(f.launched.length, 0);
  const foreign = createConversations({ ...f.options, tenantId: 'other', history: { catalog: async () => ({ sessions: [] }) } });
  assert.equal(foreign.remoteDetail(imported.id), null);
  const before = await center.snapshot();
  f.database.mutateTaskCenter('default', data => {
    const execution = data.executions.find(item => item.id === executionId)!;
    execution.status = 'completed';
    execution.output = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', code: 'model_not_found', message: 'Model is not supported' } });
    data.tasks.find(item => item.id === taskId)!.status = 'review';
  });
  const after = await center.snapshot();
  assert.equal(after.tasks.find(item => item.id === taskId)?.status, 'error', 'old false completions are corrected without rerunning');
  assert.equal(after.executions.find(item => item.id === executionId)?.status, 'failed');
  assert.equal(f.database.readTaskCenter('default').executions.find(item => item.id === executionId)?.status, 'completed', 'read projection preserves the original execution record');
  const delta = await center.changes(before.syncVersion || 0);
  assert.equal(delta.reset, false);
  const patched = applyTaskCenterDelta(before, delta);
  assert.deepEqual(patched.tasks, after.tasks);
  assert.deepEqual([...patched.sessions].sort((a, b) => a.id.localeCompare(b.id)), [...after.sessions].sort((a, b) => a.id.localeCompare(b.id)));
  assert.match(f.service.remoteDetail(imported.id)?.session.executionError || '', /not supported/);
});

test('remote history aliases preserve task ownership, block unresolved forks and reject ambiguous owners', async t => {
  const f = await fixture(t), actor = { id: 'owner' }, nativeId = randomUUID();
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  const beat = (sync: boolean) => center.command({ action: 'heartbeat', deviceId: 'A', name: 'A', agents: ['codex', 'claude'],
    codexProjects: ['codex', 'claude'].map(agent => ({ id: agent, name: agent, agent, cwd: f.root, protocol: 'acp' })),
    sessions: sync ? [{ nativeId, agent: 'codex', title: '同步记录', cwd: f.root, excerpt: '同步摘要' }] : []
  }, actor);
  await beat(false);
  const task = await center.command({ action: 'create', content: '必须保留兼容接口' }, actor);
  const job = await f.execution.execute({ ...task, deviceId: 'A', projectId: 'codex' }, actor);
  await f.execution.action({ action: 'claim', executionId: job.executionId }, actor);
  const report = (status: 'unknown' | 'completed') => f.execution.action({
    action: 'report', executionId: job.executionId, report: { status, sessionId: nativeId }
  }, actor);
  await report('unknown');
  const synthetic = f.database.readTaskCenter('default').sessions[0]!.id;
  await beat(true);
  const imported = (await f.service.historyList()).sessions.find(item => item.sessionId === nativeId)!.id;
  assert.notEqual(imported, synthetic);
  const request = { requestId: randomUUID(), targetAgent: 'claude', message: '继续' };
  for (const id of [synthetic, imported]) await assert.rejects(f.service.create(id, request), /结果待核对/);
  assert.deepEqual(f.database.readTaskCenter('default').executions.map(item => item.status), ['unknown']);
  await report('completed');
  const fork = await f.service.create(imported, request);
  assert.equal(fork.taskId, task.taskId);
  assert.deepEqual(await f.service.create(imported, request), fork);
  assert.match(JSON.stringify(f.service.inherited(fork.sessionId)), /必须保留兼容接口/);
  const waiting = await f.service.create(synthetic, { ...request, requestId: randomUUID() });
  assert.equal(f.service.detail(waiting.sessionId).session.status, 'preparing');
  assert.deepEqual(f.database.readTaskCenter('default').executions.map(item => item.status), ['completed', 'queued']);
  // Legacy data may already associate different aliases with two tasks.
  f.database.mutateTaskCenter('default', data => data.tasks.push({ ...data.tasks[0]!, id: randomUUID(), sessionIds: [imported] }));
  await assert.rejects(f.service.create(imported, { ...request, requestId: randomUUID() }), /多个任务/);
});

test('connector history renders the same structured messages as local history and isolates preview bodies', async t => {
  const f = await fixture(t);
  const image = 'data:image/png;base64,aGVsbG8=';
  await appendFile(f.file, line({ type: 'turn_context', payload: { turn_id: 'turn-1' } }) +
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '检查图片' }, { type: 'input_image', image_url: image }] } }) +
    line({ type: 'response_item', payload: { type: 'function_call', name: 'read_file', arguments: '读取源码', call_id: 'call-1' } }) +
    line({ type: 'response_item', payload: { type: 'function_call_output', output: '源码内容', call_id: 'call-1' } }) + line(message('**完成检查**', 'assistant')));
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  const sessionIndex: Record<string, string> = {};
  const images = createHistoryImages(f.database, 'default');
  const request = async (method: string, body?: unknown, endpoint?: string) => {
    if (endpoint?.startsWith('/api/agent-sessions/')) {
      const url = new URL(endpoint, 'http://test'); return images.list(url.pathname.split('/')[3], url.searchParams);
    }
    if (endpoint === '/api/task-center/history-images') return images.upload(body as Record<string, unknown>, { id: 'owner' });
    return method === 'GET' ? center.snapshot() : center.command(body, { id: 'owner' });
  };
  const options = { request, history: f.history, deviceId: 'remote', name: '远端', outputDir: path.join(f.root, 'packets'), includeExcerpts: true, sessionIndex };
  await syncDeviceOnce(options);
  const snapshot = await center.snapshot();
  const remote = snapshot.sessions.find(session => session.deviceId === 'remote')!;
  const local = await f.history.detail(f.source);
  const detail = f.service.remoteDetail(remote.id)!;
  assert.equal(detail.session.recordMode, 'synced');
  assert.equal(detail.session.partial, false);
  assert.deepEqual(detail.messages, local.messages.map(({ images, ...message }) => ({ ...message, images: images.map(() => ({ external: true, alt: '图片单独同步，可在「会话图片」中查看。' })) })));
  const stored = images.list(remote.id, new URLSearchParams());
  assert.equal(stored.total, 1);
  assert.equal(images.read(remote.id, stored.images[0].id).dataUrl, image);
  assert.equal(remote.remoteHistory, undefined, 'global snapshots exclude structured preview bodies');
  assert.equal(detail.session.remoteHistory, undefined, 'detail session metadata excludes the unpaginated body');
  assert.equal(f.database.readTaskCenter('default').sessions.find(session => session.id === remote.id)?.remoteHistory, undefined, 'persisted task state also excludes preview bodies');
  assert.deepEqual(f.database.readRemoteSessionHistory('default', remote.id)?.messages, detail.messages);
  assert.equal(remote.messageCount, local.total);
  assert.deepEqual(remote.syncedRange, { format: 2, offset: 0, total: local.total, sourcePartial: false, truncated: false });
  const list = await f.service.historyList();
  assert.doesNotMatch(JSON.stringify(list), /data:image/);
  assert.deepEqual(f.service.remoteDetail(remote.id, new URLSearchParams({ offset: '2', limit: '2' }))?.messages, detail.messages.slice(2, 4));
  await syncDeviceOnce(options);
  assert.deepEqual(f.service.remoteDetail(remote.id)?.messages, detail.messages);
  const foreign = createConversations({ ...f.options, tenantId: 'other', history: { catalog: async () => ({ sessions: [] }) } });
  assert.equal(foreign.remoteDetail(remote.id), null);
  await assert.rejects(center.command({ action: 'heartbeat', deviceId: 'remote', name: '伪造', agents: ['codex'], sessions: [] }, { id: 'other-user' }), { statusCode: 403 });
  await syncDeviceOnce({ ...options, includeExcerpts: false });
  assert.equal(f.database.readRemoteSessionHistory('default', remote.id), null, 'disabling body sync deletes the separate preview in the same transaction');
  assert.equal(f.service.remoteDetail(remote.id)?.session.recordMode, 'excerpt');
  assert.equal(f.service.remoteDetail(remote.id)?.total, 0);
  await syncDeviceOnce(options);
  f.database.mutateTaskCenter('default', () => f.database.setRemoteSessionHistory('default', remote.id, null));
  assert.throws(() => f.service.remoteDetail(remote.id), { statusCode: 503 }, 'missing structured bodies must not silently degrade to legacy excerpts');
  assert.equal(f.launched.length, 0);
});

test('new conversation is ready without executing historical requests; first message inherits full evidence', async t => {
  const f = await fixture(t), long = 'TOOL_RESULT_'.repeat(4000);
  await appendFile(f.file, line({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'test', output: long } }) + line(message('secret-for-context-test')) + line(message('hidden-system', 'system')));
  const created = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude' });
  assert.equal(f.launched.length, 0);
  const detail = f.service.detail(created.sessionId);
  assert.equal(detail.session.agent, 'claude'); assert.equal(detail.session.cwd, await import('node:fs/promises').then(fs => fs.realpath(f.root)));
  assert.equal(detail.total, 0); assert.ok(detail.inherited.count >= 3);
  await f.service.send(created.sessionId, { requestId: randomUUID(), message: '按刚才的方案继续' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 1);
  assert.match(f.launched[0].prompt, /保持原接口兼容/);
  assert.ok(f.launched[0].prompt.length < 5000, 'first prompt includes a bounded brief, not the long tool output');
  assert.ok(f.launched[0].contextMarkdownPath);
  const handoff = await readFile(f.launched[0].contextMarkdownPath, 'utf8');
  const evidence = await readFile(path.join(f.root, 'context', `evidence-${f.launched[0].contextId}-source.json`), 'utf8');
  assert.match(handoff, /# 会话交接/); assert.match(handoff, /工具结果/); assert.ok(handoff.length <= 24000);
  assert.ok((await linkedContext(f.launched[0].contextMarkdownPath)).includes(long)); assert.ok(evidence.includes(long));
  assert.doesNotMatch(f.launched[0].prompt, /hidden-system|secret-for-context-test/);
  assert.equal(f.service.detail(created.sessionId).messages[0].text, '按刚才的方案继续');
  const brief = f.service.contextPreview(created.sessionId).brief;
  assert.ok(brief);
  assert.equal(brief.snapshotDigest, f.launched[0].contextDigest);
  assert.ok(f.launched[0].prompt.includes(JSON.stringify(brief.text)));
});

test('context preview decodes multimodal records without changing the connector snapshot or tenant boundary', async t => {
  const f = await fixture(t);
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  await appendFile(f.file, line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [
    { type: 'input_text', text: '查看这张截图' }, { type: 'input_image', image_url: image }
  ] } }));
  const created = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude' });
  const wire = f.service.inherited(created.sessionId);
  const detail = f.service.detail(created.sessionId);
  const preview = f.service.contextPreview(created.sessionId);
  assert.equal(detail.inherited.availability, 'ready');
  assert.equal(detail.inherited.sourceSessionId, f.source);
  assert.ok(detail.inherited.sourceTitle);
  assert.equal(preview.messages.find(entry => entry.text === '查看这张截图')?.images?.[0]?.dataUrl, image);
  assert.ok(preview.messages.every(entry => !entry.text?.includes('base64,') && !entry.text?.includes('input_text')));
  assert.deepEqual(f.service.inherited(created.sessionId), wire, 'preview does not mutate frozen transport records');
  assert.match(JSON.stringify(wire), /input_image|data:image/);
  assert.equal(f.service.contextPreview(created.sessionId, new URLSearchParams({ offset: '1000' })).messages.length, 0);
  for (const offset of ['-1', '1.5', 'NaN']) assert.throws(() => f.service.contextPreview(created.sessionId, new URLSearchParams({ offset })), { statusCode: 400 });
  const foreign = createConversations({ ...f.options, tenantId: 'other' });
  assert.throws(() => foreign.contextPreview(created.sessionId), { statusCode: 404 });
  assert.equal(f.launched.length, 0);
});

test('create and send are idempotent, reject reused keys, and reuse the native session on subsequent turns', async t => {
  const f = await fixture(t), input = { requestId: randomUUID(), targetAgent: 'claude', message: '继续实现' };
  const created = await f.service.create(f.source, input);
  assert.deepEqual(await f.service.create(f.source, input), created);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(f.launched.length, 1);
  await assert.rejects(f.service.create(f.source, { ...input, targetAgent: 'codex' }), { statusCode: 409 });
  await assert.rejects(f.service.send(created.sessionId, { requestId: input.requestId, message: '修改消息' }), { statusCode: 409 });
  const nativeId = f.service.detail(created.sessionId).session.nativeId;
  f.finish();
  await f.service.send(created.sessionId, { requestId: randomUUID(), message: '再检查边界条件' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched[1].resumeSessionId, nativeId);
  assert.equal(f.launched[1].prompt, '再检查边界条件');
});

test('new conversation honors the selected project, directory, model and reasoning effort', async t => {
  const f = await fixture(t);
  const created = await f.service.create(f.source, {
    requestId: randomUUID(), targetAgent: 'codex', projectId: 'codex', cwd: f.root,
    model: 'test-model', reasoningEffort: 'low', message: '使用明确选择的运行配置'
  });
  await new Promise(resolve => setImmediate(resolve));
  const session = f.service.detail(created.sessionId).session;
  assert.equal(session.projectId, 'codex');
  assert.equal(session.model, 'test-model');
  assert.equal(session.reasoningEffort, 'low');
  assert.equal(session.cwd, await import('node:fs/promises').then(fs => fs.realpath(f.root)));
  assert.equal(f.launched[0].projectId, 'codex');
  assert.equal(f.launched[0].model, 'test-model');
  assert.equal(f.launched[0].reasoningEffort, 'low');
  assert.equal(f.launched[0].userMessage, '使用明确选择的运行配置');
  await assert.rejects(f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'codex', projectId: 'claude' }), { statusCode: 400 });
});

test('switching back carries original context and new turns without nesting injected prompts', async t => {
  const f = await fixture(t);
  const a = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude', message: '继续补测试' });
  await new Promise(resolve => setImmediate(resolve)); f.finish();
  const b = await f.service.create(a.sessionId, { requestId: randomUUID(), targetAgent: 'codex', message: '检查上面的结果' });
  await new Promise(resolve => setImmediate(resolve));
  const prompt = f.launched[1].prompt;
  const handoff = await readFile(f.launched[1].contextMarkdownPath!, 'utf8');
  for (const text of ['保持原接口兼容', '继续补测试', '已补充测试，全部通过']) assert.ok(handoff.includes(text));
  assert.match(prompt, /检查上面的结果/);
  assert.match(prompt, /保持原接口兼容/);
  assert.doesNotMatch(prompt, /<inherited_context>/);
  assert.equal(a.taskId, b.taskId); assert.equal(f.database.readTaskCenter('default').tasks.length, 1);
});

test('busy source queues preparation and captures the final reply automatically', async t => {
  const f = await fixture(t);
  const a = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude', message: '修复' });
  await new Promise(resolve => setImmediate(resolve));
  const b = await f.service.create(a.sessionId, { requestId: randomUUID(), targetAgent: 'codex', message: '检查修复' });
  assert.equal(f.service.detail(b.sessionId).session.status, 'preparing');
  await f.service.preparePending(); assert.equal(f.launched.length, 1);
  f.finish('最后完成修复'); await f.service.preparePending(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2); assert.match(await readFile(f.launched[1].contextMarkdownPath!, 'utf8'), /最后完成修复/);
});

test('source completing during target discovery is recaptured before the new session starts', async t => {
  const f = await fixture(t);
  const a = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude', message: '修复' });
  await new Promise(resolve => setImmediate(resolve));
  const service = createConversations({ ...f.options, execution: { ...f.execution, targets: async () => {
    f.finish('查询目标期间完成的最终修复');
    return f.execution.targets();
  } } });
  const input = { requestId: randomUUID(), targetAgent: 'codex', message: '检查最终结果' };
  const b = await service.create(a.sessionId, input);
  assert.equal(service.detail(b.sessionId).session.status, 'preparing');
  assert.equal(f.launched.length, 1);
  assert.deepEqual(await service.create(a.sessionId, input), b);
  await service.preparePending(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  assert.match(await readFile(f.launched[1]!.contextMarkdownPath!, 'utf8'), /查询目标期间完成的最终修复/);
  await service.preparePending(); assert.equal(f.launched.length, 2);
});

test('manual interruption during discovery or context compilation never launches a stale first message', async t => {
  const f = await fixture(t);
  const owner = await f.database.createUser('default', { username: 'owner', password: randomUUID() }, { bootstrap: true });
  const original = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude', message: '原始指令' });
  const interrupt = () => {
    f.database.mutateTaskCenter('default', state => { state.executions.at(-1)!.status = 'unknown'; });
    const state = f.database.readTaskCenter('default'), job = state.executions.at(-1)!;
    resolveUnknownExecution(f.database, 'default', owner.id, {
      taskId: original.taskId, executionId: job.id, confirmedStopped: true, evidence: '已检查原始终端',
      requestId: randomUUID(), revision: state.tasks[0]!.revision, updatedAt: job.updatedAt
    });
  };
  const discovering = createConversations({ ...f.options, execution: { ...f.execution, targets: async () => {
    interrupt();
    return f.execution.targets();
  } } });
  await assert.rejects(discovering.create(original.sessionId, {
    requestId: randomUUID(), targetAgent: 'codex', message: '发现目标期间的指令'
  }), /人工核对/);
  assert.equal(f.service.list().length, 1);
  const compiling = createConversations({ ...f.options, summarize: async () => {
    await f.service.send(original.sessionId, { requestId: randomUUID(), message: '原会话的新指令' });
    interrupt();
    return { status: 'unavailable', reason: '测试未启用模型摘要' };
  } });
  await assert.rejects(compiling.create(original.sessionId, {
    requestId: randomUUID(), targetAgent: 'codex', message: '等待交接的首条消息'
  }), /未发送/);
  await f.service.preparePending();
  const pending = f.service.list().find(session => session.id !== original.sessionId)!;
  assert.equal(pending.pendingMessage, '等待交接的首条消息');
  assert.equal(pending.status, 'error');
  assert.equal(f.launched.length, 2);
  assert.deepEqual(f.database.readTaskCenter('default').executions.map(job => job.status), ['interrupted', 'interrupted']);
});

test('pending preparation retries if another source turn completes during capture', async t => {
  const f = await fixture(t);
  await f.execution.continueHistory(f.source, { requestId: randomUUID(), message: '原会话第一轮' });
  await new Promise(resolve => setImmediate(resolve));
  const created = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude', message: '读取最终结果' });
  assert.equal(f.service.detail(created.sessionId).session.status, 'preparing');
  f.finish();
  let racing = true;
  const service = createConversations({ ...f.options, delivery: { record: f.delivery.record, detail: async (id, params) => {
    const page = await f.delivery.detail(id, params);
    if (racing) {
      racing = false;
      await f.execution.continueHistory(f.source, { requestId: randomUUID(), message: '原会话新增一轮' });
      await new Promise(resolve => setImmediate(resolve));
      await appendFile(f.file, line(message('捕获期间新增的最终回复', 'assistant')));
      f.finish('捕获期间新增的最终回复');
    }
    return page;
  } } });
  await service.preparePending();
  assert.equal(service.detail(created.sessionId).session.status, 'preparing');
  assert.equal(f.launched.length, 2, 'only the two source turns have run');
  await service.preparePending(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 3);
  assert.match(await readFile(f.launched[2]!.contextMarkdownPath!, 'utf8'), /捕获期间新增的最终回复/);
});

test('frozen context survives new service instances and source edits; tenant cannot read another context', async t => {
  const f = await fixture(t);
  const created = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude' });
  await appendFile(f.file, line(message('交接后新增的消息')));
  const restarted = createConversations(f.options);
  await restarted.send(created.sessionId, { requestId: randomUUID(), message: '继续' });
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(await readFile(f.launched[0].contextMarkdownPath!, 'utf8'), /交接后新增的消息/);
  const foreign = createConversations({ ...f.options, tenantId: 'other', history: { catalog: async () => ({ sessions: [] }) } });
  assert.throws(() => foreign.detail(created.sessionId), { statusCode: 404 });
  assert.throws(() => foreign.inherited(created.sessionId), { statusCode: 404 });
  await assert.rejects(foreign.create(created.sessionId, { requestId: randomUUID(), targetAgent: 'codex' }), { statusCode: 404 });
  assert.equal(f.database.readSessionContext('other', f.service.detail(created.sessionId).session.contextId), null);
});

test('bounded reading guide retains full source records in linked evidence', async t => {
  const f = await fixture(t);
  const entries = Array.from({ length: 30 }, (_, i) => ({ role: 'assistant', text: `record-${i} ` + 'x'.repeat(500), source: f.source }));
  const snapshot = freezeContext(entries, [f.source]);
  const result = await contextPrompt(snapshot, '继续', path.join(f.root, 'context'), 3000);
  assert.equal(result.compacted, true); assert.match(result.prompt, /Markdown 交接文件/); assert.ok(result.brief.length <= 2200);
  const handoff = await readFile(result.markdownPath, 'utf8');
  assert.ok(handoff.length <= 3000); assert.match(handoff, /record-29/);
  assert.match(await readFile(result.fullMarkdownPath, 'utf8'), /记录 15/);
  const saved = JSON.parse(await readFile(result.evidencePath, 'utf8'));
  assert.deepEqual(saved.entries, entries); assert.equal(saved.digest, snapshot.digest);
  await assert.rejects(contextPrompt(snapshot, '继续', path.join(f.root, 'context'), 3000, false), { statusCode: 422 });
});

test('delivery reads all pages and avoids duplicate Codex event messages', async t => {
  const f = await fixture(t);
  await appendFile(f.file, Array.from({ length: 220 }, (_, i) => line(message(`turn-${i}`))).join('') + line({ type: 'event_msg', payload: { type: 'user_message', message: 'turn-219' } }));
  const result = await readContext(f.delivery, f.source);
  assert.equal(result.entries.length, 222); assert.equal(result.entries.filter(e => e.text.includes('turn-219')).length, 1);
});

test('inherited context removes runtime envelopes while retaining user text and images', async t => {
  const f = await fixture(t), imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const image = `data:image/png;base64,${imageBytes.toString('base64')}`;
  const pageContext = '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>';
  await appendFile(f.file,
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<recommended_plugins>internal plugin catalog</recommended_plugins><environment_context>private runtime context</environment_context>' }] } }) +
    line(message(pageContext)) +
    line({ type: 'event_msg', payload: { type: 'user_message', message: pageContext } }) +
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: `${pageContext}\n<skills_instructions>internal skills</skills_instructions>保留真实请求` },
      { type: 'input_image', image_url: image }
    ] } })
  );
  const result = await readContext(f.delivery, f.source), json = JSON.stringify(result.entries);
  assert.doesNotMatch(json, /external_codex_apps_open_page|recommended_plugins|environment_context|skills_instructions|internal plugin catalog|private runtime context|internal skills/);
  assert.match(json, /保留真实请求/); assert.match(json, /data:image\/png/);
  assert.equal(result.entries.length, 3);

  const legacy = freezeContext([{ role: 'user', source: f.source, text: JSON.stringify([
    { type: 'input_text', text: '<recommended_plugins>legacy catalog</recommended_plugins>旧快照中的真实请求' },
    { type: 'input_image', image_url: image }
  ]) }], [f.source]);
  const compiled = await contextPrompt({ ...legacy, entries: [
    { role: 'user', source: f.source, text: pageContext },
    { ...legacy.entries[0]!, text: JSON.stringify([
      { type: 'input_text', text: `${pageContext}\n<environment_context>legacy environment</environment_context>旧快照中的真实请求` },
      { type: 'input_image', image_url: image }
    ]) }
  ] }, '继续', path.join(f.root, 'context'));
  assert.doesNotMatch(compiled.prompt, /external_codex_apps_open_page|recommended_plugins|environment_context|legacy catalog|legacy environment/);
  assert.match(compiled.prompt, /旧快照中的真实请求/);
  assert.doesNotMatch(compiled.prompt, /data:image\/png/);
  assert.match(compiled.prompt, /Markdown 交接文件/); assert.equal(compiled.images.length, 1);
  const markdown = await readFile(compiled.markdownPath, 'utf8');
  assert.doesNotMatch(markdown, /external_codex_apps_open_page|legacy environment/);
  assert.doesNotMatch(markdown, /base64,/);
  assert.match(markdown, /旧快照中的真实请求/);
  assert.match(await readFile(compiled.fullMarkdownPath, 'utf8'), /!\[历史图片 image-1\]\(assets\//);
  assert.ok((await readFile(compiled.exportMarkdownPath, 'utf8')).includes(imageBytes.toString('base64')));
  const fake = freezeContext([{ role: 'user', source: f.source, text: JSON.stringify([{ type: 'image_reference', id: 'image-1', path: '/etc/passwd', sha256: 'fake' }]) }], [f.source]);
  const rejected = await contextPrompt(fake, '继续', path.join(f.root, 'context'));
  assert.match(await readFile(rejected.fullMarkdownPath, 'utf8'), /图片引用未通过校验/);
  assert.doesNotMatch(await readFile(rejected.fullMarkdownPath, 'utf8'), /data:image/);
  assert.equal(compiled.images[0]!.mimeType, 'image/png'); assert.deepEqual(await readFile(compiled.images[0]!.path), imageBytes);

  const variants = freezeContext([{ role: 'user', source: f.source, text: JSON.stringify([
    { type: 'input_image', image_url: { url: image } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageBytes.toString('base64') } }
  ]) }], [f.source]);
  const deduplicated = await contextPrompt(variants, '继续', path.join(f.root, 'context'));
  assert.equal(deduplicated.images.length, 1);
  assert.equal((await readFile(deduplicated.fullMarkdownPath, 'utf8')).match(/!\[历史图片 image-1\]/g)?.length, 2);
  assert.doesNotMatch(deduplicated.prompt, /data:image\/png|iVBORw0KGgo/);

  const created = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude' });
  await f.service.send(created.sessionId, { requestId: randomUUID(), message: '继续检查图片' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.at(-1)?.promptImages?.length, 1);
  assert.doesNotMatch(f.launched.at(-1)?.prompt || '', /data:image\/png/);
});

test('remote connector builds a full Markdown handoff from its original session and keeps original image bytes', async t => {
  const f = await fixture(t);
  const remoteRecords = path.join(f.root, 'remote-records'); await mkdir(remoteRecords);
  const remoteFile = path.join(remoteRecords, 'session.jsonl');
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const image = `data:image/png;base64,${imageBytes.toString('base64')}`;
  await writeFile(remoteFile, line({ type: 'session_meta', payload: { id: 'remote-native', cwd: f.root } }) +
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '远端完整原文' }, { type: 'input_image', image_url: image }] } }) +
    line(message('远端答复', 'assistant')));
  const remoteHistory = createAgentHistory({ environment: { IDE_HISTORY_CODEX_DIR: remoteRecords, IDE_HISTORY_CLAUDE_DIR: path.join(f.root, 'absent') }, workspace: () => f.root });
  const delivery = createSessionDelivery({ history: remoteHistory });
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  const owner = { id: 'remote-owner' };
  await center.command({ action: 'heartbeat', deviceId: 'remote', name: '远端设备', agents: ['codex'], codexProjects: [{ id: 'remote-project', name: '远端项目', cwd: f.root, agent: 'codex' }],
    sessions: [{ nativeId: 'remote-native', agent: 'codex', title: '远端会话', cwd: f.root, status: 'completed', excerpt: '', updatedAt: new Date().toISOString() }] }, owner);
  const source = (await center.snapshot()).sessions.find(session => session.deviceId === 'remote' && session.nativeId === 'remote-native');
  assert.ok(source);
  const created = await f.service.create(source.id, { requestId: randomUUID(), targetAgent: 'codex', projectId: 'remote-project', message: '继续远端任务' });
  const queued = f.database.readTaskCenter('default').executions.find(job => job.conversationId === created.sessionId);
  assert.ok(queued?.remoteContext); assert.equal(queued.contextMarkdownPath, undefined);
  assert.equal(f.service.detail(created.sessionId).inherited.availability, 'remote');
  assert.equal(f.service.detail(created.sessionId).inherited.coverage, undefined);
  const launchedJobs: Array<{ prompt?: string; contextMarkdownPath?: string; promptImages?: Array<{ path: string }> }> = [];
  const worker = new RemoteCodexWorker({ deviceId: 'remote', workspace: f.root, directory: path.join(f.root, 'remote-journal'),
    contextSource: { catalog: () => remoteHistory.catalog(), delivery },
    request: (method, body, endpoint) => {
      if (method === 'GET' && endpoint?.startsWith('/api/conversations/')) {
        const url = new URL(endpoint, 'http://localhost'); return f.service.inherited(url.pathname.split('/')[3]!, url.searchParams);
      }
      return method === 'GET' ? center.snapshot() : f.execution.action(body as Parameters<typeof f.execution.action>[0], owner);
    },
    runnerFactory: update => ({ projects: async () => [{ id: 'remote-project', cwd: f.root, agent: 'codex' }],
      start: async (job: RunnerJob) => { launchedJobs.push(job); update({ ...job, status: 'completed', sessionId: `remote-result-${launchedJobs.length}` }); },
      respond: async () => {}, stop: async () => {}, reconcile: async () => {}, close() {} }) });
  t.after(() => worker.close());
  await worker.sync();
  const launched = launchedJobs[0];
  assert.ok(launched?.contextMarkdownPath);
  assert.match(launched.prompt || '', /Markdown 交接文件/); assert.match(launched.prompt || '', /核心交接单/);
  const markdown = await readFile(launched.contextMarkdownPath, 'utf8');
  assert.match(markdown, /远端完整原文|远端答复/); assert.doesNotMatch(markdown, /data:image\/png;base64,/);
  assert.ok((await linkedContext(launched.contextMarkdownPath, true)).includes(imageBytes.toString('base64')));
  assert.equal(launched.promptImages?.length, 1);
  assert.deepEqual(await readFile(launched.promptImages![0]!.path), imageBytes);
  await worker.sync();
  assert.equal(f.database.readTaskCenter('default').executions.find(job => job.conversationId === created.sessionId)?.status, 'completed');
  assert.equal(f.service.detail(created.sessionId).session.partial, false);
  const inherited = f.service.detail(created.sessionId).inherited;
  assert.equal(inherited.availability, 'remote');
  assert.equal(inherited.partial, true, 'server preview remains only a placeholder');
  assert.equal(inherited.count, 1);
  assert.deepEqual(inherited.coverage, { records: 2, images: 1, partial: false });
  const brief = f.service.contextPreview(created.sessionId).brief;
  assert.ok(brief, 'new connector reports the brief actually supplied to the Agent');
  assert.ok(launched.prompt?.includes(JSON.stringify(brief.text)));
  const report = { status: 'completed', contextCoverage: inherited.coverage };
  await f.execution.action({ action: 'report', executionId: queued.id, report }, owner);
  await assert.rejects(f.execution.action({ action: 'report', executionId: queued.id, report }, { id: 'other-owner' }), { statusCode: 403 });
  await assert.rejects(f.execution.action({ action: 'report', executionId: queued.id, report: { ...report, contextCoverage: { records: -1, images: 0, partial: false } } }, owner), { statusCode: 400 });
  await assert.rejects(f.execution.action({ action: 'report', executionId: queued.id, report: { ...report, contextCoverage: { records: 99, images: 1, partial: false } } }, owner), { statusCode: 409 });
  await assert.rejects(f.execution.action({ action: 'report', executionId: queued.id, report: { ...report, contextBrief: { ...brief, text: 'x'.repeat(3001) } } }, owner), { statusCode: 400 });
  await assert.rejects(f.execution.action({ action: 'report', executionId: queued.id, report: { ...report, contextBrief: { ...brief, text: '替换原始交接单' } } }, owner), { statusCode: 409 });
  await assert.rejects(f.execution.action({ action: 'report', executionId: queued.id, report: { ...report, contextBrief: { ...brief, intentDigest: '0'.repeat(64) } } }, owner), { statusCode: 400 });
  await appendFile(remoteFile, line(message('冻结后新增内容')));
  const switched = await f.service.create(created.sessionId, { requestId: randomUUID(), targetAgent: 'codex', projectId: 'remote-project', message: '切换后继续' });
  await worker.sync();
  const switchedJob = launchedJobs[1];
  assert.ok(switchedJob?.contextMarkdownPath);
  const switchedMarkdown = await readFile(switchedJob.contextMarkdownPath, 'utf8');
  assert.match(switchedMarkdown, /远端完整原文|继续远端任务/);
  assert.doesNotMatch(switchedMarkdown, /冻结后新增内容/);
  assert.equal(f.database.readTaskCenter('default').executions.find(job => job.conversationId === switched.sessionId)?.status, 'completed');
  await rm(path.join(f.root, 'remote-journal', 'context', `source-${created.sessionId}.json`));
  const lost = await f.service.create(switched.sessionId, { requestId: randomUUID(), targetAgent: 'codex', projectId: 'remote-project', message: '继续冻结链' });
  await worker.sync();
  assert.equal(launchedJobs.length, 2);
  assert.match(f.database.readTaskCenter('default').executions.find(job => job.conversationId === lost.sessionId)?.message || '', /冻结来源已丢失/);
  await center.command({ action: 'heartbeat', deviceId: 'remote', name: '远端设备', agents: ['codex'],
    sessions: [{ nativeId: 'missing-native', agent: 'codex', title: '已丢失的会话', cwd: f.root, status: 'completed', excerpt: '仅有不完整摘要', updatedAt: new Date().toISOString() }] }, owner);
  const missing = (await center.snapshot()).sessions.find(session => session.deviceId === 'remote' && session.nativeId === 'missing-native');
  assert.ok(missing);
  const failed = await f.service.create(missing.id, { requestId: randomUUID(), targetAgent: 'codex', projectId: 'remote-project', message: '不要用摘要冒充原始记录' });
  await worker.sync();
  assert.equal(launchedJobs.length, 2);
  const failedJob = f.database.readTaskCenter('default').executions.find(job => job.conversationId === failed.sessionId);
  assert.equal(failedJob?.status, 'failed'); assert.match(failedJob?.message || '', /原始会话不存在/);
  await worker.sync(); assert.equal(launchedJobs.length, 2);
});

test('cross-device A to B waits for the source packet and runs in B selected directory with original image bytes', async t => {
  const f = await fixture(t), dirA = path.join(f.root, 'device-a'), dirB = path.join(f.root, 'device-b');
  await mkdir(dirA); await mkdir(dirB);
  const records = path.join(f.root, 'device-a-records'); await mkdir(records);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  await writeFile(path.join(records, 'session.jsonl'), line({ type: 'session_meta', payload: { id: 'a-native', cwd: dirA } }) +
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'A 的完整需求' }, { type: 'input_image', image_url: `data:image/png;base64,${bytes.toString('base64')}` }] } }) +
    line({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'shot', output: JSON.stringify({ content: [
      { type: 'image', mimeType: 'image/png', data: bytes.toString('base64') },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } }
    ] }) } }) + line(message('A 的回复', 'assistant')));
  const historyA = createAgentHistory({ environment: { IDE_HISTORY_CODEX_DIR: records, IDE_HISTORY_CLAUDE_DIR: path.join(f.root, 'absent') }, workspace: () => dirA });
  const deliveryA = createSessionDelivery({ history: historyA });
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  const actorA = { id: 'connector-a' }, actorB = { id: 'connector-b' };
  for (const [deviceId, actor, cwd] of [['A', actorA, dirA], ['B', actorB, dirB]] as const) {
    await center.command({ action: 'heartbeat', deviceId, name: deviceId, agents: ['codex'], codexProjects: [{ id: `project-${deviceId}`, name: deviceId, cwd, agent: 'codex' }],
      sessions: deviceId === 'A' ? [{ nativeId: 'a-native', agent: 'codex', title: 'A 的会话', cwd, status: 'completed', excerpt: '', updatedAt: new Date().toISOString() }] : [] }, actor);
  }
  const source = (await center.snapshot()).sessions.find(session => session.deviceId === 'A' && session.nativeId === 'a-native');
  assert.ok(source);
  await assert.rejects(f.service.create(source.id, { requestId: randomUUID(), targetAgent: 'codex', deviceId: 'B', projectId: 'project-B', message: 'B 继续' }), { statusCode: 400 });
  const created = await f.service.create(source.id, { requestId: randomUUID(), targetAgent: 'codex', deviceId: 'B', projectId: 'project-B', cwd: dirB, message: 'B 继续' });
  const queued = f.database.readTaskCenter('default').executions.find(job => job.conversationId === created.sessionId);
  assert.ok(queued); assert.equal(queued.contextSourceDeviceId, 'A'); assert.equal(queued.deviceId, 'B');
  assert.equal(queued.contextManifestVersion, 4);
  let uploadedManifestDigest = '', transferRequests = 0;
  const route = (actor: { id: string }, deviceId: string) => (method: string, body?: unknown, endpoint?: string) => {
    if (endpoint?.includes('/transfer/objects/')) {
      const url = new URL(endpoint, 'http://localhost');
      const result = f.service.transferObject(url.pathname.split('/')[3]!, url.searchParams.get('executionId') || '', method === 'POST' ? 'upload' : 'read', actor,
        { deviceId, digest: url.pathname.split('/').at(-1)!, mimeType: url.searchParams.get('mimeType') || '', data: body instanceof Uint8Array ? body : undefined });
      return 'bytes' in result ? result.bytes : result;
    }
    if (endpoint?.includes('/transfer')) {
      transferRequests++;
      const url = new URL(endpoint, 'http://localhost');
      const input = method === 'POST' ? body as Record<string, unknown> : { deviceId, readyOnly: url.searchParams.get('readyOnly'), format: url.searchParams.get('format') };
      if (method === 'POST' && 'manifest' in input) uploadedManifestDigest = String((input.manifest as { manifestDigest?: unknown }).manifestDigest || '');
      return f.service.transfer(url.pathname.split('/')[3]!, String(method === 'POST' ? input.executionId : url.searchParams.get('executionId')), method === 'POST' ? 'upload' : 'read', actor, input);
    }
    if (method === 'GET' && endpoint?.includes('/inherited')) {
      const url = new URL(endpoint, 'http://localhost'); return f.service.inherited(url.pathname.split('/')[3]!, url.searchParams);
    }
    return method === 'GET' ? center.snapshot() : f.execution.action(body as Parameters<typeof f.execution.action>[0], actor);
  };
  const launched: RunnerJob[] = [], launchedA: RunnerJob[] = [];
  const workerA = new RemoteCodexWorker({ deviceId: 'A', workspace: dirA, directory: path.join(f.root, 'journal-a'), contextSource: { catalog: () => historyA.catalog(), delivery: deliveryA }, request: route(actorA, 'A'),
    runnerFactory: update => ({ projects: async () => [{ id: 'project-A', cwd: dirA, agent: 'codex' }], start: async (job: RunnerJob) => { launchedA.push(job); update({ ...job, status: 'completed', sessionId: 'a-result' }); }, respond: async () => {}, stop: async () => {}, reconcile: async () => {}, close() {} }) });
  const workerB = new RemoteCodexWorker({ deviceId: 'B', workspace: dirB, directory: path.join(f.root, 'journal-b'), request: route(actorB, 'B'),
    runnerFactory: update => ({ projects: async () => [{ id: 'project-B', cwd: dirB, agent: 'codex' }], start: async (job: RunnerJob) => { launched.push(job); update({ ...job, status: 'completed', sessionId: 'b-native' }); }, respond: async () => {}, stop: async () => {}, reconcile: async () => {}, close() {} }) });
  t.after(() => { workerA.close(); workerB.close(); });
  await workerB.sync(); assert.equal(launched.length, 0);
  assert.deepEqual(f.service.transfer(created.sessionId, queued.id, 'read', actorB, { deviceId: 'B', readyOnly: '1' }), { ready: false });
  assert.throws(() => f.service.transfer(created.sessionId, queued.id, 'read', actorA, { deviceId: 'B' }), { statusCode: 403 });
  assert.throws(() => f.service.transfer(created.sessionId, queued.id, 'upload', actorB, { deviceId: 'A' }), { statusCode: 403 });
  await workerA.sync(); await workerB.sync();
  assert.equal(launched.length, 1, JSON.stringify(f.database.readTaskCenter('default').executions.find(job => job.id === queued.id))); assert.equal(launched[0]!.cwd, dirB);
  const foreign = createConversations({ ...f.options, tenantId: 'other' });
  assert.throws(() => foreign.transfer(created.sessionId, queued.id, 'read', actorB, { deviceId: 'B' }), { statusCode: 404 });
  const savedPacket = f.service.transfer(created.sessionId, queued.id, 'read', actorB, { deviceId: 'B' });
  assert.ok('context' in savedPacket && savedPacket.context);
  const v2Packet = f.service.transfer(created.sessionId, queued.id, 'read', actorB, { deviceId: 'B', format: 'bundle-v2' });
  assert.ok('bundle' in v2Packet && v2Packet.bundle);
  assert.equal('context' in v2Packet, false);
  const v4Packet = f.service.transfer(created.sessionId, queued.id, 'read', actorB, { deviceId: 'B', format: 'manifest-v4' });
  assert.ok('manifest' in v4Packet && v4Packet.manifest);
  assert.equal(v4Packet.manifest.schemaVersion, 4);
  assert.equal(v4Packet.manifest.manifestDigest, uploadedManifestDigest);
  assert.equal(v4Packet.manifest.objects.length, 1);
  assert.ok(!JSON.stringify(v4Packet.manifest).includes(bytes.toString('base64')));
  assert.deepEqual(f.service.transfer(created.sessionId, queued.id, 'upload', actorA, { deviceId: 'A', probe: v4Packet.manifest }), { ready: true, missingObjects: [] });
  assert.throws(() => f.service.transfer(created.sessionId, queued.id, 'upload', actorB, { deviceId: 'A', probe: v4Packet.manifest }), { statusCode: 403 });
  assert.throws(() => foreign.transfer(created.sessionId, queued.id, 'upload', actorA, { deviceId: 'A', probe: v4Packet.manifest }), { statusCode: 404 });
  const objectDigest = v4Packet.manifest.objects[0]?.digest;
  assert.ok(objectDigest);
  const deliveredObject = f.service.transferObject(created.sessionId, queued.id, 'read', actorB, { deviceId: 'B', digest: objectDigest });
  assert.ok('bytes' in deliveredObject && deliveredObject.bytes);
  assert.deepEqual(Buffer.from(deliveredObject.bytes), bytes);
  const v3Packet = f.service.transfer(created.sessionId, queued.id, 'read', actorB, { deviceId: 'B', format: 'manifest-v3' });
  assert.ok('manifest' in v3Packet && v3Packet.manifest);
  assert.equal(v3Packet.manifest.schemaVersion, 3);
  assert.ok(JSON.stringify(v3Packet.manifest).includes(bytes.toString('base64')));
  assert.deepEqual(restoreDetachedSnapshot(v3Packet.manifest, new Map([[objectDigest, deliveredObject.bytes]])), savedPacket.context);
  assert.equal(f.database.readContextManifest('default', queued.id)?.manifestDigest, uploadedManifestDigest);
  assert.throws(() => f.service.transferObject(created.sessionId, queued.id, 'read', actorA, { deviceId: 'B', digest: objectDigest }), { statusCode: 403 });
  assert.throws(() => f.service.transferObject(created.sessionId, queued.id, 'upload', actorB, { deviceId: 'A', digest: objectDigest, mimeType: 'image/png', data: bytes }), { statusCode: 403 });
  assert.throws(() => foreign.transferObject(created.sessionId, queued.id, 'read', actorB, { deviceId: 'B', digest: objectDigest }), { statusCode: 404 });
  assert.throws(() => f.service.transferObject(created.sessionId, queued.id, 'upload', actorA, { deviceId: 'A', digest: objectDigest, mimeType: 'image/png', data: Buffer.from('changed') }), { statusCode: 400 });
  const changed = freezeContext([...savedPacket.context.entries, { role: 'assistant', text: '伪造变更', source: source.id }], savedPacket.context.sources);
  assert.throws(() => f.service.transfer(created.sessionId, queued.id, 'upload', actorA, { deviceId: 'A', probe: detachSnapshot(changed).manifest }), { statusCode: 409 });
  assert.throws(() => f.service.transfer(created.sessionId, queued.id, 'upload', actorA, { deviceId: 'A', context: changed }), { statusCode: 409 });
  assert.match(launched[0]!.prompt, /Markdown 交接文件/);
  const markdown = await readFile(launched[0]!.contextMarkdownPath!, 'utf8');
  assert.match(markdown, /A 的完整需求/); assert.doesNotMatch(markdown, /base64,/);
  assert.ok((await linkedContext(launched[0]!.contextMarkdownPath!, true)).includes(bytes.toString('base64')));
  assert.deepEqual(await readFile(launched[0]!.promptImages![0]!.path), bytes);
  await workerA.sync(); await workerB.sync(); assert.equal(launched.length, 1);
  assert.equal(f.database.readTaskCenter('default').executions.find(job => job.id === queued.id)?.status, 'completed');
  await rm(path.join(records, 'session.jsonl'));
  const initialTransfers = transferRequests;
  for (const protocol of ['legacy', 'acp'] as const) {
    f.database.mutateTaskCenter('default', data => { data.sessions.find(item => item.id === created.sessionId)!.protocol = protocol; });
    const input = { requestId: randomUUID(), message: `继续 ${protocol} 会话` };
    const sent = await f.service.send(created.sessionId, input);
    assert.deepEqual(await f.service.send(created.sessionId, input), sent);
    const job = f.database.readTaskCenter('default').executions.find(item => item.id === sent.executionId)!;
    assert.equal(job.contextSourceDeviceId, undefined);
    // Already queued by an older server: resume must ignore stale transfer metadata.
    f.database.mutateTaskCenter('default', data => { data.executions.find(item => item.id === sent.executionId)!.contextSourceDeviceId = 'A'; });
    await workerB.sync(); await workerB.sync();
    const resumed = launched.at(-1)!;
    assert.equal(resumed.id, sent.executionId);
    assert.equal(protocol === 'acp' ? resumed.resumeSessionId : resumed.resumeThreadId, 'b-native');
    assert.equal(resumed.prompt, input.message);
    assert.equal(resumed.contextMarkdownPath, undefined);
    assert.equal(resumed.promptImages, undefined);
    assert.equal(f.database.readTaskCenter('default').executions.find(item => item.id === sent.executionId)?.status, 'completed');
    assert.equal(transferRequests, initialTransfers);
  }
  assert.equal(launched.length, 3);
  const returned = await f.service.create(created.sessionId, { requestId: randomUUID(), targetAgent: 'codex', deviceId: 'A', projectId: 'project-A', cwd: dirA, message: '带上 B 的结果返回 A' });
  const returnJob = f.database.readTaskCenter('default').executions.find(job => job.conversationId === returned.sessionId);
  assert.equal(returnJob?.contextSourceDeviceId, 'local');
  await workerA.sync(); assert.equal(launchedA.length, 1);
  assert.match(await readFile(launchedA[0]!.contextMarkdownPath!, 'utf8'), /A 的完整需求|B 继续/);
  await center.command({ action: 'heartbeat', deviceId: 'A', name: 'A', agents: ['codex'], sessions: [{ nativeId: 'missing-native', agent: 'codex', title: '不可读取来源', cwd: dirA, status: 'completed', excerpt: '', updatedAt: new Date().toISOString() }] }, actorA);
  const missingSource = (await center.snapshot()).sessions.find(item => item.deviceId === 'A' && item.nativeId === 'missing-native'); assert.ok(missingSource);
  const failed = await f.service.create(missingSource.id, { requestId: randomUUID(), targetAgent: 'codex', deviceId: 'B', projectId: 'project-B', cwd: dirB, message: '不得用摘要代替' });
  await workerA.sync(); await workerB.sync();
  const failedJob = f.database.readTaskCenter('default').executions.find(item => item.conversationId === failed.sessionId);
  assert.equal(failedJob?.status, 'failed'); assert.match(failedJob.message || '', /原始会话不存在/); assert.equal(launched.length, 3);
});

for (const version of [3, 4]) test(`source connector resumes only missing objects after interrupted upload and restart (v${version})`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'transfer-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = path.join(root, 'journal'), executionId = randomUUID(), conversationId = randomUUID();
  const job = { id: executionId, conversationId, deviceId: 'B', contextSourceDeviceId: 'A', status: 'queued',
    ...(version === 4 ? { contextManifestVersion: 4 } : {}),
    contextDigest: 'a'.repeat(64), remoteContext: { sourceDeviceId: 'A', sourceSessionId: 'source-a' } };
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00\x00', 'binary');
  const raw = { type: 'image', mimeType: 'image/gif', data: gif.toString('base64') };
  const first = freezeContext([{ role: 'user', text: `冻结前的来源 data:image/png;base64,${image.toString('base64')}`, source: 'source-a' },
    { role: 'tool_result', text: version === 4 ? JSON.stringify([raw, raw]) : `data:image/gif;base64,${raw.data}`, source: 'source-a' }], ['source-a']);
  const secondDigest = detachSnapshot(first, version === 4 ? 4 : 3).objects[1]!.digest;
  let lostObject = true, lostManifest = true, objectUploads = 0;
  const stored = new Set<string>();
  const manifests: Array<{ schemaVersion: number; snapshot: { digest: string } }> = [];
  const request = (method: string, body?: unknown, endpoint?: string) => {
    if (method === 'GET') return { executions: [job], directoryRequests: [] };
    if (endpoint?.includes('/transfer/objects/')) {
      const digest = endpoint.split('/objects/')[1]!.split('?')[0]!;
      if (digest === secondDigest && lostObject) { lostObject = false; throw new TypeError('对象上传中断'); }
      objectUploads++; stored.add(digest); return { ready: true };
    }
    if (endpoint?.includes('/transfer')) {
      const probe = (body as { probe?: { objects: Array<{ digest: string }> } }).probe;
      if (probe) return { ready: true, missingObjects: probe.objects.map(item => item.digest).filter(digest => !stored.has(digest)) };
      if (lostManifest) { lostManifest = false; throw new TypeError('清单响应丢失'); }
      manifests.push((body as { manifest: typeof manifests[number] }).manifest);
      return { ready: true };
    }
    throw new Error('意外请求');
  };
  const runnerFactory = () => ({ projects: async () => [], start: async () => {}, respond: async () => {}, stop: async () => {}, reconcile: async () => {}, close() {} });
  const worker = new RemoteCodexWorker({ deviceId: 'A', workspace: root, directory: journal, request, runnerFactory });
  let captures = 0;
  worker.sourceSnapshot = async () => { captures++; return first; };
  await assert.rejects(worker.sync(), /对象上传中断/);
  assert.equal(captures, 1);
  worker.close();
  const restarted = new RemoteCodexWorker({ deviceId: 'A', workspace: root, directory: journal, request, runnerFactory });
  restarted.sourceSnapshot = async () => { throw new Error('重启后不能重读已经变化的来源'); };
  await assert.rejects(restarted.sync(), /清单响应丢失/);
  restarted.close();
  const finalWorker = new RemoteCodexWorker({ deviceId: 'A', workspace: root, directory: journal, request, runnerFactory });
  finalWorker.sourceSnapshot = async () => { throw new Error('不能重读来源'); };
  t.after(() => finalWorker.close());
  await finalWorker.sync();
  assert.equal(captures, 1);
  assert.equal(manifests.length, 1);
  assert.equal(manifests[0]!.schemaVersion, version);
  assert.equal(manifests[0]!.snapshot.digest, first.digest);
  assert.equal(objectUploads, 2);
});

test('local source can hand its frozen context to a remote device without copying the repository', async t => {
  const f = await fixture(t), target = path.join(f.root, 'target'), selected = path.join(f.root, 'selected-repo'); await mkdir(target); await mkdir(selected);
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history }), actor = { id: 'connector-b' }, requester = { id: 'requester' };
  await center.command({ action: 'heartbeat', deviceId: 'B', name: 'B', agents: ['codex'], codexProjects: [{ id: 'codex', name: 'B', cwd: target, agent: 'codex' }], sessions: [] }, actor);
  await assert.rejects(f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'codex', deviceId: 'B', projectId: 'codex', cwd: selected, message: '在 B 上继续' }, requester), { statusCode: 409 });
  const choice = await f.execution.pickDirectory({ deviceId: 'B', projectId: 'codex' }, requester);
  assert.equal(choice.status, 'pending'); assert.ok('requestId' in choice);
  await f.execution.directoryAction({ action: 'claim', requestId: choice.requestId }, actor);
  await f.execution.directoryAction({ action: 'report', requestId: choice.requestId, cwd: selected }, actor);
  await assert.rejects(f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'codex', deviceId: 'B', projectId: 'codex', cwd: selected, directoryRequestId: choice.requestId, message: '在 B 上继续' }, { id: 'other' }), { statusCode: 409 });
  const created = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'codex', deviceId: 'B', projectId: 'codex', cwd: selected, directoryRequestId: choice.requestId, message: '在 B 上继续' }, requester);
  const job = f.database.readTaskCenter('default').executions.find(item => item.conversationId === created.sessionId);
  assert.ok(job); assert.equal(job.contextSourceDeviceId, 'local'); assert.equal(job.deviceId, 'B');
  const packet = f.service.transfer(created.sessionId, job.id, 'read', actor, { deviceId: 'B' });
  assert.equal(packet.ready, true); assert.match(JSON.stringify(packet), /保持原接口兼容/);
  const launched: RunnerJob[] = [];
  const worker = new RemoteCodexWorker({ deviceId: 'B', workspace: selected, directory: path.join(f.root, 'journal-b'),
    request: (method, body, endpoint) => endpoint?.includes('/transfer') ? f.service.transfer(created.sessionId, job.id, 'read', actor, { deviceId: 'B', readyOnly: new URL(endpoint, 'http://localhost').searchParams.get('readyOnly') }) : method === 'GET' ? center.snapshot() : f.execution.action(body as Parameters<typeof f.execution.action>[0], actor),
    runnerFactory: update => ({ projects: async () => [{ id: 'codex', cwd: target, agent: 'codex' }], start: async (item: RunnerJob) => { launched.push(item); update({ ...item, status: 'completed', sessionId: 'b-native' }); }, respond: async () => {}, stop: async () => {}, reconcile: async () => {}, close() {} }) });
  t.after(() => worker.close()); await worker.sync();
  assert.equal(launched.length, 1); assert.equal(launched[0]!.cwd, selected); assert.match(await readFile(launched[0]!.contextMarkdownPath!, 'utf8'), /保持原接口兼容/);
  const request = worker.request;
  worker.request = (method, body, endpoint) => {
    assert.ok(!endpoint?.includes('/transfer'), 'resumed turn must not download or inject initial context again');
    return request(method, body, endpoint);
  };
  await f.service.send(created.sessionId, { requestId: randomUUID(), message: '只发送本轮消息' });
  await worker.sync(); await worker.sync();
  assert.equal(launched.length, 2);
  assert.equal(launched[1]!.prompt, '只发送本轮消息');
  assert.equal(launched[1]!.resumeThreadId, 'b-native');
  assert.equal(launched[1]!.contextMarkdownPath, undefined);
});

test('remote source to workbench device waits for upload before launching once', async t => {
  const f = await fixture(t), records = path.join(f.root, 'remote-source'); await mkdir(records);
  await writeFile(path.join(records, 'session.jsonl'), line({ type: 'session_meta', payload: { id: 'remote-native', cwd: f.root } }) + line(message('A 设备原文')));
  const historyA = createAgentHistory({ environment: { IDE_HISTORY_CODEX_DIR: records, IDE_HISTORY_CLAUDE_DIR: path.join(f.root, 'absent') }, workspace: () => f.root });
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history }), actorA = { id: 'connector-a' };
  await center.command({ action: 'heartbeat', deviceId: 'A', name: 'A', agents: ['codex'], codexProjects: [{ id: 'project-A', name: 'A', cwd: f.root, agent: 'codex' }],
    sessions: [{ nativeId: 'remote-native', agent: 'codex', title: 'A 的会话', cwd: f.root, status: 'completed', excerpt: '', updatedAt: new Date().toISOString() }] }, actorA);
  const source = (await center.snapshot()).sessions.find(item => item.deviceId === 'A' && item.nativeId === 'remote-native'); assert.ok(source);
  const created = await f.service.create(source.id, { requestId: randomUUID(), targetAgent: 'codex', deviceId: 'local', projectId: 'codex', cwd: f.root, message: '在工作台设备继续' });
  assert.equal(f.launched.length, 0); await f.service.preparePending(); assert.equal(f.launched.length, 0);
  const worker = new RemoteCodexWorker({ deviceId: 'A', workspace: f.root, directory: path.join(f.root, 'journal-a'), contextSource: { catalog: () => historyA.catalog(), delivery: createSessionDelivery({ history: historyA }) },
    request: (method, body, endpoint) => {
      if (endpoint?.includes('/transfer/objects/')) {
        const url = new URL(endpoint, 'http://localhost');
        return f.service.transferObject(created.sessionId, url.searchParams.get('executionId') || '', 'upload', actorA,
          { deviceId: 'A', digest: url.pathname.split('/').at(-1)!, mimeType: url.searchParams.get('mimeType') || '', data: body as Uint8Array });
      }
      if (endpoint?.includes('/transfer')) return f.service.transfer(created.sessionId, String((body as Record<string, unknown>).executionId), 'upload', actorA, body as Record<string, unknown>);
      if (method === 'GET' && endpoint?.includes('/inherited')) return f.service.inherited(created.sessionId, new URL(endpoint, 'http://localhost').searchParams);
      return center.snapshot();
    }, runnerFactory: () => ({ projects: async () => [{ id: 'project-A', cwd: f.root, agent: 'codex' }], start: async () => {}, respond: async () => {}, stop: async () => {}, reconcile: async () => {}, close() {} }) });
  t.after(() => worker.close()); await worker.sync(); await f.service.preparePending(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 1); assert.match(await readFile(f.launched[0]!.contextMarkdownPath!, 'utf8'), /A 设备原文/);
  await f.service.preparePending(); assert.equal(f.launched.length, 1);
  f.finish();
  const sent = await f.service.send(created.sessionId, { requestId: randomUUID(), message: '继续工作台会话' });
  await f.service.preparePending(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 2);
  assert.equal(f.launched[1]!.id, sent.executionId);
  assert.equal(f.launched[1]!.resumeSessionId, f.launched[0]!.sessionId || f.service.detail(created.sessionId).session.nativeId);
  assert.equal(f.launched[1]!.contextSourceDeviceId, undefined);
  assert.equal(f.launched[1]!.contextMarkdownPath, undefined);
  assert.equal(f.launched[1]!.prompt, '继续工作台会话');
  f.finish();
  const held = createConversations({ ...f.options, execution: { ...f.execution, launch() {} } });
  const pending = await held.send(created.sessionId, { requestId: randomUUID(), message: '重启前的未决续聊' });
  f.database.mutateTaskCenter('default', data => { data.executions.find(item => item.id === pending.executionId)!.contextSourceDeviceId = 'A'; });
  await held.preparePending(); assert.equal(f.launched.length, 2);
  const restarted = createCodexExecution({ database: f.database, tenantId: 'default', workspace: () => f.root,
    runnerFactory: () => ({ projects: async () => [], start: async () => assert.fail('must not resend on restart'), close() {} }) });
  t.after(() => restarted.close());
  assert.equal(f.database.readTaskCenter('default').executions.find(item => item.id === pending.executionId)?.status, 'unknown');
  await assert.rejects(held.send(created.sessionId, { requestId: randomUUID(), message: '不得重复发送' }), { statusCode: 409 });
});

test('new routes explicitly separate execution and read permissions', () => {
  const id = 'a'.repeat(64);
  assert.equal(permissionForRoute('POST', `/api/sessions/${id}/continue-as-new`), 'work.execute');
  assert.equal(permissionForRoute('GET', `/api/conversations/${id}/inherited`), 'read');
  assert.equal(permissionForRoute('GET', `/api/conversations/${id}/context-preview`), 'read');
  assert.equal(permissionForRoute('POST', `/api/conversations/${id}/context-preview`), null);
  assert.equal(permissionForRoute('GET', `/api/conversations/${id}/transfer`), 'work.execute');
  assert.equal(permissionForRoute('POST', `/api/conversations/${id}/transfer`), 'work.execute');
  assert.equal(permissionForRoute('GET', `/api/conversations/${id}/transfer/objects/${id}`), 'work.execute');
  assert.equal(permissionForRoute('POST', `/api/conversations/${id}/transfer/objects/${id}`), 'work.execute');
  assert.equal(permissionForRoute('GET', '/api/conversations'), 'read');
});

test('a persisted initial message is dispatched once after preparation was interrupted', async t => {
  const f = await fixture(t);
  const created = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude' });
  const requestId = randomUUID();
  f.database.mutateTaskCenter('default', data => {
    const session = data.sessions.find(candidate => candidate.id === created.sessionId);
    assert.ok(session);
    session.pendingMessage = '继续未发送的消息'; session.pendingRequestId = requestId;
  });
  const restarted = createConversations(f.options);
  await restarted.preparePending(); await new Promise(resolve => setImmediate(resolve));
  await restarted.preparePending();
  assert.equal(f.launched.length, 1);
  assert.equal(f.launched[0].requestId, requestId);
  assert.equal(f.service.detail(created.sessionId).session.pendingMessage, '');
});

test('mixed Codex logs retain event-only turns and deduplicate only mirrored occurrences', async t => {
  const f = await fixture(t);
  await appendFile(f.file, line({ type: 'event_msg', payload: { type: 'user_message', message: '保持原接口兼容' } }) +
    line({ type: 'turn_context', payload: { turn_id: 'next-turn', cwd: f.root } }) +
    line({ type: 'event_msg', payload: { type: 'user_message', message: '保持原接口兼容' } }) +
    line({ type: 'event_msg', payload: { type: 'agent_message', message: 'event-only reply' } }));
  const result = await readContext(f.delivery, f.source);
  assert.equal(result.entries.filter(e => e.text.includes('保持原接口兼容')).length, 2);
  assert.ok(result.entries.some(e => contextEntryText(e) === 'event-only reply'));
});

test('history listing merges, filters and paginates managed conversations without duplicate native sessions', async t => {
  const f = await fixture(t);
  const created = await f.service.create(f.source, { requestId: randomUUID(), targetAgent: 'claude' });
  const filtered = await f.service.historyList(new URLSearchParams({ agent: 'claude', limit: '1' }));
  assert.equal(filtered.total, 1); assert.equal(filtered.sessions[0].id, created.sessionId);
  assert.equal((await f.service.historyList(new URLSearchParams({ offset: '1', limit: '1' }))).sessions.length, 1);
  await assert.rejects(f.service.historyList(new URLSearchParams({ limit: '0' })), { statusCode: 400 });
});

test('history matches the first equally recent execution by device, agent and native thread', async t => {
  const f = await fixture(t);
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  const nativeId = 'same-id', updatedAt = '2026-10-02T00:00:00Z';
  for (const deviceId of ['dev-a', 'dev-b']) {
    await center.command({ action: 'heartbeat', deviceId, name: deviceId, agents: ['codex'], sessions: [
      { nativeId, agent: 'codex', title: deviceId, updatedAt, remoteHistory: {
        offset: 0, total: 1, sourcePartial: false, truncated: false, messages: [{ role: 'user', text: '详细消息' }]
      } }
    ] }, { id: 'owner' });
  }
  f.database.mutateTaskCenter('default', data => {
    const job = { deviceId: 'dev-a', threadId: nativeId, taskId: 't', title: '执行', prompt: '请求', cwd: '', contextVersion: 1, createdAt: updatedAt, updatedAt };
    data.executions.push({ ...job, id: 'first', status: 'failed', message: '原始错误' },
      { ...job, id: 'second', status: 'completed' }, { ...job, id: 'other', agent: 'claude', status: 'running' });
  });
  const result = await f.service.historyList(new URLSearchParams({ q: nativeId }));
  assert.equal(result.total, 2);
  const a = result.sessions.find(s => s.deviceId === 'dev-a')!;
  assert.ok('executionError' in a && a.executionError === '原始错误');
  const b = result.sessions.find(s => s.deviceId === 'dev-b')!;
  assert.ok('status' in b && b.status === 'unknown');
  assert.equal(f.service.remoteDetail(a.id)?.messages[0]?.text, '详细消息');
});

test('history facets and counts are scoped by device and agent before pagination', async t => {
  const f = await fixture(t);
  const updatedAt = '2026-10-02T00:00:00Z';
  f.database.mutateTaskCenter('default', data => {
    data.devices.push({ id: 'dev-a', name: '研发 A', agents: ['codex', 'deepseekharness'], lastSeen: updatedAt, transport: 'connector' },
      { id: 'dev-b', name: '研发 B', agents: ['codex'], lastSeen: updatedAt, transport: 'connector' });
    data.sessions.push(
      { id: 'a1', deviceId: 'dev-a', agent: 'codex', title: 'A Codex', cwd: '/work/repo', updatedAt },
      { id: 'a2', deviceId: 'dev-a', agent: 'deepseekharness', agentLabel: 'DeepSeek Harness', title: 'A DeepSeek', cwd: '/work/repo', updatedAt },
      { id: 'a3', deviceId: 'dev-a', agent: 'deepseekharness', title: 'A 第二个项目', cwd: '/other/repo', updatedAt },
      { id: 'b1', deviceId: 'dev-b', agent: 'codex', title: 'B Codex', cwd: '/work/repo', updatedAt });
  });
  const scoped = await f.service.historyList(new URLSearchParams({ deviceId: 'dev-a', agent: 'deepseekharness', workspace: '/work/repo', limit: '1' }));
  assert.deepEqual(scoped.sessions.map(session => session.id), ['a2']);
  assert.equal(scoped.total, 1);
  assert.deepEqual(scoped.devices.filter(device => device.id !== 'local'), [{ id: 'dev-a', name: '研发 A' }, { id: 'dev-b', name: '研发 B' }]);
  assert.deepEqual(scoped.agents, [{ id: 'codex', label: 'Codex' }, { id: 'deepseekharness', label: 'DeepSeek Harness' }]);
  assert.deepEqual(scoped.workspaces, [{ path: '/other/repo', count: 1 }, { path: '/work/repo', count: 1 }]);
  const byDevice = await f.service.historyList(new URLSearchParams({ deviceId: 'dev-b', workspace: '/work/repo' }));
  assert.deepEqual(byDevice.sessions.map(session => session.id), ['b1']);
  assert.deepEqual(byDevice.agents, [{ id: 'codex', label: 'Codex' }]);
  const allDevices = await f.service.historyList(new URLSearchParams({ workspace: '/work/repo' }));
  assert.equal(allDevices.total, 3);
  const local = await f.service.historyList(new URLSearchParams({ deviceId: 'local' }));
  assert.deepEqual(local.sessions.map(session => session.id), [f.source]);
  f.database.mutateTaskCenter('default', data => { data.hiddenDeviceIds = ['dev-b']; });
  const withMenu = await f.service.historyList(new URLSearchParams({ includeFilters: '1', limit: '1' }));
  assert.equal(withMenu.total, 5);
  assert.equal(withMenu.devices.some(device => device.id === 'dev-b'), false);
  assert.deepEqual(withMenu.deviceFilters?.find(device => device.id === 'dev-a')?.agents.find(agent => agent.id === 'deepseekharness')?.workspaces, scoped.workspaces);
  assert.equal(withMenu.deviceFilters?.some(device => device.id === 'dev-b'), false);
  assert.ok(f.service.remoteDetail('b1'));
  const foreign = createConversations({ ...f.options, tenantId: 'other', history: { catalog: async () => ({ sessions: [] }) } });
  assert.deepEqual((await foreign.historyList(new URLSearchParams({ deviceId: 'dev-a' }))).devices, []);
  await assert.rejects(f.service.historyList(new URLSearchParams({ deviceId: '../dev-a' })), { statusCode: 400 });
});

test('history semantic search applies agent/workspace filters before ranking and pagination', async t => {
  const f = await fixture(t);
  const { createVectorSearch } = await import('../src/vectorSearch.js');
  f.database.mutateTaskCenter('default', data => data.sessions.push(
    { id: 'semantic', deviceId: 'remote', agent: 'claude', title: '修复登录失败', cwd: '/login', updatedAt: '2026-10-01T00:00:00Z' },
    { id: 'literal', deviceId: 'remote', agent: 'claude', title: '身份验证', cwd: '/login', updatedAt: '2026-10-02T00:00:00Z' },
    { id: 'excluded', deviceId: 'remote', agent: 'codex', title: '绝不发送', cwd: '/private', updatedAt: '2026-10-03T00:00:00Z' }
  ));
  const inputs: string[] = [];
  const vectorSearch = createVectorSearch({ store: f.database.searchVectors, tenantId: 'default',
    environment: { VECTOR_SEARCH_ENABLED: 'true', VECTOR_SEARCH_DIMENSIONS: '2', VECTOR_SEARCH_BASE_URL: 'http://embedding.test/v1' },
    fetch: async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] }; inputs.push(...input);
      return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) });
    } });
  t.after(() => vectorSearch.close());
  const service = createConversations({ ...f.options, vectorSearch });
  const params = new URLSearchParams({ q: '身份验证', agent: 'claude', workspace: '/login', limit: '1' });
  const first = await service.historyList(params);
  assert.equal(first.total, 2); assert.equal(first.sessions[0].id, 'literal'); assert.equal(first.search?.mode, 'hybrid');
  params.set('offset', '1');
  assert.equal((await service.historyList(params)).sessions[0].id, 'semantic');
  assert.ok(inputs.every(text => !text.includes('绝不发送')));
});

test('history search rechecks local visibility after embedding I/O', async t => {
  const f = await fixture(t);
  let visible = true;
  const catalog = await f.history.catalog();
  const service = createConversations({ ...f.options,
    history: { catalog: async () => ({ ...catalog, sessions: visible ? catalog.sessions : [] }) },
    vectorSearch: { search: async () => { visible = false; return { ids: [f.source], mode: 'hybrid' }; }, close: async () => {} }
  });
  assert.equal((await service.historyList(new URLSearchParams({ q: '接口' }))).total, 0);
});

async function unsentRemoteFixture(t: TestContext) {
  const f = await fixture(t), owner = { id: 'connector-a' };
  const center = createTaskCenter({ database: f.database, tenantId: 'default', history: f.history });
  await center.command({ action: 'heartbeat', deviceId: 'A', name: 'A', agents: ['codex'],
    codexProjects: [{ id: 'project-A', name: 'A', cwd: f.root, agent: 'codex' }],
    sessions: [{ nativeId: 'source-native', agent: 'codex', title: '远端来源', cwd: f.root, status: 'completed', updatedAt: new Date().toISOString() }] }, owner);
  const source = (await center.snapshot()).sessions.find(session => session.deviceId === 'A')!;
  const launches: RunnerJob[] = [], directory = path.join(f.root, 'journal');
  const workerOptions = {
    deviceId: 'A', workspace: f.root, directory,
    contextSource: { catalog: () => f.history.catalog(), delivery: f.delivery },
    request: (method: string, body?: unknown, endpoint?: string) => {
      if (endpoint?.includes('/inherited')) {
        const url = new URL(endpoint, 'http://localhost');
        return f.service.inherited(url.pathname.split('/')[3]!, url.searchParams);
      }
      if (endpoint?.includes('/transfer')) return f.service.transfer(String(endpoint.split('/')[3]), String((body as Record<string, unknown>).executionId), 'upload', owner, body as Record<string, unknown>);
      return method === 'GET' ? center.snapshot() : f.execution.action(body as Parameters<typeof f.execution.action>[0], owner);
    },
    runnerFactory: (update: (job: RunnerJob) => void) => ({ projects: async () => [{ id: 'project-A', cwd: f.root, agent: 'codex' }],
      start: async (job: RunnerJob) => { launches.push(job); update({ ...job, status: 'completed', sessionId: job.resumeSessionId || `result-${launches.length}` }); },
      respond: async () => {}, stop: async () => {}, reconcile: async () => {}, close() {} })
  };
  const worker = new RemoteCodexWorker(workerOptions);
  t.after(() => worker.close());
  return { ...f, owner, center, sourceRemote: source, worker, workerOptions, launches, directory };
}

test('a new message after cancellation reuses a sealed snapshot without the original device', async t => {
  const f = await unsentRemoteFixture(t), target = { id: 'connector-b' };
  await f.center.command({ action: 'heartbeat', deviceId: 'B', name: 'B', agents: ['codex'],
    codexProjects: [{ id: 'project-B', name: 'B', cwd: f.root, agent: 'codex' }], sessions: [] }, target);
  for (const deviceId of ['B', 'local']) {
    const { sessionId } = await f.service.create(f.sourceRemote.id, {
      requestId: randomUUID(), targetAgent: 'codex', deviceId, cwd: f.root, message: '先取消这轮'
    });
    const first = f.database.readTaskCenter('default').executions.at(-1)!;
    await f.worker.sync();
    const sealed = f.database.readSessionContext('default', first.id)!;
    assert.ok(sealed);
    await f.execution.action({ action: 'stop', executionId: first.id }, target);
    const next = { requestId: randomUUID(), message: '新的明确指令' };
    const sent = await f.service.send(sessionId, next);
    assert.deepEqual(await f.service.send(sessionId, next), sent);
    const job = f.database.readTaskCenter('default').executions.at(-1)!;
    assert.equal(job.contextSourceDeviceId, 'local');
    assert.equal(job.remoteContext, undefined);
    assert.equal(job.contextDigest, sealed.digest);
    assert.equal(job.contextId, first.id);
    if (deviceId === 'B') {
      const packet = f.service.transfer(sessionId, sent.executionId, 'read', target, { deviceId });
      assert.ok('context' in packet && packet.context);
      assert.equal(packet.context.digest, sealed.digest);
      assert.equal(packet.context.entries.filter(entry => entry.text.includes('保持原接口兼容')).length, 1);
      await f.execution.action({ action: 'stop', executionId: sent.executionId }, target);
    } else {
      assert.equal(f.launched.length, 1);
      assert.equal(f.launched[0]!.id, sent.executionId);
      assert.match(await linkedContext(f.launched[0]!.contextMarkdownPath!), /保持原接口兼容/);
    }
  }
});

test('a failed conversation binding rolls back the snapshot, manifest and receipt before a target claim', async t => {
  const f = await unsentRemoteFixture(t), target = { id: 'connector-b' };
  await f.center.command({ action: 'heartbeat', deviceId: 'B', name: 'B', agents: ['codex'],
    codexProjects: [{ id: 'project-B', name: 'B', cwd: f.root, agent: 'codex' }], sessions: [] }, target);
  const { sessionId } = await f.service.create(f.sourceRemote.id, {
    requestId: randomUUID(), targetAgent: 'codex', deviceId: 'B', cwd: f.root, message: '读取原文'
  });
  const job = f.database.readTaskCenter('default').executions[0]!;
  const context = await f.worker.sourceSnapshot(job);
  const manifest = detachSnapshot(context).manifest;
  const upload = () => f.service.transfer(sessionId, job.id, 'upload', f.owner, { deviceId: 'A', manifest });
  const read = () => f.service.transfer(sessionId, job.id, 'read', target, { deviceId: 'B', readyOnly: '1' });
  const raw = rawDatabase(path.join(f.root, 'data.database-key'));
  try {
    raw.prepare("ALTER TABLE task_centers ADD CONSTRAINT reject_binding CHECK (payload NOT LIKE '%\"contextTransferred\":true%')").run();
    assert.throws(upload, { code: '23514' });
    assert.equal(f.database.readSessionContext('default', job.id), null);
    assert.equal(f.database.readContextTransfer('default', job.id), undefined);
    assert.equal(f.database.readContextManifest('default', job.id), null);
    assert.equal(read().ready, false);
    await assert.rejects(f.execution.action({ action: 'claim', executionId: job.id }, target), { statusCode: 409 });
    raw.prepare('ALTER TABLE task_centers DROP CONSTRAINT reject_binding').run();
  } finally { raw.close(); }
  assert.equal(upload().ready, true);
  assert.equal(upload().ready, true);
  const fromOldSource = f.service.transfer(sessionId, job.id, 'read', target, { deviceId: 'B', format: 'manifest-v4' });
  assert.ok('manifest' in fromOldSource && fromOldSource.manifest);
  assert.deepEqual(fromOldSource.manifest, JSON.parse(JSON.stringify(manifest)));
  assert.equal(f.database.readTaskCenter('default').executions[0]!.contextManifestVersion, 3);
  // An earlier release could commit a transfer but fail to bind the session.
  f.database.mutateTaskCenter('default', data => {
    const session = data.sessions.find(item => item.id === sessionId)!;
    session.contextId = job.contextId;
    delete session.contextTransferred;
  });
  await assert.rejects(f.execution.action({ action: 'claim', executionId: job.id }, target), { statusCode: 409 });
  assert.equal(read().ready, true);
  assert.equal(f.database.readContextTransfer('default', job.id)?.revision, 1);
  assert.equal(f.service.detail(sessionId).session.contextTransferred, true);
  await f.execution.action({ action: 'claim', executionId: job.id }, target);
  assert.equal(upload().ready, true);
  assert.equal(f.database.readTaskCenter('default').executions[0]!.status, 'launching');
});

test('unsent remote conversation chains freeze the original only on first execution', async t => {
  const f = await unsentRemoteFixture(t);
  const first = await f.service.create(f.sourceRemote.id, { requestId: randomUUID(), targetAgent: 'codex' });
  const middle = await f.service.create(first.sessionId, { requestId: randomUUID(), targetAgent: 'codex' });
  const last = await f.service.create(middle.sessionId, { requestId: randomUUID(), targetAgent: 'codex', message: '继续' });
  await f.worker.sync();
  assert.equal(f.launches.length, 1);
  assert.match(await linkedContext(f.launches[0]!.contextMarkdownPath!), /保持原接口兼容/);
  assert.equal(f.database.readTaskCenter('default').executions.find(job => job.conversationId === last.sessionId)?.status, 'completed');
  await f.worker.sync();
  assert.equal(f.launches.length, 1);
});

test('unsent cross-device chains retain the actual source and wait for full transfer', async t => {
  const f = await unsentRemoteFixture(t);
  const first = await f.service.create(f.sourceRemote.id, { requestId: randomUUID(), targetAgent: 'codex', deviceId: 'local', cwd: f.root });
  const last = await f.service.create(first.sessionId, { requestId: randomUUID(), targetAgent: 'codex', deviceId: 'local', message: '继续' });
  await f.service.preparePending();
  assert.equal(f.launched.length, 0);
  assert.equal(f.service.detail(last.sessionId).session.contextSourceDeviceId, 'A');
  await f.worker.sync();
  await f.service.preparePending();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.launched.length, 1);
  assert.match(await linkedContext(f.launched[0]!.contextMarkdownPath!), /保持原接口兼容/);
});

test('oversized remote evidence preserves the journal, reports completion and permits later jobs after restart', async t => {
  const f = await unsentRemoteFixture(t);
  const created = await f.service.create(f.sourceRemote.id, { requestId: randomUUID(), targetAgent: 'codex', message: '继续' });
  const job = f.database.readTaskCenter('default').executions.find(item => item.conversationId === created.sessionId)!;
  await f.execution.action({ action: 'claim', executionId: job.id }, f.owner);
  const contextEvents = [{ text: 'x'.repeat(4 * 1024 * 1024) }];
  f.worker.update({ ...job, status: 'completed', sessionId: 'existing-native', protocol: 'acp', contextEvents });
  await f.worker.sync();
  const saved = f.database.readTaskCenter('default').executions.find(item => item.id === job.id)!;
  assert.equal(saved.status, 'completed');
  assert.match(saved.message || '', /记录未完整同步/);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.directory, `${job.id}.json`), 'utf8')).contextEvents, contextEvents);
  await assert.rejects(f.service.create(created.sessionId, { requestId: randomUUID(), targetAgent: 'codex' }), /记录未完整同步/);
  await assert.rejects(f.execution.action({ action: 'report', executionId: job.id, report: { status: 'completed', contextEvidenceError: 'invalid' } }, { id: 'other' }), { statusCode: 403 });
  await assert.rejects(f.execution.action({ action: 'report', executionId: job.id, report: { status: 'completed', contextEvidenceError: '' } }, f.owner), { statusCode: 400 });
  const restarted = new RemoteCodexWorker(f.workerOptions);
  t.after(() => restarted.close());
  const next = await f.service.send(created.sessionId, { requestId: randomUUID(), message: '另一条消息' });
  await restarted.sync();
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].resumeSessionId, 'existing-native');
  assert.equal(f.database.readTaskCenter('default').executions.find(item => item.id === next.executionId)?.status, 'completed');
});

test('oversized remote output reports unknown status without losing the local evidence or retrying Agent commands', async t => {
  const f = await unsentRemoteFixture(t);
  const created = await f.service.create(f.sourceRemote.id, { requestId: randomUUID(), targetAgent: 'codex', message: '继续' });
  const job = f.database.readTaskCenter('default').executions.find(item => item.conversationId === created.sessionId)!;
  await f.execution.action({ action: 'claim', executionId: job.id }, f.owner);
  const output = '长回复'.repeat(800000);
  f.worker.update({ ...job, status: 'unknown', sessionId: 'uncertain-native', output });
  await f.worker.sync();
  const saved = f.database.readTaskCenter('default').executions.find(item => item.id === job.id)!;
  assert.equal(saved.status, 'unknown');
  assert.match(saved.contextEvidenceError || '', /记录未完整同步/);
  assert.equal(JSON.parse(await readFile(path.join(f.directory, `${job.id}.json`), 'utf8')).output, output);
  await f.worker.sync();
  assert.equal(f.launches.length, 0);
  await assert.rejects(f.service.send(created.sessionId, { requestId: randomUUID(), message: '不要重复执行' }), { statusCode: 409 });
});
