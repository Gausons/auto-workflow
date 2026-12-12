import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../scripts/testing/database.js';
import type { GroupChatParticipant, GroupChatRoom } from '../shared/groupChatTypes.js';
import type { Execution } from '../shared/taskTypes.js';

interface Data { id: string; token: string; deploymentToken: string; room: GroupChatRoom; participant: GroupChatParticipant; rooms: { id: string }[]; executions: Execution[]; user: { id: string }; tenant: { id: string }; message: string }
const password = 'group-chat-http-password-2026';
test('group chat HTTP enforces team membership, roles, tenant boundaries and idempotent sends', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'workflow-group-chat-'));
  const app = createApp({ rootDir, environment: { LOCAL_EXECUTION_ENABLED: 'false', ACP_ENABLED: 'false', CODEX_EXECUTABLE: '/nonexistent/chat-test-codex' } });
  try {
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const address = app.server.address(); assert.ok(address && typeof address === 'object');
    const request = async (token: string | null, endpoint: string, method = 'GET', body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${endpoint}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, data: await response.json() as Data };
    };
    const register = async (username: string) => (await request(null, '/api/auth/register', 'POST', { username, password })).data;
    const owner = await register('chat-owner'), member = await register('chat-member'), outsider = await register('chat-outsider');
    const base = '/api/workspaces/chats';
    assert.equal((await request(null, base)).status, 401);
    assert.equal((await request(owner.token, base)).status, 400);
    const team = (await request(owner.token, '/api/workspaces', 'POST', { name: '群聊团队', requestId: randomUUID() })).data;
    const token = (await request(owner.token, '/api/workspaces/switch', 'POST', { tenantId: team.id })).data.token;
    const invitation = (await request(token, '/api/workspaces/invitations', 'POST', { username: 'chat-member', role: 'viewer' })).data;
    await request(member.token, `/api/workspaces/invitations/${invitation.id}/accept`, 'POST');
    const viewerToken = (await request(member.token, '/api/workspaces/switch', 'POST', { tenantId: team.id })).data.token;
    const quick = await request(token, base, 'POST', { requestId: randomUUID() });
    assert.equal(quick.status, 201);
    const quickPath = `${base}/${quick.data.id}`;
    const first = { requestId: randomUUID(), revision: 1, message: '大家好' };
    assert.equal((await request(token, `${quickPath}/messages`, 'POST', first)).status, 200);
    const start = (await request(viewerToken, quickPath)).data.room;
    assert.equal(start.name, '聊天室 1');
    assert.deepEqual(start.participants, []);
    assert.equal(start.messages.length, 1);
    assert.equal(start.round, undefined);
    assert.equal((await request(token, '/api/task-center', 'POST', { action: 'heartbeat', deviceId: 'chat-device', name: '测试设备', agents: ['codex', 'claude'], codexProjects: [{ id: 'codex', name: 'Codex', agent: 'codex', cwd: '/repo' }, { id: 'claude', name: 'Claude', agent: 'claude', cwd: '/repo' }], sessions: [] })).status, 200);
    const input = { name: '研发讨论', requestId: randomUUID(), participants: ['codex', 'claude'].map(agent => ({ name: agent, deviceId: 'chat-device', projectId: agent })) };
    assert.equal((await request(viewerToken, base, 'POST', input)).status, 403);
    for (const participants of [null, {}, [null, {}], Array(7).fill(input.participants[0])]) assert.equal((await request(token, base, 'POST', { ...input, participants })).status, 400);
    assert.equal((await request(token, base, 'POST', { ...input, requestId: randomUUID(), participants: [input.participants[0]] })).status, 201);
    for (const cwd of ['', false, 'x'.repeat(2001)]) assert.equal((await request(token, base, 'POST', { ...input, participants: input.participants.map(item => ({ ...item, cwd })) })).status, 400);
    assert.equal((await request(token, base, 'POST', { ...input, participants: input.participants.map(item => ({ ...item, cwd: '/outside/project' })) })).status, 403);
    const created = await request(token, base, 'POST', input); assert.equal(created.status, 201, created.data.message);
    const id = created.data.id;
    assert.equal((await request(token, base, 'POST', input)).data.id, id);
    assert.equal((await request(token, base, 'POST', { ...input, name: '其他讨论' })).status, 409);
    assert.equal((await request(viewerToken, `${base}/${id}`)).data.room.name, '研发讨论');
    assert.equal((await request(outsider.token, `${base}/${id}`)).status, 400);
    const otherTeam = (await request(outsider.token, '/api/workspaces', 'POST', { name: '其他团队', requestId: randomUUID() })).data;
    const otherToken = (await request(outsider.token, '/api/workspaces/switch', 'POST', { tenantId: otherTeam.id })).data.token;
    assert.equal((await request(otherToken, `${base}/${id}`)).status, 404);
    assert.equal((await request(otherToken, base)).data.rooms.length, 0);
    const addPath = `${quickPath}/participants`;
    const add = { requestId: randomUUID(), revision: start.revision, participant: input.participants[0] };
    assert.equal((await request(null, addPath, 'POST', add)).status, 401);
    assert.equal((await request(viewerToken, addPath, 'POST', add)).status, 403);
    assert.equal((await request(otherToken, addPath, 'POST', add)).status, 404);
    assert.equal((await request(token, addPath, 'GET')).status, 404);
    assert.equal((await request(token, addPath, 'POST', { ...add, revision: 0 })).status, 409);
    assert.equal((await request(token, addPath, 'POST', { ...add, participant: { ...add.participant, cwd: '/outside/project' } })).status, 403);
    const added = await request(token, addPath, 'POST', add);
    assert.equal(added.status, 201);
    assert.equal(added.data.id, quick.data.id);
    assert.equal(added.data.participant.name, 'codex');
    assert.equal((await request(token, addPath, 'POST', add)).data.participant.id, added.data.participant.id);
    const unknownId = { requestId: randomUUID(), revision: start.revision + 1, message: '@codex 检查', participantIds: [randomUUID()] };
    assert.equal((await request(token, `${quickPath}/messages`, 'POST', unknownId)).status, 400);
    const upload = { requestId: randomUUID(), revision: start.revision + 1, message: '', attachments: [{ name: '资料.bin', data: Buffer.alloc(800_000, 97).toString('base64') }] };
    const postFile = (body: unknown) => request(token, `${quickPath}/messages`, 'POST', body);
    for (const attachments of [null, [{ name: '../escape', data: '' }], [{ name: '文档.txt', data: '!' }], Array(11).fill({ name: '文件', data: '' })]) {
      assert.equal((await postFile({ ...upload, attachments })).status, 400);
    }
    assert.equal((await postFile({ ...upload, attachments: [{ name: 'large', data: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64') }] })).status, 413);
    assert.equal((await request(viewerToken, `${quickPath}/messages`, 'POST', upload)).status, 403);
    assert.equal((await postFile({ ...upload, message: '@codex 检查附件' })).status, 422);
    assert.equal((await postFile(upload)).status, 200);
    assert.equal((await postFile(upload)).status, 200);
    const shared = (await request(viewerToken, quickPath)).data.room.messages.at(-1)!;
    assert.equal(shared.attachments?.[0].size, 800_000);
    const filePath = `${quickPath}/attachments/${shared.attachments![0].id}`;
    assert.deepEqual((await request(viewerToken, filePath)).data, upload.attachments[0]);
    assert.equal((await request(null, filePath)).status, 401);
    assert.equal((await request(otherToken, filePath)).status, 404);
    assert.equal((await request(token, `${base}/${id}/attachments/${shared.attachments![0].id}`)).status, 404);
    assert.equal((await request(token, filePath, 'POST', {})).status, 404);
    const revision = async () => (await request(token, quickPath)).data.room.revision;
    const humanCopy = { requestId: randomUUID(), revision: await revision(), attachmentIds: [shared.attachments![0].id] };
    assert.equal((await postFile({ ...humanCopy, message: '@codex 检查附件' })).status, 422);
    assert.equal((await postFile(humanCopy)).status, 200);
    assert.equal((await postFile({ requestId: randomUUID(), revision: await revision(), message: '@codex 生成报告' })).status, 200);
    let executionId: string | undefined;
    const deadline = Date.now() + 10_000;
    while (!executionId && Date.now() < deadline) {
      await delay(100);
      executionId = (await request(token, quickPath)).data.room.messages.at(-1)?.executionId;
    }
    assert.ok(executionId);
    const executionAction = '/api/task-center/execution-action';
    const deployment = (await request(token, '/api/auth/device-deployment', 'POST', {})).data;
    const connector = (await request(null, '/api/auth/device-deployment/exchange', 'POST', { deploymentToken: deployment.deploymentToken })).data;
    // A second device owned by the same user must not claim or publish for this device.
    assert.equal((await request(connector.token, executionAction, 'POST', { action: 'claim', executionId })).status, 403);
    assert.equal((await request(connector.token, '/api/task-center', 'POST', {
      action: 'heartbeat', deviceId: 'another-device', name: '另一台设备', agents: ['codex'], sessions: []
    })).status, 200);
    assert.equal((await request(connector.token, executionAction, 'POST', { action: 'claim', executionId })).status, 403);
    assert.equal((await request(token, executionAction, 'POST', { action: 'claim', executionId })).status, 200);
    const file = { name: '报告.md', data: Buffer.from('交付测试').toString('base64') };
    const receipt = { action: 'report', executionId, report: { status: 'completed', output: '已生成报告', chatFiles: [file] } };
    assert.equal((await request(connector.token, executionAction, 'POST', receipt)).status, 403);
    assert.equal((await request(connector.token, executionAction, 'POST', { action: 'attachments', executionId })).status, 403);
    assert.equal((await request(viewerToken, executionAction, 'POST', receipt)).status, 403);
    assert.equal((await request(otherToken, executionAction, 'POST', receipt)).status, 404);
    assert.equal((await request(token, executionAction, 'POST', receipt)).status, 200);
    assert.equal((await request(token, executionAction, 'POST', receipt)).status, 200);
    assert.equal((await request(token, executionAction, 'POST', { ...receipt, report: { ...receipt.report, chatFiles: [] } })).status, 409);
    let completed = (await request(viewerToken, quickPath)).data.room;
    const finishDeadline = Date.now() + 10_000;
    while (completed.round?.status === 'running' && Date.now() < finishDeadline) {
      await delay(100);
      completed = (await request(viewerToken, quickPath)).data.room;
    }
    assert.equal(completed.round?.status, 'completed');
    const reply = completed.messages.at(-1)!;
    assert.equal(reply.role, 'agent');
    const artifactId = reply.attachments![0].id, artifactPath = `${quickPath}/attachments/${artifactId}`;
    assert.deepEqual((await request(viewerToken, artifactPath)).data, file);
    assert.equal((await request(otherToken, artifactPath)).status, 404);
    const copy = { requestId: randomUUID(), revision: 1, attachmentIds: [artifactId] };
    assert.equal((await request(viewerToken, `${quickPath}/messages`, 'POST', copy)).status, 403);
    assert.equal((await request(token, `${base}/${id}/messages`, 'POST', copy)).status, 404);
    assert.equal((await request(otherToken, `${quickPath}/messages`, 'POST', copy)).status, 404);
    assert.equal((await postFile({ ...copy, revision: await revision() })).status, 200);
    const copied = (await request(viewerToken, quickPath)).data.room.messages.at(-1)!.attachments![0];
    assert.equal(copied.sourceId, artifactId);
    assert.deepEqual((await request(viewerToken, `${quickPath}/attachments/${copied.id}`)).data, file);
    const agentMentionIds = (await request(token, `${base}/${id}`)).data.room.participants.map(item => item.id);
    const send = { requestId: randomUUID(), revision: 1, message: '@codex @claude 讨论权限设计', agentMentionIds };
    const [one, two] = agentMentionIds;
    for (const invalid of [null, 'all', [], [one], [one, one], [one, two, added.data.participant.id], [one, two, 1], Array(7).fill(one)]) {
      assert.equal((await request(token, `${base}/${id}/messages`, 'POST', { ...send, agentMentionIds: invalid })).status, 400);
    }
    assert.equal((await request(viewerToken, `${base}/${id}/messages`, 'POST', send)).status, 403);
    assert.equal((await request(token, `${base}/${id}/messages`, 'POST', { ...send, revision: 0 })).status, 409);
    assert.equal((await request(token, `${base}/${id}/messages`, 'POST', send)).status, 200);
    assert.equal((await request(token, `${base}/${id}/messages`, 'POST', send)).status, 200);
    assert.equal((await request(token, `${base}/${id}/messages`, 'POST', { ...send, agentMentionIds: undefined })).status, 409);
    assert.equal((await request(token, `${base}/${id}/messages`, 'POST', { ...send, requestId: randomUUID() })).status, 409);
    assert.equal((await request(token, `${base}/${id}`)).data.room.messages.length, 3);
    assert.equal((await request(otherToken, `${base}/${id}/messages`, 'POST', send)).status, 404);
    assert.equal((await request(viewerToken, `${base}/${id}/stop`, 'POST', { revision: 2 })).status, 403);
    const current = (await request(token, `${base}/${id}`)).data.room;
    assert.equal((await request(token, `${base}/${id}/stop`, 'POST', { revision: current.revision })).status, 200);
    assert.equal((await request(token, `${base}/${id}/stop`, 'POST', { revision: current.revision })).status, 200);
    assert.equal((await request(connector.token, filePath)).status, 403);
    assert.equal((await request(connector.token, artifactPath)).status, 403);
    for (const [endpoint, method, body] of [[base, 'GET', undefined], [base, 'POST', input], [addPath, 'POST', add], [`${base}/${id}/messages`, 'POST', send]] as const) assert.equal((await request(connector.token, endpoint, method, body)).status, 403);
    assert.equal((await request(token, `${base}/${id}/unknown`, 'POST', {})).status, 404);
  } finally { await app.close(); await rm(rootDir, { recursive: true, force: true }); }
});
