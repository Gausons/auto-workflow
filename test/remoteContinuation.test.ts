import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCodexExecution } from '../src/codexExecution.js';
import { createTaskCenter } from '../src/taskCenter.js';
import { openDatabase } from '../scripts/testing/database.js';
import { RemoteCodexWorker } from '../src/remoteCodexWorker.js';
import { runDeviceControl } from '../src/deviceControlClient.js';
import { remoteContinuationProject } from '../src/remoteSession.js';

type Service = ReturnType<typeof createCodexExecution>;
type Options = ConstructorParameters<typeof RemoteCodexWorker>[0];
type Report = Parameters<Parameters<NonNullable<Options['runnerFactory']>>[0]>[0];

async function fixture(t: import('node:test').TestContext, nested = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'remote-continuation-'));
  const cwd = nested ? path.join(root, 'Work', 'yonclaw1.0') : root;
  await mkdir(cwd, { recursive: true });
  const db = openDatabase();
  db.createTenant({ id: 'default', token: 'x'.repeat(32) });
  db.createTenant({ id: 'other', token: 'y'.repeat(32) });
  const owner = { id: 'connector-owner' }, nativeId = randomUUID();
  const center = createTaskCenter({ database: db, tenantId: 'default', history: { catalog: async () => ({ sessions: [], providers: [] }) } });
  const heartbeat = { action: 'heartbeat', deviceId: 'remote', name: '开发机', agents: ['codex'], capabilities: { resumeCodex: true },
    sessions: [{ nativeId, agent: 'codex', title: '原会话', cwd }], codexProjects: [{ id: 'p', name: '项目', agent: 'codex', cwd: root }] };
  await center.command(heartbeat, owner);
  const session = db.readTaskCenter('default').sessions[0]!;
  const service = createCodexExecution({ database: db, tenantId: 'default', workspace: () => root, runnerFactory: () => ({ projects: async () => [], start() { assert.fail('must not execute on server'); }, close() {} }) });
  const started: Report[] = [], responses: string[] = [];
  let update: (job: Report) => void = () => {};
  let invalidSource = false;
  const workerOptions: Options = { deviceId: 'remote', workspace: root, directory: path.join(root, 'journal'),
    contextSource: { catalog: async () => ({ sessions: invalidSource ? [] : [{ id: session.id, sessionId: nativeId, agent: 'codex', cwd }] }), delivery: { detail: async () => { throw new Error('unused'); }, record: async () => { throw new Error('should not read transcript for native resume'); } } },
    request: (method, body) => method === 'GET' ? center.snapshot() : service.action(body as Parameters<Service['action']>[0], owner),
    runnerFactory: callback => {
      update = callback;
      return { projects: async () => heartbeat.codexProjects, start(job: Report) { started.push(job); callback({ ...job, threadId: nativeId, status: 'running' }); },
        async respond(id: string) { responses.push(id); }, async stop(id: string) { callback({ ...started.find(job => job.id === id)!, threadId: nativeId, status: 'interrupted' }); }, async reconcile() {}, close() {} };
    } };
  const workers: RemoteCodexWorker[] = [];
  const worker = () => { const value = new RemoteCodexWorker(workerOptions); workers.push(value); return value; };
  t.after(async () => { workers.forEach(item => item.close()); service.close(); db.close(); await rm(root, { recursive: true, force: true }); });
  return { root, db, owner, nativeId, center, heartbeat, session, service, started, responses, worker, workerOptions, update: (job: Report) => update(job), invalidateSource: () => { invalidSource = true; } };
}

