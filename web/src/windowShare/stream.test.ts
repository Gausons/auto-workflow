import { afterEach, expect, it, vi } from 'vitest';
import { captureWindow, watchWindow } from './stream.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps a working WebRTC video direct and ignores its media events after a switch', () => {
  vi.useFakeTimers();
  const send = vi.fn(), close = vi.fn(), update = vi.fn();
  let message!: (value: object) => void;
  let play!: () => void;
  vi.stubGlobal('sessionStorage', { getItem: () => 'test-token' });
  vi.stubGlobal('WebSocket', class {
    onmessage?: (event: MessageEvent) => void;
    send = send;
    close() {}
    constructor() {
      message = input => this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(input) }));
    }
  });
  vi.stubGlobal('RTCPeerConnection', class {
    ontrack?: (event: { track: { kind: string; muted: boolean } }) => void;
    close = close;
    constructor() { play = () => this.ontrack?.({ track: { kind: 'video', muted: false } }); }
  });
  vi.stubGlobal('MediaStream', class {});
  const leave = watchWindow({ deviceId: 'mac', agent: 'codex' }, update);
  message({ type: 'paired', connection: 'one', canRelay: true, specific: false });
  play();
  vi.advanceTimersByTime(4000);
  expect(send).not.toHaveBeenCalled();
  expect(update.mock.lastCall?.[0].stream).toBeInstanceOf(MediaStream);
  expect(update.mock.lastCall?.[0].specific).toBe(false);
  message({ type: 'waiting' });
  expect(close).toHaveBeenCalledOnce();
  update.mockClear();
  play();
  expect(update).not.toHaveBeenCalled();
  message({ type: 'paired', connection: 'two', canRelay: true, specific: true });
  vi.advanceTimersByTime(3000);
  expect(send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'relay', connection: 'two' }));
  leave();
  expect(close).toHaveBeenCalledTimes(2);
});

it('retries a closing viewer once and cancels the retry on another session change', () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  class Socket {
    onmessage?: (event: MessageEvent) => void;
    constructor() { sockets.push(this); }
    close = vi.fn();
    busy() { this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ type: 'error', status: 409, message: '已有查看端' }) })); }
  }
  vi.stubGlobal('sessionStorage', { getItem: () => 'test-token' });
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('RTCPeerConnection', class {});
  const update = vi.fn();
  const target = { deviceId: 'local', agent: 'codex', sessionId: 'a'.repeat(64) };
  const leave = watchWindow(target, update);
  sockets[0].busy();
  expect(update).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(sockets).toHaveLength(2);
  sockets[1].busy();
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ error: true, message: '已有查看端' }));
  leave();
  const cancel = watchWindow(target, update);
  sockets[2].busy();
  cancel();
  vi.advanceTimersByTime(1000);
  expect(sockets).toHaveLength(3);
});

it.each(['monitor', 'browser', undefined])('stops an unapproved display surface (%s) before connecting', async displaySurface => {
  const track = { readyState: 'live', stop: vi.fn(), getSettings: () => ({ displaySurface }) };
  const getDisplayMedia = vi.fn(async () => ({ getVideoTracks: () => [track], getTracks: () => [track] }));
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
  await expect(captureWindow()).rejects.toThrow('只能共享一个应用窗口');
  expect(track.stop).toHaveBeenCalledOnce();
  expect(getDisplayMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: false, surfaceSwitching: 'exclude', monitorTypeSurfaces: 'exclude' }));
});

it('stops all tracks if a capture unexpectedly contains audio', async () => {
  const video = { readyState: 'live', stop: vi.fn(), getSettings: () => ({ displaySurface: 'window' }) };
  const audio = { stop: vi.fn() };
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: async () => ({ getVideoTracks: () => [video], getTracks: () => [video, audio] }) } });
  await expect(captureWindow()).rejects.toThrow('只能共享一个应用窗口');
  expect(video.stop).toHaveBeenCalledOnce();
  expect(audio.stop).toHaveBeenCalledOnce();
});
