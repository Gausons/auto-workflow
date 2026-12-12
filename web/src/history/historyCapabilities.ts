import { isAdditionalAcpAgent } from '../../../shared/acpAgents.js';
import type { Session } from '../../../shared/taskTypes.js';

export function isWorkbenchExecutionHistory(session: Session): boolean {
  return session.source === 'agentExecution' && isAdditionalAcpAgent(session.agent) && !session.historyId && !session.recordMode;
}

export function canContinueHistory(session: Session): boolean {
  return !session.archived && Boolean(session.managed || session.canContinue ||
    (session.agent === 'codex' && (!session.deviceId || session.deviceId === 'local') && session.sessionId));
}
