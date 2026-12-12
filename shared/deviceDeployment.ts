import { isAdditionalAcpAgent } from './acpAgents.js';

export interface DeviceDeployment { url: string; deploymentToken: string; expiresAt: number }
export type DeviceDeploymentMode = 'service' | 'background';

export function deviceDeploymentOrigin(url: string) {
  const address = new URL(url);
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password || address.pathname !== '/' || address.search || address.hash) throw new Error('工作台访问地址无效');
  if (address.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname)) throw new Error('临时令牌仅支持 HTTPS 工作台，本机调试可使用 HTTP');
  return address.origin;
}

export function validateDeviceDeployment(value: unknown): DeviceDeployment {
  if (!value || typeof value !== 'object') throw new Error('部署参数无效，请重新生成部署命令');
  const data = value as Record<string, unknown>;
  if (typeof data.url !== 'string' || data.url.length > 2048 || typeof data.deploymentToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.deploymentToken) || typeof data.expiresAt !== 'number' || !Number.isSafeInteger(data.expiresAt)) throw new Error('部署参数无效，请重新生成部署命令');
  return { url: deviceDeploymentOrigin(data.url), deploymentToken: data.deploymentToken, expiresAt: data.expiresAt };
}

// Only known preset IDs are safe to include in a command pasted into a shell.
export function deploymentAgentIds(ids: readonly string[]) {
  if (ids.some(id => !isAdditionalAcpAgent(id))) throw new Error('部署命令只能选择额外的预设 Agent');
  return [...new Set(ids)];
}

export function deviceDeploymentCommand(value: unknown, mode: DeviceDeploymentMode = 'service', agents: readonly string[] = []) {
  const config = validateDeviceDeployment(value);
  const selected = deploymentAgentIds(agents);
  const options = selected.length ? ` --acp-agents=${selected.join(',')}` : '';
  const bytes = new TextEncoder().encode(JSON.stringify(config));
  const encoded = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  if (mode === 'service') {
    const prefix = '$HOME/.workflow-data/connector-install';
    return `npm install --global --prefix "${prefix}" --registry=https://registry.npmjs.org agent-workbench-connector@latest && "${prefix}/bin/agent-workbench-connector" --connect ${encoded} --service${options}`;
  }
  return `npx --yes --registry=https://registry.npmjs.org agent-workbench-connector@latest --connect ${encoded}${options}`;
}
