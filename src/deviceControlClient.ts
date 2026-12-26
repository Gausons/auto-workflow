import { setTimeout as delay } from 'node:timers/promises';
import { realtimeEvent, realtimeMaxPayload, realtimeProtocol, realtimeUrl, type SendExecutionFeedback } from '../shared/realtime.js';
import { parseWindowTarget } from '../shared/windowShare.js';
import { createDeviceReconnectBackoff } from './deviceReconnect.js';
import { openDeviceSocket } from './deviceTransport.js';

type WakeDevice = (scope?: 'control' | 'git', readId?: string) => void;
const gitReadId = (value: unknown) => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value) ? value : undefined;

export async function connectDeviceUpdates(options: {
  url: URL; token: string; deviceId: string; signal: AbortSignal; wake: WakeDevice;
  onFeedback?: (send: SendExecutionFeedback | undefined) => void; onReady?: () => void;
  onWindowRequest?: (requestId: string, agent: string) => void;
}) {
  if (options.signal.aborted) return;
  const socket = openDeviceSocket(realtimeUrl(options.url), realtimeProtocol);
  await new Promise<void>((resolve, reject) => {
    let ended = false, sequence = 0, ready = false;
    const pending = new Map<string, { resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
    let timer = setTimeout(() => finish(new Error('设备实时连接认证超时')), 15_000);
    const finish = (error?: Error) => {
      if (ended) return;
      ended = true; clearTimeout(timer); options.onFeedback?.(undefined);
      options.signal.removeEventListener('abort', abort);
      socket.removeEventListener('open', open); socket.removeEventListener('message', message);
      socket.removeEventListener('error', failed); socket.removeEventListener('close', close);
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error || new Error('实时连接已断开，执行回报保留待重试')); }
      pending.clear(); socket.close();
      if (error) reject(error); else resolve();
    };
    const feedback: SendExecutionFeedback = input => new Promise<void>((done, fail) => {
      if (!ready || ended || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > realtimeMaxPayload) { fail(new Error('实时连接暂不可用，执行回报保留待重试')); return; }
      const id = String(++sequence);
      const message = JSON.stringify({ type: 'execution-report', id, input });
      if (new TextEncoder().encode(message).byteLength > realtimeMaxPayload) { fail(new Error('执行回报超过 8 MB，请核对原执行记录')); return; }
      const timeout = setTimeout(() => finish(new Error('执行回报确认超时，保留回执待重连重试')), 15_000);
      pending.set(id, { resolve: done, reject: fail, timer: timeout });
      try { socket.send(message); }
      catch (error) { clearTimeout(timeout); pending.delete(id); fail(error instanceof Error ? error : new Error('执行回报发送失败')); }
    });
    const abort = () => finish();
    const open = () => socket.send(JSON.stringify({ type: 'subscribe', channel: 'device-control', token: options.token,
      deviceId: options.deviceId, windowPicker: options.onWindowRequest ? true : undefined }));
    const message = (event: Event) => {
      try {
        clearTimeout(timer); timer = setTimeout(() => finish(new Error('设备实时连接心跳超时')), 45_000);
        if (!('data' in event) || typeof event.data !== 'string' || event.data.length > 1_000_000) throw new Error('设备实时消息无效');
        const input: unknown = JSON.parse(event.data);
        if (!input || typeof input !== 'object' || !('type' in input)) throw new Error('设备实时消息无效');
        if (input.type === 'heartbeat') { socket.send(JSON.stringify({ type: 'pong' })); return; }
        if (input.type === 'ready' && 'channel' in input && input.channel === 'device-control') {
          if (ready) return;
          ready = true; options.onReady?.();
          if (ended) return;
          options.onFeedback?.(feedback);
          if (!ended) options.wake();
          return;
        }
        if (input.type === 'error' && 'status' in input && typeof input.status === 'number') throw Object.assign(new Error('message' in input ? String(input.message) : '设备实时连接失败'), { status: input.status });
        if (input.type === 'window-request') {
          const target = parseWindowTarget({ deviceId: options.deviceId, agent: 'agent' in input ? input.agent : null });
          if (ready && target && 'id' in input && typeof input.id === 'string' && /^[a-f0-9-]{36}$/.test(input.id)) {
            options.onWindowRequest?.(input.id, target.agent);
          }
          return;
        }
        if (input.type === 'report-ack' && 'id' in input && typeof input.id === 'string' && 'status' in input && typeof input.status === 'number') {
          const item = pending.get(input.id);
          if (item) { clearTimeout(item.timer); pending.delete(input.id);
            if (input.status === 200) item.resolve();
            else {
              const error = Object.assign(new Error('message' in input ? String(input.message) : '执行回报失败'), { status: input.status });
              item.reject(error);
              if (input.status === 401 || input.status === 403) finish(error);
            }
          }
          return;
        }
        const notification = realtimeEvent(input);
        if (notification.type !== 'device-control') throw new Error('设备实时订阅不匹配');
        if (notification.scope === 'git') options.wake('git', gitReadId(notification.readId));
        else options.wake('control');
      } catch (error) { finish(error instanceof Error ? error : new Error('设备实时消息无效')); }
    };
    const failed = () => finish(new Error('设备 WebSocket 连接失败'));
    const close = (event: Event) => {
      const code = 'code' in event ? event.code : undefined;
      finish(code === 4401 || code === 4403 ? Object.assign(new Error('设备实时连接权限已失效'), { status: code === 4401 ? 401 : 403 }) : undefined);
    };
    socket.addEventListener('open', open); socket.addEventListener('message', message);
    socket.addEventListener('error', failed); socket.addEventListener('close', close);
    options.signal.addEventListener('abort', abort, { once: true });
    if (options.signal.aborted) abort();
  });
}

