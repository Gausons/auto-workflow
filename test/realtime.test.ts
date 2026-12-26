import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createApp, openDatabase } from '../scripts/testing/database.js';
import { realtimeProtocol } from '../shared/realtime.js';
import { maxWindowPacketBytes } from '../shared/windowFrames.js';
import type { Execution } from '../shared/taskTypes.js';

type Message = Record<string, unknown>;
async function fixture(t: import('node:test').TestContext) {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'realtime-'));
  const app = createApp({ rootDir, environment: { ACP_ENABLED: 'false', CODEX_EXECUTABLE: path.join(rootDir, 'missing-codex'),
    IDE_HISTORY_CODEX_DIR: path.join(rootDir, 'missing-history'), IDE_HISTORY_CLAUDE_DIR: path.join(rootDir, 'missing-claude') } });
  const db = openDatabase(rootDir), clients: WebSocket[] = [];
  let closed = false;
  t.after(async () => { for (const socket of clients) socket.terminate(); if (!closed) await app.close(); db.close(); await rm(rootDir, { recursive: true, force: true }); });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const address = app.server.address(); assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`, url = `ws://127.0.0.1:${address.port}/api/realtime`, password = 'realtime-test-password';
  const owner = await db.createUser('default', { username: 'owner', password }, { bootstrap: true });
  const connector = await db.createUser('default', { username: 'connector', password, role: 'operator' }, { actor: owner });
  await db.createUser('default', { username: 'viewer', password, role: 'viewer' }, { actor: owner });
  db.createTenant({ id: 'other', token: 'test-other-token-'.repeat(3) });
  await db.createUser('other', { username: 'other', password }, { bootstrap: true });
  const tokens = { owner: (await db.login('default', 'owner', password)).token, connector: (await db.login('default', 'connector', password)).token,
    viewer: (await db.login('default', 'viewer', password)).token, other: (await db.login('other', 'other', password)).token };
  const execution = (deviceId: string): Execution => ({ id: randomUUID(), taskId: 'task', contextVersion: 1, deviceId, cwd: rootDir, title: '测试执行',
    prompt: 'test', status: 'running', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  const job = execution('remote'), otherJob = execution('another-device');
  db.mutateTaskCenter('default', data => {
    data.devices.push(...['remote', 'another-device'].map(id => ({ id, owner: connector.id, name: id, agents: ['codex'], lastSeen: new Date().toISOString(), transport: 'connector' as const })));
    data.executions = [job, otherJob];
  });
  const connect = async (input: unknown) => {
    const socket = new WebSocket(url, realtimeProtocol); clients.push(socket);
    const queue: Message[] = [], waiting: Array<(value: Message) => void> = [];
    socket.on('message', (raw, binary) => {
      const message: Message = binary ? { type: 'frame', packet: raw } : JSON.parse(raw.toString());
      const deliver = waiting.shift();
      if (deliver) deliver(message); else queue.push(message);
    });
    await once(socket, 'open'); socket.send(JSON.stringify(input));
    const next = async (type: string): Promise<Message> => {
      while (true) {
        const message = queue.shift() || await new Promise<Message>(resolve => waiting.push(resolve));
        if (message.type === type) return message;
      }
    };
    return { socket, queue, next };
  };
  const notify = async () => {
    const response = await fetch(base + '/api/task-center', { method: 'POST', headers: { Authorization: `Bearer ${tokens.owner}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'create', title: '实时变更' }) });
    assert.equal(response.status, 200); await response.json();
  };
  return { app, db, rootDir, base, url, owner, connector, tokens, job, otherJob, connect, notify, async close() { await app.close(); closed = true; } };
}

test('WebSocket subscriptions enforce authentication, channel permissions, device ownership and tenant boundaries', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  for (const [input, status] of [
    [{ type: 'subscribe', channel: 'task-center', since: 0 }, 401],
    [{ type: 'subscribe', channel: 'task-center', since: 0, token: 'expired' }, 401],
    [{ type: 'subscribe', channel: 'unknown', token: f.tokens.owner }, 404],
    [{ type: 'subscribe', channel: 'task-center', token: f.tokens.owner, since: -1 }, 400],
    [{ type: 'subscribe', channel: 'task-center', token: f.tokens.owner, since: 0, tenantId: 'other' }, 403],
    [{ type: 'subscribe', channel: 'device-control', token: f.tokens.viewer, deviceId: 'remote' }, 403],
    [{ type: 'subscribe', channel: 'device-control', token: f.tokens.owner, deviceId: 'remote' }, 403],
    [{ type: 'subscribe', channel: 'device-control', token: f.tokens.other, deviceId: 'remote' }, 404],
    [{ type: 'subscribe', channel: 'device-control', token: f.tokens.connector, deviceId: '../remote' }, 400]
  ] as const) {
    const client = await f.connect(input), error = await client.next('error'); assert.equal(error.status, status); client.socket.terminate();
  }
  const viewer = await f.connect({ type: 'subscribe', channel: 'task-center', since: 0, token: f.tokens.viewer });
  await viewer.next('ready'); await f.notify();
  assert.equal((await viewer.next('task-center')).version, f.db.readTaskCenter('default').syncVersion);
  viewer.socket.send(JSON.stringify({ type: 'execution-report', id: 'forbidden', input: { executionId: f.job.id, report: { status: 'running' } } }));
  assert.equal((await viewer.next('error')).status, 400);
});

test('WebSocket execution feedback commits before acknowledgment, rejects another device and preserves idempotent reports', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const browser = await f.connect({ type: 'subscribe', channel: 'task-center', since: 1, token: f.tokens.viewer }); await browser.next('ready');
  const device = await f.connect({ type: 'subscribe', channel: 'device-control', deviceId: 'remote', token: f.tokens.connector }); await device.next('ready');
  const payload = { executionId: f.job.id, report: { status: 'running', output: '即时输出中文😀' } };
  device.socket.send(JSON.stringify({ type: 'execution-report', id: 'one', input: payload }));
  const ack = await device.next('report-ack'); assert.equal(ack.id, 'one'); assert.equal(ack.status, 200);
  assert.equal(f.db.readTaskCenter('default').executions[0].output, '即时输出中文😀');
  const event = await browser.next('task-center'); assert.deepEqual((event.changes as { executions: string[] }).executions, [f.job.id]);
  device.socket.send(JSON.stringify({ type: 'execution-report', id: 'duplicate', input: payload }));
  assert.equal((await device.next('report-ack')).status, 200);
  assert.equal(f.db.readTaskCenter('default').executions.length, 2);
  device.socket.send(JSON.stringify({ type: 'execution-report', id: 'wrong-device', input: { ...payload, executionId: f.otherJob.id } }));
  assert.equal((await device.next('report-ack')).status, 403);
  assert.equal(f.db.readTaskCenter('default').executions[1].output, undefined);
  // A subscription's own output does not create a control feedback loop.
  await delay(20); assert.equal(device.queue.some(message => message.type === 'device-control'), false);
  device.socket.send(JSON.stringify({ type: 'execution-report', id: 'invalid-report', input: { executionId: f.job.id, report: { status: 'invalid' } } }));
  assert.equal((await device.next('report-ack')).status, 400);
  // Competing reports on one connection produce an explicit conflict.
  device.socket.send(JSON.stringify({ type: 'execution-report', id: 'first', input: payload }));
  device.socket.send(JSON.stringify({ type: 'execution-report', id: 'competing', input: payload }));
  const results = [await device.next('report-ack'), await device.next('report-ack')];
  assert.ok(results.every(result => [200, 409].includes(Number(result.status))));
  // Managed conversations retain the existing HTTP report budget for long output.
  f.db.mutateTaskCenter('default', data => { data.executions[0].conversationId = 'c'.repeat(64); });
  const output = '中文'.repeat(200_000);
  device.socket.send(JSON.stringify({ type: 'execution-report', id: 'long-output', input: { executionId: f.job.id, report: { status: 'running', output } } }));
  assert.equal((await device.next('report-ack')).status, 200);
  assert.equal(f.db.readTaskCenter('default').executions[0].output?.length, output.length);
});

test('a branch read wakes only its connector and is available in full and Git-only snapshots', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.db.mutateTaskCenter('default', state => {
    const device = state.devices.find(item => item.id === 'remote')!;
    device.capabilities = { gitBranches: true };
    device.codexProjects = [{ id: 'project', cwd: f.rootDir, name: 'Codex', models: [{ id: 'model', name: 'Model' }] }];
  });
  const device = await f.connect({ type: 'subscribe', channel: 'device-control', deviceId: 'remote', token: f.tokens.connector });
  const other = await f.connect({ type: 'subscribe', channel: 'device-control', deviceId: 'another-device', token: f.tokens.connector });
  await device.next('ready'); await other.next('ready');
  const version = f.db.readTaskCenterVersion('default'), requestId = randomUUID();
  const submit = await fetch(f.base + '/api/task-center/git', { method: 'POST',
    headers: { Authorization: `Bearer ${f.tokens.owner}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'remote', projectId: 'project', action: 'list', requestId }) });
  assert.equal(submit.status, 200); await submit.json();
  const hint = await device.next('device-control');
  assert.deepEqual(hint, { type: 'device-control', version, scope: 'git' });
  assert.equal(other.queue.some(item => item.type === 'device-control'), false);
  const read = (id: string, scope: string, token: string) => fetch(f.base + `/api/task-center/device-state?deviceId=${id}${scope}`, { headers: { Authorization: `Bearer ${token}` } });
  for (const scope of ['', '&scope=git']) {
    const response = await read('remote', scope, f.tokens.connector);
    assert.equal(response.status, 200);
    const state = await response.json() as { gitRequests: { id: string }[]; executions: Execution[]; devices: { codexProjects: { models?: { id: string }[] }[] }[] };
    assert.deepEqual(state.gitRequests.map(item => item.id), [requestId]);
    assert.deepEqual(state.executions.map(item => item.id), scope ? [] : [f.job.id]);
    assert.equal(state.devices[0].codexProjects[0].models?.[0].id, scope ? undefined : 'model');
    const unrelated = await read('another-device', scope, f.tokens.connector);
    assert.deepEqual((await unrelated.json() as { gitRequests: unknown[] }).gitRequests, []);
  }
  for (const [token, status] of [[f.tokens.owner, 403], [f.tokens.viewer, 403], [f.tokens.other, 404]] as const) {
    const response = await read('remote', '&scope=git', token); assert.equal(response.status, status); await response.json();
  }
});

