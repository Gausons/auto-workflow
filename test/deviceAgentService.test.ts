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
  let loaded = false;
  const configuration = async () => ({ plist: await readFile(plistFile, 'utf8'), profile: await readFile(profile, 'utf8') });
  const install = (token: string, { changes, environment, failOnce, onBootout, stillUnloading, bootstrapError }: {
    changes?: Partial<typeof identity>; environment?: NodeJS.ProcessEnv; failOnce?: 'print' | 'bootout' | 'bootstrap'; onBootout?: () => Promise<void>;
    stillUnloading?: () => Promise<boolean>; bootstrapError?: Error;
  } = {}) =>
    installDeviceService({
      root, entry: path.join(root, token === oldToken ? 'old.mjs' : 'new.mjs'),
      authorization: { ...identity, ...changes, token }, environment: { WORKBENCH_DEVICE_DIR: stateDir, ...environment },
      async control([action, , plist]) {
        calls.push(action);
        if (action === 'print' && !loaded && !await stillUnloading?.()) {
          throw Object.assign(new Error('not loaded'), { code: 113 });
        }
        if (action === 'bootout') await onBootout?.();
        if (action === 'bootstrap') {
          plistFile = plist;
          registrations.push(await configuration());
          if (bootstrapError) throw bootstrapError;
        }
        if (action === failOnce) {
          failOnce = undefined;
          throw new Error('fixture launchctl error');
        }
        if (action === 'bootout') loaded = false;
        if (action === 'bootstrap') loaded = true;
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

test('service profiles retain window sharing opt-out and ACP settings without unrelated credentials or unregistered commands', async t => {
  const { install, configuration } = await fixture(t);
  const settings = {
    WORKBENCH_WINDOW_SHARING: 'false',
    ACP_ENABLED: 'true', ACP_AGENTS: 'pi,deepseekharness,my-agent',
    ACP_PI_EXECUTABLE: './tools/pi adapter', ACP_PI_ARGS: '[]',
    ACP_DEEPSEEKHARNESS_ENABLED: 'false',
    ACP_MY_AGENT_EXECUTABLE: 'example-adapter', ACP_MY_AGENT_ARGS: '["--stdio","two words"]'
  };
  await install(oldToken, { environment: {
    ...settings, ACP_OTHER_EXECUTABLE: 'ignored', ACP_OTHER_ARGS: '["unused"]',
    ACP_PI_TOKEN: 'ignored', ACP_MY_AGENT_API_KEY: 'ignored', DEEPSEEK_API_KEY: 'ignored',
    WORKBENCH_PASSWORD: 'ignored', WORKBENCH_TOKEN: 'ignored'
  } });
  const original = await configuration();
  assert.deepEqual(JSON.parse(original.profile).environment, { ...settings, ACP_PI_EXECUTABLE: path.resolve(settings.ACP_PI_EXECUTABLE) });
  assert.doesNotMatch(original.plist, /ACP_|example-adapter|ignored/);
  await assert.rejects(install(newToken, { failOnce: 'bootstrap', environment: { ACP_ENABLED: 'false' } }), /已重新加载原配置/);
  assert.deepEqual(await configuration(), original);
});

test('service enrollment honors individual preset opt-ins and removes them on redeployment', async t => {
  const { install, configuration } = await fixture(t);
  const environment = { ACP_PI_ENABLED: 'true', ACP_DEEPSEEKHARNESS_EXECUTABLE: 'dsh', ACP_DEEPSEEKHARNESS_ARGS: '["--profile","acp"]' };
  await install(oldToken, { environment });
  assert.deepEqual(JSON.parse((await configuration()).profile).environment, environment);
  await install(newToken, { environment: { ACP_CLAUDE_ENABLED: 'false' } });
  assert.deepEqual(JSON.parse((await configuration()).profile).environment, { ACP_CLAUDE_ENABLED: 'false' });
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
  assert.deepEqual(calls, ['bootstrap', 'print', 'bootout', 'print', 'bootstrap']);
  assert.deepEqual(logouts, [concurrent, oldToken]);
  assert.equal(JSON.parse((await configuration()).profile).token, newToken);
});

test('service replacement waits for launchd to remove the old job even when the control port is free', async t => {
  const { install, calls, registrations, logouts, configuration } = await fixture(t);
  await install(oldToken);
  let checks = 0;
  await install(newToken, { async stillUnloading() {
    assert.deepEqual(await configuration(), registrations[0]);
    assert.deepEqual(logouts, []);
    return ++checks < 3;
  } });
  assert.deepEqual(calls, ['bootstrap', 'print', 'bootout', 'print', 'print', 'print', 'bootstrap']);
  assert.equal(registrations.length, 2);
  assert.equal(JSON.parse((await configuration()).profile).token, newToken);
  assert.deepEqual(logouts, [oldToken]);
});

test('an unknown launchd status after bootout leaves the original files in place and does not start a worker', async t => {
  const { install, calls, registrations, logouts, configuration } = await fixture(t);
  await install(oldToken);
  await assert.rejects(install(newToken, { async stillUnloading() {
    throw Object.assign(new Error('access denied'), { code: 1 });
  } }), /无法检查/);
  assert.deepEqual(calls, ['bootstrap', 'print', 'bootout', 'print']);
  assert.deepEqual(await configuration(), registrations[0]);
  assert.deepEqual(logouts, [newToken]);
});

test('a stuck launchd job times out without overwriting the profile or bootstrapping another job', async t => {
  const { install, calls, registrations, logouts, configuration } = await fixture(t);
  await install(oldToken);
  await assert.rejects(install(newToken, { async stillUnloading() {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 91_000);
    return true;
  } }), /卸载超时/);
  assert.deepEqual(calls, ['bootstrap', 'print', 'bootout', 'print']);
  assert.deepEqual(await configuration(), registrations[0]);
  assert.deepEqual(logouts, [newToken]);
});

test('failure to restart the restored service reports the launchctl code without exposing credentials', async t => {
  const { install, calls, registrations, logouts, configuration } = await fixture(t);
  await install(oldToken);
  const bootstrapError = Object.assign(new Error(newToken), { code: 5 });
  await assert.rejects(install(newToken, { bootstrapError }), (error: Error) => {
    assert.match(error.message, /已恢复原配置文件.*重新加载.*bootstrap.*5.*--status/);
    assert.ok(!error.message.includes(newToken));
    return true;
  });
  assert.deepEqual(calls, ['bootstrap', 'print', 'bootout', 'print', 'bootstrap', 'bootstrap']);
  assert.deepEqual(await configuration(), registrations[0]);
  assert.deepEqual(logouts, [newToken]);
});

for (const failure of ['print', 'bootout', 'bootstrap'] as const) {
  test(`failed ${failure} during service replacement preserves the old registration and revokes only the new credential`, async t => {
    const { install, calls, registrations, logouts, configuration } = await fixture(t);
    await install(oldToken);
    await assert.rejects(install(newToken, { failOnce: failure }), /常驻/);
    assert.deepEqual(calls, {
      print: ['bootstrap', 'print'],
      bootout: ['bootstrap', 'print', 'bootout'],
      bootstrap: ['bootstrap', 'print', 'bootout', 'print', 'bootstrap', 'bootstrap']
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
