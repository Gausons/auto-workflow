import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { agentDisplayName } from '../../../shared/agentLabels.js';
import type { Device, Session } from '../../../shared/taskTypes.js';
import type { WindowTarget } from '../../../shared/windowShare.js';
import { captureWindow, connectWindow, watchWindow, type ShareState, type WindowFrame } from './stream.js';
import styles from './WindowShare.module.css';

interface Source {
  key: string;
  label: string;
  stream: MediaStream;
  stop(): void;
  message: string;
}
interface Sharing {
  sources: Source[];
  follow: boolean;
  toggle(): void;
  choose(target: WindowTarget, label: string): void;
  pending: boolean;
  owner: string;
}

const ShareContext = createContext<Sharing | null>(null);
const keyFor = ({ deviceId, agent, sessionId }: WindowTarget) => JSON.stringify([deviceId, agent, sessionId]);
const problem = (error: unknown) => error instanceof Error ? error.message : '无法共享窗口';

export function WindowShareProvider({ children, owner }: { children: ReactNode; owner: string }) {
  const [follow, setFollow] = useState(false);
  const [sources, setSources] = useState<Source[]>([]);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const active = useRef(new Map<string, Source>());
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    const shares = active.current;
    return () => {
      alive.current = false;
      for (const source of shares.values()) source.stop();
      shares.clear();
    };
  }, []);

  async function choose(target: WindowTarget, label: string) {
    const key = keyFor(target);
    const shares = active.current;
    if (pending || shares.has(key)) return;
    setError('');
    setPending(true);
    let track: MediaStreamTrack | undefined;
    try {
      track = await captureWindow();
      if (!alive.current) { track.stop(); return; }
      const close = connectWindow(target, track, state => {
        const entry = shares.get(key);
        if (!entry) return;
        if (state.error) {
          shares.delete(key);
          setError(label + ' · ' + state.message);
        } else shares.set(key, { ...entry, message: state.message });
        setSources([...shares.values()]);
      });
      shares.set(key, {
        key, label, message: '正在连接', stream: new MediaStream([track]),
        stop() {
          close();
          shares.delete(key);
          if (alive.current) setSources([...shares.values()]);
        }
      });
      setSources([...shares.values()]);
    } catch (failure) {
      track?.stop();
      setError(failure instanceof DOMException && failure.name === 'NotAllowedError' ? '未授权共享窗口，已取消。' : problem(failure));
    } finally { setPending(false); }
  }

  return <ShareContext.Provider value={{ follow, toggle: () => setFollow(value => !value), sources, choose, pending, owner }}>
    {children}
    {(error || sources.length > 0) && <aside className={styles.indicator} aria-label="本机窗口共享">
      {error && <div role="alert">{error}<button type="button" onClick={() => setError('')}>关闭</button></div>}
      {sources.length > 0 && <details>
        <summary>正在共享 {sources.length} 个窗口</summary>
        {sources.map(source => <div key={source.key}><span>{source.label} · {source.message}</span>
          <button type="button" onClick={source.stop}>停止</button></div>)}
        <button type="button" onClick={() => sources.forEach(source => source.stop())}>全部停止</button>
      </details>}
    </aside>}
  </ShareContext.Provider>;
}

export function FollowToggle() {
  const sharing = useContext(ShareContext);
  if (!sharing) return null;
  return <button type="button" className={sharing.follow ? 'button primary' : 'button secondary'} aria-pressed={sharing.follow}
    onClick={sharing.toggle}>{sharing.follow ? '退出远程模式' : '远程模式'}</button>;
}

function SourceButton({ target, label, children }: { target: WindowTarget; label: string; children: string }) {
  const sharing = useContext(ShareContext)!;
  const source = sharing.sources.find(item => item.key === keyFor(target));
  return <button type="button" disabled={sharing.pending} onClick={source ? source.stop : () => sharing.choose(target, label)}>
    {source ? '停止共享 · ' + children : children}
  </button>;
}

