import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { acpPresets, isAdditionalAcpAgent } from '../../../shared/acpAgents.js';
import { deviceDeploymentCommand, validateDeviceDeployment, type DeviceDeploymentMode } from '../../../shared/deviceDeployment.js';
import { apiRequest } from '../api/client.js';
import styles from './DeviceConnectionGuide.module.css';

const optionalAgents = acpPresets.filter(agent => isAdditionalAcpAgent(agent.id));

export function DeviceConnectionGuide({ username = '' }: { username?: string }) {
  const [mode, setMode] = useState<DeviceDeploymentMode>('service');
  const [agents, setAgents] = useState<Record<string, boolean>>({});
  const selectedIds = optionalAgents.filter(agent => agents[agent.id]).map(agent => agent.id);
  const [copyResult, setCopyResult] = useState<{ command: string; copied: boolean }>();
  const [now, setNow] = useState(Date.now());
  const deployment = useMutation({
    mutationFn: async () => {
      const result = await apiRequest<{ deploymentToken: string; expiresAt: number }>('/api/auth/device-deployment', { method: 'POST', body: '{}' });
      return validateDeviceDeployment({ ...result, url: location.origin });
    },
    retry: false,
    onMutate: () => setCopyResult(undefined),
    onSuccess: async result => { setNow(Date.now()); if (result.expiresAt > Date.now()) await copy(deviceDeploymentCommand(result, mode, selectedIds)); }
  });
  useEffect(() => {
    if (!deployment.data) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [deployment.data]);
  async function copy(command: string) {
    try { await navigator.clipboard.writeText(command); setCopyResult({ command, copied: true }); }
    catch { setCopyResult({ command, copied: false }); }
  }
  const expiresAt = deployment.data?.expiresAt ?? 0;
  const expired = !!deployment.data && expiresAt <= now;
  const command = deployment.isSuccess && !expired ? deviceDeploymentCommand(deployment.data, mode, selectedIds) : '';
  const copied = copyResult?.command === command && copyResult.copied;
  const copyError = copyResult?.command === command && !copyResult.copied;
  const remaining = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return <article className={styles.guide}>
    <div className={styles.heading}><span className={styles.badge}>一键部署</span><h2>连接本机 Agent</h2></div>
    <p>生成命令，在开发机终端粘贴运行。自动安装连接器并连接当前账号，无需输入密码或创建配置文件。<a href="/docs/devices#agents" target="_blank" rel="noreferrer">如何接入 Pi、DeepSeek Harness 等 Agent ↗</a></p>
    <div className={styles.steps}><span>① 生成并复制命令</span><span>② 终端粘贴运行</span><span>③ 设备上线</span></div>
    <label className={styles.mode}>部署模式
      <select value={mode} disabled={deployment.isPending} onChange={event => {
        setMode(event.target.value === 'background' ? 'background' : 'service');
        setCopyResult(undefined);
      }}>
        <option value="service">macOS 常驻</option>
        <option value="background">普通后台（macOS / Linux / Windows）</option>
      </select>
    </label>
    <p className="tc-meta">{mode === 'service'
      ? '需 Node.js 22.16+（含 npm）和已登录的 Agent。连接器安装在用户目录，启用登录后自动上线和设备授权续期。重新部署会自动停用同一设备的旧常驻连接，请先确认没有任务正在执行。'
      : '需 Node.js 22.16+ 和已登录的 Agent。重新部署前，请先手动停止同一设备的旧连接。设备上线后自动转入后台，可关闭终端。'}</p>
    <details className={styles.details}>
      <summary>额外启用 Agent（可选）{selectedIds.length > 0 && ` · 已选 ${selectedIds.length} 个`}</summary>
      <p>此选项需要新版连接器。勾选后，连接器会在原有配置之外探测这些 Agent。请先在开发机安装所需的 Agent 和适配器，并完成登录。</p>
      <fieldset className={styles.agents} aria-label="额外启用的 Agent" disabled={deployment.isPending}>
        {optionalAgents.map(({ id, name }) => <label key={id}>
          <input type="checkbox" checked={!!agents[id]} onChange={event => {
            setAgents({ ...agents, [id]: event.target.checked });
            setCopyResult(undefined);
          }} />
          {name}
        </label>)}
      </fieldset>
    </details>
    <button className="button primary" type="button" disabled={deployment.isPending} onClick={() => deployment.mutate()}>{deployment.isPending ? '正在生成临时令牌…' : deployment.data ? '重新生成部署命令' : '生成并复制部署命令'}</button>
    {deployment.isError && <p role="alert">生成失败：{deployment.error.message}。请重试；此前的命令可能已失效。</p>}
    {command && <>
      <textarea className={styles.command} aria-label="一键部署命令" readOnly rows={3} value={command} />
      <button className="button secondary" type="button" onClick={() => void copy(command)}>{copied ? '已复制，再次复制' : '复制部署命令'}</button>
      <p className={styles.status} role="status">{copied ? '命令已复制，尚未部署。' : copyError ? '命令已生成。' : '命令已更新，请重新复制后再运行。'}请在 {Math.floor(remaining / 60)} 分 {remaining % 60} 秒内运行，仅可使用一次；本页会自动更新设备状态。</p>
    </>}
    {expired && <p role="status">部署命令已过期，请重新生成。</p>}
    {copyError && command && <p role="alert">自动复制失败，请点击“复制部署命令”或选中上方命令手动复制。</p>}
    <details className={styles.details}><summary>连接选项与使用说明</summary>
      <p>工作台：{location.origin} · 连接账号：{username || '当前账号'}。</p>
      <p>临时令牌有效期最长 10 分钟，重新生成会使旧命令失效。命令含一次性接入凭据，请勿分享；不会包含浏览器登录令牌，Google 账号也可直接接入。</p>
      {mode === 'service'
        ? <p>常驻凭据仅当前用户可读，连续 30 天未续期后需要重新接入。工作台、空间、账号和状态目录都相同时，重新部署会保留设备标识和执行记录。从普通后台切换时，请先手动停止旧连接。</p>
        : <p>普通后台设备会话有效 24 小时，保存在进程内存中。电脑重启、会话过期或兑换失败后，请重新生成命令。</p>}
      <p>默认使用用户主目录，允许远程执行并同步历史摘要。终端会显示日志路径和停止命令；使用 <code>npx --yes agent-workbench-connector@latest --status</code> 查看状态，使用 <code>--stop 连接标识</code> 正常停止。旧版前台连接器请先按 Ctrl+C 退出。</p>
      <a href="/docs/devices" target="_blank" rel="noreferrer">查看连接器高级配置 ↗</a>
    </details>
    {['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && <p className="tc-callout">当前地址仅适用于本机。跨设备使用时，请先通过开发机能够访问的工作台 HTTPS 地址打开本页，再生成命令。</p>}
  </article>;
}