test('a refs hint allows one authorized claim with its project and directory grant', { timeout: 20_000 }, async t => {
  const f = await fixture(t), deviceId = 'remote', requestId = randomUUID(), cwd = '/selected';
  f.db.mutateTaskCenter('default', state => {
    state.devices[0].capabilities = { gitBranches: true };
    state.devices[0].codexProjects = [{ id: 'p', cwd: f.rootDir, name: 'Codex' }, { id: 'other', cwd: '/unrelated', name: 'Other' }];
    const now = new Date().toISOString();
    state.directoryRequests = [f.owner.id, f.connector.id].map(requestedBy => ({ id: randomUUID(), deviceId, projectId: 'p', cwd,
      requestedBy, status: 'completed', createdAt: now, updatedAt: now }));
    state.directoryRequests.push({ ...state.directoryRequests[0], id: randomUUID(), cwd: '/another-selection' });
  });
  const device = await f.connect({ type: 'subscribe', channel: 'device-control', deviceId, token: f.tokens.connector });
  await device.next('ready');
  const post = (path: string, token: string, body: object) => fetch(f.base + '/api/task-center/' + path, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const submit = await post('git', f.tokens.owner, { deviceId, projectId: 'p', action: 'list', requestId, cwd, refsOnly: true });
  assert.equal(submit.status, 200); await submit.json();
  assert.deepEqual(await device.next('device-control'), {
    type: 'device-control', scope: 'git', version: f.db.readTaskCenterVersion('default'), readId: requestId
  });
  const claim = (token = f.tokens.connector, target = deviceId) => post('git-action', token, { action: 'claim-read', deviceId: target, requestId });
  for (const [token, target, status] of [
    [f.tokens.owner, deviceId, 403], [f.tokens.viewer, deviceId, 403], [f.tokens.other, deviceId, 403],
    [f.tokens.connector, 'another-device', 409], [f.tokens.connector, 'local', 400]
  ] as const) {
    const response = await claim(token, target);
    assert.equal(response.status, status); await response.json();
  }
  const replies = await Promise.all([claim(), claim()]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
  const snapshot = await replies.find(reply => reply.ok)!.json() as import('../src/remoteGitWorker.js').GitSnapshot;
  assert.deepEqual(snapshot.gitRequests?.map(r => [r.id, r.action, r.refsOnly, r.status]), [[requestId, 'list', true, 'running']]);
  assert.deepEqual(snapshot.directoryRequests?.map(r => r.requestedBy), [f.owner.id]);
  assert.deepEqual(snapshot.devices[0].codexProjects, [{ id: 'p', cwd: f.rootDir }]);
  assert.equal('executions' in snapshot, false);
});

test('branch result wait returns on report and rechecks the caller after waiting', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.db.mutateTaskCenter('default', state => {
    state.devices[0].capabilities = { gitBranches: true };
    state.devices[0].codexProjects = [{ id: 'p', cwd: f.rootDir, name: 'Codex' }];
  });
  const post = async (path: string, token: string, body: Record<string, unknown>) => {
    const response = await fetch(f.base + '/api/task-center/' + path, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200); await response.json();
  };
  const result = { repository: true, current: 'main', changes: 0, branches: ['main'] };
  const submit = (requestId: string) => post('git', f.tokens.owner, { deviceId: 'remote', projectId: 'p', action: 'list', requestId });
  const action = (requestId: string, action: string) => post('git-action', f.tokens.connector,
    { requestId, action, ...(action === 'report' && { status: 'completed', result }) });
  const wait = (id: string, token: string, ms = 3000) => fetch(f.base + `/api/task-center/git?requestId=${id}&waitMs=${ms}`, { headers: { Authorization: `Bearer ${token}` } });
  const id = randomUUID();
  await submit(id);
  const version = f.db.readTaskCenterVersion('default');
  for (const [token, ms, status] of [[f.tokens.connector, 3000, 403], [f.tokens.other, 3000, 404], [f.tokens.owner, 3001, 400]] as const) {
    const response = await wait(id, token, ms); assert.equal(response.status, status); await response.json();
  }
  let settled = false;
  const accepted = once(f.app.server, 'request');
  const pending = wait(id, f.tokens.owner).then(response => { settled = true; return response; });
  await accepted;
  await action(id, 'claim'); await action(id, 'verify');
  assert.equal(settled, false);
  const reportingAt = performance.now();
  await action(id, 'report');
  const response = await pending;
  assert.ok(performance.now() - reportingAt < 2500, 'report should wake the HTTP waiter before its 3 second timeout');
  assert.equal(response.status, 200);
  const receipt = await response.json() as { status: string; result: unknown };
  assert.equal(receipt.status, 'completed'); assert.deepEqual(receipt.result, result);
  assert.equal(f.db.readTaskCenterVersion('default'), version);

  const second = randomUUID();
  await submit(second); await action(second, 'claim');
  const received = once(f.app.server, 'request'), revoked = wait(second, f.tokens.owner);
  await received;
  f.db.logout(f.tokens.owner);
  await action(second, 'report');
  const denied = await revoked; assert.equal(denied.status, 401); await denied.json();
});

test('live WebSockets follow revoked permissions and server shutdown releases every connection', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const device = await f.connect({ type: 'subscribe', channel: 'device-control', deviceId: 'remote', token: f.tokens.connector }); await device.next('ready');
  f.db.updateUser('default', f.connector.id, { enabled: false }, f.owner);
  device.socket.send(JSON.stringify({ type: 'pong' }));
  assert.equal((await device.next('error')).status, 401);
  const browser = await f.connect({ type: 'subscribe', channel: 'task-center', since: 0, token: f.tokens.owner }); await browser.next('ready');
  const closed = once(browser.socket, 'close'); await f.close();
  assert.equal((await closed)[0], 1012);
});

