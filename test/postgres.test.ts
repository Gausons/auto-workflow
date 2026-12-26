import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { databaseEnvironment, openDatabase, rawDatabase } from '../scripts/testing/database.js';
import { openDatabase as openApplicationDatabase } from '../src/database.js';
import { openPostgres, postgresConfig } from '../src/storage/postgres.js';
import { freezeSnapshot } from '@auto-workflow/context-engine';
import { detachSnapshot } from '@auto-workflow/context-engine/detached-bundle';
import type { RemoteHistory } from '../shared/taskTypes.js';

test('PostgreSQL waits for the current reply after a stale notification without repeating a write', t => {
  const db = rawDatabase(randomUUID());
  t.after(() => db.close());
  db.prepare('CREATE TABLE wakeup_fixture (id SERIAL PRIMARY KEY)').run();
  const wait = Atomics.wait;
  let staleWakeups = 0;
  const mockedWait = t.mock.method(Atomics, 'wait', (...args: Parameters<typeof Atomics.wait>) => {
    if (staleWakeups === 0) {
      staleWakeups++;
      // Reproduce the previous request notifying after the next wait started,
      // before the worker has stored the current request's completion flag.
      assert.equal(Atomics.load(args[0], args[1]), 0);
      return 'ok';
    }
    return wait(...args);
  });
  try {
    const row = db.prepare('INSERT INTO wakeup_fixture SELECT 1 FROM pg_sleep(0.05) RETURNING id').get();
    assert.equal(row?.id, 1);
    assert.equal(staleWakeups, 1);
    assert.equal(Number(db.prepare('SELECT count(*) AS count FROM wakeup_fixture').get()?.count), 1);
  } finally { mockedWait.mock.restore(); }
});

test('PostgreSQL initializes new schemas, upgrades version 1, preserves data and rejects future versions', () => {
  const key = randomUUID();
  const db = openDatabase(key);
  db.createTenant({ id: 'default', token: 'a'.repeat(43) });
  db.close();
  const raw = rawDatabase(key);
  raw.prepare('CREATE TABLE import_receipts (digest TEXT PRIMARY KEY)').run();
  raw.prepare('DROP TABLE remote_session_history').run();
  raw.prepare('DROP TABLE remote_session_images').run();
  raw.prepare('DROP TABLE remote_git_reads').run();
  raw.prepare('DROP TABLE workspace_device_shares').run();
  raw.prepare('DELETE FROM schema_migrations WHERE version >= 2').run();
  raw.close();
  const upgraded = openDatabase(key);
  assert.equal(upgraded.getTenant('default')?.id, 'default');
  upgraded.close();
  const check = rawDatabase(key);
  assert.equal(Number(check.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version), 16);
  assert.equal(check.prepare("SELECT to_regclass(current_schema() || '.import_receipts') AS table_name").get()?.table_name, null);
  assert.equal(Number(check.prepare('SELECT count(*) AS count FROM remote_session_history').get()?.count), 0);
  assert.equal(Number(check.prepare('SELECT count(*) AS count FROM remote_session_images').get()?.count), 0);
  assert.equal(Number(check.prepare('SELECT count(*) AS count FROM remote_history_uploads').get()?.count), 0);
  assert.equal(Number(check.prepare('SELECT count(*) AS count FROM remote_git_reads').get()?.count), 0);
  assert.equal(Number(check.prepare('SELECT count(*) AS count FROM workspace_device_shares').get()?.count), 0);
  check.prepare('INSERT INTO schema_migrations VALUES (999)').run();
  assert.throws(() => openDatabase(key), /PostgreSQL/);
  check.prepare('DELETE FROM schema_migrations WHERE version = 999').run();
  check.close();
});

