import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { firstWorkspaceFolder, SecretLike } from './config';
import { connectSftpGo, SftpGoClient, sftpgoHosts } from './sftpgo';
import { resolveSftpGoAuth } from './uploadAuth';

/** rclone 装不上时的退路：把远端目录真的同步到本地 `<工作区>/sftp`，资源管理器/其他程序都能用。 */

const SYNCED_AT_KEY = 'sevenfa4.sftpMirrorSyncedAt';
const MAX_DEPTH = 6;
const MAX_ENTRIES = 20000;

export interface MirrorDeps {
  context: vscode.ExtensionContext;
  secrets: SecretLike;
  log: (line: string) => void;
}

export interface MirrorStats {
  files: number;
  bytes: number;
  skippedBig: number;
  skippedBudget: number;
  dirs: number;
}

function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('sevenfa4');
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 本地同步目录：和 rclone 模式共用 sevenfa4.sftpMountDir（默认 <工作区>/sftp）。 */
export function mirrorDir(): string | undefined {
  const raw = String(cfg().get('sftpMountDir') || 'sftp').trim() || 'sftp';
  if (path.isAbsolute(raw)) {
    return raw;
  }
  const folder = firstWorkspaceFolder();
  return folder ? path.join(folder, raw) : undefined;
}

function limitBytes(key: string, fallbackMB: number): number {
  const value = Number(cfg().get(key) ?? fallbackMB);
  return Math.max(0, Number.isFinite(value) ? value : fallbackMB) * 1024 * 1024;
}

