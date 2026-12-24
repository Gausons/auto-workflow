import { openWindowShare } from '../api/client.js';
import type { WindowTarget } from '../../../shared/windowShare.js';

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

export interface ShareState { message: string; stream?: MediaStream; error?: boolean; specific?: boolean; busy?: boolean }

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
  if (typeof RTCPeerConnection === 'undefined') throw new Error('当前浏览器不支持 WebRTC。');
  const socket = openWindowShare(target, track ? 'host' : 'viewer');
  let peer: RTCPeerConnection | undefined;
  let pairId = '';
  let closed = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let heartbeat = setTimeout(() => fail('投屏连接超时'), 12000);

  function reset() {
    clearTimeout(timeout);
    const current = peer;
    peer = undefined;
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
  function paired(connection: string, iceServers: RTCIceServer[], specific: boolean) {
    reset();
    pairId = connection;
    update({ message: '正在连接窗口…' });
    const pc = new RTCPeerConnection({ iceServers });
    peer = pc;
    timeout = setTimeout(() => fail('无法连接窗口，请检查网络或配置 TURN 中继。'), 30000);
    pc.onconnectionstatechange = () => {
      if (peer !== pc) return;
      if (pc.connectionState === 'connected') {
        clearTimeout(timeout);
        if (track) update({ message: '正在投屏' });
      }
      // Changing sessions closes the viewer peer before its signalling socket may finish closing.
      if (pc.connectionState === 'disconnected') {
        clearTimeout(timeout);
        timeout = setTimeout(() => fail('窗口连接中断，请重新连接'), 5000);
      } else if (['failed', 'closed'].includes(pc.connectionState)) fail('窗口连接中断，请重新连接');
    };
    // Send one complete description, including ICE candidates. No renegotiation or data channels.
    let sent = false;
    const publish = () => {
      if (sent || peer !== pc || pc.iceGatheringState !== 'complete' || !pc.localDescription) return;
      sent = true;
      socket.send(JSON.stringify({ type: pc.localDescription.type, sdp: pc.localDescription.sdp, connection }));
    };
    pc.onicegatheringstatechange = publish;
    if (track) {
      if (track.getSettings().displaySurface !== 'window' || track.readyState !== 'live') { ended(); return; }
      pc.addTransceiver(track, { direction: 'sendonly' });
      void pc.setLocalDescription().then(publish).catch(() => { if (pc === peer) fail('无法发送窗口画面'); });
    } else {
      pc.ontrack = event => {
        if (event.track.kind !== 'video' || pc !== peer) return;
        const stream = new MediaStream([event.track]);
        const show = () => { if (pc === peer) update({ message: '实时投屏', stream, specific }); };
        event.track.onunmute = show;
        event.track.onmute = () => { if (pc === peer) update({ message: '画面已暂停' }); };
        if (!event.track.muted) show();
      };
    }
    return publish;
  }

  let publish: (() => void) | undefined;
  socket.onmessage = event => {
    if (closed) return;
    clearTimeout(heartbeat);
    heartbeat = setTimeout(() => fail('投屏服务已断开'), 45000);
    try {
      const data = JSON.parse(event.data);
      if (data.type === 'heartbeat') {
        if (track && track.getSettings().displaySurface !== 'window') return ended();
        socket.send(JSON.stringify({ type: 'pong' }));
      } else if (data.type === 'error' || data.type === 'ended') fail(data.message, data.status === 409 && !pairId);
      else if (data.type === 'waiting') {
        reset();
        update({ message: track ? '等待查看' : '未匹配到共享窗口。请先在开发机上为此 Agent 或会话共享窗口。' });
      } else if (data.type === 'paired') {
        publish = paired(data.connection, data.iceServers, data.specific);
      } else if (data.connection === pairId && peer && data.type === (track ? 'answer' : 'offer')) {
        const pc = peer;
        void pc.setRemoteDescription({ type: data.type, sdp: data.sdp }).then(async () => {
          if (peer !== pc || track) return;
          await pc.setLocalDescription();
          if (peer === pc) publish?.();
        }).catch(() => { if (peer === pc) fail('窗口连接协商失败'); });
      }
    } catch { fail('投屏服务返回异常'); }
  };
  socket.onerror = () => fail('无法连接投屏服务');
  socket.onclose = () => fail('投屏连接已关闭');
  track?.addEventListener('ended', ended);
  window.addEventListener('pagehide', ended);
  return stop;
}