test('version 15 preserves existing issue snapshots and starts their revisions at one', async t => {
  const key = randomUUID(), db = openDatabase(key);
  db.createTenant({ id: 'demo', token: 'd'.repeat(43) });
  await db.createStore('demo').writeUserState('scope', { bugs: [{ id: 'first' }] });
  db.close();
  const raw = rawDatabase(key);
  try {
    raw.prepare('ALTER TABLE user_states DROP COLUMN revision').run();
    raw.prepare('DELETE FROM schema_migrations WHERE version >= 15').run();
  } finally { raw.close(); }
  const upgraded = openDatabase(key);
  t.after(() => upgraded.close());
  const store = upgraded.createStore('demo');
  const initial = store.readUserState('scope');
  assert.equal(initial.revision, 1);
  assert.deepEqual(initial.bugs, [{ id: 'first' }]);
  await store.writeUserState('scope', { bugs: [] }, initial.revision);
  assert.equal(store.readUserState('scope').revision, 2);
});

test('version 12 adds Git list storage while preserving version 11 device shares and connector bindings', t => {
  const key = randomUUID(), db = openDatabase(key);
  t.after(() => db.close());
  db.createTenant({ id: 'default', token: 'a'.repeat(43) });
  const login = db.loginWithGoogle({ subject: 'v11-owner', email: 'v11@example.com', displayName: 'Owner' });
  const owner = db.authenticateSession(login.token)!;
  const team = db.createWorkspace(owner, { name: '升级前的团队', requestId: randomUUID() });
  const member = db.authenticateSession(db.switchWorkspace(owner, { tenantId: team.id }).token)!;
  const deviceId = 'existing-device';
  const connector = db.exchangeDeviceDeployment(db.issueDeviceDeployment(login.token).deploymentToken);
  db.bindConnectorDevice(connector.token, deviceId);
  db.mutateTaskCenter(owner.tenant.id, state => {
    state.devices.push({ id: deviceId, name: 'Fixture', agents: ['codex'], transport: 'connector', owner: owner.user.id, lastSeen: new Date().toISOString() });
  });
  db.workspaceDevices.setShared(member, { deviceId }, true);
  const shares = db.workspaceDevices.destinations(owner.tenant.id, owner.user.id, deviceId);
  assert.equal(shares.length, 1);
  const raw = rawDatabase(key);
  try {
    raw.prepare('DROP TABLE remote_git_reads').run();
    raw.prepare('DELETE FROM schema_migrations WHERE version >= 12').run();
  } finally { raw.close(); }
  const upgraded = openDatabase(key);
  t.after(() => upgraded.close());
  assert.deepEqual(upgraded.workspaceDevices.destinations(owner.tenant.id, owner.user.id, deviceId), shares);
  assert.equal(upgraded.authenticateSession(connector.token)?.connectorDeviceId, deviceId);
  assert.deepEqual(upgraded.remoteGitReads.pending(owner.tenant.id, deviceId), []);
});

test('version 13 keeps v3 manifest bytes from version 12 and permits only one sealed version per execution', t => {
  const key = randomUUID(), db = openDatabase(key);
  const snapshot = freezeSnapshot([{ role: 'user', source: 's', text: '升级前已封存' }], ['s']);
  const { manifest } = detachSnapshot(snapshot);
  assert.equal(manifest.schemaVersion, 3);
  try {
    db.createTenant({ id: 'default', token: randomUUID() });
    db.recordContextTransfer('default', 'job', 'A', 'B', snapshot, 'job', manifest);
  } finally { db.close(); }
  const old = rawDatabase(key);
  t.after(() => old.close());
  old.prepare(`ALTER TABLE context_transfer_manifests
    DROP CONSTRAINT context_transfer_manifests_schema_version_check,
    DROP CONSTRAINT context_transfer_manifests_pkey,
    ADD CONSTRAINT context_transfer_manifests_schema_version_check CHECK (schema_version = 3),
    ADD CONSTRAINT context_transfer_manifests_pkey PRIMARY KEY (tenant_id, execution_id, schema_version)`).run();
  old.prepare('DELETE FROM schema_migrations WHERE version >= 13').run();
  const row = () => old.prepare('SELECT * FROM context_transfer_manifests').get();
  const before = row();
  const insertSecond = () => old.prepare(`INSERT INTO context_transfer_manifests
    SELECT tenant_id, execution_id, 4, manifest_digest, payload, created_at FROM context_transfer_manifests`).run();
  assert.throws(insertSecond, { code: '23514' });
  const upgraded = openDatabase(key);
  t.after(() => upgraded.close());
  assert.deepEqual(row(), before);
  assert.deepEqual(upgraded.readContextManifest('default', 'job'), manifest);
  assert.throws(insertSecond, { code: '23505' });
  assert.throws(() => old.prepare('UPDATE context_transfer_manifests SET schema_version = 5').run(), { code: '23514' });
  assert.deepEqual(row(), before);
});

