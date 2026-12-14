import * as acp from '@agentclientprotocol/sdk';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { AcpAgentConnection, AcpPreferredRunner, AcpTaskRunner, AgentRunnerSet, configuredAcpAgents, resolveAcpLaunch } from '../src/acpAgent.js';
import { agentDisplayName } from '../shared/agentLabels.js';
import { agentAuthenticationMessage } from '../shared/agentAuthentication.js';
import type { Execution } from '../shared/taskTypes.js';

interface TestJob {
  id: string; agent?: string; protocol?: string; projectId?: string; status?: string; sessionId?: string | null;
  resumeSessionId?: string; conversationId?: string; cwd?: string; prompt?: string; title?: string; output?: string;
  model?: string | null; reasoningEffort?: string | null; desktopOpened?: boolean; message?: string;
  [key: string]: unknown;
}

test('resolves ACP for built-in and custom agents and supports explicit opt-out', () => {
  assert.deepEqual(resolveAcpLaunch('codex', {}), { command: 'codex-acp', args: [] });
  assert.deepEqual(resolveAcpLaunch('claude', { ACP_CLAUDE_EXECUTABLE: '/bin/claude-acp', ACP_CLAUDE_ARGS: '["--stdio"]' }), { command: '/bin/claude-acp', args: ['--stdio'] });
  assert.deepEqual(resolveAcpLaunch('gemini', { ACP_GEMINI_EXECUTABLE: 'gemini', ACP_GEMINI_ARGS: '["--acp"]' }), { command: 'gemini', args: ['--acp'] });
  assert.equal(resolveAcpLaunch('codex', { ACP_ENABLED: 'false' }), null);
  assert.throws(() => resolveAcpLaunch('custom', { ACP_CUSTOM_EXECUTABLE: 'agent', ACP_CUSTOM_ARGS: 'bad' }), /JSON/);
});

test('additional ACP presets require opt-in and never run a shell or replace explicit arguments', () => {
  assert.deepEqual(configuredAcpAgents({}), ['codex', 'claude']);
  assert.deepEqual(configuredAcpAgents({ ACP_AGENTS: 'pi, deepseekharness,pi,my-agent', ACP_PI_ENABLED: 'true', ACP_GEMINI_EXECUTABLE: '/opt/gemini' }),
    ['codex', 'claude', 'pi', 'deepseekharness', 'my-agent', 'gemini']);
  assert.deepEqual(configuredAcpAgents({ ACP_PI_ENABLED: 'true', ACP_KIMI_EXECUTABLE: '' }), ['codex', 'claude', 'pi']);
  const commands = {
    pi: ['pi-acp'], deepseekharness: ['dsh', '--profile', 'acp'], gemini: ['gemini', '--acp'],
    opencode: ['opencode', 'acp'], qwen: ['qwen', '--acp'], kimi: ['kimi', 'acp'], copilot: ['copilot', '--acp', '--stdio']
  };
  for (const [id, [command, ...args]] of Object.entries(commands)) {
    assert.deepEqual(resolveAcpLaunch(id, {}), { command, args });
    assert.equal(resolveAcpLaunch(id, { ACP_ENABLED: 'false' }), null);
    assert.equal(resolveAcpLaunch(id, { [`ACP_${id.toUpperCase()}_ENABLED`]: 'false' }), null);
  }
  assert.deepEqual(resolveAcpLaunch('deepseekharness', { ACP_DEEPSEEKHARNESS_EXECUTABLE: '/tools/DeepSeek Harness/dsh' }),
    { command: '/tools/DeepSeek Harness/dsh', args: ['--profile', 'acp'] });
  assert.deepEqual(resolveAcpLaunch('deepseekharness', { ACP_DEEPSEEKHARNESS_ARGS: '[]' }), { command: 'dsh', args: [] });
  assert.deepEqual(resolveAcpLaunch('pi', { ACP_PI_ARGS: '["one argument","$HOME"]' }), { command: 'pi-acp', args: ['one argument', '$HOME'] });
  assert.throws(() => resolveAcpLaunch('pi', { ACP_PI_ARGS: '[3]' }), /JSON/);
  assert.equal(resolveAcpLaunch('constructor', {}), null);
  assert.equal(agentDisplayName('pi', '开发'), '开发（Pi）');
  assert.equal(agentDisplayName('deepseekharness', 'DeepSeek Harness'), 'DeepSeek Harness');
  assert.equal(agentDisplayName('custom-agent'), 'custom-agent');
  assert.match(agentAuthenticationMessage('Authentication required', 'deepseekharness'), /DeepSeek Harness 需要认证/);
});

test('enumerates built-in and configured ACP Agents without duplicate targets', async () => {
  assert.deepEqual(configuredAcpAgents({ ACP_AGENTS: 'claude,my-agent,codex' }), ['codex', 'claude', 'my-agent']);
  const starts: TestJob[] = [];
  const available = { projects: async () => [{ id: 'acp:codex', agent: 'codex' }], start: async (job: TestJob) => starts.push(job), close() {} };
  const unavailable = { projects: async () => { throw new Error('unavailable'); }, close() {} };
  const set = new AgentRunnerSet([['codex', available], ['claude', unavailable]]);
  assert.deepEqual(await set.projects('/repo'), [{ id: 'acp:codex', agent: 'codex' }]);
  await set.start({ id: 'job', agent: 'codex' });
  assert.equal(starts.length, 1); set.close();
  const auth = { projects: async () => { throw Object.assign(new Error('Pi 需要认证'), { code: 'AGENT_AUTH_REQUIRED' }); }, close() {} };
  const blocked = new AgentRunnerSet([['codex', unavailable], ['pi', auth]]);
  await assert.rejects(blocked.projects('/repo'), /Pi 需要认证/);
  blocked.close();
});

