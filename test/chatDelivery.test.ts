import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { openDatabase } from '../scripts/testing/database.js';
import { collectChatDelivery, prepareChatDelivery } from '../src/chatDelivery.js';
import { createCodexExecution } from '../src/codexExecution.js';
import { createGroupChats } from '../src/groupChats.js';

async function directory(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-chat-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('chat delivery never scans the project, follows paths from replies or deletes generated files', async t => {
  const root = await directory(t);
  await writeFile(path.join(root, 'private.txt'), 'private');
  const empty = await prepareChatDelivery(root);
  assert.deepEqual(await collectChatDelivery(empty), { chatFiles: [] });
  assert.deepEqual(await readdir(root), ['private.txt']);
  const output = await prepareChatDelivery(root);
  const file = path.join(output.folder!.path, '成品.bin');
  const bytes = Buffer.from([0, 255, 1]);
  await writeFile(file, bytes);
  assert.deepEqual(await collectChatDelivery(output), { chatFiles: [{ name: '成品.bin', data: bytes.toString('base64') }] });
  assert.deepEqual(await readFile(file), bytes);
  assert.deepEqual(await collectChatDelivery(await prepareChatDelivery(path.join(root, 'absent'))), { chatDeliveryError: 'read' });
});

test('chat delivery rejects replaced folders, links, subdirectories, hidden files and over-limit batches as a whole', async t => {
  const root = await directory(t);
  const outside = path.join(root, 'private');
  await writeFile(outside, 'private');
  const replaced = await prepareChatDelivery(root);
  const old = replaced.folder!.path;
  await rename(old, old + '.bak');
  await symlink(root, old);
  assert.deepEqual(await collectChatDelivery(replaced), { chatDeliveryError: 'invalid' });
  for (const kind of ['symlink', 'hardlink', 'directory', 'hidden', 'count', 'size', 'total']) {
    const target = await prepareChatDelivery(root);
    const folder = target.folder!.path, candidate = path.join(folder, 'result');
    await writeFile(path.join(folder, 'valid.md'), 'valid');
    if (kind === 'symlink') await symlink(outside, candidate);
    if (kind === 'hardlink') await link(outside, candidate);
    if (kind === 'directory') await mkdir(candidate);
    if (kind === 'hidden') await writeFile(path.join(folder, '.env'), 'hidden');
    if (kind === 'count') for (let i = 0; i < 10; i++) await writeFile(candidate + i, '');
    if (kind === 'size') await writeFile(candidate, Buffer.alloc(5 * 1024 * 1024 + 1));
    if (kind === 'total') for (let i = 0; i < 2; i++) await writeFile(candidate + i, Buffer.alloc(5 * 1024 * 1024));
    assert.deepEqual(await collectChatDelivery(target), { chatDeliveryError: ['count', 'size', 'total'].includes(kind) ? 'limit' : 'invalid' }, kind);
  }
});

test('local chat task stages a single attachment snapshot across overlapping completion and release callbacks', async t => {
  const root = await directory(t), attachmentRoot = path.join(root, 'uploads');
  const database = openDatabase(randomUUID());
  t.after(() => database.close());
  database.createTenant({ id: 'default', token: 't'.repeat(32) });
  const account = await database.registerPersonal({ username: 'chat-' + randomUUID(), password: 'testing-chat-2026' });
  const principal = database.authenticateSession(account.token)!;
  const { id: tenantId } = database.createWorkspace(principal, { name: '交付测试', requestId: randomUUID() });
  const team = database.switchWorkspace({ ...principal, token: account.token }, { tenantId });
  const actor = database.authenticateSession(team.token)!.user;
  let launches = 0;
  const bytes = Buffer.from('<h1>本次交付</h1>');
  const execution = createCodexExecution({
    database, tenantId, workspace: () => root, attachmentRoot,
    runnerFactory: notify => ({
      projects: async () => [{ id: 'p', cwd: root, agent: 'codex' }],
      async start(job) {
        launches++;
        const folder = job.prompt.match(/\.\/(\.agentflow-delivery-[a-zA-Z0-9]+)\//)?.[1];
        assert.ok(folder);
        await writeFile(path.join(job.cwd, folder, '成品.html'), bytes);
        const result = { ...job, status: 'completed', output: '[示例](./not-delivered.txt)' };
        notify({ ...result, releaseStatus: 'releasing' });
        notify({ ...result, releaseStatus: 'released' });
      },
      close() {}
    })
  });
  t.after(() => execution.close());
  const chats = createGroupChats({ database, tenantId, attachmentRoot, execution });
  t.after(() => chats.close());
  const { id } = await chats.create({ requestId: randomUUID(), participants: [{ name: '助手', deviceId: 'local', projectId: 'p' }] }, actor);
  await chats.send(id, { requestId: randomUUID(), revision: 1, message: '@助手 生成一份网页' }, actor);
  await chats.progress();
  const deadline = Date.now() + 5000;
  while (chats.detail(id).room.messages.at(-1)?.status === 'running' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await chats.progress();
  assert.equal(launches, 1);
  const room = chats.detail(id).room;
  assert.equal(room.round?.status, 'completed');
  const reply = room.messages.at(-1)!;
  assert.equal(reply.attachments?.length, 1);
  assert.deepEqual(await chats.attachment(id, reply.attachments[0].id), { name: '成品.html', data: bytes.toString('base64') });
  assert.equal((await readdir(attachmentRoot)).length, 1);
  assert.doesNotMatch(database.readTaskCenter(tenantId).executions[0].prompt, /agentflow-delivery/);
});
