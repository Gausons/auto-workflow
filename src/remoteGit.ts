import { randomUUID } from 'node:crypto';
import type { Device, GitBranchState, GitRequest, TaskCenterData } from '../shared/taskTypes.js';
import type { GitReadOrder, RemoteGitReadStore } from './storage/remoteGitReads.js';
import { httpError } from './rbac.js';
import { insideRemoteDirectory, selectedRemoteDirectory } from './remoteDirectory.js';
import { validateGitReadMode } from './taskWorkspace.js';

export type DeviceActivity = Pick<TaskCenterData, 'gitRequests' | 'executions'>;
interface Database {
  isTeamWorkspace(tenantId: string): boolean;
  otherDeviceActivity(tenantId: string, device: Device): DeviceActivity[];
  remoteGitReads: RemoteGitReadStore;
  readDeviceGitState(tenantId: string, deviceId: string): Pick<TaskCenterData, 'devices' | 'directoryRequests' | 'gitRequests'>;
  readDeviceOwner(tenantId: string, deviceId: string): string | undefined;
  readLegacyGitRequest(tenantId: string, id: string): GitRequest | undefined;
  mutateTaskCenter<T>(tenantId: string, update: (data: TaskCenterData) => T): T;
}
type Actor = { id?: string; sharedDeviceId?: string };
export interface RemoteGitInput { requestId?: string; deviceId?: string; projectId?: string; cwd?: string; action?: string; branch?: unknown; refsOnly?: unknown; readScope?: unknown; readSequence?: unknown }
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
const live = (request: GitRequest) => ['pending', 'running'].includes(request.status);
export function assertNoRemoteGitMutation(data: DeviceActivity, deviceId: string) {
  for (const r of data.gitRequests || []) expire(r);
  if (data.gitRequests?.some(r => r.deviceId === deviceId && r.action !== 'list' && live(r))) throw httpError(409, '目标设备正在处理分支操作，请稍后执行任务');
}
function expire(request: GitRequest) {
  const age = Date.now() - Date.parse(request.updatedAt);
  if (request.status === 'pending' && age > 90_000) { request.status = 'failed'; request.message = '设备未及时领取分支操作，请检查连接器后重试'; }
  if (request.status === 'running' && age > 120_000) { request.status = 'unknown'; request.message = '分支操作结果待核对，请刷新分支并在目标设备确认；不会自动重试'; }
}
function branchResult(value: unknown, refsOnly = false): GitBranchState {
  if (!value || typeof value !== 'object') throw httpError(400, '分支回报无效');
  const r = value as Partial<GitBranchState>;
  const changes = r.changes;
  if (!(refsOnly && changes === null) && !(typeof changes === 'number' && Number.isSafeInteger(changes) && changes >= 0)) throw httpError(400, '分支回报无效');
  if (typeof r.repository !== 'boolean' || typeof r.current !== 'string' || r.current.length > 200 || !Array.isArray(r.branches) || r.branches.length > 10000 || r.branches.some(b => typeof b !== 'string' || b.length > 200)) throw httpError(400, '分支回报无效');
  return { repository: r.repository, current: r.current, changes, branches: r.branches };
}
type Action = { requestId?: string; action?: string; deviceId?: string; status?: string; result?: unknown; message?: string };

function checkDuplicate(request: GitRequest, input: RemoteGitInput, requester: string) {
  if (request.requestedBy !== requester) throw httpError(403, '无权访问该分支请求');
  if (request.deviceId !== input.deviceId || request.projectId !== input.projectId || request.action !== input.action || Boolean(request.refsOnly) !== (input.refsOnly === true) ||
      (input.cwd?.trim() && request.cwd !== input.cwd.trim()) || request.branch !== (input.action === 'list' ? undefined : input.branch)) {
    throw httpError(409, '请求标识已用于其他分支操作');
  }
  expire(request);
  return structuredClone(request);
}

