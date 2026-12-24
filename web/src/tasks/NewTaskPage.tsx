import brandMark from '../styles/brand.svg?inline';
import addStyles from './ComposerAddMenu.module.css';
import { ComposerAddMenu } from './ComposerAddMenu.js';
import { taskDraftContent } from './taskDraft.js';
import speechStyles from '../components/SpeechInput.module.css';
import { SpeechInput } from '../components/SpeechInput.js';
import { attachmentError, encodeFile } from '../components/fileAttachments.js';
import { PageHeading } from '../components/PageHeading.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import { ApiError, apiRequest, hasSessionToken } from '../api/client.js';
import { useBrowserPreference } from '../api/browserPreference.js';
import { defaultNewTaskPreference, parseNewTaskPreference } from './newTaskPreference.js';
import { TaskDirectoryMenu, useTaskDirectoryPicker } from './TaskDirectoryMenu.js';
import type { AgentProject, TaskCenterData } from '../../../shared/taskTypes.js';
import { ModelEffortMenu } from './ModelEffortMenu.js';
import { ExecutionTargetPicker } from './ExecutionTargetPicker.js';
import { GitBranchMenu } from './GitBranchMenu.js';
import { useTaskCenterUpdates } from './taskCenterUpdates.js';

interface Targets { projects: AgentProject[]; localError?: string | null; localExecutionEnabled?: boolean }
interface Created { taskId: string; revision?: number }
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const route = () => location.pathname === '/tasks/new' || location.hash === '#new-task';
let requestedSourceId: string | null = null;
export function rememberSourceSession(id: string) { requestedSourceId = id; }

function isImage(file: File) {
  return file.type.startsWith('image/') || (!file.type && /\.(png|jpe?g|gif|webp|avif|bmp|heic|tiff?)$/i.test(file.name));
}

function AttachmentPreview({ file }: { file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!URL.createObjectURL) return;
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);
  return url ? <img className={addStyles.thumbnail} src={url} alt={`预览 ${file.name}`} onError={() => setUrl('')} /> : null;
}