for (const nested of [false, true]) test(`remote original-session sends are tenant-scoped, idempotent and mutually exclusive (${nested ? 'nested repository' : 'project root'})`, async t => {
  const f = await fixture(t, nested), input = { requestId: randomUUID(), message: '继续检查' };
  const [first, duplicate] = await Promise.all([f.service.continueHistory(f.session.id, input), f.service.continueHistory(f.session.id, input)]);
  assert.deepEqual(first, duplicate);
  assert.equal(f.db.readTaskCenter('default').executions.length, 1);
  await assert.rejects(f.service.continueHistory(f.session.id, { ...input, message: '不同指令' }), { statusCode: 409 });
  await assert.rejects(f.service.continueHistory(f.session.id, { ...input, requestId: randomUUID() }), { statusCode: 409 });
  await assert.rejects(f.service.action({ action: 'claim', executionId: first.executionId }, { id: 'other-owner' }), { statusCode: 403 });
  const other = createCodexExecution({ database: f.db, tenantId: 'other', workspace: () => f.root, history: { detail: async () => { throw Object.assign(new Error('not found'), { statusCode: 404 }); }, resolveSource: async () => { throw Object.assign(new Error('not found'), { statusCode: 404 }); } }, runnerFactory: () => ({ close() {} }) });
  t.after(() => other.close());
  await assert.rejects(other.continueHistory(f.session.id, input), { statusCode: 404 });
  await assert.rejects(other.historyExecution(f.session.id), { statusCode: 404 });
  const worker = f.worker();
  await Promise.all([worker.sync(), worker.sync()]);
  assert.equal(f.started.length, 1);
  assert.equal(f.started[0]?.resumeThreadId, f.nativeId);
  assert.equal(f.started[0]?.cwd, f.session.cwd);
  assert.equal(f.started[0]?.projectId, 'p');
  assert.equal(f.started[0]?.protocol, 'legacy');
  await assert.rejects(f.service.action({ action: 'report', executionId: first.executionId, report: { status: 'running', threadId: randomUUID() } }, f.owner), { statusCode: 409 });
  f.update({ ...f.started[0]!, threadId: f.nativeId, status: 'waiting', request: { method: 'item/commandExecution/requestApproval', params: { command: 'test' } } });
  await worker.sync();
  await f.service.action({ action: 'respond', executionId: first.executionId, decision: 'decline' });
  await worker.sync(); await worker.sync();
  assert.equal(f.responses.length, 1);
  await f.service.action({ action: 'stop', executionId: first.executionId });
  await worker.sync();
  assert.equal((await f.service.historyExecution(f.session.id)).execution?.status, 'interrupted');
  await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '下一轮' });
  await worker.sync();
  assert.equal(f.started.length, 2);
  assert.equal(f.started[1]?.resumeThreadId, f.nativeId);
});

test('original-session continuation matches allowed roots across device path formats without granting sibling paths', async t => {
  const f = await fixture(t);
  const data = f.db.readTaskCenter('default'), device = data.devices.find(item => item.id === 'remote')!;
  for (const [root, cwd, allowed] of [
    ['/Users/dev', '/Users/dev/Work/yonclaw1.0', true],
    ['/Users/dev', '/Users/dev-other/repo', false],
    ['/Users/dev', '/Users/dev/../other/repo', false],
    ['/Users/dev', 'relative/repo', false],
    ['C:\\Users\\dev', 'c:\\Users\\dev\\Work\\repo', true],
    ['C:\\Users\\dev', 'D:\\Users\\dev\\repo', false],
    ['C:\\Users\\dev', 'C:\\Users\\dev-other\\repo', false]
  ] as const) {
    device.codexProjects = [{ id: 'root', name: '允许目录', agent: 'codex', cwd: root }];
    assert.equal(Boolean(remoteContinuationProject(data, { ...f.session, cwd })), allowed, cwd);
  }
  device.codexProjects = [
    { id: 'root', name: '根目录', agent: 'codex', cwd: f.root },
    { id: 'exact', name: '项目', agent: 'codex', cwd: path.join(f.root, 'repo') }
  ];
  assert.equal(remoteContinuationProject(data, { ...f.session, cwd: path.join(f.root, 'repo') })?.id, 'exact');
  device.codexProjects = [{ id: 'claude', name: 'Claude', agent: 'claude', cwd: f.root }];
  assert.equal(remoteContinuationProject(data, f.session), undefined);
});

