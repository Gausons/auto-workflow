import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { agentDisplayName } from '../../../shared/agentLabels.js';
import type { GroupChatParticipant, GroupChatRoom } from '../../../shared/groupChatTypes.js';
import type { AgentProject } from '../../../shared/taskTypes.js';
import { apiRequest } from '../api/client.js';
import { runProjectName } from '../tasks/agentRunConfig.js';
import { waitForRemoteRequest } from '../tasks/remoteRequest.js';
import { chatRequestId, chatsPath, useChatWrite } from './groupChatApi.js';
import styles from './GroupChatPanel.module.css';

interface DirectoryResult { status: string; requestId?: string; cwd?: string; message?: string }
const targetKey = (project: AgentProject) => JSON.stringify([project.deviceId || 'local', project.id]);

function suggestedName(project: AgentProject, participants: GroupChatParticipant[]) {
  const base = agentDisplayName(project.agent || 'codex').slice(0, 36);
  let name = base, index = 1;
  while (participants.some(item => item.name === name)) name = `${base} ${++index}`;
  return name;
}

export function GroupChatAgentForm({ workspaceId, room, onClose }: {
  workspaceId: string; room: GroupChatRoom; onClose(participant?: GroupChatParticipant): void;
}) {
  const client = useQueryClient();
  const targets = useQuery({
    queryKey: ['group-chat-targets', workspaceId],
    queryFn: ({ signal }) => apiRequest<{ projects: AgentProject[]; localError?: string }>('/api/task-center/codex', { signal }),
    refetchInterval: 15_000
  });
  const add = useChatWrite<{ participant: GroupChatParticipant }>(workspaceId, `${chatsPath}/${room.id}/participants`);
  const requestId = useRef('');
  const [target, setTarget] = useState('');
  const [name, setName] = useState('');
  const [responsibility, setResponsibility] = useState('');
  const [directory, setDirectory] = useState({ cwd: '', directoryRequestId: '' });
  const [directoryStatus, setDirectoryStatus] = useState('');
  const [picking, setPicking] = useState(false);
  const picker = useRef<AbortController | null>(null);
  useEffect(() => () => picker.current?.abort(), []);
  const project = targets.data?.projects.find(item => targetKey(item) === target);
  const busy = add.isPending || picking;
  function edit() { requestId.current = ''; add.reset(); }
  function changeDirectory(cwd: string, directoryRequestId = '') {
    edit(); setDirectory({ cwd, directoryRequestId }); setDirectoryStatus('');
  }
  function changeTarget(key: string) {
    const next = targets.data?.projects.find(item => targetKey(item) === key);
    if (!name || (project && name === suggestedName(project, room.participants))) setName(next ? suggestedName(next, room.participants) : '');
    setTarget(key); changeDirectory(next?.cwd || '');
  }
  async function chooseDirectory() {
    if (!project || picker.current || busy) return;
    const controller = new AbortController(); picker.current = controller;
    setPicking(true); setDirectoryStatus('请在目标设备选择并确认工作目录。');
    try {
      const { signal } = controller;
      const response = await apiRequest<DirectoryResult>('/api/task-center/directory-picker', { method: 'POST', body: JSON.stringify({ deviceId: project.deviceId || 'local', projectId: project.id }), signal });
      if (['pending', 'selecting'].includes(response.status) && !response.requestId) throw new Error('目录选择结果不完整，请重新选择');
      const result = await waitForRemoteRequest(client, 'directoryRequests', response.requestId || '', response,
        () => apiRequest<DirectoryResult>(`/api/task-center/directory-picker?requestId=${encodeURIComponent(response.requestId || '')}`, { signal }), 300_000, signal);
      if (signal.aborted) return;
      if (result.status === 'cancelled') throw new Error('已取消选择目录');
      if (result.status !== 'completed') throw new Error(result.message || '无法选择目录');
      if (!result.cwd || (project.deviceId && project.deviceId !== 'local' && !response.requestId)) throw new Error('目录选择结果不完整，请重新选择');
      changeDirectory(result.cwd, response.requestId);
    } catch (error) {
      if (!controller.signal.aborted) setDirectoryStatus(error instanceof Error ? error.message : '无法选择目录');
    } finally {
      picker.current = null;
      if (!controller.signal.aborted) setPicking(false);
    }
  }
  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!project || project.online === false || busy) return;
    const participant = {
      name: name.trim(), responsibility: responsibility.trim(), deviceId: project.deviceId || 'local', projectId: project.id,
      cwd: directory.cwd.trim(), ...(directory.directoryRequestId && { directoryRequestId: directory.directoryRequestId })
    };
    requestId.current ||= chatRequestId();
    add.mutate({ requestId: requestId.current, revision: room.revision, participant }, { onSuccess: result => onClose(result.participant) });
  }
  return <form className={styles.agentForm} onSubmit={submit} aria-label="添加 Agent">
    <h3>添加 Agent</h3>
    {targets.isPending ? <p role="status">正在加载可用 Agent…</p> : targets.isError ? <p role="alert">Agent 加载失败 <button type="button" onClick={() => void targets.refetch()}>重试</button></p> : <>
      {targets.data.localError && <p role="alert">本机 Agent 不可用，{targets.data.localError}</p>}
      {!targets.data.projects.some(item => item.online !== false) && <p>还没有可用 Agent，请先在设备页面连接团队设备并配置 Agent。</p>}
      <label>执行目标<select required value={target} disabled={busy} onChange={event => changeTarget(event.target.value)}>
        <option value="">选择设备与 Agent</option>
        {targets.data.projects.map(item => <option key={targetKey(item)} value={targetKey(item)} disabled={item.online === false}>{item.deviceName || '工作台所在设备'} · {agentDisplayName(item.agent || 'codex')} · {runProjectName(item)}{item.online === false ? '（离线）' : ''}</option>)}
      </select></label>
      {project && <>
        <label>显示名称<input required maxLength={40} value={name} disabled={busy} onChange={event => { edit(); setName(event.target.value); }} /></label>
        <label>工作目录<input required maxLength={2000} value={directory.cwd} disabled={busy} onChange={event => changeDirectory(event.target.value)} /></label>
        <div className={styles.actions}>
          <button type="button" disabled={busy} onClick={() => void chooseDirectory()}>选择目录</button>
          <button type="button" disabled={busy} onClick={() => changeDirectory(project.cwd)}>使用默认目录</button>
        </div>
        {directoryStatus && <span role="status">{directoryStatus}</span>}
        <label>职责（可选）<input maxLength={1000} value={responsibility} disabled={busy} onChange={event => { edit(); setResponsibility(event.target.value); }} placeholder="例如，检查权限与隔离" /></label>
      </>}
    </>}
    {add.error && <p className={styles.error} role="alert">{add.error.message}</p>}
    <div className={styles.actions}>
      <button className={styles.primary} disabled={busy || !project || project.online === false || !name.trim() || !directory.cwd.trim()}>加入聊天室</button>
      <button type="button" disabled={add.isPending} onClick={() => onClose()}>取消</button>
    </div>
  </form>;
}
