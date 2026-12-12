import { useMutation } from '@tanstack/react-query';
import type { GroupChatAttachment } from '../../../shared/groupChatTypes.js';
import { apiRequest } from '../api/client.js';
import { chatsPath } from './groupChatApi.js';
import styles from './ChatAttachments.module.css';

function fileSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function FileSummary({ file }: { file: { name: string; size: number } }) {
  return <>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
      <path d="M14 2H5v20h14V7l-5-5ZM14 2v5h5M8 12h8M8 16h6" />
    </svg>
    <bdi className={styles.name} title={file.name}>{file.name}</bdi>
    <span className={styles.size}>{fileSize(file.size)}</span>
  </>;
}

async function downloadFile(roomId: string, file: GroupChatAttachment) {
  const { name, data } = await apiRequest<{ name: string; data: string }>(
    `${chatsPath}/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(file.id)}`
  );
  if (name !== file.name || typeof data !== 'string') throw new Error('附件信息不匹配，请刷新后重试');
  const content = atob(data);
  if (content.length !== file.size) throw new Error('附件内容不完整，请重试');
  const bytes = new Uint8Array(content.length);
  for (let index = 0; index < content.length; index++) bytes[index] = content.charCodeAt(index);
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  link.href = url;
  link.download = name.replace(/[\\/\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '_');
  try { link.click(); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

function DownloadAttachment({ roomId, file }: { roomId: string; file: GroupChatAttachment }) {
  const download = useMutation({ mutationFn: () => downloadFile(roomId, file), retry: false });
  return <li>
    <button className={styles.card} type="button" aria-label={`下载 ${file.name}`} disabled={download.isPending} onClick={() => download.mutate()}>
      <FileSummary file={file} />
      {download.isPending ? '…' : <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
      </svg>}
    </button>
    {download.error && <span className={styles.error} role="alert">{download.error.message}</span>}
  </li>;
}

export function ChatAttachments({ roomId, files }: { roomId: string; files: GroupChatAttachment[] }) {
  if (!files.length) return null;
  return <ul className={styles.files} aria-label="消息附件">
    {files.map(file => <DownloadAttachment key={file.id} roomId={roomId} file={file} />)}
  </ul>;
}

export function PendingChatAttachments({ files, disabled, onRemove }: {
  files: File[]; disabled: boolean; onRemove(index: number): void;
}) {
  if (!files.length) return null;
  return <ul className={`${styles.files} ${styles.pending}`} aria-label="待发送附件">
    {files.map((file, index) => <li key={`${file.name}:${index}`} className={styles.card}>
      <FileSummary file={file} />
      <button type="button" aria-label={`移除 ${file.name}`} disabled={disabled} onClick={() => onRemove(index)}>×</button>
    </li>)}
  </ul>;
}