test('native continuation rejects a symlink escaping the advertised root before starting an Agent', async t => {
  const f = await fixture(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'continuation-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const cwd = path.join(f.root, 'escape');
  await symlink(outside, cwd, 'dir');
  await f.center.command({ ...f.heartbeat, sessions: [{ ...f.heartbeat.sessions[0]!, cwd }] }, f.owner);
  await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续原会话' });
  const worker = f.worker();
  await worker.sync(); await worker.sync();
  assert.equal(f.started.length, 0);
  const failed = (await f.service.historyExecution(f.session.id)).execution;
  assert.equal(failed?.status, 'failed');
  assert.match(failed?.message || '', /允许的目录范围/);
});

test('old, sync-only and archived devices cannot expose native resume', async t => {
  const f = await fixture(t);
  assert.ok(remoteContinuationProject(f.db.readTaskCenter('default'), f.session));
  for (const heartbeat of [{ ...f.heartbeat, capabilities: undefined }, { ...f.heartbeat, codexProjects: [] }, { ...f.heartbeat, sessions: [{ ...f.heartbeat.sessions[0], archived: true }] }]) {
    await f.center.command(heartbeat, f.owner);
    const data = f.db.readTaskCenter('default');
    assert.equal(remoteContinuationProject(data, data.sessions[0]!), undefined);
    await assert.rejects(f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' }), { statusCode: 409 });
  }
});

test('missing native history fails before execution and does not block later syncs', async t => {
  const f = await fixture(t);
  await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
  f.invalidateSource();
  const worker = f.worker(); await worker.sync(); await worker.sync();
  assert.equal(f.started.length, 0);
  assert.equal((await f.service.historyExecution(f.session.id)).execution?.status, 'failed');
  assert.match((await f.service.historyExecution(f.session.id)).execution?.message || '', /原会话不存在/);
});

test('restart preserves unknown execution and does not repeat an uncertain approval', async t => {
  const f = await fixture(t);
  const { executionId } = await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
  const worker = f.worker(); await worker.sync();
  f.update({ ...f.started[0]!, threadId: f.nativeId, status: 'waiting', request: { method: 'permission' } }); await worker.sync();
  await f.service.action({ action: 'respond', executionId, decision: 'accept' });
  // Model a process crash after durable receipt but before final state/report.
  worker.runner.respond = async () => { throw new Error('connection lost'); };
  const request = worker.request;
  worker.request = (method, body, endpoint) => { if (method === 'POST') throw new Error('offline'); return request(method, body, endpoint); };
  await assert.rejects(worker.sync(), /offline/);
  const receipt = JSON.parse(await readFile(path.join(f.root, 'journal', `control-${executionId}.json`), 'utf8')) as { id: string };
  assert.ok(receipt.id);
  // A crash can leave the old execution journal even though receipt is durable.
  await writeFile(path.join(f.root, 'journal', `${executionId}.json`), JSON.stringify({ ...f.started[0], status: 'waiting', threadId: f.nativeId }));
  worker.close();
  const restarted = f.worker(); await restarted.sync();
  assert.equal(f.started.length, 1); assert.equal(f.responses.length, 0);
  const job = (await f.service.historyExecution(f.session.id)).execution;
  assert.equal(job?.status, 'unknown'); assert.equal(job?.control, null);
  assert.match(job?.controlError || '', /不会自动重复提交/);
});

test('terminal receipts survive a lost reply, skip acknowledged journals and never refresh old activity', async t => {
  const f = await fixture(t);
  const { executionId } = await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '第一轮' });
  const worker = f.worker();
  await worker.sync();
  const request = worker.request;
  let replay!: Parameters<Service['action']>[0];
  worker.request = async (method, body, endpoint) => {
    replay = body as Parameters<Service['action']>[0];
    await request(method, body, endpoint);
    throw new Error('lost response');
  };
  const report = { ...f.started[0]!, status: 'completed', threadId: f.nativeId, output: '第一轮结束', releaseStatus: 'released' as const };
  worker.update(report);
  await assert.rejects(worker.flush(), /lost response/);
  worker.close();
  const before = f.db.readTaskCenter('default');
  assert.equal(replay.executionId, executionId);
  await assert.rejects(f.service.action(replay, { id: 'other-owner' }), { statusCode: 403 });
  await assert.rejects(f.service.action(replay, { ...f.owner, connectorDeviceId: 'wrong-device' }), { statusCode: 403 });
  let reports = 0;
  f.workerOptions.request = (method, body, endpoint) => {
    if (method === 'POST') reports++;
    return request(method, body, endpoint);
  };
  const restarted = f.worker();
  await restarted.sync();
  assert.equal(reports, 1);
  assert.deepEqual(f.db.readTaskCenter('default'), before);
  restarted.close();
  await f.worker().sync();
  assert.equal(reports, 1, 'acknowledged terminal journal is not uploaded again');
  assert.equal(f.started.length, 1);
  const second = await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '第二轮' });
  const later = f.db.readTaskCenter('default');
  await f.service.action({ ...replay, report: { ...replay.report, releaseStatus: 'releasing' } }, f.owner);
  const after = f.db.readTaskCenter('default');
  assert.equal(after.executions[0].updatedAt, before.executions[0].updatedAt);
  assert.equal(after.executions[0].releaseStatus, 'released');
  assert.equal(after.executions[1].id, second.executionId);
  assert.deepEqual(after.tasks, later.tasks);
});

