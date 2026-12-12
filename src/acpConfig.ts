import { acpPreset, acpPresets } from '../shared/acpAgents.js';
import type { Environment } from './issueSources/types.js';

export function acpEnvironmentKey(agent: string, suffix: string) {
  return `ACP_${agent.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}_${suffix}`;
}

// An upgrade must not publish additional logged-in tools to a shared device.
export function configuredAcpAgents(environment: Environment = process.env) {
  const agents = new Set(['codex', 'claude']);
  for (const value of (environment.ACP_AGENTS || '').split(',')) {
    const id = value.trim();
    if (id) agents.add(id);
  }
  for (const { id } of acpPresets) {
    if (environment[acpEnvironmentKey(id, 'ENABLED')] === 'true' || environment[acpEnvironmentKey(id, 'EXECUTABLE')]?.trim()) agents.add(id);
  }
  return [...agents];
}

function parseArgs(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) return parsed;
  } catch { /* Report the expected format without echoing potentially sensitive arguments. */ }
  throw new Error('ACP Agent 参数必须是 JSON 字符串数组');
}

/** Resolve an ACP stdio server without involving a shell or downloading packages. */
export function resolveAcpLaunch(agent: string, environment: Environment = process.env) {
  if (environment.ACP_ENABLED === 'false' || environment[acpEnvironmentKey(agent, 'ENABLED')] === 'false') return null;
  const preset = acpPreset(agent);
  const command = (environment[acpEnvironmentKey(agent, 'EXECUTABLE')] || preset?.command || '').trim();
  if (!command) return null;
  const args = environment[acpEnvironmentKey(agent, 'ARGS')];
  return { command, args: args ? parseArgs(args) : [...(preset?.args || [])] };
}
