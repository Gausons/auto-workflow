import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { localAgentEnvironment, localExecutionEnabled, resolveLocalDirectory } from '../src/localExecution.js';
import { tenantEnvironment } from '../src/tenancy.js';
import { createCodexExecution } from '../src/codexExecution.js';
import { openDatabase } from '../scripts/testing/database.js';
import { createTaskCenter } from '../src/taskCenter.js';

test('local adapters only receive tenant tools and the credentials for their own provider', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-agent-env-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'other.env'), 'OPENAI_API_KEY=other-key\nANTHROPIC_API_KEY=claude-key\nACP_CLAUDE_ENABLED=true\n');
  const server = { TENANT_ENV_DIR: root, PATH: '/bin', PGPASSWORD: 'db-only', OPENAI_API_KEY: 'default-key',
    JIRA_TOKEN: 'jira-only', VECTOR_SEARCH_API_KEY: 'embedding-only', ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/default/codex' };
  const other = tenantEnvironment({ id: 'other' }, root, server);
  const codex = localAgentEnvironment(other, 'codex');
  assert.equal(codex.PATH, '/bin');
  assert.equal(codex.OPENAI_API_KEY, 'other-key');
  assert.equal(codex.ANTHROPIC_API_KEY, undefined);
  assert.equal(codex.ACP_CLAUDE_ENABLED, undefined);
  assert.equal(codex.CODEX_EXECUTABLE, undefined);
  assert.equal(codex.PGPASSWORD, undefined);
  const claude = localAgentEnvironment(other, 'claude');
  assert.equal(claude.ANTHROPIC_API_KEY, 'claude-key');
  assert.equal(claude.OPENAI_API_KEY, undefined);
  assert.equal(claude.ACP_CLAUDE_ENABLED, 'true');
  assert.deepEqual(localAgentEnvironment({ ACP_MY_AGENT_ARGS: '["--custom"]', ACP_CODEX_ARGS: '["--codex"]' }, 'my-agent'),
    { ACP_MY_AGENT_ARGS: '["--custom"]' });
  const primary = localAgentEnvironment(tenantEnvironment({ id: 'default' }, root, server), 'codex');
  assert.equal(primary.OPENAI_API_KEY, 'default-key');
  assert.equal(primary.JIRA_TOKEN, undefined);
  assert.equal(primary.VECTOR_SEARCH_API_KEY, undefined);
  assert.equal(localAgentEnvironment({}, 'codex').PATH, undefined);
});

test('additional ACP settings are scoped by both tenant and selected adapter', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-tenant-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = { TENANT_ENV_DIR: root, DEEPSEEK_API_KEY: 'default-only', GEMINI_API_KEY: 'gemini-only', DSH_HOME: '/default',
    PI_CODING_AGENT_DIR: '/default-pi', ACP_PI_EXECUTABLE: '/default/adapter', COPILOT_GITHUB_TOKEN: 'copilot-only' };
  await writeFile(path.join(root, 'other.env'), [
    'ACP_AGENTS=pi,deepseekharness', 'ACP_DEEPSEEKHARNESS_ARGS=[]', 'DEEPSEEK_API_KEY=tenant-only',
    'PI_CODING_AGENT_DIR=/tenant-pi', 'OPENAI_API_KEY=private', 'ANTHROPIC_API_KEY=private', 'JIRA_TOKEN=private'
  ].join('\n'));
  const other = tenantEnvironment({ id: 'other' }, root, server);
  const common = { ACP_AGENTS: 'pi,deepseekharness', LOCAL_EXECUTION_ENABLED: 'true' };
  assert.deepEqual(localAgentEnvironment(other, 'pi'), { ...common, PI_CODING_AGENT_DIR: '/tenant-pi' });
  assert.deepEqual(localAgentEnvironment(other, 'deepseekharness'), { ...common, ACP_DEEPSEEKHARNESS_ARGS: '[]', DEEPSEEK_API_KEY: 'tenant-only' });
  const primary = tenantEnvironment({ id: 'default' }, root, server);
  assert.equal(localAgentEnvironment(primary, 'copilot').COPILOT_GITHUB_TOKEN, 'copilot-only');
  assert.equal(localAgentEnvironment(primary, 'gemini').GEMINI_API_KEY, 'gemini-only');
  assert.equal(localAgentEnvironment(primary, 'pi').DEEPSEEK_API_KEY, undefined);
  assert.equal(localAgentEnvironment(primary, 'codex').DEEPSEEK_API_KEY, undefined);
  assert.equal(localAgentEnvironment(primary, 'deepseekharness').DSH_HOME, '/default');
});

