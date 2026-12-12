import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStaticHandler } from '../src/http/staticAssets.js';

test('overlapping and failed Vite builds keep published pages, entries and older hashes readable', async t => {
  const { build } = await import('vite');
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'static-build-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'web/src/main.tsx'), site = path.join(root, 'web/src/site/main.ts');
  await mkdir(path.dirname(site), { recursive: true });
  await writeFile(app, 'import "./app.css"; console.log("app", __RELEASE__);');
  await writeFile(site, 'import "./site.css"; console.log("site", __RELEASE__);');
  await writeFile(path.join(root, 'web/src/app.css'), 'body { color: red }');
  await writeFile(path.join(root, 'web/src/site/site.css'), 'body { color: blue }');
  const publish = (version: string, duringBuild?: () => Promise<void>) => build({
    root, configFile: path.resolve('vite.config.ts'), logLevel: 'silent',
    build: { rollupOptions: { input: { app, site } } },
    define: { __RELEASE__: JSON.stringify(version) },
    plugins: [{ name: 'check-published-build', generateBundle: duringBuild }]
  });
  const read = (file: string) => readFile(path.join(root, 'public/build', file), 'utf8');
  const hashes = new Map<string, string>();
  async function checkPublished(version: string) {
    const manifest = JSON.parse(await read('.vite/manifest.json')) as Record<string, { file: string; css: string[] }>;
    for (const id of ['web/src/main.tsx', 'web/src/site/main.ts']) {
      const entry = manifest[id];
      assert.equal(entry.css.length, 1);
      assert.ok((await read(entry.file)).includes(version));
      for (const file of [entry.file, ...entry.css]) if (!hashes.has(file)) hashes.set(file, await read(file));
    }
    const entry = manifest['web/src/site/main.ts'];
    for (const page of ['site/index.html', 'site/docs/tasks/index.html']) {
      const html = await read(page);
      assert.ok(html.includes(`src="/${entry.file}"`) && html.includes(`href="/${entry.css[0]}"`));
    }
    for (const [file, content] of hashes) assert.equal(await read(file), content, file);
  }

  await publish('initial');
  await checkPublished('initial');
  // Suspend a build before writing, then let another build finish against the same output.
  await publish('outer', async () => {
    await checkPublished('initial');
    await publish('inner');
    await checkPublished('inner');
  });
  await checkPublished('outer');
  await assert.rejects(publish('failed', async () => { throw new Error('injected build failure'); }), /injected build failure/);
  await checkPublished('outer');
});

test('a missing or incomplete build manifest returns a recoverable response without exposing server paths', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'static-release-'));
  const vite = path.join(root, 'public/build/.vite');
  await mkdir(vite, { recursive: true });
  await writeFile(path.join(root, 'public/index.html'), '<script src="/__WEB_ENTRY__"></script>');
  const handler = createStaticHandler(root);
  const server = http.createServer((req, res) => { void handler(req, res, new URL('/tasks', 'http://localhost')).catch(() => { res.writeHead(500); res.end(); }); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.close(); await rm(root, { recursive: true, force: true }); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/tasks`;
  for (const content of ['', '{', '{}']) {
    if (content) await writeFile(path.join(vite, 'manifest.json'), content);
    const response = await fetch(url);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { error: 'web_unavailable', message: '前端资源暂不可用，请稍后刷新' });
  }
  await writeFile(path.join(vite, 'manifest.json'), JSON.stringify({ 'web/src/main.tsx': { isEntry: true, file: 'assets/app-dev.js' } }));
  assert.match(await (await fetch(url)).text(), /assets\/app-dev\.js/);
});

// Exercise real built files through the production static handler, without a database.
test('public HTML, documentation and discovery files are independently served with correct status and assets', async () => {
  const handler = createStaticHandler(path.resolve('.'));
  const server = http.createServer((req, res) => { void handler(req, res, new URL(req.url || '/', 'http://localhost')).catch(() => { res.writeHead(500); res.end(); }); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    for (const route of ['/', '/index.html', '/docs', '/docs/', '/docs/quickstart', '/docs/workspaces', '/docs/workspaces/', '/docs/tasks', '/docs/devices', '/docs/jira', '/docs/sessions', '/docs/self-hosting', '/docs/api', '/docs/troubleshooting', '/docs/development/']) {
      const response = await fetch(base + route);
      assert.equal(response.status, 200, route);
      const html = await response.text();
      assert.match(html, /<h1>/);
      assert.match(html, /name="description"/);
      assert.match(html, /rel="canonical"/);
      assert.doesNotMatch(html, /react-entry/);
      const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^" ]+)"/g)].map(match => match[1]);
      assert.equal(assets.length, 2);
      for (const asset of assets) assert.equal((await fetch(base + asset)).status, 200, asset);
      const head = await fetch(base + route, { method: 'HEAD' });
      assert.equal(head.status, 200); assert.equal(await head.text(), '');
    }
    for (const route of ['/docs/nonexistent', '/docs/nested/missing', '/docs/%2e%2e%2f.env']) assert.equal((await fetch(base + route)).status, 404);
    assert.equal((await fetch(base + '/docs', { method: 'POST' })).status, 404);
    for (const query of ['?google_login=test-exchange-code', '?auth_error=cancelled']) {
      const response = await fetch(base + '/' + query);
      assert.match(await response.text(), /react-entry/);
    }
    assert.match(await (await fetch(base + '/tasks')).text(), /react-entry/);
    const sitemap = await fetch(base + '/sitemap.xml');
    assert.match(sitemap.headers.get('content-type') || '', /application\/xml/);
    const sitemapBody = await sitemap.text();
    assert.match(sitemapBody, /https:\/\/autoworkflow.top\/docs\/api/);
    assert.match(sitemapBody, /https:\/\/autoworkflow.top\/docs\/workspaces/);
    assert.match(await (await fetch(base + '/robots.txt')).text(), /Disallow: \/api\//);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
