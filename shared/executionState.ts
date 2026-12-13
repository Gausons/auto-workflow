type ExecutionState = { status: string; releaseStatus?: string };

export function isExecutionTerminal(status: string) {
  return ['completed', 'failed', 'interrupted', 'blocked'].includes(status);
}

export function canConfirmRelease(job: ExecutionState) {
  return job.releaseStatus === 'failed' && isExecutionTerminal(job.status);
}

export function isExecutionUnresolved(job: ExecutionState) {
  return !isExecutionTerminal(job.status) || job.releaseStatus === 'releasing' || job.releaseStatus === 'failed';
}