function prepareRequest(data: Pick<TaskCenterData, 'devices' | 'directoryRequests'>, input: RemoteGitInput, requester: string): { device: Device; request: GitRequest } {
  const device = data.devices.find(d => d.id === input.deviceId);
  const project = device?.codexProjects?.find(p => p.id === input.projectId);
  if (!device || !project) throw httpError(404, '远端执行目标不存在');
  if (!device.capabilities?.gitBranches) throw httpError(422, '请升级并重启目标设备连接器以启用分支管理');
  if (Date.now() - Date.parse(device.lastSeen) > 90_000) throw httpError(409, '目标设备离线，请连接后再操作分支');
  const cwd = input.cwd?.trim() || project.cwd;
  if (!insideRemoteDirectory(project.cwd, cwd) && !selectedRemoteDirectory(data.directoryRequests, device.id, requester, cwd)) throw httpError(403, '请先在目标设备使用“选择目录”授权此工作目录');
  const now = new Date().toISOString();
  const request: GitRequest = { id: input.requestId!, ...(device.sharedFromPersonal ? { workerId: randomUUID() } : {}), requestedBy: requester, deviceId: device.id, projectId: project.id, cwd, action: input.action as GitRequest['action'],
    ...(input.refsOnly === true ? { refsOnly: true } : {}),
    branch: input.action === 'list' ? undefined : input.branch as string, status: 'pending', createdAt: now, updatedAt: now };
  return { device, request };
}

function applyAction(r: GitRequest, input: Action, activity: () => DeviceActivity[]) {
  expire(r);
  if (input.action === 'claim' || input.action === 'claim-read') {
    if (input.action === 'claim-read' && (r.deviceId !== input.deviceId || r.action !== 'list' || !r.refsOnly)) throw httpError(409, '分支读取请求不匹配');
    if (r.status !== 'pending') throw httpError(409, '分支请求已被领取或过期');
    if (r.action !== 'list' && activity().some(data => data.executions?.some(j => j.deviceId === r.deviceId && (['launching', 'running', 'waiting', 'unknown'].includes(j.status) || j.releaseStatus === 'releasing')))) throw httpError(409, '目标设备有任务正在执行');
    r.status = 'running'; r.updatedAt = new Date().toISOString(); return;
  }
  if (input.action === 'verify') {
    if (r.status !== 'running') throw httpError(409, '分支请求已过期，未执行操作');
    r.updatedAt = new Date().toISOString(); return;
  }
  if (input.action !== 'report' || !['completed', 'failed', 'unknown'].includes(input.status || '')) throw httpError(400, '分支回报无效');
  if (r.status !== 'running') return;
  if (input.status === 'completed') r.result = branchResult(input.result, r.refsOnly);
  r.status = input.status as GitRequest['status']; r.message = String(input.message || '').slice(0, 2000); r.updatedAt = new Date().toISOString();
}

function readOrder(input: RemoteGitInput): GitReadOrder | undefined {
  if (input.readScope === undefined && input.readSequence === undefined) return undefined;
  if (input.action !== 'list' || typeof input.readScope !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.readScope) ||
      typeof input.readSequence !== 'number' || !Number.isSafeInteger(input.readSequence) || input.readSequence < 1) throw httpError(400, '分支读取顺序无效');
  return { scope: input.readScope, sequence: input.readSequence };
}

