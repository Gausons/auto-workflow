import { apiRequest, ApiError } from '../api/client.js';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { waitForRemoteRequest } from './remoteRequest.js';
import type { AgentProject, GitBranchState, GitRequest } from '../../../shared/taskTypes.js';

interface GitReadScope { id: string; sequence: number }

export function useGitBranchQuery(project: AgentProject, cwd: string, enabled: boolean, menuOpen: boolean, mutating: boolean) {
  const scope = useRef<GitReadScope>({ id: '', sequence: 0 });
  const branchKey = ['task-center', 'git', project.deviceId || '', project.id, project.cwd, cwd || project.cwd] as const;
  const selection = JSON.stringify(branchKey);
  const menuRead = useRef<{ selection: string; waiting: boolean } | null>(null);
  const branchQuery = useQuery({
    queryKey: branchKey, staleTime: 15_000, retry: false, enabled: enabled && !mutating,
    queryFn: ({ client, signal }) => requestGitBranches(client, project, cwd, 'list', undefined, signal, {
      scope: scope.current, refsOnly: menuRead.current?.selection !== selection || menuRead.current.waiting
    })
  });
  const { isFetching, isSuccess, data, refetch } = branchQuery;
  useEffect(() => {
    if (!menuOpen || !enabled) { menuRead.current = null; return; }
    // Join an existing read instead of cancelling it. A legacy connector may
    // already have returned the change count, so only fill in a missing count.
    const opening = menuRead.current?.selection !== selection;
    if (!opening && !menuRead.current?.waiting) return;
    menuRead.current = { selection, waiting: !mutating && isFetching };
    if (mutating || isFetching) return;
    if (opening || (isSuccess && data?.repository && data.changes === null)) void refetch();
  }, [menuOpen, enabled, selection, mutating, isFetching, isSuccess, data, refetch]);
  return { branchKey, branchQuery };
}

export async function requestGitBranches(client: QueryClient, project: AgentProject, cwd: string, action: 'list' | 'switch' | 'create' = 'list', branch?: string, signal?: AbortSignal, read?: { scope: GitReadScope; refsOnly: boolean }): Promise<GitBranchState> {
  const body = { action, branch, projectId: project.id, deviceId: project.deviceId, cwd, ...(action === 'list' && read?.refsOnly && { refsOnly: true }) };
  if (project.deviceId === 'local') return apiRequest<GitBranchState>('/api/task-center/git', { method: 'POST', body: JSON.stringify(body), signal });
  if (!project.gitBranches) throw new Error('请升级并重启目标设备连接器以启用分支管理');
  if (!project.online) throw new Error('目标设备离线，请连接后再读取分支');
  const key = `bugflow.git:${JSON.stringify(body)}`;
  const requestId = action === 'list' ? crypto.randomUUID() : sessionStorage.getItem(key) || crypto.randomUUID();
  if (action !== 'list') sessionStorage.setItem(key, requestId);
  const scope = read?.scope;
  const ordering = action === 'list' && scope ? { readScope: scope.id ||= crypto.randomUUID(), readSequence: ++scope.sequence } : {};
  let result: GitRequest;
  try {
    result = await apiRequest<GitRequest>('/api/task-center/git', { method: 'POST', body: JSON.stringify({ ...body, requestId, ...ordering }), signal });
  } catch (error) {
    if (error instanceof ApiError && error.status >= 400 && error.status < 500) sessionStorage.removeItem(key);
    throw error;
  }
  const statusPath = `/api/task-center/git?requestId=${encodeURIComponent(requestId)}`;
  result = await waitForRemoteRequest(client, 'gitRequests', requestId, result,
    waitMs => apiRequest<GitRequest>(action === 'list' ? `${statusPath}&waitMs=${waitMs}` : statusPath, { signal }), 135_000, signal, action === 'list');
  sessionStorage.removeItem(key);
  if (result.status !== 'completed' || !result.result) throw new Error(result.message || '远端分支操作失败');
  return result.result;
}
