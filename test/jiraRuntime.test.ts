import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerIssueSource, createIssueSource } from '../src/issueSources/index.ts';
import { createApp } from '../scripts/testing/database.js';
import { openDatabase } from '../scripts/testing/database.js';
import type { Environment } from '../src/issueSources/types.ts';

test('Jira runtime sync, attachment/assignment dispatch, auth, failure atomicity and source switching', async () => {
  registerIssueSource('fixture', { create: context => ({ ...createIssueSource({ ...context, environment: { ...context.environment, ISSUE_PROVIDER: 'jira' } }), id: 'fixture', storageScope: '' }) });
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'jira-runtime-'));
  const originalFetch = globalThis.fetch;
  const setupToken = 'synthetic-setup-token-'.repeat(3);
  const environment: Environment = {
    DEFAULT_TENANT_TOKEN: setupToken, ISSUE_PROVIDER: 'jira',
    JIRA_BASE_URL: 'https://jira.example.com', JIRA_JQL: 'project = DEMO',
    JIRA_EMAIL: 'test@example.com', JIRA_API_TOKEN: 'fictional-jira-token',
    ENABLE_AI_ASSIGNMENT: 'false'
  };
  let app: ReturnType<typeof createApp> | undefined;
  let base = '', fail = false;
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!url.startsWith('https://jira.example.com/')) return originalFetch(input, init);
    calls.push(url);
    assert.equal(new Headers(init?.headers).get('authorization'), `Basic ${Buffer.from('test@example.com:fictional-jira-token').toString('base64')}`);
    assert.equal(new Headers(init?.headers).get('x-access-key'), null);
    if (url.includes('/assignee')) {
      assert.equal(init?.method, 'PUT');
      assert.deepEqual(JSON.parse(String(init?.body)), { accountId: 'account-b' });
      return new Response(null, { status: 204 });
    }
    if (url.includes('?fields=attachment')) return Response.json({ fields: { attachment: [{ id: 'a', filename: 'demo.txt', content: 'https://jira.example.com/rest/api/3/attachment/content/a' }] } });
    if (fail) return Response.json({ echo: 'fictional-jira-token' }, { status: 401 });
    return Response.json({ isLast: true, issues: [{ id: '100', key: 'DEMO-1', fields: { summary: 'Synthetic issue', status: { name: 'Open', statusCategory: { key: 'new' } }, updated: '2026-01-01T00:00:00Z' } }] });
  };
  async function start() {
    app = createApp({ rootDir, environment });
    await new Promise<void>(resolve => app!.server.listen(0, '127.0.0.1', resolve));
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    base = `http://127.0.0.1:${address.port}`;
  }
  async function request(token: string | null, endpoint: string, method = 'GET', body?: unknown) {
    const response = await originalFetch(base + endpoint, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  }
  try {
    await start();
    assert.equal((await request(setupToken, '/api/auth/setup', 'POST', { username: 'owner', password: 'synthetic-owner-password' })).status, 201);
    const owner = (await request(null, '/api/auth/login', 'POST', { tenantId: 'default', username: 'owner', password: 'synthetic-owner-password' })).body.token as string;
    await request(owner, '/api/organization/members', 'POST', { username: 'viewer', password: 'synthetic-viewer-password', role: 'viewer' });
    const viewer = (await request(null, '/api/auth/login', 'POST', { tenantId: 'default', username: 'viewer', password: 'synthetic-viewer-password' })).body.token as string;
    assert.equal((await request(null, '/api/sync', 'POST')).status, 401);
    assert.equal((await request(viewer, '/api/sync', 'POST')).status, 403);
    assert.equal((await request(viewer, '/api/issues/diagnostics')).status, 403);
    const synced = await request(owner, '/api/sync', 'POST');
    assert.equal(synced.status, 200);
    assert.equal(synced.body.config.mode, 'jira');
    assert.equal(synced.body.config.issueSourceConfigured, true);
    assert.equal(synced.body.bugs[0].id, 'jira:100');
    assert.doesNotMatch(JSON.stringify(synced.body), /fictional-jira-token/);
    assert.match(synced.body.storageUserKey, /^jira-/);
    const checkpoint = synced.body.scheduler.lastSyncTime;
    assert.equal((await request(viewer, '/api/bugs/jira%3A100/attachments')).body.attachments[0].name, 'demo.txt');
    assert.equal((await request(viewer, '/api/bugs/jira%3A100/task', 'POST', {})).status, 403);
    const createdTask = await request(owner, '/api/bugs/jira%3A100/task', 'POST', {});
    assert.equal(createdTask.status, 201);
    const taskSnapshot = await request(owner, '/api/task-center');
    assert.equal(taskSnapshot.body.tasks[0].source.id, 'jira:100');
    assert.match(taskSnapshot.body.tasks[0].content, /DEMO-1/);
    assert.match(taskSnapshot.body.tasks[0].content, /demo\.txt/);
    const existingTask = await request(owner, '/api/bugs/jira%3A100/task', 'POST', {});
    assert.equal(existingTask.body.taskId, createdTask.body.taskId);
    assert.equal(existingTask.body.existing, true);
    const assignment = await request(owner, '/api/bugs/jira%3A100/assignment/apply', 'POST', { assigneeId: 'account-b' });
    assert.equal(assignment.status, 200);
    assert.ok(calls.some(url => url.endsWith('/issue/100/assignee')));
    assert.equal((await request(owner, '/api/issues/diagnostics')).body.checks[0].ok, true);
    fail = true;
    const failed = await request(owner, '/api/sync', 'POST');
    assert.equal(failed.status, 400);
    assert.equal(failed.body.bugs[0].id, 'jira:100');
    assert.equal(failed.body.scheduler.lastSyncTime, checkpoint);
    assert.doesNotMatch(JSON.stringify(failed.body), /fictional-jira-token/);
    // Persisted legacy keys remain recoverable and are never mixed with Jira IDs.
    await app!.close(); app = undefined;
    const db = openDatabase(rootDir);
    await db.createStore('default').writeUserState('default', { bugs: [{ id: '100', aid: '100', title: 'Archived fixture issue' }] });
    db.close();
    environment.ISSUE_PROVIDER = 'fixture';
    await start();
    assert.equal((await request(owner, '/api/bootstrap')).body.bugs[0].title, 'Archived fixture issue');
    await app!.close(); app = undefined;
    environment.ISSUE_PROVIDER = 'jira';
    await start();
    assert.equal((await request(owner, '/api/bootstrap')).body.bugs[0].id, 'jira:100');
  } finally {
    if (app) await app.close();
    globalThis.fetch = originalFetch;
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('Jira assignments bind to one recommendation, roster and fresh issue revision, including scheduled sync', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'jira-assign-'));
  const originalFetch = globalThis.fetch;
  const setupToken = 'synthetic-assignment-token-'.repeat(2);
  const people = [{ employeeId: 'a', name: '张三' }, { employeeId: 'b', name: '李四' }];
  let choice = people[0], modelCalls = 0, hold = false, held: ServerResponse | undefined;
  function reply(res: ServerResponse) {
    res.end(JSON.stringify({ output_text: JSON.stringify({ assigneeId: choice.employeeId, assigneeName: choice.name, confidence: 'high', reason: '符合职责' }) }));
  }
  const model = createServer((req, res) => {
    req.resume(); modelCalls++;
    if (hold) held = res;
    else reply(res);
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address === 'object');
  const app = createApp({ rootDir, environment: {
    DEFAULT_TENANT_TOKEN: setupToken, LOCAL_EXECUTION_ENABLED: 'false', ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/nonexistent/codex',
    ISSUE_PROVIDER: 'jira', JIRA_BASE_URL: 'https://jira.example.com', JIRA_JQL: 'assignee is EMPTY', JIRA_ACCESS_TOKEN: 'synthetic-token',
    OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`, OPENAI_API_KEY: 'synthetic-key',
    ENABLE_AI_ASSIGNMENT: 'true', ENABLE_AUTO_ASSIGNMENT: 'true', POLL_INTERVAL_MINUTES: '1'
  } });
  t.after(async () => {
    held?.end();
    await app.close();
    model.close(); model.closeAllConnections();
    await rm(rootDir, { recursive: true, force: true });
  });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const local = app.server.address();
  assert.ok(local && typeof local === 'object');
  const origin = `http://127.0.0.1:${local.port}`;
  const issue = (id: string, revision = 1) => ({ id, key: 'DEMO-' + id, fields: {
    summary: '测试 ' + revision, updated: `2026-01-0${revision}T00:00:00.000Z`, attachment: [], assignee: null,
    status: { name: 'Open', statusCategory: { key: 'new' } }
  } });
  let issues = [issue('1')], searches = 0, claimed = false;
  const assignments: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://jira.example.com');
    if (url.pathname.endsWith('/search/jql')) {
      searches++;
      return Response.json({ isLast: true, issues });
    }
    if (url.pathname.endsWith('/assignee')) {
      assignments.push(url.pathname.split('/').at(-2) + ':' + JSON.parse(String(init.body)).accountId);
      return new Response(null, { status: 204 });
    }
    const current = issues.find(item => url.pathname.endsWith('/' + item.id));
    assert.ok(current);
    return Response.json({ ...current, fields: { ...current.fields, assignee: claimed ? { accountId: 'other' } : null } });
  });
  let token = setupToken;
  async function request(route: string, method = 'GET', body?: unknown) {
    const response = await originalFetch(origin + route, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  }
  async function waitFor(check: () => boolean) {
    for (let i = 0; i < 100 && !check(); i++) await delay(20);
    assert.ok(check());
  }
  const credentials = { username: 'owner', password: 'test-assignment-password' };
  assert.equal((await request('/api/auth/setup', 'POST', credentials)).status, 201);
  token = (await request('/api/auth/login', 'POST', { ...credentials, tenantId: 'default' })).data.token;
  const roster = '/api/assignment/people';
  assert.equal((await request(roster, 'PUT', { people })).status, 200);
  const intervals = t.mock.method(globalThis, 'setInterval');
  assert.equal((await request('/api/scheduler', 'POST', { enabled: true })).status, 200);
  const schedule = intervals.mock.calls.find(call => call.arguments[1] === 60_000)?.arguments[0];
  assert.ok(schedule);
  const tick = async (batch: typeof issues) => {
    issues = batch;
    const before = searches;
    schedule();
    await waitFor(() => searches > before);
    for (let i = 0; i < 100; i++) {
      const snapshot = (await request('/api/bootstrap')).data;
      if (snapshot.scheduler.lastRunStatus === 'success' && !snapshot.bugs.some((bug: { assignmentRecommendation?: { status: string } }) =>
        ['pending', 'assigning'].includes(bug.assignmentRecommendation?.status || ''))) return snapshot;
      await delay(20);
    }
    assert.fail('定时任务未完成');
  };
  hold = true;
  assert.equal((await request('/api/sync', 'POST')).status, 200);
  await waitFor(() => Boolean(held));
  assert.equal((await request(roster, 'PUT', { people: [people[1]] })).status, 409);
  hold = false;
  reply(held!);
  await waitFor(() => assignments.length === 1);
  assert.deepEqual(assignments, ['1:a']);
  choice = people[1];
  await tick([]);
  const overlap = await tick([issue('1')]);
  assert.equal(overlap.bugs[0].assignmentRecommendation.status, 'assigned');
  assert.equal(overlap.bugs[0].assigneeId, 'a');
  assert.equal(modelCalls, 1);
  claimed = true;
  await tick([issue('2')]);
  assert.equal(modelCalls, 2);
  assert.deepEqual(assignments, ['1:a']);
  claimed = false;
  await tick([issue('2', 2)]);
  assert.deepEqual(assignments, ['1:a', '2:b']);
  assert.equal(modelCalls, 3);

  const assignmentPath = '/api/bugs/jira%3A2/assignment/';
  const recommend = async () => (await request(assignmentPath + 'recommend', 'POST', {})).data.recommendation;
  const apply = async (assigneeId: string, recommendationId: string) => request(assignmentPath + 'apply', 'POST', { assigneeId, recommendationId });
  const first = await recommend(), second = await recommend();
  assert.notEqual(first.recommendationId, second.recommendationId);
  assert.equal((await apply('b', first.recommendationId)).status, 409);
  assert.equal((await apply('a', second.recommendationId)).status, 409);
  assert.equal((await request(assignmentPath + 'apply', 'POST', {})).status, 400);
  assert.deepEqual(assignments, ['1:a', '2:b']);
  assert.equal((await apply('b', second.recommendationId)).status, 200);
  assert.equal((await apply('b', second.recommendationId)).status, 409);
  const third = await recommend();
  assert.equal((await request(roster, 'PUT', { people: [people[0]] })).status, 200);
  assert.equal((await apply('b', third.recommendationId)).status, 409);
  assert.equal((await request('/api/assignments/apply-all', 'POST', {})).data.result.total, 0);
  assert.deepEqual(assignments, ['1:a', '2:b', '2:b']);
});
