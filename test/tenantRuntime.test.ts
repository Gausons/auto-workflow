import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { once } from 'node:events';
import { setImmediate as settle } from 'node:timers/promises';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp, openDatabase } from '../scripts/testing/database.js';
import { createTenantRuntime } from '../src/tenantRuntime.js';
import { createIssueSource } from '../src/issueSources/index.js';

interface ApiData { token?: string; error?: string; [key: string]: unknown }

test('closing an idle tenant never rewrites a peer’s newer issue snapshot', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tenant-close-'));
  const db = openDatabase(rootDir), peer = openDatabase(rootDir);
  t.after(async () => { db.close(); peer.close(); await rm(rootDir, { recursive: true, force: true }); });
  const tenant = db.createTenant({ id: 'demo', token: 't'.repeat(43) })!;
  const environment = { LOCAL_EXECUTION_ENABLED: 'false', ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/nonexistent/codex' };
  const key = createIssueSource({ environment, config: {} }).storageScope;
  const store = peer.createStore(tenant.id);
  await store.writeUserState(key, { bugs: [{ id: 'old' }] });
  const runtime = createTenantRuntime({ database: db, tenant, environment, rootDir });
  await store.writeUserState(key, { bugs: [{ id: 'updated' }, { id: 'new' }] });
  const fresh = store.readUserState(key);
  await runtime.close();
  assert.deepEqual(store.readUserState(key), fresh);
});

