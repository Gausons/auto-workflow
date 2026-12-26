import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, readdir, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { deviceDeploymentOrigin } from '../../../shared/deviceDeployment.js';
import { acpEnvironmentKey, configuredAcpAgents } from '../../../src/acpConfig.js';
import { deviceFetch } from '../../../src/deviceTransport.js';
import { resolveDeviceStateDirectory } from '../../../src/deviceConnector.js';
import { bindDeviceConnection, verifyDeviceConnection } from '../../../src/deviceConnectionIdentity.js';
import { runManagedConnector } from './background.js';
import { connectorDirectory, connectorId, connectorPort, listConnectors, serviceProfilePath, stopConnectorInstructions } from './control.js';

type Launchctl = (args: string[], timeout?: number) => Promise<void>;
type Authorization = { origin: string; token: string; tenantId: string; userId: string };
interface ServiceProfile {
  origin: string;
  token: string;
  stateDir: string;
  environment: NodeJS.ProcessEnv;
}

const launchctl: Launchctl = async (args, timeout = 120_000) => {
  await promisify(execFile)('/bin/launchctl', args, { timeout });
};
const label = (id: string) => `top.autoworkflow.connector.${id}`;
const domain = () => `gui/${process.getuid?.()}`;
const plistPath = (root: string, id: string) => path.join(root, 'Library', 'LaunchAgents', label(id) + '.plist');
const serviceLog = (root: string, id: string) => path.join(connectorDirectory(root), id + '.service.log');
const maxServiceFileBytes = 65_536;
const errorCode = (error: unknown) => error instanceof Error && 'code' in error ? error.code : undefined;
const reconnectInstructions = (id: string) => `${stopConnectorInstructions(id)}\n然后在「设备与 Agent → 连接设备」重新生成部署命令并运行。`;

async function acquireLease(port: number) {
  const lease = createServer(socket => socket.destroy());
  lease.listen({ host: '127.0.0.1', port, exclusive: true });
  await once(lease, 'listening');
  return () => new Promise<void>(resolve => lease.close(() => resolve()));
}

// Serialize installation and removal separately from the running worker's
// control lease. The OS releases this lease even if the CLI crashes.
async function withServiceMutation<T>(id: string, action: () => Promise<T>) {
  const port = 61_000 + Number.parseInt(id.slice(0, 8), 16) % 4000;
  const release = await acquireLease(port).catch(error => {
    if (errorCode(error) === 'EADDRINUSE') throw new Error('常驻配置正在修改或管理端口被占用，请稍后重试');
    throw error;
  });
  try { return await action(); }
  finally { await release(); }
}

// bootout can return before the worker finishes writing its execution journal.
// An unresponsive control socket alone is not proof that the worker has exited.
async function waitForWorkerExit(id: string, deadline: number) {
  for (;;) {
    try {
      const release = await acquireLease(connectorPort(id));
      await release();
      return;
    } catch (error) {
      if (errorCode(error) !== 'EADDRINUSE') throw error;
      if (Date.now() >= deadline) throw new Error('旧连接器的控制端口仍被占用，未启动新连接。请用 --status 核对状态后重新接入');
      await delay(100);
    }
  }
}

const serviceSettings = [
  'PATH', 'WORKBENCH_DEVICE_NAME', 'WORKBENCH_EXECUTE_CODEX', 'WORKBENCH_SYNC_EXCERPTS', 'WORKBENCH_WINDOW_SHARING',
  'CODEX_WORKSPACE_DIR', 'CODEX_EXECUTABLE', 'ACP_ENABLED', 'ACP_AGENTS', 'IDE_HISTORY_SCOPE',
  'IDE_HISTORY_CODEX_DIR', 'IDE_HISTORY_CLAUDE_DIR'
] as const;
function serviceEnvironment(environment: NodeJS.ProcessEnv) {
  const saved: NodeJS.ProcessEnv = {};
  for (const key of serviceSettings) {
    const value = environment[key];
    if (typeof value === 'string') saved[key] = value;
  }
  // Persist launch settings only. Provider credentials stay with the Agent.
  for (const agent of configuredAcpAgents(environment)) {
    for (const suffix of ['ENABLED', 'EXECUTABLE', 'ARGS']) {
      const key = acpEnvironmentKey(agent, suffix);
      const value = environment[key];
      if (typeof value !== 'string') continue;
      saved[key] = suffix === 'EXECUTABLE' && value.includes('/') ? path.resolve(value.trim()) : value;
    }
  }
  for (const key of ['CODEX_WORKSPACE_DIR', 'IDE_HISTORY_CODEX_DIR', 'IDE_HISTORY_CLAUDE_DIR'] as const) {
    if (saved[key]) saved[key] = path.resolve(saved[key]);
  }
  if (saved.CODEX_EXECUTABLE?.includes('/')) saved.CODEX_EXECUTABLE = path.resolve(saved.CODEX_EXECUTABLE);
  return saved;
}

