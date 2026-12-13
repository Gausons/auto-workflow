import type { Execution, Handoff, Session, Task, TaskCenterData } from '../../../shared/taskTypes.js';
export { isExecutionUnresolved as activeExecution } from '../../../shared/executionState.js';

type TimelineTask = Pick<Task, 'id' | 'sessionIds'> & { updatedAt?: string; events?: Array<{ id: string; at?: string; message: string }> };
type TimelineSession = Pick<Session, 'id'> & Partial<Session>;
type TimelineExecution = Pick<Execution, 'id' | 'taskId'> & Partial<Omit<Execution, 'id' | 'taskId' | 'status'>> & { status?: string };
type TimelineHandoff = Pick<Handoff, 'id' | 'taskId'> & Partial<Omit<Handoff, 'id' | 'taskId' | 'status'>> & { status?: string };
type TimelineData = {
  sessions: TimelineSession[];
  executions: TimelineExecution[];
  handoffs: TimelineHandoff[];
};

export const stamp = (value?: string) => value ? Date.parse(value) || 0 : 0;

export function latestTaskSession(task: Task, data: TaskCenterData) {
  // The snapshot folds imported history into its execution session. Either ID may be linked.
  const byId = new Map<string, Session>();
  for (const session of data.sessions) {
    byId.set(session.id, session);
    if (session.historyId) byId.set(session.historyId, session);
  }
  const activity = new Map<string, number>();
  for (const job of data.executions) {
    const id = job.conversationId || job.historySessionId;
    if (job.taskId !== task.id || !id) continue;
    const session = byId.get(id);
    if (session) activity.set(session.id, Math.max(activity.get(session.id) || 0, stamp(job.updatedAt)));
  }
  let latest: Session | undefined;
  let lastUpdate = 0;
  for (const id of task.sessionIds) {
    const session = byId.get(id);
    if (!session || session.missing) continue;
    const update = Math.max(stamp(session.updatedAt), activity.get(session.id) || 0);
    if (update >= lastUpdate) { latest = session; lastUpdate = update; }
  }
  return latest;
}

export function taskListIndex(tasks: TimelineTask[], sessions: TimelineSession[], executions: TimelineExecution[]) {
  const sessionById = new Map(sessions.map(session => [session.id, session]));
  const linked = new Set<string>();
  const activityById = new Map<string, number>();
  for (const task of tasks) {
    let latest = stamp(task.updatedAt);
    for (const id of task.sessionIds) {
      linked.add(id);
      latest = Math.max(latest, stamp(sessionById.get(id)?.updatedAt));
    }
    activityById.set(task.id, latest);
  }
  for (const job of executions) {
    activityById.set(job.taskId, Math.max(activityById.get(job.taskId) || 0, stamp(job.updatedAt)));
  }
  return {
    sessionById,
    activity: (task: TimelineTask) => activityById.get(task.id) || 0,
    unassignedCount: sessions.reduce((count, session) => count + Number(!linked.has(session.id)), 0)
  };
}

export function taskActivity(task: TimelineTask, data: TimelineData) {
  return taskListIndex([task], data.sessions, data.executions).activity(task);
}
export type TimelineItem =
  | { kind: 'session'; id: string; at?: string; value: TimelineSession; jobs: TimelineExecution[] }
  | { kind: 'execution'; id: string; at?: string; value: TimelineExecution }
  | { kind: 'handoff'; id: string; at?: string; value: TimelineHandoff };

export function taskTimeline(task: TimelineTask, data: TimelineData): TimelineItem[] {
  const sessions: TimelineSession[] = task.sessionIds.map(id => data.sessions.find(s => s.id === id) || { id, title: '会话来源暂不可用', missing: true });
  const jobs = data.executions.filter(j => j.taskId === task.id);
  const items: TimelineItem[] = sessions.map(s => ({ kind: 'session', id: s.id, at: s.createdAt || s.updatedAt, value: s, jobs: jobs.filter(j => j.conversationId ? j.conversationId === s.id : Boolean(s.nativeId) && s.deviceId === j.deviceId && s.agent === (j.agent || 'codex') && s.nativeId === (j.sessionId || j.threadId)) }));
  const linkedJobs = new Set(items.flatMap(item => item.kind === 'session' ? item.jobs.map(job => job.id) : []));
  items.push(...jobs.filter(job => !linkedJobs.has(job.id)).map(job => ({ kind: 'execution' as const, id: job.id, at: job.createdAt, value: job })));
  items.push(...data.handoffs.filter(handoff => handoff.taskId === task.id || handoff.destinationTaskId === task.id).map(handoff => ({ kind: 'handoff' as const, id: handoff.id, at: handoff.createdAt, value: handoff })));
  // Audit events are stored separately; the reading timeline focuses on conversations and outcomes.
  return items.sort((a, b) => stamp(a.at) - stamp(b.at) || a.id.localeCompare(b.id));
}
