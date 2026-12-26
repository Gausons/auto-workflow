import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { syncedSessionId } from '../../src/sessionIdentity.js';
import { openDatabase } from './database.js';
import { createTaskCenter } from '../../src/taskCenter.js';

// Run with node --import tsx scripts/testing/run.ts node scripts/testing/taskCenter.bench.ts
test('task center with 1,000 remote histories', async t => {
  const database = openDatabase();
  t.after(() => database.close());
  const tenantId = 'bench';
  database.createTenant({ id: tenantId, token: 'a'.repeat(32) });
  const center = createTaskCenter({ database, tenantId, history: { catalog: async () => ({ providers: [], sessions: [] }) } });
  const heartbeat = (sessions: unknown[] = []) => center.command({
    action: 'heartbeat', deviceId: 'remote', name: 'Linux', agents: ['codex'], sessions
  }, { id: 'owner' });
  await heartbeat();
  database.mutateTaskCenter(tenantId, data => {
    for (let i = 0; i < 1000; i++) data.sessions.push({
      id: syncedSessionId('remote', 'codex', 's' + i), nativeId: 's' + i,
      deviceId: 'remote', agent: 'codex', title: '历史', cwd: '', updatedAt: new Date().toISOString(),
      recordMode: 'synced', excerpt: randomBytes(17250).toString('base64')
    });
  });
  await heartbeat();
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const version = database.readTaskCenterVersion(tenantId);
    const v = performance.now();
    await heartbeat();
    const h = performance.now();
    const delta = await center.changes(version);
    const d = performance.now();
    await heartbeat([{ nativeId: 's500', agent: 'codex', title: '更新' + i, remoteHistory: {
      offset: 0, total: 1, sourcePartial: false, truncated: false, messages: [{ role: 'user', text: '更新' }]
    } }]);
    const u = performance.now();
    const bytes = Buffer.byteLength(JSON.stringify(await center.changes(delta.version)));
    const end = performance.now();
    const full = Buffer.byteLength(JSON.stringify(await center.snapshot()));
    const fullEnd = performance.now();
    const compact = Buffer.byteLength(JSON.stringify(await center.snapshot(true)));
    console.log({
      versionMs: v - start, heartbeatMs: h - v, deviceDeltaMs: d - h,
      oneUpdateMs: u - d, oneDeltaMs: end - u, oneDeltaBytes: bytes,
      snapshotMs: fullEnd - end, snapshotBytes: full,
      compactMs: performance.now() - fullEnd, compactBytes: compact
    });
  }
});
