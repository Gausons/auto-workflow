import { createHmac, randomUUID } from 'node:crypto';
import { httpError } from './rbac.js';
import type { Environment } from './issueSources/types.js';

interface Endpoint {
  sessionId?: string;
  connection?: string;
  send(value: unknown): void;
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
  phase?: 'offer' | 'answer' | 'connected';
}

// A viewer only receives the matching session or the explicitly shared Agent default.
// Connection IDs fence off delayed SDP when the user changes conversations.
export function createWindowShares(environment: Environment) {
  const groups = new Map<string, Group>();
  return function join(key: string, role: unknown, endpoint: Endpoint, audit: (event: string, id: string) => void) {
    const host = role === 'host';
    if (!host && (role !== 'viewer' || !endpoint.sessionId)) throw httpError(400, '投屏角色或会话无效');
    const group: Group = groups.get(key) || { hosts: new Map() };
    const slot = endpoint.sessionId || '';
    if (host && group.hosts.has(slot)) throw httpError(409, '此窗口已在共享，请先停止原共享');
    if (host && group.hosts.size >= 16) throw httpError(409, '该 Agent 共享窗口已达上限');
    if (!host && group.viewer) throw httpError(409, '当前 Agent 已有查看端，请先关闭原查看端');
    const id = randomUUID();
    const servers = iceServers(environment, id);
    const event = host ? 'share' : 'view';
    audit(event + '_started', id);
    if (host) group.hosts.set(slot, endpoint);
    else group.viewer = endpoint;
    groups.set(key, group);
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
      if (!viewer) return;
      viewer.connection = undefined;
      if (!next) { viewer.send({ type: 'waiting' }); return; }
      const connection = randomUUID();
      viewer.connection = next.connection = connection;
      group.phase = 'offer';
      const message = { type: 'paired', connection, specific: !!next.sessionId, iceServers: servers };
      viewer.send(message);
      next.send(message);
    }

    if (host) endpoint.send({ type: 'waiting' });
    match();
    return {
      close() {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        if (host) group.hosts.delete(slot);
        else group.viewer = undefined;
        match();
        if (!group.hosts.size && !group.viewer) groups.delete(key);
        audit(event + '_ended', id);
      },
      receive(value: Record<string, unknown>) {
        const target = host ? group.viewer : group.active;
        const type = host ? 'offer' : 'answer';
        if (value.type !== type || typeof value.connection !== 'string') throw httpError(400, '投屏消息无效');
        if (closed || !target || value.connection !== endpoint.connection) return;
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
  };
}