export async function watchDeviceUpdates(options: Parameters<typeof connectDeviceUpdates>[0] & { onError: (error: unknown) => void }) {
  const backoff = createDeviceReconnectBackoff();
  let disconnected = false;
  while (!options.signal.aborted) {
    let readyAt: number | undefined;
    try {
      await connectDeviceUpdates({ ...options, onReady() { readyAt = Date.now(); disconnected = false; options.onReady?.(); } });
      if (!options.signal.aborted) throw new Error('设备实时连接已关闭');
    } catch (error) {
      if (options.signal.aborted) return;
      const status = error instanceof Error && 'status' in error ? error.status : undefined;
      if (status === 401 || status === 403) throw error;
      if (!disconnected) { options.onError(error); disconnected = true; }
    }
    // A brief successful handshake must not turn a flapping link into a retry storm.
    if (readyAt !== undefined && Date.now() - readyAt >= 30_000) backoff.reset();
    await delay(backoff.next(), undefined, { signal: options.signal }).catch(error => { if (!options.signal.aborted) throw error; });
  }
}

function createWake(signal: AbortSignal, interval: number) {
  let dirty = true, release: (() => void) | undefined;
  let pendingRead: string | undefined, nextPoll: number | undefined;
  return {
    wake(readId?: string) {
      // Only identical hints can share a targeted read. Any unscoped wake or
      // a second distinct ID requires the full snapshot.
      if (!dirty) pendingRead = readId;
      else if (pendingRead !== readId) pendingRead = undefined;
      dirty = true; release?.();
    },
    async wait() {
      if (signal.aborted) return;
      const deadline = nextPoll ?? Date.now() + interval;
      if (!dirty) await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); release = undefined; resolve(); };
        const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
        release = finish; signal.addEventListener('abort', finish, { once: true });
      });
      // Frequent hints must not postpone periodic reconciliation of missed work.
      const readId = Date.now() < deadline ? pendingRead : undefined;
      nextPoll = readId ? deadline : undefined;
      dirty = false; pendingRead = undefined;
      return readId;
    }
  };
}

// Work may wait for a native directory picker or context transfer. Controls have
// their own serialized loop, so those waits cannot hold up stop/approval calls.
export async function runDeviceControl(options: {
  signal: AbortSignal; work: () => Promise<void>; controls: () => Promise<void>; heartbeat: () => Promise<void>;
  subscribe: (wake: WakeDevice, signal: AbortSignal) => Promise<void>; onError: (error: unknown) => void;
  git?: (readId?: string) => Promise<void>;
  pollMs?: number; heartbeatMs?: number; onControlsWake?: (wake: () => void) => void;
}) {
  const stop = new AbortController(), signal = stop.signal;
  const abort = () => stop.abort();
  options.signal.addEventListener('abort', abort, { once: true });
  if (options.signal.aborted) stop.abort();
  const work = createWake(signal, options.pollMs ?? 3000), controls = createWake(signal, options.pollMs ?? 3000);
  const git = createWake(signal, options.pollMs ?? 3000);
  const heartbeat = createWake(signal, options.heartbeatMs ?? 30_000);
  options.onControlsWake?.(() => controls.wake());
  const loop = async (wake: ReturnType<typeof createWake>, action: (readId?: string) => Promise<void>) => {
    while (!signal.aborted) {
      const readId = await wake.wait(); if (signal.aborted) return;
      try { await action(readId); } catch (error) { if (!signal.aborted) options.onError(error); }
    }
  };
  const loops = [loop(work, options.work), loop(controls, options.controls), loop(heartbeat, options.heartbeat),
    ...(options.git ? [loop(git, options.git)] : []),
    options.subscribe((scope, readId) => {
      git.wake(scope === 'git' ? gitReadId(readId) : undefined);
      if (scope === 'git') return;
      work.wake(); controls.wake();
      if (scope === undefined) heartbeat.wake(); // Reconnect immediately restores presence.
    }, signal)];
  try { await Promise.all(loops); }
  catch (error) { options.onError(error); throw error; }
  finally { options.onControlsWake?.(() => {}); stop.abort(); options.signal.removeEventListener('abort', abort); await Promise.allSettled(loops); }
}
