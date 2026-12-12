import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { GroupChatAttachment, GroupChatMessage, GroupChatRoom } from '../shared/groupChatTypes.js';
import { httpError } from './rbac.js';
import { saveAttachments, type decodeAttachments } from './taskWorkspace.js';

type Uploads = ReturnType<typeof decodeAttachments>;
export type ChatFile = Omit<GroupChatAttachment, 'id'> & { path: string };

export function sameChatFiles(stored: GroupChatAttachment[] = [], files: Uploads) {
  return stored.length === files.length && files.every(({ name, bytes }, i) =>
    name === stored[i].name && bytes.length === stored[i].size && createHash('sha256').update(bytes).digest('hex') === stored[i].sha256);
}

// Both IDs are generated on the server. Never take a storage path from the request.
function directory(root: string, roomId: string, messageId: string) {
  if (![roomId, messageId].every(id => /^[a-f0-9-]{36}$/.test(id))) throw httpError(409, '聊天室附件标识无效');
  return path.join(root, `chat-${roomId}-${messageId}`);
}

export async function saveChatFiles(root: string | undefined, roomId: string, messageId: string, files: Uploads) {
  if (!root) throw httpError(503, '附件存储未配置');
  const target = directory(root, roomId, messageId);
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
    attachments: saved.files.map(({ name, size, sha256 }) => ({ id: randomUUID(), name, size, sha256 })),
    discard: () => discard(target)
  };
}

async function verifiedFile(root: string | undefined, roomId: string, message: GroupChatMessage, index: number) {
  if (!root) throw httpError(503, '附件存储未配置');
  const file = message.attachments?.[index];
  if (!file) throw httpError(404, '聊天室附件不存在');
  try {
    const folder = directory(await realpath(root), roomId, message.id);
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

export async function downloadChatFile(root: string | undefined, room: GroupChatRoom, id: string) {
  for (const message of room.messages) {
    if (message.role !== 'user' || !message.attachments) continue;
    const index = message.attachments.findIndex(file => file.id === id);
    if (index < 0) continue;
    const { bytes, file } = await verifiedFile(root, room.id, message, index);
    return { name: file.name, data: bytes.toString('base64') };
  }
  throw httpError(404, '聊天室附件不存在');
}

export async function chatExecutionFiles(root: string | undefined, room: GroupChatRoom, roundId: string) {
  const message = room.messages.find(item => item.role === 'user' && item.roundId === roundId);
  if (!message?.attachments?.length) return [];
  return Promise.all(message.attachments.map(async (_, index) => (await verifiedFile(root, room.id, message, index)).file));
}
