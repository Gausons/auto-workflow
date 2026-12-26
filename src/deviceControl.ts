import type { IncomingMessage, ServerResponse } from 'node:http';
import type { openDatabase } from './database.js';
import { sharedDeviceScopes } from './sharedDeviceWork.js';
import { httpError, permissionsFor } from './rbac.js';
import type { GitRequest, TaskCenterData } from '../shared/taskTypes.js';

// Notifications contain no commands. Claims and durable receipts remain the
// authority for execution; reconnects always reconcile the current device state.
function controlKey(data: TaskCenterData, deviceId: string) {
  return JSON.stringify([
    data.executions.filter(job => job.deviceId === deviceId || job.contextSourceDeviceId === deviceId)
      .filter(job => job.status === 'queued' || job.deviceId === deviceId && job.control)
      .map(job => [job.id, job.status === 'queued', job.control?.id, job.contextTransferError, job.contextId]),
    data.directoryRequests?.filter(item => item.deviceId === deviceId && item.status === 'pending').map(item => item.id),
    data.gitRequests?.filter(item => item.deviceId === deviceId && ['pending', 'running'].includes(item.status)).map(item => [item.id, item.status])
  ]);
}

function requestDeviceId(params: URLSearchParams) {
  const deviceId = params.get('deviceId');
  if (!deviceId || deviceId === 'local' || !/^[a-zA-Z0-9_-]{1,80}$/.test(deviceId) || params.getAll('deviceId').length !== 1) throw httpError(400, '设备标识无效');
  return deviceId;
}

function assertOwner(data: Pick<TaskCenterData, 'devices'>, deviceId: string, userId: string) {
  const device = data.devices.find(item => item.id === deviceId);
  if (!device) throw httpError(404, '设备不存在');
  if (device.owner !== userId) throw httpError(403, '只有目标设备连接器账号可以读取控制状态');
  if (device.sharedFromPersonal) throw httpError(403, '共享设备使用个人空间的连接器领取任务');
}

const workerRequest = (request: GitRequest) => request.workerId ? { ...request, id: request.workerId } : request;

