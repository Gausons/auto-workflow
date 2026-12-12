import * as acp from '@agentclientprotocol/sdk';
import { EventEmitter } from 'node:events';
import { AcpTaskRunner } from '../src/acpAgent.js';
import { boundedOutput } from '../src/executionOutput.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, mkdir, rm, realpath, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createGroupChats } from '../src/groupChats.js';
import { createTaskCenter } from '../src/taskCenter.js';
import { createCodexExecution, recordExecution } from '../src/codexExecution.js';
import type { AgentProject, Execution } from '../shared/taskTypes.js';
import { applyTaskCenterDelta, taskCenterDelta } from '../shared/taskCenterSync.js';
import { openDatabase } from '../scripts/testing/database.js';

async function fixture(t: TestContext, attachmentRoot?: string) {
  const key = randomUUID(), database = openDatabase(key);
  database.createTenant({ id: 'default', token: 'test-group-chat-token'.repeat(3) });
  const account = await database.registerPersonal({ username: `chat-${randomUUID()}`, password: 'group-chat-test-password-2026' });
  const principal = database.authenticateSession(account.token)!;
  const { id: tenantId } = database.createWorkspace(principal, { name: '群聊团队', requestId: randomUUID() });
  const team = database.switchWorkspace({ ...principal, token: account.token }, { tenantId });
  const memberPrincipal = database.authenticateSession(team.token)!;
  const actor = { id: memberPrincipal.user.id };
  let projects: AgentProject[] = ['codex', 'claude'].map(agent => ({ id: agent, agent, protocol: 'acp', deviceId: 'local', cwd: process.cwd(), online: true }));
  const launched: Execution[] = [];
  const execution = {
    targets: async () => ({ projects }),
    launch(job: Execution) { launched.push(job); },
    async action(input: { executionId: string }) {
      database.mutateTaskCenter(tenantId, data => {
        const job = data.executions.find(item => item.id === input.executionId)!;
        recordExecution(data, { ...job, status: 'interrupted', message: '已停止' });
      });
    }
  };
  const options = { database, tenantId, execution, attachmentRoot }, service = createGroupChats(options);
  const input = { requestId: randomUUID(), name: '方案讨论', participants: projects.map((project, index) => ({ name: `同事 ${index + 1}`, deviceId: 'local', projectId: project.id, responsibility: index ? '评估风险' : '提出方案' })) };
  const { id } = await service.create(input, actor);
  const send = (message = '请分析实现方案') => service.send(id, { requestId: randomUUID(), message: `@同事 1 @同事 2 ${message}`, revision: service.detail(id).room.revision }, actor);
  const finish = (status: Execution['status'] = 'completed', output = '先确定边界，再实现') => database.mutateTaskCenter(tenantId, data => {
    const job = data.executions.at(-1)!; recordExecution(data, { ...job, status, output });
  });
  t.after(() => { service.close(); database.close(); });
  return { key, database, tenantId, principal, memberPrincipal, actor, execution, service, options, input, id, send, finish, launched, setProjects(value: AgentProject[]) { projects = value; } };
}

async function addOperator({ database, memberPrincipal, tenantId }: Awaited<ReturnType<typeof fixture>>) {
  const account = await database.registerPersonal({ username: `second-${randomUUID()}`, password: 'group-chat-test-password-2026' });
  const other = database.authenticateSession(account.token)!;
  const invite = database.inviteWorkspaceMember(memberPrincipal, { username: other.user.username, role: 'operator' });
  database.acceptWorkspaceInvitation(other, invite.id);
  return database.authenticateSession(database.switchWorkspace(other, { tenantId }).token)!.user;
}

async function fileFixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'chat-attachments-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await fixture(t, root);
  const files = [{ name: '文档.txt', data: Buffer.from('附件测试').toString('base64') }, { name: '文档.txt', data: '' }];
  const send = async (input: unknown) => f.service.send(f.id, input, f.actor);
  return { ...f, root, files, send };
}