test('Codex ACP starts the configured Codex installation and preserves an explicit adapter override', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-codex-environment-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sdk = pathToFileURL(path.resolve('node_modules/@agentclientprotocol/sdk/dist/acp.js')).href;
  const fixture = path.join(root, 'adapter.mjs');
  await writeFile(fixture, `
    import { Readable, Writable } from 'node:stream';
    import * as acp from ${JSON.stringify(sdk)};
    acp.agent({ name: 'fixture' }).onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [],
      agentInfo: { name: process.env.CODEX_PATH || 'unset', version: process.env.INITIAL_AGENT_MODE || 'unset' }
    })).connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
  `);
  for (const [environment, expected] of [
    [{ CODEX_EXECUTABLE: '/explicit/desktop codex' }, '/explicit/desktop codex'],
    [{ CODEX_EXECUTABLE: '/explicit/codex', CODEX_PATH: '/custom/adapter codex' }, '/custom/adapter codex']
  ] as const) {
    const connection = new AcpAgentConnection({ agent: 'codex', launch: { command: process.execPath, args: [fixture] }, environment });
    try {
      const initialized = await connection.initialize();
      assert.equal(initialized.agentInfo?.name, expected); assert.equal(initialized.agentInfo?.version, 'agent');
    } finally { connection.close(); }
  }
});

test('performs a real ACP v1 initialize, session/new, session/prompt and update exchange', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bugflow-acp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sdk = pathToFileURL(path.resolve('node_modules/@agentclientprotocol/sdk/dist/acp.js')).href;
  const agentFile = path.join(root, 'agent.mjs');
  await writeFile(agentFile, `
    import { Readable, Writable } from 'node:stream';
    import * as acp from ${JSON.stringify(sdk)};
    const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
    const configOptions = [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'Model 1' }, { value: 'm2', name: 'Model 2' }] },
      { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }
    ];
    acp.agent({ name: 'fixture' })
      .onRequest(acp.methods.agent.initialize, () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { promptCapabilities: { image: true } }, authMethods: [], agentInfo: { name: 'fixture', version: '1' } }))
      .onRequest(acp.methods.agent.session.new, () => ({ sessionId: 'session-fixture', configOptions }))
      .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
        configOptions.find(item => item.id === params.configId).currentValue = params.value;
        return { configOptions };
      })
      .onRequest(acp.methods.agent.session.prompt, async ctx => {
        const permission = await ctx.client.request(acp.methods.client.session.requestPermission, {
          sessionId: ctx.params.sessionId,
          toolCall: { toolCallId: 'tool-1', title: '修改文件', kind: 'edit', status: 'pending' },
          options: [{ optionId: 'yes', name: '允许一次', kind: 'allow_once' }, { optionId: 'no', name: '拒绝', kind: 'reject_once' }]
        });
        const selected = permission.outcome.outcome === 'selected' ? permission.outcome.optionId : 'cancelled';
        const kinds = ctx.params.prompt.map(block => block.type).join(',');
        await ctx.client.notify(acp.methods.client.session.update, { sessionId: ctx.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP 完成:' + selected + ':' + kinds } } });
        return { stopReason: 'end_turn' };
      })
      .onNotification(acp.methods.agent.session.cancel, () => {})
      .connect(stream);
  `);
  const connection = new AcpAgentConnection({ agent: 'fixture', launch: { command: process.execPath, args: [agentFile] }, environment: process.env });
  t.after(() => connection.close());
  const updates: Array<{ update: { content: { text: string } } }> = []; connection.on('update', update => updates.push(update));
  connection.on('permission', () => connection.respond('accept'));
  const initialized = await connection.initialize();
  assert.equal(initialized.protocolVersion, 1);
  const session = await connection.newSession(root); assert.equal(session.sessionId, 'session-fixture');
  await connection.configure(session, 'm2', 'high');
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const image = path.join(root, 'history.png'); await writeFile(image, imageBytes);
  const markdown = path.join(root, 'handoff.md'); await writeFile(markdown, '# 会话交接\n\n原始图片已内嵌');
  const sha256 = (await import('node:crypto')).createHash('sha256').update(imageBytes).digest('hex');
  assert.deepEqual(await connection.prompt('执行', [{ id: 'image-1', path: image, mimeType: 'image/png', sha256, size: imageBytes.length }], markdown), { stopReason: 'end_turn' });
  assert.equal(updates[0].update.content.text, 'ACP 完成:yes:text,resource_link,text,image');

});