function DesktopOnly({ children }: { children: ReactNode }) {
  const [desktop, setDesktop] = useState(false);
  useEffect(() => {
    if (!navigator.mediaDevices?.getDisplayMedia || !window.matchMedia) return;
    const media = window.matchMedia('(min-width: 861px) and (pointer: fine)');
    const change = () => setDesktop(media.matches);
    change();
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  return desktop ? children : null;
}

export function DeviceWindows({ device, agents }: { device: Device; agents: string[] }) {
  const sharing = useContext(ShareContext);
  const [selected, setSelected] = useState('');
  const offline = device.id !== 'local' && !device.online;
  useEffect(() => {
    if (offline || !agents.includes(selected)) setSelected('');
  }, [offline, agents, selected]);
  if (!sharing || !agents.length || device.sharedFromPersonal || (device.id !== 'local' && device.owner !== sharing.owner)) return null;
  return <>
    <details className={styles.setup + ' ' + styles.deviceSetup}>
      <summary>窗口投屏</summary>
      {offline ? <p>电脑已离线，重新连接后可查看窗口。</p> : <>
        <DesktopOnly><p>在手机上登录同一账号，进入「设备」选择这台电脑和 Agent。首次查看需在电脑上授权。</p></DesktopOnly>
        <div className={styles.viewActions}>{agents.map(agent => <button key={agent} type="button" onClick={() => setSelected(agent)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <path d="M2 12Q12 -3 22 12Q12 27 2 12Z" /><circle cx="12" cy="12" r="3" />
          </svg>查看 {agentDisplayName(agent)}
        </button>)}</div>
        <DesktopOnly><details className={styles.manual}>
          <summary>用这台电脑的浏览器共享</summary>
          <p>仅在 {device.name} 上使用。选择这台电脑的应用窗口后，保持此页打开。仅同一账号可查看，最长一小时。直连失败时使用加密中继。</p>
          <div>{agents.map(agent => <SourceButton key={agent} target={{ agent, deviceId: device.id }}
            label={`${device.name} · ${agentDisplayName(agent)}`}>{agentDisplayName(agent)}</SourceButton>)}</div>
        </details></DesktopOnly>
      </>}
    </details>
    {selected && !offline && agents.includes(selected) && <DeviceViewer device={device} agent={selected} agents={agents} select={setSelected} />}
  </>;
}

function DeviceViewer({ device, agent, agents, select }: { device: Device; agent: string; agents: string[]; select(agent: string): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const target = { deviceId: device.id, agent };
  const local = useContext(ShareContext)?.sources.find(item => item.key === keyFor(target));
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className={styles.viewer} aria-label={device.name + ' 的 Agent 窗口'} onCancel={() => select('')}>
    <header>
      <strong title={device.name}>{device.name}</strong>
      <select aria-label="切换 Agent" value={agent} onChange={event => select(event.target.value)}>
        {agents.map(id => <option key={id} value={id}>{agentDisplayName(id)}</option>)}
      </select>
      <button type="button" onClick={() => select('')} aria-label="关闭查看">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6" /></svg>
      </button>
    </header>
    {local ? <>
      <div className={styles.status} role="status">正在共享此窗口，可在手机上查看。</div>
      <LiveWindow key={local.key} stream={local.stream} label={agentDisplayName(agent) + ' 本机窗口'} />
    </> : <RemoteFeed target={target} key={agent} />}
  </dialog>;
}

function LiveWindow({ stream, frame, label }: { stream?: MediaStream; frame?: WindowFrame; label: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [ratio, setRatio] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!stream) return;
    const element = video.current!;
    const resize = () => { if (element.videoHeight) setRatio(element.videoWidth / element.videoHeight); };
    element.addEventListener('resize', resize);
    element.srcObject = stream;
    return () => { element.removeEventListener('resize', resize); element.srcObject = null; };
  }, [stream]);
  useEffect(() => {
    if (!frame) return;
    const url = URL.createObjectURL(frame.image);
    image.current!.src = url;
    return () => URL.revokeObjectURL(url);
  }, [frame]);
  useEffect(() => {
    if (!expanded) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setExpanded(false); }
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [expanded]);
  // Enlarge the fitted image, leaving letterboxing outside the scroll range.
  const size = zoom * 100;
  return <div className={styles.stage} data-expanded={expanded}>
    <div className={styles.viewport}>
      <div style={{ width: `max(100%, min(${size}cqw, ${size * ratio}cqh))`,
        height: `max(100%, min(${size}cqh, ${size / ratio}cqw))` }}>
        {frame ? <img ref={image} alt={label} draggable={false} onLoad={({ currentTarget }) => {
          setRatio(currentTarget.naturalWidth / currentTarget.naturalHeight);
          frame.loaded();
        }} onError={frame.failed} /> :
          <video ref={video} autoPlay playsInline muted aria-label={label} />}
      </div>
    </div>
    <div className={styles.tools}>
      <button type="button" aria-label="缩小" disabled={zoom === 1} onClick={() => setZoom(zoom - 1)}>−</button>
      <button type="button" aria-label="适应窗口" onClick={() => setZoom(1)}>{zoom}×</button>
      <button type="button" aria-label="放大" disabled={zoom === 4} onClick={() => setZoom(zoom + 1)}>＋</button>
      <button type="button" onClick={() => setExpanded(!expanded)}>{expanded ? '退出全屏' : '全屏'}</button>
    </div>
  </div>;
}

function RemoteFeed({ target }: { target: WindowTarget }) {
  const [state, setState] = useState<ShareState>({ message: '正在查找共享窗口…' });
  const [retry, setRetry] = useState(0);
  const { deviceId, agent, sessionId } = target;
  useEffect(() => {
    setState({ message: '正在查找共享窗口…' });
    try { return watchWindow({ deviceId, agent, sessionId }, setState); }
    catch (failure) { setState({ message: problem(failure), error: true }); }
  }, [deviceId, agent, sessionId, retry]);
  return <>
    <div className={styles.status} data-live={!!(state.frame || state.stream)} role="status">
      {!sessionId && state.request && <div className={styles.requestTitle}>
        <svg viewBox="0 0 72 52" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" aria-hidden="true">
          <rect x="3" y="5" width="49" height="34" rx="5" /><path d="M27 39v7m-11 0h22M17 22h19m-6-6 6 6-6 6" />
          <rect x="45" y="16" width="23" height="34" rx="4" fill="var(--bg)" /><path d="M55 45h3" />
        </svg>
        查看 {agentDisplayName(agent)} 窗口
      </div>}
      <span>{state.stream ? (state.specific ? '会话专属窗口' : 'Agent 默认窗口') : state.message}</span>
      {state.request && <button type="button" onClick={state.request}>请求电脑授权</button>}
      {state.frame && <small>加密中继</small>}
      {state.frame?.stopSharing && <button type="button" onClick={state.frame.stopSharing}>停止电脑共享</button>}
      {state.error && <button type="button" onClick={() => setRetry(value => value + 1)}>重试</button>}
    </div>
    {(state.stream || state.frame) && <LiveWindow stream={state.stream} frame={state.frame} label={agentDisplayName(agent) + ' 远程窗口'} />}
  </>;
}

export function SessionWindow({ session, id }: { session: Session; id: string }) {
  const sharing = useContext(ShareContext);
  if (!sharing?.follow) return null;
  const { deviceId, agent } = session;
  if (!deviceId || !agent) return <div role="status">当前会话缺少设备或 Agent 信息，未连接窗口。</div>;
  const base = { deviceId, agent };
  const target = { ...base, sessionId: id };
  const label = agentDisplayName(agent);
  const local = sharing.sources.find(item => item.key === keyFor(target)) || sharing.sources.find(item => item.key === keyFor(base));
  return <section className={styles.projection} aria-label="会话投屏">
    <div className={styles.bar}><strong>{label} · 跟随会话</strong>
      <DesktopOnly><details className={styles.setup}>
        <summary>共享本机窗口</summary>
        <p>仅向同一账号投屏，最长一小时。直连失败时使用加密中继。选「仅此会话」可为同一 Agent 的不同会话指定独立窗口。</p>
        <div>
          <SourceButton target={target} label={`${label} · ${session.title}`}>仅此会话</SourceButton>
          <SourceButton target={base} label={`${label} · ${deviceId}`}>此 Agent 的默认窗口</SourceButton>
        </div>
      </details></DesktopOnly>
    </div>
    {local ? <LiveWindow stream={local.stream} label={label + ' 本机窗口'} /> : <RemoteFeed target={target} key={keyFor(target)} />}
  </section>;
}