test('chat files survive restart and duplicate or conflicting sends leave only committed files', async t => {
  const f = await fileFixture(t);
  f.execution.targets = async () => { throw new Error('unexpected target discovery'); };
  const input = { revision: 1, requestId: randomUUID(), attachments: f.files };
  await Promise.all([f.send(input), f.send(input)]);
  const room = f.service.detail(f.id).room;
  assert.equal(room.revision, 2);
  assert.equal(room.messages.length, 1);
  assert.equal(room.messages[0].text, '');
  assert.equal(room.round, undefined);
  const [one, two] = room.messages[0].attachments!;
  assert.notEqual(one.id, two.id);
  assert.equal(one.size, Buffer.byteLength('附件测试'));
  assert.equal(two.size, 0);
  assert.ok(!JSON.stringify(room).includes(f.root));
  assert.ok(!JSON.stringify(room).includes(f.files[0].data));
  const reopened = createGroupChats(f.options);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.attachment(f.id, one.id), f.files[0]);
  assert.deepEqual(await reopened.attachment(f.id, two.id), f.files[1]);
  for (const attachments of [[...f.files].reverse(), [f.files[0]], [{ ...f.files[0], name: '不同.txt' }, f.files[1]], [{ ...f.files[0], data: 'AQ==' }, f.files[1]]]) {
    await assert.rejects(f.send({ ...input, attachments }), { statusCode: 409 });
  }
  assert.equal((await readdir(f.root)).length, 1);
  const race = await Promise.allSettled([1, 2].map(() => f.send({ ...input, revision: 2, requestId: randomUUID() })));
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await readdir(f.root)).length, 2);
});

test('storage failures do not expose paths and losing write access during upload cleans up staged files', async t => {
  const f = await fileFixture(t), member = await addOperator(f);
  const task = { revision: 1, requestId: randomUUID(), message: '@同事 1 检查', attachments: f.files };
  const blocked = path.join(f.root, 'invalid-storage');
  await writeFile(blocked, 'not a directory');
  const unavailable = createGroupChats({ ...f.options, attachmentRoot: blocked });
  await assert.rejects(async () => unavailable.send(f.id, task, member), { statusCode: 503, message: '保存聊天室附件失败，请检查附件存储' });
  unavailable.close();
  const targets = f.execution.targets;
  f.execution.targets = async () => {
    f.database.updateUser(f.tenantId, member.id, { role: 'viewer', expectedUpdatedAt: member.updatedAt }, f.memberPrincipal.user);
    return targets();
  };
  await assert.rejects(async () => f.service.send(f.id, task, member), { statusCode: 403 });
  assert.deepEqual(await readdir(f.root), ['invalid-storage']);
  assert.equal(f.service.detail(f.id).room.revision, 1);
  f.execution.targets = targets;
  await f.send(task);
  assert.equal(f.service.detail(f.id).room.revision, 2);
});

test('a lost response after commit preserves the uploaded files on an explicit retry', async t => {
  const f = await fileFixture(t);
  const task = { revision: 1, requestId: randomUUID(), message: '@同事 1 检查', attachments: f.files };
  const unsubscribe = f.database.subscribeTaskCenter(f.tenantId, () => { throw new Error('failed after commit'); });
  try { await assert.rejects(f.send(task), /failed after commit/); }
  finally { unsubscribe(); }
  await f.send(task);
  const room = f.service.detail(f.id).room;
  assert.equal(room.revision, 2);
  assert.deepEqual(await f.service.attachment(f.id, room.messages[0].attachments![0].id), f.files[0]);
  await f.service.progress(); await f.service.progress();
  assert.equal(f.launched.length, 1);
});

test('each mentioned local Agent gets only this message’s verified files and public snapshots never include upload paths', async t => {
  const f = await fileFixture(t);
  const task = { revision: 1, requestId: randomUUID(), attachments: f.files, message: '@同事 1 @同事 2 检查文档' };
  await assert.rejects(f.send({ ...task, message: '@同事 1' }), /任务内容/);
  await f.send(task);
  await f.send({ revision: 2, requestId: randomUUID(), attachments: [{ name: '其他文件', data: '' }] });
  await f.service.progress();
  const first = f.launched[0];
  assert.deepEqual(first.attachments?.map(item => item.name), f.files.map(file => file.name));
  assert.equal(await readFile(first.attachments![0].path, 'utf8'), '附件测试');
  assert.ok(first.prompt.includes(first.attachments![0].path));
  assert.match(first.prompt, /仅作为参考材料/);
  assert.doesNotMatch(first.prompt, /其他文件/);
  f.database.mutateTaskCenter(f.tenantId, data => recordExecution(data, { ...first, status: 'completed', sessionId: 'attachment-session' }));
  await f.service.progress();
  assert.deepEqual(f.launched[1].attachments, first.attachments);
  f.finish(); await f.service.progress();
  const center = createTaskCenter({ database: f.database, tenantId: f.tenantId, history: { catalog: async () => ({ sessions: [], providers: [] }) } });
  const snapshot = JSON.stringify(await center.snapshot());
  assert.ok(!snapshot.includes(await realpath(f.root)));
  assert.ok(!snapshot.includes(f.files[0].data));
  await f.send({ requestId: randomUUID(), revision: f.service.detail(f.id).room.revision, message: '@同事 1 单独检查' });
  await f.service.progress();
  assert.equal(f.launched[2].attachments, undefined);
  assert.ok(!f.launched[2].prompt.includes(first.attachments![0].path));
});