export function createRemoteGit(database: Database, tenantId: string) {
  const reads = database.remoteGitReads;
  return {
    submit(input: RemoteGitInput, actor: Actor): GitRequest {
      const requester = actor.id;
      if (!requester) throw httpError(403, '需要登录账号');
      if (!validId(input.requestId) || !['list', 'switch', 'create'].includes(input.action || '') || typeof input.projectId !== 'string' || typeof input.deviceId !== 'string') throw httpError(400, '分支请求参数无效');
      if (input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.length > 2000)) throw httpError(400, '工作目录无效');
      if (input.action !== 'list' && (typeof input.branch !== 'string' || !input.branch || input.branch.length > 200 || input.branch.startsWith('-') || /[\x00-\x20]/.test(input.branch))) throw httpError(400, '分支名称无效');
      validateGitReadMode(input.action, input.refsOnly);
      const order = readOrder(input);
      const { requestId, deviceId } = input;
      // The team queue participates in share revocation and uses a separate connector receipt ID.
      if (input.action === 'list' && !database.isTeamWorkspace(tenantId)) {
        return reads.submit(tenantId, requestId, order, stored => {
          const existing = stored || database.readLegacyGitRequest(tenantId, requestId);
          return existing && checkDuplicate(existing, input, requester);
        }, () => prepareRequest(database.readDeviceGitState(tenantId, deviceId), input, requester).request);
      }
      return database.mutateTaskCenter(tenantId, data => {
        const existing = data.gitRequests?.find(r => r.id === requestId) || reads.get(tenantId, requestId);
        if (existing) return checkDuplicate(existing, input, requester);
        const { device, request } = prepareRequest(data, input, requester);
        for (const r of data.gitRequests || []) expire(r);
        if (input.action !== 'list') {
          for (const activity of [data, ...database.otherDeviceActivity(tenantId, device)]) {
            assertNoRemoteGitMutation(activity, deviceId);
            if (activity.executions?.some(j => j.deviceId === deviceId && (['queued', 'launching', 'running', 'waiting', 'unknown'].includes(j.status) || j.releaseStatus === 'releasing'))) throw httpError(409, '目标设备有任务正在执行或结果待核对，请结束后再切换分支');
          }
        }
        // Retain mutation receipts for idempotency and age out old list reads.
        data.gitRequests = (data.gitRequests || []).filter(r => r.action !== 'list' || live(r) || Date.now() - Date.parse(r.updatedAt) < 300_000);
        data.gitRequests.push(request);
        return structuredClone(request);
      });
    },
    status(id: string, actor: Actor): GitRequest {
      if (!validId(id)) throw httpError(404, '分支请求不存在');
      const read = reads.get(tenantId, id);
      const current = read || database.readLegacyGitRequest(tenantId, id);
      if (!current) throw httpError(404, '分支请求不存在');
      if (!actor.id || current.requestedBy !== actor.id) throw httpError(403, '无权查看该分支请求');
      const result = structuredClone(current); expire(result);
      if (result.status === current.status) return result;
      if (read) {
        const expired = reads.update(tenantId, id, request => {
          if (request.requestedBy !== actor.id) throw httpError(403, '无权查看该分支请求');
          expire(request);
        });
        if (!expired) throw httpError(404, '分支请求不存在');
        return expired;
      }
      return database.mutateTaskCenter(tenantId, data => {
        const r = data.gitRequests?.find(r => r.id === id);
        if (!r) throw httpError(404, '分支请求不存在');
        if (r.requestedBy !== actor.id) throw httpError(403, '无权查看该分支请求');
        expire(r); return structuredClone(r);
      });
    },
    action(input: Action, actor: Actor): GitRequest {
      if (!validId(input.requestId)) throw httpError(404, '分支请求不存在');
      const read = !actor.sharedDeviceId && reads.update(tenantId, input.requestId, request => {
        if (!actor.id || database.readDeviceOwner(tenantId, request.deviceId) !== actor.id) throw httpError(403, '只有目标设备连接器账号可以处理分支请求');
        applyAction(request, input, () => []);
      });
      if (read) return read;
      return database.mutateTaskCenter(tenantId, data => {
        const r = data.gitRequests?.find(r => (r.workerId || r.id) === input.requestId);
        if (!r) throw httpError(404, '分支请求不存在');
        const device = data.devices.find(d => d.id === r.deviceId);
        if (!actor.id || !device || device.owner !== actor.id || (device.sharedFromPersonal && actor.sharedDeviceId !== device.id)) throw httpError(403, '只有目标设备连接器账号可以处理分支请求');
        applyAction(r, input, () => [data, ...database.otherDeviceActivity(tenantId, device)]);
        return input.action === 'claim' || input.action === 'claim-read' ? { ...r, id: r.workerId || r.id } : structuredClone(r);
      });
    }
  };
}
