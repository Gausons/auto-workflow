import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { GroupChatAttachment, GroupChatMessage, GroupChatRoom } from '../shared/groupChatTypes.js';
import type { TaskCenterData } from '../shared/taskTypes.js';
import { httpError } from './rbac.js';
import { saveAttachments, decodeAttachments } from './taskWorkspace.js';

type Uploads = ReturnType<typeof decodeAttachments>;
export type ChatFile = Omit<GroupChatAttachment, 'id'> & { path: string };

export function chatAttachmentIds(input: unknown, uploads: number): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.some(id => typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))
    || new Set(input).size !== input.length) throw httpError(400, '引用的附件标识无效或重复');
  if (input.length + uploads > 10) throw httpError(400, '上传和引用的文件合计最多 10 个');
  return input;
}

export function sameChatFiles(stored: GroupChatAttachment[] = [], files: Uploads, references: string[] = []) {
  return stored.length === files.length + references.length && files.every(({ name, bytes }, i) =>
    !stored[i].sourceId && name === stored[i].name && bytes.length === stored[i].size && createHash('sha256').update(bytes).digest('hex') === stored[i].sha256)
    && references.every((id, i) => stored[files.length + i].sourceId === id);
}

// Agent replies have a preallocated message ID. Use the first new attachment ID
// to isolate concurrent receipts so a loser can never replace the winner's files.
function directory(root: string, roomId: string, messageId: string, deliveryId?: string) {
  const ids = deliveryId ? [roomId, messageId, deliveryId] : [roomId, messageId];
  if (!ids.every(id => /^[a-f0-9-]{36}$/.test(id))) throw httpError(409, '聊天室附件标识无效');
  return path.join(root, `chat-${ids.join('-')}`);
}

async function saveChatFiles(root: string | undefined, roomId: string, messageId: string, files: Uploads, deliveryId?: string) {
  if (!root) throw httpError(503, '附件存储未配置');
  const target = directory(root, roomId, messageId, deliveryId);
  const discard = async (folder: string) => {
    try { await rm(folder, { recursive: true, force: true }); }
    catch { throw httpError(503, '清理聊天室临时附件失败'); }
  };
  let saved: Awaited<ReturnType<typeof saveAttachments>> | undefined;
  try {
    saved = await saveAttachments(root, files);
    await rename(saved.directory, target);
  } catch (error) {
    if (saved) await discard(saved.directory);
    if (error instanceof Error && 'code' in error && error.code === 'ENAMETOOLONG') throw httpError(400, '附件名称过长，请缩短后重试');
    throw httpError(503, '保存聊天室附件失败，请检查附件存储');
  }
  return {
    attachments: saved.files.map(({ name, size, sha256 }, i): GroupChatAttachment => ({ id: !i && deliveryId ? deliveryId : randomUUID(), name, size, sha256 })),
    discard: () => discard(target)
  };
}

async function verifiedFile(root: string | undefined, roomId: string, message: GroupChatMessage, index: number) {
  if (!root) throw httpError(503, '附件存储未配置');
  const file = message.attachments?.[index];
  if (!file) throw httpError(404, '聊天室附件不存在');
  try {
    const folder = directory(await realpath(root), roomId, message.id, message.role === 'agent' ? message.attachments?.[0].id : undefined);
    if (await realpath(folder) !== folder || /[\\/\x00-\x1f]/.test(file.name)) throw new Error('Invalid attachment location');
    const target = path.join(folder, `${index + 1}-${file.name}`);
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== file.size || stat.size > 5 * 1024 * 1024) throw new Error('Invalid attachment size');
      const bytes = await handle.readFile();
      if (bytes.length !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error('Invalid attachment digest');
      return { bytes, file: { path: target, name: file.name, size: file.size, sha256: file.sha256 } };
    } finally { await handle.close(); }
  } catch {
    throw httpError(409, '聊天室附件不存在或完整性校验失败');
  }
}

function roomFile(room: GroupChatRoom, id: string) {
  for (const message of room.messages) {
    if (!message.attachments) continue;
    const index = message.attachments.findIndex(file => file.id === id);
    if (index >= 0) return { message, index, file: message.attachments[index] };
  }
  throw httpError(404, '聊天室附件不存在');
}

export async function downloadChatFile(root: string | undefined, room: GroupChatRoom, id: string) {
  const { message, index } = roomFile(room, id);
  const { bytes, file } = await verifiedFile(root, room.id, message, index);
  return { name: file.name, data: bytes.toString('base64') };
}

export async function saveMessageFiles(root: string | undefined, room: GroupChatRoom, messageId: string, files: Uploads, ids: string[]) {
  const references = ids.map(id => roomFile(room, id));
  const size = files.reduce((total, file) => total + file.bytes.length, 0) + references.reduce((total, ref) => total + ref.file.size, 0);
  if (size > 10 * 1024 * 1024) throw httpError(413, '上传和引用的文件合计最多 10 MB');
  const copies = await Promise.all(references.map(async ({ message, index }) => {
    const { bytes, file } = await verifiedFile(root, room.id, message, index);
    return { name: file.name, bytes };
  }));
  const saved = await saveChatFiles(root, room.id, messageId, [...files, ...copies]);
  ids.forEach((id, i) => { saved.attachments[files.length + i].sourceId = id; });
  return saved;
}