test('ACP preferred runner only falls back when ACP is unavailable', async () => {
  const calls: string[] = [];
  const preferred = new AcpPreferredRunner({
    primary: { projects: async () => { calls.push('acp'); return [{ id: 'acp:codex', protocol: 'acp' }]; }, start: async () => {}, close() {} },
    fallback: { projects: async () => { calls.push('legacy'); return []; }, start: async () => {}, close() {} }
  });
  assert.equal((await preferred.projects('/repo'))[0].protocol, 'acp');
  assert.deepEqual(calls, ['acp']);

  const fallbackCalls: string[] = [];
  const fallback = new AcpPreferredRunner({
    primary: { projects: async () => { fallbackCalls.push('acp'); throw Object.assign(new Error(), { code: 'ACP_UNAVAILABLE' }); }, close() {} },
    fallback: { projects: async () => { fallbackCalls.push('legacy'); return [{ id: 'legacy' }]; }, close() {} }
  });
  assert.equal((await fallback.projects('/repo'))[0].id, 'legacy');
  assert.deepEqual(fallbackCalls, ['acp', 'legacy']);

  let started: TestJob | undefined;
  const startFallback = new AcpPreferredRunner({
    primary: { start: async () => { throw Object.assign(new Error('handshake failed'), { code: 'ACP_UNAVAILABLE' }); }, close() {} },
    fallback: { start: async (job: TestJob) => { started = job; return job; }, close() {} }
  });
  await startFallback.start({ id: 'job', protocol: 'acp', projectId: 'acp:codex', agent: 'codex' });
  assert.equal(started?.protocol, 'legacy'); assert.equal(started?.projectId, undefined);
});

test('Codex ACP uses the desktop model catalog and routes unsupported new models through App Server', async () => {
  const primaryStarts: TestJob[] = [], fallbackStarts: TestJob[] = [];
  const preferred = new AcpPreferredRunner({
    synchronizeModels: true,
    primary: {
      projects: async () => [{ id: 'acp:codex', cwd: '/repo', protocol: 'acp', models: [{ id: 'gpt-6-astra', name: '6 Astra' }], defaultModel: 'gpt-5.6-sol' }],
      start: async (job: TestJob) => { primaryStarts.push(job); }, close() {}
    },
    fallback: {
      projects: async () => [{ id: 'workspace:repo', cwd: '/repo', protocol: 'legacy', appServerProjectId: null, models: [{ id: 'gpt-6-astra', name: 'GPT-6-Astra' }, { id: 'gpt-6-sol', name: 'GPT-6-Sol' }], defaultModel: 'gpt-6-astra' }],
      start: async (job: TestJob) => { fallbackStarts.push(job); }, close() {}
    }
  });
  const [project] = await preferred.projects('/repo');
  assert.equal(project.id, 'acp:codex');
  assert.equal(project.defaultModel, 'gpt-6-astra');
  assert.deepEqual(project.models?.map(model => model.id), ['gpt-6-astra', 'gpt-6-sol']);

  await preferred.start({ id: 'default-model', protocol: 'acp', projectId: project.id, model: '', agent: 'codex' });
  assert.equal(primaryStarts[0]?.model, 'gpt-6-astra', 'ACP receives the synchronized desktop default explicitly');
  await preferred.start({ id: 'new-model', protocol: 'acp', projectId: project.id, model: 'gpt-6-sol', agent: 'codex' });
  assert.equal(fallbackStarts[0]?.protocol, 'legacy');
  assert.equal(fallbackStarts[0]?.projectId, undefined);
  assert.equal(fallbackStarts[0]?.model, 'gpt-6-sol');
  await preferred.start({ id: 'resume-model', protocol: 'acp', projectId: project.id, resumeSessionId: 'original', model: 'gpt-6-sol', agent: 'codex' });
  assert.equal(primaryStarts.at(-1)?.id, 'resume-model');
  assert.equal(fallbackStarts.length, 1, 'resuming an existing ACP session never starts a replacement App Server thread');
});

test('desktop model synchronization keeps the currently selected ACP default when supported', async () => {
  let started: TestJob | undefined;
  const preferred = new AcpPreferredRunner({
    synchronizeModels: true,
    primary: { projects: async () => [{ id: 'acp:codex', cwd: '/repo', protocol: 'acp', models: [{ id: 'gpt-6-luna', name: '6 Luna' }], defaultModel: 'gpt-6-luna' }], start: async (job: TestJob) => { started = job; }, close() {} },
    fallback: { projects: async () => [{ id: 'workspace:repo', cwd: '/repo', models: [{ id: 'gpt-6-astra', name: '6 Astra' }, { id: 'gpt-6-sol', name: '6 Sol' }, { id: 'gpt-6-luna', name: '6 Luna', defaultReasoningEffort: 'medium' }], defaultModel: 'gpt-6-astra' }], close() {} }
  });
  const [project] = await preferred.projects('/repo');
  assert.equal(project.defaultModel, 'gpt-6-luna');
  assert.equal(project.defaultReasoningEffort, 'medium');
  assert.ok(project.models?.some(model => model.id === 'gpt-6-sol'));
  await preferred.start({ id: 'default-model', protocol: 'acp', projectId: project.id, agent: 'codex' });
  assert.equal(started?.model, 'gpt-6-luna');
});