test('WebSocket upgrade rejects unknown routes, token query strings and wrong protocols', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  for (const [url, protocol, status] of [[f.url + '?token=secret', realtimeProtocol, 400], [f.url.replace('/api/realtime', '/api/unknown'), realtimeProtocol, 404], [f.url, 'wrong', 400]] as const) {
    const socket = new WebSocket(url, protocol);
    const response = await new Promise<number>((resolve, reject) => {
      socket.once('unexpected-response', (_req, res) => { resolve(res.statusCode || 0); res.resume(); socket.terminate(); });
      socket.once('error', () => {}); socket.once('open', () => reject(new Error('unexpected upgrade')));
    });
    assert.equal(response, status);
  }
});

test('window projection isolates personal browser sessions, accounts and device owners', { timeout: 20_000 }, async t => {
  const { connect, tokens, db, owner, connector } = await fixture(t);
  const share = { type: 'subscribe', channel: 'window-share', deviceId: 'remote', agent: 'codex', role: 'host', token: tokens.connector };
  const deviceToken = db.exchangeDeviceDeployment(db.issueDeviceDeployment(tokens.connector).deploymentToken).token;
  const principal = db.authenticateSession(tokens.owner)!;
  const team = db.createWorkspace(principal, { name: '团队', requestId: randomUUID() });
  const member = db.switchWorkspace(principal, { tenantId: team.id });
  for (const [input, status] of [
    [{ deviceId: 'local', token: member.token }, 403],
    [{ token: '' }, 401], [{ token: tokens.viewer }, 403], [{ token: deviceToken }, 403],
    [{ token: tokens.owner }, 403], [{ token: tokens.other }, 403],
    [{ role: 'unknown' }, 400], [{ agent: 'bad/id' }, 400], [{ sessionId: 'x' }, 400]
  ] as const) assert.equal((await (await connect({ ...share, ...input })).next('error')).status, status);

  const host = await connect({ ...share, deviceId: 'local' });
  await host.next('waiting');
  for (const token of [tokens.owner, tokens.other]) {
    const other = await connect({ ...share, role: 'viewer', token, deviceId: 'local', sessionId: 'a'.repeat(64) });
    await other.next('waiting');
    assert.equal(host.queue.length, 0);
  }
  db.updateUser('default', connector.id, { enabled: false }, owner);
  host.socket.send(JSON.stringify({ type: 'pong' }));
  assert.equal((await host.next('error')).status, 401);
});

