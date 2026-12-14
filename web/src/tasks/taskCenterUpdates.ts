import { useEffect } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiRequest, ApiError, subscribeTaskCenterUpdates } from '../api/client.js';
import { applyTaskCenterDelta, type TaskCenterDelta } from '../../../shared/taskCenterSync.js';
import type { TaskCenterData } from '../../../shared/taskTypes.js';

const subscriptions = new WeakMap<QueryClient, { users: number; stop(): void }>();
const snapshotKey = ['task-center', 'snapshot'] as const;
const denied = (error: unknown) => error instanceof ApiError && [401, 403].includes(error.status);
const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
  const timer = setTimeout(finish, ms);
  signal.addEventListener('abort', finish, { once: true });
  if (signal.aborted) finish();
});

function refreshDetails(client: QueryClient, delta: TaskCenterDelta, previous: TaskCenterData) {
  if (delta.reset) {
    void client.invalidateQueries({ queryKey: ['history'] });
    void client.invalidateQueries({ queryKey: ['task-center', 'session'] });
    void client.invalidateQueries({ queryKey: ['task-center', 'targets'] });
    void client.invalidateQueries({ queryKey: ['group-chat-targets'] });
    return;
  }
  const changedSessions = new Set(delta.changedIds.sessions || []);
  const local = new Map(previous.sessions.filter(session => session.deviceId === 'local').map(session => [session.id, JSON.stringify(session)]));
  for (const session of delta.changes.sessions?.upsert || []) if (session.deviceId === 'local') {
    if (local.get(session.id) !== JSON.stringify(session)) changedSessions.add(session.id);
    local.delete(session.id);
  }
  for (const id of local.keys()) changedSessions.add(id);
  if (changedSessions.size) {
    void client.invalidateQueries({ queryKey: ['history', 'list'] });
    for (const id of changedSessions) {
      void client.invalidateQueries({ queryKey: ['history', 'detail', id] });
      void client.invalidateQueries({ queryKey: ['task-center', 'session', id] });
    }
  }
  if (delta.changedIds.devices?.length) void client.invalidateQueries({ queryKey: ['history', 'targets'] });
  const devicePatch = delta.changes.devices;
  let visibilityChanged = Boolean(devicePatch?.removed.length);
  let projectsChanged = false;
  for (const device of devicePatch?.upsert || []) {
    const old = previous.devices.find(item => item.id === device.id);
    if (!old || Boolean(device.cardHidden) !== Boolean(old.cardHidden)) {
      visibilityChanged = true;
      break;
    }
    // History providers can stay the same while a connector rediscovers an executable Agent.
    if (!device.cardHidden && JSON.stringify(device.codexProjects || []) !== JSON.stringify(old.codexProjects || [])) projectsChanged = true;
  }
  if (visibilityChanged || projectsChanged) {
    void client.invalidateQueries({ queryKey: ['group-chat-targets'] });
    void client.invalidateQueries({ queryKey: ['task-center', 'targets'] });
    if (visibilityChanged && !changedSessions.size) void client.invalidateQueries({ queryKey: ['history', 'list'] });
  }
  if (delta.changes.executions) for (const execution of delta.changes.executions.upsert) {
    const id = execution.conversationId || execution.historySessionId;
    if (id) void client.invalidateQueries({ queryKey: ['history', 'continue', id] });
  }
}

export function useTaskCenterUpdates(active: boolean, syncVersion: number | undefined) {
  const client = useQueryClient();
  const ready = Number.isSafeInteger(syncVersion);
  useEffect(() => {
    if (!active || !ready) return;
    const existing = subscriptions.get(client);
    const release = () => {
      const shared = subscriptions.get(client);
      if (shared && --shared.users === 0) { subscriptions.delete(client); shared.stop(); }
    };
    if (existing) { existing.users++; return release; }
    const controller = new AbortController(), { signal } = controller;
    subscriptions.set(client, { users: 1, stop: () => controller.abort() });
    let targetVersion = client.getQueryData<TaskCenterData>(snapshotKey)?.syncVersion || 0;
    let reset = false, syncing: Promise<void> | null = null;
    const synchronize = () => {
      if (syncing || signal.aborted) return;
      syncing = (async () => {
        let delay = 500;
        while (!signal.aborted) {
          const base = client.getQueryData<TaskCenterData>(snapshotKey);
          if (!base || (!reset && (base.syncVersion || 0) >= targetVersion)) return;
          try {
            // Prevent an older full read from replacing a newer incremental result.
            await client.cancelQueries({ queryKey: snapshotKey, exact: true });
            const since = client.getQueryData<TaskCenterData>(snapshotKey)?.syncVersion || 0;
            const requestedTarget = targetVersion;
            const delta = await apiRequest<TaskCenterDelta>(`/api/task-center/changes?since=${since}`, { signal });
            if (signal.aborted) return;
            if (delta.fromVersion !== since || !Number.isSafeInteger(delta.version) || delta.version < 0 || (!delta.reset && delta.version < since)) throw new Error('同步响应版本无效');
            if (!delta.reset && delta.version === since && targetVersion > since) throw new Error('同步响应尚未包含已通知的变更');
            await client.cancelQueries({ queryKey: snapshotKey, exact: true });
            let previous: TaskCenterData | undefined;
            client.setQueryData<TaskCenterData>(snapshotKey, current => {
              if (!current || (current.syncVersion || 0) !== since) return current;
              previous = current;
              return applyTaskCenterDelta(current, delta);
            });
            if (previous) {
              reset = false;
              targetVersion = delta.reset && targetVersion === requestedTarget ? delta.version : Math.max(targetVersion, delta.version);
              refreshDetails(client, delta, previous);
            }
            delay = 500;
          } catch (error) {
            if (signal.aborted) return;
            if (denied(error)) { controller.abort(); void client.invalidateQueries({ queryKey: ['app', 'bootstrap'] }); return; }
            await pause(delay, signal);
            delay = Math.min(delay * 2, 10_000);
          }
        }
      })().finally(() => {
        syncing = null;
        const current = client.getQueryData<TaskCenterData>(snapshotKey);
        if (!signal.aborted && current && (reset || (current.syncVersion || 0) < targetVersion)) synchronize();
      });
    };
    const run = async () => {
      let delay = 500;
      while (!signal.aborted) {
        try {
          const since = client.getQueryData<TaskCenterData>(snapshotKey)?.syncVersion || 0;
          await subscribeTaskCenterUpdates(since, (version, update) => {
            if (signal.aborted) return;
            if (update.reset) reset = true;
            targetVersion = Math.max(targetVersion, version);
            synchronize();
          }, signal);
          delay = 500;
        } catch (error) {
          if (signal.aborted) return;
          if (denied(error)) { controller.abort(); void client.invalidateQueries({ queryKey: ['app', 'bootstrap'] }); return; }
        }
        // Clean EOF also needs backoff; a closing server must not create a busy loop.
        await pause(delay, signal);
        delay = Math.min(delay * 2, 10_000);
      }
    };
    void run();
    return release;
  }, [active, client, ready]);
}
