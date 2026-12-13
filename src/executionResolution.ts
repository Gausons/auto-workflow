import { createHash } from 'node:crypto';
import { canConfirmRelease } from '../shared/executionState.js';
import { recordExecution } from './codexExecution.js';
import { httpError, permissionsFor } from './rbac.js';

type Database = ReturnType<typeof import('./database.js').openDatabase>;

// An operator can confirm a stopped ACP run or a released connection. Neither
// decision creates an Agent result. Only the audit log stores the evidence.
export function resolveUnknownExecution(database: Database, tenantId: string, actorId: string, input: Record<string, unknown>) {
  const { executionId, taskId, revision, updatedAt, requestId } = input;
  const evidence = typeof input.evidence === 'string' ? input.evidence.trim() : '';
  if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId) ||
      typeof taskId !== 'string' || !taskId || typeof executionId !== 'string' || !executionId ||
      !Number.isSafeInteger(revision) || typeof updatedAt !== 'string' || !updatedAt) throw httpError(400, '执行标识或版本无效');
  const release = input.confirmedReleased === true;
  if (release === (input.confirmedStopped === true) || !evidence || evidence.length > 2000) throw httpError(400, '请确认本次核对的结果，并填写 1–2000 字的核对依据');
  // Keep existing ACP fingerprints valid across upgrades.
  const fingerprint = createHash('sha256').update(JSON.stringify([actorId, taskId, executionId, revision, updatedAt, evidence, ...(release ? ['release'] : [])])).digest('hex');
  return database.mutateTaskCenter(tenantId, data => {
    const actor = database.getUser(tenantId, actorId);
    if (!actor?.enabled || !permissionsFor(actor.role).includes('work.approve')) throw httpError(403, '没有人工核对执行的权限');
    const prior = data.executions?.flatMap(job => [job.manualResolution, job.manualResolution?.priorStop]).find(receipt => receipt?.requestId === requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw httpError(409, '核对标识已用于另一请求');
      return { taskId, executionId };
    }
    const job = data.executions?.find(item => item.id === executionId && item.taskId === taskId);
    const task = data.tasks.find(item => item.id === taskId);
    if (!job || !task) throw httpError(404, '执行记录不存在');
    const eligible = release ? canConfirmRelease(job) : job.protocol === 'acp' && job.status === 'unknown';
    if (!eligible || job.updatedAt !== updatedAt || task.revision !== revision)
      throw httpError(409, '执行或任务已变化，请刷新并重新核对');
    if (job.control && job.control.action !== 'reconcile') throw httpError(409, '目标设备仍有待处理的操作，请先核对原设备');
    const at = new Date().toISOString();
    try {
      database.audit(tenantId, actor, 'execution.resolved', executionId, {
        taskId, revision, requestId, deviceId: job.deviceId, sessionId: job.sessionId || job.resumeSessionId || job.threadId || null,
        previousStatus: job.status, previousUpdatedAt: updatedAt, status: release ? job.status : 'interrupted', evidence,
        ...(release ? { previousReleaseStatus: job.releaseStatus, releaseStatus: 'released' } : {})
      });
    } catch { throw httpError(500, '无法保存核对记录，执行状态未更改'); }
    const manualResolution = { requestId, actorId, fingerprint, at };
    if (release) {
      // Keep the original turn time and answer. Acknowledging cleanup is not
      // new session activity and must not start the next speaker in a chat.
      // Some connectors can report both an uncertain ACP outcome and a failed
      // release. Keep both human decisions independently replayable.
      job.manualResolution = job.manualResolution ? { ...manualResolution, priorStop: job.manualResolution } : manualResolution;
      job.releaseStatus = 'released'; job.control = null;
      task.revision++; task.updatedAt = at;
      task.events.unshift({ id: requestId, at, message: '管理员已核对原设备并确认连接已释放，保留原执行结果' });
      for (const room of data.groupChatRooms || []) {
        if (room.round?.status !== 'running' || !room.messages.some(message => message.roundId === room.round?.id && message.executionId === job.id)) continue;
        room.round.status = 'blocked'; room.revision++; room.updatedAt = at;
        for (const message of room.messages) if (message.roundId === room.round.id && message.status === 'pending') message.status = 'stopped';
      }
    } else {
      recordExecution(data, { ...job, status: 'interrupted', request: null, control: null, controlError: null, updatedAt: at,
        ...(job.releaseStatus === 'releasing' ? { releaseStatus: 'failed' } : {}),
        manualResolution, message: '原执行结果未知，管理员已核对并按中断处理，未重发指令' });
    }
    // A queued handoff may have been waiting for this task to finish. Keep
    // its draft visible but never turn an administrative decision into a send.
    for (const session of data.sessions) {
      if (session.source !== 'conversation' || session.taskId !== taskId || !session.pendingMessage ||
          (session.status !== 'preparing' && session.status !== 'ready')) continue;
      session.status = 'error';
      session.preparationError = release ? '来源连接已由管理员核对，首条消息未发送。请核对原会话后重新发起交接' : '来源执行已由管理员按中断处理，首条消息未发送。请核对原会话后重新发起交接';
      session.updatedAt = at;
    }
    return { taskId, executionId };
  });
}
