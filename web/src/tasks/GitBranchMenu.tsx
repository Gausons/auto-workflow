import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { AgentProject } from '../../../shared/taskTypes.js';
import { DismissibleDetails } from '../components/DismissibleDetails.js';
import { requestGitBranches, useGitBranchQuery } from './gitBranches.js';

interface Props {
  project: AgentProject;
  cwd: string;
  branchCwd: string;
  disabled: boolean;
  mutating: boolean;
  setMutating(value: boolean): void;
}

export function GitBranchMenu({ project, cwd, branchCwd, disabled, mutating, setMutating }: Props) {
  const [open, setOpen] = useState(false);
  const [actionError, setActionError] = useState('');
  const [search, setSearch] = useState('');
  const [newBranch, setNewBranch] = useState('');
  const client = useQueryClient();
  const actions = useRef(new AbortController());
  useEffect(() => { actions.current = new AbortController(); return () => actions.current.abort(); }, []);
  useEffect(() => { setActionError(''); setSearch(''); }, [project.deviceId, project.id, cwd]);
  const offline = project.online === false;
  const directoryPending = cwd.trim() !== branchCwd;
  const { branchKey, branchQuery } = useGitBranchQuery(project, branchCwd, !offline && !directoryPending, open, mutating);
  const branch = directoryPending ? undefined : branchQuery.data;
  const busy = directoryPending || (!branch && branchQuery.isFetching) || mutating;
  const error = directoryPending ? '' : actionError || branchQuery.error?.message;
  const current = branch?.current || '分离 HEAD';

  async function changeBranch(action: 'switch' | 'create', name: string) {
    if (disabled || busy || offline) return;
    setMutating(true); setActionError('');
    try {
      await client.cancelQueries({ queryKey: branchKey });
      const result = await requestGitBranches(client, project, cwd, action, name, actions.current.signal);
      client.setQueryData(branchKey, result);
      if (action === 'create') setNewBranch('');
    } catch (failure) { setActionError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setMutating(false); }
  }

  return <DismissibleDetails className="tc-config-menu tc-branch-menu" name="create-config" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary aria-label="Git 分支">⑂ <span>{offline ? '设备离线' : branch?.repository ? current : busy ? '读取分支…' : error ? '分支读取失败' : branch ? '非 Git 目录' : 'Git 分支'}</span><span aria-hidden="true">⌄</span></summary>
    {open && <div className="tc-config-panel">
      {offline ? <p className="tc-create-hint">设备连接后可读取和管理分支。</p> : <>
        {error && <p role="alert">{actionError || !branch ? error : `分支刷新失败：${error}；当前显示上次读取结果。`}</p>}
        {!busy && branch && branchQuery.isFetching && <p className="tc-create-hint" role="status">正在刷新分支…</p>}
        {busy ? <p role="status">{mutating ? '正在切换分支…' : '正在读取分支…'}</p> : actionError ? null : branch?.repository ? <>
          <input aria-label="搜索分支" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索分支" />
          <p className="tc-create-hint">当前：{current} · 未提交：{branch.changes === null ? branchQuery.isFetching ? '统计中…' : '未统计' : `${branch.changes} 项`}</p>
          <div className="tc-branch-options">{branch.branches.filter(name => name.toLowerCase().includes(search.toLowerCase())).map(name =>
            <button key={name} type="button" disabled={disabled} aria-pressed={name === branch.current} onClick={() => void changeBranch('switch', name)}>{name}{name === branch.current ? ' ✓' : ''}</button>)}</div>
          <label className="tc-create-setting">新分支<input aria-label="新分支名称" value={newBranch} onChange={event => setNewBranch(event.target.value)} maxLength={200} disabled={disabled} /></label>
          <button type="button" className="button secondary" disabled={disabled || !newBranch.trim()} onClick={() => void changeBranch('create', newBranch.trim())}>创建并切换</button>
        </> : branch && !error ? <p className="tc-create-hint">当前目录不是 Git 仓库。</p> : null}
      </>}
    </div>}
  </DismissibleDetails>;
}