test('Codex ACP task sessions are named and opened in the desktop client', async () => {
  const nativeId = '12345678-1234-1234-1234-123456789abc';
  class FakeConnection extends EventEmitter {
    promptStarted = false; closed = false; configured?: [string | undefined, string | undefined]; promptImages = 0;
    async initialize() { return { protocolVersion: 1 }; }
    async newSession() { return { sessionId: nativeId }; }
    async configure(_session: unknown, model?: string, effort?: string) { this.configured = [model, effort]; return []; }
    supportsImages() { return false; }
    async prompt(_text: string, images: unknown[] = []) { this.promptStarted = true; this.promptImages = images.length; return { stopReason: 'end_turn' }; }
    close() { this.closed = true; }
  }
  const named: Array<[string, string]> = [], opened: Array<[string]> = [], updates: Execution[] = [], fake = new FakeConnection();
  const runner = new AcpTaskRunner({
    agent: 'codex', environment: {}, connectionFactory: () => fake, onUpdate: job => updates.push(job),
    threadNamer: async (threadId: string, name: string) => { named.push([threadId, name]); }, desktopOpener: async (threadId: string) => { opened.push([threadId]); }
  });
  await runner.start({ id: 'job', agent: 'codex', agentLabel: 'Codex', title: '桌面任务', cwd: process.cwd(), prompt: '执行', promptImages: [{ id: 'image-1', path: '/tmp/image.png', mimeType: 'image/png', sha256: 'a'.repeat(64), size: 5 }], model: 'm2', reasoningEffort: 'high', status: 'queued' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(named, [[nativeId, '桌面任务']]); assert.deepEqual(opened, [[nativeId]]);
  assert.deepEqual(fake.configured, ['m2', 'high']);
  assert.equal(fake.promptImages, 1);
  assert.equal(updates.some(job => job.contextImageDelivery === 'file-reference'), true);
  assert.equal(updates.some(job => job.desktopOpened === true), true);
  assert.equal(updates.at(-1)?.prompt, '执行');
  const receipt = await runner.start({ id: 'job', prompt: '重复请求' });
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.sessionId, nativeId);
  assert.equal(receipt.prompt, undefined);
  assert.equal(receipt.promptImages, undefined);
  assert.equal(named.length, 1);
});

test('Codex provider errors returned as an ACP end_turn are failures and never trigger a second execution', async () => {
  const failure = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', code: 'model_not_found', message: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account." } });
  class ErrorConnection extends EventEmitter {
    closed = false; promptStarted = false; prompts = 0;
    async initialize() {}
    async newSession() { return { sessionId: 'error-native' }; }
    async configure() { return []; }
    async prompt() {
      this.promptStarted = true; this.prompts++;
      for (const text of ['Warning: Model metadata for `gpt-6.1-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.\n\n', failure.slice(0, 40), failure.slice(40)]) {
        this.emit('update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
      }
      return { stopReason: 'end_turn' };
    }
    close() { this.closed = true; }
  }
  const updates: Execution[] = [], connection = new ErrorConnection();
  const runner = new AcpTaskRunner({ agent: 'codex', connectionFactory: () => connection, environment: {}, onUpdate: job => updates.push(job) });
  const job = { id: 'provider-error', agent: 'codex', protocol: 'acp', cwd: '/repo', prompt: '你好', status: 'queued' };
  await runner.start(job); await new Promise(resolve => setImmediate(resolve)); await runner.start(job);
  assert.equal(updates.at(-1)?.status, 'failed');
  assert.match(updates.at(-1)?.message || '', /model.*not supported/);
  assert.equal(updates.some(update => update.status === 'completed'), false);
  assert.equal(connection.prompts, 1); assert.equal(connection.closed, true);
  runner.close();
});

test('managed ACP conversations reuse live sessions and load after reconnect without replaying old output', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-conversation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = new URL('./fixtures/conversation-agent.mjs', import.meta.url);
  const updates: Execution[] = [];
  const runner = new AcpTaskRunner({ agent: 'claude', environment: { ...process.env, ACP_CLAUDE_EXECUTABLE: process.execPath, ACP_CLAUDE_ARGS: JSON.stringify([fixture.pathname]) }, onUpdate: job => updates.push(job) });
  t.after(() => runner.close());
  async function run(input: TestJob): Promise<Execution> {
    await runner.start(input);
    for (let i = 0; i < 100; i++) {
      const job = updates.filter(j => j.id === input.id).at(-1);
      if (job?.status === 'completed') return job;
      assert.ok(!job?.status || !['failed', 'unknown'].includes(job.status), job?.message);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('turn timeout');
  }
  const base = { agent: 'claude', conversationId: 'managed', cwd: root, prompt: 'hello', protocol: 'acp' };
  const first = await run({ ...base, id: 'one' });
  assert.ok(first.sessionId);
  const second = await run({ ...base, id: 'two', resumeSessionId: first.sessionId });
  assert.equal(first.sessionId, second.sessionId); assert.match(second.output || '', /第 2 轮/);
  runner.close();
  const third = await run({ ...base, id: 'three', resumeSessionId: first.sessionId });
  assert.equal(third.sessionId, first.sessionId); assert.doesNotMatch(third.output || '', /REPLAY_SHOULD_NOT_APPEAR/);
});

test('resume-only ACP adapters restore the original session and reject a lost session without resubmission', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'acp-resume-')));
  const fixture = path.join(root, 'resume.mjs');
  const sdk = pathToFileURL(path.resolve('node_modules/@agentclientprotocol/sdk/dist/acp.js')).href;
  await writeFile(fixture, `
    import { Readable, Writable } from 'node:stream';
    import { appendFileSync } from 'node:fs';
    import * as acp from ${JSON.stringify(sdk)};
    const record = event => appendFileSync(new URL('./requests.log', import.meta.url), event + '\\n');
    const configOptions = [{ id: 'model', name: 'Model', type: 'select', currentValue: 'm1',
      options: [{ value: 'm1', name: 'First' }, { value: 'm2', name: 'Second' }] }];
    acp.agent({ name: 'resume-only' })
      .onRequest(acp.methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [] }))
      .onRequest(acp.methods.agent.session.new, () => { record('new'); return { sessionId: 'probe', configOptions }; })
      .onRequest(acp.methods.agent.session.setConfigOption, () => { record('set'); return { configOptions }; })
      .onRequest(acp.methods.agent.session.resume, ({ params }) => {
        record('resume ' + params.sessionId);
        if (params.cwd !== process.cwd() || params.sessionId !== 'native') throw new Error('session unavailable');
        return { configOptions };
      })
      .onRequest(acp.methods.agent.session.prompt, ({ params }) => { record('prompt ' + params.sessionId); return { stopReason: 'end_turn' }; })
      .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
  `);
  const agent = 'deepseekharness';
  const environment = { ACP_DEEPSEEKHARNESS_EXECUTABLE: process.execPath, ACP_DEEPSEEKHARNESS_ARGS: JSON.stringify([fixture]) };
  const runner = new AcpTaskRunner({ agent, environment });
  t.after(async () => { runner.close(); await rm(root, { recursive: true, force: true }); });
  const [project] = await runner.projects(root);
  assert.deepEqual(project.models?.map(item => item.id), ['m1', 'm2']);
  const job = { id: 'one', agent, cwd: root, prompt: 'continue', conversationId: 'managed', resumeSessionId: 'native', model: 'm1' };
  const result = await runner.start(job);
  for (let i = 0; i < 100 && result.status === 'running'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(result.status, 'completed', String(result.message));
  assert.equal(result.sessionId, 'native');
  assert.ok(runner.retained.get('native')?.idleTimer);
  const lost = { ...job, id: 'two', resumeSessionId: 'missing' };
  assert.equal((await runner.start(lost)).status, 'failed');
  assert.equal((await runner.start(lost)).status, 'failed');
  const unconfirmed = await runner.start({ ...job, id: 'three', model: 'm2' });
  assert.equal(unconfirmed.status, 'failed');
  assert.match(String(unconfirmed.message), /未确认所选模型/);
  assert.equal(await readFile(path.join(root, 'requests.log'), 'utf8'), 'new\nresume native\nprompt native\nresume missing\nset\n');
});

