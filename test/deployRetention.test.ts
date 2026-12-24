import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const release = (i: number) => `2026120${i}T000000Z-${'a'.repeat(40)}.abcdef`;
const image = (i: number) => `ghcr.io/gausons/auto-workflow@sha256:${String(i).repeat(64)}`;

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentflow-retention-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backups = path.join(root, 'backups');
  await mkdir(backups);
  const log = path.join(root, 'docker.log');
  const dir = (i: number) => path.join(backups, release(i));
  const add = async (i: number) => {
    await mkdir(dir(i));
    for (const [name, value] of Object.entries({ PREVIOUS_IMAGE: image(i), 'postgres.dump': 'archive',
      'auto-workflow.env': 'TEST=1', 'runtime-and-tenants.tar.gz': 'fixture' })) {
      await writeFile(path.join(dir(i), name), value, { mode: 0o600 });
    }
  };
  for (let i = 1; i <= 6; i++) await add(i);
  await writeFile(path.join(root, 'DOCKER_IMAGE'), image(9));
  await mkdir(path.join(backups, 'postgres-cutover'));
  await mkdir(dir(7));
  await writeFile(path.join(dir(7), 'PREVIOUS_IMAGE'), image(7));
  const command = (name: string, body: string) => writeFile(path.join(root, name), '#!/bin/sh\nset -eu\n' + body, { mode: 0o700 });
  await command('tar', 'exit 0');
  await command('curl', 'echo "{\\"status\\":\\"$HEALTH\\"}"');
  await command('docker', `echo "$*" >> "$LOG"
case "$1 $2" in
  "ps -a") for i in $ROLLBACK; do echo "auto-workflow-previous-2026120\${i}T000000Z-${'a'.repeat(40)}.abcdef"; done ;;
  "inspect -f") case "$4" in auto-workflow) echo "running ${image(9)}" ;; *) echo healthy ;; esac ;;
  "container inspect")
    if [ "$4" = '{{.Image}}' ]; then echo "sha256:${'9'.repeat(64)}"; echo "$USED"; exit 0; fi
    case "$5" in
${[1, 2, 3, 4, 5, 6].map(i => `      *${release(i)}) echo "${String(i).repeat(64)} sha256:${String(i).repeat(64)} ${image(i)} $STATUS no" ;;`).join('\n')}
    esac ;;
  "exec -i") if [ "$CHANGE" = 1 ]; then echo update >> "$NEWEST"; fi
    [ "$(cat)" = archive ] ;;
  "ps -aq") echo live ;;
  "image inspect") case "$5" in
${[1, 2, 3].map(i => `      sha256:${String(i).repeat(64)}) echo "${image(i)}" ;;`).join('\n')}
    esac; echo "$EXTRA" ;;
  "container rm"|"image rm") exit 0 ;;
  *) exit 99 ;;
esac`);
  // Use the production CLI with isolated paths and no access to a real Docker daemon.
  const source = (await readFile('scripts/deploy/retention.py', 'utf8'))
    .replace('/opt/auto-workflow', root)
    .replace('/run/lock/auto-workflow-deploy.lock', path.join(root, 'lock'));
  assert.ok(source.includes(`BASE = Path('${root}')`));
  assert.ok(source.includes(`LOCK = Path('${path.join(root, 'lock')}')`));
  const script = path.join(root, 'retention.py');
  await writeFile(script, source);
  const run = (apply = true, env: Record<string, string> = {}) => spawnSync('python3', ['-I', script, ...(apply ? ['--apply'] : [])],
    { encoding: 'utf8', env: { ...process.env, PATH: `${root}:/usr/bin:/bin`, LOG: log, NEWEST: path.join(dir(6), 'auto-workflow.env'),
      HEALTH: 'ok', STATUS: 'exited', ROLLBACK: '1 2 3 4 5 6', CHANGE: '0', USED: '', EXTRA: '', ...env } });
  return { root, script, backups, dir, add, run, commands: () => readFile(log, 'utf8') };
}

test('retention yields immediately when a deployment holds the lock', async t => {
  const { root, script, backups } = await fixture(t);
  const result = spawnSync('python3', ['-I', '-c', `
import fcntl, runpy, sys
with open('lock', 'a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    sys.argv = sys.argv[1:]
    runpy.run_path(sys.argv[0], run_name='__main__')
`, script, '--apply'], { cwd: root, encoding: 'utf8', timeout: 5000, env: { ...process.env, PATH: `${root}:${process.env.PATH}` } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Skipped: deployment in progress/);
  assert.equal((await readdir(backups)).length, 8);
});

test('retention previews by default, rotates only release artifacts and rechecks changed archives', async t => {
  const { backups, dir, add, run, commands } = await fixture(t);
  const preview = run(false);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Preview backups 6 rollback containers 6/);
  assert.doesNotMatch(await commands(), /^(container|image) rm/m);
  assert.equal((await readdir(backups)).length, 8);
  const apply = run();
  assert.equal(apply.status, 0, apply.stderr);
  assert.deepEqual((await readdir(backups)).sort(), [...[2, 3, 4, 5, 6, 7].map(release), 'postgres-cutover']);
  const rows = (await commands()).split('\n');
  assert.deepEqual(rows.filter(line => line.startsWith('container rm ')).sort(), [1, 2, 3].map(i => 'container rm ' + String(i).repeat(64)));
  assert.equal(rows.filter(line => line.startsWith('image rm --no-prune sha256:')).length, 3);
  const again = run(true, { ROLLBACK: '4 5 6' });
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /Checking archive|Removing/);
  await add(8);
  await writeFile(path.join(dir(6), 'postgres.dump'), 'truncated');
  const invalid = run(true, { ROLLBACK: '4 5 6' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stdout, /Checking archive 20261206/);
  assert.ok((await readdir(backups)).includes(release(2)));
});

test('retention aborts before deletion on failed checks, unsafe paths or a concurrent deployment', async t => {
  const { backups, dir, run, commands } = await fixture(t);
  assert.notEqual(run(true, { HEALTH: 'unavailable' }).status, 0);
  assert.notEqual(run(true, { STATUS: 'running' }).status, 0);
  assert.match(run(true, { CHANGE: '1' }).stdout, /inventory changed/);
  await chmod(path.join(dir(1), 'auto-workflow.env'), 0o666);
  assert.notEqual(run().status, 0);
  await chmod(path.join(dir(1), 'auto-workflow.env'), 0o600);
  await symlink(dir(1), path.join(backups, release(8)));
  assert.notEqual(run().status, 0);
  assert.doesNotMatch(await commands(), /^(container|image) rm/m);
  assert.equal((await readdir(dir(1))).length, 4);
});

test('retention protects shared images and backups required by older rollback containers', async t => {
  const { backups, run, commands } = await fixture(t);
  const apply = run(true, { ROLLBACK: '1 2 3 4 5', USED: 'sha256:' + '1'.repeat(64), EXTRA: 'custom-base:local' });
  assert.equal(apply.status, 0, apply.stderr);
  assert.doesNotMatch(await commands(), /^image rm/m);
  assert.match(apply.stdout, /Preserving shared/);
  const { run: runSparse, backups: sparse } = await fixture(t);
  assert.equal(runSparse(true, { ROLLBACK: '1 3 4' }).status, 0);
  assert.ok((await readdir(sparse)).includes(release(1)));
  assert.ok(!(await readdir(backups)).includes(release(1)));
});