test('connector restart preserves a finished turn and reports interrupted cleanup for verification', async t => {
  const f = await fixture(t);
  await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
  const worker = f.worker();
  await worker.sync();
  worker.update({ ...f.started[0]!, status: 'completed', threadId: f.nativeId, output: '已完成', releaseStatus: 'releasing' });
  await worker.flush();
  worker.close();
  await f.worker().sync();
  const saved = f.db.readTaskCenter('default').executions[0];
  assert.equal(saved.status, 'completed');
  assert.equal(saved.output, '已完成');
  assert.equal(saved.releaseStatus, 'failed');
  assert.equal(f.started.length, 1);
  await assert.rejects(f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' }), { statusCode: 409 });
});

test('a missing release journal cannot leave a finished remote turn stuck or replace its output', async t => {
  const f = await fixture(t);
  const { executionId } = await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
  const worker = f.worker();
  await worker.sync();
  worker.update({ ...f.started[0]!, status: 'completed', threadId: f.nativeId, output: '原始结果', releaseStatus: 'releasing' });
  await worker.flush();
  await worker.close();
  const before = f.db.readTaskCenter('default').executions[0];
  f.workerOptions.directory = path.join(f.root, 'empty');
  await f.worker().sync();
  const saved = f.db.readTaskCenter('default').executions[0];
  assert.equal(saved.status, 'completed');
  assert.equal(saved.output, '原始结果');
  assert.equal(saved.updatedAt, before.updatedAt);
  assert.equal(saved.releaseStatus, 'failed');
  assert.equal(f.started.length, 1);
  await f.service.action({ action: 'report', executionId, report: { status: 'completed', releaseStatus: 'released' } }, f.owner);
  assert.equal(f.db.readTaskCenter('default').executions[0].releaseStatus, 'released');
});

test('graceful connector shutdown publishes unknown without restarting the agent', async t => {
  const f = await fixture(t);
  await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
  const worker = f.worker(); await worker.sync(); await worker.shutdown();
  assert.equal((await f.service.historyExecution(f.session.id)).execution?.status, 'unknown');
  const restarted = f.worker(); await restarted.sync(); assert.equal(f.started.length, 1);
});

test('stop and approval remain available while a native directory picker is waiting', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const { executionId } = await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
  const worker = f.worker(); await worker.sync();
  f.update({ ...f.started[0]!, threadId: f.nativeId, status: 'waiting', request: { method: 'permission' } }); await worker.sync();
  let enter!: () => void, release!: (cwd: string) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const selected = new Promise<string>(resolve => { release = resolve; });
  worker.directoryPicker = async () => { enter(); return selected; };
  const original = worker.request;
  worker.request = (method, body, endpoint) => endpoint === '/api/task-center/directory-action'
    ? f.service.directoryAction(body as Parameters<Service['directoryAction']>[0], f.owner) : original(method, body, endpoint);
  await f.service.pickDirectory({ deviceId: 'remote', projectId: 'p' }, f.owner);
  const busy = worker.sync(); await entered;
  try {
    await f.service.action({ action: 'respond', executionId, decision: 'decline' });
    await Promise.all([worker.syncControls(), worker.syncControls()]);
    assert.equal(f.responses.length, 1);
    await f.service.action({ action: 'stop', executionId });
    await Promise.all([worker.syncControls(), worker.syncControls()]);
    assert.equal((await f.service.historyExecution(f.session.id)).execution?.status, 'interrupted');
    assert.equal(f.started.length, 1);
  } finally { release(f.root); await busy; }
});