test('local execution, history, git and directory selection reject foreign or symlinked workspaces before dispatch', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'local-scope-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'app'), other = path.join(base, 'app-other'), link = path.join(root, 'link');
  await mkdir(root); await mkdir(other); await symlink(other, link, 'dir');
  assert.equal(resolveLocalDirectory(root, root), await realpath(root));
  assert.throws(() => resolveLocalDirectory('', other), { statusCode: 403 });
  const database = openDatabase();
  database.createTenant({ id: 'default', token: 'a'.repeat(32) });
  database.createTenant({ id: 'other', token: 'b'.repeat(32) });
  const history = { catalog: async () => ({ sessions: [], providers: [] }), resolveSource: async () => {},
    detail: async (id: string) => ({ session: { id, deviceId: 'local', agent: 'codex', sessionId: 'original', title: 'other', cwd: other, updatedAt: new Date().toISOString() } }) };
  const options = { database, tenantId: 'default', history };
  const center = createTaskCenter(options);
  const actor = { id: 'me' };
  const task = await center.command({ action: 'create', content: 'test' }, actor);
  let starts = 0;
  const service = createCodexExecution({ ...options, workspace: () => root, directoryPicker: async () => other,
    runnerFactory: () => ({ projects: async () => [{ id: 'p', cwd: root }], start() { starts++; }, close() {} }) });
  t.after(() => { service.close(); database.close(); });
  for (const cwd of [other, link, path.join(root, '..', 'app-other')]) {
    await assert.rejects(service.execute({ ...task, projectId: 'p', cwd }, actor), { statusCode: 403 });
    await assert.rejects(service.git({ action: 'list', projectId: 'p', cwd }), { statusCode: 403 });
  }
  await assert.rejects(service.pickDirectory({ projectId: 'p' }, actor), { statusCode: 403 });
  await assert.rejects(service.continueHistory('f'.repeat(64), { requestId: 'a'.repeat(36), message: '继续' }), { statusCode: 403 });
  assert.equal(database.readTaskCenter('default').executions?.length || 0, 0);
  assert.equal(starts, 0);
});

test('local execution requires an explicit disabled policy or the exact legacy deployment sentinel', () => {
  assert.equal(localExecutionEnabled({}), true);
  assert.equal(localExecutionEnabled({ ACP_ENABLED: 'false' }), true);
  assert.equal(localExecutionEnabled({ ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/missing/codex' }), true);
  assert.equal(localExecutionEnabled({ ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/nonexistent/codex' }), false);
  assert.equal(localExecutionEnabled({ LOCAL_EXECUTION_ENABLED: 'false' }), false);
  assert.equal(localExecutionEnabled({ LOCAL_EXECUTION_ENABLED: 'true', ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/nonexistent/codex' }), true);
  assert.throws(() => localExecutionEnabled({ LOCAL_EXECUTION_ENABLED: 'typo' }), /LOCAL_EXECUTION_ENABLED/);
});

test('deployment execution policy applies to all tenants without importing other tenant configuration', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-execution-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'other.env'), 'LOCAL_EXECUTION_ENABLED=true\nCODEX_EXECUTABLE=/tenant/codex\n');
  for (const environment of [{ LOCAL_EXECUTION_ENABLED: 'false' }, { ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/nonexistent/codex' }]) {
    for (const id of ['default', 'other']) {
      const result = tenantEnvironment({ id }, root, { ...environment, TENANT_ENV_DIR: root });
      assert.equal(result.LOCAL_EXECUTION_ENABLED, 'false');
      if (id === 'default') assert.notEqual(result.CODEX_EXECUTABLE, '/tenant/codex');
    }
  }
});