test('managed ACP sessions keep confirmed model and effort options, including live changes and reloads', async t => {
  const settings: string[] = [], prompts: string[] = [];
  let created = 0, loaded = 0;
  class Session extends EventEmitter {
    closed = false;
    sessionId = 'native';
    options = [
      { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: 'm1', options: [{ value: 'm1' }, { value: 'm2' }] },
      { type: 'select', id: 'effort', category: 'thought_level', name: 'Effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }
    ];
    context = { request: async (_method: string, params: { configId: string; value: string }) => {
      settings.push(params.value);
      this.options = this.options.map(item => item.id === params.configId ? { ...item, currentValue: params.value } : item);
      return { configOptions: this.options };
    } };
    configure = AcpAgentConnection.prototype.configure;
    async initialize() {}
    async newSession() { created++; return { sessionId: this.sessionId, configOptions: this.options }; }
    async loadSession(id: string) {
      assert.equal(id, this.sessionId); loaded++;
      this.emit('update', { sessionId: id, update: { sessionUpdate: 'config_option_update', configOptions: this.options } });
      return { sessionId: id };
    }
    async prompt(text: string) { prompts.push(text); return { stopReason: 'end_turn' }; }
    close() { this.closed = true; }
  }
  const connections: Session[] = [];
  const runner = new AcpTaskRunner({ agent: 'claude', environment: {}, connectionFactory: () => {
    const connection = new Session(); connections.push(connection); return connection;
  } });
  t.after(() => runner.close());
  const base = { cwd: '/repo', conversationId: 'managed', model: 'm2', reasoningEffort: 'high' };
  async function send(id: string, model = base.model) {
    const job = await runner.start({ ...base, id, model, prompt: id, ...(id === 'first' ? {} : { resumeSessionId: 'native' }) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(job.status, 'completed', String(job.message));
  }
  await send('first');
  await send('same');
  assert.deepEqual(settings, ['m2', 'high']);
  assert.equal(connections.length, 1);
  const connection = connections[0];
  connection.options = connection.options.map(item => item.id === 'effort' ? { ...item, currentValue: 'low' } : item);
  connection.emit('update', { sessionId: 'native', update: { sessionUpdate: 'config_option_update', configOptions: connection.options } });
  await send('changed', 'm1');
  assert.deepEqual(settings, ['m2', 'high', 'm1', 'high']);
  runner.close();
  await send('reload');
  assert.deepEqual(settings, ['m2', 'high', 'm1', 'high', 'm2', 'high']);
  assert.deepEqual(prompts, ['first', 'same', 'changed', 'reload']);
  assert.equal(created, 1); assert.equal(loaded, 1);
});

for (const phase of ['initialize', 'new', 'load', 'configure', 'open', 'prepare', 'prompt']) {
  test(`ACP stop during ${phase} never submits a later prompt or falls back`, async t => {
    let resume!: () => void, ready!: () => void;
    const reached = new Promise<void>(resolve => { ready = resolve; });
    const wait = new Promise<void>(resolve => { resume = resolve; });
    const pause = async (step: string) => { if (phase === step) { ready(); await wait; } };
    const nativeId = '12345678-1234-1234-1234-123456789abc';
    let prompts = 0, fallback = 0, cancelled = 0;
    class SlowConnection extends EventEmitter {
      sessionId?: string; closed = false;
      async initialize() { await pause('initialize'); }
      async newSession() { await pause('new'); this.sessionId = nativeId; return { sessionId: nativeId }; }
      async loadSession() { await pause('load'); this.sessionId = nativeId; return { sessionId: nativeId }; }
      async configure() { await pause('configure'); return []; }
      async preparePrompt() { await pause('prepare'); return () => this.prompt(); }
      async prompt() { prompts++; await pause('prompt'); return { stopReason: cancelled ? 'cancelled' : 'end_turn' }; }
      async cancel() { cancelled++; }
      close() { this.closed = true; }
    }
    const updates: Execution[] = [];
    const primary = new AcpTaskRunner({ agent: 'codex', environment: {}, connectionFactory: () => new SlowConnection(),
      onUpdate: job => updates.push(job), desktopOpener: () => pause('open') });
    const runner = new AcpPreferredRunner({ primary, fallback: { start() { fallback++; }, close() {} } });
    t.after(() => { resume(); runner.close(); });
    const job = { protocol: 'acp', id: 'cancel', cwd: '/repo', collaborationId: 'team', prompt: 'execute',
      ...(phase === 'load' ? { resumeSessionId: nativeId } : {}) };
    const start = runner.start(job);
    await reached;
    await runner.stop(job.id);
    if (phase === 'prompt') assert.equal(updates.at(-1)?.status, 'running', 'wait for Agent cancellation confirmation');
    resume();
    await start;
    await new Promise(resolve => setImmediate(resolve));
    await runner.start(job);
    assert.equal(prompts, phase === 'prompt' ? 1 : 0);
    assert.equal(cancelled, phase === 'prompt' ? 1 : 0);
    assert.equal(fallback, 0);
    assert.equal(updates.at(-1)?.status, 'interrupted');
    assert.equal(updates.at(-1)?.collaborationSessionNotCreated, phase === 'initialize' ? true : undefined);
    if (!['load', 'initialize'].includes(phase)) assert.equal(updates.at(-1)?.sessionId, nativeId);
    assert.equal(primary.connections.size, 0);
  });
}

test('stopping an uncertain ACP session/new does not claim no session exists or switch protocols', async t => {
  let reject!: (error: Error) => void, ready!: () => void;
  const reached = new Promise<void>(resolve => { ready = resolve; });
  class Session extends EventEmitter {
    async initialize() {}
    async newSession() { return new Promise((_, fail) => { reject = fail; ready(); }); }
    close() {}
  }
  const primary = new AcpTaskRunner({ environment: {}, connectionFactory: () => new Session() });
  const runner = new AcpPreferredRunner({ primary, fallback: { start() { assert.fail('unexpected fallback'); }, close() {} } });
  t.after(() => runner.close());
  const start = runner.start({ id: 'uncertain-stop', protocol: 'acp', cwd: '/repo', collaborationId: 'team' });
  await reached;
  await runner.stop('uncertain-stop');
  reject(new Error('session/new timeout'));
  await start;
  assert.equal(primary.jobs.get('uncertain-stop').status, 'unknown');
  assert.equal(primary.jobs.get('uncertain-stop').collaborationSessionNotCreated, undefined);
});

test('a late prompt reply after disconnect cannot override unknown or hold the original session busy', async t => {
  let finish!: () => void;
  const late = new Promise<void>(resolve => { finish = resolve; });
  class Session extends EventEmitter {
    async initialize() {}
    async newSession() { return { sessionId: 'native' }; }
    async loadSession(id: string) { return { sessionId: id }; }
    async configure() { return []; }
    async prompt(text: string) { if (text === 'first') await late; return { stopReason: 'end_turn' }; }
    close() {}
  }
  const connections: Session[] = [];
  const runner = new AcpTaskRunner({ environment: {}, agent: 'claude', connectionFactory: () => {
    const connection = new Session(); connections.push(connection); return connection;
  } });
  t.after(() => { finish(); runner.close(); });
  const input = { id: 'first', prompt: 'first', cwd: '/repo', conversationId: 'managed' };
  const first = await runner.start(input);
  connections[0].emit('disconnected');
  assert.equal(first.status, 'unknown');
  assert.equal(runner.connections.size, 0);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await runner.start(input)).status, 'unknown');
  assert.equal(connections.length, 1);
  const second = await runner.start({ ...input, id: 'second', prompt: 'new', resumeSessionId: 'native' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(second.status, 'completed');
  assert.equal(connections.length, 2);
});

test('ACP evicts only idle reloadable sessions and resumes the original ID without racing active turns', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const loaded: string[] = [];
  class Session extends EventEmitter {
    closed = false;
    capabilities: { loadSession: boolean };
    constructor(readonly id: string) { super(); this.capabilities = { loadSession: id !== 'pinned' }; }
    async initialize() {}
    async newSession() { return { sessionId: this.id }; }
    async loadSession(sessionId: string) { loaded.push(sessionId); return { sessionId }; }
    async configure() { return []; }
    async prompt(text: string) { if (text === 'active') await stalled; return { stopReason: 'end_turn' }; }
    close() { this.closed = true; }
  }
  const connections: Session[] = [];
  const runner = new AcpTaskRunner({ environment: {}, agent: 'claude', connectionFactory: () => {
    const session = new Session(connections.length ? String(connections.length) : 'pinned');
    connections.push(session); return session;
  } });
  t.after(() => { release(); runner.close(); });
  const turn = async (id: string, resumeSessionId?: string) => {
    const job = await runner.start({ id, prompt: id, conversationId: resumeSessionId || id, cwd: '/repo', resumeSessionId });
    await new Promise(resolve => setImmediate(resolve));
    return job;
  };
  for (const id of ['pinned', '1', '2', '3', '4', '5', '6', '7', '8', '9']) assert.equal((await turn(id)).status, 'completed');
  assert.equal(connections[0].closed, false);
  assert.equal(connections[1].closed, true);
  assert.equal(connections[2].closed, false);
  const active = await turn('active', '2');
  assert.equal((await turn('competing', '2')).status, 'failed');
  t.mock.timers.tick(15 * 60_000);
  assert.equal(active.status, 'running');
  assert.deepEqual(connections.filter(item => !item.closed).map(item => item.id), ['pinned', '2']);
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(active.status, 'completed');
  assert.equal((await turn('resume-pinned', 'pinned')).status, 'completed');
  assert.equal((await turn('resume-evicted', '1')).status, 'completed');
  assert.deepEqual(loaded, ['1']);
  runner.close();
  assert.ok(connections.every(item => item.closed));
});

test('uncertain conversation and collaboration ACP session creation never falls back to creating another session', async () => {
  class UncertainConnection extends EventEmitter {
    sessionId = null; closed = false; promptStarted = false;
    async initialize() {}
    async newSession() { throw new Error('session/new response lost'); }
    close() { this.closed = true; }
  }
  const updates: Execution[] = [];
  const primary = new AcpTaskRunner({ agent: 'codex', connectionFactory: () => new UncertainConnection(), onUpdate: job => updates.push(job) });
  let fallbackStarts = 0;
  const runner = new AcpPreferredRunner({ primary, fallback: { start() { fallbackStarts++; }, close() {} } });
  await runner.start({ id: 'uncertain', agent: 'codex', protocol: 'acp', conversationId: 'managed', cwd: '/repo', prompt: 'continue' });
  assert.equal(updates.at(-1)?.status, 'unknown');
  await runner.start({ id: 'uncertain-task', agent: 'codex', protocol: 'acp', collaborationId: 'collaboration', cwd: '/repo', prompt: 'implement' });
  assert.equal(updates.at(-1)?.status, 'unknown'); assert.equal(fallbackStarts, 0); runner.close();
});


for (const agent of ['codex', 'claude']) for (const phase of ['initialize', 'new', 'load', 'configure', 'prompt']) {
  test(`${agent} ACP authentication rejection during ${phase} fails once without fallback or replay`, async () => {
    class AuthenticationConnection extends EventEmitter {
      closed = false; promptStarted = false; sessionId: string | null = null; prompts = 0;
      async initialize() { if (phase === 'initialize') throw acp.RequestError.authRequired(); }
      async newSession() { if (phase === 'new') throw acp.RequestError.authRequired(); this.sessionId = 'native-auth'; return { sessionId: this.sessionId }; }
      async loadSession() { if (phase === 'load') throw acp.RequestError.authRequired(); return this.newSession(); }
      async configure() { if (phase === 'configure') throw acp.RequestError.authRequired(); return []; }
      async prompt() { this.prompts++; this.promptStarted = true; throw acp.RequestError.authRequired(); }
      close() { this.closed = true; }
    }
    for (const kind of ['task', 'conversation', 'collaboration']) {
      const connection = new AuthenticationConnection(), updates: Execution[] = [];
      let fallbackStarts = 0;
      const primary = new AcpTaskRunner({ agent, connectionFactory: () => connection, environment: {}, onUpdate: job => updates.push(job) });
      const runner = new AcpPreferredRunner({ primary, fallback: { start() { fallbackStarts++; }, close() {} } });
      const job = { id: 'auth-job', agent, protocol: 'acp', cwd: '/repo', prompt: '讨论方案', ...(kind === 'conversation' ? { conversationId: 'managed' } : {}),
        ...(kind === 'collaboration' ? { collaborationId: 'collaboration' } : {}), ...(phase === 'load' ? { resumeSessionId: 'native-auth' } : {}) };
      await runner.start(job); await new Promise(resolve => setImmediate(resolve));
      await runner.start(job);
      assert.equal(updates.at(-1)?.status, 'failed');
      if (kind === 'collaboration' && phase === 'configure') assert.equal(updates.at(-1)?.sessionId, 'native-auth');
      assert.equal(updates.at(-1)?.collaborationSessionNotCreated, kind === 'collaboration' && ['initialize', 'new'].includes(phase) ? true : undefined);
      assert.match(updates.at(-1)?.message || '', /目标设备.*需要认证/);
      assert.match(updates.at(-1)?.message || '', /同一系统用户/);
      assert.equal(connection.prompts, phase === 'prompt' ? 1 : 0);
      assert.equal(fallbackStarts, 0); assert.equal(connection.closed, true);
      assert.equal(primary.connections.size, 0); assert.equal(primary.retained.size, 0);
      runner.close();
    }
  });
}

for (const evidence of ['text', 'tool', 'permission', 'previous-output', 'plain-error', 'disconnect']) test(`ACP authentication after ${evidence} preserves uncertain outcomes without resubmission`, async () => {
  class UncertainAuthentication extends EventEmitter {
    closed = false; promptStarted = false; prompts = 0;
    async initialize() {}
    async newSession() { return { sessionId: 'uncertain-auth' }; }
    async configure() { return []; }
    async prompt() {
      this.prompts++; this.promptStarted = true;
      if (evidence === 'text') this.emit('update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已经开始处理' } } });
      if (evidence === 'tool') this.emit('update', { update: { sessionUpdate: 'tool_call', toolCallId: 'tool', status: 'in_progress' } });
      if (evidence === 'permission') this.emit('permission', { sessionId: 'uncertain-auth', toolCall: { toolCallId: 'tool' }, options: [] });
      if (evidence === 'disconnect') throw new Error('connection lost');
      if (evidence === 'plain-error') throw new Error('Authentication required');
      throw acp.RequestError.authRequired();
    }
    close() { this.closed = true; }
  }
  const connection = new UncertainAuthentication(), updates: Execution[] = [];
  const runner = new AcpTaskRunner({ agent: 'codex', connectionFactory: () => connection, environment: {}, onUpdate: job => updates.push(job) });
  const job = { id: 'unknown-auth', protocol: 'acp', cwd: '/repo', prompt: '讨论', ...(evidence === 'previous-output' ? { output: '旧输出' } : {}) };
  await runner.start(job); await new Promise(resolve => setImmediate(resolve)); await runner.start(job);
  assert.equal(updates.at(-1)?.status, 'unknown'); assert.equal(connection.prompts, 1);
  if (evidence !== 'disconnect') assert.match(updates.at(-1)?.message || '', /原 Agent 会话中核对/);
  assert.equal(connection.closed, true); runner.close();
});