export function createDeviceControl(database: ReturnType<typeof openDatabase>, tenantId: string) {
  const connections = new Set<ServerResponse>();
  const controlState = (deviceId: string, userId: string, boundDevice: string | undefined, gitOnly: boolean): TaskCenterData => {
    const readState = (space: string): TaskCenterData => gitOnly
      ? { ...database.readDeviceGitState(space, deviceId), tasks: [], sessions: [], handoffs: [], executions: [] }
      : database.readDeviceControlState(space, deviceId);
    const state = readState(tenantId);
    assertOwner(state, deviceId, userId);
    const gitRequests = (state.gitRequests || []).map(workerRequest);
    const directoryRequests = state.directoryRequests || [];
    if (boundDevice === undefined || boundDevice === deviceId) {
      for (const scope of sharedDeviceScopes(database, tenantId, userId, deviceId, readState)) {
        if (!scope.devices.has(deviceId)) continue;
        state.executions.push(...scope.data.executions);
        directoryRequests.push(...(scope.data.directoryRequests || []));
        gitRequests.push(...(scope.data.gitRequests || []).map(workerRequest));
      }
    }
    return { ...state, directoryRequests, gitRequests };
  };
  const snapshot = (params: URLSearchParams, userId: string, boundDevice?: string) => {
    const deviceId = requestDeviceId(params);
    const state = controlState(deviceId, userId, boundDevice, params.get('scope') === 'git');
    return { ...state, gitRequests: [...(state.gitRequests || []), ...database.remoteGitReads.pending(tenantId, deviceId)] };
  };
  function subscribe(params: URLSearchParams, userId: string, send: (version: number, scope?: 'git', readId?: string) => void, onError: (error: unknown) => void,
    boundDevice?: string | (() => string | undefined)) {
    const deviceId = requestDeviceId(params);
    const binding = () => typeof boundDevice === 'function' ? boundDevice() : boundDevice;
    let key: string | undefined, version = 0;
    let pending = new Set<string>();
    const newReads = () => {
      const requests = database.remoteGitReads.pending(tenantId, deviceId).filter(item => item.status === 'pending');
      const added = requests.filter(item => !pending.has(item.id));
      pending = new Set(requests.map(item => item.id));
      return added;
    };
    const sendReads = (added: GitRequest[], bound: string | undefined) => {
      if (!added.length) return;
      const single = added.length === 1 && (bound === undefined || bound === deviceId) ? added[0] : undefined;
      send(version, 'git', single?.action === 'list' && single.refsOnly === true ? single.id : undefined);
    };
    const check = () => {
      const bound = binding();
      const state = controlState(deviceId, userId, bound, false);
      const next = controlKey(state, deviceId), added = newReads();
      version = state.syncVersion || 0;
      if (key !== next) { key = next; send(version); }
      else sendReads(added, bound);
    };
    const unsubscribe = database.subscribeTaskCenter(tenantId, (updated, changes) => {
      // Independent server processes can advance the version without calling this listener.
      if (updated === version + 1 && !changes.executions && !changes.directoryRequests && !changes.gitRequests && !changes.devices?.includes(deviceId)) {
        version = updated; return;
      }
      try { check(); } catch (error) { onError(error); }
    });
    const wakeGit = (shared: boolean, readId?: string) => {
      try {
        const bound = binding();
        if (shared && bound !== undefined && bound !== deviceId) return;
        if (database.readDeviceOwner(tenantId, deviceId) !== userId) throw httpError(403, '只有目标设备连接器账号可以读取控制状态');
        if (shared) send(version, 'git', readId);
        else sendReads(newReads(), bound);
      } catch (error) { onError(error); }
    };
    const unsubscribeGit = database.remoteGitReads.subscribe(tenantId, deviceId, () => wakeGit(false));
    const unsubscribeShared = database.remoteGitReads.subscribeShared(userId, deviceId, readId => wakeGit(true, readId));
    const close = () => { unsubscribe(); unsubscribeGit(); unsubscribeShared(); };
    try { check(); } catch (error) { close(); throw error; }
    return { check, close };
  }
  return {
    snapshot, subscribe,
    syncSnapshot(userId: string, boundDevice?: string): TaskCenterData {
      const readSync = (id: string) => database.readTaskCenter(id, { compact: true });
      const data = readSync(tenantId);
      const devices = data.devices.filter(device => device.owner === userId && !device.sharedFromPersonal)
        .map(device => ({ ...device, online: Date.now() - Date.parse(device.lastSeen) < 90_000 }));
      const owned = new Set(devices.map(device => device.id));
      const handoffs = data.handoffs.filter(handoff => owned.has(handoff.deviceId));
      const targets = new Set(handoffs.map(handoff => handoff.targetSessionId));
      // Sync needs the native session ID to save reference packets. Collaboration
      // prompts are delivered through the selected device's control endpoint.
      const sessions = data.sessions.filter(session => owned.has(session.deviceId) && targets.has(session.id))
        .map(({ id, nativeId, deviceId, agent, title, cwd, updatedAt }) => ({ id, nativeId, deviceId, agent, title, cwd, updatedAt }));
      for (const scope of sharedDeviceScopes(database, tenantId, userId, boundDevice, readSync)) {
        const packets = scope.data.handoffs.filter(h => scope.devices.has(h.deviceId));
        handoffs.push(...packets);
        const referenced = new Set(packets.map(h => h.targetSessionId));
        for (const s of scope.data.sessions) if (scope.devices.has(s.deviceId) && referenced.has(s.id)) {
          sessions.push({ id: s.id, nativeId: s.nativeId, deviceId: s.deviceId, agent: s.agent, title: s.title, cwd: s.cwd, updatedAt: s.updatedAt });
        }
      }
      return { syncVersion: data.syncVersion, tasks: [], devices, sessions, handoffs,
        executions: (data.executions || []).filter(job => !job.collaborationId && (owned.has(job.deviceId) || owned.has(job.contextSourceDeviceId || ''))),
        directoryRequests: data.directoryRequests?.filter(item => owned.has(item.deviceId)),
        gitRequests: [...(data.gitRequests || []).filter(item => owned.has(item.deviceId)), ...devices.flatMap(device => database.remoteGitReads.pending(tenantId, device.id))] };
    },
    close() { for (const response of connections) response.end(); },
    async serve(req: IncomingMessage, res: ServerResponse, params: URLSearchParams, userId: string) {
      const token = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || '')?.[1];
      const authorize = () => {
        const principal = database.authenticateSession(token);
        if (!principal || principal.tenant.id !== tenantId || principal.user.id !== userId || !permissionsFor(principal.user.role).includes('work.execute')) throw httpError(403, '设备控制权限已失效');
        return principal;
      };
      const subscription = subscribe(params, userId, (version, scope) => {
        if (res.destroyed || res.writableEnded) return;
        authorize();
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
          connections.add(res);
        }
        if (!res.write(`event: device-control\ndata: ${JSON.stringify({ version, scope })}\n\n`)) res.end();
      }, () => res.end(), () => authorize().connectorDeviceId);
      const timer = setInterval(() => {
        try {
          authorize();
          subscription.check(); // Includes changes committed by another server process.
          if (!res.destroyed && !res.writableEnded && !res.write(': keep-alive\n\n')) res.end();
        } catch { res.end(); }
      }, 15_000);
      timer.unref();
      await new Promise<void>(resolve => {
        const close = () => {
          clearInterval(timer); subscription.close(); connections.delete(res);
          req.off('aborted', close); res.off('close', close); resolve();
        };
        req.once('aborted', close); res.once('close', close);
        if (res.destroyed || res.writableEnded) close();
      });
    }
  };
}
