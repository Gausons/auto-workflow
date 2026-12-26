import { expect, test } from '@playwright/test';
import { connectDeviceUpdates } from '../../src/deviceControlClient.js';
import { sendDeviceWindow, type OpenWindowCapture } from '../../src/deviceWindow.js';

test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });

test('a phone requests and views the selected PC window without a PC browser, session or local capture', async ({ page, request }, info) => {
  // Reuse the migration suite's personal account. Register only for a standalone run.
  const deviceId = 'window-mac', name = '开发 MacBook Pro', account = 'owner';
  const data = { username: account, password: 'Test-Web-E2E-Password-2026' };
  const login = await request.post('/api/auth/login', { data });
  const identity = login.status() === 401 ? await request.post('/api/auth/register', { data }) : login;
  expect(identity.ok(), await identity.text()).toBeTruthy();
  const { token } = await identity.json();
  const issued = await request.post('/api/auth/device-deployment', { headers: { Authorization: 'Bearer ' + token }, data: {} });
  const exchanged = await request.post('/api/auth/device-deployment/exchange', { data: { deploymentToken: (await issued.json()).deploymentToken } });
  const connector = (await exchanged.json()).token;
  const heartbeat = await request.post('/api/task-center', { headers: { Authorization: 'Bearer ' + connector },
    data: { action: 'heartbeat', deviceId, name, agents: ['codex', 'claude'], sessions: [],
      codexProjects: [{ id: 'demo', name: '演示项目', agent: 'codex', cwd: '/demo' }] } });
  expect(heartbeat.ok(), await heartbeat.text()).toBeTruthy();

  // Only replace the OS picker. Use the real device control socket, sender,
  // workbench relay, browser key exchange, image decoder and acknowledgement.
  const images = await page.evaluate(() => ['#162544', '#105345'].map((color, done) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200; canvas.height = 760;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#151c2b'; ctx.fillRect(0, 0, 1200, 760);
    ctx.fillStyle = color; ctx.fillRect(0, 0, 1200, 74);
    ctx.font = '28px sans-serif'; ctx.fillStyle = 'white';
    ctx.fillText('Codex    /    demo-project', 48, 47);
    ctx.fillText('测试画面', 1030, 47);
    ctx.font = '27px monospace';
    ctx.fillText('›  运行项目测试，检查本次修改。', 48, 156);
    ctx.fillStyle = '#aec5ee';
    ctx.fillText('$ pnpm test', 48, 248);
    ctx.fillText('  src/window.test.ts', 48, 308);
    if (done) {
      ctx.fillStyle = '#7ce7bd';
      ctx.fillText('  ✓  12 tests passed', 48, 368);
      ctx.fillStyle = 'white';
      ctx.fillText('测试全部通过。', 48, 468);
    }
    return canvas.toDataURL('image/jpeg').split(',')[1];
  }));
  const base = new URL(heartbeat.url()), stop = new AbortController(), signal = stop.signal;
  const opened: string[] = [], reads: string[] = [], sources: Promise<void>[] = [];
  let approve: () => void = () => {}, stopped = 0;
  const picker: OpenWindowCapture = handlers => {
    opened.push(handlers.agent);
    if (opened.length === 1) queueMicrotask(() => handlers.ended('cancelled'));
    else approve = handlers.ready;
    return {
      read(command) {
        reads.push(command);
        if (command === 'start' || reads.length === 2) {
          handlers.frame(new Uint8Array(Buffer.from(images[command === 'start' ? 0 : 1], 'base64')));
        }
      },
      stop() { stopped++; }
    };
  };
  const control = connectDeviceUpdates({ url: new URL('/api/realtime', base), token: connector, deviceId, signal, wake() {},
    onWindowRequest(requestId, agent) {
      sources.push(sendDeviceWindow({ base, agent, token: connector, deviceId, account, requestId, signal }, picker));
    }
  });
  try {
    await page.addInitScript(value => {
      sessionStorage.setItem('bugflow.sessionToken', value);
      Object.defineProperty(window, 'RTCPeerConnection', { value: undefined });
      Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: () => {
        sessionStorage.setItem('attempted-local-capture', 'true');
        throw new Error('phone must stay receive-only');
      } });
    }, token);
    await page.goto('/devices');
    const card = page.getByRole('article', { name });
    await card.getByText('窗口投屏').click();
    await expect(card.getByText('用这台电脑的浏览器共享')).toHaveCount(0);
    await expect(card.getByRole('button', { name: '查看 Claude Code' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('phone-devices.png') });
    await card.getByRole('button', { name: '查看 Codex' }).click();
    const dialog = page.getByRole('dialog', { name: name + ' 的 Agent 窗口' });
    const ask = dialog.getByRole('button', { name: '请求电脑授权' });
    const picture = dialog.getByRole('img', { name: 'Codex 远程窗口' });
    await expect(ask).toBeVisible();
    await page.screenshot({ path: info.outputPath('phone-approval.png') });
    expect(opened).toHaveLength(0);
    await ask.click();
    await expect(dialog.getByText('电脑已取消窗口共享。')).toBeVisible();
    await ask.click();
    await expect(dialog.getByText(/等待电脑确认/)).toBeVisible();
    await expect.poll(() => opened.length).toBe(2);
    expect(reads).toHaveLength(0);
    await expect(picture).toHaveCount(0);
    approve();
    await expect(picture).toBeVisible();
    await expect.poll(() => reads.length).toBe(3);
    const green = await picture.evaluate((img: HTMLImageElement) => {
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(10, 10, 1, 1).data[1];
    });
    expect(green).toBeGreaterThan(65);
    await page.screenshot({ path: info.outputPath('phone-connected.png') });
    const portraitHeight = (await picture.boundingBox())!.height;
    await dialog.getByRole('button', { name: '放大' }).click();
    expect((await picture.boundingBox())!.width).toBe(780);
    expect((await picture.boundingBox())!.height).toBe(portraitHeight);
    await page.screenshot({ path: info.outputPath('phone-zoom.png') });
    await dialog.getByRole('button', { name: '放大' }).click();
    await dialog.getByRole('button', { name: '放大' }).click();
    expect((await picture.boundingBox())!.height).toBeCloseTo(1560 * 760 / 1200, 0);
    await dialog.getByRole('button', { name: '适应窗口' }).click();
    await dialog.getByRole('button', { name: '全屏', exact: true }).click();
    await page.setViewportSize({ width: 844, height: 390 });
    await expect.poll(async () => (await picture.boundingBox())?.width).toBe(844);
    expect((await picture.boundingBox())!.height).toBe(390);
    await page.screenshot({ path: info.outputPath('phone-landscape.png') });
    await page.keyboard.press('Escape');
    await expect(dialog.getByRole('button', { name: '全屏', exact: true })).toBeVisible();
    const switcher = dialog.getByRole('combobox', { name: '切换 Agent' });
    await switcher.selectOption('claude');
    await expect(picture).toHaveCount(0);
    await expect(ask).toBeVisible();
    await expect.poll(() => reads.at(-1)).toBe('pause');
    await switcher.selectOption('codex');
    await expect(picture).toBeVisible();
    await dialog.getByRole('button', { name: '关闭查看' }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => reads.at(-1)).toBe('pause');
    await card.getByRole('button', { name: '查看 Codex' }).click();
    await expect(picture).toBeVisible();
    expect(opened).toEqual(['codex', 'codex']);
    await dialog.getByRole('button', { name: '停止电脑共享' }).click();
    await expect(ask).toBeVisible();
    await expect(picture).toHaveCount(0);
    await expect.poll(() => stopped).toBe(2);
    expect(await page.evaluate(() => sessionStorage.getItem('attempted-local-capture'))).toBeNull();
  } finally {
    stop.abort();
    await Promise.all([control, ...sources]);
  }
});
