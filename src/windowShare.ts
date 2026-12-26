import { createHmac, randomUUID } from 'node:crypto';
import { frameIdBytes, maxWindowPacketBytes } from '../shared/windowFrames.js';
import { httpError } from './rbac.js';
import type { Environment } from './issueSources/types.js';

interface Endpoint {
  sessionId?: string;
  connection?: string;
  native?: boolean;
  frames?: boolean;
  relayUntil?: number;
  servers?: ReturnType<typeof iceServers>;
  requestId?: unknown;
  sessionHash: string;
  send(value: unknown): void;
  frame(packet: Buffer): void;
  end(message: string): void;
  authorize(): unknown;
}
function iceServers(env: Environment, id: string) {
  const stun = env.WINDOW_SHARE_STUN_URL;
  const turn = env.WINDOW_SHARE_TURN_URL;
  const secret = env.WINDOW_SHARE_TURN_SECRET;
  if ((stun && !/^stuns?:[^\s@/]+$/.test(stun)) || (turn && !/^turns?:[^\s@/]+$/.test(turn)) || !!turn !== !!secret) {
    throw httpError(400, '投屏网络配置无效，请检查 STUN 和 TURN 配置');
  }
  const servers: Array<{ urls: string; username?: string; credential?: string }> = [];
  if (stun) servers.push({ urls: stun });
  if (turn && secret) {
    // coturn REST credentials expire shortly after the maximum session length.
    const username = `${Math.floor(Date.now() / 1000) + 3900}:${id}`;
    servers.push({ urls: turn, username, credential: createHmac('sha1', secret).update(username).digest('base64') });
  }
  return servers;
}

interface Group {
  hosts: Map<string, Endpoint>;
  viewer?: Endpoint;
  active?: Endpoint;
  relayed?: boolean;
  phase?: 'offer' | 'answer' | 'connected' | 'viewer-key' | 'device-key' | 'frame' | 'next';
}

interface Picker {
  sessionHash: string;
  request(id: string, agent: string): void;
}
interface Device {
  groups: Map<string, Group>;
  picker?: Picker;
  pending?: { id: string; group: Group; timer: NodeJS.Timeout; host?: Endpoint };
}

function waiting(device: Device, group: Group, message?: string) {
  if (!group.active && device.pending?.group !== group) {
    group.viewer?.send({ type: 'waiting', canRequest: !!device.picker, message });
  }
}

function cancelRequest(device: Device, message: string) {
  const pending = device.pending;
  if (!pending) return;
  clearTimeout(pending.timer);
  device.pending = undefined;
  pending.host?.end(message);
  waiting(device, pending.group, message);
}

function requestWindow(device: Device, group: Group, agent: string) {
  if (group.active || device.pending?.group === group) return;
  if (!group.viewer?.frames) throw httpError(400, '当前查看端不支持加密画面');
  if (!device.picker) return waiting(device, group, '电脑连接器暂不可用，请检查连接和版本。');
  if (device.pending) return waiting(device, group, '这台电脑正在选择其他窗口，请稍后再试。');
  const id = randomUUID();
  device.picker.request(id, agent);
  const timer = setTimeout(() => cancelRequest(device, '电脑确认超时，请重新请求。'), 120_000);
  timer.unref();
  device.pending = { id, group, timer };
  group.viewer?.send({ type: 'selecting' });
}

function pair(group: Group, viewer: Endpoint, host: Endpoint, relayed: boolean) {
  const connection = randomUUID();
  viewer.connection = host.connection = connection;
  group.relayed = relayed;
  group.phase = relayed ? 'viewer-key' : 'offer';
  const common = { type: 'paired', connection, specific: !!host.sessionId };
  const message = relayed ? { ...common, transport: 'frames', native: !!host.native }
    : { ...common, iceServers: host.servers, canRelay: !!viewer.frames && !!host.frames };
  viewer.send(message);
  host.send(message);
}

