import test from 'node:test';
import assert from 'node:assert/strict';
import { deploymentEnvironment, parseDeployment, withDeploymentAgents } from '../packages/device-agent/src/connect.js';
import { deviceDeploymentCommand } from '../shared/deviceDeployment.js';
import { resolveAcpLaunch } from '../src/acpConfig.js';
import { DeviceCertificateError } from '../src/deviceTransport.js';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const config = () => ({ url: 'https://work.example.com', deploymentToken: 'd'.repeat(43), expiresAt: Date.now() + 600_000 });

test('deployment round trips safe shell arguments and rejects invalid or insecure addresses', () => {
  const value = config();
  for (const command of [deviceDeploymentCommand(value), deviceDeploymentCommand(value, 'background')]) {
    const args = command.split(' ');
    assert.deepEqual(parseDeployment(args[args.indexOf('--connect') + 1]), value);
  }
  for (const bad of ['', '$bad', 'a'.repeat(8193), encode(null), encode({}), encode({ ...value, deploymentToken: 'secret;$(bad)' }),
    ...['file:///tmp/file', 'http://work.example.com', 'https://user:pass@work.example.com', 'https://work.example.com/path', 'https://work.example.com/?token=secret'].map(url => encode({ ...value, url }))]) {
    assert.throws(() => parseDeployment(bad), /部署参数无效/);
  }
});

test('deployment accepts only additional ACP presets and preserves locally configured agents and opt-outs', () => {
  const value = config();
  for (const mode of ['service', 'background'] as const) {
    const original = deviceDeploymentCommand(value, mode);
    assert.doesNotMatch(original, /acp-agents/);
    const selected = deviceDeploymentCommand(value, mode, ['pi', 'deepseekharness', 'pi']);
    assert.equal(selected, original + ' --acp-agents=pi,deepseekharness');
    assert.deepEqual(parseDeployment(selected.split('--connect ')[1]!.split(' ')[0]!), value);
  }
  const env = { ACP_AGENTS: 'my-agent, pi', ACP_PI_ENABLED: 'false' };
  assert.deepEqual(withDeploymentAgents(env), env);
  const merged = withDeploymentAgents(env, 'pi,deepseekharness');
  assert.equal(merged.ACP_AGENTS, 'my-agent,pi,deepseekharness');
  assert.equal(env.ACP_AGENTS, 'my-agent, pi');
  assert.equal(resolveAcpLaunch('pi', merged), null);
  for (const id of ['codex', 'my-agent', '', 'pi --service', 'pi;echo bad', '$(bad)', 'constructor']) {
    assert.throws(() => deviceDeploymentCommand(value, 'service', [id]), /预设 Agent/);
    assert.throws(() => withDeploymentAgents(env, id), /预设 Agent/);
  }
});

test('deployment exchanges once with no redirects, replaces inherited credentials and never saves a password', async () => {
  const old = { WORKBENCH_TOKEN: 'other-token', WORKBENCH_USERNAME: 'other', WORKBENCH_PASSWORD: 'old', WORKBENCH_URL: 'https://other.example.com', WORKBENCH_SYNC_EXCERPTS: 'false' };
  let calls = 0;
  const result = await deploymentEnvironment(encode(config()), old, async (url, init) => {
    calls++;
    assert.equal(String(url), 'https://work.example.com/api/auth/device-deployment/exchange');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), { deploymentToken: 'd'.repeat(43) });
    assert.ok(!JSON.stringify(init).includes('other-token'));
    return new Response(JSON.stringify({ token: 's'.repeat(43) }));
  });
  assert.equal(calls, 1);
  assert.equal(result.WORKBENCH_TOKEN, 's'.repeat(43));
  assert.equal(result.WORKBENCH_USERNAME, undefined);
  assert.equal(result.WORKBENCH_PASSWORD, undefined);
  assert.equal(result.WORKBENCH_URL, 'https://work.example.com');
  assert.equal(result.WORKBENCH_SYNC_EXCERPTS, 'false');
  assert.equal(old.WORKBENCH_TOKEN, 'other-token');
});

test('expired, consumed, denied and uncertain exchanges never retry or leak secrets', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => { calls++; throw new Error('secret-diagnostic'); };
  await assert.rejects(deploymentEnvironment(encode({ ...config(), expiresAt: 1 }), {}, fetchImpl), /已过期/);
  assert.equal(calls, 0);
  await assert.rejects(deploymentEnvironment(encode(config()), {}, fetchImpl), error => {
    assert.match(String(error), /结果未知/); assert.doesNotMatch(String(error), /secret-diagnostic/); return true;
  });
  assert.equal(calls, 1);
  for (const status of [401, 403, 500]) {
    await assert.rejects(deploymentEnvironment(encode(config()), {}, async () => new Response('server-secret', { status })), /临时令牌已使用或失效|设备授权失败/);
  }
  await assert.rejects(deploymentEnvironment(encode(config()), {}, async () => new Response('{}')), /响应无效/);
});

test('deployment reports a TLS certificate rejection without retrying the exchange', async () => {
  let attempts = 0;
  await assert.rejects(deploymentEnvironment(encode(config()), {}, async () => {
    attempts++;
    throw new DeviceCertificateError();
  }), /无法验证工作台的 HTTPS 证书/);
  assert.equal(attempts, 1);
});
