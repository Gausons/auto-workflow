import { memo, useLayoutEffect, useRef, useState } from 'react';
import { agentAuthenticationMessage } from '../../../shared/agentAuthentication.js';
import { agentDisplayName } from '../../../shared/agentLabels.js';
import type { GroupChatMessage, GroupChatRoom } from '../../../shared/groupChatTypes.js';
import { SafeMarkdown } from '../components/SafeMarkdown.js';
import { ChatAttachments, type ChatFileReferences } from './ChatAttachments.js';
import styles from './GroupChatPanel.module.css';

const messageLabels: Record<GroupChatMessage['status'], string> = {
  pending: '等待执行', running: '执行中', completed: '已完成', failed: '执行失败', unknown: '结果待核对', stopped: '已停止'
};

function Message({ message, room, userId, references }: {
  message: GroupChatMessage; room: GroupChatRoom; userId?: string; references?: ChatFileReferences;
}) {
  const agent = message.role === 'agent' ? room.participants.find(item => item.id === message.authorId)?.agent : undefined;
  const source = message.replyToId && room.messages.find(item =>
    item.id === message.replyToId && item.roundId === message.roundId && item.role === 'agent');
  const own = message.role === 'user' && message.authorId === userId;
  return <article className={styles.message} data-role={message.role} data-own={own}>
    <div className={styles.meta}>
      <strong>{agentDisplayName(agent, message.authorName)}</strong>
      {message.role === 'agent' && <span>{messageLabels[message.status]}</span>}
      {message.executionId && <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('bugflow:open-task', { detail: { taskId: message.taskId } }))}>查看执行</button>}
    </div>
    {source && <div className={styles.origin} role="note" aria-label="协作来源">
      由 @{source.authorName} 发起{!!source.attachments?.length && <> · 随附交付文件 {source.attachments.map(file => file.name).join('、')}</>}
    </div>}
    {message.text && (message.role === 'agent' ? <SafeMarkdown className={styles.markdown} content={message.text} /> : <p>{message.text}</p>)}
    {!!message.attachments?.length && <ChatAttachments roomId={room.id} files={message.attachments}
      agentId={message.role === 'agent' ? message.authorId : undefined} references={references} />}
    {message.deliveryError && <small><strong>文件回传</strong> {message.deliveryError}</small>}
    {message.mentionNote && <small role="note" aria-label="协作提示"><strong>协作提示</strong> {message.mentionNote}</small>}
    {message.detail && message.status !== 'completed' && <small>{agentAuthenticationMessage(message.detail, agent)}</small>}
  </article>;
}

// Treat a streaming reply as one message. When it grows past the viewport,
// pause at its beginning once, then let the reader choose when to follow again.
export const GroupChatLog = memo(function GroupChatLog({ room, userId, references, hidden, copied, onCopy }: {
  room: GroupChatRoom; userId?: string; references?: ChatFileReferences; hidden: boolean; copied: boolean; onCopy(): void;
}) {
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const pausedAt = useRef('');
  const latestOwn = useRef('');
  const [showJump, setShowJump] = useState(false);
  function updateScrollState(element: HTMLDivElement) {
    follow.current = element.scrollHeight - element.clientHeight - element.scrollTop <= 3;
    setShowJump(!follow.current);
  }
  function jump() {
    const element = log.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    updateScrollState(element);
  }
  useLayoutEffect(() => {
    const element = log.current;
    if (!element || hidden) return;
    const own = room.messages.findLast(item => item.role === 'user' && item.authorId === userId);
    if (own && own.id !== latestOwn.current) follow.current = true;
    latestOwn.current = own?.id || '';
    // Later Agents already have pending placeholders while an earlier one replies.
    const index = room.messages.findLastIndex(item => item.role === 'user' || item.text || item.attachments?.length || item.deliveryError || item.mentionNote);
    const last = room.messages[index];
    const align = () => {
      if (!element.clientHeight) return;
      if (!follow.current) return updateScrollState(element);
      const article = element.children[index];
      if (last?.role === 'agent' && pausedAt.current !== last.id && article instanceof HTMLElement &&
          article.offsetHeight > element.clientHeight - 24) {
        element.scrollTop = Math.max(0, article.offsetTop - 12);
        pausedAt.current = last.id;
      } else {
        element.scrollTop = element.scrollHeight;
      }
      updateScrollState(element);
    };
    align();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(align);
    observer.observe(element);
    return () => observer.disconnect();
  }, [room.messages, userId, hidden]);
  return <>
    <header className={styles.header}>
      <h2 title={room.name}>{room.name}</h2>
      {showJump && !hidden && <button type="button" className={styles.jump} onClick={jump}><span aria-hidden="true">↓</span>回到底部</button>}
      <button type="button" onClick={onCopy} aria-label="复制链接">
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M10 13a5 5 0 0 0 7.5.5l4-4a5 5 0 0 0-7-7L12 5M14 11a5 5 0 0 0-7.5-.5l-4 4a5 5 0 0 0 7 7L12 19" /></svg>
        <span aria-live="polite">{copied ? '链接已复制' : '复制链接'}</span>
      </button>
    </header>
    <div ref={log} hidden={hidden} className={styles.messages} role="log" aria-label="聊天记录" aria-live="polite"
      onScroll={event => updateScrollState(event.currentTarget)}>
      {room.messages.length ? room.messages.map(message => <Message key={message.id} message={message} room={room} userId={userId} references={references} />)
        : <p className={styles.empty}>{references ? '和团队聊聊，或 @Agent 执行任务。' : '还没有消息'}</p>}
    </div>
  </>;
});
