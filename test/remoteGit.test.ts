import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile, mkdir, realpath, symlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { databaseEnvironment, openDatabase } from '../scripts/testing/database.js';
import { createTaskCenter } from '../src/taskCenter.js';
import { createCodexExecution } from '../src/codexExecution.js';
import { createDeviceControl } from '../src/deviceControl.js';
import { createRemoteGit } from '../src/remoteGit.js';
import { sharedWorkRoute } from '../src/sharedDeviceWork.js';
import { syncRemoteGit } from '../src/remoteGitWorker.js';
import { RemoteCodexWorker } from '../src/remoteCodexWorker.js';
import { gitBranches, switchGitBranch } from '../src/taskWorkspace.js';

async function fixture(t: import('node:test').TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'remote-git-')));
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', root, ...args]);
  await git('init', '-b', 'main'); await git('config', 'user.name', 'Test'); await git('config', 'user.email', 'test@example.com');
  await writeFile(path.join(root, 'file.txt'), 'main'); await git('add', '.'); await git('commit', '-m', 'init');
  const db = openDatabase(root); db.createTenant({ id: 'default', token: 'x'.repeat(32) }); db.createTenant({ id: 'other', token: 'y'.repeat(32) });
  const owner = { id: 'owner' }, actor = { id: 'operator' };
  const projects = [{ id: 'p', name: 'Codex', cwd: root }];
  const center = createTaskCenter({ database: db, tenantId: 'default', history: { catalog: async () => ({ sessions: [], providers: [] }) } });
  await center.command({ action: 'heartbeat', deviceId: 'remote', name: 'Mac', agents: ['codex'], sessions: [], codexProjects: projects, capabilities: { gitBranches: true } }, owner);
  const service = createRemoteGit(db, 'default');
  const execution = createCodexExecution({ database: db, tenantId: 'default', workspace: () => root, runnerFactory: () => ({ projects: async () => [], close() {} }) });
  let loseReport = false;
  const worker = { deviceId: 'remote', directory: path.join(root, 'journal'), projects: async () => projects,
    request: async (_method: string, body?: unknown) => {
      const input = body as Parameters<typeof service.action>[0];
      if (loseReport && input.action === 'report') { loseReport = false; throw new Error('network lost'); }
      return service.action(input, owner);
    } };
  const input = (action: 'list' | 'create' | 'switch' = 'list', branch?: string) => ({ requestId: randomUUID(), deviceId: 'remote', projectId: 'p', action, branch });
  const device = createDeviceControl(db, 'default');
  const sync = () => syncRemoteGit(worker, device.snapshot(new URLSearchParams({ deviceId: 'remote' }), owner.id));
  t.after(async () => { execution.close(); db.close(); await rm(root, { recursive: true, force: true }); });
  return { root, git, db, owner, actor, service, execution, center, input, sync, worker, loseReport: () => { loseReport = true; } };
}

test('remote branches list, create and switch, preserving dirty files on conflict', async t => {
  const f = await fixture(t);
  const list = f.service.submit(f.input(), f.actor); await f.sync();
  assert.equal(f.service.status(list.id, f.actor).result?.current, 'main');
  const input = f.input('create', 'feature');
  const create = f.service.submit(input, f.actor); await f.sync();
  assert.equal(f.service.status(create.id, f.actor).result?.current, 'feature');
  assert.equal(f.service.submit(input, f.actor).id, create.id);
  await writeFile(path.join(f.root, 'file.txt'), 'feature'); await f.git('commit', '-am', 'feature');
  const back = f.service.submit(f.input('switch', 'main'), f.actor); await f.sync();
  assert.equal(f.service.status(back.id, f.actor).result?.current, 'main');
  await writeFile(path.join(f.root, 'file.txt'), 'unsaved');
  const conflict = f.service.submit(f.input('switch', 'feature'), f.actor); await f.sync();
  assert.equal(f.service.status(conflict.id, f.actor).status, 'failed');
  assert.match(f.service.status(conflict.id, f.actor).message!, /未强制覆盖/);
  assert.equal(await readFile(path.join(f.root, 'file.txt'), 'utf8'), 'unsaved');
});

