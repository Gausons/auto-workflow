import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { AgentProject } from '../../../shared/taskTypes.js';
import { apiRequest } from '../api/client.js';
import { DismissibleDetails } from '../components/DismissibleDetails.js';
import { runDirectoryName } from './agentRunConfig.js';
import { waitForRemoteRequest } from './remoteRequest.js';

interface DirectoryResult { status: 'pending' | 'selecting' | 'completed' | 'cancelled' | 'failed'; requestId: string; cwd?: string; message?: string }

async function pickDirectory(client: QueryClient, project: AgentProject, signal: AbortSignal) {
  const response = await apiRequest<DirectoryResult>('/api/task-center/directory-picker', {
    method: 'POST', body: JSON.stringify({ deviceId: project.deviceId, projectId: project.id }), signal
  });
  const result = await waitForRemoteRequest(client, 'directoryRequests', response.requestId, response,
    () => apiRequest<DirectoryResult>(`/api/task-center/directory-picker?requestId=${encodeURIComponent(response.requestId)}`, { signal }), 300_000, signal);
  if (result.status === 'completed') return result.cwd || '';
  if (result.status === 'cancelled') throw new Error('已取消选择目录');
  throw new Error(result.message || '无法选择目录');
}

export function useTaskDirectoryPicker(project: AgentProject | undefined, selectDirectory: (path: string) => void, setError: (message: string) => void) {
  const queryClient = useQueryClient();
  const [picking, setPicking] = useState(false);
  const actions = useRef<AbortController | null>(null);
  useEffect(() => () => actions.current?.abort(), []);
  async function chooseDirectory() {
    if (!project || actions.current) return;
    actions.current = new AbortController();
    setPicking(true); setError('');
    try { selectDirectory(await pickDirectory(queryClient, project, actions.current.signal)); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { actions.current = null; setPicking(false); }
  }
  return { picking, chooseDirectory };
}

export function TaskDirectoryMenu({ project, cwd, disabled, onChange, onSelect, onPick }: {
  project: AgentProject; cwd: string; disabled: boolean; onChange(value: string): void; onSelect(value: string): void; onPick(): void;
}) {
  return <DismissibleDetails className="tc-config-menu tc-directory-menu" name="create-config"><summary aria-label={`工作目录：${cwd || project.cwd || '默认目录'}`}>▱ <span>{runDirectoryName(cwd || project.cwd || '')}</span><span className="tc-config-chevron" aria-hidden="true">⌄</span></summary><div className="tc-config-panel">
    <label className="tc-create-setting">工作目录<input aria-label="工作目录" value={cwd} onChange={event => onChange(event.target.value)} placeholder={project.cwd || '输入工作目录'} maxLength={2000} disabled={disabled} /></label>
    <div className="tc-actions"><button className="button secondary" type="button" disabled={disabled} onClick={onPick}>选择目录</button><button className="button ghost" type="button" disabled={disabled} onClick={() => onSelect('')}>使用默认目录</button></div>
    {!!project.commonDirectories?.length && <><p className="tc-create-hint">常用目录</p><div className="tc-directory-options">{project.commonDirectories.slice(0, 4).map(path => <button key={path} type="button" title={path} aria-label={path} aria-pressed={path === cwd} disabled={disabled} onClick={() => onSelect(path)}>▱ <span>{runDirectoryName(path)}<small>{path}</small></span></button>)}</div></>}
  </div></DismissibleDetails>;
}