export function NewTaskPage() {
  const [active, setActive] = useState(route);
  const [sourceSessionId, setSourceSessionId] = useState<string | null>(() => requestedSourceId);
  const [content, setContent] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [goalEnabled, setGoalEnabled] = useState(false);
  const [goal, setGoal] = useState('');
  const [planMode, setPlanMode] = useState(false);
  const goalInput = useRef<HTMLTextAreaElement>(null);
  const [config, setConfig] = useBrowserPreference('new-task', defaultNewTaskPreference, parseNewTaskPreference);
  const { cwd, model, effort } = config;
  const setCwd = (value: string) => setConfig(previous => ({ ...previous, cwd: value }));
  const setModel = (value: string) => setConfig(previous => ({ ...previous, model: value }));
  const setEffort = (value: string) => setConfig(previous => ({ ...previous, effort: value }));
  const [branchCwd, setBranchCwd] = useState(() => cwd.trim());
  const [branchMutating, setBranchMutating] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<{ taskId: string; content: string; executed: boolean }[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const queryClient = useQueryClient();
  useEffect(() => {
    const update = () => setActive(route());
    const fromSession = (event: Event) => {
      const id = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (id) { rememberSourceSession(id); setSourceSessionId(id); }
    };
    window.addEventListener('hashchange', update);
    window.addEventListener('bugflow:create-task-from-session', fromSession);
    return () => { window.removeEventListener('hashchange', update); window.removeEventListener('bugflow:create-task-from-session', fromSession); };
  }, []);
  const targets = useQuery({ queryKey: ['task-center', 'targets'], queryFn: ({ signal }) => apiRequest<Targets>('/api/task-center/codex', { signal }), enabled: active && hasSessionToken(), retry: false });
  const snapshot = useQuery({ queryKey: ['task-center', 'snapshot'], queryFn: ({ signal }) => apiRequest<TaskCenterData>('/api/task-center', { signal }), enabled: active && hasSessionToken() });
  useTaskCenterUpdates(active, snapshot.data?.syncVersion);
  const identity = useQuery({
    queryKey: ['app', 'bootstrap'], queryFn: ({ signal }) => apiRequest<{ permissions?: string[] }>('/api/bootstrap', { signal }),
    enabled: active && hasSessionToken(), refetchOnMount: query => !query.state.data?.permissions
  });
  const appliedDevice = useRef(false);
  const projects = targets.data?.projects || [];
  const savedProjectIndex = projects.findIndex(item => item.id === config.projectId && (item.deviceId || 'local') === config.deviceId);
  const projectIndex = !appliedDevice.current && new URLSearchParams(location.search).has('deviceId') ? -1
    : config.projectId ? savedProjectIndex : 0;
  function selectProject(selected: AgentProject) {
    appliedDevice.current = true;
    setConfig({ ...defaultNewTaskPreference, projectId: selected.id, deviceId: selected.deviceId || 'local' });
    setBranchCwd('');
  }
  useEffect(() => {
    if (appliedDevice.current || !targets.data) return;
    const deviceId = new URLSearchParams(location.search).get('deviceId');
    if (!deviceId) {
      const first = targets.data.projects[0];
      appliedDevice.current = Boolean(first);
      if (!config.projectId && first) setConfig(previous => ({ ...previous, projectId: first.id, deviceId: first.deviceId || 'local' }));
      return;
    }
    const target = targets.data.projects.find(item => item.deviceId === deviceId);
    if (target) selectProject(target);
    else setError('该设备暂未提供可执行项目，请先检查连接器。');
  }, [targets.data]);
  const project = targets.data?.projects[projectIndex];
  const canEdit = identity.data?.permissions?.includes('work.execute') === true;
  function selectDirectory(value: string) { setCwd(value); setBranchCwd(value.trim()); }
  const { picking, chooseDirectory } = useTaskDirectoryPicker(project, selectDirectory, setError);
  const busy = branchMutating || picking;
  const create = useMutation({
    retry: false,
    mutationFn: async () => {
      const description = content.trim();
      if (!description) throw new Error('请输入任务描述');
      if (goalEnabled && !goal.trim()) throw new Error('请输入目标，或关闭目标模式');
      const taskContent = taskDraftContent(description, goalEnabled ? goal : '', planMode);
      if (taskContent.length > 64000) throw new Error('任务描述与模式内容合计不能超过 64000 字符，请缩短后重试');
      if (files.length && (!project || (project.deviceId !== 'local' && !project.taskAttachments))) throw new Error('当前执行位置不支持附件，请移除附件或选择支持附件的设备');
      const attachments = await Promise.all(files.map(encodeFile));
      const task = await apiRequest<Created>('/api/task-center', { method: 'POST', body: JSON.stringify({ action: 'create', content: taskContent, sessionId: sourceSessionId }) });
      let executed = false;
      let executionError = '';
      if (project) {
        try {
          const receipt = await apiRequest<{ executionId?: string }>('/api/task-center/execute', { method: 'POST', body: JSON.stringify({ taskId: task.taskId, revision: task.revision || 1, attachments, projectId: project.id, cwd: cwd.trim(), model, reasoningEffort: effort, deviceId: project.deviceId }) });
          if (typeof receipt?.executionId !== 'string' || !receipt.executionId) throw new Error('未收到执行标识');
          executed = true;
        } catch (failure) {
          const rejected = failure instanceof ApiError && failure.status >= 400 && failure.status < 500 && failure.status !== 408;
          executionError = rejected ? `任务已创建，但 Agent 启动失败：${errorMessage(failure)}`
            : `任务已创建，Agent 启动结果待核对。请先检查原任务的执行记录，避免重复发送。原因：${errorMessage(failure)}`;
        }
      }
      return { taskId: task.taskId, content: description, executed, executionError };
    },
    onSuccess: result => {
      setCreated(previous => [...previous, result]);
      setError(result.executionError);
      setContent(''); setFiles([]); setGoal(''); setGoalEnabled(false); setPlanMode(false); setSourceSessionId(null); requestedSourceId = null;
      void queryClient.invalidateQueries({ queryKey: ['task-center', 'snapshot'] });
      window.dispatchEvent(new CustomEvent('bugflow:open-task', { detail: { taskId: result.taskId, source: 'create', warning: result.executionError } }));
    },
    onError: failure => setError(errorMessage(failure))
  });
  useEffect(() => {
    if (!sourceSessionId || !snapshot.data || content.trim()) return;
    setContent(snapshot.data.sessions.find(item => item.id === sourceSessionId)?.title || '');
  }, [sourceSessionId, snapshot.data]);
  useEffect(() => {
    const timer = setTimeout(() => setBranchCwd(cwd.trim()), 300);
    return () => clearTimeout(timer);
  }, [cwd]);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!create.isPending && !busy && !(projects.length && !project) && canEdit) { setError(''); create.mutate(); }
  }
  if (!active) return null;
  const blocked = create.isPending || busy;
  const attachmentHint = !project ? '请先选择执行位置' : project.deviceId !== 'local' && !project.taskAttachments ? '请升级并重启该设备连接器以支持附件' : '';
  function appendFiles(incoming: File[]) {
    if (blocked || !canEdit || !incoming.length) return;
    const next = [...files, ...incoming];
    const problem = attachmentHint || attachmentError(next);
    setError(problem);
    if (!problem) setFiles(next);
  }
  function pasteImages(event: ClipboardEvent<HTMLTextAreaElement>) {
    const { files, items } = event.clipboardData;
    const pasted = files?.length ? Array.from(files) : Array.from(items || [])
      .filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(file => file !== null);
    const images = pasted.filter(isImage);
    if (!images.length) return;
    event.preventDefault();
    appendFiles(images);
  }
  return <>
    <PageHeading title="新建任务"><a className="button secondary" href="#tasks">返回任务中心</a></PageHeading>
    {!canEdit && !identity.isPending ? <p role="alert">当前账号没有创建任务权限。</p> : null}
    <section className="tc-create" aria-label="新建任务会话"><div className="tc-create-log" role="log" aria-live="polite">
      {created.length ? created.map(item => <div key={item.taskId}><p className="tc-create-message">{item.content}</p><div className="tc-create-reply">{item.executed ? '任务已创建并提交 Agent。' : '任务已创建。'}<a className="button secondary" href="#tasks" onClick={() => window.dispatchEvent(new CustomEvent('bugflow:open-task', { detail: { taskId: item.taskId } }))}>查看任务</a></div></div>) : <div className="tc-empty"><img src={brandMark} width="56" height="56" alt="" /><h2>想让 Agent 完成什么？</h2><p>描述你的目标，让 Agent 帮你完成。</p></div>}
    </div><form className="tc-create-shell" aria-busy={blocked} onSubmit={submit}>
      <div className="tc-create-context" aria-label="任务运行环境">
        {targets.isPending ? <p className="tc-create-hint" role="status">正在读取运行配置…</p> : targets.isError ? <p role="alert">{errorMessage(targets.error)}</p> : project ? <>
          <TaskDirectoryMenu project={project} cwd={cwd} disabled={blocked} onChange={setCwd} onSelect={selectDirectory} onPick={chooseDirectory} />
          <ExecutionTargetPicker projects={projects} project={project} disabled={blocked} onSelect={selectProject} />
          {canEdit && <GitBranchMenu project={project} cwd={cwd} branchCwd={branchCwd} disabled={blocked} mutating={branchMutating} setMutating={setBranchMutating} />}
        </> : projects.length ? <><p className="tc-create-hint" role="status">上次选择的执行位置已不可用，请重新选择。</p><ExecutionTargetPicker projects={projects} disabled={blocked} onSelect={selectProject} /></> : targets.data?.localExecutionEnabled === false ? <p className="tc-create-hint" role="status">请先连接开发机；也可先创建任务。<a href="/devices">连接设备</a></p> : <p className="tc-create-hint" role="alert">{targets.data?.localError || '未发现可用 Agent，仍可创建任务。'}</p>}
      </div>
      {project?.online === false && <p className="tc-create-hint" role="status">所选设备离线，任务提交后将等待连接器上线。<a href="/devices">查看设备</a></p>}
      <div className="tc-composer conversation-composer">
        {sourceSessionId && <p className="tc-meta">将关联会话：{snapshot.data?.sessions.find(item => item.id === sourceSessionId)?.title || sourceSessionId}</p>}
        <textarea ref={messageInput} aria-label="任务描述" value={content} onPaste={pasteImages} onChange={event => setContent(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} placeholder={attachmentHint ? "描述任务、期望结果，或需要解决的问题…" : "描述任务、期望结果，也可以直接粘贴图片…"} rows={4} maxLength={64000} required disabled={blocked || !canEdit} />
        <div className={addStyles.modes}>
          {goalEnabled && <span className={addStyles.chip}>◎ 目标<button type="button" aria-label="关闭目标" disabled={blocked || !canEdit} onClick={() => setGoalEnabled(false)}>×</button></span>}
          {planMode && <span className={addStyles.chip}>☷ 计划模式<button type="button" aria-label="关闭计划模式" disabled={blocked || !canEdit} onClick={() => setPlanMode(false)}>×</button></span>}
        </div>
        {goalEnabled && <label className={addStyles.goal}>目标<textarea ref={goalInput} aria-label="任务目标" placeholder="希望达成什么结果？可填写完成条件…" value={goal} onChange={event => setGoal(event.target.value)} maxLength={8000} rows={2} required disabled={blocked || !canEdit} /></label>}
        <div className={`tc-attachment-list ${addStyles.attachments}`}>{files.map((file, index) => <span className="tc-attachment" key={`${file.name}:${index}`} title={file.name}>
          {isImage(file) && <AttachmentPreview file={file} />}
          <span>{file.name}</span><small>{Math.max(1, Math.round(file.size / 1024))} KB</small>
          <button type="button" aria-label={`移除 ${file.name}`} disabled={blocked || !canEdit} onClick={() => setFiles(current => current.filter((_, at) => at !== index))}>×</button>
        </span>)}</div>
        <input ref={fileInput} type="file" aria-label="任务附件" multiple hidden disabled={blocked || !canEdit || Boolean(attachmentHint)} onChange={event => {
          appendFiles(Array.from(event.target.files || []));
          event.target.value = '';
        }} />
        <footer><div className="tc-create-tools"><ComposerAddMenu disabled={blocked || !canEdit} attachmentHint={attachmentHint} goalEnabled={goalEnabled} planMode={planMode} onAttach={() => fileInput.current?.click()} onGoal={() => { setGoalEnabled(value => !value); if (!goalEnabled) setTimeout(() => goalInput.current?.focus(), 0); }} onPlan={() => setPlanMode(value => !value)} /><span className="tc-create-shortcut">⌘ / Ctrl + Enter 发送</span></div><div className={`tc-create-send ${speechStyles.toolbar}`}>
          {project && <ModelEffortMenu project={project} model={model} effort={effort} disabled={blocked} onModelChange={setModel} onEffortChange={setEffort} />}
          <SpeechInput value={content} onChange={setContent} maxLength={64000} disabled={blocked || !canEdit} />
          <button className={`button primary ${speechStyles.composerSend}`} type="submit" aria-label="创建并发送任务" disabled={blocked || !canEdit || !content.trim() || Boolean(projects.length && !project)}>{create.isPending ? '…' : <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20V4m-8 8 8-8 8 8" /></svg>}</button>
        </div></footer>{error && <p className="tc-form-error" role="alert">{error}</p>}
      </div>
    </form></section>
  </>;
}
