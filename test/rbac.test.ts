import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../scripts/testing/database.js';
import { rawDatabase, hashToken, openDatabase } from '../scripts/testing/database.js';

const setupToken = 'setup-token-'.repeat(4);
const password = 'correct-member-password';

test('only an approver in the owning space can close an externally verified ACP unknown, once and without dispatch', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'workflow-resolution-'));
  const app = createApp({ rootDir, environment: { LOCAL_EXECUTION_ENABLED: 'false' } });
  const db = openDatabase(app.databaseKey), sql = rawDatabase(app.databaseKey);
  t.after(async () => { await app.close(); sql.close(); db.close(); await rm(rootDir, { recursive: true, force: true }); });
  await db.createUser('default', { username: 'owner', password }, { bootstrap: true });
  const owner = await db.login('default', 'owner', password);
  const principal = db.authenticateSession(owner.token)!;
  await db.createUser('default', { username: 'operator', password, role: 'operator' }, { actor: principal.user });
  const operator = await db.login('default', 'operator', password);
  const other = await db.registerPersonal({ username: 'other', password });
  const jobId = randomUUID(), taskId = randomUUID(), updatedAt = new Date().toISOString();
  db.mutateTaskCenter('default', data => {
    data.tasks.push({ id: taskId, title: '核对任务', status: 'error', revision: 3, contextVersion: 1, createdAt: updatedAt, updatedAt, sessionIds: [], events: [] });
    data.sessions.push({ id: 'd'.repeat(64), source: 'conversation', status: 'preparing', taskId, deviceId: 'local', agent: 'claude',
      pendingMessage: '待发指令', pendingRequestId: randomUUID(), title: '交接', cwd: rootDir, updatedAt });
    (data.executions ||= []).push({ id: jobId, taskId, agent: 'claude', protocol: 'acp', status: 'unknown', sessionId: 'original',
      cwd: rootDir, contextVersion: 1, title: '核对任务', prompt: '一次指令', message: '连接中断', deviceId: 'local', createdAt: updatedAt, updatedAt });
  });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const body = { taskId, executionId: jobId, revision: 3, updatedAt, requestId: randomUUID(), confirmedStopped: true, evidence: '已核对设备原会话，该轮已停止' };
  const send = async (token: string, changes = {}) => {
    const res = await fetch(base + '/api/task-center/resolve-unknown', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, ...changes }) });
    await res.json(); return res.status;
  };
  assert.equal(await send('invalid'), 401);
  assert.equal(await send(other.token), 404);
  assert.equal(await send(operator.token), 403);
  assert.equal(await send(owner.token, { evidence: ' ' }), 400);
  assert.equal(await send(owner.token, { confirmedStopped: false }), 400);
  assert.equal(await send(owner.token, { revision: 2 }), 409);
  assert.equal(await send(owner.token, { updatedAt: new Date(0).toISOString() }), 409);
  const warnings = t.mock.method(console, 'error', () => {});
  sql.prepare("ALTER TABLE audit_events ADD CONSTRAINT test_audit_failure CHECK (action NOT IN ('execution.resolved', 'api.request')) NOT VALID").run();
  assert.equal(await send(owner.token), 500);
  assert.equal(db.readTaskCenter('default').executions[0].status, 'unknown', 'failure of the mandatory audit rolls back the state');
  assert.equal((await fetch(base + '/api/health')).status, 200);
  assert.ok(warnings.mock.callCount() > 0);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls[0]?.arguments), /test_audit_failure|已核对设备/);
  sql.prepare('ALTER TABLE audit_events DROP CONSTRAINT test_audit_failure').run();
  assert.deepEqual(await Promise.all([send(owner.token), send(owner.token)]), [200, 200]);
  assert.equal(await send(owner.token, { evidence: '变更后的说明' }), 409);
  assert.equal(await send(owner.token, { requestId: randomUUID() }), 409);
  const state = db.readTaskCenter('default');
  assert.equal(state.executions.length, 1);
  assert.equal(state.executions[0].status, 'interrupted');
  assert.equal(state.executions[0].sessionId, 'original');
  const draft = state.sessions.find(item => item.source === 'conversation')!;
  assert.equal(draft.pendingMessage, '待发指令');
  assert.equal(draft.status, 'error');
  assert.match(draft.preparationError || '', /未发送/);
  assert.equal(state.tasks[0].revision, 4);
  assert.equal(state.tasks[0].status, 'ready');
  assert.ok(!JSON.stringify(state).includes(body.evidence));
  const events = db.listAudit('default').filter(event => event.action === 'execution.resolved');
  assert.equal(events.length, 1);
  assert.match(JSON.stringify(events), /已核对设备原会话/);
});
test('a release interrupted by restart requires scoped, audited verification and preserves the terminal answer', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'workflow-release-'));
  const app = createApp({ rootDir, environment: { LOCAL_EXECUTION_ENABLED: 'false' } });
  const db = openDatabase(app.databaseKey), sql = rawDatabase(app.databaseKey);
  t.after(async () => { await app.close(); sql.close(); db.close(); await rm(rootDir, { recursive: true, force: true }); });
  await db.createUser('default', { username: 'owner', password }, { bootstrap: true });
  const owner = await db.login('default', 'owner', password);
  const actor = db.authenticateSession(owner.token)!.user;
  await db.createUser('default', { username: 'operator', password, role: 'operator' }, { actor });
  const operator = await db.login('default', 'operator', password);
  const other = await db.registerPersonal({ username: 'other', password });
  const taskId = randomUUID(), executionId = randomUUID(), at = '2026-01-01T00:00:00.000Z';
  db.mutateTaskCenter('default', data => {
    data.tasks.push({ id: taskId, title: '已完成', status: 'review', revision: 4, contextVersion: 1, createdAt: at, updatedAt: at, sessionIds: [], events: [] });
    (data.executions ||= []).push({ id: executionId, taskId, agent: 'codex', protocol: 'legacy', status: 'completed', releaseStatus: 'releasing',
      threadId: 'original', cwd: rootDir, contextVersion: 1, title: '已完成', prompt: '一次指令', message: '本轮完成', output: '原始回答',
      deviceId: 'local', createdAt: at, updatedAt: at });
  });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const snapshot = await fetch(base + '/api/task-center', { headers: { Authorization: 'Bearer ' + owner.token } });
  await snapshot.json();
  const interrupted = db.readTaskCenter('default');
  assert.equal(interrupted.executions[0].status, 'completed');
  assert.equal(interrupted.executions[0].releaseStatus, 'failed');
  const body = { taskId, executionId, revision: interrupted.tasks[0].revision, updatedAt: interrupted.executions[0].updatedAt,
    requestId: randomUUID(), confirmedReleased: true, evidence: '已在原设备核对连接已断开' };
  const send = async (token: string, changes = {}) => {
    const response = await fetch(base + '/api/task-center/resolve-unknown', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, ...changes }) });
    await response.json(); return response.status;
  };
  assert.equal(await send('invalid'), 401);
  assert.equal(await send(other.token), 404);
  assert.equal(await send(operator.token), 403);
  assert.equal(await send(owner.token, { evidence: '' }), 400);
  assert.equal(await send(owner.token, { confirmedStopped: true }), 400);
  assert.equal(await send(owner.token, { confirmedReleased: false, confirmedStopped: true }), 409);
  assert.equal(await send(owner.token, { revision: 1 }), 409);
  assert.equal(await send(owner.token, { updatedAt: 'stale' }), 409);
  sql.prepare("ALTER TABLE audit_events ADD CONSTRAINT release_audit_failure CHECK (action <> 'execution.resolved') NOT VALID").run();
  assert.equal(await send(owner.token), 500);
  assert.equal(db.readTaskCenter('default').executions[0].releaseStatus, 'failed');
  sql.prepare('ALTER TABLE audit_events DROP CONSTRAINT release_audit_failure').run();
  assert.deepEqual(await Promise.all([send(owner.token), send(owner.token)]), [200, 200]);
  assert.equal(await send(owner.token, { requestId: randomUUID() }), 409);
  assert.equal(await send(owner.token, { evidence: 'changed' }), 409);
  const state = db.readTaskCenter('default');
  assert.equal(state.executions.length, 1);
  assert.equal(state.executions[0].status, 'completed');
  assert.equal(state.executions[0].output, '原始回答');
  assert.equal(state.executions[0].message, '本轮完成');
  assert.equal(state.executions[0].releaseStatus, 'released');
  assert.equal(state.tasks[0].status, 'review');
  assert.equal(state.tasks[0].revision, body.revision + 1);
  assert.ok(!JSON.stringify(state).includes(body.evidence));
  const events = db.listAudit('default').filter(event => event.action === 'execution.resolved');
  assert.equal(events.length, 1);
  assert.match(JSON.stringify(events), /已在原设备核对连接已断开/);
});