test('version 14 preserves full Git reads and persists refs-only reads across connections', t => {
  const key = randomUUID(), db = openDatabase(key);
  const now = new Date().toISOString();
  const full = { id: randomUUID(), deviceId: 'remote', projectId: 'project', requestedBy: 'owner', cwd: '/repo',
    action: 'list' as const, status: 'pending' as const, createdAt: now, updatedAt: now };
  try {
    db.createTenant({ id: 'default', token: randomUUID() });
    db.remoteGitReads.submit('default', full.id, undefined, stored => stored, () => full);
    assert.deepEqual(db.remoteGitReads.get('default', full.id), full);
  } finally { db.close(); }
  const old = rawDatabase(key);
  try {
    old.prepare('ALTER TABLE remote_git_reads DROP COLUMN refs_only').run();
    old.prepare('DELETE FROM schema_migrations WHERE version >= 14').run();
  } finally { old.close(); }
  const upgraded = openDatabase(key);
  t.after(() => upgraded.close());
  assert.deepEqual(upgraded.remoteGitReads.pending('default', full.deviceId), [full]);
  const refs = { ...full, id: randomUUID(), refsOnly: true };
  upgraded.remoteGitReads.submit('default', refs.id, undefined, stored => stored, () => refs);
  const peer = openDatabase(key);
  t.after(() => peer.close());
  assert.deepEqual(peer.remoteGitReads.get('default', refs.id), refs);
  assert.deepEqual(peer.remoteGitReads.pending('default', full.deviceId).find(read => read.id === refs.id), refs);
});

test('version 3 extracts inline previews once while preserving legacy excerpts, tenant scope and message order', () => {
  const key = randomUUID(), db = openDatabase(key);
  for (const id of ['default', 'other']) db.createTenant({ id, token: id.repeat(43) });
  const history: RemoteHistory = { offset: 10, total: 12, sourcePartial: false, truncated: false, messages: [
    { role: 'user', text: '迁移问题' }, { role: 'assistant', phase: 'final', text: '迁移结论' }
  ] };
  for (const tenantId of ['default', 'other']) db.mutateTaskCenter(tenantId, data => {
    data.sessions.push(
      { id: 'shared-id', deviceId: 'remote', agent: 'codex', title: '迁移', cwd: '/repo', updatedAt: '2026-10-03T00:00:00Z', remoteHistory: { ...history, messages: history.messages.map(message => ({ ...message, text: `${tenantId}:${message.text}` })) }, partial: true },
      { id: 'legacy', deviceId: 'remote', agent: 'codex', title: '旧摘要', cwd: '/repo', updatedAt: '2026-10-03T00:00:00Z', excerpt: 'assistant: 旧内容' }
    );
  });
  const before = db.readTaskCenter('default');
  db.close();
  const raw = rawDatabase(key);
  raw.prepare('DROP TABLE remote_session_history').run();
  raw.prepare('DROP TABLE remote_session_images').run();
  raw.prepare('DELETE FROM schema_migrations WHERE version >= 3').run();
  raw.close();
  const upgraded = openDatabase(key);
  const after = upgraded.readTaskCenter('default');
  assert.equal(after.syncVersion, before.syncVersion);
  assert.deepEqual(after.sessions[1], before.sessions[1]);
  assert.equal(after.sessions[0].remoteHistory, undefined);
  assert.equal(after.sessions[0].recordMode, 'synced');
  assert.equal(after.sessions[0].messageCount, 12);
  assert.equal(after.sessions[0].partial, true);
  assert.deepEqual(after.sessions[0].syncedRange, { offset: 10, total: 12, sourcePartial: false, truncated: false });
  assert.deepEqual(upgraded.readRemoteSessionHistory('default', 'shared-id', 1, 1)?.messages, [{ role: 'assistant', phase: 'final', text: 'default:迁移结论' }]);
  assert.equal(upgraded.readRemoteSessionHistory('other', 'shared-id')?.messages[0].text, 'other:迁移问题');
  assert.equal(upgraded.readRemoteSessionHistory('absent', 'shared-id'), null);
  assert.equal(upgraded.readRemoteSessionHistory('default', 'legacy'), null);
  upgraded.close();
  const reopened = openDatabase(key);
  assert.deepEqual(reopened.readTaskCenter('default'), after);
  assert.equal(reopened.readRemoteSessionHistory('default', 'shared-id')?.total, 2);
  reopened.close();
});

