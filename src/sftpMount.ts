import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { firstWorkspaceFolder, SecretLike } from './config';
import { mirrorSftp } from './sftpMirror';
import { mountVirtualFolder } from './sftpVirtual';
import { resolveSftpGoAuth } from './uploadAuth';

/** SFTPGo 的 SFTP 端口（5308 是它的网页端口）。 */
const SFTP_PORT = 5307;
const PID_KEY = 'sevenfa4.sftpMountPid';
const DIR_KEY = 'sevenfa4.sftpMountDirUsed';

export interface MountDeps {
  context: vscode.ExtensionContext;
  secrets: SecretLike;
  log: (line: string) => void;
}

let mounted: { pid: number; dir: string } | undefined;

function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('sevenfa4');
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 本地挂载点：默认 `<工作区>/sftp`，可用 sevenfa4.sftpMountDir 改（绝对路径则原样用）。 */
function targetDir(): string | undefined {
  const raw = String(cfg().get('sftpMountDir') || 'sftp').trim() || 'sftp';
  if (path.isAbsolute(raw)) {
    return raw;
  }
  const folder = firstWorkspaceFolder();
  return folder ? path.join(folder, raw) : undefined;
}

/** 远端子路径：sevenfa4.sftpMountPath 为空或 `/` 表示用户根目录。 */
function remoteSuffix(): string {
  const clean = String(cfg().get('sftpMountPath') || '/').trim().replace(/^\/+|\/+$/g, '');
  return clean ? `/${clean}` : '';
}

function isAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function rcloneBinary(): string {
  return String(cfg().get('rclonePath') || '').trim() || 'rclone';
}

