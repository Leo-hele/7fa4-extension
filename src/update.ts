import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { settings } from './config';
import { CookieJar, HttpClient } from './http';

/** 更新源默认走本机 9080（静态文件代理）。 */
export const DEFAULT_UPDATE_URL = 'http://localhost:9080';
/** version.json 是「产品名 → 构建信息」的字典，插件只读自己这一项。 */
export const PRODUCT_ID = '7fa4-extensions';
const VERSION_FILE = 'version.json';
const DEFAULT_VSIX = '7fa4-extensions.vsix';

export interface RemoteBuild {
  version: string;
  builtAt?: string;
  size?: number;
  sha256?: string;
  file?: string;
}

export interface UpdateDeps {
  context: vscode.ExtensionContext;
  log: (line: string) => void;
}

/** `1.2.3` / `1.2.3-beta.1` 比较；预发布版本小于同号正式版。 */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string) => {
    const [core, pre] = String(value || '').split('-');
    const nums = core.split('.').map((part) => Number(part.replace(/\D.*$/, '')) || 0);
    return { nums, pre: pre || '' };
  };
  const a = parse(left);
  const b = parse(right);
  const length = Math.max(a.nums.length, b.nums.length);
  for (let i = 0; i < length; i++) {
    const x = a.nums[i] ?? 0;
    const y = b.nums[i] ?? 0;
    if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  if (a.pre === b.pre) {
    return 0;
  }
  if (!a.pre) {
    return 1;
  }
  if (!b.pre) {
    return -1;
  }
  return a.pre > b.pre ? 1 : -1;
}

export function localVersion(context: vscode.ExtensionContext): string {
  const pkg = context.extension?.packageJSON as { version?: string } | undefined;
  return String(pkg?.version || '0.0.0');
}

function updateBase(): string {
  const configured = String(settings().updateUrl || '').trim() || DEFAULT_UPDATE_URL;
  return configured.replace(/\/+$/, '');
}

async function getBinary(url: string, timeoutMs: number): Promise<{ status: number; body: Buffer; text: string }> {
  const client = new HttpClient(url, new CookieJar(), timeoutMs);
  try {
    const response = await client.get('');
    return { status: response.status, body: response.body, text: response.text };
  } finally {
    client.dispose();
  }
}

