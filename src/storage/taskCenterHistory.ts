import type { Session, TaskCenterData } from '../../shared/taskTypes.js';
import type { Connection } from './connection.js';

const emptyTaskCenter = '{"syncVersion":0,"tasks":[],"devices":[],"sessions":[],"handoffs":[]}';
type StoredCenter = Omit<TaskCenterData, 'sessions'> & { sessions: (Session | string)[] };
type CenterRead = { data: TaskCenterData; loaded: Set<string>; omitted: Map<number, string> };

export const taskCenterVersion = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const syncedHistory = (session: Session) => session.recordMode === 'synced' && !session.source && session.deviceId !== 'local';
const historyId = (id: string) => /^[a-f0-9]{64}$/.test(id);

export function createTaskCenterHistory(db: Connection) {
  // One statement keeps references and their contents on the same MVCC snapshot.
  // An empty selection is sufficient for control-state reads and empty heartbeats.
  function read(tenantId: string, ids?: string[], compact = false): CenterRead {
    const selected = ids && new Set(ids.filter(historyId));
    const base = 'SELECT payload, NULL::text AS session_id, NULL::text AS excerpt FROM task_centers WHERE tenant_id = ?';
    const rows = selected?.size === 0 ? db.prepare(base).all(tenantId) : db.prepare(`${base}
      UNION ALL SELECT metadata, session_id, ${compact ? 'NULL::text' : 'excerpt'}
      FROM task_center_history_sessions WHERE tenant_id = ?
      ${selected ? 'AND session_id IN (SELECT json_array_elements_text(?::json))' : ''}`)
      .all(tenantId, tenantId, ...(selected ? [JSON.stringify([...selected])] : []));
    const payload = rows.find(row => row.session_id === null)?.payload;
    const stored = JSON.parse(String(payload || emptyTaskCenter)) as StoredCenter;
    stored.syncVersion = taskCenterVersion(stored.syncVersion);
    const history = new Map(rows.filter(row => row.session_id !== null).map(row => [row.session_id, row]));
    const sessions: Session[] = [], loaded = new Set<string>(), omitted = new Map<number, string>();
    for (const [index, item] of stored.sessions.entries()) {
      if (typeof item !== 'string') {
        if (compact && syncedHistory(item)) delete item.excerpt;
        sessions.push(item);
      } else if (selected && !selected.has(item)) {
        omitted.set(index, item);
      } else {
        const row = history.get(item);
        if (!row) throw new Error('任务中心同步会话缺失');
        const session = JSON.parse(String(row.payload)) as Session;
        if (session.id !== item) throw new Error('任务中心同步会话标识不匹配');
        if (row.excerpt !== null) session.excerpt = JSON.parse(String(row.excerpt));
        sessions.push(session);
        loaded.add(item);
      }
    }
    return { data: { ...stored, sessions }, loaded, omitted };
  }

  // Only in-place updates and appends may use a scoped read for a write.
  // All writes, including the initial split, share the center's transaction.
  function save(tenantId: string, { data, loaded, omitted }: CenterRead, changed: string[] = []) {
    const dirty = new Set(changed), writes: Session[] = [];
    const sessions: (Session | string)[] = [];
    let next = 0;
    for (let index = 0; index < data.sessions.length + omitted.size; index++) {
      const reference = omitted.get(index);
      if (reference !== undefined) { sessions.push(reference); continue; }
      const session = data.sessions[next++];
      if (syncedHistory(session) && historyId(session.id)) {
        sessions.push(session.id);
        if (!loaded.delete(session.id) || dirty.has(session.id)) writes.push(session);
      } else sessions.push(session);
    }
    if (next !== data.sessions.length) throw new Error('任务中心同步会话顺序冲突');
    for (let start = 0; start < writes.length; start += 100) {
      const batch = writes.slice(start, start + 100);
      db.prepare(`INSERT INTO task_center_history_sessions (tenant_id, session_id, metadata, excerpt)
        VALUES ${batch.map(() => '(?, ?, ?, ?)').join(',')}
        ON CONFLICT (tenant_id, session_id) DO UPDATE SET metadata = excluded.metadata, excerpt = excluded.excerpt`)
        .run(...batch.flatMap(({ excerpt, ...metadata }) => [tenantId, metadata.id, JSON.stringify(metadata), JSON.stringify(excerpt) ?? null]));
    }
    if (loaded.size) db.prepare(`DELETE FROM task_center_history_sessions WHERE tenant_id = ?
      AND session_id IN (SELECT json_array_elements_text(?::json))`).run(tenantId, JSON.stringify([...loaded]));
    db.prepare('INSERT INTO task_centers (tenant_id, payload) VALUES (?, ?) ON CONFLICT(tenant_id) DO UPDATE SET payload = excluded.payload')
      .run(tenantId, JSON.stringify({ ...data, sessions, devices: data.devices.filter(device => !device.sharedFromPersonal) }));
  }
  return { read, save };
}
