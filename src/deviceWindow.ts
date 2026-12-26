import { spawn } from 'node:child_process';
import { homedir, release, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { agentDisplayName } from '../shared/agentLabels.js';
import { realtimeProtocol, realtimeUrl } from '../shared/realtime.js';
import { maxWindowImageBytes, sealWindowFrame, windowFrameKeys } from '../shared/windowFrames.js';
import { openDeviceSocket } from './deviceTransport.js';

type Failure = 'cancelled' | 'unavailable' | 'failed';
export type OpenWindowCapture = (options: {
  agent: string; origin: string; account: string;
  ready(): void; frame(jpeg: Uint8Array<ArrayBuffer>): void; ended(reason: Failure): void;
}) => { read(command: 'start' | 'next' | 'pause'): void; stop(): void };

export function supportsWindowCapture(base: URL) {
  return process.platform === 'darwin' && Number(release().split('.')[0]) >= 23 &&
    (base.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname));
}

const openMacCapture: OpenWindowCapture = ({ agent, origin, account, ready, frame, ended }) => {
  const helper = fileURLToPath(new URL('./windowCapture.swift', import.meta.url));
  const child = spawn('/usr/bin/swift', [helper, agentDisplayName(agent), origin, account], {
    stdio: ['pipe', 'pipe', 'ignore'], env: { HOME: homedir(), PATH: '/usr/bin:/bin', TMPDIR: tmpdir() }
  });
  // A JPEG can still be in the pipe when a phone disconnects. A fresh
  // generation per start prevents forwarding it to the next viewer.
  let pending: { size: number; generation: number } | undefined;
  let started = false, generation = 0;
  child.on('error', () => ended('unavailable'));
  child.stdin.on('error', () => ended('failed'));
  child.stdout.on('error', () => ended('failed'));
  child.once('close', code => ended(code === 2 ? 'cancelled' : !started && (code === 1 || code === 4) ? 'unavailable' : 'failed'));
  child.stdout.on('readable', () => {
    while (true) {
      if (!pending) {
        const header: Buffer | null = child.stdout.read(8);
        if (!header) return;
        if (header.length !== 8) return ended('failed');
        const size = header.readUInt32BE(), number = header.readUInt32BE(4);
        if (!started) {
          if (size !== 0 || number !== 0) return ended('failed');
          started = true;
          ready();
          continue;
        }
        if (!size || size > maxWindowImageBytes || !number || number > generation) return ended('failed');
        pending = { size, generation: number };
      }
      const jpeg: Buffer | null = child.stdout.read(pending.size);
      if (!jpeg) return;
      if (jpeg.length !== pending.size) return ended('failed');
      if (pending.generation === generation) frame(new Uint8Array(jpeg));
      pending = undefined;
    }
  });
  return {
    read(command) {
      if (command === 'start') generation++;
      if (child.stdin.writable) child.stdin.write(command + '\n');
    },
    stop() { child.stdin.end(); child.kill(); }
  };
};

// This socket never carries execution traffic. Closing it cancels a pending
// picker as well as an active stream. Only an approved window can outlive a viewer.
export async function sendDeviceWindow(options: {
  base: URL; token: string; deviceId: string; account: string; requestId: string; agent: string; signal: AbortSignal;
}, capture: OpenWindowCapture = openMacCapture) {
  const { base, token, deviceId, account, requestId, agent, signal } = options;
  if (signal.aborted) return;
  const socket = openDeviceSocket(realtimeUrl(new URL('/api/realtime', base)), realtimeProtocol);
  await new Promise<void>(resolve => {
    let source: ReturnType<OpenWindowCapture> | undefined, approved = false, closed = false;
    let connection = '', key: CryptoKey | undefined;
    let heartbeat = setTimeout(stop, 15_000);
    const lifetime = setTimeout(stop, 3600_000);
    const send = (input: object) => {
      if (!closed && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(input));
    };
    function stop() {
      if (closed) return;
      closed = true;
      clearTimeout(heartbeat);
      clearTimeout(lifetime);
      signal.removeEventListener('abort', stop);
      connection = '';
      key = undefined;
      source?.stop();
      socket.close();
      resolve();
    }
    function ended(reason: Failure) {
      if (!approved) send({ type: 'declined', reason });
      stop();
    }
    async function start(id: string, peer: string) {
      const keys = await windowFrameKeys();
      const negotiated = await keys.derive(peer);
      if (id !== connection) return;
      key = negotiated;
      send({ type: 'device-key', connection, key: keys.publicKey });
      source?.read('start');
    }
    async function frame(jpeg: Uint8Array<ArrayBuffer>) {
      if (!connection || !key) return;
      const id = connection;
      const packet = await sealWindowFrame(key, id, jpeg);
      if (connection === id && socket.readyState === WebSocket.OPEN) socket.send(packet);
    }
    socket.addEventListener('open', () => send({ type: 'subscribe', channel: 'window-share', role: 'device',
      deviceId, agent, token, requestId }));
    socket.addEventListener('message', (event: Event) => {
      if (closed) return;
      try {
        if (!('data' in event) || typeof event.data !== 'string' || event.data.length > 4096) return stop();
        const input = JSON.parse(event.data) as Record<string, unknown>;
        clearTimeout(heartbeat);
        heartbeat = setTimeout(stop, 45_000);
        if (input.type === 'heartbeat') return send({ type: 'pong' });
        if (input.type === 'select' && !source) {
          source = capture({ agent, origin: base.origin, account, ended,
            ready() { approved = true; send({ type: 'ready' }); },
            frame(jpeg) { void frame(jpeg).catch(stop); }
          });
        } else if (input.type === 'waiting') {
          connection = '';
          key = undefined;
          source?.read('pause');
        } else if (approved && input.type === 'paired' && input.transport === 'frames' && typeof input.connection === 'string') {
          connection = input.connection;
          key = undefined;
        } else if (connection && input.connection === connection && input.type === 'viewer-key' && typeof input.key === 'string') {
          void start(connection, input.key).catch(stop);
        } else if (key && input.type === 'next' && input.connection === connection) source?.read('next');
        else stop();
      } catch { ended('failed'); }
    });
    socket.addEventListener('close', stop);
    socket.addEventListener('error', stop);
    signal.addEventListener('abort', stop, { once: true });
  });
}