export async function chatExecutionFiles(root: string | undefined, room: GroupChatRoom, next: GroupChatMessage) {
  const user = room.messages.find(item => item.role === 'user' && item.roundId === next.roundId && item.authorId === room.round?.actorId);
  if (!user) throw httpError(409, '本轮发起消息缺失，请核对聊天记录');
  const sources = [user];
  if (next.replyToId) {
    const source = room.messages.find(item => item.id === next.replyToId && item.roundId === next.roundId && item.role === 'agent');
    if (!source || source.status !== 'completed' || source.deliveryError ||
        !user.agentMentionIds?.includes(source.authorId) || !user.agentMentionIds.includes(next.authorId)) {
      throw httpError(409, '本次协作来源或授权已变化，请核对原任务');
    }
    sources.push(source);
  }
  // Do not walk earlier invitations or resolve arbitrary paths from the reply.
  const files = sources.flatMap(message => (message.attachments || []).map((file, index) => ({ message, file, index })));
  if (files.length > 10 || files.reduce((sum, { file }) => sum + file.size, 0) > 10 * 1024 * 1024) {
    throw httpError(413, '本轮原始附件与交付文件合计超过 10 个或 10 MB，请手动引用所需文件');
  }
  return Promise.all(files.map(async ({ message, index }) => (await verifiedFile(root, room.id, message, index)).file));
}

interface ChatDeliveryOptions {
  database: { readTaskCenter(tenantId: string): TaskCenterData };
  tenantId: string;
  attachmentRoot?: string;
  executionId: string;
  files?: unknown;
  deliveryError?: string;
}

function deliveryTarget(data: TaskCenterData, executionId: string) {
  const job = data.executions.find(item => item.id === executionId);
  if (!job?.chatDelivery || !job.requestId || job.manualResolution || !data.tasks.some(item => item.id === job.taskId)) return;
  if (job.sharedDeviceMemberId && !data.devices.some(device =>
    device.id === job.deviceId && device.sharedFromPersonal && device.owner === job.sharedDeviceMemberId)) return;
  for (const room of data.groupChatRooms || []) {
    const message = room.messages.find(item => item.role === 'agent' && item.executionId === job.id &&
      item.id === job.requestId && item.taskId === job.taskId);
    if (!message) continue;
    const participant = room.participants.find(item => item.id === message.authorId);
    if (!participant || participant.deviceId !== job.deviceId || participant.projectId !== job.projectId || participant.agent !== job.agent) return;
    return { room, message, job };
  }
}

function acceptingDelivery({ room, message }: { room: GroupChatRoom; message: GroupChatMessage }) {
  return room.round?.id === message.roundId && room.round.kind === 'task' && room.round.status === 'running'
    && message.status !== 'stopped';
}

const ignoredDelivery = { commit(_data: TaskCenterData) {}, async cleanup() {} };

// Stage outside the synchronous task-center transaction. Call commit immediately
// after recordExecution and cleanup in finally, even when a notification throws.
export async function stageChatDelivery({ database, tenantId, attachmentRoot, executionId, files, deliveryError }: ChatDeliveryOptions) {
  const read = () => database.readTaskCenter(tenantId);
  const target = deliveryTarget(read(), executionId);
  if (!target) return ignoredDelivery;
  let decoded: Uploads = [];
  let issue = deliveryError?.trim().slice(0, 1000) || undefined;
  try {
    const uploads = decodeAttachments(files);
    if (uploads.some(file => file.name.startsWith('.') || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(file.name))) throw httpError(400, '回传文件名称无效');
    decoded = uploads;
  }
  catch (error) { issue = error instanceof Error ? error.message : 'Agent 回传文件无效'; }

  // Failed uploads have no file metadata. Remember only a digest of the
  // submitted receipt, so a lost acknowledgement can still be retried.
  function fingerprint() {
    const entries = Array.isArray(files) ? files.map(file => [file?.name, file?.data]) : files;
    return createHash('sha256').update(JSON.stringify([entries, deliveryError])).digest('hex');
  }
  function replay(message: GroupChatMessage) {
    // An empty array records a successful receipt with no files.
    if (message.attachments === undefined) return false;
    const matches = message.deliveryFingerprint ? message.deliveryFingerprint === fingerprint()
      : sameChatFiles(message.attachments, decoded) && message.deliveryError === issue;
    if (!matches && (files !== undefined || deliveryError !== undefined)) throw httpError(409, '本次执行已回传不同的文件或结果');
    return true;
  }
  if (replay(target.message) || !acceptingDelivery(target) ||
      !['queued', 'launching', 'running', 'waiting'].includes(target.job.status)) return ignoredDelivery;
  const deliveryId = randomUUID();
  let saved: Awaited<ReturnType<typeof saveChatFiles>> | undefined;
  if (decoded.length) {
    try { saved = await saveChatFiles(attachmentRoot, target.room.id, target.message.id, decoded, deliveryId); }
    catch (error) { issue = error instanceof Error ? error.message : '保存 Agent 回传文件失败'; }
  }
  return {
    commit(data: TaskCenterData) {
      const current = deliveryTarget(data, executionId);
      if (!current || current.job.status !== 'completed' || current.room.id !== target.room.id || current.message.id !== target.message.id ||
          current.job.taskId !== target.job.taskId || replay(current.message) || !acceptingDelivery(current)) return;
      current.message.attachments = saved?.attachments || [];
      if (issue) {
        current.message.deliveryError = issue;
        current.message.deliveryFingerprint = fingerprint();
      }
      current.room.revision++; current.room.updatedAt = new Date().toISOString();
    },
    async cleanup() {
      if (!saved) return;
      const room = read().groupChatRooms?.find(item => item.id === target.room.id);
      const receipt = room?.messages.find(item => item.id === target.message.id);
      if (receipt?.attachments?.[0]?.id !== deliveryId) await saved.discard();
    }
  };
}
