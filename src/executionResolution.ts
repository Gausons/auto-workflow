import { createHash } from 'node:crypto';
import { recordExecution } from './codexExecution.js';
import { httpError, permissionsFor } from './rbac.js';

type Database = ReturnType<typeof import('./database.js').openDatabase>;

// This is an operator's confirmation that work is no longer running, never a
// successful Agent result. Keep the free-text evidence in the audit log only.
export function resolveUnknownExecution(database: Database, tenantId: string, actorId: string, input: Record<string, unknown>) {
  const { executionId, taskId, revision, updatedAt, requestId } = input;
  const evidence = typeof input.evidence === 'string' ? input.evidence.trim() : '';
  if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId) ||
      typeof taskId !== 'string' || !taskId || typeof executionId !== 'string' || !executionId ||
      !Number.isSafeInteger(revision) || typeof updatedAt !== 'string' || !updatedAt) throw httpError(400, '执行标识或版本无效');
  if (input.confirmedStopped !== true || !evidence || evidence.length > 2000) throw httpError(400, '请确认原执行已停止，并填写 1–2000 字的核对依据');
  const fingerprint = createHash('sha256').update(JSON.stringify([actorId, taskId, executionId, revision, updatedAt, evidence])).digest('hex');
  return database.mutateTaskCenter(tenantId, data => {
    const actor = database.getUser(tenantId, actorId);
    if (!actor?.enabled || !permissionsFor(actor.role).includes('work.approve')) throw httpError(403, '没有人工核对执行的权限');
    const prior = data.executions?.find(job => job.manualResolution?.requestId === requestId);
    if (prior) {
      if (prior.manualResolution?.fingerprint !== fingerprint) throw httpError(409, '核对标识已用于另一请求');
      return { taskId, executionId };
    }
    const job = data.executions?.find(item => item.id === executionId && item.taskId === taskId);
    const task = data.tasks.find(item => item.id === taskId);
    if (!job || !task) throw httpError(404, '执行记录不存在');
    if (job.protocol !== 'acp' || job.status !== 'unknown' || job.updatedAt !== updatedAt || task.revision !== revision)
      throw httpError(409, '执行或任务已变化，请刷新并重新核对');
    if (job.control && job.control.action !== 'reconcile') throw httpError(409, '目标设备仍有待处理的操作，请先核对原设备');
    const at = new Date().toISOString();
    try {
      database.audit(tenantId, actor, 'execution.resolved', executionId, {
        taskId, revision, requestId, deviceId: job.deviceId, sessionId: job.sessionId || job.resumeSessionId || null,
        previousStatus: job.status, previousUpdatedAt: updatedAt, status: 'interrupted', evidence
      });
    } catch { throw httpError(500, '无法保存核对记录，执行状态未更改'); }
    recordExecution(data, { ...job, status: 'interrupted', request: null, control: null, controlError: null, updatedAt: at,
      manualResolution: { requestId, actorId, fingerprint, at }, message: '原执行结果未知，管理员已核对并按中断处理，未重发指令' });
    // A queued handoff may have been waiting for this task to finish. Keep
    // its draft visible but never turn an administrative decision into a send.
    for (const session of data.sessions) {
      if (session.source !== 'conversation' || session.taskId !== taskId || !session.pendingMessage ||
          (session.status !== 'preparing' && session.status !== 'ready')) continue;
      session.status = 'error';
      session.preparationError = '来源执行已由管理员按中断处理，首条消息未发送。请核对原会话后重新发起交接';
      session.updatedAt = at;
    }
    return { taskId, executionId };
  });
}
