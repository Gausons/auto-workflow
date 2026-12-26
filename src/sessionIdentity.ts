import { createHash } from 'node:crypto';
import type { Execution, Session, TaskCenterData } from '../shared/taskTypes.js';
import { codexProviderError } from './agentExecutionError.js';

export const syncedSessionId = (device: string, agent: string, nativeId: string) =>
  createHash('sha256').update(`${device}\0${agent}:${nativeId}`).digest('hex');
export const executionSession = (session: Session) => ['codexExecution', 'agentExecution'].includes(session.source || '');
export const nativeSessionKey = (session: Pick<Session, 'deviceId' | 'agent' | 'nativeId'>) => JSON.stringify([session.deviceId, session.agent, session.nativeId || '']);
export const sameNativeSession = (left: Session, right: Session) => Boolean(left.nativeId && right.nativeId && nativeSessionKey(left) === nativeSessionKey(right));

export function executionResult(job: Execution): Execution {
  const error = job.agent === 'codex' && job.protocol === 'acp' && job.status === 'completed' ? codexProviderError(job.output) : undefined;
  return error ? { ...job, status: 'failed', message: error } : job;
}

export function publicExecution(job: Execution): Execution {
  const { deviceReportDigest, sharedDeviceReportDigest, manualResolution, ...view } = job;
  return view;
}

export function executionMatchesSession(job: Execution, session: Session): boolean {
  if (session.source === 'conversation') return job.conversationId === session.id;
  return !job.conversationId && job.deviceId === session.deviceId && (job.agent || 'codex') === session.agent &&
    Boolean(session.nativeId) && (job.sessionId || job.threadId) === session.nativeId;
}

export function sessionExecutionResult(session: Session, data: TaskCenterData): Session {
  const job = (data.executions || []).filter(item => executionMatchesSession(item, session))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return applySessionResult(session, job && executionResult(job));
}

// Snapshots already have normalized results. Index them once for all sessions,
// keeping the first match at equal timestamps, as in the single-session view.
export function indexSessionResults(results: Execution[]) {
  const conversations = new Map<string, Execution>(), native = new Map<string, Execution>();
  for (const job of results) {
    const nativeId = job.sessionId || job.threadId;
    if (!job.conversationId && !nativeId) continue;
    const index = job.conversationId ? conversations : native;
    const key = job.conversationId || nativeSessionKey({ deviceId: job.deviceId, agent: job.agent || 'codex', nativeId });
    const prior = index.get(key);
    if (!prior || job.updatedAt.localeCompare(prior.updatedAt) > 0) index.set(key, job);
  }
  return (session: Session) => applySessionResult(session, session.source === 'conversation'
    ? conversations.get(session.id) : native.get(nativeSessionKey(session)));
}

function applySessionResult(session: Session, result?: Execution): Session {
  if (!result) return session;
  // A later native turn can supersede a managed execution. Do not overwrite it.
  if (result.updatedAt < session.updatedAt && !executionSession(session) && session.status && session.status !== 'completed') return session;
  return { ...session, status: result.status, ...(result.status === 'failed' ? { executionError: result.message || 'Agent 本轮执行失败' } : {}) };
}