interface ApiUser { id: string; role: string; password_hash?: string; username?: string }
interface AuditEvent { action: string; actorName?: string }
interface ApiData {
  token?: string; user?: ApiUser; permissions?: string[]; members?: ApiUser[]; events?: AuditEvent[];
  config?: { assignee?: string }; [key: string]: unknown;
}
interface LoginData extends ApiData { token: string; user: ApiUser; permissions: string[] }

test('organization members, role enforcement, cross-organization access and immediate session revocation', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'bugflow-rbac-'));
  const app = createApp({ rootDir, environment: { DEFAULT_TENANT_TOKEN: setupToken } });
  try {
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    const request = async (token: string | null, endpoint: string, method = 'GET', body?: unknown) => {
      const response = await fetch(base + endpoint, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, data: await response.json() as ApiData };
    };
    const login = async (username: string, userPassword = password, tenantId = 'default'): Promise<LoginData> => {
      const result = await request(null, '/api/auth/login', 'POST', { tenantId, username, password: userPassword });
      assert.equal(result.status, 200, JSON.stringify(result.data));
      assert.ok(result.data.token && result.data.user && result.data.permissions);
      return result.data as LoginData;
    };
    assert.equal((await request(setupToken, '/api/bootstrap')).status, 401);
    const competing = await Promise.all(['owner', 'other-owner'].map((username) => request(setupToken, '/api/auth/setup', 'POST', { username, password })));
    assert.deepEqual(competing.map((result) => result.status).sort(), [201, 409]);
    const winner = competing[0].status === 201 ? 'owner' : 'other-owner';
    let owner = await login(winner);
    assert.equal(owner.user.role, 'owner');
    assert.ok(owner.permissions.includes('members.manage'));
    assert.equal((await request(setupToken, '/api/auth/setup')).status, 409);
    assert.equal((await request(setupToken, '/api/config', 'PUT', { assignee: 'bypass' })).status, 401);
    const users: Record<string, LoginData> = {};
    for (const role of ['admin', 'operator', 'viewer']) {
      const created = await request(owner.token, '/api/organization/members', 'POST', { username: role, password, role });
      assert.equal(created.status, 201);
      assert.equal(created.data.user?.password_hash, undefined);
      users[role] = await login(role);
    }
    const viewer = users.viewer, admin = users.admin, operator = users.operator;
    assert.equal((await request(viewer.token, '/api/bootstrap')).status, 200);
    assert.equal((await request(viewer.token, '/api/task-center')).status, 200);
    assert.equal((await request(viewer.token, '/api/search?scope=tasks&q=test')).status, 200);
    assert.equal((await request(viewer.token, '/api/task-center/updates?since=-1')).status, 400);
    for (const [method, endpoint] of [
      ['PUT', '/api/config'], ['PUT', '/api/assignment/people'], ['POST', '/api/sync'], ['GET', '/api/issues/diagnostics'],
      ['POST', '/api/scheduler'], ['POST', '/api/config/model-connection'], ['POST', '/api/bugs/x/task'],
      ['POST', '/api/bugs/x/assignment/apply'], ['POST', '/api/bugs/x/assignment/recommend'],
      ['POST', '/api/assignments/apply-all'],
      ['POST', '/api/task-center/git'], ['GET', '/api/task-center/git?requestId=missing'], ['POST', '/api/task-center/git-action'],
      ['GET', '/api/task-center/device-state?deviceId=remote'], ['GET', '/api/task-center/device-updates?deviceId=remote'],
      ['GET', '/api/organization/members'], ['POST', '/api/organization/members'], ['GET', '/api/organization/audit']
    ]) assert.equal((await request(viewer.token, endpoint, method, method === 'GET' ? undefined : { role: 'owner', tenantId: 'other' })).status, 403, endpoint);
    assert.equal((await request(operator.token, '/api/bugs/not-found/task', 'POST', {})).status, 404);
    for (const endpoint of ['/api/config', '/api/organization/members']) {
      assert.equal((await request(operator.token, endpoint, endpoint === '/api/config' ? 'PUT' : 'POST', {})).status, 403);
    }
    assert.equal((await request(admin.token, '/api/config', 'PUT', { assignee: 'admin-assignee' })).status, 200);
    assert.equal((await request(admin.token, '/api/organization/members', 'POST', { username: 'escalate', role: 'owner', password })).status, 403);
    assert.equal((await request(admin.token, `/api/organization/members/${admin.user.id}`, 'PATCH', { role: 'owner' })).status, 403);
    assert.equal((await request(admin.token, `/api/organization/members/${owner.user.id}`, 'PUT', {})).status, 404);
    assert.equal((await request(admin.token, `/api/organization/members/${owner.user.id}/password`, 'PUT', { password })).status, 403);
    assert.equal((await request(owner.token, `/api/organization/members/${owner.user.id}`, 'PATCH', { enabled: false })).status, 409);
    assert.equal((await request(owner.token, `/api/organization/members/${owner.user.id}`, 'PATCH', { role: 'viewer' })).status, 409);
    assert.equal((await request(owner.token, `/api/organization/members/${viewer.user.id}`, 'PATCH', { role: 'superuser' })).status, 400);
    assert.equal((await request(owner.token, '/api/organization/members', 'POST', { username: 'viewer', password, role: 'viewer' })).status, 409);

    // A live token follows role changes without requiring another login.
    assert.equal((await request(admin.token, `/api/organization/members/${viewer.user.id}`, 'PATCH', { role: 'operator' })).status, 200);
    assert.equal((await request(viewer.token, '/api/bugs/missing/task', 'POST', {})).status, 404);
    await request(admin.token, `/api/organization/members/${viewer.user.id}`, 'PATCH', { role: 'viewer' });
    assert.equal((await request(viewer.token, '/api/bugs/missing/task', 'POST', {})).status, 403);
    await request(admin.token, `/api/organization/members/${viewer.user.id}`, 'PATCH', { enabled: false });
    assert.equal((await request(viewer.token, '/api/bootstrap')).status, 401);
    assert.equal((await request(null, '/api/auth/login', 'POST', { tenantId: 'default', username: 'viewer', password })).status, 401);
    await request(admin.token, `/api/organization/members/${viewer.user.id}`, 'PATCH', { enabled: true });
    assert.equal((await request(viewer.token, '/api/bootstrap')).status, 401);

    const secondOperatorSession = await login('operator');
    await request(admin.token, `/api/organization/members/${operator.user.id}/password`, 'PUT', { password: 'replacement-password' });
    assert.equal((await request(operator.token, '/api/bootstrap')).status, 401);
    assert.equal((await request(secondOperatorSession.token, '/api/bootstrap')).status, 401);
    const resetOperator = await login('operator', 'replacement-password');
    assert.equal((await request(resetOperator.token, '/api/auth/password', 'PUT', { currentPassword: 'wrong', password })).status, 400);
    assert.equal((await request(resetOperator.token, '/api/auth/password', 'PUT', { currentPassword: 'replacement-password', password })).status, 200);
    assert.equal((await request(resetOperator.token, '/api/bootstrap')).status, 401);
    const loggedOut = await login('operator');
    await request(loggedOut.token, '/api/auth/logout', 'POST');
    assert.equal((await request(loggedOut.token, '/api/bootstrap')).status, 401);

    const db = openDatabase(app.databaseKey);
    db.createTenant({ id: 'other', token: 'other-setup-'.repeat(4) });
    db.close();
    await request('other-setup-'.repeat(4), '/api/auth/setup', 'POST', { username: winner, password: 'other-organization-password' });
    const other = await login(winner, 'other-organization-password', 'other');
    assert.notEqual(other.user.id, owner.user.id);
    assert.equal((await request(other.token, `/api/organization/members/${owner.user.id}`, 'PATCH', { role: 'viewer' })).status, 404);
    assert.equal((await request(other.token, `/api/organization/members/${owner.user.id}/password`, 'PUT', { password })).status, 404);
    assert.equal((await request(other.token, '/api/organization/members')).data.members?.length, 1);
    assert.equal((await request(other.token, '/api/bootstrap')).data.config?.assignee === 'admin-assignee', false);
    const audit = (await request(owner.token, '/api/organization/audit')).data.events || [];
    assert.ok(audit.some(event => event.action === 'member.password_reset'));
    assert.ok(audit.some(event => event.action === 'api.request' && event.actorName === 'admin'));
    assert.ok(!JSON.stringify(audit).includes(password));

    const secondOwner = await request(owner.token, '/api/organization/members', 'POST', { username: 'successor', password, role: 'owner' });
    assert.equal(secondOwner.status, 201);
    assert.equal((await request(owner.token, `/api/organization/members/${owner.user.id}`, 'PATCH', { role: 'viewer' })).status, 200);
    assert.equal((await request(owner.token, '/api/organization/members')).status, 403);
    for (let i = 0; i < 10; i++) assert.equal((await request(null, '/api/auth/login', 'POST', { username: 'rate-test' })).status, 401);
    assert.equal((await request(null, '/api/auth/login', 'POST', { username: 'rate-test' })).status, 429);
  } finally { await app.close(); await rm(rootDir, { recursive: true, force: true }); }
});

