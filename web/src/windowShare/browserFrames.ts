import { maxWindowImageBytes, sealWindowFrame, windowFrameKeys } from '../../../shared/windowFrames.js';

// Reuse the single window the desktop browser already authorized. Neither a
// network change nor a viewer switching sessions should open another picker.
export function relayBrowserWindow(track: MediaStreamTrack, connection: string, socket: WebSocket, fail: (message: string) => void) {
  const video = document.createElement('video');
  video.muted = video.playsInline = true;
  video.srcObject = new MediaStream([track]);
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { alpha: false })!;
  let closed = false, key: CryptoKey | undefined, nextAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failed = () => { if (!closed) fail('无法转发所选窗口，请重新共享。'); };
  async function capture() {
    if (closed || !key) return;
    if (track.readyState !== 'live' || track.getSettings().displaySurface !== 'window') return failed();
    const { videoWidth: width, videoHeight: height } = video;
    if (!width || !height || video.readyState < 2) { schedule(100); return; }
    for (const limit of [1920, 1280, 800]) {
      const scale = Math.min(1, limit / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.8));
      if (closed) return;
      if (!blob || blob.size > maxWindowImageBytes) continue;
      const packet = await sealWindowFrame(key, connection, new Uint8Array(await blob.arrayBuffer()));
      if (!closed) {
        socket.send(packet);
        nextAt = performance.now() + 250;
      }
      return;
    }
    failed();
  }
  function schedule(delay: number) {
    timer = setTimeout(() => { void capture().catch(failed); }, delay);
  }
  async function begin(peer: string) {
    const keys = await windowFrameKeys();
    key = await keys.derive(peer);
    if (closed) return;
    socket.send(JSON.stringify({ type: 'device-key', connection, key: keys.publicKey }));
    await video.play();
    await capture();
  }
  return {
    start(peer: string) { void begin(peer).catch(failed); },
    next() { schedule(nextAt - performance.now()); },
    close() {
      closed = true;
      clearTimeout(timer);
      video.srcObject = null;
    }
  };
}