test('Codex discovery recovers after a transient failure while Claude stays available', async t => {
  let now = Date.now(), probes = 0, closed = 0;
  t.mock.method(Date, 'now', () => now);
  const primary = new AcpTaskRunner({ agent: 'codex', environment: {}, connectionFactory: () => ({
    async initialize() { if (++probes === 1) throw new Error('ACP initialize 响应超时'); },
    async newSession() { return { sessionId: 'probe' }; },
    async catalog() { return { models: [{ id: 'model', name: 'Model' }], defaultModel: 'model' }; },
    async closeSession() {},
    close() { closed++; }
  }) });
  const codex = new AcpPreferredRunner({ primary, fallback: { async projects() { throw new Error('offline'); }, close() {} } });
  const claude = { async projects() { return [{ id: 'acp:claude', agent: 'claude' }]; }, close() {} };
  const runners = new AgentRunnerSet([['codex', codex], ['claude', claude]]);
  t.after(() => runners.close());
  const discover = async () => (await runners.projects(process.cwd())).map(item => item.id);
  assert.deepEqual(await discover(), ['acp:claude']);
  assert.deepEqual(await discover(), ['acp:claude']);
  assert.equal(probes, 1);
  now += 30_000;
  const both = ['acp:codex', 'acp:claude'];
  assert.deepEqual(await Promise.all([discover(), discover()]), [both, both]);
  now += 60_000;
  assert.deepEqual(await discover(), both);
  assert.equal(probes, 2);
  assert.equal(closed, 2);
});