test('refs-only remote reads preserve request identity and accept full results from older connectors', async t => {
  const f = await fixture(t), input = { ...f.input(), refsOnly: true };
  const read = f.service.submit(input, f.actor);
  assert.equal(f.service.submit(input, f.actor).refsOnly, true);
  assert.throws(() => f.service.submit({ ...input, refsOnly: false }, f.actor), { statusCode: 409 });
  assert.throws(() => f.service.submit({ ...f.input('create', 'invalid'), refsOnly: true }, f.actor), { statusCode: 400 });
  assert.throws(() => f.service.submit({ ...f.input(), refsOnly: 'true' }, f.actor), { statusCode: 400 });
  assert.throws(() => f.service.status(read.id, f.owner), { statusCode: 403 });
  assert.throws(() => createRemoteGit(f.db, 'other').status(read.id, f.actor), { statusCode: 404 });
  f.loseReport(); await assert.rejects(f.sync(), /network lost/);
  await f.git('branch', 'after-lost-report');
  await f.sync();
  const result = { repository: true, current: 'main', branches: ['main'], changes: null };
  assert.deepEqual(f.service.status(read.id, f.actor).result, result, 'replay the saved read receipt');
  for (const refsOnly of [true, false]) {
    const { id: requestId } = f.service.submit({ ...f.input(), refsOnly }, f.actor);
    f.service.action({ requestId, action: 'claim' }, f.owner);
    const report = (changes: number | null) => f.service.action({ requestId, action: 'report', status: 'completed', result: { ...result, changes } }, f.owner);
    if (!refsOnly) assert.throws(() => report(null), { statusCode: 400 });
    assert.throws(() => report(-1), { statusCode: 400 });
    assert.equal(report(3).result?.changes, 3);
  }
});

test('claim-read never reports a previous result when a pruned read ID is reused', async t => {
  const f = await fixture(t), input = { ...f.input(), refsOnly: true };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const original = f.service.submit(input, f.actor);
  await f.sync();
  assert.equal(f.service.status(original.id, f.actor).result?.current, 'main');
  t.mock.timers.tick(301_000);
  await f.center.command({ action: 'heartbeat', deviceId: 'remote', name: 'Mac', agents: ['codex'], sessions: [],
    codexProjects: await f.worker.projects(), capabilities: { gitBranches: true } }, f.owner);
  const fresh = f.service.submit({ ...f.input(), refsOnly: true }, f.actor); // Prunes old reads.
  const reused = f.service.submit(input, f.actor);
  assert.notEqual(reused.createdAt, original.createdAt);
  const claimed = f.service.action({ requestId: reused.id, action: 'claim-read', deviceId: 'remote' }, f.owner);
  const snapshot = { ...f.db.readDeviceGitState('default', 'remote'), gitRequests: [claimed] };
  await syncRemoteGit(f.worker, snapshot, { id: reused.id, started: Date.now() });
  const status = f.service.status(reused.id, f.actor);
  assert.equal(status.status, 'failed');
  assert.equal(status.result, undefined);
  await f.sync();
  assert.equal(f.service.status(fresh.id, f.actor).result?.current, 'main');
});

test('the Git worker reuses recent published roots only for reads and checks real paths every time', async t => {
  const f = await fixture(t), control = createDeviceControl(f.db, 'default');
  const params = new URLSearchParams({ deviceId: 'remote', scope: 'git' });
  let discoveries = 0, fail = false;
  const actions: string[] = [];
  const worker = new RemoteCodexWorker({ ...f.worker, workspace: f.root,
    runnerFactory: () => ({ async projects() {
      discoveries++;
      if (fail) throw new Error('project discovery failed');
      return f.worker.projects();
    }, close() {} }),
    request: (method, body) => {
      if (method === 'GET') return control.snapshot(params, f.owner.id);
      actions.push((body as { action: string }).action);
      return f.worker.request(method, body);
    } });
  t.after(() => worker.close());
  const list = async (cwd = f.root) => {
    const read = f.service.submit({ ...f.input(), cwd, refsOnly: true }, f.actor);
    await worker.syncGit();
    return f.service.status(read.id, f.actor);
  };
  await worker.projects(); // Discovery for the connector heartbeat.
  assert.equal((await list()).result?.changes, null);
  assert.equal(discoveries, 1);
  assert.deepEqual(actions, ['claim', 'report']);
  const link = path.join(f.root, 'escape');
  await symlink(path.dirname(f.root), link, 'dir');
  assert.match((await list(link)).message!, /允许的目录范围/);
  assert.equal(discoveries, 1);
  actions.length = 0;
  f.service.submit(f.input('create', 'new-branch'), f.actor);
  await worker.syncGit();
  assert.deepEqual(actions, ['claim', 'verify', 'report']);
  assert.equal(discoveries, 2);
  assert.equal((await list()).result?.current, 'new-branch');
  assert.equal(discoveries, 2, 'the project can be cached, but the branch cannot');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(60_001);
  assert.equal((await list()).status, 'completed');
  assert.equal(discoveries, 3);
  fail = true;
  await assert.rejects(worker.projects(), /discovery failed/);
  assert.equal((await list()).status, 'failed', 'a failed discovery invalidates old roots');
  fail = false;
  assert.equal((await list()).status, 'completed');
});

