import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { backgroundRecord, defaultBackground, prepareBackground, presets, type Background } from './background.js';
import styles from './Appearance.module.css';

interface Appearance {
  current: Background;
  photo?: string;
  busy: boolean;
  error: string;
  change: (next: Background | File) => void;
}

const AppearanceContext = createContext<Appearance | null>(null);

export function AppearanceProvider({ storageKey, children }: { storageKey: string | null; children: ReactNode }) {
  const [current, setCurrent] = useState(defaultBackground);
  const [photo, setPhoto] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!storageKey) return;
    let active = true;
    backgroundRecord(storageKey).then(value => {
      if (active) setCurrent(value);
    }).catch(() => {
      if (active) setError('无法读取背景，请检查浏览器的本地存储权限。');
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [storageKey]);

  useEffect(() => {
    const url = current.image && URL.createObjectURL(current.image);
    setPhoto(url);
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [current.image]);

  async function change(next: Background | File) {
    if (busy || !storageKey) return;
    setBusy(true);
    setError('');
    try {
      const value: Background = next instanceof File ? { selected: 'custom', image: await prepareBackground(next) } : next;
      await backgroundRecord(storageKey, value).catch(() => { throw new Error('无法保存背景，请检查浏览器的本地存储权限和剩余空间。'); });
      setCurrent(value);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '更换背景失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return <AppearanceContext.Provider value={{ current, photo, busy, error: storageKey ? error : '无法识别当前账号或工作空间。', change }}>
    {children}
  </AppearanceContext.Provider>;
}

export function Wallpaper() {
  const { current, photo } = useContext(AppearanceContext)!;
  return <div aria-hidden="true" className={styles.wallpaper} data-background={current.selected}
    style={current.selected === 'custom' && photo ? { backgroundImage: `url("${photo}")` } : undefined} />;
}

export function AppearancePanel() {
  const { current, photo, busy, error, change } = useContext(AppearanceContext)!;
  const input = useRef<HTMLInputElement>(null);
  return <section className="config-band" aria-label="工作台背景">
    <h2>工作台背景</h2>
    <p>仅保存在此浏览器，按账号和工作空间分别设置。图片不会上传到服务器。</p>
    <div className={styles.options}>
      {Object.entries(presets).map(([id, label]) => <button type="button" key={id} disabled={busy}
        aria-pressed={current.selected === id} onClick={() => change({ ...current, selected: id as keyof typeof presets })}>
        <span className={styles.sample} data-background={id} />{label}
      </button>)}
      {photo && <button type="button" disabled={busy} aria-pressed={current.selected === 'custom'}
        onClick={() => change({ ...current, selected: 'custom' })}>
        <span className={styles.sample} style={{ backgroundImage: `url("${photo}")` }} />自定义图片
      </button>}
    </div>
    <div className={styles.actions}>
      <input ref={input} type="file" hidden aria-label="选择背景图片" accept="image/jpeg,image/png,image/webp"
        onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) change(file);
        }} />
      <button type="button" className="button primary" disabled={busy} onClick={() => input.current?.click()}>{photo ? '更换图片' : '选择图片'}</button>
      <button type="button" className="button secondary" disabled={busy} onClick={() => change(defaultBackground)}>恢复默认</button>
    </div>
    <p className={styles.hint}>支持 JPG、PNG、WebP，最大 10 MB。{photo && '恢复默认会移除本地保存的自定义图片。'}</p>
    {error ? <div className={styles.error} role="alert">{error}</div> : <div role="status" className={styles.status}>
      {busy ? '正在处理背景…' : `当前背景为${current.selected === 'custom' ? '自定义图片' : presets[current.selected]}`}
    </div>}
  </section>;
}