test('version 4 creates independent image storage without backfilling existing previews', () => {
  const key = randomUUID(), db = openDatabase(key);
  db.createTenant({ id: 'default', token: 'a'.repeat(43) });
  const history = { offset: 0, total: 1, sourcePartial: false, truncated: false, messages: [{ role: 'user', text: '', images: [{ dataUrl: 'data:image/png;base64,aGVsbG8=' }] }] };
  db.mutateTaskCenter('default', () => db.setRemoteSessionHistory('default', 'old', history));
  db.close();
  const raw = rawDatabase(key);
  raw.prepare('DROP TABLE remote_session_images').run();
  raw.prepare('DELETE FROM schema_migrations WHERE version >= 4').run(); raw.close();
  const upgraded = openDatabase(key);
  assert.equal(upgraded.listRemoteSessionImages('default', 'old').total, 0);
  assert.deepEqual(upgraded.readRemoteSessionHistory('default', 'old')?.messages, history.messages);
  upgraded.close();
});

test('version 5 upgrades existing task snapshots without inventing prior change history', () => {
  const key = randomUUID(), database = openDatabase(key);
  database.createTenant({ id: 'default', token: 'a'.repeat(43) });
  database.mutateTaskCenter('default', data => { data.sessions.push({ id: 'existing', deviceId: 'remote', nativeId: 'native', agent: 'codex', title: '已有历史', cwd: '/repo', updatedAt: '2026-10-10T00:00:00Z' }); });
  const before = database.readTaskCenter('default'); database.close();
  const raw = rawDatabase(key);
  raw.prepare('DROP TABLE task_center_changes').run();
  raw.prepare('DELETE FROM schema_migrations WHERE version >= 5').run(); raw.close();
  const upgraded = openDatabase(key);
  try {
    assert.deepEqual(upgraded.readTaskCenter('default'), before);
    assert.equal(upgraded.readTaskCenterChanges('default', 0).reset, true);
    upgraded.mutateTaskCenter('default', data => { data.sessions[0].title = '新变化'; });
    assert.deepEqual(upgraded.readTaskCenterChanges('default', before.syncVersion!).changes.sessions, ['existing']);
    assert.equal(upgraded.readTaskCenterChanges('default', before.syncVersion!).reset, false);
  } finally { upgraded.close(); }
});