test('remote git enforces requester, connector, tenant and directory boundaries', async t => {
  const f = await fixture(t), input = f.input();
  assert.throws(() => f.service.submit(input, {}), { statusCode: 403 });
  const request = f.service.submit(input, f.actor);
  assert.throws(() => f.service.status('bad\0id', f.actor), { statusCode: 404 });
  assert.throws(() => f.service.action({ requestId: 'bad\0id', action: 'claim' }, f.owner), { statusCode: 404 });
  assert.throws(() => f.service.status(request.id, f.owner), { statusCode: 403 });
  assert.throws(() => f.service.action({ action: 'claim', requestId: request.id }, f.actor), { statusCode: 403 });
  const other = createRemoteGit(f.db, 'other');
  assert.throws(() => other.status(request.id, f.actor), { statusCode: 404 });
  assert.throws(() => other.submit(f.input(), f.actor), { statusCode: 404 });
  assert.throws(() => f.service.submit({ ...f.input(), cwd: '/outside' }, f.actor), { statusCode: 403 });
  assert.throws(() => f.service.submit({ ...input, action: 'create', branch: 'different' }, f.actor), { statusCode: 409 });
  assert.throws(() => f.service.submit(f.input('switch', '-f'), f.actor), { statusCode: 400 });
  f.db.mutateTaskCenter('default', data => { data.devices[0]!.capabilities = {}; });
  assert.throws(() => f.service.submit(f.input(), f.actor), /升级/);
  f.db.mutateTaskCenter('default', data => { data.devices[0]!.capabilities = { gitBranches: true }; data.devices[0]!.lastSeen = '2000-01-01'; });
  assert.throws(() => f.service.submit(f.input(), f.actor), /离线/);
});

test('remote git mutations and execution claims exclude one another', async t => {
  const f = await fixture(t);
  const request = f.service.submit(f.input('create', 'feature'), f.actor);
  assert.throws(() => f.service.action({ requestId: request.id, action: 'claim-read', deviceId: 'remote' }, f.owner), { statusCode: 409 });
  assert.equal(f.service.status(request.id, f.actor).status, 'pending');
  assert.throws(() => f.service.submit(f.input('switch', 'main'), f.actor), { statusCode: 409 });
  const task = await f.execution.targets(); assert.equal(task.projects[0]?.gitBranches, true);
  const jobId = randomUUID();
  f.db.mutateTaskCenter('default', data => { data.executions.push({ id: jobId, taskId: 'task', deviceId: 'remote', cwd: f.root, status: 'queued', title: 'task', prompt: 'test', contextVersion: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }); });
  await assert.rejects(f.execution.action({ action: 'claim', executionId: jobId }, f.owner), { statusCode: 409 });
  await f.sync(); assert.equal(f.service.status(request.id, f.actor).status, 'completed');
  await f.execution.action({ action: 'claim', executionId: jobId }, f.owner);
  assert.throws(() => f.service.submit(f.input('switch', 'main'), f.actor), /正在执行/);
  const reading = f.service.submit(f.input(), f.actor); await f.sync();
  assert.equal(f.service.status(reading.id, f.actor).result?.current, 'feature');
});

test('a targeted read rejects unrelated responses and never executes a mutation from a hint', async t => {
  const f = await fixture(t), request = f.service.submit(f.input('create', 'forbidden'), f.actor);
  const worker = new RemoteCodexWorker({ deviceId: 'remote', workspace: f.root, directory: f.worker.directory,
    runnerFactory: () => ({ projects: f.worker.projects, close() {} }),
    request: () => ({ devices: [], gitRequests: [{ ...request, status: 'running' }] }) });
  t.after(() => worker.close());
  await assert.rejects(worker.syncGit(request.id), /领取响应无效/);
  assert.deepEqual((await gitBranches(f.root)).branches, ['main']);
});

