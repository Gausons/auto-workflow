import type { TaskCenterData } from '../../shared/taskTypes.js';
import type { TaskCenterChangeIds } from '../../shared/taskCenterSync.js';
import type { Connection } from './connection.js';

type ControlState = Pick<TaskCenterData, 'devices' | 'executions' | 'directoryRequests' | 'gitRequests' | 'syncVersion'>;

// Multiple connector loops read the same version. Retain only their collections
// and check the indexed change log before using them, including for authorization.
export function createDeviceControlState(db: Connection, readTaskCenter: (tenantId: string) => TaskCenterData) {
  const cache = new Map<string, ControlState>();
  const maxCachedTenants = 16;
  const latest = db.prepare(`SELECT
    (SELECT version FROM task_center_changes WHERE tenant_id = ? ORDER BY version DESC LIMIT 1) AS version,
    EXISTS (SELECT 1 FROM team_workspaces WHERE tenant_id = ?) AS team`);
  const project = ({ syncVersion, devices, executions, directoryRequests, gitRequests }: TaskCenterData): ControlState =>
    ({ syncVersion, devices, executions: executions || [], directoryRequests, gitRequests });
  function current(tenantId: string) {
    const revision = latest.get(tenantId, tenantId);
    // Team snapshots include devices derived from active memberships and shares.
    if (revision?.team) return project(readTaskCenter(tenantId));
    const cached = cache.get(tenantId);
    if (cached && revision?.version === cached.syncVersion) return cached;
    const state = project(readTaskCenter(tenantId));
    if (!cached && cache.size >= maxCachedTenants) cache.delete(cache.keys().next().value!);
    cache.set(tenantId, state);
    return state;
  }
  function gitState(state: ControlState, deviceId: string) {
    return {
      devices: state.devices.filter(d => d.id === deviceId),
      directoryRequests: state.directoryRequests?.filter(r => r.deviceId === deviceId),
      gitRequests: state.gitRequests?.filter(r => r.deviceId === deviceId)
    };
  }
  return {
    readDeviceGitState(tenantId: string, deviceId: string) {
      const state = gitState(current(tenantId), deviceId);
      // A Git worker needs project roots and grants. A device's model catalog
      // and completed branch results can each be larger than the Git response.
      return structuredClone({
        devices: state.devices.map(device => ({ ...device, codexProjects: device.codexProjects?.map(({ id, cwd }) => ({ id, cwd })) })),
        directoryRequests: state.directoryRequests?.filter(r => r.status === 'completed'),
        gitRequests: state.gitRequests?.filter(r => r.status === 'pending' || r.status === 'running')
      });
    },
    readDeviceOwner: (tenantId: string, deviceId: string) => current(tenantId).devices.find(d => d.id === deviceId && !d.sharedFromPersonal)?.owner,
    readLegacyGitRequest: (tenantId: string, id: string) => structuredClone(current(tenantId).gitRequests?.find(r => r.id === id)),
    readDeviceControlState(tenantId: string, deviceId: string): TaskCenterData {
      const state = current(tenantId);
      return structuredClone({ ...gitState(state, deviceId), syncVersion: state.syncVersion, tasks: [], sessions: [], handoffs: [],
        executions: state.executions.filter(job => job.deviceId === deviceId || job.contextSourceDeviceId === deviceId) });
    },
    committed(tenantId: string, data: TaskCenterData, changes: TaskCenterChangeIds) {
      const cached = cache.get(tenantId);
      if (!cached) return;
      if (cached.syncVersion !== data.syncVersion! - 1) {
        cache.set(tenantId, structuredClone(project(data)));
        return;
      }
      if (changes.devices) cached.devices = structuredClone(data.devices);
      if (changes.directoryRequests) cached.directoryRequests = structuredClone(data.directoryRequests);
      if (changes.gitRequests) cached.gitRequests = structuredClone(data.gitRequests);
      if (changes.executions) cached.executions = structuredClone(data.executions || []);
      cached.syncVersion = data.syncVersion;
    }
  };
}