test('a phone can view the device default without a history session, but never receives a dedicated window', { timeout: 20_000 }, async t => {
  const { connect, tokens } = await fixture(t);
  const target = { type: 'subscribe', channel: 'window-share', deviceId: 'remote', agent: 'codex', token: tokens.connector };
  const viewer = await connect({ ...target, role: 'viewer' });
  await viewer.next('waiting');
  const dedicated = await connect({ ...target, role: 'host', sessionId: 'a'.repeat(64) });
  await dedicated.next('waiting');
  const host = await connect({ ...target, role: 'host' });
  const pair = await viewer.next('paired');
  assert.equal(pair.specific, false);
  assert.equal((await host.next('paired')).connection, pair.connection);
  assert.equal(dedicated.queue.length, 0);
  host.socket.close();
  await viewer.next('waiting');
  assert.equal(dedicated.queue.length, 0);
});

test('a browser relay uses fresh pairs and only follows viewers that support encrypted frames', { timeout: 20_000 }, async t => {
  const { connect, tokens } = await fixture(t);
  const target = { type: 'subscribe', channel: 'window-share', deviceId: 'remote', agent: 'codex', token: tokens.connector, frames: true };
  const host = await connect({ ...target, role: 'host' });
  await host.next('waiting');
  const viewer = await connect({ ...target, role: 'viewer' });
  const first = await viewer.next('paired');
  assert.equal(first.canRelay, true);
  assert.equal((await host.next('paired')).connection, first.connection);
  viewer.socket.send(JSON.stringify({ type: 'relay', connection: first.connection }));
  const relay = await viewer.next('paired');
  assert.equal(relay.transport, 'frames');
  assert.equal(relay.native, false);
  assert.notEqual(relay.connection, first.connection);
  assert.equal((await host.next('paired')).connection, relay.connection);
  viewer.socket.close();
  await host.next('waiting');
  const returning = await connect({ ...target, role: 'viewer' });
  const again = await returning.next('paired');
  assert.notEqual(again.connection, relay.connection);
  assert.equal(again.transport, 'frames');
  returning.socket.send(Buffer.alloc(80));
  assert.equal((await returning.next('error')).status, 400);
  await host.next('waiting');
  const legacy = await connect({ ...target, role: 'viewer', frames: false });
  const direct = await legacy.next('paired');
  assert.equal(direct.transport, undefined);
  assert.equal(direct.canRelay, false);
  legacy.socket.send(JSON.stringify({ type: 'relay', connection: direct.connection }));
  assert.equal((await legacy.next('error')).status, 400);
});

