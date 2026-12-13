import { normalizeIssueState, type IssueState } from '../issueStore.js';
import type { WorkIssue } from '../issueSources/types.js';
import { httpError } from '../rbac.js';
import type { Connection } from './connection.js';

const batchSize = 500;

export function createIssueStorage(db: Connection, transaction: <T>(fn: () => T) => T) {
  function revision(tenantId: string, userKey: string) {
    return Number(db.prepare('SELECT revision FROM user_states WHERE tenant_id = ? AND user_key = ?').get(tenantId, userKey)?.revision ?? 0);
  }
  function read(tenantId: string, userKey: string): IssueState & { tenantId: string; revision: number } {
    // One statement keeps the version and ordered rows on the same PostgreSQL snapshot.
    const rows = db.prepare(`SELECT s.updated_at, s.revision, i.payload FROM user_states s
      LEFT JOIN issue_items i ON i.tenant_id = s.tenant_id AND i.user_key = s.user_key
      WHERE s.tenant_id = ? AND s.user_key = ? ORDER BY i.position`).all(tenantId, userKey);
    const bugs: WorkIssue[] = [];
    for (const row of rows) if (row.payload !== null) bugs.push(JSON.parse(String(row.payload)) as WorkIssue);
    return { tenantId, userKey, bugs, updatedAt: String(rows[0]?.updated_at ?? ''), revision: Number(rows[0]?.revision ?? 0) };
  }

  // The caller holds a transaction covering both the revision and every batch.
  function writeStateRows(tenantId: string, userKey: string, snapshot: unknown, expectedRevision = 0) {
    const normalized = normalizeIssueState(snapshot, userKey);
    const saved = expectedRevision === 0
      ? db.prepare(`INSERT INTO user_states (tenant_id, user_key, updated_at) VALUES (?, ?, ?)
          ON CONFLICT (tenant_id, user_key) DO NOTHING RETURNING revision`).get(tenantId, userKey, normalized.updatedAt)
      : db.prepare(`UPDATE user_states SET updated_at = ?, revision = revision + 1
          WHERE tenant_id = ? AND user_key = ? AND revision = ? RETURNING revision`).get(normalized.updatedAt, tenantId, userKey, expectedRevision);
    if (!saved) throw httpError(409, '缺陷数据已在其他位置更新，请刷新后核对');
    db.prepare('DELETE FROM issue_items WHERE tenant_id = ? AND user_key = ?').run(tenantId, userKey);
    for (let start = 0; start < normalized.bugs.length; start += batchSize) {
      const batch = normalized.bugs.slice(start, start + batchSize);
      const values = batch.map(() => '(?, ?, ?, ?, ?)').join(', ');
      const params = batch.flatMap((item, offset) => {
        const position = start + offset;
        return [tenantId, userKey, String(item.id || `position-${position}`), position, JSON.stringify(item)];
      });
      db.prepare(`INSERT INTO issue_items (tenant_id, user_key, item_id, position, payload) VALUES ${values}`).run(...params);
    }
    return Number(saved.revision);
  }
  function createStore(tenantId: string) {
    const readRevision = (userKey: string) => revision(tenantId, userKey);
    const save = (userKey: string, snapshot: unknown, expectedRevision = readRevision(userKey)) =>
      transaction(() => writeStateRows(tenantId, userKey, snapshot, expectedRevision));
    return {
      readRevision,
      readUserState: (userKey: string) => read(tenantId, userKey),
      writeUserState: async (userKey: string, snapshot: unknown, expectedRevision?: number) => save(userKey, snapshot, expectedRevision),
      scheduleSave: save,
      flushSave: async () => {},
    };
  }
  return { createStore, writeStateRows };
}