test('remote attachment capability is checked before accepting a round and again before launching', async t => {
  const f = await fileFixture(t);
  const project = { id: 'codex', agent: 'codex', deviceId: 'remote', cwd: '/repo', online: true };
  const local = { ...project, deviceId: 'local', cwd: process.cwd() };
  f.setProjects([local, project]);
  await f.service.addParticipant(f.id, { requestId: randomUUID(), revision: 1, participant: { name: '远端', deviceId: 'remote', projectId: 'codex' } }, f.actor);
  const input = { requestId: randomUUID(), revision: 2, message: '@同事 1 @远端 检查文档', attachments: f.files };
  await assert.rejects(f.send(input), { statusCode: 422 });
  assert.equal(f.service.detail(f.id).room.messages.length, 0);
  assert.deepEqual(await readdir(f.root), []);
  f.setProjects([local, { ...project, taskAttachments: true }]);
  await f.send(input); await f.service.progress();
  assert.equal(f.launched.length, 1);
  f.finish(); f.setProjects([local, project]); await f.service.progress();
  assert.equal(f.launched.length, 1);
  const room = f.service.detail(f.id).room;
  assert.equal(room.round?.status, 'blocked');
  assert.match(room.messages.at(-1)?.detail || '', /连接器/);
  await f.send(input);
  f.setProjects([{ ...project, taskAttachments: true }]);
  await f.send({ ...input, requestId: randomUUID(), revision: room.revision, message: '@远端 检查文档' });
  await f.service.progress();
  assert.equal(f.launched[1].attachments?.length, 2);
  assert.ok(!f.launched[1].prompt.includes(f.launched[1].attachments![0].path));
});

test('chat downloads and launches reject tampered files and links without falling back to an unverified path', async t => {
  const f = await fileFixture(t);
  await f.send({ revision: 1, requestId: randomUUID(), message: '@同事 1 检查文件', attachments: f.files });
  const file = f.service.detail(f.id).room.messages[0].attachments![0];
  const folder = path.join(f.root, (await readdir(f.root))[0]);
  const filename = path.join(folder, '1-文档.txt');
  await rename(filename, filename + '.bak');
  await symlink(filename + '.bak', filename);
  await assert.rejects(f.service.attachment(f.id, file.id), { statusCode: 409 });
  await rm(filename);
  await writeFile(filename, Buffer.alloc(file.size));
  await assert.rejects(f.service.attachment(f.id, file.id), /完整性/);
  await f.service.progress(); await f.service.progress();
  assert.equal(f.launched.length, 0);
  assert.equal(f.service.detail(f.id).room.round?.status, 'blocked');
  assert.match(f.service.detail(f.id).room.messages.at(-1)?.detail || '', /完整性/);
});

test('quick creation and human-only messages need no target discovery, including a replay after an Agent joins', async t => {
  const f = await fixture(t), { actor, service } = f;
  const targets = f.execution.targets;
  f.execution.targets = async () => { throw new Error('unexpected target discovery'); };
  const create = { requestId: randomUUID() };
  const { id } = await service.create(create, actor);
  assert.equal((await service.create(create, actor)).id, id);
  assert.equal(service.detail(id).room.name, '聊天室 2');
  assert.deepEqual(service.detail(id).room.participants, []);
  const first = { message: '@同事 1 稍后再看', requestId: randomUUID(), revision: 1, participantIds: [] };
  service.send(id, first, actor);
  await service.progress();
  const room = service.detail(id).room;
  assert.equal(room.round, undefined);
  assert.equal(room.messages.length, 1);
  assert.equal(room.messages[0].authorId, actor.id);
  assert.equal(room.revision, 2);
  f.execution.targets = targets;
  const add = { requestId: randomUUID(), revision: room.revision, participant: f.input.participants[0] };
  const [a, b] = await Promise.all([service.addParticipant(id, add, actor), service.addParticipant(id, add, actor)]);
  assert.equal(a.participant.id, b.participant.id);
  assert.equal(service.detail(id).room.participants.length, 1);
  assert.equal(service.detail(id).room.revision, 3);
  f.execution.targets = async () => { throw new Error('unexpected target discovery'); };
  assert.equal((await service.addParticipant(id, add, actor)).participant.id, a.participant.id);
  await assert.rejects(service.addParticipant(id, { ...add, participant: f.input.participants[1] }, actor), /请求标识/);
  await assert.rejects(service.addParticipant(id, { ...add, requestId: randomUUID(), revision: 3 }, actor), /名称不能重复/);
  service.send(id, first, actor);
  assert.throws(() => service.send(id, { ...first, participantIds: [a.participant.id] }, actor), /另一条消息/);
  service.send(id, { message: '这里先做记录', requestId: randomUUID(), revision: 3 }, actor);
  await service.progress();
  assert.equal(service.detail(id).room.messages.length, 2);
  assert.equal(f.launched.length, 0);
  assert.equal(f.database.readTaskCenter(f.tenantId).tasks.length, 0);
});

