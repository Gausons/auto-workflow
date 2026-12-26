import { openWindowShare } from '../api/client.js';
import type { WindowTarget } from '../../../shared/windowShare.js';
import { openWindowFrame, windowFrameKeys } from '../../../shared/windowFrames.js';
import { relayBrowserWindow } from './browserFrames.js';

export async function captureWindow() {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('请在支持窗口共享的桌面浏览器中使用 HTTPS 或 localhost。');
  const options = {
    video: { displaySurface: 'window', frameRate: { ideal: 15, max: 30 } },
    audio: false, monitorTypeSurfaces: 'exclude', surfaceSwitching: 'exclude', selfBrowserSurface: 'exclude'
  };
  const stream = await navigator.mediaDevices.getDisplayMedia(options);
  const [track] = stream.getVideoTracks();
  // Picker options are only hints. Reject unknown surfaces before opening the socket.
  if (stream.getTracks().length !== 1 || track?.getSettings().displaySurface !== 'window' || track.readyState !== 'live') {
    for (const item of stream.getTracks()) item.stop();
    throw new Error('只能共享一个应用窗口。请在浏览器的「窗口」标签下选择，不能选择整个屏幕或标签页。');
  }
  return track;
}

export interface WindowFrame {
  image: Blob;
  loaded(): void;
  failed(): void;
  stopSharing?(): void;
}
export interface ShareState {
  message: string; stream?: MediaStream; error?: boolean; specific?: boolean; busy?: boolean;
  frame?: WindowFrame; request?: () => void;
}

// The previous viewer's close event may arrive just after the next subscription.
// Give that slot one chance to clear, without taking over a different tab.
export function watchWindow(target: WindowTarget, update: (state: ShareState) => void) {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stop = connectWindow(target, undefined, state => {
    if (!state.busy) { update(state); return; }
    retry = setTimeout(() => {
      try { stop = connectWindow(target, undefined, update); }
      catch { update({ message: '无法重新连接投屏服务', error: true }); }
    }, 400);
  });
  return () => { clearTimeout(retry); stop(); };
}

