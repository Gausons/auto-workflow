import { createSearchVectorStore } from './searchVectorStore.js';
import { createDeviceControlState } from './storage/deviceControlState.js';
import { createRemoteGitReadStore } from './storage/remoteGitReads.js';
import { openPostgres, postgresConfig } from './storage/postgres.js';
import type { Connection } from './storage/connection.js';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeIssueState } from './issueStore.js';
import { createWorkspaceDevices } from './workspaceDevices.js';
import { createIdentityStore } from './identity.js';
import type { IssueState } from './issueStore.js';
import type { WorkIssue } from './issueSources/types.js';
import type { Device, Execution, HistoryMessage, RemoteHistory, Session, TaskCenterData } from '../shared/taskTypes.js';
import type { SessionImage, SessionImageInfo, SessionImageList } from '../shared/historyImageTypes.js';
import { httpError } from './rbac.js';
import { FULL_HISTORY_BYTES, validateRemoteHistory } from './remoteHistory.js';
import { taskCenterCollections, type TaskCenterChangeIds } from '../shared/taskCenterSync.js';
import { changedTaskCenterIds, taskCenterChangeRetention, taskCenterState } from './taskCenterChanges.js';
import type { SessionContext } from './contextCompiler.js';
import { packSnapshot, verifySnapshot, type ContextBundle } from '@auto-workflow/context-engine';
import { verifyDetachedManifest, type DetachedManifest } from '@auto-workflow/context-engine/detached-bundle';

export interface Tenant { id: string; name: string; createdAt?: string }
export interface TenantSettings { config: Record<string, unknown>; assignmentPeople: unknown[] }
type JsonRecord = Record<string, unknown>;
type TransferUpdate = (data: TaskCenterData) => void;
const emptyTaskCenter = '{"syncVersion":0,"tasks":[],"devices":[],"sessions":[],"handoffs":[]}';
const record = (value: unknown): JsonRecord => value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
const taskCenterVersion = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const parseTaskCenter = (value: unknown): TaskCenterData => {
  const parsed = JSON.parse(String(value || emptyTaskCenter)) as TaskCenterData;
  parsed.syncVersion = taskCenterVersion(parsed.syncVersion);
  return parsed;
};