test('idle tenant checks ignore unrelated commits but wake for its own pending work', async t => {
  const db = openDatabase();
  t.after(() => db.close());
  const tenant = db.createTenant({ id: 'demo', token: 'a'.repeat(43) })!;
  db.createTenant({ id: 'other', token: 'b'.repeat(43) });
  const chats = t.mock.method(db, 'hasRunningGroupChat');
  const conversations = t.mock.method(db, 'readConversationExecutionCandidates');
  const sessions = t.mock.method(db, 'readConversationSessionCandidates');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runtime = createTenantRuntime({ database: db, tenant, rootDir: os.tmpdir(),
    environment: { LOCAL_EXECUTION_ENABLED: 'false', ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/nonexistent/codex' } });
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
  const counts = () => [chats, conversations, sessions].map(fn => fn.mock.callCount());
  const createTask = (id: string) => db.mutateTaskCenter(id, data => {
    const at = new Date().toISOString();
    data.tasks.push({ id: 't', title: 'demo', status: 'ready', revision: 1, contextVersion: 1, sessionIds: [], events: [], createdAt: at, updatedAt: at });
  });
  try {
    await advance(1500);
    assert.deepEqual(counts(), [1, 1, 1]);
    createTask('other');
    await advance(15_000);
    assert.deepEqual(counts(), [1, 1, 1]);
    createTask('demo');
    await advance(1500);
    assert.deepEqual(counts(), [1, 2, 2]);
  } finally { await runtime.close(); }
  db.mutateTaskCenter('demo', data => { data.tasks[0].revision++; });
  await advance(60_000);
  assert.deepEqual(counts(), [1, 2, 2]);
});

test('an in-flight sync cannot replace a newer snapshot, and a subsequent refresh sees the committed state', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tenant-sync-'));
  const environment = {
    DEFAULT_TENANT_TOKEN: 's'.repeat(43), JIRA_BASE_URL: 'https://jira.example.com', JIRA_ACCESS_TOKEN: 'synthetic',
    JIRA_JQL: 'project = TEST', ENABLE_AI_ASSIGNMENT: 'false', LOCAL_EXECUTION_ENABLED: 'false',
    ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/nonexistent/codex'
  };
  const app = createApp({ rootDir, environment }), peer = openDatabase(rootDir);
  t.after(async () => { await app.close(); peer.close(); await rm(rootDir, { recursive: true, force: true }); });
  const store = peer.createStore('default');
  const key = createIssueSource({ environment, config: {} }).storageScope;
  const originalFetch = globalThis.fetch;
  let searches = 0;
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    assert.match(input, /^https:\/\/jira\.example\.com\//);
    if (++searches === 1) await store.writeUserState(key, { bugs: [{ id: 'new' }] });
    return Response.json({ isLast: true, issues: [] });
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const request = (route: string, token: string, body?: unknown) => originalFetch(`http://127.0.0.1:${address.port}/api/${route}`, {
    method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const credentials = { username: 'owner', password: 'tenant-runtime-password' };
  assert.equal((await request('auth/setup', environment.DEFAULT_TENANT_TOKEN, credentials)).status, 201);
  const { token } = await (await request('auth/login', '', { ...credentials, tenantId: 'default' })).json() as { token: string };
  assert.equal((await request('sync', token, {})).status, 409);
  assert.deepEqual(store.readUserState(key).bugs, [{ id: 'new' }]);
  const current = await (await request('bootstrap', token)).json() as { bugs: unknown[] };
  assert.deepEqual(current.bugs, [{ id: 'new' }]);
  await store.writeUserState(key, { bugs: [{ id: 'newer' }] });
  assert.equal((await request('sync', token, {})).status, 409);
  assert.equal(searches, 1);
  assert.equal((await request('sync', token, {})).status, 200);
  assert.deepEqual(store.readUserState(key).bugs, []);
});

test('defect sync protects its settings without blocking independent session and device requests', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tenant-runtime-'));
  const setupToken = 'tenant-runtime-setup-'.repeat(3);
  const originalFetch = globalThis.fetch;
  let releaseSync: (() => void) | undefined;
  let syncStarted: (() => void) | undefined;
  const syncGate = new Promise<void>(resolve => { releaseSync = resolve; });
  const started = new Promise<void>(resolve => { syncStarted = resolve; });
  globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith('https://jira.example.com/')) return originalFetch(input, init);
    syncStarted?.();
    await syncGate;
    return Response.json({ isLast: true, issues: [] });
  };
  const app = createApp({ rootDir, environment: {
    DEFAULT_TENANT_TOKEN: setupToken,
    ISSUE_PROVIDER: 'jira',
    JIRA_BASE_URL: 'https://jira.example.com',
    JIRA_JQL: 'project = TEST',
    JIRA_EMAIL: 'test@example.com',
    JIRA_API_TOKEN: 'test-token',
    ENABLE_AI_ASSIGNMENT: 'false',
    LOCAL_EXECUTION_ENABLED: 'false',
    IDE_HISTORY_CODEX_DIR: path.join(rootDir, 'missing-codex-history'),
    IDE_HISTORY_CLAUDE_DIR: path.join(rootDir, 'missing-claude-history')
  } });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    releaseSync?.();
    globalThis.fetch = originalFetch;
    await app.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  async function request(route: string, method = 'GET', body?: unknown, token?: string) {
    const response = await originalFetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() as ApiData };
  }

  assert.equal((await request('/api/auth/setup', 'POST', { username: 'owner', password: 'tenant-runtime-password' }, setupToken)).status, 201);
  const login = await request('/api/auth/login', 'POST', { tenantId: 'default', username: 'owner', password: 'tenant-runtime-password' });
  assert.ok(login.data.token);

  const syncing = request('/api/sync', 'POST', undefined, login.data.token);
  await started;
  const read = await request('/api/task-center', 'GET', undefined, login.data.token);
  assert.equal(read.status, 200, JSON.stringify(read.data));
  const competingWrite = await request('/api/scheduler', 'POST', { enabled: false }, login.data.token);
  assert.equal(competingWrite.status, 409);
  assert.equal(competingWrite.data.error, 'tenant_busy');

  const post = (route: string, body: unknown) => request(route, 'POST', body, login.data.token);
  const locations = ['dev-a', 'dev-b'].map(deviceId => ({ deviceId, projectId: 'project', cwd: '/' + deviceId + '/repo' }));
  await Promise.all(locations.map(async target => {
    const heartbeat = await post('/api/task-center', {
      action: 'heartbeat', deviceId: target.deviceId, name: target.deviceId, agents: ['codex'], capabilities: { gitBranches: true },
      codexProjects: [{ id: target.projectId, name: '项目', cwd: target.cwd }],
      sessions: [{ nativeId: randomUUID(), agent: 'codex', cwd: target.cwd, title: '来源 ' + target.deviceId }]
    });
    assert.equal(heartbeat.status, 200, JSON.stringify(heartbeat.data));
  }));
  const history = await request('/api/agent-sessions', 'GET', undefined, login.data.token);
  const sources = history.data.sessions as { id: string; deviceId: string }[];
  assert.equal(sources.length, 2);
  const createdIds = await Promise.all(locations.map(async target => {
    const directory = await post('/api/task-center/directory-picker', target);
    assert.equal(directory.status, 200, JSON.stringify(directory.data));
    const directoryRequestId = directory.data.requestId;
    assert.equal((await post('/api/task-center/directory-action', { requestId: directoryRequestId, action: 'claim' })).status, 200);
    const cwd = target.cwd + '-other';
    assert.equal((await post('/api/task-center/directory-action', { requestId: directoryRequestId, action: 'report', cwd })).status, 200);

    const gitRequestId = randomUUID();
    const git = await post('/api/task-center/git', { ...target, cwd, requestId: gitRequestId, action: 'list' });
    assert.equal(git.status, 200, JSON.stringify(git.data));
    for (const action of ['claim', 'verify', 'report']) {
      const result = await post('/api/task-center/git-action', { requestId: gitRequestId, action, status: 'completed',
        result: { repository: true, current: target.deviceId, branches: [target.deviceId], changes: 0 } });
      assert.equal(result.status, 200, JSON.stringify(result.data));
    }
    const branches = await request('/api/task-center/git?requestId=' + gitRequestId, 'GET', undefined, login.data.token);
    assert.equal((branches.data.result as { current: string }).current, target.deviceId);

    const source = sources.find(item => item.deviceId === target.deviceId);
    assert.ok(source);
    const route = '/api/sessions/' + source.id + '/continue-as-new';
    const input = { ...target, cwd, directoryRequestId, requestId: randomUUID(), targetAgent: 'codex', message: '开始执行' };
    const [first, replay] = await Promise.all([post(route, input), post(route, input)]);
    assert.equal(first.status, 202, JSON.stringify(first.data));
    assert.equal(replay.status, 202, JSON.stringify(replay.data));
    assert.deepEqual(replay.data, first.data);
    const continuation = '/api/agent-sessions/' + first.data.sessionId + '/continue';
    const state = await request(continuation, 'GET', undefined, login.data.token);
    const jobs = state.data.executions as { id: string; deviceId: string; cwd: string }[];
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.deviceId, target.deviceId);
    assert.equal(jobs[0]!.cwd, cwd);
    assert.equal((await post('/api/task-center/execution-action', { executionId: jobs[0]!.id, action: 'claim' })).status, 200);
    return first.data.sessionId;
  }));
  assert.notEqual(createdIds[0], createdIds[1]);
  releaseSync?.();
  assert.equal((await syncing).status, 200);
});

