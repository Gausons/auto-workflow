import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp, openDatabase, rawDatabase } from '../scripts/testing/database.js';
import { freezeSnapshot } from '@auto-workflow/context-engine';
import { detachSnapshot } from '@auto-workflow/context-engine/detached-bundle';

const tokenA = 'a'.repeat(43), tokenB = 'b'.repeat(43);
const snapshot = (title: string) => ({ bugs: [{ id: 'same-bug', title }] });

test('issue snapshots reject stale writers, preserve batch order and roll back the entire revision on failure', async t => {
  const key = randomUUID(), db = openDatabase(key), peer = openDatabase(key);
  t.after(() => { db.close(); peer.close(); });
  db.createTenant({ id: 'demo', token: tokenA });
  const a = db.createStore('demo'), b = peer.createStore('demo');
  const first = a.readUserState('scope');
  assert.equal(first.revision, 0);
  const bugs = Array.from({ length: 1050 }, (_, index) => ({ id: String(index), title: `🧪 #${index} \0\ud800` }));
  await b.writeUserState('scope', { bugs }, 0);
  await assert.rejects(a.writeUserState('scope', snapshot('stale'), first.revision), { statusCode: 409 });
  const current = a.readUserState('scope');
  assert.deepEqual(current.bugs, bugs);
  assert.equal(current.revision, 1);
  await assert.rejects(a.writeUserState('scope', { bugs: [...bugs, bugs[0]] }, current.revision));
  assert.deepEqual(b.readUserState('scope'), current);
  await b.writeUserState('scope', snapshot('newer'), current.revision);
  await assert.rejects(a.writeUserState('scope', snapshot('stale'), current.revision), { statusCode: 409 });
  assert.equal(a.readUserState('scope').bugs[0].title, 'newer');
  await a.writeUserState('other', snapshot('independent'), 0);
  assert.equal(b.readUserState('other').revision, 1);
});

