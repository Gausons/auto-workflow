import path from 'node:path';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import type { AgentProject, GitRequest, TaskCenterData } from '../shared/taskTypes.js';
import { gitBranches, switchGitBranch } from './taskWorkspace.js';
import { resolveRemoteDirectory, selectedRemoteDirectory } from './remoteDirectory.js';

type Request = (method: string, body?: unknown, endpoint?: string) => unknown;
type Projects = (request: GitRequest) => Promise<Pick<AgentProject, 'id' | 'cwd'>[]>;
export type GitSnapshot = Pick<TaskCenterData, 'devices' | 'directoryRequests' | 'gitRequests'>;
export interface GitReadClaim { id: string; started: number }
export async function syncRemoteGit(options: { request: Request; deviceId: string; directory: string; projects: Projects }, snapshot: GitSnapshot, claim?: GitReadClaim) {
  if (claim) {
    const read = snapshot.gitRequests?.[0];
    if (!read || snapshot.gitRequests?.length !== 1 || read.id !== claim.id || read.deviceId !== options.deviceId ||
        read.status !== 'running' || read.action !== 'list' || read.refsOnly !== true) throw new Error('分支领取响应无效');
  }
  const root = path.join(options.directory, 'git');
  for (const candidate of (snapshot.gitRequests || []).filter(r => r.deviceId === options.deviceId && ['pending', 'running'].includes(r.status))) {
    if (!/^[a-f0-9-]{36}$/.test(candidate.id)) throw new Error('分支请求标识无效');
    const file = path.join(root, `${candidate.id}.json`);
    let receipt: GitRequest | undefined;
    try { receipt = JSON.parse(await readFile(file, 'utf8')) as GitRequest; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    // Server-side reads expire before local receipts. Never replay a result
    // from an older use of the same ID or overwrite its durable receipt.
    const reusedRead = receipt && candidate.action === 'list' &&
      (receipt.createdAt !== candidate.createdAt || receipt.requestedBy !== candidate.requestedBy);
    if (receipt && !reusedRead && (receipt.id !== candidate.id || receipt.deviceId !== candidate.deviceId || receipt.projectId !== candidate.projectId || receipt.cwd !== candidate.cwd || receipt.action !== candidate.action || receipt.branch !== candidate.branch || receipt.refsOnly !== candidate.refsOnly)) throw new Error('分支操作日志与请求不匹配');
    const claimStarted = claim?.started ?? Date.now();
    let claimed = claim ? candidate : undefined;
    if (candidate.status === 'pending' && (!receipt || reusedRead)) {
      if (Date.now() - Date.parse(candidate.createdAt) > 90_000) continue;
      try {
        claimed = await options.request('POST', { requestId: candidate.id, action: 'claim' }, '/api/task-center/git-action') as GitRequest;
      } catch (error) {
        // A newer directory selection or another connector may have won since this snapshot.
        if (candidate.action === 'list' && error instanceof Error && 'status' in error && error.status === 409) continue;
        throw error;
      }
      if (claimed.id !== candidate.id || claimed.deviceId !== options.deviceId || claimed.status !== 'running') throw new Error('分支领取响应无效');
    }
    if (reusedRead) {
      receipt = { ...candidate, status: 'failed', message: '分支请求标识已用于其他读取，请使用新的请求标识重新读取' };
    } else if (claimed && !receipt) {
      receipt = { ...claimed, status: 'unknown', message: '连接器在分支操作期间中断，结果待核对；不会自动重试' };
      await mkdir(root, { recursive: true, mode: 0o700 });
      // Persist before invoking Git. A crash never replays a mutation.
      await writeFile(file, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
      try {
        const project = (await options.projects(claimed)).find(p => p.id === claimed.projectId);
        if (!project) throw new Error('分支工作目录未经目标设备授权');
        const selection = selectedRemoteDirectory(snapshot.directoryRequests, options.deviceId, claimed.requestedBy, claimed.cwd);
        const cwd = await resolveRemoteDirectory(claimed.cwd, [project.cwd, ...(selection?.cwd ? [selection.cwd] : [])]);
        // A fresh claim already authorizes a read. Renew after slow discovery
        // and always recheck before a mutation, even on a fast connection.
        if (claimed.action !== 'list' || Date.now() - claimStarted >= 5_000) {
          await options.request('POST', { requestId: candidate.id, action: 'verify' }, '/api/task-center/git-action');
        }
        const result = claimed.action === 'list' ? await gitBranches(cwd, claimed.refsOnly) : await switchGitBranch(cwd, claimed.branch, claimed.action === 'create');
        receipt = { ...claimed, status: 'completed', result };
      } catch (error) {
        const uncertain = error instanceof Error && 'uncertain' in error && error.uncertain === true;
        receipt = { ...claimed, status: uncertain ? 'unknown' : 'failed', message: error instanceof Error ? error.message : String(error) };
      }
      await writeFile(file + '.pending', JSON.stringify(receipt), { mode: 0o600 });
      await rename(file + '.pending', file);
    }
    // A second connector must not report unknown while the claiming process is still working.
    if (!receipt && Date.now() - Date.parse(candidate.updatedAt) > 120_000) receipt = { ...candidate, status: 'unknown', message: '分支操作回执缺失，结果待核对；不会自动重试' };
    if (receipt && (receipt.status !== 'unknown' || Date.now() - Date.parse(candidate.updatedAt) > 120_000)) await options.request('POST', { action: 'report', requestId: candidate.id, status: receipt.status, result: receipt.result, message: receipt.message }, '/api/task-center/git-action');
  }
}