async function windowFixture(t: import('node:test').TestContext) {
  const f = await fixture(t);
  const { db, tokens, base, connect } = f;
  const token = db.exchangeDeviceDeployment(db.issueDeviceDeployment(tokens.connector).deploymentToken).token;
  const device = { type: 'subscribe', channel: 'device-control', token, deviceId: 'remote', windowPicker: true };
  const view = { ...device, token: tokens.connector, channel: 'window-share', role: 'viewer', agent: 'codex', frames: true };
  const source = { ...view, token, role: 'device' };
  const deny = async (input: object, status = 403) => assert.equal((await (await connect(input)).next('error')).status, status);
  await deny(device);
  const response = await fetch(base + '/api/task-center', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'heartbeat', deviceId: device.deviceId, name: 'PC', agents: ['codex', 'claude'], sessions: [] })
  });
  assert.equal(response.status, 200); await response.json();
  const control = await connect(device);
  await control.next('ready');
  const viewer = await connect(view);
  assert.equal((await viewer.next('waiting')).canRequest, true);
  const ask = () => viewer.socket.send(JSON.stringify({ type: 'request-window' }));
  return { ...f, device, source, view, viewer, control, ask, deny };
}

test('only a requested, bound connector can open the picker and claims cannot outlive the phone', { timeout: 20_000 }, async t => {
  const { tokens, connect, device, view, source, viewer, control, ask, deny } = await windowFixture(t);
  await deny({ ...device, deviceId: 'another-device' });
  await deny({ ...source, requestId: randomUUID() });
  await deny({ ...view, token: device.token });
  await deny({ ...view, token: tokens.other });
  await deny({ ...view, token: tokens.owner });
  await deny({ ...view, token: tokens.viewer });
  await deny({ ...view, tenantId: 'other' });
  await deny(view, 409);
  const sibling = await connect({ ...view, agent: 'claude' });
  await sibling.next('waiting');
  ask(); ask();
  const request = await control.next('window-request');
  assert.equal(request.agent, 'codex');
  await viewer.next('selecting');
  sibling.socket.send(JSON.stringify({ type: 'request-window' }));
  assert.match(String((await sibling.next('waiting')).message), /其他窗口/);
  const claim = { ...source, requestId: request.id };
  for (const override of [{ token: tokens.connector }, { deviceId: 'another-device' }, { agent: 'claude' }, { sessionId: 'e'.repeat(64) }]) {
    await deny({ ...claim, ...override });
  }
  const host = await connect(claim);
  await host.next('select');
  await deny(claim);
  assert.equal(control.queue.some(message => message.type === 'window-request'), false);
  assert.equal(viewer.queue.some(message => message.type === 'paired'), false);
  viewer.socket.close();
  await host.next('ended');
  await deny(claim);
  const invalid = await connect({ ...view, agent: 'undeclared' });
  await invalid.next('waiting');
  invalid.socket.send(JSON.stringify({ type: 'request-window' }));
  assert.equal((await invalid.next('error')).status, 400);
  assert.equal(control.queue.some(message => message.type === 'window-request'), false);
});

