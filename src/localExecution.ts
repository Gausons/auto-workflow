import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { httpError } from './rbac.js';

export const systemEnvironmentKeys = ['PATH', 'HOME', 'USER', 'USERPROFILE', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SYSTEMROOT'];

export function acpEnvironmentKey(agent: string, suffix: string) {
  return `ACP_${agent.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}_${suffix}`;
}

// Input is already tenant-scoped. Do not restore the HTTP server's process.env.
export function localAgentEnvironment(environment: NodeJS.ProcessEnv, agent: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const allowed = new Set([...systemEnvironmentKeys, 'LOCAL_EXECUTION_ENABLED', 'ACP_ENABLED', 'ACP_AGENTS',
    ...['ENABLED', 'EXECUTABLE', 'ARGS'].map(suffix => acpEnvironmentKey(agent, suffix))]);
  for (const [key, value] of Object.entries(environment)) {
    if (allowed.has(key) ||
        (agent === 'codex' && /^(CODEX_|OPENAI_)/.test(key)) ||
        (agent === 'claude' && /^(CLAUDE_|ANTHROPIC_)/.test(key))) result[key] = value;
  }
  return result;
}

export function resolveLocalDirectory(root: string, cwd: string, unavailableStatus = 400): string {
  if (!root || !path.isAbsolute(root)) throw httpError(403, '当前空间未配置可用的本机工作目录');
  if (!cwd || !path.isAbsolute(cwd)) throw httpError(unavailableStatus, '本机工作目录必须是绝对路径');
  let allowed: string, target: string;
  try {
    allowed = realpathSync(root);
    target = realpathSync(cwd);
    if (!statSync(target).isDirectory()) throw new Error('not a directory');
  } catch { throw httpError(unavailableStatus, '本机工作目录不存在或不可用'); }
  const relative = path.relative(allowed, target);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw httpError(403, '本机工作目录超出允许的项目范围');
  }
  return target;
}

export function localExecutionEnabled(environment: Record<string, string | undefined>): boolean {
  const value = environment.LOCAL_EXECUTION_ENABLED?.trim().toLowerCase();
  if (value !== undefined) {
    if (['false', '0', 'no', 'off'].includes(value)) return false;
    if (['true', '1', 'yes', 'on'].includes(value)) return true;
    throw new Error('LOCAL_EXECUTION_ENABLED 必须为 true 或 false');
  }
  // Compatibility with the original cloud deployment's explicit disabled sentinel.
  return !(environment.ACP_ENABLED === 'false' && environment.CODEX_EXECUTABLE === '/nonexistent/codex');
}