/** 机器上不一定有 rclone：找不到就退到「同步成真实文件」。 */
function rcloneAvailable(rclone: string): boolean {
  try {
    execFileSync(rclone, ['version'], { stdio: 'ignore', timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

/** 挂载方式：auto（有 rclone 用 rclone，没有就同步真实文件）/ rclone / mirror / virtual。 */
function resolvedMode(): { mode: 'rclone' | 'mirror' | 'virtual'; configured: string } {
  const configured = String(cfg().get('sftpMountMode') || 'auto').trim().toLowerCase();
  if (configured === 'virtual') {
    return { mode: 'virtual', configured };
  }
  if (configured === 'mirror') {
    return { mode: 'mirror', configured };
  }
  if (configured === 'rclone') {
    return { mode: 'rclone', configured };
  }
  return { mode: rcloneAvailable(rcloneBinary()) ? 'rclone' : 'mirror', configured };
}

function virtualPath(): string {
  return String(cfg().get('sftpMountPath') || '/');
}

/** rclone 的连接串密码必须是 obscure 过的，在这里用 stdin 过一遍，避免出现在命令行里。 */
function obscurePassword(rclone: string, password: string): string {
  try {
    return execFileSync(rclone, ['obscure', '-'], { input: password, encoding: 'utf8', timeout: 8000 }).trim();
  } catch (error) {
    throw new Error(
      `调用 ${rclone} 失败（${message(error)}）。装一个 rclone（或用 sevenfa4.rclonePath 填完整路径）即可自动挂载。`,
    );
  }
}

function tailOf(file: string, lines = 6): string {
  try {
    return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

/**
 * 把 SFTPGo 的 SFTP 自动挂到本地工作区的 `sftp` 目录：
 * rclone mount + WinFsp（Windows）/ FUSE（Linux、macOS），脚本退出后挂载点会被系统清掉。
 */
export async function mountSftp(deps: MountDeps, options: { interactive: boolean }): Promise<void> {
  const { mode, configured } = resolvedMode();
  if (mode === 'mirror') {
    if (configured === 'auto') {
      deps.log(`[SFTP] 没找到可用的 rclone（${rcloneBinary()}），改为把远端同步成真实文件；装上 rclone + WinFsp 后会自动换成挂载`);
    }
    await mirrorSftp(deps, { interactive: options.interactive });
    return;
  }
  if (mode === 'virtual') {
    if (configured !== 'virtual') {
      deps.log(`[SFTP] 没找到可用的 rclone（${rcloneBinary()}），改用内置虚拟文件夹；装上 rclone + WinFsp 后会走本地 ${
        String(cfg().get('sftpMountDir') || 'sftp')} 目录`);
    }

    const ok = await mountVirtualFolder(deps.log, virtualPath());
    if (!ok && options.interactive) {
      vscode.window.showWarningMessage('内置虚拟文件夹也没挂上（没有活动工作区？），可在设置里检查 sevenfa4.sftpMountPath。');
    }
    return;
  }

  const dir = targetDir();
  if (!dir) {
    if (options.interactive) {
      vscode.window.showWarningMessage('先打开一个工作区文件夹，SFTP 才能挂到工作区下的 sftp 目录。');
    } else {
      deps.log('[SFTP] 没有打开工作区，跳过自动挂载');
    }
    return;
  }
  if (mounted && mounted.dir === dir && isAlive(mounted.pid)) {
    deps.log(`[SFTP] 已挂载在 ${dir}（pid ${mounted.pid}）`);
    return;
  }
  const previousPid = Number(deps.context.globalState.get<number>(PID_KEY) || 0);
  const previousDir = String(deps.context.globalState.get<string>(DIR_KEY) || '');
  if (isAlive(previousPid) && previousDir === dir) {
    mounted = { pid: previousPid, dir };
    deps.log(`[SFTP] 复用上次的挂载 ${dir}（pid ${previousPid}）`);
    return;
  }
  if (isAlive(previousPid)) {
    // 换了工作区/挂载目录：先停掉旧的那份，免得堆进程
    try { process.kill(previousPid); } catch { /* 已经没了就算了 */ }
  }

  if (fs.existsSync(dir)) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (error) {
      throw new Error(`${dir} 不可读（可能是上次异常退出的挂载点）：${message(error)}`);
    }
    if (entries.length) {
      // 内容还在，多半是上一次的挂载没清掉，直接当已挂载用，别把用户文件目录删掉
      mounted = { pid: previousPid, dir };
      deps.log(`[SFTP] ${dir} 已有内容，视为已挂载`);
      return;
    }
    // rclone 只接受“尚不存在”的挂载点，空目录得先删掉
    fs.rmdirSync(dir);
  }

  const auth = await resolveSftpGoAuth(deps.secrets, undefined, {
    interactive: options.interactive,
    promptTitle: 'SFTP 挂载',
  });
  const rclone = rcloneBinary();
  const obscured = obscurePassword(rclone, auth.password);
  const logFile = path.join(deps.context.globalStorageUri.fsPath, 'sftp-mount.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  await fs.promises.writeFile(logFile, '', 'utf8').catch(() => undefined);

  const args = [
    'mount',
    `:sftp:${remoteSuffix()}`,
    dir,
    '--vfs-cache-mode', 'writes',
    '--dir-cache-time', '10s',
    '--volname', '7FA4 SFTP',
    '--log-level', 'INFO',
    '--log-file', logFile,
  ];
  if (process.platform === 'win32') {
    args.push('--no-console');
  }
  const child = spawn(rclone, args, {
    env: {
      ...process.env,
      RCLONE_SFTP_HOST: auth.host,
      RCLONE_SFTP_PORT: String(SFTP_PORT),
      RCLONE_SFTP_USER: auth.user,
      RCLONE_SFTP_PASS: obscured,
    },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  const pid = child.pid || 0;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  if (!isAlive(pid)) {
    const tail = tailOf(logFile);
    if (configured === 'auto') {
      // 常见原因：没装 WinFsp / FUSE —— 退回「同步成真实文件」，资源管理器照样能用
      deps.log(`[SFTP] rclone 挂载失败，改为把远端同步成真实文件：${tail || '（无日志）'}`);
      await mirrorSftp(deps, { interactive: false });
      return;
    }
    throw new Error(`rclone 没起来${tail ? `：\n${tail}` : ''}（日志 ${logFile}）`);
  }
  mounted = { pid, dir };
  await deps.context.globalState.update(PID_KEY, pid);
  await deps.context.globalState.update(DIR_KEY, dir);
  deps.log(`[SFTP] 已挂载 ${auth.user}@${auth.host}:${SFTP_PORT}${remoteSuffix() || '/'} → ${dir}`);
}

/** 停掉后台的 rclone；WinFsp 会顺手把挂载点删掉。 */
export async function unmountSftp(deps: MountDeps): Promise<void> {
  const pid = mounted?.pid || Number(deps.context.globalState.get<number>(PID_KEY) || 0);
  mounted = undefined;
  await deps.context.globalState.update(PID_KEY, undefined);
  if (!isAlive(pid)) {
    deps.log('[SFTP] 当前没有运行中的挂载');
    return;
  }
  try {
    process.kill(pid);
    deps.log(`[SFTP] 已停止挂载（pid ${pid}）`);
  } catch (error) {
    deps.log(`[SFTP] 停止挂载失败：${message(error)}`);
  }
}

/** 注册命令；`sevenfa4.sftpAutoMount` 为真时激活即自动挂到工作区下的 sftp 目录。 */
export function registerSftpMount(
  context: vscode.ExtensionContext,
  secrets: SecretLike,
  log: (line: string) => void,
): void {
  const deps: MountDeps = { context, secrets, log };
  context.subscriptions.push(
    vscode.commands.registerCommand('sevenfa4.sftpMount', async () => {
      try {
        await mountSftp(deps, { interactive: true });
      } catch (error) {
        const text = message(error);
        log(`[SFTP] 挂载失败：${text}`);
        void vscode.window.showErrorMessage(`挂载 SFTP 失败：${text}`);
      }
    }),
    vscode.commands.registerCommand('sevenfa4.sftpUnmount', async () => {
      await unmountSftp(deps);
    }),
  );

  // 默认不再自动挂载（用户要求）：只有 sevenfa4.sftpAutoMount 显式为 true 才在窗口打开时挂。
  // 手动入口「挂载 SFTP」随时可用。
  if (cfg().get('sftpAutoMount') === true) {
    void mountSftp(deps, { interactive: false }).catch((error) => {
      log(`[SFTP] 自动挂载失败：${message(error)}`);
    });
  }
}