test('lost reports replay the receipt, never the Git operation; interrupted claims stay unknown', async t => {
  const f = await fixture(t);
  const request = f.service.submit(f.input('create', 'feature'), f.actor);
  f.loseReport(); await assert.rejects(f.sync(), /network lost/);
  assert.equal((await gitBranches(f.root)).current, 'feature');
  await switchGitBranch(f.root, 'main');
  await f.sync();
  assert.equal(f.service.status(request.id, f.actor).result?.current, 'feature');
  assert.equal((await gitBranches(f.root)).current, 'main');
  const interrupted = f.service.submit(f.input('create', 'never-created'), f.actor);
  const claimed = f.service.action({ action: 'claim', requestId: interrupted.id }, f.owner);
  assert.throws(() => f.service.action({ action: 'claim', requestId: interrupted.id }, f.owner), { statusCode: 409 });
  await mkdir(path.join(f.worker.directory, 'git'), { recursive: true });
  await writeFile(path.join(f.worker.directory, 'git', `${interrupted.id}.json`), JSON.stringify({ ...claimed, status: 'unknown', message: '结果待核对' }));
  await f.sync();
  assert.equal(f.service.status(interrupted.id, f.actor).status, 'running', 'another connector must not release a live claim');
  f.db.mutateTaskCenter('default', data => { data.gitRequests!.find(r => r.id === interrupted.id)!.updatedAt = '2000-01-01'; });
  await f.sync();
  assert.equal(f.service.status(interrupted.id, f.actor).status, 'unknown');
  assert.ok(!(await gitBranches(f.root)).branches.includes('never-created'));
  const expired = f.service.submit(f.input(), f.actor);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(90_001);
  assert.equal(f.service.status(expired.id, f.actor).status, 'failed');
});

test('worker revalidates the published project before touching a repository', async t => {
  const f = await fixture(t), request = f.service.submit(f.input('create', 'blocked'), f.actor);
  await syncRemoteGit({ ...f.worker, projects: async () => [] }, f.db.readTaskCenter('default'));
  assert.equal(f.service.status(request.id, f.actor).status, 'failed');
  assert.ok(!(await gitBranches(f.root)).branches.includes('blocked'));
});