test('reconnecting the PC cancels an unapproved picker and requires another explicit phone request', { timeout: 20_000 }, async t => {
  const { connect, device, source, viewer, control, ask, deny } = await windowFixture(t);
  ask();
  const requestId = (await control.next('window-request')).id;
  const oldHost = await connect({ ...source, requestId });
  await oldHost.next('select');
  const replacement = await connect(device);
  await replacement.next('ready');
  await oldHost.next('ended');
  const reset = await viewer.next('waiting');
  assert.equal(reset.canRequest, true);
  assert.match(String(reset.message), /重新连接/);
  await deny({ ...source, requestId });
  control.socket.close();
  await once(control.socket, 'close');
  assert.equal(replacement.queue.length, 0);
  ask();
  const second = await replacement.next('window-request');
  assert.notEqual(second.id, requestId);
  const picker = await connect({ ...source, requestId: second.id });
  await picker.next('select');
  replacement.socket.close();
  await picker.next('ended');
  assert.equal((await viewer.next('waiting')).canRequest, false);
  assert.equal(viewer.queue.some(event => event.type === 'paired'), false);
});

test('relayed windows fence delayed frames, cap packet size and recheck the viewer before forwarding', { timeout: 20_000 }, async t => {
  const { db, tokens, connect, view, source, viewer, control, ask } = await windowFixture(t);
  const key = Buffer.alloc(65).toString('base64');
  async function share() {
    ask();
    const host = await connect({ ...source, requestId: (await control.next('window-request')).id });
    await host.next('select');
    host.socket.send(JSON.stringify({ type: 'ready' }));
    const { connection, transport } = await viewer.next('paired');
    assert.equal(transport, 'frames');
    assert.equal((await host.next('paired')).connection, connection);
    viewer.socket.send(JSON.stringify({ type: 'viewer-key', connection, key }));
    await host.next('viewer-key');
    host.socket.send(JSON.stringify({ type: 'device-key', connection, key }));
    await viewer.next('device-key');
    const send = (size = 80) => host.socket.send(Buffer.alloc(size).fill(String(connection), 0, 36));
    return { host, send };
  }
  const first = await share();
  first.host.socket.send(Buffer.alloc(100).fill(randomUUID(), 0, 36));
  first.send();
  assert.equal((await viewer.next('frame')).packet instanceof Buffer, true);
  first.send();
  assert.equal((await first.host.next('error')).status, 409);
  await viewer.next('waiting');
  const second = await share();
  second.send(maxWindowPacketBytes + 1);
  assert.equal((await second.host.next('error')).status, 400);
  await viewer.next('waiting');
  const last = await share();
  db.logout(tokens.connector);
  last.send();
  assert.equal((await last.host.next('error')).status, 401);
  await viewer.next('waiting');
  assert.equal(viewer.queue.some(message => message.type === 'frame'), false);
  assert.equal((await (await connect(view)).next('error')).status, 401);
});

