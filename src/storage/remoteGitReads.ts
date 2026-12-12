import type { GitRequest } from '../../shared/taskTypes.js';
import type { Connection, SqlRow } from './connection.js';

export interface GitReadOrder { scope: string; sequence: number }

const columns = 'request_id, device_id, project_id, requested_by, cwd, status, created_at, updated_at, refs_only, result, message_json';
const supersededMessage = '已改为读取该页面最新选择的目录';
const scopeMatch = 'tenant_id = ? AND device_id = ? AND project_id = ? AND requested_by = ? AND read_scope = ?';

function decode(row: SqlRow): GitRequest {
  return {
    id: String(row.request_id), deviceId: String(row.device_id), projectId: String(row.project_id), requestedBy: String(row.requested_by),
    cwd: String(row.cwd), action: 'list', status: row.status as GitRequest['status'],
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    ...(row.refs_only === 1 ? { refsOnly: true } : {}),
    ...(row.result !== null ? { result: JSON.parse(String(row.result)) as GitRequest['result'] } : {}),
    ...(row.message_json !== null ? { message: JSON.parse(String(row.message_json)) as string } : {})
  };
}

function listeners<Args extends unknown[] = []>() {
  type Listener = (...args: Args) => void;
  const groups = new Map<string, Set<Listener>>();
  return {
    subscribe(scope: string, id: string, listener: Listener) {
      const key = JSON.stringify([scope, id]), group = groups.get(key) || new Set<Listener>();
      groups.set(key, group); group.add(listener);
      return () => { group.delete(listener); if (!group.size && groups.get(key) === group) groups.delete(key); };
    },
    notify(scope: string, id: string, ...args: Args) {
      for (const listener of groups.get(JSON.stringify([scope, id])) || []) listener(...args);
    }
  };
}

// Read receipts are independent of task-center revisions. The database's existing
// transaction lock also orders ID checks against branch mutations on older storage.
export function createRemoteGitReadStore(db: Connection, transaction: <T>(fn: () => T) => T) {
  const devices = listeners(), sharedDevices = listeners<[readId?: string]>(), results = listeners();
  const get = (tenantId: string, id: string) => {
    const row = db.prepare(`SELECT ${columns} FROM remote_git_reads WHERE tenant_id = ? AND request_id = ?`).get(tenantId, id);
    return row && decode(row);
  };
  return {
    get, subscribe: devices.subscribe, subscribeResult: results.subscribe,
    subscribeShared: sharedDevices.subscribe, notifyShared: sharedDevices.notify,
    pending(tenantId: string, deviceId: string): GitRequest[] {
      return db.prepare(`SELECT ${columns} FROM remote_git_reads WHERE tenant_id = ? AND device_id = ?
        AND ((status = 'pending' AND updated_at >= ?) OR (status = 'running' AND updated_at >= ?)) ORDER BY created_at, request_id`)
        .all(tenantId, deviceId, new Date(Date.now() - 90_000).toISOString(), new Date(Date.now() - 120_000).toISOString()).map(decode);
    },
    submit(tenantId: string, id: string, order: GitReadOrder | undefined,
      resolveExisting: (stored: GitRequest | undefined) => GitRequest | undefined, create: () => GitRequest): GitRequest {
      const obsolete: string[] = [];
      let inserted = false;
      const request = transaction(() => {
        const existing = resolveExisting(get(tenantId, id));
        if (existing) return existing;
        const fresh = create();
        // The receipt outlives both the connector deadline and the browser's reconciliation window.
        db.prepare('DELETE FROM remote_git_reads WHERE tenant_id = ? AND updated_at < ?')
          .run(tenantId, new Date(Date.now() - 300_000).toISOString());
        if (order) {
          const scope = [tenantId, fresh.deviceId, fresh.projectId, fresh.requestedBy, order.scope];
          const newer = db.prepare(`SELECT 1 FROM remote_git_reads WHERE ${scopeMatch} AND read_sequence >= ? LIMIT 1`).get(...scope, order.sequence);
          if (newer) { fresh.status = 'failed'; fresh.message = supersededMessage; }
          else {
            const replaced = db.prepare(`UPDATE remote_git_reads SET status = 'failed', message_json = ?, updated_at = ?
              WHERE ${scopeMatch} AND status = 'pending' AND read_sequence < ? RETURNING request_id`)
              .all(JSON.stringify(supersededMessage), fresh.updatedAt, ...scope, order.sequence);
            for (const row of replaced) obsolete.push(String(row.request_id));
          }
        }
        db.prepare(`INSERT INTO remote_git_reads (tenant_id, request_id, device_id, project_id, requested_by, cwd, status,
          created_at, updated_at, refs_only, message_json, read_scope, read_sequence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?::boolean, ?, ?, ?)`)
          .run(tenantId, fresh.id, fresh.deviceId, fresh.projectId, fresh.requestedBy, fresh.cwd, fresh.status,
            fresh.createdAt, fresh.updatedAt, String(fresh.refsOnly === true), fresh.message === undefined ? null : JSON.stringify(fresh.message),
            order?.scope ?? null, order?.sequence ?? null);
        inserted = true;
        return fresh;
      });
      for (const oldId of obsolete) results.notify(tenantId, oldId);
      if (inserted && request.status === 'pending') devices.notify(tenantId, request.deviceId);
      return request;
    },
    update(tenantId: string, id: string, change: (request: GitRequest) => void): GitRequest | undefined {
      let changed = false;
      const result = transaction(() => {
        const request = get(tenantId, id);
        if (!request) return undefined;
        const { status, updatedAt } = request;
        change(request);
        if (status !== request.status || updatedAt !== request.updatedAt) {
          db.prepare(`UPDATE remote_git_reads SET status = ?, updated_at = ?, result = ?, message_json = ?
            WHERE tenant_id = ? AND request_id = ?`).run(request.status, request.updatedAt,
            request.result ? JSON.stringify(request.result) : null, request.message === undefined ? null : JSON.stringify(request.message), tenantId, id);
          changed = true;
        }
        return request;
      });
      if (changed && result && result.status !== 'running' && result.status !== 'pending') results.notify(tenantId, id);
      return result;
    }
  };
}
export type RemoteGitReadStore = ReturnType<typeof createRemoteGitReadStore>;