test('PostgreSQL serializes competing processes and replaces a disconnected idle session', async t => {
  const key = randomUUID(), environment = databaseEnvironment(key);
  const db = openDatabase(key);
  db.createTenant({ id: 'default', token: 'b'.repeat(43) });
  db.writeSettings('default', { config: { count: 0 } });
  db.close();
  const increment = `
    import { openPostgres, postgresConfig } from './src/storage/postgres.ts';
    const db = openPostgres(postgresConfig(process.env));
    db.exec('BEGIN');
    const value = JSON.parse(db.prepare('SELECT config FROM tenant_settings WHERE tenant_id = ?').get('default').config);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    db.prepare('UPDATE tenant_settings SET config = ? WHERE tenant_id = ?').run(JSON.stringify({count: value.count + 1}), 'default');
    db.exec('COMMIT'); db.close();
  `;
  await Promise.all([1, 2].map(() => promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', increment], { env: { ...process.env, ...environment }, timeout: 20000 })));
  const raw = rawDatabase(key);
  t.after(() => raw.close());
  assert.equal(JSON.parse(String(raw.prepare('SELECT config FROM tenant_settings WHERE tenant_id = ?').get('default')?.config)).count, 2);
  const state = raw.prepare('SELECT pg_backend_pid() AS pid, current_schema() AS schema, count(*) AS tenants FROM tenants');
  const store = t.mock.method(Atomics, 'store');
  const pid = state.get()?.pid;
  const signal = store.mock.calls[0].arguments[0];
  store.mock.restore();
  assert.ok(signal instanceof Int32Array);
  const admin = new pg.Client(postgresConfig(environment));
  await admin.connect();
  try { await admin.query('SELECT pg_terminate_backend($1, 3000)', [pid]); } finally { await admin.end(); }
  // Backend exit and delivery of the idle socket error to the worker are asynchronous.
  const deadline = performance.now() + 3000;
  while (!Atomics.load(signal, 1) && performance.now() < deadline) await delay(10);
  assert.equal(Atomics.load(signal, 1), 1);
  const recovered = state.get();
  assert.notEqual(recovered?.pid, pid);
  assert.equal(recovered?.schema, environment.PGSCHEMA);
  assert.equal(recovered?.tenants, 1);
  raw.close();
  assert.throws(() => state.get(), /连接已关闭/);
});

test('a failed reconnect backs off, never runs migrations and recovers after the schema is restored', t => {
  const key = randomUUID(), db = rawDatabase(key), peer = rawDatabase(key);
  t.after(() => { db.close(); peer.close(); });
  const version = peer.prepare('SELECT MAX(version) AS version FROM schema_migrations');
  const current = Number(version.get()?.version);
  peer.prepare('DELETE FROM schema_migrations WHERE version = ?').run(current);
  assert.throws(() => db.prepare('SELECT pg_terminate_backend(pg_backend_pid())').get(), /PostgreSQL/);
  const probe = db.prepare('SELECT 1 AS ok');
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => now() + elapsed);
  assert.throws(() => probe.get(), /PostgreSQL/);
  assert.equal(version.get()?.version, current - 1);
  peer.prepare('INSERT INTO schema_migrations VALUES (?)').run(current);
  assert.throws(() => probe.get(), /暂时无法连接/);
  elapsed += 5000;
  assert.equal(probe.get()?.ok, 1);
});

test('a lost PostgreSQL transaction cannot continue or commit on a different backend', t => {
  const db = rawDatabase(randomUUID());
  t.after(() => db.close());
  db.prepare('CREATE TABLE transaction_fixture (id INT)').run();
  const insert = db.prepare('INSERT INTO transaction_fixture VALUES (?)');
  db.exec('BEGIN');
  insert.run(1);
  assert.throws(() => db.prepare('SELECT pg_terminate_backend(pg_backend_pid())').get(), /PostgreSQL/);
  assert.throws(() => insert.run(2), /事务/);
  assert.throws(() => db.exec('COMMIT'), /事务/);
  db.exec('ROLLBACK');
  db.exec('BEGIN');
  insert.run(3);
  db.exec('COMMIT');
  assert.deepEqual(db.prepare('SELECT id FROM transaction_fixture').all(), [{ id: 3 }]);
});

test('pgvector persists vectors, orders cosine neighbors, supports HNSW and filters tenants', () => {
  const key = randomUUID();
  let db = rawDatabase(key);
  db.prepare('CREATE TABLE vector_fixture (tenant_id TEXT, id TEXT, embedding vector(3))').run();
  db.prepare('INSERT INTO vector_fixture VALUES (?, ?, ?::vector), (?, ?, ?::vector), (?, ?, ?::vector)').run('a', 'near', '[1,0,0]', 'a', 'far', '[0,1,0]', 'b', 'private', '[1,0,0]');
  db.prepare('CREATE INDEX ON vector_fixture USING hnsw (embedding vector_cosine_ops)').run();
  db.close(); db = rawDatabase(key);
  assert.deepEqual(db.prepare('SELECT id FROM vector_fixture WHERE tenant_id = ? ORDER BY embedding <=> ?::vector LIMIT 2').all('a', '[1,0,0]').map(row => row.id), ['near', 'far']);
  assert.equal(Number(db.prepare("SELECT '[1,0,0]'::vector <=> '[0,1,0]'::vector AS distance").get()?.distance), 1);
  db.close();
});

test('database rejects missing configuration and unsupported drivers', () => {
  assert.throws(() => openApplicationDatabase({}), /配置不完整/);
  assert.throws(() => openApplicationDatabase({ DATABASE_DRIVER: 'other' }), /仅支持 postgres/);
  assert.throws(() => postgresConfig({ PGHOST: 'localhost', PGUSER: 'user', PGPASSWORD: 'test', PGDATABASE: 'workflow_test', PGSCHEMA: 'invalid;schema' }), /PGSCHEMA/);
});

test('version 16 splits inline histories atomically, preserving order, text escapes and tenant boundaries', t => {
  const key = randomUUID(), db = openDatabase(key);
  for (const id of ['default', 'other']) db.createTenant({ id, token: id.repeat(43) });
  db.close();
  const raw = rawDatabase(key);
  t.after(() => raw.close());
  raw.prepare('DROP TABLE task_center_history_sessions').run();
  raw.prepare('DELETE FROM schema_migrations WHERE version = 16').run();
  const id = 'a'.repeat(64);
  for (const tenant of ['default', 'other']) {
    const sessions = [{ id, nativeId: 'native', deviceId: 'remote', agent: 'codex', recordMode: 'synced', excerpt: tenant + '\0\ud800' },
      { id: 'managed', source: 'conversation', status: 'preparing' }];
    raw.prepare('INSERT INTO task_centers VALUES (?, ?)').run(tenant, JSON.stringify({ syncVersion: 8, tasks: [], sessions, devices: [], handoffs: [] }));
  }
  const upgraded = openDatabase(key);
  t.after(() => upgraded.close());
  const original = upgraded.readTaskCenter('default');
  raw.prepare('ALTER TABLE task_centers ADD CONSTRAINT block_split CHECK (payload LIKE \'%excerpt%\')').run();
  assert.throws(() => upgraded.mutateTaskCenter('default', () => {}, []), { code: '23514' });
  assert.deepEqual(upgraded.readTaskCenter('default'), original);
  assert.equal(raw.prepare('SELECT count(*) AS n FROM task_center_history_sessions').get()?.n, 0);
  raw.prepare('ALTER TABLE task_centers DROP CONSTRAINT block_split').run();
  for (const tenant of ['default', 'other']) upgraded.mutateTaskCenter(tenant, () => {}, []);
  assert.deepEqual(upgraded.readTaskCenter('default'), { ...original, syncVersion: 9 });
  assert.equal(upgraded.readTaskCenter('other').sessions[0].excerpt, 'other\0\ud800');
  assert.deepEqual(upgraded.readConversationSessionCandidates('default').map(s => s.id), ['managed']);
  assert.equal(raw.prepare('SELECT count(*) AS n FROM task_center_history_sessions').get()?.n, 2);
  raw.prepare('DELETE FROM task_center_history_sessions WHERE tenant_id = ?').run('default');
  assert.throws(() => upgraded.readTaskCenter('default'), /同步会话缺失/);
});
