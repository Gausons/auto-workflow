import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '../api/client.js';
import { encodeFile } from '../components/fileAttachments.js';

export const chatsPath = '/api/workspaces/chats';
export const chatsKey = (workspaceId: string) => ['group-chats', workspaceId];

// Self-hosted HTTP can lack both randomUUID and the Clipboard API.
export function chatRequestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (byte, index) => ([4, 6, 8, 10].includes(index) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('');
}

export function useChatWrite<T = { id: string }>(workspaceId: string, path: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ files, ...body }: Record<string, unknown> & { files?: File[] }) => {
      if (files?.length) body.attachments = await Promise.all(files.map(encodeFile));
      return apiRequest<T>(path, { method: 'POST', body: JSON.stringify(body) });
    },
    retry: false,
    gcTime: 0,
    onSettled: () => {
      const refresh = client.invalidateQueries({ queryKey: chatsKey(workspaceId) });
      // Copy and open a newly created room immediately, without waiting on the old room.
      if (path !== chatsPath) return refresh;
    },
  });
}