const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
function launchAgent(root: string, id: string, entry: string) {
  const args = [process.execPath, entry, '--service-worker', id];
  const log = xml(serviceLog(root, id));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label(id)}</string>
  <key>ProgramArguments</key>
  <array>${args.map(arg => `<string>${xml(arg)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>EnvironmentVariables</key><dict><key>HOME</key><string>${xml(root)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>90</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
}

export async function checkServiceInstall(entry: string) {
  if (process.platform !== 'darwin' || process.getuid?.() === 0) {
    throw new Error('常驻连接目前仅支持已登录 macOS 的普通用户，请直接在本机终端运行');
  }
  if (entry.split(path.sep).includes('_npx') || !entry.endsWith('.mjs')) {
    throw new Error('常驻连接需要固定安装路径，请使用设备页面生成的 macOS 常驻部署命令');
  }
  try { await launchctl(['print', domain()]); }
  catch { throw new Error('无法访问 macOS 登录会话，请登录桌面后运行常驻接入命令'); }
}

async function readServiceFile(filename: string) {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error;
  });
  if (!file) return;
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || (metadata.mode & 0o077) !== 0 || metadata.uid !== process.getuid?.() || metadata.size > maxServiceFileBytes) {
      throw new Error('常驻配置文件权限或格式无效');
    }
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

async function readProfile(root: string, id: string): Promise<ServiceProfile | undefined> {
  const contents = await readServiceFile(serviceProfilePath(root, id));
  if (contents === undefined) return;
  let value: unknown;
  try { value = JSON.parse(contents); }
  catch { throw new Error('常驻凭据文件无效，请重新接入'); }
  if (!value || typeof value !== 'object' || !('origin' in value) || typeof value.origin !== 'string' ||
      !('token' in value) || typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token) ||
      !('stateDir' in value) || typeof value.stateDir !== 'string' || !path.isAbsolute(value.stateDir) ||
      connectorId(value.stateDir) !== id || !('environment' in value) || !value.environment || typeof value.environment !== 'object') {
    throw new Error('常驻凭据文件无效，请重新接入');
  }
  return { origin: deviceDeploymentOrigin(value.origin), token: value.token, stateDir: value.stateDir,
    environment: serviceEnvironment(value.environment as NodeJS.ProcessEnv) };
}

// Keep the profile visible throughout replacement: ordinary connectors use its
// presence to avoid taking over a service's device directory.
async function writeServiceFile(filename: string, contents: string, replace: boolean) {
  const target = replace ? `${filename}.${randomUUID()}.pending` : filename;
  const file = await open(target, 'wx', 0o600);
  try {
    try { await file.writeFile(contents); }
    finally { await file.close(); }
    if (replace) await rename(target, filename);
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
}

async function serviceLoaded(target: string, control: Launchctl, timeout?: number) {
  try { await control(['print', target], timeout); return true; }
  catch (error) {
    if (errorCode(error) === 113) return false;
    throw new Error('无法检查 macOS 常驻连接器状态，请登录桌面后用 --status 核对状态', { cause: error });
  }
}

async function unloadService(id: string, control: Launchctl, operation: 'replace' | 'remove') {
  const target = `${domain()}/${label(id)}`;
  const loaded = await serviceLoaded(target, control);
  if (loaded) {
    try { await control(['bootout', target]); }
    catch { throw new Error('macOS 无法停止常驻连接器，请稍后重试'); }
  }
  // launchd can keep a SIGTERMed job registered after its control port closes.
  // Bootstrapping the same label then fails for both the replacement and rollback.
  const deadline = Date.now() + 90_000;
  if (loaded) {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('macOS 常驻连接器卸载超时，已保留原配置文件，请用 --status 核对状态后重试');
      if (!await serviceLoaded(target, control, remaining)) break;
      await delay(100);
    }
  }
  if (operation === 'replace') await waitForWorkerExit(id, deadline);
  return loaded;
}

function bootstrapFailure(error: unknown) {
  const code = errorCode(error);
  return typeof code === 'number' ? `（launchctl bootstrap 退出码 ${code}）` : '';
}

async function registerService(root: string, id: string, entry: string, profile: ServiceProfile, previous: ServiceProfile | undefined, control: Launchctl) {
  const plist = plistPath(root, id);
  const files = [
    { filename: serviceProfilePath(root, id), contents: JSON.stringify(profile), original: previous && JSON.stringify(previous) },
    { filename: plist, contents: launchAgent(root, id, entry), original: previous ? await readServiceFile(plist) : undefined }
  ];
  if (files.some(file => Buffer.byteLength(file.contents) > maxServiceFileBytes)) {
    throw new Error('常驻配置过大，请检查 PATH 和设备环境变量后重新接入');
  }
  const wasLoaded = previous && await unloadService(id, control, 'replace');
  const written: typeof files = [];
  try {
    for (const file of files) {
      await writeServiceFile(file.filename, file.contents, file.original !== undefined);
      written.push(file);
    }
    try { await control(['bootstrap', domain(), plist]); }
    catch (error) { throw new Error(`macOS 无法加载常驻连接器${bootstrapFailure(error)}，请检查登录会话和系统登录项设置`, { cause: error }); }
  } catch (error) {
    try {
      for (const { filename, original } of written) {
        if (original === undefined) await rm(filename, { force: true });
        else await writeServiceFile(filename, original, true);
      }
    } catch (recoveryError) {
      throw new Error('常驻接入失败，未能恢复原配置文件，请用 --status 核对状态后重新接入', { cause: recoveryError });
    }
    if (!wasLoaded) throw error;
    try { await control(['bootstrap', domain(), plist]); }
    catch (recoveryError) {
      throw new Error(`常驻接入失败，已恢复原配置文件，但无法重新加载原服务${bootstrapFailure(recoveryError)}，请用 --status 核对状态后重新接入`, { cause: recoveryError });
    }
    throw new Error('macOS 无法加载新的常驻连接器，已重新加载原配置，请用 --status 核对状态', { cause: error });
  }
}

async function revokeAuthorization({ origin, token }: Pick<Authorization, 'origin' | 'token'>) {
  try {
    const response = await deviceFetch(new URL('/api/auth/logout', origin), { method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    return response.ok || response.status === 401;
  } catch { return false; }
}

export async function installDeviceService({ root, entry, authorization, environment, control = launchctl }: {
  root: string; entry: string; authorization: Authorization; environment: NodeJS.ProcessEnv; control?: Launchctl;
}) {
  try {
    const directory = await resolveDeviceStateDirectory(environment, authorization, root);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stateDir = await realpath(directory);
    const { origin, tenantId, userId, token } = authorization;
    const id = connectorId(stateDir);
    return await withServiceMutation(id, async () => {
      const logFile = serviceLog(root, id);
      const previous = await readProfile(root, id).catch(error => {
        throw new Error(`无法验证旧常驻凭据。${reconnectInstructions(id)}`, { cause: error });
      });
      if (previous) {
        // Never create a new binding to justify stopping an existing service.
        await verifyDeviceConnection(stateDir, { origin, tenantId, userId });
        if (previous.origin !== origin || previous.stateDir !== stateDir) throw new Error('旧常驻连接属于其他工作台或设备，未替换');
      } else {
        await bindDeviceConnection(stateDir, { origin, tenantId, userId });
        const active = (await listConnectors(root)).find(item => item.id === id && item.status !== 'stopped');
        if (active) throw new Error(`该连接器已在运行。${reconnectInstructions(id)}`);
      }
      await mkdir(connectorDirectory(root), { recursive: true, mode: 0o700 });
      await mkdir(path.dirname(plistPath(root, id)), { recursive: true, mode: 0o700 });
      const log = await open(logFile, constants.O_NOFOLLOW | constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY, 0o600);
      try { await log.chmod(0o600); }
      finally { await log.close(); }

      const profile: ServiceProfile = { origin, token, stateDir, environment: serviceEnvironment(environment) };
      await registerService(root, id, entry, profile, previous, control);
      const previousRevoked = previous && previous.token !== token ? await revokeAuthorization(previous) : undefined;
      return { id, logFile, previousRevoked };
    });
  } catch (error) {
    if (!(await revokeAuthorization(authorization))) {
      throw new Error('常驻接入失败，服务端未确认撤销本次授权，请检查网络及账号状态', { cause: error });
    }
    throw error;
  }
}

export async function listDeviceServices(root: string) {
  const files = await readdir(connectorDirectory(root)).catch(error => {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  });
  return files.filter(file => /^[a-f0-9]{24}\.service\.json$/.test(file)).map(file => {
    const id = file.slice(0, 24);
    return { id, logFile: serviceLog(root, id) };
  });
}

export async function stopDeviceService(root: string, id: string, control: Launchctl = launchctl) {
  const filename = serviceProfilePath(root, id);
  const exists = () => lstat(filename).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error;
  });
  if (!(await exists())) return;
  return withServiceMutation(id, async () => {
    if (!(await exists())) return;
    // A damaged local credential still needs to be removable.
    const profile = await readProfile(root, id).catch(() => undefined);
    await unloadService(id, control, 'remove');
    await rm(plistPath(root, id), { force: true });
    await rm(filename, { force: true });
    return { revoked: profile ? await revokeAuthorization(profile) : false };
  });
}

export async function runServiceConnector(id: string) {
  const root = homedir();
  const profile = await readProfile(root, id);
  if (!profile) {
    console.error('常驻凭据已移除，请重新接入');
    return;
  }
  const environment = { ...process.env, ...profile.environment, WORKBENCH_URL: profile.origin,
    WORKBENCH_TOKEN: profile.token, WORKBENCH_DEVICE_DIR: profile.stateDir };
  try { await runManagedConnector(environment, { serviceId: id, logFile: serviceLog(root, id) }); }
  catch (error) {
    if (error instanceof Error && 'status' in error && [401, 403].includes(Number(error.status))) {
      console.error('常驻设备授权已失效。请在「设备与 Agent → 连接设备」重新生成 macOS 常驻部署命令并运行。');
      return;
    }
    if (error instanceof Error && error.name === 'AbortError') return;
    throw new Error((error instanceof Error ? error.message : '常驻连接器执行失败').replaceAll(profile.token, '[已隐藏]'));
  }
}