export function connectWindow(target: WindowTarget, track: MediaStreamTrack | undefined, update: (state: ShareState) => void) {
  const socket = openWindowShare(target, track ? 'host' : 'viewer');
  socket.binaryType = 'arraybuffer';
  let peer: RTCPeerConnection | undefined;
  let receiveDescription: ((description: RTCSessionDescriptionInit) => void) | undefined;
  let keys: Awaited<ReturnType<typeof windowFrameKeys>> | undefined;
  let frameKey: Promise<CryptoKey> | undefined;
  let relay: ReturnType<typeof relayBrowserWindow> | undefined;
  let native = false, dedicated = false;
  let pairId = '';
  let closed = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let heartbeat = setTimeout(() => fail('投屏连接超时'), 12000);

  function reset() {
    clearTimeout(timeout);
    const current = peer;
    peer = undefined;
    receiveDescription = undefined;
    keys = undefined;
    frameKey = undefined;
    relay?.close();
    relay = undefined;
    pairId = '';
    current?.close();
  }

  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(heartbeat);
    window.removeEventListener('pagehide', ended);
    track?.removeEventListener('ended', ended);
    track?.stop();
    reset();
    socket.close();
  }
  function fail(message: string, busy = false) {
    if (closed) return;
    stop();
    update({ message, error: true, busy });
  }
  function ended() { fail('窗口共享已结束'); }
  function request() {
    if (closed || pairId || track) return;
    update({ message: '正在向电脑请求授权…' });
    socket.send(JSON.stringify({ type: 'request-window' }));
  }
  async function beginFrames(connection: string, device: boolean, specific: boolean) {
    reset();
    pairId = connection;
    if (!crypto.subtle) return fail('请使用 HTTPS 打开工作台以查看电脑窗口。');
    native = device;
    dedicated = specific;
    if (track) {
      relay = relayBrowserWindow(track, connection, socket, fail);
      update({ message: '正在投屏 · 加密中继' });
      return;
    }
    update({ message: '正在连接电脑窗口…' });
    timeout = setTimeout(() => fail('未收到电脑画面，请重新连接。'), 15000);
    const exchange = await windowFrameKeys();
    if (pairId !== connection) return;
    keys = exchange;
    socket.send(JSON.stringify({ type: 'viewer-key', connection, key: keys.publicKey }));
  }
  async function receiveFrame(connection: string, key: Promise<CryptoKey>, packet: ArrayBuffer) {
    const bytes = await openWindowFrame(await key, connection, packet);
    if (pairId !== connection) return;
    clearTimeout(timeout);
    let acknowledged = false;
    update({ message: native ? '电脑实时窗口' : dedicated ? '会话专属窗口' : 'Agent 默认窗口', frame: {
      image: new Blob([bytes], { type: 'image/jpeg' }),
      loaded() {
        if (acknowledged || pairId !== connection) return;
        acknowledged = true;
        socket.send(JSON.stringify({ type: 'next', connection }));
      },
      failed() { if (pairId === connection) fail('无法显示电脑画面，请重新连接。'); },
      stopSharing: native ? () => {
        if (pairId === connection) socket.send(JSON.stringify({ type: 'stop-window', connection }));
      } : undefined
    } });
  }
  function frameError(connection: string) {
    return () => { if (pairId === connection) fail('无法验证电脑画面，请重新连接。'); };
  }
  function paired(connection: string, iceServers: RTCIceServer[], specific: boolean, canRelay: boolean) {
    reset();
    pairId = connection;
    let switching = false;
    function fallback(message: string) {
      if (pairId !== connection || switching) return;
      if (!canRelay) return fail(message);
      switching = true;
      clearTimeout(timeout);
      update({ message: '直连暂不可用，正在连接加密中继…' });
      socket.send(JSON.stringify({ type: 'relay', connection }));
      timeout = setTimeout(() => fail('无法连接加密中继，请重试。'), 10000);
    }
    update({ message: '正在连接窗口…' });
    let pc: RTCPeerConnection;
    try { pc = new RTCPeerConnection({ iceServers }); }
    catch { return fallback('电脑通过浏览器共享，请使用支持 WebRTC 的浏览器查看。'); }
    peer = pc;
    timeout = setTimeout(() => fallback('无法连接窗口，请检查网络或配置 TURN 中继。'), canRelay && !track ? 3000 : 30000);
    pc.onconnectionstatechange = () => {
      if (peer !== pc || switching) return;
      if (pc.connectionState === 'connected' && track) {
        clearTimeout(timeout);
        update({ message: '正在投屏' });
      }
      // Changing sessions closes the viewer peer before its signalling socket may finish closing.
      if (pc.connectionState === 'disconnected') {
        clearTimeout(timeout);
        timeout = setTimeout(() => fallback('窗口连接中断，请重新连接'), 5000);
      } else if (['failed', 'closed'].includes(pc.connectionState)) {
        fallback('窗口连接中断，请重新连接');
      }
    };
    // Send one complete description, including ICE candidates. No renegotiation or data channels.
    let sent = false;
    const publish = () => {
      if (sent || switching || peer !== pc || pc.iceGatheringState !== 'complete' || !pc.localDescription) return;
      sent = true;
      socket.send(JSON.stringify({ type: pc.localDescription.type, sdp: pc.localDescription.sdp, connection }));
    };
    pc.onicegatheringstatechange = publish;
    if (track) {
      if (track.getSettings().displaySurface !== 'window' || track.readyState !== 'live') { ended(); return; }
      pc.addTransceiver(track, { direction: 'sendonly' });
      void pc.setLocalDescription().then(publish).catch(() => fallback('无法发送窗口画面'));
    } else {
      pc.ontrack = event => {
        if (event.track.kind !== 'video' || pc !== peer) return;
        const stream = new MediaStream([event.track]);
        const show = () => {
          if (pc !== peer || switching) return;
          clearTimeout(timeout);
          update({ message: '实时投屏', stream, specific });
        };
        event.track.onunmute = show;
        event.track.onmute = () => { if (pc === peer) update({ message: '画面已暂停' }); };
        if (!event.track.muted) show();
      };
    }
    receiveDescription = description => {
      if (switching) return;
      void pc.setRemoteDescription(description).then(async () => {
        if (peer !== pc || track || switching) return;
        await pc.setLocalDescription();
        publish();
      }).catch(() => fallback('窗口连接协商失败'));
    };
  }

  socket.onmessage = event => {
    if (closed) return;
    clearTimeout(heartbeat);
    heartbeat = setTimeout(() => fail('投屏服务已断开'), 45000);
    try {
      if (event.data instanceof ArrayBuffer) {
        if (!track && frameKey && pairId) void receiveFrame(pairId, frameKey, event.data).catch(frameError(pairId));
        return;
      }
      const data = JSON.parse(event.data);
      if (data.type === 'heartbeat') {
        if (track && track.getSettings().displaySurface !== 'window') return ended();
        socket.send(JSON.stringify({ type: 'pong' }));
      } else if (data.type === 'error' || data.type === 'ended') fail(data.message, data.status === 409 && !pairId);
      else if (data.type === 'waiting') {
        reset();
        if (track) update({ message: '等待查看' });
        else if (!globalThis.crypto?.subtle) update({ message: '请使用支持加密的浏览器，通过 HTTPS 打开工作台以查看电脑窗口。' });
        else if (data.canRequest) update({ message: data.message || '发起请求后，请在电脑上确认并选择窗口。仅当前账号可查看，授权最长一小时。', request });
        else update({ message: data.message || '未匹配到共享窗口。请更新 Mac 连接器，或在电脑浏览器的「设备 → 窗口投屏」中共享对应窗口。' });
      } else if (data.type === 'selecting' && !track) {
        update({ message: '等待电脑确认。请在电脑上选择对应的 Agent 窗口，确认后画面会自动显示。' });
      } else if (data.type === 'paired' && data.transport === 'frames') {
        void beginFrames(data.connection, data.native, data.specific).catch(frameError(data.connection));
      } else if (relay && data.connection === pairId && data.type === 'viewer-key') {
        relay.start(data.key);
      } else if (relay && data.connection === pairId && data.type === 'next') {
        relay.next();
      } else if (keys && data.connection === pairId && data.type === 'device-key') {
        frameKey = keys.derive(data.key);
        void frameKey.catch(frameError(pairId));
      } else if (data.type === 'paired') {
        paired(data.connection, data.iceServers, data.specific, data.canRelay);
      } else if (data.connection === pairId && data.type === (track ? 'answer' : 'offer')) {
        receiveDescription?.({ type: data.type, sdp: data.sdp });
      }
    } catch { fail('投屏服务返回异常'); }
  };
  socket.onerror = () => fail('无法连接投屏服务');
  socket.onclose = () => fail('投屏连接已关闭');
  track?.addEventListener('ended', ended);
  window.addEventListener('pagehide', ended);
  return stop;
}
