import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import { agentDisplayName } from '../../../shared/agentLabels.js';
import { hasTaskText, isMentionStart, mentionedParticipants } from '../../../shared/groupChatMentions.js';
import type { GroupChatParticipant, GroupChatRoom } from '../../../shared/groupChatTypes.js';
import { ApiError, apiRequest } from '../api/client.js';
import { attachmentError } from '../components/fileAttachments.js';
import { PendingChatAttachments, type ChatFileReferences, type PendingChatFile } from './ChatAttachments.js';
import { GroupChatLog } from './GroupChatLog.js';
import { GroupChatAgentForm } from './GroupChatAgentForm.js';
import { chatRequestId, chatsKey, chatsPath, useChatWrite } from './groupChatApi.js';
import { chatSearch } from './workspaceApi.js';
import styles from './GroupChatPanel.module.css';

interface PanelProps { workspaceId: string; canExecute: boolean; userId?: string }
interface RoomSummary { id: string; name: string; status: string; participants: GroupChatParticipant[] }
const linkFor = (workspaceId: string, roomId: string) => new URL(`/space?${chatSearch(workspaceId, roomId)}`, location.origin).href;
const targetLabel = (item: GroupChatParticipant) => `${agentDisplayName(item.agent, item.name)} · ${item.deviceId === 'local' ? '本机' : item.deviceId} · ${item.cwd}`;
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id, index) => id === b[index]);

function roomStatus(item: RoomSummary, active?: GroupChatRoom) {
  const status = active ? active.round?.status : item.status;
  if (status === 'running') return '执行中';
  if (status === 'blocked') return '执行已中断';
  const participants = active?.participants || item.participants;
  return participants.length ? `${participants.length} 位 Agent` : '团队聊天';
}