export async function fetchRemoteBuild(base = updateBase(), product = PRODUCT_ID): Promise<RemoteBuild> {
  const url = `${base}/${VERSION_FILE}`;
  const response = await getBinary(url, 15000);
  if (response.status !== 200) {
    throw new Error(`${url} 返回 HTTP ${response.status}`);
  }
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(response.text) as Record<string, unknown>;
  } catch {
    throw new Error(`${url} 不是合法 JSON`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${url} 不是「产品名 → 版本信息」的字典`);
  }
  // 兼容旧的扁平格式（整份文件就是单个产品的信息）
  const entry = (data[product] ?? (data.version ? data : undefined)) as RemoteBuild | undefined;
  if (!entry || typeof entry !== 'object' || !entry.version) {
    const keys = Object.keys(data).join(', ') || '（空）';
    throw new Error(`${url} 里没有产品「${product}」的版本信息，现有：${keys}`);
  }
  return entry;
}

async function installVsix(file: string): Promise<boolean> {
  try {
    await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
    return true;
  } catch {
    // 老版本/受限环境没有这个命令，退回 code CLI
  }
  return new Promise<boolean>((resolve) => {
    const child = spawn('code', ['--install-extension', file, '--force'], {
      windowsHide: true,
      shell: process.platform === 'win32',
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

let checking = false;
/** 用户点了「稍后」的版本号：30 秒一轮的静默复查里就不再重复弹窗。 */
let declinedVersion = '';

/**
 * 检查更新。`silent` 用于启动时自动检查（失败只写日志）；
 * `autoInstall` 为 true 时不询问，直接下载安装。
 */
export async function checkForUpdate(deps: UpdateDeps, options: { silent: boolean; autoInstall?: boolean }): Promise<void> {
  if (checking) {
    return;
  }
  checking = true;
  const current = localVersion(deps.context);
  const base = updateBase();
  // 多个窗口各自 30 秒轮询：靠这个锁避免同时装同一个版本（并发安装会把扩展目录搞残）
  const lockFile = path.join(deps.context.globalStorageUri.fsPath, 'update-install.lock');
  try {
    const build = await fetchRemoteBuild(base);
    const newer = compareVersions(build.version, current) > 0;
    // 每轮都留一条短心跳：用户能直接在「输出」里看到 30 秒一次的复查确实在跑
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    if (!options.silent) {
      deps.log(`[更新] 源 ${base}，产品 ${PRODUCT_ID}`);
    }
    deps.log(`[更新] ${stamp} 本地 ${current} / 远端 ${build.version}${newer ? '（有新版本）' : '（已最新）'}`);
    if (!newer) {
      if (!options.silent) {
        vscode.window.showInformationMessage(`已经是最新版本：${current}`);
      }
      return;
    }

    if (!options.autoInstall) {
      // 静默复查（30 秒一轮）时，同一版本被「稍后」过就不再打扰
      if (options.silent && declinedVersion === build.version) {
        deps.log(`[更新] ${build.version} 已选择稍后，本轮不再提示`);
        return;
      }
      const action = await vscode.window.showInformationMessage(
        `7FA4 插件有新版本 ${build.version}（当前 ${current}）${build.builtAt ? `，构建于 ${build.builtAt.slice(0, 16).replace('T', ' ')}` : ''}`,
        '安装更新',
        '稍后',
      );
      if (action !== '安装更新') {
        declinedVersion = build.version;
        deps.log('[更新] 用户选择稍后');
        return;
      }
      declinedVersion = '';
    } else {
      deps.log(`[更新] 自动安装 ${build.version}`);
    }

    try {
      const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { version?: string; at?: number };
      const age = Date.now() - Number(lock.at || 0);
      if (lock.version === build.version && age < 5 * 60_000) {
        deps.log(`[更新] ${build.version} 另一个窗口 ${Math.round(age / 1000)} 秒前开始安装，本次跳过`);
        return;
      }
    } catch {
      // 没锁 / 内容坏了都当没锁
    }
    try {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, JSON.stringify({ version: build.version, at: Date.now() }), 'utf8');
    } catch {
      // 写不了锁不影响安装
    }

    const fileName = path.basename(build.file || DEFAULT_VSIX);
    const vsixUrl = `${base}/${encodeURIComponent(fileName)}`;
    const file = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '下载并安装 7FA4 插件更新', cancellable: false },
      async (progress) => {
        progress.report({ message: `下载 ${vsixUrl}` });
        const response = await getBinary(vsixUrl, 180000);
        if (response.status !== 200) {
          throw new Error(`下载 ${vsixUrl} 失败：HTTP ${response.status}`);
        }
        const data = response.body;
        if (build.sha256) {
          const digest = crypto.createHash('sha256').update(data).digest('hex');
          if (digest !== build.sha256) {
            throw new Error(`下载校验失败（期望 ${build.sha256.slice(0, 12)}…，实际 ${digest.slice(0, 12)}…）`);
          }
        }
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sevenfa4-update-'));
        const target = path.join(dir, fileName);
        fs.writeFileSync(target, data);
        progress.report({ message: '安装（会覆盖当前版本）' });
        if (!(await installVsix(target))) {
          throw new Error(`自动安装失败，可手动安装：${target}`);
        }
        return target;
      },
    );

    const reload = await vscode.window.showInformationMessage(`已安装 ${build.version}，重新加载窗口后生效。`, '重新加载');
    deps.log(`[更新] 已安装 ${file}`);
    try { fs.rmSync(lockFile, { force: true }); } catch { /* 删不掉就算了 */ }
    if (reload === '重新加载') {
      void vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try { fs.rmSync(lockFile, { force: true }); } catch { /* 让下次还能重试 */ }
    deps.log(`[更新] ${message}`);
    if (!options.silent) {
      vscode.window.showErrorMessage(`检查更新失败：${message}`);
    }
  } finally {
    checking = false;
  }
}