test('oversized failure messages preserve the full journal without blocking other work across restarts', async t => {
  const f = await fixture(t);
  const first = await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '第一轮' });
  const worker = f.worker();
  await worker.sync();
  const message = '失败原因' + 'x'.repeat(3000) + '尾部';
  f.update({ ...f.started[0]!, threadId: f.nativeId, status: 'failed', message });
  await worker.sync();
  const saved = f.db.readTaskCenter('default').executions[0]!;
  assert.equal(saved.status, 'failed');
  assert.ok(saved.message && saved.message.length <= 2000);
  assert.match(saved.message, /失败原因.*截断.*尾部/s);
  const journal = JSON.parse(await readFile(path.join(f.root, 'journal', first.executionId + '.json'), 'utf8')) as Report;
  assert.equal(journal.message, message);
  await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '第二轮' });
  worker.close();
  const restarted = f.worker();
  await restarted.sync(); await restarted.sync();
  assert.deepEqual(f.started.map(job => job.prompt), ['第一轮', '第二轮']);
});

test('one rejected report does not prevent unrelated jobs, and a new report can repair it', async t => {
  const f = await fixture(t);
  const worker = f.worker(), id = randomUUID();
  const request = worker.request;
  let rejected = 0, recovered = 0;
  const warnings = t.mock.method(console, 'warn', () => {});
  worker.request = (method, body, endpoint) => {
    if (method === 'POST' && (body as { executionId: string }).executionId === id) {
      if ((body as { report: Report }).report.message === 'corrected') { recovered++; return {}; }
      rejected++; throw Object.assign(new Error('bad report'), { status: 400 });
    }
    return request(method, body, endpoint);
  };
  worker.update({ id, deviceId: 'remote', status: 'failed', message: 'invalid' });
  await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '正常消息' });
  await worker.sync(); await worker.sync();
  assert.equal(f.started.length, 1);
  assert.equal(rejected, 1);
  assert.match(JSON.stringify(warnings.mock.calls[0]?.arguments), /400/);
  worker.update({ id, deviceId: 'remote', status: 'failed', message: 'corrected' });
  await worker.flush();
  assert.equal(recovered, 1);
  for (const status of [401, 403, 503]) {
    worker.request = () => { throw Object.assign(new Error('unavailable'), { status }); };
    worker.update({ id, status: 'unknown' });
    await assert.rejects(worker.flush(), { status });
    assert.ok(worker.pending.has(id));
  }
});