test('search API enforces authentication, scope validation, tenant isolation and unchanged task content', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'search-runtime-'));
  const originalFetch = globalThis.fetch;
  let release: (() => void) | undefined, started: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('http://embedding.test/')) return originalFetch(url, init);
    started?.(); await gate;
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) });
  };
  const app = createApp({ rootDir, environment: { LOCAL_EXECUTION_ENABLED: 'false', ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/nonexistent/codex',
    IDE_HISTORY_CODEX_DIR: path.join(rootDir, 'absent'), IDE_HISTORY_CLAUDE_DIR: path.join(rootDir, 'absent'),
    VECTOR_SEARCH_ENABLED: 'true', VECTOR_SEARCH_DIMENSIONS: '2', VECTOR_SEARCH_BASE_URL: 'http://embedding.test/v1' } });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(async () => { release?.(); await app.close(); globalThis.fetch = originalFetch; await rm(rootDir, { recursive: true, force: true }); });
  const address = app.server.address(); assert.ok(address && typeof address === 'object');
  const request = async (route: string, token?: string, method = 'GET', body?: unknown) => {
    const response = await originalFetch(`http://127.0.0.1:${address.port}${route}`, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() as { token: string; tenant: { id: string }; taskId: string; ids: string[]; mode: string; revision: number } };
  };
  const account = async (username: string) => {
    const created = await request('/api/auth/register', undefined, 'POST', { username, password: 'search-test-password' });
    assert.equal(created.status, 201);
    const login = await request('/api/auth/login', undefined, 'POST', { username, password: 'search-test-password' });
    await mkdir(path.join(rootDir, '.workflow-data/tenants'), { recursive: true });
    await writeFile(path.join(rootDir, '.workflow-data/tenants', login.data.tenant.id + '.env'), 'VECTOR_SEARCH_ENABLED=true\nVECTOR_SEARCH_DIMENSIONS=2\nVECTOR_SEARCH_BASE_URL=http://embedding.test/v1\n');
    return login.data.token;
  };
  const a = await account('search-a'), b = await account('search-b');
  const task = await request('/api/task-center', a, 'POST', { action: 'create', title: '修复登录', content: '修复登录流程' });
  assert.equal(task.status, 200);
  const url = `/api/search?scope=tasks&q=${encodeURIComponent('身份认证')}`;
  assert.equal((await request(url)).status, 401);
  assert.equal((await request('/api/search?scope=unknown&q=x', a)).status, 400);
  assert.equal((await request('/api/search?scope=tasks&q=' + 'x'.repeat(201), a)).status, 400);
  assert.equal((await request(url, a, 'POST', {})).status, 404);
  const found = await request(url, a);
  assert.equal(found.status, 200); assert.equal(found.data.mode, 'hybrid'); assert.deepEqual(found.data.ids, [task.data.taskId]);
  assert.deepEqual((await request(url + '&tenantId=default', b)).data.ids, []);
  assert.deepEqual((await request('/api/search?scope=bugs&q=x', a)).data.ids, []);
  gate = new Promise<void>(resolve => { release = resolve; });
  const began = new Promise<void>(resolve => { started = resolve; });
  const pending = request('/api/search?scope=tasks&q=new-query', a);
  await began;
  const update = await request('/api/task-center', a, 'POST', { action: 'update', taskId: task.data.taskId, revision: task.data.revision, status: 'ready', title: '报表', content: '导出报表' });
  assert.equal(update.status, 200);
  release!();
  assert.deepEqual((await pending).data.ids, []);
});
