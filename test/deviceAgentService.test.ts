import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { connectorId, openConnectorControl, serviceProfilePath } from '../packages/device-agent/src/control.js';
import { installDeviceService } from '../packages/device-agent/src/service.js';

const oldToken = 'a'.repeat(43), newToken = 'b'.repeat(43);

async function fixture(t: TestContext, logoutStatus = 200) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'connector-service-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logouts: string[] = [];
  const server = createServer((request, response) => {
    assert.equal(request.url, '/api/auth/logout');
    assert.equal(request.method, 'POST');
    logouts.push(request.headers.authorization!.slice('Bearer '.length));
    response.writeHead(logoutStatus).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const identity = { origin: `http://127.0.0.1:${address.port}`, tenantId: 'one', userId: 'owner' };
  const calls: string[] = [], registrations: Array<{ plist: string; profile: string }> = [];
  const stateDir = path.join(root, 'state');
  const profile = serviceProfilePath(root, connectorId(stateDir));
  let plistFile: string;
  const configuration = async () => ({ plist: await readFile(plistFile, 'utf8'), profile: await readFile(profile, 'utf8') });
  const install = (token: string, { changes, environment, failOnce, onBootout }: {
    changes?: Partial<typeof identity>; environment?: NodeJS.ProcessEnv; failOnce?: 'print' | 'bootout' | 'bootstrap'; onBootout?: () => Promise<void>;
  } = {}) =>
    installDeviceService({
      root, entry: path.join(root, token === oldToken ? 'old.mjs' : 'new.mjs'),
      authorization: { ...identity, ...changes, token }, environment: { WORKBENCH_DEVICE_DIR: stateDir, ...environment },
      async control([action, , plist]) {
        calls.push(action);
        if (action === 'bootout') await onBootout?.();
        if (action === 'bootstrap') {
          plistFile = plist;
          registrations.push(await configuration());
        }
        if (action === failOnce) {
          failOnce = undefined;
          throw new Error('fixture launchctl error');
        }
      }
    });
  return { root, stateDir, identity, install, calls, registrations, logouts, configuration };
}

test('service enrollment leaves a running non-service connector alone', async t => {
  const { root, stateDir, identity, install, calls, logouts } = await fixture(t);
  let stopped = false;
  const connector = await openConnectorControl({ root, stateDir, identity, stop() { stopped = true; } });
  try {
    await connector.ready();
    await assert.rejects(install(newToken), /已在运行/);
    assert.equal(stopped, false);
    assert.deepEqual(calls, []);
    assert.deepEqual(logouts, [newToken]);
  } finally { await connector.close(); }
});

test('a different tenant or account cannot replace an existing service in the same directory', async t => {
  const { install, calls, registrations, logouts, configuration } = await fixture(t);
  await install(oldToken);
  for (const changes of [{ tenantId: 'two' }, { userId: 'other' }]) {
    await assert.rejects(install(newToken, { changes }), /其他工作台或账号/);
  }
  assert.deepEqual(calls, ['bootstrap']);
  assert.deepEqual(logouts, [newToken, newToken]);
  assert.deepEqual(await configuration(), registrations[0]);
});

test('missing device identity cannot be recreated to replace another account’s service', async t => {
  const { stateDir, install, calls, logouts } = await fixture(t);
  await install(oldToken);
  const binding = path.join(stateDir, 'connection.json');
  await rm(binding);
  await assert.rejects(install(newToken, { changes: { userId: 'other' } }), /无法验证/);
  await assert.rejects(readFile(binding), { code: 'ENOENT' });
  assert.deepEqual(calls, ['bootstrap']);
  assert.deepEqual(logouts, [newToken]);
});

test('an oversized replacement profile is rejected before unloading the old service', async t => {
  const { install, calls, registrations, logouts, configuration } = await fixture(t);
  await install(oldToken);
  await assert.rejects(install(newToken, { environment: { WORKBENCH_DEVICE_NAME: '机'.repeat(22_000) } }), /常驻配置过大/);
  assert.deepEqual(calls, ['bootstrap']);
  assert.deepEqual(await configuration(), registrations[0]);
  assert.deepEqual(logouts, [newToken]);
});

test('a second deployment cannot interrupt a replacement while the old worker is stopping', async t => {
  const { install, calls, logouts, configuration } = await fixture(t);
  await install(oldToken);
  const concurrent = 'c'.repeat(43);
  await install(newToken, { async onBootout() {
    await assert.rejects(install(concurrent), /常驻配置正在修改/);
    assert.equal(JSON.parse((await configuration()).profile).token, oldToken);
  } });
  assert.deepEqual(calls, ['bootstrap', 'print', 'bootout', 'bootstrap']);
  assert.deepEqual(logouts, [concurrent, oldToken]);
  assert.equal(JSON.parse((await configuration()).profile).token, newToken);
});

for (const failure of ['print', 'bootout', 'bootstrap'] as const) {
  test(`failed ${failure} during service replacement preserves the old registration and revokes only the new credential`, async t => {
    const { install, calls, registrations, logouts, configuration } = await fixture(t);
    await install(oldToken);
    await assert.rejects(install(newToken, { failOnce: failure }), /常驻/);
    assert.deepEqual(calls, {
      print: ['bootstrap', 'print'],
      bootout: ['bootstrap', 'print', 'bootout'],
      bootstrap: ['bootstrap', 'print', 'bootout', 'bootstrap', 'bootstrap']
    }[failure]);
    if (failure === 'bootstrap') assert.match(registrations[1].plist, /new\.mjs/);
    assert.deepEqual(registrations.at(-1), registrations[0]);
    assert.deepEqual(await configuration(), registrations[0]);
    assert.deepEqual(logouts, [newToken]);
  });
}

test('unconfirmed old credential revocation is reported without revoking the replacement', async t => {
  const { install, logouts, configuration } = await fixture(t, 503);
  await install(oldToken);
  const replacement = await install(newToken);
  assert.equal(replacement.previousRevoked, false);
  assert.equal(JSON.parse((await configuration()).profile).token, newToken);
  assert.deepEqual(logouts, [oldToken]);
});
