import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { connectDeviceUpdates, runDeviceControl } from '../../src/deviceControlClient.js';
import { RemoteCodexWorker } from '../../src/remoteCodexWorker.js';
import { createApp, openDatabase } from './database.js';

// Run separately from the parallel regression suite to measure elapsed time.
test('display the remote branch within one second of requesting it', { timeout: 60_000 }, async t => {
  const rootDir = await realpath(await mkdtemp(path.join(tmpdir(), 'branch-latency-')));
  const repo = path.join(rootDir, 'repo');
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
  git('init', '-b', 'demo-main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial');
  git('branch', 'feature/test');

  const app = createApp({ rootDir, environment: {
    LOCAL_EXECUTION_ENABLED: 'false', ACP_ENABLED: 'false', CODEX_EXECUTABLE: path.join(rootDir, 'missing-codex'),
    IDE_HISTORY_CODEX_DIR: path.join(rootDir, 'no-codex-history'), IDE_HISTORY_CLAUDE_DIR: path.join(rootDir, 'no-claude-history')
  } });
  const db = openDatabase(rootDir);
  t.after(async () => { await app.close(); db.close(); await rm(rootDir, { recursive: true, force: true }); });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`, password = 'branch-latency-fixture';
  await db.createUser('default', { username: 'owner', password }, { bootstrap: true });
  const { token } = await db.login('default', 'owner', password);
  const deviceId = 'fixture';
  let discoveries = 0, rtt = 0;
  const request = async (method: string, body?: unknown, endpoint?: string) => {
    const oneWay = rtt / 2;
    if (oneWay) await delay(oneWay);
    const response = await fetch(base + endpoint, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
    const data = await response.json();
    if (oneWay) await delay(oneWay);
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status} ${endpoint}`), { status: response.status });
    return data;
  };
  const worker = new RemoteCodexWorker({ deviceId, workspace: repo, directory: path.join(rootDir, 'journal'), request,
    runnerFactory: () => ({
      async projects() { discoveries++; await delay(700); return [{ id: 'p', name: 'Codex', cwd: repo, agent: 'codex' }]; },
      close() {}
    }) });
  await request('POST', { action: 'heartbeat', deviceId, name: 'fixture', agents: ['codex'], capabilities: { gitBranches: true },
    codexProjects: await worker.projects(), sessions: [] }, '/api/task-center');

  const browser = await chromium.launch();
  const stop = new AbortController();
  const loops = runDeviceControl({ signal: stop.signal, async work() {}, async controls() {}, async heartbeat() {},
    git: id => worker.syncGit(id), onError: error => { throw error; },
    subscribe: (wake, signal) => connectDeviceUpdates({ url: new URL('/api/realtime', base), token, deviceId, signal,
      wake: (scope, id) => setTimeout(() => wake(scope, id), rtt / 2) })
  }).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
  try {
    const page = await browser.newPage();
    await page.addInitScript(value => sessionStorage.setItem('bugflow.sessionToken', value), token);
    let started = 0;
    page.on('request', req => {
      if (!started && req.url().endsWith('/api/task-center/git') && req.method() === 'POST') started = performance.now();
    });
    const samples: number[] = [];
    for (rtt of [0, 120, 120, 120, 120, 200, 200, 200, 200, 200, 200, 200, 200]) {
      started = 0;
      const navigation = performance.now();
      await page.goto(`${base}/tasks/new?deviceId=${deviceId}`);
      await page.waitForFunction(() => document.querySelector('[aria-label="Git 分支"]')?.textContent?.includes('demo-main'), undefined, { timeout: 6000 });
      const end = performance.now();
      assert.ok(started >= navigation, 'each page must start a fresh branch read');
      samples.push(end - started);
      t.diagnostic(`设备往返 ${rtt} ms，页面加载到分支显示 ${Math.round(end - navigation)} ms，其中读取 ${Math.round(end - started)} ms`);
    }
    assert.equal(discoveries, 1);
    assert.ok(Math.max(...samples) < 1000, '分支读取超过 1 秒');
  } finally {
    stop.abort();
    await browser.close();
    const failure = await loops;
    worker.close();
    if (failure) throw failure;
  }
});