test('PostgreSQL tenant data; salted passwords, session expiry and concurrent privilege checks', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bugflow-rbac-migration-'));
  const filename = path.join(root, 'workflow.database-key');
  const db = openDatabase(filename);
  db.createTenant({ id: 'test', name: 'Test organization', token: setupToken });
  db.writeSettings('test', { config: { assignee: 'legacy-line' } });
  db.createStore('test').scheduleSave('person', { bugs: [{ id: 'legacy-bug', title: 'preserved' }] });
  try {
    assert.equal(db.readSettings('test').config.assignee, 'legacy-line');
    assert.equal(db.createStore('test').readUserState('person').bugs[0].title, 'preserved');
    assert.equal(db.hasUsers('test'), false);
    assert.equal(db.authenticate(setupToken)!.id, 'test');
    const owner = await db.createUser('test', { username: 'owner', password }, { bootstrap: true });
    const admin = await db.createUser('test', { username: 'admin', password, role: 'admin' }, { actor: owner });
    const pending = db.createUser('test', { username: 'racing-user', password, role: 'viewer' }, { actor: admin });
    db.updateUser('test', admin.id, { role: 'viewer' }, owner);
    await assert.rejects(pending, { statusCode: 403 });
    assert.equal(db.listUsers('test').length, 2);
    const session = await db.login('test', 'owner', password);
    const raw = rawDatabase(filename);
    const hashes = raw.prepare('SELECT password_hash FROM organization_users').all();
    assert.ok(hashes.every((row) => String(row.password_hash).startsWith('scrypt$') && !String(row.password_hash).includes(password)));
    assert.notEqual(hashes[0]!.password_hash, hashes[1]!.password_hash);
    raw.prepare('UPDATE user_sessions SET expires_at = ?').run(Date.now() - 1);
    assert.equal(db.authenticateSession(session.token), null);
    assert.equal(raw.prepare('SELECT count(*) AS count FROM issue_items').get()?.count, 1);
    raw.close();
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});