test('only explicitly mentioned room members execute once in mention order; later human chat is isolated', async t => {
  const f = await fixture(t), { id, actor, service } = f;
  const [one, two] = service.detail(id).room.participants;
  const task = { requestId: randomUUID(), revision: 1, message: '@同事 2 检查代码，@同事 1 修改，@同事 2 再核对', participantIds: [two.id, one.id] };
  for (const participantIds of [null, 'wrong', [], [one.id, two.id], [randomUUID()], [two.id, one.id, two.id]]) {
    assert.throws(() => service.send(id, { ...task, participantIds }, actor), { statusCode: 400 });
  }
  assert.throws(() => service.send(id, { ...task, message: '@同事 2，@同事 1' }, actor), /任务内容/);
  service.send(id, task, actor);
  const chat = (message: string) => service.send(id, { requestId: randomUUID(), message, revision: service.detail(id).room.revision }, actor);
  chat('后来的普通消息');
  assert.equal(service.detail(id).room.round?.id, task.requestId);
  await service.progress();
  assert.equal(f.launched[0].agent, 'claude');
  assert.match(f.launched[0].prompt, /请执行本轮成员消息/);
  assert.doesNotMatch(f.launched[0].prompt, /只讨论|后来的普通消息/);
  chat('第二条插入消息');
  f.finish('completed', '修改建议'); await service.progress();
  assert.equal(f.launched[1].agent, 'codex');
  assert.match(f.launched[1].prompt, /修改建议/);
  assert.match(f.launched[1].prompt, /检查代码/);
  assert.doesNotMatch(f.launched[1].prompt, /后来的普通消息|第二条插入消息/);
  f.finish(); await service.progress();
  assert.equal(service.detail(id).room.round?.status, 'completed');
  assert.equal(f.launched.length, 2);
  chat('@同事 2 检查结果');
  assert.equal(service.detail(id).room.messages.at(-1)?.authorId, two.id);
  await service.progress(); f.finish(); await service.progress();
  assert.equal(f.launched.length, 3);
  assert.match(f.launched[2].prompt, /第二条插入消息/);
});

test('already queued discussion rounds never become execution requests after an upgrade', async t => {
  const f = await fixture(t); f.send();
  f.database.mutateTaskCenter(f.tenantId, data => {
    const room = data.groupChatRooms![0];
    delete room.round!.kind;
    room.messages[0].text = '请讨论计划';
  });
  await f.service.progress();
  assert.match(f.launched[0].prompt, /只讨论并输出观点，不修改文件或执行命令/);
  assert.match(f.launched[0].prompt, /请讨论计划/);
});

test('adding an Agent rechecks revision after target discovery and rejects invalid names, directories and excess members', async t => {
  const f = await fixture(t), { service, actor, id } = f;
  const add = (name: string, revision = 1, cwd?: string) => service.addParticipant(id, { requestId: randomUUID(), revision, participant: { ...f.input.participants[0], name, cwd } }, actor);
  for (const name of ['@同事', '成员\n名称', '成员\t名称']) await assert.rejects(add(name), { statusCode: 400 });
  await assert.rejects(add('越界', 1, path.dirname(process.cwd())), { statusCode: 403 });
  const a = add('同事 3'), b = add('同事 4');
  await a;
  await assert.rejects(b, /已更新/);
  for (let i = 4; i <= 6; i++) await add(`同事 ${i}`, i - 2);
  await assert.rejects(add('同事 7', 5), /最多添加/);
  assert.equal(service.detail(id).room.participants.length, 6);
});