test('ACP discovery reports missing authentication and can recover after login without cached unavailability or fallback', async () => {
  let authenticated = false, fallbackProjects = 0, closed = 0;
  class DiscoveryConnection extends EventEmitter {
    async initialize() {}
    async newSession() { if (!authenticated) throw acp.RequestError.authRequired(); return { sessionId: 'discovery' }; }
    async catalog() { return { models: [], defaultModel: '', reasoningEfforts: [], defaultReasoningEffort: '' }; }
    async closeSession() {}
    close() { closed++; }
  }
  const primary = new AcpTaskRunner({ agent: 'codex', connectionFactory: () => new DiscoveryConnection(), environment: {} });
  const runner = new AcpPreferredRunner({ primary, fallback: { projects: async () => { fallbackProjects++; return []; }, close() {} } });
  await assert.rejects(runner.projects(process.cwd()), /目标设备上的 Codex 需要认证/);
  assert.equal(fallbackProjects, 0); assert.equal(primary.available, undefined);
  authenticated = true;
  assert.equal((await runner.projects(process.cwd()))[0].protocol, 'acp');
  assert.equal(closed, 2); runner.close();
});

test('real ACP authentication rejection is preserved across the wire without sending a second prompt', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-authentication-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sdk = pathToFileURL(path.resolve('node_modules/@agentclientprotocol/sdk/dist/acp.js')).href;
  const agentFile = path.join(root, 'auth-agent.mjs');
  await writeFile(agentFile, `
    import { Readable, Writable } from 'node:stream';
    import * as acp from ${JSON.stringify(sdk)};
    acp.agent({ name: 'authentication-fixture' })
      .onRequest(acp.methods.agent.initialize, () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }))
      .onRequest(acp.methods.agent.session.new, () => ({ sessionId: 'auth-session' }))
      .onRequest(acp.methods.agent.session.prompt, () => { throw acp.RequestError.authRequired(); })
      .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
  `);
  const updates: Execution[] = [];
  const runner = new AcpTaskRunner({ agent: 'claude', environment: { ...process.env, ACP_CLAUDE_EXECUTABLE: process.execPath, ACP_CLAUDE_ARGS: JSON.stringify([agentFile]) }, onUpdate: job => updates.push(job) });
  t.after(() => runner.close());
  const job = { id: 'wire-auth', agent: 'claude', protocol: 'acp', cwd: root, prompt: '讨论' };
  await runner.start(job);
  for (let attempt = 0; attempt < 100 && updates.at(-1)?.status !== 'failed'; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.at(-1)?.status, 'failed');
  assert.match(updates.at(-1)?.message || '', /目标设备上的 Claude Code 需要认证/);
  const count = updates.length;
  await runner.start(job);
  assert.equal(updates.length, count);
});
