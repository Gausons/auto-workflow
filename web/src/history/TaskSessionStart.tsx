import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { canConfirmRelease, isExecutionUnresolved } from '../../../shared/executionState.js';
import { taskContent } from '../../../shared/taskContent.js';
import type { AgentProject, TaskCenterData } from '../../../shared/taskTypes.js';
import { ApiError, apiRequest } from '../api/client.js';
import { SafeMarkdown } from '../components/SafeMarkdown.js';
import speechStyles from '../components/SpeechInput.module.css';
import { ExecutionTargetPicker } from '../tasks/ExecutionTargetPicker.js';
import { ModelEffortMenu } from '../tasks/ModelEffortMenu.js';
import { TaskDirectoryMenu, useTaskDirectoryPicker } from '../tasks/TaskDirectoryMenu.js';

interface Targets { projects: AgentProject[]; localError?: string | null }

export function TaskSessionStart({ taskId, data, canExecute }: { taskId: string; data: TaskCenterData; canExecute: boolean }) {
  const client = useQueryClient();
  const task = data.tasks.find(item => item.id === taskId);
  const busy = data.executions.find(job => job.taskId === taskId && isExecutionUnresolved(job));
  const canStart = canExecute && !!task && !task.collaborationId && !task.sessionIds.length && !busy && !['running', 'completed'].includes(task.status);
  const targets = useQuery({
    queryKey: ['task-center', 'targets'],
    queryFn: ({ signal }) => apiRequest<Targets>('/api/task-center/codex', { signal }),
    enabled: canStart, retry: false
  });
  const [target, setTarget] = useState<AgentProject>();
  const [cwd, setCwd] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [instruction, setInstruction] = useState('');
  const [directoryError, setDirectoryError] = useState('');
  const projects = targets.data?.projects || [];
  const project = target && projects.find(item => item.id === target.id && item.deviceId === target.deviceId);
  useEffect(() => {
    if (!target && targets.data?.projects[0]) setTarget(targets.data.projects[0]);
  }, [targets.data, target]);
  function selectProject(value: AgentProject) {
    setTarget(value); setCwd(''); setModel(''); setEffort(''); setDirectoryError('');
  }
  const { picking, chooseDirectory } = useTaskDirectoryPicker(project, setCwd, setDirectoryError);
  const openTask = () => window.dispatchEvent(new CustomEvent('bugflow:open-task', { detail: { taskId } }));
  // Direct execution has no idempotency key. Never retry an uncertain submission.
  const submitting = useRef(false);
  const start = useMutation({
    retry: false,
    mutationFn: (body: string) => apiRequest('/api/task-center/execute', { method: 'POST', body }),
    onSettled: () => { void client.invalidateQueries({ queryKey: ['task-center', 'snapshot'] }); }
  });
  const uncertain = start.isError && (!(start.error instanceof ApiError) || start.error.status >= 500);
  const blocked = picking || start.isPending || start.isSuccess || uncertain;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!task || !canStart || blocked || submitting.current || !project || targets.isError) return;
    submitting.current = true;
    start.mutate(JSON.stringify({ taskId, revision: task.revision, deviceId: project.deviceId, projectId: project.id,
      cwd: cwd.trim(), model, reasoningEffort: effort, instruction: instruction.trim() }), {
      onSuccess: openTask,
      onError: () => { submitting.current = false; }
    });
  }
  if (!task) return <div className="history-detail" role="alert">当前空间中未找到该任务。</div>;
  return <div className="history-detail">
    <header className="history-chat-header"><h2>{task.title}</h2><button type="button" className="button secondary" onClick={openTask}>返回任务</button></header>
    <div className="history-chat-scroll"><div className="history-chat-content">
      <SafeMarkdown content={taskContent(task)} />
      {!canStart && <p className="history-warning" role="status">{busy && canConfirmRelease(busy) ? '连接释放失败，请返回任务，由管理员核对原设备上的连接。' : task.sessionIds.length ? '无法在此发起首轮执行，请返回任务核对关联会话。' : !canExecute ? '当前账号没有执行权限。' : '任务状态已变化，请返回任务查看。'}</p>}
    </div></div>
    {canStart && <section className="history-composer" aria-label="会话输入框" aria-busy={start.isPending}>
      <div className="conversation-switch tc-create-shell">
        <div className="tc-create-context" aria-label="任务运行环境">
          {targets.isPending ? <span role="status">正在读取执行位置…</span> : targets.isError || !projects.length
            ? <p role="alert">{targets.error?.message || targets.data?.localError || '暂无执行位置，请先连接设备。'} <button type="button" onClick={() => void targets.refetch()}>重试</button></p>
            : <>
              {project && <TaskDirectoryMenu project={project} cwd={cwd} disabled={blocked} onChange={setCwd} onSelect={setCwd} onPick={chooseDirectory} />}
              <ExecutionTargetPicker projects={projects} project={project} disabled={blocked} onSelect={selectProject} />
            </>}
        </div>
        <form className="conversation-composer" onSubmit={submit}>
          <textarea aria-label="补充指令" placeholder="补充指令，或直接发送上方任务…" rows={3} maxLength={12000} value={instruction} disabled={blocked}
            onChange={event => setInstruction(event.target.value)} onKeyDown={event => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                event.preventDefault(); event.currentTarget.form?.requestSubmit();
              }
            }} />
          <div className="history-compose-footer">
            <span className="history-meta">⌘ / Ctrl + Enter</span>
            <div className={`tc-create-send ${speechStyles.toolbar}`}>
              {project && <ModelEffortMenu project={project} model={model} effort={effort} disabled={blocked} onModelChange={setModel} onEffortChange={setEffort} />}
              <button type="submit" className={speechStyles.composerSend} aria-label="发送消息" title="发送任务" disabled={blocked || !project || targets.isError}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20V4m-8 8 8-8 8 8" /></svg>
              </button>
            </div>
          </div>
        </form>
      </div>
      {directoryError && <p role="alert">{directoryError}</p>}
      {start.isError && <p role="alert">{start.error.message}{uncertain && '。提交结果待核对，请返回任务查看执行记录，避免重复发送。'}</p>}
    </section>}
  </div>;
}
