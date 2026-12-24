import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { agentDisplayName } from '../../../shared/agentLabels.js';
import type { Device, Session } from '../../../shared/taskTypes.js';
import type { WindowTarget } from '../../../shared/windowShare.js';
import { captureWindow, connectWindow, watchWindow, type ShareState } from './stream.js';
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

export function DeviceWindows({ device, agents }: { device: Device; agents: string[] }) {
  const sharing = useContext(ShareContext);
  if (!sharing || !agents.length || device.sharedFromPersonal || (device.id !== 'local' && device.owner !== sharing.owner)) return null;
  return <details className={styles.setup + ' ' + styles.deviceSetup}>
    <summary>窗口投屏</summary>
    <p>在开发机上为每个 Agent 选择一次窗口。同一账号在「会话」中开启远程模式后，画面自动跟随会话。请保持此标签页打开，最长共享一小时。</p>
    <div>{agents.map(agent => <SourceButton key={agent} target={{ agent, deviceId: device.id }}
      label={`${device.name} · ${agentDisplayName(agent)}`}>{agentDisplayName(agent)}</SourceButton>)}</div>
  </details>;
}

function LiveWindow({ stream, label }: { stream: MediaStream; label: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const element = video.current!;
    element.srcObject = stream;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setExpanded(false); };
    window.addEventListener('keydown', escape);
    return () => { element.srcObject = null; window.removeEventListener('keydown', escape); };
  }, [stream]);
  return <div className={styles.stage} data-expanded={expanded}>
    <video ref={video} autoPlay playsInline muted aria-label={label} />
    <button type="button" onClick={() => setExpanded(!expanded)}>{expanded ? '退出全屏' : '全屏'}</button>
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
    <div className={styles.status} role="status">{state.stream ? (state.specific ? '会话专属窗口' : 'Agent 默认窗口') : state.message}
      {state.error && <button type="button" onClick={() => setRetry(value => value + 1)}>重试</button>}
    </div>
    {state.stream && <LiveWindow stream={state.stream} label={agentDisplayName(agent) + ' 远程窗口'} />}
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
      <details className={styles.setup}>
        <summary>共享本机窗口</summary>
        <p>仅向同一账号投屏，最长一小时。选「仅此会话」可为同一 Agent 的不同会话指定独立窗口。</p>
        <div>
          <SourceButton target={target} label={`${label} · ${session.title}`}>仅此会话</SourceButton>
          <SourceButton target={base} label={`${label} · ${deviceId}`}>此 Agent 的默认窗口</SourceButton>
        </div>
      </details>
    </div>
    {local ? <LiveWindow stream={local.stream} label={label + ' 本机窗口'} /> : <RemoteFeed target={target} key={keyFor(target)} />}
  </section>;
}