function readTaskCenterProjection<T>(project: () => T, readLegacy: () => T): T {
  try { return project(); }
  catch (error) {
    // PostgreSQL cannot decode every escape that JSON.stringify can store in a TEXT column.
    if (!(error instanceof Error) || !('code' in error) || (error.code !== '22P05' && error.code !== '22P02')) throw error;
    return readLegacy();
  }
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export function openDatabase(environment: Record<string, string | undefined>) {
  if (environment.DATABASE_DRIVER && environment.DATABASE_DRIVER !== 'postgres') throw new Error('DATABASE_DRIVER 仅支持 postgres');
  const db: Connection = openPostgres(postgresConfig(environment));
  const taskCenterListeners = new Map<string, Set<(version: number, changes: TaskCenterChangeIds) => void>>();
  let pendingHistoryIds: Set<string> | null = null;
  const readStoredCenter = (tenantId: string) => parseTaskCenter((db.prepare('SELECT payload FROM task_centers WHERE tenant_id = ?').get(tenantId) as { payload?: string } | undefined)?.payload);

  function readDevices(tenantId: string): Device[] {
    const data = readStoredCenter(tenantId);
    return data.devices.map(device => ({ ...device, cardHidden: data.hiddenDeviceIds?.includes(device.id) || false }));
  }
  const identity = createIdentityStore(db, transaction, userId => {
    // Runs inside the role/disable transaction. Streams also reconcile these
    // version changes from PostgreSQL when membership is updated by another server.
    for (const [team, devices] of workspaceDevices.revokeForUser(userId)) saveChange(team, readStoredCenter(team), { devices });
  });
  const workspaceDevices = createWorkspaceDevices(db, readDevices, mutateTaskCenter, identity.audit);
  function readTaskCenter(tenantId: string) {
    const data = readStoredCenter(tenantId);
    data.devices.push(...workspaceDevices.devices(tenantId));
    return data;
  }

  const deviceControl = createDeviceControlState(db, readTaskCenter);
  const remoteGitReads = createRemoteGitReadStore(db, transaction);

  function transaction<T>(fn: () => T): T {
    db.exec('BEGIN');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch { /* Preserve the original uncertain outcome. */ } throw error; }
  }
  function createTenant({ id, name = id, token }: { id: string; name?: string; token: string }): Tenant | undefined {
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(id)) throw new Error('租户 ID 仅支持小写字母、数字、下划线和短横线，最多 63 个字符');
    if (typeof token !== 'string' || token.length < 32) throw new Error('租户令牌至少需要 32 个字符');
    transaction(() => {
      db.prepare('INSERT INTO tenants VALUES (?, ?, ?, ?)').run(id, name, hashToken(token), new Date().toISOString());
      db.prepare('INSERT INTO tenant_settings(tenant_id) VALUES (?)').run(id);
    });
    return getTenant(id);
  }
  function getTenant(id: string): Tenant | undefined {
    return db.prepare('SELECT id, name, created_at AS createdAt FROM tenants WHERE id = ?').get(id) as unknown as Tenant | undefined;
  }
  function authenticate(token: unknown): Tenant | null {
    if (typeof token !== 'string' || !token || token.length > 512) return null;
    return db.prepare('SELECT id, name, created_at AS createdAt FROM tenants WHERE token_hash = ?').get(hashToken(token)) as unknown as Tenant || null;
  }
  function readSettings(tenantId: string): TenantSettings {
    const row = db.prepare('SELECT config, assignment_people FROM tenant_settings WHERE tenant_id = ?').get(tenantId) as unknown as { config: string; assignment_people: string } | undefined;
    if (!row) throw new Error('租户不存在');
    return { config: record(JSON.parse(row.config)), assignmentPeople: JSON.parse(row.assignment_people) as unknown[] };
  }
  function writeSettings(tenantId: string, { config, assignmentPeople }: { config?: Record<string, unknown>; assignmentPeople?: unknown[] }) {
    if (config !== undefined) db.prepare('UPDATE tenant_settings SET config = ? WHERE tenant_id = ?').run(JSON.stringify(config), tenantId);
    if (assignmentPeople !== undefined) db.prepare('UPDATE tenant_settings SET assignment_people = ? WHERE tenant_id = ?').run(JSON.stringify(assignmentPeople), tenantId);
  }
  function readState(tenantId: string, userKey: string): IssueState & { tenantId: string } {
    const result: IssueState & { tenantId: string } = { tenantId, userKey, bugs: [], updatedAt: '' };
    const stateRow = db.prepare('SELECT updated_at FROM user_states WHERE tenant_id = ? AND user_key = ?').get(tenantId, userKey) as unknown as { updated_at?: string } | undefined;
    result.updatedAt = stateRow?.updated_at || '';
    for (const row of db.prepare('SELECT payload FROM issue_items WHERE tenant_id = ? AND user_key = ? ORDER BY position').all(tenantId, userKey)) {
      result.bugs.push(JSON.parse(String(row.payload)) as WorkIssue);
    }
    return result;
  }
  function writeStateRows(tenantId: string, userKey: string, snapshot: unknown) {
    const normalized = normalizeIssueState(snapshot, userKey);
    // The database uses the exact key; legacy filesystem normalization is only used during import.
    db.prepare('INSERT INTO user_states VALUES (?, ?, ?) ON CONFLICT(tenant_id, user_key) DO UPDATE SET updated_at = excluded.updated_at')
      .run(tenantId, userKey, normalized.updatedAt);
    db.prepare('DELETE FROM issue_items WHERE tenant_id = ? AND user_key = ?').run(tenantId, userKey);
    const insert = db.prepare('INSERT INTO issue_items VALUES (?, ?, ?, ?, ?)');
    normalized.bugs.forEach((item, index) => insert.run(tenantId, userKey, String(item.id || `position-${index}`), index, JSON.stringify(item)));
  }
  function writeState(tenantId: string, userKey: string, snapshot: unknown) {
    transaction(() => writeStateRows(tenantId, userKey, snapshot));
  }
  function createStore(tenantId: string) {
    if (!getTenant(tenantId)) throw new Error('租户不存在');
    return {
      readUserState: (userKey: string) => readState(tenantId, userKey),
      writeUserState: async (userKey: string, snapshot: unknown) => writeState(tenantId, userKey, snapshot),
      // Commit synchronously, including background progress, so no cross-user debounce can drop writes.
      scheduleSave: (userKey: string, snapshot: unknown) => writeState(tenantId, userKey, snapshot),
      flushSave: async () => {},
    };
  }
  function importLegacy(rootDir: string, tenantId: string, defaults: Partial<TenantSettings> = {}) {
    const source = path.resolve(rootDir);
    if (db.prepare('SELECT 1 FROM imports WHERE tenant_id = ? AND source = ?').get(tenantId, source)) return { skipped: true, users: 0 };
    const readJson = (file: string, fallback: unknown = undefined): unknown => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback;
    const config = readJson(path.join(rootDir, '.workflow-config.json'), defaults.config || {});
    const people = readJson(path.join(rootDir, '.assignment-people.json'), defaults.assignmentPeople || []);
    const snapshots = new Map();
    for (const relative of ['.workflow-data/users', '.workflow-data/users/users']) {
      const dir = path.join(rootDir, relative);
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name, 'state.json');
        if (entry.isDirectory() && existsSync(file)) {
          const snapshot = record(readJson(file));
          if (!Array.isArray(snapshot.bugs)) throw new Error(`旧数据格式不正确：${file}`);
          if (snapshots.has(entry.name)) throw new Error(`旧数据用户目录重复：${entry.name}，请先合并重复目录`);
          snapshots.set(entry.name, snapshot);
        }
      }
    }
    transaction(() => {
      if (db.prepare('SELECT 1 FROM user_states WHERE tenant_id = ? LIMIT 1').get(tenantId)) throw new Error('目标租户已有数据，拒绝覆盖；请迁移至空租户');
      writeSettings(tenantId, { config: record(config), assignmentPeople: Array.isArray(people) ? people : Array.isArray(record(people).people) ? record(people).people as unknown[] : [] });
      for (const [userKey, snapshot] of snapshots) writeStateRows(tenantId, userKey, snapshot);
      db.prepare('INSERT INTO imports VALUES (?, ?, ?)').run(tenantId, source, new Date().toISOString());
    });
    return { skipped: false, users: snapshots.size };
  }
  function saveChange(tenantId: string, data: TaskCenterData, changes: TaskCenterChangeIds) {
    const version = data.syncVersion = (data.syncVersion || 0) + 1;
    db.prepare('INSERT INTO task_centers VALUES (?, ?) ON CONFLICT(tenant_id) DO UPDATE SET payload = excluded.payload')
      .run(tenantId, JSON.stringify({ ...data, devices: data.devices.filter(device => !device.sharedFromPersonal) }));
    db.prepare('INSERT INTO task_center_changes (tenant_id, version, changes) VALUES (?, ?, ?::jsonb)').run(tenantId, version, JSON.stringify(changes));
    db.prepare('DELETE FROM task_center_changes WHERE tenant_id = ? AND version <= ?').run(tenantId, version - taskCenterChangeRetention);
    return { tenantId, version, changes };
  }
  function mutateTaskCenter<T>(tenantId: string, update: (data: TaskCenterData) => T): T {
    const sharedReads = new Map<string, { accountId: string; readId?: string }>();
    const { result, data, events } = transaction(() => {
      const data = readTaskCenter(tenantId), before = taskCenterState(data), historyIds = new Set<string>();
      pendingHistoryIds = historyIds;
      let result: T;
      try { result = update(data); } finally { pendingHistoryIds = null; }
      const changes = changedTaskCenterIds(before, data, historyIds);
      // Shared requests live in the team queue, but their connector subscribes
      // in the personal space. Resolve the grant here and wake only after commit.
      if (changes.gitRequests) for (const request of data.gitRequests || []) {
        if (!request.workerId || request.action !== 'list' || request.status !== 'pending' || !changes.gitRequests.includes(request.id)) continue;
        const existing = sharedReads.get(request.deviceId);
        if (existing) { existing.readId = undefined; continue; } // Reconcile a batch via the normal snapshot.
        const accountId = workspaceDevices.sharedDeviceAccount(tenantId, request.deviceId);
        if (accountId) sharedReads.set(request.deviceId, { accountId, readId: request.refsOnly === true ? request.workerId : undefined });
      }
      const events = [saveChange(tenantId, data, changes)];
      // Publish device metadata and the team delta in the heartbeat transaction.
      const teams = new Map<string, string[]>();
      for (const id of changes.devices || []) {
        const device = data.devices.find(d => d.id === id);
        if (!device?.owner || device.sharedFromPersonal) continue;
        for (const share of workspaceDevices.destinations(tenantId, device.owner, id)) {
          workspaceDevices.updateMetadata(share, device);
          const ids = teams.get(share.tenantId) || [];
          ids.push(id); teams.set(share.tenantId, ids);
        }
      }
      for (const [team, devices] of teams) events.push(saveChange(team, readStoredCenter(team), { devices }));
      return { result, data, events };
    });
    deviceControl.committed(tenantId, data, events[0]!.changes);
    for (const [deviceId, { accountId, readId }] of sharedReads) remoteGitReads.notifyShared(accountId, deviceId, readId);
    for (const event of events) for (const listener of taskCenterListeners.get(event.tenantId) || []) listener(event.version, event.changes);
    return result;
  }
  // Publish an uploaded receipt and its session binding within one transaction.
  // Downloading an existing snapshot does not require a task-center mutation.
  function writeTransfer(tenantId: string, update: TransferUpdate | undefined, persist: () => boolean) {
    if (!update) return transaction(persist);
    return mutateTaskCenter(tenantId, data => {
      if (!persist()) return false;
      update(data);
      return true;
    });
  }
  function sealContextManifest(tenantId: string, executionId: string, manifest: DetachedManifest) {
    const existing = db.prepare('SELECT schema_version AS schemaVersion, manifest_digest AS digest FROM context_transfer_manifests WHERE tenant_id = ? AND execution_id = ?')
      .get(tenantId, executionId);
    if (existing) {
      if (existing.schemaVersion !== manifest.schemaVersion || existing.digest !== manifest.manifestDigest) throw httpError(409, '交接清单已冻结，不能覆盖');
      return;
    }
    db.prepare('INSERT INTO context_transfer_manifests VALUES (?, ?, ?, ?, ?, ?)')
      .run(tenantId, executionId, manifest.schemaVersion, manifest.manifestDigest, JSON.stringify(manifest), new Date().toISOString());
  }
  return {
    searchVectors: createSearchVectorStore(db, transaction),
    ping: () => { db.prepare('SELECT 1 FROM tenants LIMIT 1').get(); },
    ...identity,
    readSessionContext: (tenantId: string, id: string): SessionContext | null => {
      const row = db.prepare('SELECT payload FROM session_contexts WHERE tenant_id = ? AND id = ?').get(tenantId, id);
      return row ? JSON.parse(String(row.payload)) as SessionContext : null;
    },
    saveSessionContext: (tenantId: string, snapshot: SessionContext) => {
      db.prepare('INSERT INTO session_contexts VALUES (?, ?, ?) ON CONFLICT(tenant_id, id) DO NOTHING').run(tenantId, snapshot.id, JSON.stringify(snapshot));
    },
    recordContextTransfer: (tenantId: string, executionId: string, sourceDeviceId: string, targetDeviceId: string, snapshot: SessionContext, storageKey?: string, manifest?: DetachedManifest, update?: TransferUpdate): ContextBundle => {
      const bundle = packSnapshot(verifySnapshot(snapshot));
      if (manifest && (verifyDetachedManifest(manifest).snapshot.digest !== snapshot.digest || manifest.snapshot.id !== snapshot.id)) throw httpError(409, '交接清单与来源快照不匹配');
      writeTransfer(tenantId, update, () => {
        if (storageKey) {
          const existing = db.prepare('SELECT payload FROM session_contexts WHERE tenant_id = ? AND id = ?').get(tenantId, storageKey) as { payload: string } | undefined;
          if (existing && existing.payload !== JSON.stringify(snapshot)) throw httpError(409, '交接快照已冻结，不能覆盖');
          if (!existing) db.prepare('INSERT INTO session_contexts VALUES (?, ?, ?)').run(tenantId, storageKey, JSON.stringify(snapshot));
        }
        const prior = db.prepare('SELECT source_device_id AS sourceDeviceId, target_device_id AS targetDeviceId, snapshot_digest AS snapshotDigest, manifest_digest AS manifestDigest, status FROM context_transfers WHERE tenant_id = ? AND execution_id = ?')
          .get(tenantId, executionId) as { sourceDeviceId: string; targetDeviceId: string; snapshotDigest: string; manifestDigest: string; status: string } | undefined;
        if (prior && (prior.sourceDeviceId !== sourceDeviceId || prior.targetDeviceId !== targetDeviceId || prior.status === 'available' && (prior.snapshotDigest !== snapshot.digest || prior.manifestDigest !== bundle.manifestDigest))) throw httpError(409, '交接记录已冻结，不能覆盖');
        if (!prior) {
          const at = new Date().toISOString();
          db.prepare('INSERT INTO context_transfers(tenant_id, execution_id, source_device_id, target_device_id, snapshot_id, snapshot_digest, manifest_digest, status, failure, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)')
            .run(tenantId, executionId, sourceDeviceId, targetDeviceId, snapshot.id, snapshot.digest, bundle.manifestDigest, 'available', at, at);
        }
        else if (prior.status === 'failed') db.prepare('UPDATE context_transfers SET snapshot_id = ?, snapshot_digest = ?, manifest_digest = ?, status = ?, failure = NULL, revision = revision + 1, updated_at = ? WHERE tenant_id = ? AND execution_id = ?')
          .run(snapshot.id, snapshot.digest, bundle.manifestDigest, 'available', new Date().toISOString(), tenantId, executionId);
        if (manifest) sealContextManifest(tenantId, executionId, manifest);
        return true;
      });
      return bundle;
    },
    recordContextTransferFailure: (tenantId: string, executionId: string, sourceDeviceId: string, targetDeviceId: string, snapshotId: string, snapshotDigest: string, failure: string, update?: TransferUpdate) => {
      return writeTransfer(tenantId, update, () => {
        const prior = db.prepare('SELECT source_device_id AS sourceDeviceId, target_device_id AS targetDeviceId, status FROM context_transfers WHERE tenant_id = ? AND execution_id = ?')
          .get(tenantId, executionId) as { sourceDeviceId: string; targetDeviceId: string; status: string } | undefined;
        if (prior && (prior.sourceDeviceId !== sourceDeviceId || prior.targetDeviceId !== targetDeviceId)) throw httpError(409, '交接记录设备不匹配');
        if (prior?.status === 'available') return false;
        const at = new Date().toISOString();
        db.prepare('INSERT INTO context_transfers(tenant_id, execution_id, source_device_id, target_device_id, snapshot_id, snapshot_digest, manifest_digest, status, failure, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT(tenant_id, execution_id) DO UPDATE SET failure = excluded.failure, revision = context_transfers.revision + 1, updated_at = excluded.updated_at')
          .run(tenantId, executionId, sourceDeviceId, targetDeviceId, snapshotId, snapshotDigest, '', 'failed', failure, at, at);
        return true;
      });
    },
    readContextTransfer: (tenantId: string, executionId: string) => db.prepare('SELECT source_device_id AS sourceDeviceId, target_device_id AS targetDeviceId, snapshot_id AS snapshotId, snapshot_digest AS snapshotDigest, manifest_digest AS manifestDigest, status, failure, revision FROM context_transfers WHERE tenant_id = ? AND execution_id = ?').get(tenantId, executionId) as
      { sourceDeviceId: string; targetDeviceId: string; snapshotId: string; snapshotDigest: string; manifestDigest: string; status: string; failure: string | null; revision: number } | undefined,
    saveContextObject: (tenantId: string, executionId: string, objectDigest: string, mimeType: string, bytes: Uint8Array): void => {
      if (!/^[a-f0-9]{64}$/.test(objectDigest) || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mimeType) ||
          bytes.byteLength < 1 || bytes.byteLength > 12 * 1024 * 1024 || createHash('sha256').update(bytes).digest('hex') !== objectDigest) throw new Error('交接对象格式或摘要无效');
      transaction(() => {
        const previous = db.prepare('SELECT mime_type AS mimeType, data FROM context_transfer_objects WHERE tenant_id = ? AND execution_id = ? AND digest = ?')
          .get(tenantId, executionId, objectDigest) as { mimeType: string; data: Uint8Array } | undefined;
        if (previous) {
          if (previous.mimeType !== mimeType || !Buffer.from(previous.data).equals(Buffer.from(bytes))) throw new Error('交接对象已冻结，不能覆盖');
          return;
        }
        if (db.prepare('SELECT 1 FROM context_transfer_manifests WHERE tenant_id = ? AND execution_id = ?').get(tenantId, executionId)) throw new Error('交接清单已封存，不能添加对象');
        const current = db.prepare('SELECT COALESCE(SUM(byte_length), 0) AS total FROM context_transfer_objects WHERE tenant_id = ? AND execution_id = ?').get(tenantId, executionId) as { total: number };
        if (current.total + bytes.byteLength > 50 * 1024 * 1024) throw new Error('交接对象总量超限');
        db.prepare('INSERT INTO context_transfer_objects VALUES (?, ?, ?, ?, ?, ?, ?)').run(tenantId, executionId, objectDigest, mimeType, bytes.byteLength, Buffer.from(bytes), new Date().toISOString());
      });
    },
    readContextObject: (tenantId: string, executionId: string, objectDigest: string): { mimeType: string; bytes: Uint8Array } | null => {
      const row = db.prepare('SELECT mime_type AS mimeType, data FROM context_transfer_objects WHERE tenant_id = ? AND execution_id = ? AND digest = ?')
        .get(tenantId, executionId, objectDigest) as { mimeType: string; data: Uint8Array } | undefined;
      return row ? { mimeType: row.mimeType, bytes: row.data } : null;
    },
    readContextObjectMetadata: (tenantId: string, executionId: string, objectDigest: string): { mimeType: string; bytes: number } | null => {
      const row = db.prepare('SELECT mime_type AS mimeType, byte_length AS bytes FROM context_transfer_objects WHERE tenant_id = ? AND execution_id = ? AND digest = ?')
        .get(tenantId, executionId, objectDigest) as { mimeType: string; bytes: number } | undefined;
      return row || null;
    },
    saveContextManifest: (tenantId: string, executionId: string, manifest: DetachedManifest): void => {
      verifyDetachedManifest(manifest);
      transaction(() => {
        const receipt = db.prepare('SELECT snapshot_id AS id, snapshot_digest AS digest, status FROM context_transfers WHERE tenant_id = ? AND execution_id = ?')
          .get(tenantId, executionId);
        if (!receipt || receipt.status !== 'available' || receipt.id !== manifest.snapshot.id || receipt.digest !== manifest.snapshot.digest) throw httpError(409, '交接清单没有匹配的来源快照');
        sealContextManifest(tenantId, executionId, manifest);
      });
    },
    readContextManifest: (tenantId: string, executionId: string): DetachedManifest | null => {
      const row = db.prepare('SELECT schema_version AS schemaVersion, manifest_digest AS digest, payload FROM context_transfer_manifests WHERE tenant_id = ? AND execution_id = ?')
        .get(tenantId, executionId);
      if (!row) return null;
      const manifest = verifyDetachedManifest(JSON.parse(String(row.payload)));
      if (row.schemaVersion !== manifest.schemaVersion || row.digest !== manifest.manifestDigest) throw httpError(409, '已封存交接清单的版本或摘要不一致');
      return manifest;
    },
    readRemoteSessionHistory: (tenantId: string, sessionId: string, offset = 0, limit = 200) => {
      const row = db.prepare(`SELECT payload - 'messages' AS range,
        jsonb_array_length(payload->'messages') AS total,
        COALESCE((SELECT jsonb_agg(message ORDER BY position)
          FROM jsonb_array_elements(payload->'messages') WITH ORDINALITY AS entries(message, position)
          WHERE position > ? AND position <= ?), '[]'::jsonb) AS messages
        FROM remote_session_history WHERE tenant_id = ? AND session_id = ?`)
        .get(offset, offset + limit, tenantId, sessionId) as { range: Omit<RemoteHistory, 'messages'>; total: number; messages: HistoryMessage[] } | undefined;
      return row || null;
    },
    saveRemoteSessionImage: (tenantId: string, sessionId: string, image: SessionImage) => {
      // The caller holds the task-center transaction lock: quota and duplicate
      // checks must stay atomic with the insert and the session's image count.
      const existing = db.prepare('SELECT image_id AS id FROM remote_session_images WHERE tenant_id = ? AND session_id = ? AND record_number = ? AND image_index = ?')
        .get(tenantId, sessionId, image.record, image.index);
      if (existing?.id === image.id) return;
      if (existing) throw httpError(409, '同一记录的图片已变化，不能覆盖已同步图片');
      const size = image.dataUrl ? Buffer.from(image.dataUrl.slice(image.dataUrl.indexOf(',') + 1), 'base64').length : 0;
      const usage = db.prepare('SELECT count(*) AS count, COALESCE(sum(byte_length), 0) AS bytes FROM remote_session_images WHERE tenant_id = ? AND session_id = ?').get(tenantId, sessionId);
      if (Number(usage?.count) >= 1000 || Number(usage?.bytes) + size > 50 * 1024 * 1024) throw httpError(413, '会话图片超过 1000 张或 50 MiB 同步上限');
      const { dataUrl, ...metadata } = image;
      db.prepare('INSERT INTO remote_session_images (tenant_id, session_id, image_id, record_number, image_index, metadata, data_url, byte_length) VALUES (?, ?, ?, ?, ?, ?::jsonb, ?, ?)')
        .run(tenantId, sessionId, image.id, image.record, image.index, JSON.stringify(metadata), dataUrl || null, size);
    },
    listRemoteSessionImages: (tenantId: string, sessionId: string, offset = 0, limit = 20): SessionImageList => {
      const total = Number(db.prepare('SELECT count(*) AS count FROM remote_session_images WHERE tenant_id = ? AND session_id = ?').get(tenantId, sessionId)?.count || 0);
      const rows = db.prepare('SELECT metadata FROM remote_session_images WHERE tenant_id = ? AND session_id = ? ORDER BY record_number, image_index LIMIT ? OFFSET ?')
        .all(tenantId, sessionId, limit, offset) as unknown as Array<{ metadata: SessionImageInfo }>;
      return { images: rows.map(row => row.metadata), total, offset, limit };
    },
    readRemoteSessionImage: (tenantId: string, sessionId: string, imageId: string): SessionImage | null => {
      const row = db.prepare('SELECT metadata, data_url AS dataUrl FROM remote_session_images WHERE tenant_id = ? AND session_id = ? AND image_id = ?')
        .get(tenantId, sessionId, imageId) as { metadata: SessionImageInfo; dataUrl: string | null } | undefined;
      return row ? { ...row.metadata, ...(row.dataUrl ? { dataUrl: row.dataUrl } : {}) } : null;
    },
    // Called within mutateTaskCenter so preview bodies and their metadata commit
    // or roll back together. Unchanged heartbeats never read or rewrite bodies.
    setRemoteSessionHistory: (tenantId: string, sessionId: string, history: RemoteHistory | null) => {
      pendingHistoryIds?.add(sessionId);
      if (history) db.prepare(`INSERT INTO remote_session_history (tenant_id, session_id, payload) VALUES (?, ?, ?::jsonb)
        ON CONFLICT (tenant_id, session_id) DO UPDATE SET payload = excluded.payload`).run(tenantId, sessionId, JSON.stringify(history));
      else {
        db.prepare('DELETE FROM remote_session_history WHERE tenant_id = ? AND session_id = ?').run(tenantId, sessionId);
        db.prepare('DELETE FROM remote_history_uploads WHERE tenant_id = ? AND session_id = ?').run(tenantId, sessionId);
        db.prepare('DELETE FROM remote_session_images WHERE tenant_id = ? AND session_id = ?').run(tenantId, sessionId);
      }
    },
    // The heartbeat transaction serializes uploads with device ownership checks.
    // Readers keep the previous snapshot until the complete digest is verified.
    stageRemoteSessionHistory: (tenantId: string, sessionId: string, value: unknown): RemoteHistory | null => {
      const input = record(value);
      const { digest, offset, size, chunk } = input;
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
          !Number.isSafeInteger(offset) || Number(offset) < 0 || !Number.isSafeInteger(size) || Number(size) < 1 || Number(size) > FULL_HISTORY_BYTES ||
          typeof chunk !== 'string' || !chunk.length || chunk.length > 100000 || Number(offset) + chunk.length > Number(size) || /[\u0000\uD800-\uDFFF]/u.test(chunk)) throw httpError(400, '历史上传分片无效');
      let saved = db.prepare('SELECT digest, payload, size, complete FROM remote_history_uploads WHERE tenant_id = ? AND session_id = ?')
        .get(tenantId, sessionId) as { digest: string; payload: string; size: number; complete: boolean } | undefined;
      if (!saved || saved.digest !== digest) {
        if (offset !== 0) throw httpError(409, '历史上传已变化，请从头同步');
        saved = { digest, payload: '', size: Number(size), complete: false };
      }
      if (saved.size !== size) throw httpError(409, '历史上传长度不一致');
      if (saved.complete) {
        const published = db.prepare('SELECT payload FROM remote_session_history WHERE tenant_id = ? AND session_id = ?').get(tenantId, sessionId) as { payload: RemoteHistory } | undefined;
        if (!published) throw httpError(409, '已上传历史不可用，请重新同步');
        return published.payload;
      }
      if (Number(offset) < saved.payload.length) {
        if (saved.payload.slice(Number(offset), Number(offset) + chunk.length) !== chunk) throw httpError(409, '历史上传分片冲突');
        return null;
      }
      if (offset !== saved.payload.length) throw httpError(409, '历史上传缺少前序分片');
      const payload = saved.payload + chunk;
      if (Buffer.byteLength(payload) > FULL_HISTORY_BYTES) throw httpError(413, '会话正文超过 64 MiB 同步上限');
      const complete = payload.length === size;
      let history: RemoteHistory | null = null;
      if (complete) {
        if (createHash('sha256').update(payload).digest('hex') !== digest) throw httpError(400, '历史上传校验失败');
        let parsed: unknown;
        try { parsed = JSON.parse(payload); } catch { throw httpError(400, '历史上传正文不是有效 JSON'); }
        history = validateRemoteHistory(parsed);
        if (history.format !== 2 || history.offset !== 0) throw httpError(400, '历史上传必须包含从头读取的正文');
      }
      db.prepare(`INSERT INTO remote_history_uploads VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (tenant_id, session_id) DO UPDATE SET digest = excluded.digest, payload = excluded.payload, size = excluded.size, complete = excluded.complete`)
        .run(tenantId, sessionId, digest, complete ? '' : payload, size, complete ? 'true' : 'false');
      return history;
    },
    isTeamWorkspace: (tenantId: string) => Boolean(db.prepare('SELECT 1 FROM team_workspaces WHERE tenant_id = ?').get(tenantId)),
    readTaskCenter,
    remoteGitReads,
    readDeviceOwner: deviceControl.readDeviceOwner,
    readDeviceGitState: deviceControl.readDeviceGitState,
    readLegacyGitRequest: deviceControl.readLegacyGitRequest,
    readDeviceControlState: deviceControl.readDeviceControlState,
    readTaskCenterVersion: (tenantId: string) => readTaskCenterProjection(() => taskCenterVersion(db.prepare(
      "SELECT payload::json -> 'syncVersion' AS version FROM task_centers WHERE tenant_id = ?"
    ).get(tenantId)?.version), () => readTaskCenter(tenantId).syncVersion || 0),
    readConversationExecutionCandidates: (tenantId: string) => readTaskCenterProjection(() => {
      const rows = db.prepare(`
        SELECT job AS execution
        FROM task_centers
        CROSS JOIN LATERAL json_array_elements(NULLIF((payload::json -> 'executions')::text, 'null')::json)
          WITH ORDINALITY AS entries(job, position)
        WHERE tenant_id = ?
          AND job ->> 'status' = 'queued'
          AND job ->> 'deviceId' = 'local'
          AND NULLIF(job ->> 'contextSourceDeviceId', '') <> 'local'
          AND NULLIF(job ->> 'resumeSessionId', '') IS NULL
          AND NULLIF(job ->> 'resumeThreadId', '') IS NULL
        ORDER BY position
      `).all(tenantId) as unknown as Array<{ execution: Execution }>;
      return rows.map(row => row.execution);
    }, () => readTaskCenter(tenantId).executions || []),
    readConversationSessionCandidates: (tenantId: string) => readTaskCenterProjection(() => {
      const rows = db.prepare(`
        SELECT session AS pending
        FROM task_centers
        CROSS JOIN LATERAL json_array_elements(NULLIF((payload::json -> 'sessions')::text, 'null')::json)
          WITH ORDINALITY AS entries(session, position)
        WHERE tenant_id = ?
          AND session ->> 'source' = 'conversation'
          AND (
            session ->> 'status' = 'preparing'
            OR (session ->> 'status' = 'ready' AND NULLIF(session ->> 'pendingMessage', '') IS NOT NULL)
          )
        ORDER BY position
      `).all(tenantId) as unknown as Array<{ pending: Session }>;
      return rows.map(row => row.pending);
    }, () => readTaskCenter(tenantId).sessions),
    hasRunningGroupChat: (tenantId: string) => readTaskCenterProjection(() => Boolean(db.prepare(`
      SELECT 1
      FROM task_centers
      CROSS JOIN LATERAL json_array_elements(NULLIF((payload::json -> 'groupChatRooms')::text, 'null')::json) AS rooms(room)
      WHERE tenant_id = ? AND room -> 'round' ->> 'status' = 'running'
      LIMIT 1
    `).get(tenantId)), () => Boolean(readTaskCenter(tenantId).groupChatRooms?.some(room => room.round?.status === 'running'))),
    readTaskCenterChanges: (tenantId: string, since: number) => transaction(() => {
      const data = readTaskCenter(tenantId), version = data.syncVersion || 0;
      if (since === version) return { data, version, reset: false, changes: {} as TaskCenterChangeIds };
      if (since > version || version - since > taskCenterChangeRetention) return { data, version, reset: true, changes: {} as TaskCenterChangeIds };
      const rows = db.prepare('SELECT version, changes FROM task_center_changes WHERE tenant_id = ? AND version > ? AND version <= ? ORDER BY version')
        .all(tenantId, since, version) as unknown as Array<{ version: number; changes: TaskCenterChangeIds }>;
      if (rows.length !== version - since || rows.some((row, index) => row.version !== since + index + 1)) return { data, version, reset: true, changes: {} as TaskCenterChangeIds };
      const changes: TaskCenterChangeIds = {};
      for (const key of taskCenterCollections) {
        const ids = [...new Set(rows.flatMap(row => row.changes[key] || []))];
        if (ids.length) changes[key] = ids;
      }
      return { data, version, reset: false, changes };
    }),
    mutateTaskCenter, workspaceDevices,
    bindConnectorDevice(token: string, deviceId: string) {
      const key = hashToken(token);
      db.prepare('UPDATE device_connector_sessions SET device_id = ? WHERE token_hash = ? AND device_id IS NULL').run(deviceId, key);
      if (db.prepare('SELECT device_id FROM device_connector_sessions WHERE token_hash = ?').get(key)?.device_id !== deviceId) throw httpError(403, '连接器凭据属于其他设备');
    },
    otherDeviceActivity(tenantId: string, device: Device) {
      return workspaceDevices.otherSpaces(tenantId, device).map(id => {
        const data = readStoredCenter(id);
        return { executions: (data.executions || []).filter(job => job.deviceId === device.id),
          gitRequests: (data.gitRequests || []).filter(r => r.deviceId === device.id) };
      });
    },
    subscribeTaskCenter: (tenantId: string, listener: (version: number, changes: TaskCenterChangeIds) => void) => {
      let listeners = taskCenterListeners.get(tenantId);
      if (!listeners) { listeners = new Set(); taskCenterListeners.set(tenantId, listeners); }
      listeners.add(listener);
      return () => { listeners!.delete(listener); if (!listeners!.size) taskCenterListeners.delete(tenantId); };
    },
    createTenant, getTenant, authenticate, readSettings, writeSettings, createStore, importLegacy,
    listTenants: () => db.prepare('SELECT id, name, created_at AS createdAt FROM tenants ORDER BY id').all() as unknown as Tenant[],
    rotateToken: (id: string, token: string) => {
      if (!getTenant(id)) throw new Error('租户不存在');
      if (typeof token !== 'string' || token.length < 32) throw new Error('租户令牌至少需要 32 个字符');
      db.prepare('UPDATE tenants SET token_hash = ? WHERE id = ?').run(hashToken(token), id);
    },
    close: () => { taskCenterListeners.clear(); db.close(); }
  };
}