test('only the requester who selected a remote directory may use it for Git', async t => {
  const f = await fixture(t);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'selected-git-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await promisify(execFile)('git', ['-C', cwd, 'init', '-b', 'main']);
  f.db.mutateTaskCenter('default', data => { data.directoryRequests = [{ id: randomUUID(), deviceId: 'remote', projectId: 'p', requestedBy: f.actor.id, status: 'completed', cwd, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]; });
  assert.throws(() => f.service.submit({ ...f.input(), cwd }, f.owner), { statusCode: 403 });
  const request = f.service.submit({ ...f.input(), cwd }, f.actor); await f.sync();
  assert.equal(f.service.status(request.id, f.actor).result?.repository, true);
});

test('common directories beneath the published project need no additional picker authorization', async t => {
  const f = await fixture(t), cwd = path.join(f.root, 'repositories', 'project');
  await mkdir(cwd, { recursive: true });
  await promisify(execFile)('git', ['-C', cwd, 'init', '-b', 'main']);
  await writeFile(path.join(cwd, 'README.md'), 'nested project');
  await promisify(execFile)('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', '.']);
  await promisify(execFile)('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);
  f.db.mutateTaskCenter('default', data => { data.sessions.push({ id: 'common', deviceId: 'remote', agent: 'codex', cwd, title: '已有仓库', updatedAt: new Date().toISOString() }); });
  assert.ok((await f.execution.targets()).projects[0].commonDirectories.includes(cwd));
  assert.equal(f.db.readTaskCenter('default').directoryRequests?.length || 0, 0);
  const list = f.service.submit({ ...f.input(), cwd: `${cwd}/` }, f.actor); await f.sync();
  assert.equal(f.service.status(list.id, f.actor).result?.current, 'main');
  const input = { ...f.input('create', 'feature/common'), cwd };
  const created = f.service.submit(input, f.actor); await f.sync();
  assert.equal(f.service.status(created.id, f.actor).result?.current, 'feature/common');
  assert.equal(f.service.submit(input, f.actor).id, created.id);
  const back = f.service.submit({ ...f.input('switch', 'main'), cwd }, f.actor); await f.sync();
  assert.equal(f.service.status(back.id, f.actor).result?.current, 'main');
});

test('directory grants are reusable across agents on the same device, but never across users or devices', async t => {
  const f = await fixture(t), cwd = await mkdtemp(path.join(os.tmpdir(), 'shared-git-grant-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await promisify(execFile)('git', ['-C', cwd, 'init', '-b', 'main']);
  const grant = { id: randomUUID(), deviceId: 'remote', projectId: 'another-agent', requestedBy: f.actor.id, status: 'completed' as const, cwd, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  f.db.mutateTaskCenter('default', data => { data.directoryRequests = [grant]; });
  assert.throws(() => f.service.submit({ ...f.input(), cwd }, f.owner), { statusCode: 403 });
  const request = f.service.submit({ ...f.input(), cwd }, f.actor); await f.sync();
  assert.equal(f.service.status(request.id, f.actor).status, 'completed');
  for (const patch of [{ deviceId: 'another-device' }, { status: 'pending' as const }, { status: 'failed' as const }]) {
    f.db.mutateTaskCenter('default', data => { data.directoryRequests = [{ ...grant, ...patch }]; });
    assert.throws(() => f.service.submit({ ...f.input(), cwd }, f.actor), { statusCode: 403 });
  }
});

test('remote directory roots reject traversal, sibling prefixes and symlinks escaping the project', async t => {
  const f = await fixture(t), outside = await mkdtemp(path.join(os.tmpdir(), 'outside-git-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await promisify(execFile)('git', ['-C', outside, 'init', '-b', 'main']);
  for (const cwd of [`${f.root}/../${path.basename(outside)}`, `${f.root}-sibling`, 'relative/repo']) {
    assert.throws(() => f.service.submit({ ...f.input(), cwd }, f.actor), { statusCode: 403 });
  }
  // An unverified history or queued execution is not a directory grant.
  f.db.mutateTaskCenter('default', data => { data.sessions.push({ id: 'untrusted', deviceId: 'remote', agent: 'codex', cwd: outside, title: '未授权路径', updatedAt: new Date().toISOString() }); });
  assert.throws(() => f.service.submit({ ...f.input(), cwd: outside }, f.actor), { statusCode: 403 });
  const link = path.join(f.root, 'escape'); await symlink(outside, link, 'dir');
  const request = f.service.submit({ ...f.input('create', 'must-not-exist'), cwd: link }, f.actor); await f.sync();
  assert.equal(f.service.status(request.id, f.actor).status, 'failed');
  assert.match(f.service.status(request.id, f.actor).message!, /允许的目录范围/);
  assert.ok(!(await gitBranches(outside)).branches.includes('must-not-exist'));
  const recovery = f.service.submit(f.input(), f.actor); await f.sync();
  assert.equal(f.service.status(recovery.id, f.actor).status, 'completed');
});

test('new tasks execute in project subdirectories or reusable selected directories without another picker', async t => {
  const f = await fixture(t), nested = path.join(f.root, 'nested'), outside = await mkdtemp(path.join(os.tmpdir(), 'selected-execution-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(nested);
  const grant = { id: randomUUID(), deviceId: 'remote', projectId: 'another-agent', requestedBy: f.actor.id, status: 'completed' as const, cwd: outside, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  f.db.mutateTaskCenter('default', data => { data.directoryRequests = [grant]; });
  const starts: string[] = [];
  const worker = new RemoteCodexWorker({ deviceId: 'remote', workspace: f.root, directory: path.join(f.root, 'execution-journal'),
    request: (method, body) => method === 'GET' ? f.center.snapshot() : f.execution.action(body as Parameters<typeof f.execution.action>[0], f.owner),
    runnerFactory: update => ({ projects: f.worker.projects, close() {}, start: async (job: { id: string; cwd: string }) => { starts.push(job.cwd); update({ ...job, status: 'completed' }); } }) });
  t.after(() => worker.close());
  for (const cwd of [nested, outside]) {
    const task = await f.center.command({ action: 'create', title: '在已允许目录执行' }, f.actor);
    const input = { taskId: task.taskId, revision: 1, projectId: 'p', deviceId: 'remote', cwd };
    if (cwd === outside) {
      await assert.rejects(f.execution.execute(input, f.owner), { statusCode: 403 });
      await assert.rejects(f.execution.execute(input), { statusCode: 403 });
    }
    const launched = await f.execution.execute(input, f.actor);
    assert.equal(f.db.readTaskCenter('default').executions.find(job => job.id === launched.executionId)?.directoryRequestId, cwd === outside ? grant.id : undefined);
    await assert.rejects(f.execution.execute(input, f.actor), { statusCode: 409 });
    await worker.sync();
    assert.equal(f.db.readTaskCenter('default').executions.find(job => job.id === launched.executionId)?.status, 'completed');
  }
  await worker.sync();
  assert.deepEqual(starts, [nested, outside]);
  const link = path.join(f.root, 'escape-execution'); await symlink(outside, link, 'dir');
  await assert.rejects(worker.validateTarget({ id: randomUUID(), projectId: 'p', cwd: link }, f.db.readTaskCenter('default')), /允许的目录范围/);
  assert.equal(f.db.readTaskCenter('other').executions, undefined);
});

test('an expired claim cannot start a delayed Git mutation', async t => {
  const f = await fixture(t), request = f.service.submit(f.input('create', 'too-late'), f.actor);
  await syncRemoteGit({ ...f.worker, projects: async () => {
    f.db.mutateTaskCenter('default', data => { data.gitRequests!.find(r => r.id === request.id)!.updatedAt = '2000-01-01'; });
    return f.worker.projects();
  } }, f.db.readTaskCenter('default'));
  assert.equal(f.service.status(request.id, f.actor).status, 'unknown');
  assert.ok(!(await gitBranches(f.root)).branches.includes('too-late'));
});

test('a slow read renews its claim before invoking Git', async t => {
  const f = await fixture(t), read = f.service.submit({ ...f.input(), refsOnly: true }, f.actor);
  const actions: string[] = [];
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await syncRemoteGit({ ...f.worker, projects: async () => {
    t.mock.timers.tick(5_000);
    return f.worker.projects();
  }, request: (method, body) => {
    actions.push((body as { action: string }).action);
    return f.worker.request(method, body);
  } }, { ...f.db.readTaskCenter('default'), gitRequests: [read] });
  assert.deepEqual(actions, ['claim', 'verify', 'report']);
  assert.equal(f.service.status(read.id, f.actor).result?.current, 'main');
});

test('list receipt transitions leave a large task-center snapshot and its revision untouched', async t => {
  const f = await fixture(t);
  f.db.mutateTaskCenter('default', data => {
    data.sessions.push({ id: 'large', deviceId: 'remote', cwd: f.root, agent: 'codex', title: 'x'.repeat(11_000_000), updatedAt: new Date().toISOString() });
  });
  const version = f.db.readTaskCenterVersion('default');
  const input = f.input();
  let wakes = 0, reports = 0;
  const unsub = f.db.remoteGitReads.subscribe('default', 'remote', () => { wakes++; });
  const unsubscribeResult = f.db.remoteGitReads.subscribeResult('default', input.requestId, () => { reports++; });
  t.after(() => { unsub(); unsubscribeResult(); });
  const pending = f.service.submit(input, f.actor);
  assert.equal(f.service.submit(input, f.actor).id, pending.id);
  assert.equal(wakes, 1);
  assert.throws(() => f.service.submit(input, f.owner), { statusCode: 403 });
  assert.throws(() => f.service.submit({ ...input, deviceId: 'different' }, f.actor), { statusCode: 409 });
  f.loseReport(); await assert.rejects(f.sync(), /network lost/);
  assert.equal(f.service.status(pending.id, f.actor).status, 'running');
  assert.equal(reports, 0, 'claim and verify do not wake the result waiter');
  assert.throws(() => f.service.action({ requestId: pending.id, action: 'claim' }, f.owner), { statusCode: 409 });
  await f.sync();
  assert.equal(f.service.status(pending.id, f.actor).result?.current, 'main');
  assert.ok(reports > 0);
  assert.deepEqual(f.db.remoteGitReads.pending('default', 'remote'), []);
  assert.equal(f.db.readTaskCenterVersion('default'), version);
  assert.deepEqual(f.db.readTaskCenter('default').gitRequests || [], []);
});

test('only pending reads from the same page, requester, project and device are superseded', async t => {
  const f = await fixture(t);
  const scope = randomUUID(), tab = randomUUID();
  const read = (sequence: number, readScope = scope, actor = f.actor) =>
    f.service.submit({ ...f.input(), readScope, readSequence: sequence }, actor);
  const first = read(1), separateTab = read(1, tab), otherActor = read(1, scope, f.owner);
  const oldClient = f.service.submit(f.input(), f.actor);
  const mutation = f.service.submit(f.input('create', 'separate-mutation'), f.actor);
  const superseded: string[] = [];
  const unsubscribe = f.db.remoteGitReads.subscribeResult('default', first.id, () => superseded.push(f.service.status(first.id, f.actor).status));
  t.after(unsubscribe);
  const current = read(3);
  assert.deepEqual(superseded, ['failed']);
  assert.equal(read(2).status, 'failed', 'older POST arrived after a newer sequence');
  assert.throws(() => f.service.action({ requestId: first.id, action: 'claim' }, f.owner), { statusCode: 409 });
  f.service.action({ requestId: current.id, action: 'claim' }, f.owner);
  read(4);
  assert.equal(f.service.status(current.id, f.actor).status, 'running');
  for (const r of [separateTab, oldClient, mutation]) assert.equal(f.service.status(r.id, f.actor).status, 'pending');
  assert.equal(f.service.status(otherActor.id, f.owner).status, 'pending');
  for (const options of [{ readScope: scope }, { readSequence: 1 }, { readScope: 'bad', readSequence: 1 }, { readScope: scope, readSequence: -1 }]) {
    assert.throws(() => f.service.submit({ ...f.input(), ...options }, f.actor), { statusCode: 400 });
  }
});

test('pre-upgrade read requests retain their status, duplicate handling and connector delivery', async t => {
  const f = await fixture(t), input = f.input(), now = new Date().toISOString();
  f.db.mutateTaskCenter('default', data => {
    data.gitRequests = [{ id: input.requestId, deviceId: input.deviceId, projectId: input.projectId, action: 'list', cwd: f.root,
      requestedBy: f.actor.id, status: 'pending', createdAt: now, updatedAt: now }];
  });
  assert.equal(f.service.submit(input, f.actor).id, input.requestId);
  assert.throws(() => f.service.submit({ ...input, deviceId: 'another' }, f.actor), { statusCode: 409 });
  assert.equal(f.db.remoteGitReads.get('default', input.requestId), undefined);
  await f.sync();
  assert.equal(f.service.status(input.requestId, f.actor).result?.current, 'main');
});

test('a superseded read in a stale connector snapshot does not delay other ready reads', async t => {
  const f = await fixture(t), readScope = randomUUID();
  const submit = (readSequence: number) => f.service.submit({ ...f.input(), readScope, readSequence }, f.actor);
  const obsolete = submit(1), latest = submit(2);
  const request = async (method: string, body?: unknown) => {
    try { return await f.worker.request(method, body); }
    catch (error) {
      if (error instanceof Error && 'statusCode' in error) Object.assign(error, { status: error.statusCode });
      throw error;
    }
  };
  await syncRemoteGit({ ...f.worker, request }, { ...f.db.readTaskCenter('default'), gitRequests: [obsolete, latest] });
  assert.equal(f.service.status(obsolete.id, f.actor).status, 'failed');
  assert.equal(f.service.status(latest.id, f.actor).result?.current, 'main');
});

test('independent servers enforce branch request IDs across both stores and current device ownership', async t => {
  const f = await fixture(t), input = f.input(), peer = openDatabase(f.root);
  t.after(() => peer.close());
  const env = { ...process.env, ...databaseEnvironment(f.root), GIT_READ_TEST_ID: input.requestId };
  const compete = `
    import { openDatabase } from './src/database.ts';
    import { createRemoteGit } from './src/remoteGit.ts';
    const db = openDatabase(process.env);
    try {
      const action = process.argv[1];
      createRemoteGit(db, 'default').submit({ requestId: process.env.GIT_READ_TEST_ID, deviceId: 'remote', projectId: 'p', action,
        ...(action === 'create' ? { branch: 'feature' } : {}) }, { id: 'operator' });
      console.log('created');
    } catch (error) { if (error.statusCode !== 409) throw error; console.log('conflict'); }
    finally { db.close(); }
  `;
  const results = await Promise.all(['list', 'create'].map(action =>
    promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', compete, action], { env, timeout: 20_000 })));
  assert.deepEqual(results.map(result => result.stdout.trim()).sort(), ['conflict', 'created']);
  const saved = Number(Boolean(f.db.remoteGitReads.get('default', input.requestId))) +
    (f.db.readTaskCenter('default').gitRequests || []).filter(r => r.id === input.requestId).length;
  assert.equal(saved, 1);

  const read = f.service.submit(f.input(), f.actor);
  assert.equal(f.db.readDeviceOwner('default', 'remote'), f.owner.id);
  peer.mutateTaskCenter('default', data => { data.devices[0].owner = 'new-owner'; });
  assert.throws(() => f.service.action({ requestId: read.id, action: 'claim' }, f.owner), { statusCode: 403 });
  assert.equal(f.service.action({ requestId: read.id, action: 'claim' }, { id: 'new-owner' }).status, 'running');
  peer.mutateTaskCenter('default', data => { data.devices[0].owner = f.owner.id; });
  assert.throws(() => f.service.action({ requestId: read.id, action: 'verify' }, { id: 'new-owner' }), { statusCode: 403 });
  assert.equal(f.service.action({ requestId: read.id, action: 'verify' }, f.owner).status, 'running');
  f.service.action({ requestId: read.id, action: 'report', status: 'failed', message: 'Git error\0detail' }, f.owner);
  assert.equal(f.service.status(read.id, f.actor).message, 'Git error\0detail');
});

test('team branch receipts use the shared worker ID, reject ambiguous personal reads and honor revocation', async t => {
  const f = await fixture(t);
  const account = await f.db.registerPersonal({ username: 'branch-device-owner', password: 'branch-device-test-password' });
  const personal = f.db.authenticateSession(account.token)!;
  const { id: team } = f.db.createWorkspace(personal, { name: '分支团队', requestId: randomUUID() });
  const teamSession = f.db.switchWorkspace({ ...personal, token: account.token }, { tenantId: team });
  const member = f.db.authenticateSession(teamSession.token)!;
  const deviceId = 'shared-laptop';
  const personalCenter = createTaskCenter({ database: f.db, tenantId: personal.tenant.id, history: { catalog: async () => ({ sessions: [], providers: [] }) } });
  await personalCenter.command({ action: 'heartbeat', deviceId, name: '开发机', agents: ['codex'], sessions: [],
    codexProjects: [{ id: 'p', name: 'Codex', cwd: f.root }], capabilities: { gitBranches: true } }, personal.user);
  const input = () => ({ ...f.input(), deviceId });
  const share = (active: boolean) => f.db.workspaceDevices.setShared(member, { deviceId }, active);
  share(true);
  const teamGit = createRemoteGit(f.db, team), personalGit = createRemoteGit(f.db, personal.tenant.id);
  const sharedActor = { id: member.user.id, sharedDeviceId: deviceId };
  const route = (id: string) => sharedWorkRoute(f.db, personal.tenant.id, personal.user.id, 'git', id, deviceId);
  const read = teamGit.submit(input(), member.user);
  assert.ok(read.workerId && read.workerId !== read.id);
  assert.equal(f.db.remoteGitReads.get(team, read.id), undefined);
  assert.equal(route(read.id), undefined);
  assert.equal(route(read.workerId)?.tenantId, team);
  assert.throws(() => teamGit.action({ action: 'claim', requestId: read.workerId }, member.user), { statusCode: 403 });
  assert.throws(() => teamGit.action({ action: 'claim', requestId: read.id }, sharedActor), { statusCode: 404 });
  assert.equal(teamGit.action({ action: 'claim', requestId: read.workerId }, sharedActor).id, read.workerId);
  assert.throws(() => share(false), { statusCode: 409 }, 'running shared read guards the device grant');
  teamGit.action({ action: 'report', requestId: read.workerId, status: 'completed', result: { repository: true, branches: ['main'], current: 'main', changes: 0 } }, sharedActor);
  assert.equal(teamGit.status(read.id, member.user).result?.current, 'main');

  const next = teamGit.submit(input(), member.user);
  const local = personalGit.submit({ ...input(), requestId: next.workerId! }, personal.user);
  assert.equal(local.status, 'pending');
  assert.throws(() => route(local.id), { statusCode: 409 }, 'the same connector ID belongs to two visible workspaces');
  share(false);
  assert.equal(route(local.id), undefined);
  assert.equal(teamGit.status(next.id, member.user).status, 'failed');
  assert.throws(() => teamGit.action({ action: 'claim', requestId: next.workerId }, sharedActor), { statusCode: 403 });
  assert.equal(personalGit.action({ action: 'claim', requestId: local.id }, personal.user).status, 'running');
});