test('feedback never overtakes a newer output that is still being journaled', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
  const worker = f.worker(); await worker.sync();
  let releaseFirst!: () => void, releaseSecond!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const second = new Promise<void>(resolve => { releaseSecond = resolve; });
  const persist = worker.persist.bind(worker);
  worker.persist = async job => {
    if (job.output === '第一段') await first;
    if (job.output === '第二段') await second;
    await persist(job);
  };
  f.update({ ...f.started[0]!, threadId: f.nativeId, status: 'running', output: '第一段' });
  const flushing = worker.flush();
  f.update({ ...f.started[0]!, threadId: f.nativeId, status: 'running', output: '第二段' });
  try {
    releaseFirst(); await flushing;
    assert.equal((await f.service.historyExecution(f.session.id)).execution?.output, '第一段');
    const journal = JSON.parse(await readFile(path.join(f.root, 'journal', `${f.started[0]!.id}.json`), 'utf8')) as Report;
    assert.equal(journal.output, '第一段');
  } finally { releaseFirst(); releaseSecond(); await worker.flush(); }
  assert.equal((await f.service.historyExecution(f.session.id)).execution?.output, '第二段');
  assert.equal(f.started.length, 1);
});

test('persisted output wakes feedback immediately while bulk work waits for a directory picker', { timeout: 10_000 }, async t => {
  const f = await fixture(t), stop = new AbortController();
  await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
  let wake = () => {}, enter!: () => void, release!: (cwd: string) => void, reported!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const selected = new Promise<string>(resolve => { release = resolve; });
  const feedback = new Promise<void>(resolve => { reported = resolve; });
  f.workerOptions.onPending = () => wake();
  const worker = f.worker(); await worker.sync();
  worker.directoryPicker = async () => { enter(); return selected; };
  const original = worker.request;
  worker.request = async (method, body, endpoint) => {
    if (endpoint === '/api/task-center/directory-action') return f.service.directoryAction(body as Parameters<Service['directoryAction']>[0], f.owner);
    const result = await original(method, body, endpoint);
    if (method === 'POST' && body && typeof body === 'object' && 'report' in body && (body.report as Report).output === '即时反馈') {
      const saved = JSON.parse(await readFile(path.join(f.root, 'journal', `${f.started[0]!.id}.json`), 'utf8')) as Report;
      assert.equal(saved.output, '即时反馈', 'feedback follows durable journal persistence'); reported();
    }
    return result;
  };
  await f.service.pickDirectory({ deviceId: 'remote', projectId: 'p' }, f.owner);
  const running = runDeviceControl({ signal: stop.signal, pollMs: 60_000, onControlsWake: notify => { wake = notify; },
    work: () => worker.sync(), controls: () => worker.syncControls(), async heartbeat() {}, onError(error) { throw error; },
    async subscribe(_wake, signal) { await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })); }
  });
  try {
    await entered;
    f.update({ ...f.started[0]!, threadId: f.nativeId, status: 'running', output: '即时反馈' });
    await feedback;
    assert.equal((await f.service.historyExecution(f.session.id)).execution?.output, '即时反馈');
    assert.equal(f.started.length, 1);
  } finally { release(f.root); stop.abort(); await running; }
});

test('stop during preparation cancels before sending an Agent instruction and survives restart', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const { executionId } = await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
  const worker = f.worker();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const prepared = new Promise<void>(resolve => { release = resolve; });
  const validate = worker.validateTarget.bind(worker);
  worker.validateTarget = async (job, snapshot) => { enter(); await prepared; return validate(job, snapshot); };
  const busy = worker.sync(); await entered;
  try {
    await f.service.action({ action: 'stop', executionId });
    await Promise.all([worker.syncControls(), worker.syncControls()]);
    assert.equal((await f.service.historyExecution(f.session.id)).execution?.status, 'interrupted');
  } finally { release(); await busy; }
  assert.equal(f.started.length, 0);
  const saved = JSON.parse(await readFile(path.join(f.root, 'journal', `${executionId}.json`), 'utf8')) as Report;
  assert.equal(saved.status, 'interrupted');
  worker.close(); await f.worker().sync(); assert.equal(f.started.length, 0);
});