function fmt(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(0)} MB`;
}

async function walk(
  client: SftpGoClient,
  remote: string,
  local: string,
  stats: MirrorStats,
  limits: { maxFile: number; maxTotal: number; depth: number },
  budget: { used: number; entries: number; abort: boolean },
  token: vscode.CancellationToken | undefined,
  log: (line: string) => void,
): Promise<void> {
  if (token?.isCancellationRequested || limits.depth > MAX_DEPTH || budget.entries > MAX_ENTRIES) {
    return;
  }
  let entries: Awaited<ReturnType<SftpGoClient['list']>>;
  try {
    entries = await client.list(remote);
  } catch (error) {
    log(`[SFTP 同步] 跳过 ${remote}：${message(error)}`);
    return;
  }
  const next = { ...limits, depth: limits.depth + 1 };
  for (const entry of entries) {
    if (token?.isCancellationRequested || budget.entries > MAX_ENTRIES) {
      budget.abort = true;
      return;
    }
    budget.entries += 1;
    const remotePath = `${remote.replace(/\/+$/, '')}/${entry.name}`;
    const localPath = path.join(local, entry.name);
    if (entry.isDirectory) {
      fs.mkdirSync(localPath, { recursive: true });
      stats.dirs += 1;
      await walk(client, remotePath, localPath, stats, next, budget, token, log);
      continue;
    }
    if (entry.size > limits.maxFile) {
      stats.skippedBig += 1;
      continue;
    }
    if (budget.used + entry.size > limits.maxTotal) {
      stats.skippedBudget += 1;
      budget.abort = true;
      continue;
    }
    try {
      if (fs.existsSync(localPath) && fs.statSync(localPath).size === entry.size) {
        // 本地已经一样：不占下载预算，只计数（否则第二次同步会被「总量上限」卡住）
        stats.files += 1;
        continue;
      }
      const data = await client.download(remotePath);
      const tmp = `${localPath}.7fa4-tmp`;
      fs.writeFileSync(tmp, data);
      fs.rmSync(localPath, { force: true });
      fs.renameSync(tmp, localPath);
      stats.files += 1;
      budget.used += data.length;
    } catch (error) {
      log(`[SFTP 同步] 下载失败 ${remotePath}：${message(error)}`);
    }
  }
}

/**
 * 把远端目录（sevenfa4.sftpMountPath，默认 /）同步成本地真实文件。
 * 只下载有变化的文件（大小不同），超过单文件/总大小上限的跳过并记日志。
 */
export async function mirrorSftp(
  deps: MirrorDeps,
  options: { interactive: boolean; force?: boolean },
): Promise<MirrorStats | undefined> {
  const localRoot = mirrorDir();
  if (!localRoot) {
    if (options.interactive) {
      vscode.window.showWarningMessage('先打开一个工作区文件夹，才能把 SFTP 同步到工作区下的 sftp 目录。');
    } else {
      deps.log('[SFTP 同步] 没有打开工作区，跳过');
    }
    return undefined;
  }
  if (!options.interactive && !options.force) {
    // 窗口开着反复激活时别每次都整棵树走一遍
    const raw = Number(cfg().get('sftpMirrorIntervalMinutes') ?? 30);
    const minutes = Math.max(0, Number.isFinite(raw) ? raw : 30);
    const last = Number(deps.context.globalState.get<number>(SYNCED_AT_KEY) || 0);
    if (minutes > 0 && last && Date.now() - last < minutes * 60000) {
      deps.log(`[SFTP 同步] 上次同步在 ${Math.round((Date.now() - last) / 60000)} 分钟前，跳过自动同步`);
      return undefined;
    }
  }
  const maxFile = limitBytes('sftpMirrorMaxFileMB', 8);
  const maxTotal = limitBytes('sftpMirrorMaxTotalMB', 128);
  const remoteRoot = String(cfg().get('sftpMountPath') || '/').trim() || '/';

  const auth = await resolveSftpGoAuth(deps.secrets, undefined, {
    interactive: options.interactive,
    promptTitle: 'SFTP 同步',
  });
  const { client } = await connectSftpGo(sftpgoHosts(auth.host), auth.port, auth.user, auth.password);
  fs.mkdirSync(localRoot, { recursive: true });

  const stats: MirrorStats = { files: 0, bytes: 0, skippedBig: 0, skippedBudget: 0, dirs: 0 };
  deps.log(`[SFTP 同步] ${auth.user}@${auth.host}:${auth.port}${remoteRoot} → ${localRoot}`);

  const run = async (
    progress: vscode.Progress<{ message?: string }> | undefined,
    token: vscode.CancellationToken | undefined,
  ): Promise<void> => {
    const budget = { used: 0, entries: 0, abort: false };
    await walk(
      client,
      remoteRoot,
      localRoot,
      stats,
      { maxFile, maxTotal, depth: 0 },
      budget,
      token,
      deps.log,
    );
    stats.bytes = budget.used;
    if (budget.abort) {
      deps.log(`[SFTP 同步] 达到上限（${fmt(maxTotal / 1048576)} / ${MAX_ENTRIES} 项），剩下的下次再同步`);
    }
    progress?.report({ message: `${stats.files} 个文件（${fmt(stats.bytes / 1048576)}）` });
  };

  if (options.interactive) {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `同步 SFTP 到 ${localRoot}`, cancellable: true },
      async (progress, token) => run(progress, token),
    );
  } else {
    // 自动同步不弹通知，只写输出频道
    await run(undefined, undefined);
  }

  await deps.context.globalState.update(SYNCED_AT_KEY, Date.now());
  const skipped = [
    stats.skippedBig ? `${stats.skippedBig} 个超过 ${fmt(maxFile / 1048576)} 的文件` : '',
    stats.skippedBudget ? `${stats.skippedBudget} 个超出总上限的文件` : '',
  ].filter(Boolean).join('、');
  deps.log(
    `[SFTP 同步] 完成：${stats.files} 个文件 / ${stats.dirs} 个目录 / ${fmt(stats.bytes / 1048576)}${skipped ? `，跳过 ${skipped}` : ''}`,
  );
  // 同步到哪里一眼能看到：状态栏提示 + 输出频道里写明本地路径
  deps.log(`[SFTP 同步] 本地位置：${localRoot}`);
  vscode.window.setStatusBarMessage(
    `$(cloud-download) SFTP 已同步 ${stats.files} 个文件 → ${localRoot}`,
    10000,
  );
  return stats;
}

export function registerSftpMirror(
  context: vscode.ExtensionContext,
  secrets: SecretLike,
  log: (line: string) => void,
): void {
  const deps: MirrorDeps = { context, secrets, log };
  context.subscriptions.push(
    vscode.commands.registerCommand('sevenfa4.sftpSync', async () => {
      try {
        await mirrorSftp(deps, { interactive: true });
      } catch (error) {
        const text = message(error);
        log(`[SFTP 同步] 失败：${text}`);
        void vscode.window.showErrorMessage(`同步 SFTP 失败：${text}`);
      }
    }),
    vscode.commands.registerCommand('sevenfa4.sftpStatus', async () => {
      const dir = mirrorDir();
      const last = Number(deps.context.globalState.get<number>(SYNCED_AT_KEY) || 0);
      const when = last ? new Date(last).toLocaleString() : '还没同步过';
      const remote = String(vscode.workspace.getConfiguration('sevenfa4').get('sftpMountPath') || '/');
      const button = '查看目录';
      const answer = await vscode.window.showInformationMessage(
        `SFTP 同步：${remote} → ${dir || '（没有工作区）'}；上次：${when}`,
        ...(dir ? [button] : []),
      );
      if (answer === button && dir) {
        await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(dir));
      }
    }),
  );
}