export function GroupChatPanel({ workspaceId, canExecute, userId }: PanelProps) {
  const [params, setParams] = useSearchParams();
  const [copy, setCopy] = useState<{ id: string; ok: boolean }>();
  const createKey = useRef('');
  const create = useChatWrite(workspaceId, chatsPath);
  const rooms = useQuery({
    queryKey: chatsKey(workspaceId), refetchInterval: 3000,
    queryFn: ({ signal }) => apiRequest<{ rooms: RoomSummary[] }>(chatsPath, { signal })
  });
  const roomId = params.get('room') || rooms.data?.rooms.at(-1)?.id || '';
  const validId = /^[a-f0-9-]{36}$/.test(roomId);
  useEffect(() => {
    // A new room created by another member must not replace the active draft.
    if (!params.get('room') && validId && !create.isPending) setParams(chatSearch(workspaceId, roomId), { replace: true });
  }, [params, setParams, workspaceId, roomId, validId, create.isPending]);
  const detail = useQuery({
    queryKey: [...chatsKey(workspaceId), roomId], enabled: validId, refetchInterval: 1500,
    queryFn: ({ signal }) => apiRequest<{ room: GroupChatRoom }>(`${chatsPath}/${roomId}`, { signal })
  });
  // Retain the draft and its request ID on a transient refresh failure. Never
  // display a cached conversation after access was denied or the room vanished.
  const unavailable = detail.error instanceof ApiError && [401, 403, 404].includes(detail.error.status);
  useLayoutEffect(() => {
    window.dispatchEvent(new CustomEvent('bugflow:active-group-chat', { detail: { roomId } }));
    return () => { window.dispatchEvent(new CustomEvent('bugflow:active-group-chat', { detail: { roomId: '' } })); };
  }, [roomId]);
  useEffect(() => {
    if (!copy?.ok) return;
    const timer = setTimeout(() => setCopy(undefined), 3000);
    return () => clearTimeout(timer);
  }, [copy]);
  async function copyRoom(id: string) {
    try {
      await navigator.clipboard.writeText(linkFor(workspaceId, id));
      setCopy({ id, ok: true });
    } catch { setCopy({ id, ok: false }); }
  }
  function selectRoom(id: string) {
    setCopy(undefined);
    setParams(chatSearch(workspaceId, id));
  }
  function createRoom() {
    if (create.isPending) return;
    createKey.current ||= chatRequestId();
    create.mutate({ requestId: createKey.current }, { onSuccess: ({ id }) => {
      createKey.current = '';
      selectRoom(id);
      void copyRoom(id);
    } });
  }
  return <section className={styles.panel} aria-label="群组聊天室">
    <nav className={styles.roomList} aria-label="聊天室列表">
      {canExecute && <button type="button" className={styles.primary} disabled={create.isPending} onClick={createRoom}>
        <span aria-hidden="true">＋</span>{create.isPending ? '创建中…' : '新增聊天室'}
      </button>}
      {create.error && <p role="alert" className={styles.error}>{create.error.message}</p>}
      {rooms.isPending ? <p role="status">正在加载…</p> : rooms.isError ?
        <p role="alert">聊天室加载失败 <button type="button" onClick={() => void rooms.refetch()}>重试</button></p> :
        <div className={styles.rooms}>
          {rooms.data.rooms.slice().reverse().map(item => <button type="button" key={item.id} aria-pressed={roomId === item.id} disabled={create.isPending} onClick={() => selectRoom(item.id)}>
            <strong>{item.name}</strong>
            <small>{roomStatus(item, item.id === roomId ? detail.data?.room : undefined)}</small>
          </button>)}
        </div>}
    </nav>
    <div className={styles.chat}>
      {copy?.id === roomId && !copy.ok && <div className={styles.fallback} role="status">无法自动复制，请手动复制聊天室链接
        <input readOnly aria-label="聊天室链接" value={linkFor(workspaceId, roomId)} onFocus={event => event.target.select()} />
      </div>}
      {!roomId && rooms.isSuccess && <p className={styles.empty}>{canExecute ? '点击「新增聊天室」，和团队开始聊天。' : '团队还没有聊天室。'}</p>}
      {roomId && !validId && <p className={styles.empty} role="alert">聊天室链接无效</p>}
      {validId && detail.isPending && <p role="status" className={styles.empty}>正在加载聊天室…</p>}
      {detail.isError && <p role="alert" className={styles.error}>{detail.error.message} <button type="button" onClick={() => void detail.refetch()}>重试</button></p>}
      {detail.data && !unavailable &&
        <Conversation key={roomId} room={detail.data.room} workspaceId={workspaceId} canExecute={canExecute} userId={userId}
          copied={copy?.id === roomId && copy.ok} onCopy={() => void copyRoom(roomId)} />}
    </div>
  </section>;
}

