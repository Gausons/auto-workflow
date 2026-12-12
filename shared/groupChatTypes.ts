export interface GroupChatParticipant {
  id: string;
  name: string;
  responsibility: string;
  agent: string;
  deviceId: string;
  projectId: string;
  cwd: string;
  directoryRequestId?: string;
  addedBy?: string;
  addRequestId?: string;
  addFingerprint?: string;
}
export interface GroupChatAttachment {
  id: string;
  sourceId?: string;
  name: string;
  size: number;
  sha256: string;
}
export interface GroupChatMessage {
  id: string;
  roundId: string;
  role: 'user' | 'agent';
  authorId: string;
  authorName: string;
  text: string;
  /** Human-selected participants and the fixed allowlist for this round only. */
  participantIds?: string[];
  agentMentionIds?: string[];
  /** The Agent message that asked this participant to join the round. */
  replyToId?: string;
  mentionNote?: string;
  attachments?: GroupChatAttachment[];
  deliveryError?: string;
  deliveryFingerprint?: string;
  createdAt: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'unknown' | 'stopped';
  executionId?: string;
  taskId?: string;
  detail?: string;
}
export interface GroupChatRoom {
  id: string;
  name: string;
  revision: number;
  createRequestId: string;
  createFingerprint: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  participants: GroupChatParticipant[];
  messages: GroupChatMessage[];
  round?: { id: string; actorId: string; kind?: 'task'; status: 'running' | 'completed' | 'blocked' | 'stopped' };
}
