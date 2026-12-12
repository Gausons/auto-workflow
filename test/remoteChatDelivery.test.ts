import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { RemoteCodexWorker } from '../src/remoteCodexWorker.js';

type Options = ConstructorParameters<typeof RemoteCodexWorker>[0];
type Job = Parameters<Parameters<NonNullable<Options['runnerFactory']>>[0]>[0];
type Report = Job & { chatFiles?: Array<{ name: string; data: string }>; chatDeliveryError?: string };

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'remote-chat-'));
  const workspace = path.join(root, 'workspace'), directory = path.join(root, 'journal');
  await mkdir(workspace);
  const jobs: Job[] = [], started: Job[] = [], reports: Report[] = [], workers: RemoteCodexWorker[] = [];
  const queue = (overrides: Partial<Job> = {}) => {
    const job: Job = { id: randomUUID(), deviceId: 'remote', projectId: 'p', cwd: workspace, prompt: '生成发布清单', status: 'queued', chatDelivery: true, ...overrides };
    jobs.push(job);
    return job.id;
  };
  const worker = () => {
    const instance = new RemoteCodexWorker({
      deviceId: 'remote', workspace, directory,
      request(method, body) {
        if (method === 'GET') return { executions: structuredClone(jobs) };
        const { action, executionId, report } = body as { action: string; executionId: string; report: Report };
        const job = jobs.find(item => item.id === executionId)!;
        if (action === 'claim') {
          assert.equal(job.status, 'queued');
          job.status = 'launching';
          return { job: structuredClone(job) };
        }
        assert.equal(action, 'report');
        job.status = report.status;
        reports.push(report);
        return { executionId };
      },
      runnerFactory: update => ({
        projects: async () => [{ id: 'p', cwd: workspace }],
        start(job: Job) { started.push(job); update({ ...job, status: 'running' }); },
        close() {}
      })
    });
    workers.push(instance);
    return instance;
  };
  t.after(async () => {
    for (const item of workers) { item.close(); await item.queue; }
    await rm(root, { recursive: true, force: true });
  });
  return { workspace, directory, root, worker, queue, reports, started };
}

function deliveryFolder(job: Job) {
  const name = job.prompt?.match(/\.agentflow-delivery-[\w-]+/)?.[0];
  assert.ok(name);
  return path.join(job.cwd!, name);
}

test('chat deliveries are scoped to the validated job and survive lost acknowledgments and changed files', async t => {
  const f = await fixture(t);
  const id = f.queue();
  f.queue({ chatDelivery: undefined });
  const worker = f.worker();
  await Promise.all([worker.sync(false), worker.sync(false)]);
  assert.equal(f.started.length, 2);
  const [chat, ordinary] = f.started;
  assert.match(chat.prompt!, /^生成发布清单\n\n/);
  assert.equal(ordinary.prompt, '生成发布清单');
  const folder = deliveryFolder(chat);
  const bytes = Buffer.from([0, 255, 128, 10]);
  await writeFile(path.join(folder, '清单.bin'), bytes);
  await writeFile(path.join(f.workspace, 'private.txt'), 'never upload');
  worker.update({ ...ordinary, status: 'completed', output: path.join(f.workspace, 'private.txt') });
  await worker.flush();
  assert.ok(f.reports.every(report => !('chatFiles' in report) && !('chatDeliveryError' in report)));
  const request = worker.request;
  worker.request = async (method, body, endpoint) => {
    await request(method, body, endpoint);
    throw new Error('lost acknowledgment');
  };
  const completed = { ...chat, status: 'completed', output: '请下载清单' };
  worker.update({ ...completed, releaseStatus: 'releasing' });
  await assert.rejects(worker.flush(), /lost acknowledgment/);
  const expected = [{ name: '清单.bin', data: bytes.toString('base64') }];
  assert.deepEqual(f.reports.at(-1)?.chatFiles, expected);
  assert.ok(!('chatFiles' in worker.saved.get(id)!));
  await writeFile(path.join(folder, '清单.bin'), 'new bytes');
  await writeFile(path.join(folder, 'extra.txt'), 'never upload');
  worker.update({ ...completed, releaseStatus: 'released' });
  await assert.rejects(worker.flush(), /lost acknowledgment/);
  const final = f.reports.at(-1);
  assert.deepEqual(final?.chatFiles, expected);
  worker.close();
  const restarted = f.worker();
  await Promise.all([restarted.sync(false), restarted.syncControls()]);
  assert.deepEqual(f.reports.filter(item => item.id === id).at(-1), final);
  const count = f.reports.filter(item => item.id === id && item.status === 'completed').length;
  assert.equal(count, 3);
  assert.ok(!(await readdir(f.directory)).includes(id + '.json.delivery'));
  await f.worker().sync(false);
  assert.equal(f.reports.filter(item => item.id === id && item.status === 'completed').length, count);
  assert.equal(f.started.length, 2);
});