test('shutdown reports a cancelled directory selection after aborting the picker', { timeout: 10_000 }, async t => {
  const f = await fixture(t), stop = new AbortController();
  f.workerOptions.signal = stop.signal;
  const worker = f.worker();
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  worker.directoryPicker = async () => {
    enter();
    return new Promise<string>((_resolve, reject) => stop.signal.addEventListener('abort', () => reject(new Error('picker aborted')), { once: true }));
  };
  const original = worker.request;
  worker.request = (method, body, endpoint) => endpoint === '/api/task-center/directory-action'
    ? f.service.directoryAction(body as Parameters<Service['directoryAction']>[0], f.owner) : original(method, body, endpoint);
  const selection = await f.service.pickDirectory({ deviceId: 'remote', projectId: 'p' }, f.owner);
  assert.ok('requestId' in selection);
  const busy = worker.sync(); await entered;
  stop.abort(); await assert.rejects(busy, /picker aborted/);
  assert.equal(f.service.directoryStatus({ requestId: selection.requestId }, f.owner).status, 'selecting');
  await worker.shutdown();
  assert.equal(f.service.directoryStatus({ requestId: selection.requestId }, f.owner).status, 'cancelled');
  assert.equal(f.started.length, 0);
});

test('a lost control report response retries the receipt without repeating the approval', async t => {
  const f = await fixture(t);
  const { executionId } = await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
  const worker = f.worker(); await worker.sync();
  f.update({ ...f.started[0]!, threadId: f.nativeId, status: 'waiting', request: { method: 'permission' } }); await worker.sync();
  await f.service.action({ action: 'respond', executionId, decision: 'accept' });
  const original = worker.request;
  let lost = false;
  worker.request = async (method, body, endpoint) => {
    const result = await original(method, body, endpoint);
    if (!lost && method === 'POST' && body && typeof body === 'object' && 'controlAck' in body && body.controlAck) {
      lost = true; throw new Error('report response lost');
    }
    return result;
  };
  await assert.rejects(worker.syncControls(), /report response lost/);
  await Promise.all([worker.syncControls(), worker.syncControls()]);
  assert.equal(f.responses.length, 1);
  assert.equal(f.db.readTaskCenter('default').executions[0].control, null);
  assert.equal(worker.pending.size, 0);
});


test('device journal binding rejects cross-server, tenant and user reuse', async t => {
  const { bindDeviceConnection } = await import('../src/deviceConnectionIdentity.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'device-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const identity = { origin: 'https://workbench.example.com', tenantId: 'team', userId: 'owner' };
  await bindDeviceConnection(root, identity); await bindDeviceConnection(root, identity);
  for (const changed of [{ ...identity, origin: 'https://other.example.com' }, { ...identity, tenantId: 'other' }, { ...identity, userId: 'other' }]) {
    await assert.rejects(bindDeviceConnection(root, changed), /状态目录属于其他/);
  }
});


test('connector rejects a forged working directory and a changed native history directory', async t => {
  for (const change of ['project', 'history']) await t.test(change, async child => {
    const f = await fixture(child);
    const { executionId } = await f.service.continueHistory(f.session.id, { requestId: randomUUID(), message: '继续' });
    if (change === 'project') f.db.mutateTaskCenter('default', data => { data.executions.find(job => job.id === executionId)!.cwd = path.dirname(f.root); });
    else f.workerOptions.contextSource!.catalog = async () => ({ sessions: [{ id: f.session.id, sessionId: f.nativeId, agent: 'codex', cwd: path.dirname(f.root) }] });
    await f.worker().sync();
    assert.equal(f.started.length, 0);
    assert.equal((await f.service.historyExecution(f.session.id)).execution?.status, 'failed');
  });
});