test('PostgreSQL isolates identical user and entity IDs by tenant, rolls back failed snapshots and survives reopen', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bugflow-db-'));
  const filename = path.join(root, 'workflow.database-key');
  let db = openDatabase(filename);
  try {
    db.createTenant({ id: 'a', token: tokenA });
    db.createTenant({ id: 'b', token: tokenB });
    const a = db.createStore('a'), b = db.createStore('b');
    await Promise.all([a.writeUserState('same-person', snapshot('A')), b.writeUserState('same-person', snapshot('B'))]);
    a.scheduleSave('other-person', snapshot('other'));
    assert.equal(a.readUserState('same-person').bugs[0].title, 'A');
    assert.equal(b.readUserState('same-person').bugs[0].title, 'B');
    assert.equal(a.readUserState('other-person').bugs[0].title, 'other');
    assert.equal(db.authenticate(tokenA)!.id, 'a');
    assert.equal(db.authenticate('unknown'), null);
    db.rotateToken('a', 'c'.repeat(43));
    assert.equal(db.authenticate(tokenA), null);
    assert.equal(db.authenticate('c'.repeat(43))!.id, 'a');
    await assert.rejects(a.writeUserState('same-person', { ...snapshot('bad'), bugs: [{ id: 'duplicate' }, { id: 'duplicate' }] }));
    assert.equal(a.readUserState('same-person').bugs[0].title, 'A');
    db.close();
    db = openDatabase(filename);
    assert.equal(db.createStore('b').readUserState('same-person').bugs[0].title, 'B');
    assert.equal(db.createStore('a').readUserState('other-person').bugs[0].title, 'other');
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('legacy import supports the old doubled users directory, is atomic and does not repeat', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bugflow-migrate-'));
  const db = openDatabase();
  try {
    db.createTenant({ id: 'default', token: tokenA });
    const dir = path.join(root, '.workflow-data/users/users/person');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'state.json'), JSON.stringify(snapshot('legacy')));
    await writeFile(path.join(root, '.workflow-config.json'), JSON.stringify({ assignee: 'person' }));
    await writeFile(path.join(root, '.assignment-people.json'), JSON.stringify({ people: [{ name: 'A' }] }));
    assert.deepEqual(db.importLegacy(root, 'default'), { skipped: false, users: 1 });
    assert.equal(db.readSettings('default').config.assignee, 'person');
    assert.equal(db.createStore('default').readUserState('person').bugs[0].title, 'legacy');
    await db.createStore('default').writeUserState('person', snapshot('new'));
    assert.equal(db.importLegacy(root, 'default').skipped, true);
    assert.equal(db.createStore('default').readUserState('person').bugs[0].title, 'new');
    db.createTenant({ id: 'other', token: tokenB });
    assert.equal(db.createStore('other').readUserState('person').bugs.length, 0);
    await writeFile(path.join(dir, 'state.json'), '{malformed');
    assert.throws(() => db.importLegacy(root, 'other'));
    assert.deepEqual(db.readSettings('other').config, {});
    await writeFile(path.join(dir, 'state.json'), JSON.stringify(snapshot('fixed')));
    assert.equal(db.importLegacy(root, 'other').users, 1);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('application can start against a populated database with local legacy import disabled', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bugflow-skip-legacy-'));
  const db = openDatabase(root);
  let app: ReturnType<typeof createApp> | undefined;
  try {
    db.createTenant({ id: 'default', token: tokenA });
    const store = db.createStore('default');
    await store.writeUserState('person', snapshot('existing'));
    await writeFile(path.join(root, '.workflow-config.json'), JSON.stringify({ assignee: 'local' }));

    assert.throws(() => createApp({ rootDir: root }), /目标租户已有数据，拒绝覆盖/);
    app = createApp({ rootDir: root, environment: { IMPORT_LEGACY_DATA: 'false' } });
    assert.equal(store.readUserState('person').bugs[0].title, 'existing');
    assert.deepEqual(db.readSettings('default').config, {});
  } finally {
    await app?.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('background task center reads select only tenant-local work and preserve legacy JSON text', () => {
  const key = 'task-center-background';
  const db = openDatabase(key), raw = rawDatabase(key);
  try {
    db.createTenant({ id: 'a', token: tokenA });
    db.createTenant({ id: 'b', token: tokenB });
    db.createTenant({ id: 'empty', token: 'c'.repeat(43) });
    const write = (tenantId: string, payload: unknown) => raw.prepare(`
      INSERT INTO task_centers (tenant_id, payload) VALUES (?, ?)
      ON CONFLICT (tenant_id) DO UPDATE SET payload = excluded.payload
    `).run(tenantId, JSON.stringify(payload));
    const taskCenter = { tasks: [], devices: [], handoffs: [] };
    const job = { deviceId: 'local', contextSourceDeviceId: 'remote', status: 'queued' };
    write('a', { ...taskCenter, syncVersion: 7, executions: [
      { ...job, id: 'first' },
      { ...job, id: 'resume', resumeSessionId: 'existing' },
      { ...job, id: 'remote', deviceId: 'remote' },
      { ...job, id: 'complete', status: 'completed' },
      { ...job, id: 'second', resumeThreadId: '' },
    ], sessions: [
      { id: 'preparing', source: 'conversation', status: 'preparing' },
      { id: 'empty', source: 'conversation', status: 'ready', pendingMessage: '' },
      { id: 'ready', source: 'conversation', status: 'ready', pendingMessage: 'send' },
      { id: 'history', status: 'preparing' },
    ], groupChatRooms: [{ round: { status: 'completed' } }] });
    write('b', { ...taskCenter, syncVersion: '42', sessions: [], executions: [{ ...job, id: 'other' }], groupChatRooms: [{ round: { status: 'running' } }] });
    write('empty', { ...taskCenter, sessions: [], groupChatRooms: null });

    assert.deepEqual(db.readConversationExecutionCandidates('a').map(item => item.id), ['first', 'second']);
    assert.deepEqual(db.readConversationSessionCandidates('a').map(item => item.id), ['preparing', 'ready']);
    assert.deepEqual(db.readConversationExecutionCandidates('empty'), []);
    assert.deepEqual(db.readConversationSessionCandidates('empty'), []);
    assert.equal(db.hasRunningGroupChat('a'), false);
    assert.equal(db.hasRunningGroupChat('b'), true);
    assert.equal(db.hasRunningGroupChat('empty'), false);
    assert.equal(db.readTaskCenterVersion('a'), 7);
    assert.equal(db.readTaskCenterVersion('b'), 0);
    assert.equal(db.readTaskCenterVersion('empty'), 0);

    for (const text of ['before\0after', 'before\ud800after']) {
      const legacyMessage = { id: 'legacy', source: 'conversation', status: 'ready', pendingMessage: text };
      write('a', { ...taskCenter, syncVersion: 8, sessions: [legacyMessage], executions: [], groupChatRooms: [{ round: { status: 'running' } }] });
      assert.deepEqual(db.readConversationSessionCandidates('a'), [legacyMessage]);
      assert.equal(db.hasRunningGroupChat('a'), true);
      assert.equal(db.readTaskCenterVersion('a'), 8);
    }
  } finally {
    raw.close();
    db.close();
  }
});

test('transfer receipt survives reopen, stays tenant-scoped and cannot change a sealed digest', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'context-receipt-'));
  const filename = path.join(root, 'workflow.database-key');
  let db = openDatabase(filename);
  try {
    db.createTenant({ id: 'a', token: tokenA }); db.createTenant({ id: 'b', token: tokenB });
    const context = freezeSnapshot([{ role: 'user', text: '保留证据', source: 's' }], ['s']);
    db.recordContextTransferFailure('a', 'execution', 'device-a', 'device-b', context.id, context.digest, '来源暂时不可用');
    assert.equal(db.readContextTransfer('a', 'execution')?.status, 'failed');
    const bundle = db.recordContextTransfer('a', 'execution', 'device-a', 'device-b', context);
    assert.equal(db.readContextTransfer('a', 'execution')?.revision, 2);
    assert.equal(db.readContextTransfer('b', 'execution'), undefined);
    db.close(); db = openDatabase(filename);
    assert.equal(db.readContextTransfer('a', 'execution')?.manifestDigest, bundle.manifestDigest);
    assert.equal(db.recordContextTransfer('a', 'execution', 'device-a', 'device-b', context).manifestDigest, bundle.manifestDigest);
    const changed = freezeSnapshot([{ role: 'user', text: '不同内容', source: 's' }], ['s']);
    assert.throws(() => db.recordContextTransfer('a', 'execution', 'device-a', 'device-b', changed), /不能覆盖/);
    assert.throws(() => db.recordContextTransfer('a', 'execution', 'device-a', 'device-b', changed, 'new-context-key'), /不能覆盖/);
    assert.equal(db.readSessionContext('a', 'new-context-key'), null);
    assert.throws(() => db.recordContextTransfer('a', 'execution', 'device-a', 'device-c', context), /不能覆盖/);
    assert.equal(db.readContextTransfer('a', 'execution')?.revision, 2);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});


test('detached objects and manifest survive restart, remain tenant scoped, and reject changed bytes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'context-objects-'));
  const filename = path.join(root, 'workflow.database-key');
  let db = openDatabase(filename);
  try {
    db.createTenant({ id: 'a', token: tokenA }); db.createTenant({ id: 'b', token: tokenB });
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    const snapshot = freezeSnapshot([{ role: 'user', text: `data:image/png;base64,${image.toString('base64')}`, source: 's' }], ['s']);
    const detached = detachSnapshot(snapshot), object = detached.objects[0]!;
    assert.ok(object);
    assert.throws(() => db.saveContextObject('a', 'job', object.digest, object.mimeType, Buffer.from('changed')), /摘要无效/);
    db.saveContextObject('a', 'job', object.digest, object.mimeType, object.data);
    db.saveContextObject('a', 'job', object.digest, object.mimeType, object.data);
    db.recordContextTransfer('a', 'job', 'A', 'B', snapshot, 'job', detached.manifest);
    assert.equal(db.readContextManifest('a', 'job')?.manifestDigest, detached.manifest.manifestDigest);
    assert.equal(db.readContextObject('b', 'job', object.digest), null);
    db.close(); db = openDatabase(filename);
    assert.deepEqual(Buffer.from(db.readContextObject('a', 'job', object.digest)!.bytes), image);
    assert.deepEqual(db.readSessionContext('a', 'job'), snapshot);
    assert.throws(() => db.saveContextObject('a', 'job', '0'.repeat(64), 'image/png', image), /摘要无效/);
    assert.equal(db.readContextManifest('a', 'job')?.manifestDigest, detached.manifest.manifestDigest);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('new schemas seal a single manifest per execution, preserve its version and reject conflicting encodings', t => {
  const key = randomUUID(), db = openDatabase(key);
  t.after(() => db.close());
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const snapshot = freezeSnapshot([{ role: 'user', source: 's', text: JSON.stringify([
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } }
  ]) }], ['s']);
  const v3 = detachSnapshot(snapshot), v4 = detachSnapshot(snapshot, 4);
  assert.equal(v3.manifest.schemaVersion, 3);
  assert.equal(v4.manifest.schemaVersion, 4);
  assert.equal(v4.objects.length, 1);
  const extra = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'binary');
  for (const [tenantId, bundle, conflicting] of [['a', v3, v4], ['b', v4, v3]] as const) {
    db.createTenant({ id: tenantId, token: randomUUID() });
    for (const object of bundle.objects) db.saveContextObject(tenantId, 'job', object.digest, object.mimeType, object.data);
    db.recordContextTransfer(tenantId, 'job', 'A', 'B', snapshot, 'job', bundle.manifest);
    db.saveContextManifest(tenantId, 'job', bundle.manifest);
    assert.throws(() => db.saveContextManifest(tenantId, 'job', conflicting.manifest), { statusCode: 409 });
    assert.throws(() => db.recordContextTransfer(tenantId, 'job', 'A', 'B', snapshot, 'job', conflicting.manifest), { statusCode: 409 });
    assert.throws(() => db.saveContextObject(tenantId, 'job', createHash('sha256').update(extra).digest('hex'), 'image/gif', extra), /已封存/);
    assert.deepEqual(db.readContextManifest(tenantId, 'job'), bundle.manifest);
  }
  db.recordContextTransfer('a', 'download', 'local', 'B', snapshot);
  const other = detachSnapshot({ ...snapshot, id: randomUUID() }, 4);
  assert.throws(() => db.saveContextManifest('a', 'download', other.manifest), /来源快照/);
  for (const object of v4.objects) db.saveContextObject('a', 'download', object.digest, object.mimeType, object.data);
  db.saveContextManifest('a', 'download', v4.manifest);
  const reopened = openDatabase(key);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.readContextManifest('a', 'download'), v4.manifest);
  assert.deepEqual(reopened.readContextManifest('a', 'job'), v3.manifest);
  assert.deepEqual(reopened.readContextManifest('b', 'job'), v4.manifest);
  const raw = rawDatabase(key);
  t.after(() => raw.close());
  raw.prepare('UPDATE context_transfer_manifests SET schema_version = 3 WHERE tenant_id = ? AND execution_id = ?').run('b', 'job');
  assert.throws(() => reopened.readContextManifest('b', 'job'), /版本或摘要不一致/);
});
