export interface WindowTarget {
  deviceId: string;
  agent: string;
  sessionId?: string;
}

export function parseWindowTarget(value: Record<string, unknown>): WindowTarget | null {
  const { deviceId, agent, sessionId } = value;
  if (typeof deviceId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(deviceId) ||
      typeof agent !== 'string' || !/^[a-zA-Z0-9._-]{1,100}$/.test(agent) ||
      (sessionId !== undefined && (typeof sessionId !== 'string' || !/^[a-f0-9]{64}$/.test(sessionId)))) return null;
  return { deviceId, agent, sessionId };
}