test('a release arriving during upload stays pending across restart without repeating delivered files', async t => {
  const f = await fixture(t);
  const id = f.queue();
  const worker = f.worker();
  await worker.sync(false);
  const chat = f.started[0];
  await writeFile(path.join(deliveryFolder(chat), 'result.txt'), 'done');
  const request = worker.request;
  const completed = { ...chat, status: 'completed' };
  worker.request = async (method, body, endpoint) => {
    const result = await request(method, body, endpoint);
    worker.update({ ...completed, releaseStatus: 'released' });
    return result;
  };
  worker.update({ ...completed, releaseStatus: 'releasing' });
  await worker.flush();
  worker.close();
  assert.ok(!(await readdir(f.directory)).includes(id + '.json.delivery'));
  // Simulate interruption between the durable acknowledgment and cleanup.
  await writeFile(path.join(f.directory, id + '.json.delivery'), 'stale');
  await f.worker().sync(false);
  assert.ok(!(await readdir(f.directory)).includes(id + '.json.delivery'));
  const reports = f.reports.filter(item => item.status === 'completed');
  assert.deepEqual(reports.map(item => item.releaseStatus), ['releasing', 'released']);
  assert.deepEqual(reports[0].chatFiles, [{ name: 'result.txt', data: Buffer.from('done').toString('base64') }]);
  assert.ok(!('chatFiles' in reports[1]) && !('chatDeliveryError' in reports[1]) && !('chatReceipt' in reports[1]));
  assert.equal(f.started.length, 1);
});

test('concurrent chats isolate folders, report empty or unsafe deliveries and discard empty cancelled directories', async t => {
  const f = await fixture(t);
  const worker = f.worker();
  for (let i = 0; i < 4; i++) f.queue();
  await worker.sync(false);
  const [empty, invalid, stopped, limited] = f.started;
  assert.equal(new Set(f.started.map(deliveryFolder)).size, 4);
  await symlink(path.join(f.root, 'private.txt'), path.join(deliveryFolder(invalid), 'link'));
  await writeFile(path.join(deliveryFolder(limited), 'oversized'), Buffer.alloc(5 * 1024 * 1024 + 1));
  for (const job of f.started) worker.update({ ...job, status: job === stopped ? 'interrupted' : 'completed' });
  await worker.flush();
  const result = (job: Job) => f.reports.findLast(item => item.id === job.id)!;
  assert.deepEqual(result(empty).chatFiles, []);
  assert.equal(result(invalid).chatDeliveryError, 'invalid');
  assert.equal(result(limited).chatDeliveryError, 'limit');
  assert.ok(!('chatFiles' in result(stopped)) && !('chatDeliveryError' in result(stopped)));
  assert.deepEqual((await readdir(f.workspace)).sort(), [invalid, limited].map(item => path.basename(deliveryFolder(item))).sort());
});

test('unvalidated paths and other devices cannot prepare delivery folders', async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, 'outside');
  await mkdir(outside);
  const link = path.join(f.workspace, 'escape');
  await symlink(outside, link, 'dir');
  f.queue({ cwd: link });
  f.queue({ deviceId: 'other' });
  await f.worker().sync(false);
  assert.equal(f.started.length, 0);
  assert.equal(f.reports.at(-1)?.status, 'failed');
  assert.deepEqual(await readdir(outside), []);
  assert.deepEqual(await readdir(f.workspace), ['escape']);
});

test('a missing delivery receipt after restart cannot turn a changed workspace file into a fresh upload', async t => {
  const f = await fixture(t);
  const id = f.queue();
  const worker = f.worker();
  await worker.sync(false);
  const job = f.started[0];
  const file = path.join(deliveryFolder(job), 'file.txt');
  await writeFile(file, 'first');
  worker.update({ ...job, status: 'completed' });
  await worker.queue;
  worker.close();
  await writeFile(file, 'replacement');
  await rm(path.join(f.directory, id + '.json.delivery'));
  await f.worker().sync(false);
  assert.equal(f.reports.at(-1)?.chatDeliveryError, 'read');
  assert.equal(f.reports.at(-1)?.chatFiles, undefined);
  assert.equal(f.started.length, 1);
});