function Conversation({ room, workspaceId, canExecute, userId, copied, onCopy }: PanelProps & {
  room: GroupChatRoom; copied: boolean; onCopy(): void;
}) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const [intendedIds, setIntendedIds] = useState<string[]>([]);
  const [agentMentionIds, setAgentMentionIds] = useState<string[]>();
  const sendKey = useRef('');
  const input = useRef<HTMLTextAreaElement>(null);
  const nextCaret = useRef<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<PendingChatFile[]>([]);
  const [fileError, setFileError] = useState('');
  const send = useChatWrite(workspaceId, `${chatsPath}/${room.id}/messages`);
  const stop = useChatWrite(workspaceId, `${chatsPath}/${room.id}/stop`);
  const busy = send.isPending || stop.isPending;
  const running = room.round?.status === 'running';
  const unresolved = room.messages.some(message => message.status === 'unknown' || message.status === 'running');
  const mentions = mentionedParticipants(draft, room.participants);
  const unmatched = !mentions.length && isMentionStart(draft, draft.lastIndexOf('@'));
  const changed = !sameIds(intendedIds, mentions.map(item => item.id));
  const blocked = mentions.length > 0 && (running || unresolved || !hasTaskText(draft, room.participants));
  const canSend = !busy && !fileError && (Boolean(draft.trim()) || files.length > 0) && !changed && !blocked;
  useLayoutEffect(() => {
    if (!input.current || nextCaret.current === null) return;
    input.current.focus();
    input.current.setSelectionRange(nextCaret.current, nextCaret.current);
    nextCaret.current = null;
  });
  const resetSend = send.reset;
  const edit = useCallback((value: string, participants = room.participants) => {
    setDraft(value);
    // A participant added while the user is composing must not silently turn plain text into a task.
    const next = mentionedParticipants(value, participants).map(item => item.id);
    setIntendedIds(ids => sameIds(ids, next) ? ids : next);
    setAgentMentionIds(ids => next.length && next.every(id => ids?.includes(id)) ? ids : undefined);
    sendKey.current = '';
    resetSend();
  }, [room.participants, resetSend]);
  function allowMentions(enabled: boolean) {
    // Room refreshes must never extend an existing grant to newly added Agents.
    setAgentMentionIds(enabled ? room.participants.map(item => item.id) : undefined);
    sendKey.current = '';
    resetSend();
  }
  const mention = useCallback((item: GroupChatParticipant, append = false) => {
    const field = input.current;
    if (!field) return;
    const draft = field.value;
    const start = append ? draft.length : field.selectionStart;
    const end = append ? draft.length : field.selectionEnd;
    const before = draft.slice(0, start);
    const at = before.lastIndexOf('@');
    const partial = isMentionStart(before, at) && item.name.toLowerCase().startsWith(before.slice(at + 1).toLowerCase());
    const prefix = partial ? before.slice(0, at) : before && !/\s$/.test(before) ? before + ' ' : before;
    const inserted = `${prefix}@${item.name} `;
    const value = inserted + draft.slice(end);
    if (value.length > 12000) return;
    nextCaret.current = inserted.length;
    edit(value);
  }, [edit]);
  function closeAgentForm(item?: GroupChatParticipant) {
    setAdding(false);
    if (item && isMentionStart(draft, draft.length - 1) && draft.length + item.name.length < 12000) {
      nextCaret.current = draft.length + item.name.length + 1;
      edit(`${draft}${item.name} `, [...room.participants, item]);
    }
  }
  const updateFiles = useCallback((next: PendingChatFile[]) => {
    if (busy) return;
    const error = attachmentError(next);
    setFileError(error);
    if (error) return;
    setFiles(next);
    sendKey.current = '';
    resetSend();
  }, [busy, resetSend]);
  const references = useMemo<ChatFileReferences>(() => ({
    ids: files.flatMap(file => 'id' in file ? [file.id] : []),
    disabled: busy,
    targets: changed ? [] : room.participants.filter(item => !intendedIds.includes(item.id)),
    mention: item => mention(item, true),
    add: file => updateFiles([...files, file])
  }), [files, busy, changed, room.participants, intendedIds, mention, updateFiles]);
  function appendFiles(selected: FileList | null) {
    if (!selected?.length) return;
    // The server delivers new uploads first, followed by the referenced files.
    const index = files.length - references.ids.length;
    updateFiles([...files.slice(0, index), ...Array.from(selected), ...files.slice(index)]);
  }
  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSend) return;
    sendKey.current ||= chatRequestId();
    const uploads = files.filter((file): file is File => !('id' in file));
    send.mutate({
      message: draft, files: uploads, ...(references.ids.length && { attachmentIds: references.ids }),
      ...(agentMentionIds && { agentMentionIds }),
      participantIds: intendedIds, requestId: sendKey.current, revision: room.revision
    }, {
      onSuccess: () => { nextCaret.current = 0; setFiles([]); setFileError(''); edit(''); }
    });
  }
  return <>
    <GroupChatLog room={room} userId={userId} references={canExecute ? references : undefined} hidden={canExecute && adding} copied={copied} onCopy={onCopy} />
    {canExecute && adding ? <GroupChatAgentForm workspaceId={workspaceId} room={room} onClose={closeAgentForm} /> : <>
      {canExecute ? <form className={styles.composer} onSubmit={submit}
        onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
        onDrop={event => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          appendFiles(event.dataTransfer.files);
        }}
        onPaste={event => {
          if (!event.clipboardData.files?.length) return;
          event.preventDefault();
          appendFiles(event.clipboardData.files);
        }}>
        {send.error && <p className={styles.error} role="alert">{send.error.message}</p>}
        {stop.error && <p className={styles.error} role="alert">{stop.error.message}</p>}
        {(running || unresolved) && <div className={styles.execution}>
          <span role="status">{running ? 'Agent 执行中，可继续聊天' : '请先查看执行，核对结果后再发起任务'}</span>
          {running && <button type="button" disabled={busy} onClick={() => stop.mutate({ revision: room.revision, roundId: room.round?.id })}>停止执行</button>}
        </div>}
        <div className={styles.tools}>
          <div className={styles.agents}>
            {room.participants.map(item => <button type="button" key={item.id} title={targetLabel(item)} disabled={busy}
              data-mentioned={mentions.includes(item)} onClick={() => mention(item)}>@{item.name}</button>)}
            {room.participants.length < 6 && <button type="button" disabled={busy} onClick={() => setAdding(true)}><span aria-hidden="true">＋</span>添加 Agent</button>}
          </div>
          <input ref={fileInput} hidden type="file" multiple aria-label="聊天附件" disabled={busy}
            onChange={event => { appendFiles(event.currentTarget.files); event.currentTarget.value = ''; }} />
          <button type="button" className={styles.attach} aria-label="添加文件" title="可拖放或粘贴，最多 10 个文件，单个不超过 5 MB，合计不超过 10 MB"
            disabled={busy} onClick={() => fileInput.current?.click()}>
            <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="m21 11-9 9a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 1 1-2.8-2.8L15 6" />
            </svg>
            <span>添加文件</span>
          </button>
        </div>
        {fileError && <div role="alert" className={`${styles.error} ${styles.fileError}`}>
          本次选择的文件未添加。{fileError}
          <button type="button" onClick={() => setFileError('')}>知道了</button>
        </div>}
        <PendingChatAttachments files={files} disabled={busy} onRemove={index => updateFiles(files.filter((_, at) => at !== index))} />
        {changed ? <p role="alert" className={styles.error}>聊天室的 Agent 已变化，请重新编辑消息，核对执行目标。</p> :
          unmatched ? <p className={styles.targets} role="status">{room.participants.length ? '未匹配到 Agent。点击上方名称可补全，否则只发送消息。' : '添加 Agent 后即可 @ 它执行任务，当前只发送消息。'}</p> :
          mentions.length > 0 && <div className={styles.targets} role="status">
            {blocked ? (running || unresolved ? '当前任务尚未结束，暂时无法发起新任务。' : '请在 @Agent 后输入任务内容。') :
              <>将执行任务 {mentions.map(targetLabel).join(' → ')}</>}
          </div>}
        {!changed && mentions.length > 0 && room.participants.length > 1 && <div className={styles.collaboration}>
          <label><input type="checkbox" checked={!!agentMentionIds} disabled={busy}
            onChange={event => allowMentions(event.target.checked)} />允许 Agent 互相 @</label>
          <span>仅本轮</span>
          {agentMentionIds && <div role="note" aria-label="本轮协作范围" className={styles.scope}>
            {room.participants.filter(item => agentMentionIds.includes(item.id)).map(item =>
              <span key={item.id} title={targetLabel(item)}>@{item.name} </span>)}
            可在回复末行 @ 另一位 Agent 执行任务，共享原消息附件和发起方本次的交付文件。最多 6 次，同方向限 1 次。
          </div>}
        </div>}
        <div className={styles.input}>
          <textarea ref={input} aria-label="聊天消息" required={!files.length} rows={2} maxLength={12000} value={draft} disabled={send.isPending}
            onChange={event => edit(event.target.value)} placeholder="发消息，或 @Agent 执行任务"
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              event.preventDefault();
              if (canSend) event.currentTarget.form?.requestSubmit();
            }} />
          <button className={styles.primary} disabled={!canSend}>发送</button>
        </div>
      </form> : <p className={styles.readOnly}>你当前是只读成员，可以查看聊天记录。</p>}
    </>}
  </>;
}