// A device notification can only open the local picker. The connector must
// claim the single-use request on a separate socket before asking for consent.
export function createWindowShares(environment: Environment) {
  const devices = new Map<string, Device>();
  function register(key: string, picker: Picker) {
    const device: Device = devices.get(key) || { groups: new Map() };
    function changePicker(next: Picker | undefined, message: string) {
      const selecting = device.pending?.group;
      device.picker = next;
      cancelRequest(device, message);
      for (const group of device.groups.values()) if (group !== selecting) waiting(device, group);
    }
    changePicker(picker, '设备已重新连接，请重试。');
    devices.set(key, device);
    return () => {
      if (device.picker !== picker) return;
      changePicker(undefined, '电脑连接已断开。');
      if (!device.groups.size) devices.delete(key);
    };
  }

  function join(key: string, agent: string, role: unknown, endpoint: Endpoint, audit: (event: string, id: string) => void) {
    const native = role === 'device';
    const host = role === 'host' || native;
    if (!host && role !== 'viewer') throw httpError(400, '投屏角色无效');
    const device: Device = devices.get(key) || { groups: new Map() };
    const group: Group = device.groups.get(agent) || { hosts: new Map() };
    const slot = endpoint.sessionId || '';
    const pending = device.pending;
    if (native && (slot || !pending || pending.group !== group || pending.id !== endpoint.requestId ||
        pending.host || device.picker?.sessionHash !== endpoint.sessionHash)) throw httpError(403, '窗口请求不存在或已失效');
    if (host && group.hosts.has(slot)) throw httpError(409, '此窗口已在共享，请先停止原共享');
    if (host && group.hosts.size >= 16) throw httpError(409, '该 Agent 共享窗口已达上限');
    if (!host && group.viewer) throw httpError(409, '当前 Agent 已有查看端，请先关闭原查看端');
    const id = randomUUID();
    if (role === 'host') endpoint.servers = iceServers(environment, id);
    const event = host ? 'share' : 'view';
    if (native && pending) {
      endpoint.native = true;
      pending.host = endpoint;
    } else audit(event + '_started', id);
    if (host && !native) group.hosts.set(slot, endpoint);
    else if (native) endpoint.send({ type: 'select' });
    else group.viewer = endpoint;
    device.groups.set(agent, group);
    devices.set(key, device);
    const timer = setTimeout(() => endpoint.end('投屏已满一小时，请重新开启'), 3600_000);
    timer.unref();
    let closed = false;

    function match() {
      const viewer = group.viewer;
      const next = viewer && (group.hosts.get(viewer.sessionId || '') || group.hosts.get(''));
      if (group.active === next && next) return;
      if (group.active) {
        group.active.connection = undefined;
        group.active.send({ type: 'waiting' });
      }
      group.active = next;
      group.phase = undefined;
      if ((!viewer || next) && device.pending?.group === group) cancelRequest(device, '查看请求已结束。');
      if (!viewer) return;
      viewer.connection = undefined;
      if (!next) { waiting(device, group); return; }
      if (next.native && !viewer.frames) { viewer.end('请使用 HTTPS 和新版工作台查看电脑窗口。'); return; }
      pair(group, viewer, next, !!next.native || (!!viewer.frames && (next.relayUntil || 0) > Date.now()));
    }

    if (host && !native) endpoint.send({ type: 'waiting' });
    match();
    return {
      close() {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        if (host) {
          if (device.pending?.host === endpoint) cancelRequest(device, '电脑未能共享窗口，请重试。');
          if (group.hosts.get(slot) !== endpoint) return;
          group.hosts.delete(slot);
        } else group.viewer = undefined;
        match();
        if (!group.hosts.size && !group.viewer) device.groups.delete(agent);
        if (!device.groups.size && !device.picker) devices.delete(key);
        audit(event + '_ended', id);
      },
      frame(packet: Buffer) {
        if (!host || (!native && !endpoint.frames) || packet.length > maxWindowPacketBytes || packet.length <= frameIdBytes + 28) throw httpError(400, '窗口画面无效');
        if (closed || group.active !== endpoint || !group.viewer || packet.toString('utf8', 0, frameIdBytes) !== endpoint.connection) return;
        if (group.phase !== 'frame') throw httpError(409, '上一帧尚未确认');
        group.viewer.authorize();
        group.phase = 'next';
        group.viewer.frame(packet);
      },
      receive(value: Record<string, unknown>) {
        if (closed) return;
        if (!host && value.type === 'request-window') return requestWindow(device, group, agent);
        if (native && device.pending?.host === endpoint) {
          if (value.type === 'declined') {
            const message = value.reason === 'cancelled' ? '电脑已取消窗口共享。' :
              value.reason === 'unavailable' ? '请在 Mac 上安装 Xcode 命令行工具，或使用电脑浏览器共享。' : '未能采集窗口，请检查电脑上的窗口与录屏权限。';
            return cancelRequest(device, message);
          }
          if (value.type !== 'ready' || !group.viewer || group.active) throw httpError(409, '窗口请求已失效');
          group.viewer.authorize();
          audit('share_started', id);
          clearTimeout(device.pending.timer);
          device.pending = undefined;
          group.hosts.set(slot, endpoint);
          match();
          return;
        }
        const permitted = host ? ['offer', 'device-key', 'relay'] : ['answer', 'viewer-key', 'next', 'stop-window', 'relay'];
        if (typeof value.connection !== 'string' || typeof value.type !== 'string' || !permitted.includes(value.type)) {
          throw httpError(400, '投屏消息无效');
        }
        const target = host ? group.viewer : group.active;
        if (!target || !endpoint.connection || value.connection !== endpoint.connection) return;
        if (value.type === 'relay' && !group.relayed && group.viewer?.frames && group.active?.frames) {
          target.authorize();
          // Avoid repeating a failed ICE negotiation for every quick session switch.
          group.active.relayUntil = Date.now() + 60_000;
          pair(group, group.viewer, group.active, true);
          return;
        }
        if (group.relayed) {
          if (!host && value.type === 'stop-window' && target.native) return target.end('查看端已停止共享。');
          if (value.type !== group.phase) throw httpError(409, '窗口传输状态不匹配');
          target.authorize();
          if (!host && value.type === 'next') {
            group.phase = 'frame';
            target.send({ type: 'next', connection: endpoint.connection });
            return;
          }
          const keyType = host ? 'device-key' : 'viewer-key';
          if (value.type !== keyType || typeof value.key !== 'string' || !/^[A-Za-z0-9+/]{87}=$/.test(value.key)) throw httpError(400, '窗口公钥无效');
          group.phase = host ? 'frame' : 'device-key';
          target.send({ type: keyType, connection: endpoint.connection, key: value.key });
          return;
        }
        const type = host ? 'offer' : 'answer';
        if (value.type !== type) throw httpError(400, '投屏消息无效');
        if (group.phase !== type) throw httpError(409, '投屏协商状态不匹配');
        const sdp = value.sdp;
        if (typeof sdp !== 'string' || sdp.length > 64000 || !sdp.startsWith('v=0') ||
            sdp.match(/^m=/gm)?.length !== 1 || !/^m=video /m.test(sdp) ||
            !sdp.split(/\r?\n/).includes(host ? 'a=sendonly' : 'a=recvonly')) throw httpError(400, '仅支持单路窗口画面');
        target.authorize();
        group.phase = host ? 'answer' : 'connected';
        target.send({ type, sdp, connection: endpoint.connection });
      }
    };
  }
  return { join, register };
}