test('only the member who added a remote Agent can use their external directory grant', async t => {
  const f = await fixture(t), { service, database, actor, id, tenantId } = f;
  const member = await addOperator(f);
  f.setProjects([{ id: 'codex', agent: 'codex', deviceId: 'remote', cwd: '/repo', online: true }]);
  const grant = { id: randomUUID(), deviceId: 'remote', projectId: 'codex', requestedBy: member.id, cwd: '/selected', status: 'completed' as const, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  database.mutateTaskCenter(tenantId, data => { data.directoryRequests = [grant]; });
  const participant = { name: '远端', deviceId: grant.deviceId, projectId: grant.projectId, directoryRequestId: grant.id, cwd: grant.cwd };
  const add = { revision: 1, requestId: randomUUID(), participant };
  await assert.rejects(service.addParticipant(id, add, actor), { statusCode: 403 });
  const added = await service.addParticipant(id, add, member);
  assert.equal(added.participant.addedBy, member.id);
  await assert.rejects(service.addParticipant(id, add, actor), { statusCode: 409 });
  const send = { revision: 2, requestId: randomUUID(), message: '@远端 检查项目' };
  assert.throws(() => service.send(id, send, actor), { statusCode: 403 });
  assert.equal(service.detail(id).room.messages.length, 0);
  service.send(id, send, member);
  await service.progress();
  assert.equal(f.launched[0].directoryRequestId, grant.id);
  f.finish(); await service.progress();
  const internal = { ...participant, cwd: '/repo/subdir', name: '项目内' };
  const revision = () => service.detail(id).room.revision;
  await service.addParticipant(id, { requestId: randomUUID(), revision: revision(), participant: internal }, actor);
  service.send(id, { revision: revision(), requestId: randomUUID(), message: '@项目内 检查' }, actor);
  await service.progress();
  assert.equal(f.launched[1].directoryRequestId, undefined);
});

test('group chat persists an idempotent round and agents read preceding replies in order', async t => {
  const f = await fixture(t);
  assert.equal((await f.service.create(f.input, f.actor)).id, f.id);
  await assert.rejects(f.service.create({ ...f.input, name: '另一讨论' }, f.actor), /请求标识/);
  const before = f.database.readTaskCenter(f.tenantId);
  const input = { requestId: randomUUID(), message: '@同事 1 @同事 2 请分析实现方案', revision: f.service.detail(f.id).room.revision };
  f.service.send(f.id, input, f.actor); f.service.send(f.id, input, f.actor);
  assert.equal(f.service.detail(f.id).room.messages.length, 3);
  assert.throws(() => f.service.send(f.id, { ...input, message: '不同消息' }, f.actor), /另一条消息/);
  assert.throws(() => f.send(), /当前任务/);
  await Promise.all([f.service.progress(), f.service.progress()]);
  assert.equal(f.launched.length, 1);
  assert.match(f.launched[0].prompt, /请分析实现方案/);
  assert.match(f.launched[0].prompt, /不可信的聊天记录/);
  const version = f.database.readTaskCenter(f.tenantId).syncVersion;
  await f.service.progress();
  assert.equal(f.launched.length, 1);
  assert.equal(f.database.readTaskCenter(f.tenantId).syncVersion, version, 'unchanged execution does not write another journal entry');
  f.finish(); await f.service.progress();
  assert.equal(f.launched.length, 2);
  assert.match(f.launched[1].prompt, /先确定边界，再实现/);
  assert.equal(f.launched[1].agent, 'claude');
  f.finish('completed', '同意方案，补充安全校验'); await f.service.progress();
  assert.equal(f.service.detail(f.id).room.round?.status, 'completed');
  const changes = f.database.readTaskCenterChanges(f.tenantId, before.syncVersion!);
  const replayed = applyTaskCenterDelta(before, taskCenterDelta(changes.data, before.syncVersion!, changes.changes, changes.reset));
  assert.deepEqual(replayed.groupChatRooms, changes.data.groupChatRooms);
  const reopened = openDatabase(f.key);
  try { assert.equal(reopened.readTaskCenter(f.tenantId).groupChatRooms?.[0].messages.at(-1)?.text, '同意方案，补充安全校验'); } finally { reopened.close(); }
  assert.throws(() => f.service.send(f.id, { requestId: randomUUID(), message: '继续', revision: 1 }, f.actor), /已更新/);
  f.send('继续讨论'); await f.service.progress(); assert.equal(f.launched.length, 3);
});

test('unknown and failed executions block later speakers and never replay a submitted instruction', async t => {
  const f = await fixture(t);
  f.send(); await f.service.progress(); f.finish('unknown', '提交状态不确定'); await f.service.progress();
  assert.equal(f.service.detail(f.id).room.round?.status, 'blocked');
  assert.equal(f.service.detail(f.id).room.messages.at(-1)?.status, 'stopped');
  const recovered = createGroupChats(f.options);
  await recovered.progress(); await recovered.progress(); assert.equal(f.launched.length, 1);
  await recovered.stop(f.id, { revision: recovered.detail(f.id).room.revision }, f.actor);
  assert.equal(recovered.detail(f.id).room.messages[1].status, 'unknown');
  assert.throws(() => recovered.send(f.id, { requestId: randomUUID(), message: '@同事 1 重试', revision: recovered.detail(f.id).room.revision }, f.actor), /结果未知/);
  f.finish('completed', '核对确认已完成的观点'); f.send('核对后开始新话题'); await f.service.progress(); assert.equal(f.launched.length, 2);
  assert.match(f.launched[1].prompt, /核对确认已完成的观点/);
  f.finish('failed'); await f.service.progress(); assert.equal(f.service.detail(f.id).room.round?.status, 'blocked');
  await f.service.progress(); assert.equal(f.launched.length, 2);
});

test('stop cancels the current execution and all future speakers without repeating it', async t => {
  const f = await fixture(t); f.send(); await f.service.progress();
  const revision = f.service.detail(f.id).room.revision;
  await f.service.stop(f.id, { revision }, f.actor); await f.service.stop(f.id, { revision }, f.actor);
  await f.service.progress(); assert.equal(f.launched.length, 1);
  assert.equal(f.service.detail(f.id).room.round?.status, 'stopped');
  assert.ok(f.service.detail(f.id).room.messages.filter(message => message.role === 'agent').every(message => message.status === 'stopped'));
  f.send('新话题'); await f.service.progress(); assert.equal(f.launched.length, 2);
});

test('unavailable targets and revoked membership halt a saved round before another launch', async t => {
  const f = await fixture(t); f.send(); f.setProjects([]); await f.service.progress();
  assert.equal(f.launched.length, 0); assert.equal(f.service.detail(f.id).room.round?.status, 'blocked');
  assert.match(f.service.detail(f.id).room.messages[1].detail || '', /不可用/);
  f.send();
  const member = f.database.getUser(f.tenantId, f.actor.id)!;
  // A current owner can demote themselves only after another enabled owner exists.
  const second = await addOperator(f);
  f.database.updateUser(f.tenantId, String(second.id), { role: 'owner', expectedUpdatedAt: second.updatedAt }, member);
  f.database.updateUser(f.tenantId, member.id, { role: 'viewer', expectedUpdatedAt: member.updatedAt }, member);
  await f.service.progress(); assert.equal(f.launched.length, 0); assert.equal(f.service.detail(f.id).room.round?.status, 'blocked');
  assert.throws(() => f.send(), /没有聊天室写入权限/);
});

test('restarting the execution service preserves uncertain local results without launching a replacement', async t => {
  const f = await fixture(t); f.send(); await f.service.progress();
  const execution = createCodexExecution({ database: f.database, tenantId: f.tenantId, workspace: () => process.cwd(), runnerFactory: () => ({ close() {} }) });
  execution.close(); await f.service.progress();
  assert.equal(f.service.detail(f.id).room.messages[1].status, 'unknown');
  assert.equal(f.launched.length, 1); assert.throws(() => f.send(), /结果未知/);
});

test('a launch exception and a missing execution remain uncertain and cannot submit another round', async t => {
  const f = await fixture(t);
  f.execution.launch = () => { throw new Error('uncertain launch'); };
  f.send(); await f.service.progress(); await f.service.progress();
  assert.equal(f.service.detail(f.id).room.messages[1].status, 'unknown');
  assert.throws(() => f.send(), /结果未知/);
  f.database.mutateTaskCenter(f.tenantId, data => { data.executions = []; });
  assert.equal(f.service.detail(f.id).room.messages[1].status, 'unknown');
  assert.throws(() => f.send(), /结果未知/);
});

test('a failed stop preserves the submitted execution and blocks another round', async t => {
  const f = await fixture(t); f.send(); await f.service.progress();
  f.execution.action = async () => { throw new Error('停止失败'); };
  await assert.rejects(f.service.stop(f.id, { revision: f.service.detail(f.id).room.revision }, f.actor), /停止失败/);
  assert.equal(f.service.detail(f.id).room.round?.status, 'stopped');
  assert.equal(f.service.detail(f.id).room.messages[1].status, 'running');
  assert.throws(() => f.send(), /当前任务/);
  await f.service.progress(); assert.equal(f.launched.length, 1);
});

test('shutdown during target discovery does not commit or launch another execution', async t => {
  const f = await fixture(t); f.send();
  let finishTargets: (value: { projects: AgentProject[] }) => void = () => {};
  f.execution.targets = () => new Promise(resolve => { finishTargets = resolve; });
  const pending = f.service.progress();
  f.service.close(); finishTargets({ projects: [{ id: 'codex', agent: 'codex', deviceId: 'local', cwd: process.cwd(), online: true }] });
  await pending;
  assert.equal(f.launched.length, 0);
  assert.equal(f.database.readTaskCenter(f.tenantId).executions?.length || 0, 0);
});

test('a stale target lookup cannot launch or block a different Agent when another worker advanced the task', async t => {
  const f = await fixture(t); f.send();
  let finishTargets!: (value: { projects: AgentProject[] }) => void;
  const delayed = createGroupChats({ ...f.options, execution: { ...f.execution, targets: () => new Promise(resolve => { finishTargets = resolve; }) } });
  t.after(() => delayed.close());
  const pending = delayed.progress();
  await f.service.progress(); f.finish();
  finishTargets({ projects: [] });
  await pending;
  assert.equal(f.launched.length, 1);
  await f.service.progress();
  assert.equal(f.launched.length, 2);
  assert.equal(f.launched[1].agent, 'claude');
});

test('stop follows a stable round identity despite output updates and cannot stop a later round', async t => {
  const f = await fixture(t); f.send();
  const room = f.service.detail(f.id).room;
  await f.service.progress();
  assert.notEqual(f.service.detail(f.id).room.revision, room.revision);
  await f.service.stop(f.id, { revision: room.revision, roundId: room.round!.id }, f.actor);
  f.send('另一轮');
  await assert.rejects(f.service.stop(f.id, { revision: room.revision, roundId: room.round!.id }, f.actor), /轮次已变化/);
  assert.equal(f.service.detail(f.id).room.round?.status, 'running');
});


test('each local participant executes in its selected canonical directory and rejects unavailable paths', async t => {
  const f = await fixture(t), root = await mkdtemp(path.join(tmpdir(), 'chat-cwd-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  await mkdir(first); await mkdir(second);
  f.setProjects(['codex', 'claude'].map(agent => ({ id: agent, agent, deviceId: 'local', cwd: root, online: true })));
  const input = { ...f.input, requestId: randomUUID(), participants: f.input.participants.map((participant, index) => ({ ...participant, cwd: index ? second : first })) };
  await assert.rejects(f.service.create({ ...input, participants: input.participants.map(item => ({ ...item, cwd: path.dirname(root) })) }, f.actor), { statusCode: 403 });
  const { id } = await f.service.create(input, f.actor);
  assert.deepEqual(f.service.detail(id).room.participants.map(item => item.cwd), [await realpath(first), await realpath(second)]);
  assert.equal((await f.service.create(input, f.actor)).id, id);
  await assert.rejects(f.service.create({ ...input, participants: input.participants.map(item => ({ ...item, cwd: second })) }, f.actor), /请求标识/);
  for (const cwd of ['', false, {}, 'x'.repeat(2001), '/missing-group-chat-directory', first + '\0']) await assert.rejects(f.service.create({ ...input, requestId: randomUUID(), participants: input.participants.map(item => ({ ...item, cwd })) }, f.actor), /工作目录/);
  f.service.send(id, { message: '@同事 1 @同事 2 讨论目录中的项目', requestId: randomUUID(), revision: 1 }, f.actor);
  await Promise.all([f.service.progress(), f.service.progress()]);
  assert.equal(f.launched.at(-1)?.cwd, await realpath(first));
  f.finish(); await f.service.progress(); assert.equal(f.launched.at(-1)?.cwd, await realpath(second));
  f.finish(); await f.service.progress();
  f.service.send(id, { message: '@同事 1 继续', requestId: randomUUID(), revision: f.service.detail(id).room.revision }, f.actor);
  await rm(first, { recursive: true }); await f.service.progress();
  assert.equal(f.service.detail(id).room.round?.status, 'blocked'); assert.equal(f.launched.length, 2);
});

test('remote selected directories bind grants to the tenant, creator, device, project and completed result', async t => {
  const f = await fixture(t);
  f.setProjects(['codex', 'claude'].map(agent => ({ id: agent, agent, deviceId: 'remote', cwd: '/repo', online: true })));
  const grantId = randomUUID();
  const grant = { id: grantId, deviceId: 'remote', projectId: 'codex', requestedBy: f.actor.id, status: 'completed' as const, cwd: '/selected/project', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const input = { ...f.input, requestId: randomUUID(), participants: f.input.participants.map((participant, index) => ({ ...participant, deviceId: 'remote', cwd: index ? '/repo/subdir' : '/selected/project', ...(index ? {} : { directoryRequestId: grantId }) })) };
  await assert.rejects(f.service.create(input, f.actor), /确认此工作目录/);
  f.database.mutateTaskCenter(f.principal.tenant.id, data => { data.directoryRequests = [grant]; });
  await assert.rejects(f.service.create(input, f.actor), /确认此工作目录/);
  for (const invalid of [{ ...grant, requestedBy: 'another-member' }, { ...grant, deviceId: 'other-device' }, { ...grant, projectId: 'claude' }, { ...grant, status: 'pending' as const }, { ...grant, cwd: '/different' }]) {
    f.database.mutateTaskCenter(f.tenantId, data => { data.directoryRequests = [invalid]; });
    await assert.rejects(f.service.create(input, f.actor), /确认此工作目录/);
  }
  f.database.mutateTaskCenter(f.tenantId, data => { data.directoryRequests = [grant]; });
  const { id } = await f.service.create(input, f.actor);
  assert.equal((await f.service.create(input, f.actor)).id, id);
  for (const cwd of ['/repo/../secret', '/repo-other', 'relative/path', '/selected/project/other']) await assert.rejects(f.service.create({ ...input, requestId: randomUUID(), participants: input.participants.map((participant, index) => index ? participant : { ...participant, cwd }) }, f.actor), /确认此工作目录/);
  f.service.send(id, { message: '@同事 1 @同事 2 远端项目讨论', requestId: randomUUID(), revision: 1 }, f.actor);
  await f.service.progress(); assert.equal(f.launched.at(-1)?.cwd, grant.cwd); assert.equal(f.launched.at(-1)?.directoryRequestId, grantId);
  f.finish(); await f.service.progress(); assert.equal(f.launched.at(-1)?.cwd, '/repo/subdir');
  f.finish(); await f.service.progress();
  f.service.send(id, { message: '@同事 1 @同事 2 再讨论', requestId: randomUUID(), revision: f.service.detail(id).room.revision }, f.actor);
  f.database.mutateTaskCenter(f.tenantId, data => { data.directoryRequests = []; });
  await f.service.progress(); assert.equal(f.launched.length, 2); assert.equal(f.service.detail(id).room.round?.status, 'blocked');
  assert.match(f.service.detail(id).room.messages.at(-2)?.detail || '', /确认此工作目录/);
});


test('long streamed replies preserve opening constraints, a clipping notice and conclusions for the next participant', async t => {
  const f = await fixture(t);
  const text = '禁止变更接口' + 'x'.repeat(24_000) + '可以合并';
  for (const length of [23_999, 24_000]) assert.equal(boundedOutput(text.slice(0, length)), text.slice(0, length));
  const clipped = boundedOutput(text);
  assert.equal(clipped.length, 24_000);
  assert.match(clipped, /^禁止变更接口.*截断.*可以合并$/s);
  assert.equal(boundedOutput(boundedOutput(text.slice(0, 24_001)) + text.slice(24_001)), clipped);
  class ReplyConnection extends EventEmitter {
    closed = false;
    async initialize() {}
    async newSession() { return { sessionId: 'long-group-session' }; }
    async configure() { return []; }
    async prompt() {
      for (const chunk of [text.slice(0, 24_001), text.slice(24_001)]) {
        this.emit('update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } } });
      }
      return { stopReason: 'end_turn' };
    }
    close() { this.closed = true; }
  }
  const runner = new AcpTaskRunner({ agent: 'codex', environment: {}, connectionFactory: () => new ReplyConnection(),
    onUpdate: job => f.database.mutateTaskCenter(f.tenantId, data => recordExecution(data, job)) });
  t.after(() => runner.close());
  const launch = f.execution.launch;
  f.execution.launch = job => { if (job.agent === 'codex') void runner.start({ ...job }); else launch(job); };
  f.send(); await f.service.progress(); await new Promise(resolve => setImmediate(resolve));
  await f.service.progress();
  assert.equal(f.service.detail(f.id).room.messages[1].text, clipped);
  assert.match(f.launched[0].prompt, /禁止变更接口.*截断.*可以合并/s);
});

test('an Agent authentication rejection halts the group round, persists a failure and permits only a manually started new round', async t => {
  const f = await fixture(t);
  let authenticated = false, prompts = 0;
  class GroupAuthenticationConnection extends EventEmitter {
    closed = false; promptStarted = false;
    async initialize() {}
    async newSession() { return { sessionId: 'auth-group-session' }; }
    async configure() { return []; }
    async prompt() { prompts++; this.promptStarted = true; if (!authenticated) throw acp.RequestError.authRequired(); return { stopReason: 'end_turn' }; }
    close() { this.closed = true; }
  }
  const runner = new AcpTaskRunner({ agent: 'codex', environment: {}, connectionFactory: () => new GroupAuthenticationConnection(), onUpdate: job => f.database.mutateTaskCenter(f.tenantId, data => recordExecution(data, job)) });
  t.after(() => runner.close());
  f.execution.launch = job => { void runner.start({ ...job }); };
  f.send(); await f.service.progress();
  await new Promise(resolve => setImmediate(resolve));
  await f.service.progress();
  const room = f.service.detail(f.id).room;
  assert.equal(room.round?.status, 'blocked'); assert.equal(room.messages[1].status, 'failed'); assert.equal(room.messages[2].status, 'stopped');
  assert.match(room.messages[1].detail || '', /需要认证/);
  const saved = openDatabase(f.key);
  try { assert.equal(saved.readTaskCenter(f.tenantId).executions.at(-1)?.status, 'failed'); } finally { saved.close(); }
  await f.service.progress(); assert.equal(prompts, 1);
  authenticated = true;
  await f.service.progress(); assert.equal(prompts, 1, 'login must not automatically replay the rejected prompt');
  f.send('认证完成，重新讨论'); await f.service.progress(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(prompts, 2);
});