test('window projection follows the device, Agent and session, discards stale answers and releases slots', { timeout: 20_000 }, async t => {
  const { connect, tokens } = await fixture(t);
  const share = { type: 'subscribe', channel: 'window-share', deviceId: 'remote', agent: 'codex', role: 'host', token: tokens.connector };
  const sessionId = 'e'.repeat(64);
  const view = { ...share, role: 'viewer', sessionId };
  const viewer = await connect(view);
  await viewer.next('waiting');
  for (const override of [{ deviceId: 'another-device' }, { agent: 'claude' }, { sessionId: 'f'.repeat(64) }]) {
    const other = await connect({ ...share, ...override });
    await other.next('waiting');
    assert.equal(viewer.queue.length, 0);
  }
  const host = await connect(share);
  const first = await viewer.next('paired');
  assert.equal(first.specific, false);
  assert.equal((await host.next('paired')).connection, first.connection);
  for (const input of [share, view]) assert.equal((await (await connect(input)).next('error')).status, 409);
  const dedicated = await connect({ ...share, sessionId });
  await host.next('waiting');
  const next = await viewer.next('paired');
  assert.equal(next.specific, true);
  assert.notEqual(next.connection, first.connection);
  await dedicated.next('paired');
  const offer = { type: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n' };
  host.socket.send(JSON.stringify({ ...offer, connection: first.connection }));
  dedicated.socket.send(JSON.stringify({ ...offer, connection: next.connection }));
  assert.equal((await viewer.next('offer')).connection, next.connection);
  const answer = { type: 'answer', sdp: offer.sdp.replace('sendonly', 'recvonly'), connection: next.connection };
  viewer.socket.send(JSON.stringify(answer));
  assert.deepEqual(await dedicated.next('answer'), answer);
  viewer.socket.send(JSON.stringify(answer));
  assert.equal((await viewer.next('error')).status, 409);
  await dedicated.next('waiting');
  const replacement = await connect(view);
  const pair = await replacement.next('paired');
  dedicated.socket.send(JSON.stringify({ ...offer, connection: pair.connection, sdp: offer.sdp + 'm=audio 9 RTP/AVP 0\r\n' }));
  assert.equal((await dedicated.next('error')).status, 400);
  assert.equal((await replacement.next('paired')).specific, false);
  host.socket.close();
  await replacement.next('waiting');
});
