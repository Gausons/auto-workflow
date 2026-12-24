"""Rotate AgentFlow release artifacts. Run with system Python 3.6+ as root."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from contextlib import contextmanager

BASE = Path('/opt/auto-workflow')
BACKUPS = BASE / 'backups'
LOCK = Path('/run/lock/auto-workflow-deploy.lock')
CACHE = BASE / '.retention-verified.json'
RELEASE = re.compile(r'[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}\.[A-Za-z0-9]{6}')
IMAGE = re.compile(r'ghcr\.io/gausons/auto-workflow@sha256:[0-9a-f]{64}|auto-workflow:[0-9a-f]{40}')
PREFIX = 'auto-workflow-previous-'
FILES = ('PREVIOUS_IMAGE', 'auto-workflow.env', 'runtime-and-tenants.tar.gz', 'postgres.dump')
KEEP_BACKUPS, KEEP_CONTAINERS = 5, 3


class Busy(Exception):
    pass


@contextmanager
def deploy_lock():
    with LOCK.open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Busy()
        yield


def docker(*args):
    return subprocess.check_output(['docker', *args], universal_newlines=True, timeout=60).strip()


def fingerprint(path):
    info = path.lstat()
    if path.is_symlink() or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError('Unsafe ownership, mode or symlink: ' + str(path))
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def inventory():
    fingerprint(BACKUPS)
    backups = {}
    for directory in sorted(BACKUPS.iterdir(), reverse=True):
        if not RELEASE.fullmatch(directory.name):
            continue
        fingerprint(directory)
        if not directory.is_dir() or {p.name for p in directory.iterdir()} != set(FILES):
            continue  # Legacy, partial or manually annotated backups are outside rotation.
        stats = [fingerprint(directory / name) for name in FILES]
        if not all((directory / name).is_file() and info[2] > 0 and
                   (directory / name).stat().st_nlink == 1 for name, info in zip(FILES, stats)):
            raise ValueError('Invalid backup files: ' + directory.name)
        image = (directory / 'PREVIOUS_IMAGE').read_text().strip()
        if not IMAGE.fullmatch(image):
            raise ValueError('Unrecognized release image: ' + directory.name)
        backups[directory.name] = (image, stats)

    previous = {}
    names = docker('ps', '-a', '--filter', 'name=' + PREFIX, '--format', '{{.Names}}')
    for name in sorted(names.splitlines(), reverse=True):
        key = name[len(PREFIX):]
        if not name.startswith(PREFIX) or not RELEASE.fullmatch(key):
            continue
        fields = docker('container', 'inspect', '-f',
                        '{{.Id}} {{.Image}} {{.Config.Image}} {{.State.Status}} {{.HostConfig.RestartPolicy.Name}}',
                        name).split()
        cid, iid, image, status, restart = fields
        if (not re.fullmatch('[0-9a-f]{64}', cid) or not re.fullmatch('sha256:[0-9a-f]{64}', iid)
                or (status, restart) != ('exited', 'no') or key not in backups or image != backups[key][0]):
            raise ValueError('Unexpected rollback container: ' + name)
        previous[key] = (cid, iid, image)
    return backups, previous


def verify(key):
    directory = BACKUPS / key
    print('Checking archive', key, flush=True)
    subprocess.run(['tar', '-tzf', str(directory / FILES[2])], stdout=subprocess.DEVNULL, check=True)
    # Decode the whole archive without connecting to a database or executing SQL.
    with (directory / 'postgres.dump').open('rb') as dump:
        subprocess.run(['docker', 'exec', '-i', '-u', 'postgres', 'auto-workflow-postgres',
                        'nice', '-n', '15', 'pg_restore', '--exit-on-error', '-f', '/dev/null'],
                       stdin=dump, stdout=subprocess.DEVNULL, check=True)


def check_live():
    expected = (BASE / 'DOCKER_IMAGE').read_text().strip()
    if (not IMAGE.fullmatch(expected) or
            docker('inspect', '-f', '{{.State.Status}} {{.Config.Image}}', 'auto-workflow') != 'running ' + expected or
            docker('inspect', '-f', '{{.State.Health.Status}}', 'auto-workflow-postgres') != 'healthy'):
        raise ValueError('Deployment or database not ready')
    response = subprocess.check_output(['curl', '--noproxy', '*', '-fsS', '--max-time', '20',
                                        'http://127.0.0.1:4173/api/health'])
    if json.loads(response).get('status') != 'ok':
        raise ValueError('Application health check failed')


def remove_containers(old):
    for key, (cid, _, _) in old.items():
        print('Removing exited container', PREFIX + key, flush=True)
        docker('container', 'rm', cid)  # Never force or remove volumes.
    if not old:
        return
    ids = docker('ps', '-aq', '--no-trunc').splitlines()
    if not ids:
        raise ValueError('Missing active containers')
    used = set(docker('container', 'inspect', '-f', '{{.Image}}', *ids).splitlines())
    expected = {iid: image for _, iid, image in old.values()}
    for iid in set(expected) - used:
        refs = docker('image', 'inspect', '-f',
                      '{{range .RepoTags}}{{println .}}{{end}}{{range .RepoDigests}}{{println .}}{{end}}', iid).splitlines()
        if refs == [expected[iid]]:
            print('Removing unused image', iid, flush=True)
            docker('image', 'rm', '--no-prune', iid)
        else:
            print('Preserving shared or unrecognized image', iid)


def rotate(apply):
    with deploy_lock():
        backups, previous = inventory()
    retained = sorted(backups, reverse=True)[:KEEP_BACKUPS]
    rollback = sorted(previous, reverse=True)[:KEEP_CONTAINERS]
    expired = sorted(set(backups) - set(retained) - set(rollback))
    old = {key: previous[key] for key in previous if key not in rollback}
    print('Apply' if apply else 'Preview', 'backups', len(backups), 'rollback containers', len(previous),
          'expired backups', expired, 'expired containers', sorted(old), flush=True)
    if not expired and not old:
        return
    if len(retained) < KEEP_BACKUPS:
        raise ValueError('Insufficient complete backups')
    check_live()
    cached = json.loads(CACHE.read_text()) if CACHE.exists() else {}
    verified = {}
    for key in retained:
        stats = backups[key][1]
        if cached.get(key) != stats:
            verify(key)
        verified[key] = stats
    with deploy_lock():
        if inventory() != (backups, previous):
            raise Busy()
        if not apply:
            return
        check_live()
        temp = CACHE.with_suffix('.tmp')
        temp.write_text(json.dumps(verified))
        temp.replace(CACHE)
        remove_containers(old)
        for key in expired:
            print('Removing release backup', key, flush=True)
            directory = BACKUPS / key
            for name in FILES:
                (directory / name).unlink()
            directory.rmdir()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='delete expired release artifacts')
    args = parser.parse_args()
    os.umask(0o077)
    try:
        rotate(args.apply)
    except Busy:
        print('Skipped: deployment in progress or inventory changed')
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit('Retention failed: ' + str(error))
