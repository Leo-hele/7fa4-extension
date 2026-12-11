import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { DEFAULT_PORT, DEFAULT_TEMPLATE, HOSTS } from './constants';
import { CookieJar } from './http';

/** 信友队是独立站点，7FA4 上没有它的登录态，凭据单独存。 */
export const XYD_COOKIE_KEY = 'sevenfa4.xyd.cookie';
export const VJ_COOKIE_KEY = 'sevenfa4.vjudge.cookie';
export const XYD_TOKEN_KEY = 'sevenfa4.xyd.token';
export const XYD_USER_KEY = 'sevenfa4.xyd.user';

export interface Settings {
  host: string;
  port: number;
  language: string;
  template: string;
  problemDir: string;
  problemPath: string;
  sourceName: string;
  sampleRunner: string;
  practiceMinutes: number;
  compiler: string;
  /** 编译参数（原样拼在源码前，默认 -O2 -pipe；不再强制 -std=） */
  compileArgs: string;
  timeLimit: number;
  stressTimes: number;
  vjudgeCookie: string;
  vjudgeSubmitVia: string;
  autoRefreshSubmissions: boolean;
  lockOnLeaveSeat: boolean;
  rememberPassword: boolean;
  sftpgoHost: string;
  sftpgoPort: number;
  sftpgoUser: string;
  uploadDir: string;
  updateUrl: string;
}

export function settings(): Settings {
  const cfg = vscode.workspace.getConfiguration('sevenfa4');
  return {
    host: String(cfg.get('host') || 'auto').trim(),
    port: Number(cfg.get('port') || DEFAULT_PORT),
    language: String(cfg.get('language') || 'cpp17').trim(),
    template: String(cfg.get('template') || '').trim(),
    problemDir: String(cfg.get('problemDir') || 'problems').trim(),
    problemPath: String(cfg.get('problemPath') || '{pid}_{short}').trim(),
    sourceName: String(cfg.get('sourceName') || '{short}.cpp').trim(),
    sampleRunner: String(cfg.get('sampleRunner') || '').trim(),
    practiceMinutes: Number(cfg.get('practiceMinutes') || 300),
    compiler: String(cfg.get('compiler') || 'g++').trim(),
    compileArgs: String(cfg.get('compileArgs') ?? '-O2 -pipe').trim(),
    timeLimit: Number(cfg.get('timeLimit') || 5),
    stressTimes: Number(cfg.get('stressTimes') || 200),
    vjudgeCookie: String(cfg.get('vjudgeCookie') || '').trim(),
    vjudgeSubmitVia: String(cfg.get('vjudgeSubmitVia') || '7fa4'),
    autoRefreshSubmissions: cfg.get('autoRefreshSubmissions') !== false,
    lockOnLeaveSeat: cfg.get('lockOnLeaveSeat') !== false,
    rememberPassword: cfg.get('rememberPassword') !== false,
    sftpgoHost: String(cfg.get('sftpgoHost') || '').trim(),
    sftpgoPort: Number(cfg.get('sftpgoPort') || 5308),
    sftpgoUser: String(cfg.get('sftpgoUser') || '').trim(),
    uploadDir: String(cfg.get('uploadDir') || '').trim(),
    updateUrl: String(cfg.get('updateUrl') || 'http://localhost:9080').trim(),
  };
}

/** 原 CLI 的配置文件路径（`upload.py` 也用它）。 */
export function cliConfigPath(): string {
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || process.env.LOCALAPPDATA || '';
    return path.join(base, '7fa4_terminal', 'config.json');
  }
  if (process.platform === 'darwin') {
    return path.join(process.env.HOME || '', 'Library', 'Application Support', '7fa4_terminal', 'config.json');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), '7fa4_terminal', 'config.json');
}

/**
 * 读原 CLI 的 config.json，用它的 sftp_* 作为 5308 的默认账号
 * （SFTPGo 的 Web 与 SFTP 是同一个账号）。
 */
export function readCliConfig(): Record<string, string> {
  const file = cliConfigPath();
  try {
    if (!fs.existsSync(file)) {
      return {};
    }
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(data || {})) {
      if (typeof value === 'string' || typeof value === 'number') {
        out[key] = String(value);
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 把插件里登录的会话同步进原 CLI（7fa4_terminal.py）的 config.json，
 * 这样终端不用再单独 login，直接用插件的 Cookie。
 * entry 为 null 时删除该条目（登出时调用）。
 */
export function writeCliSession(key: string, entry: SessionEntry | null): void {
  const file = cliConfigPath();
  let cfg: Record<string, unknown> = {};
  try {
    if (fs.existsSync(file)) {
      cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    }
  } catch {
    return;
  }
  const sessions = (cfg.sessions && typeof cfg.sessions === 'object' && !Array.isArray(cfg.sessions)
    ? { ...(cfg.sessions as Record<string, unknown>) }
    : {}) as Record<string, unknown>;
  if (entry && Object.keys(entry.cookies || {}).length) {
    sessions[key] = {
      username: entry.username,
      cookies: entry.cookies,
      updated_at: new Date().toLocaleString('sv-SE'),
    };
  } else {
    delete sessions[key];
  }
  if (Object.keys(sessions).length) {
    cfg.sessions = sessions;
  } else {
    delete cfg.sessions;
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2), 'utf8');
  } catch {
    // 写不进去（权限/磁盘）就忽略，不影响插件本身
  }
}

/** 站点候选顺序：配置里的优先，其次 in（校内），最后 jx（公网）。 */
export function hostCandidates(): string[] {
  const configured = settings().host.toLowerCase();
  const list: string[] = [];
  if (configured && configured !== 'auto' && configured !== 'none') {
    list.push(HOSTS[configured] || configured);
  }
  for (const key of ['in', 'jx']) {
    if (!list.includes(HOSTS[key])) {
      list.push(HOSTS[key]);
    }
  }
  return list;
}

export interface SessionEntry {
  username?: string;
  cookies: Record<string, string>;
  updatedAt?: string;
}

/** 键值存储的最小接口：SecretStorage 与 globalState 都满足。 */
export interface SecretLike {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** true 表示当前落在 globalState（明文）里 */
  readonly usingFallback?: boolean;
}

/**
 * SecretStorage 在 Linux 上依赖 libsecret/gnome-keyring，实验室机器常常没有，
 * 此时 `secrets.get/store` 会直接 reject。这里自动降级到 globalState（明文），
 * 保证登录/上传密码缓存不会因此报错。
 */
export class FallbackSecrets implements SecretLike {
  private fallback = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly onFallback?: (reason: string) => void,
  ) {}

  get usingFallback(): boolean {
    return this.fallback;
  }

  async get(key: string): Promise<string | undefined> {
    if (!this.fallback) {
      try {
        const value = await this.context.secrets.get(key);
        if (value !== undefined) {
          return value;
        }
      } catch (error) {
        this.downgrade(error);
      }
    }
    return this.context.globalState.get<string>(`sevenfa4.plain.${key}`);
  }

  async store(key: string, value: string): Promise<void> {
    if (!this.fallback) {
      try {
        await this.context.secrets.store(key, value);
        return;
      } catch (error) {
        this.downgrade(error);
      }
    }
    await this.context.globalState.update(`sevenfa4.plain.${key}`, value);
  }

  async delete(key: string): Promise<void> {
    if (!this.fallback) {
      try {
        await this.context.secrets.delete(key);
      } catch (error) {
        this.downgrade(error);
      }
    }
    // 只有在降级模式下才需要清掉 globalState 里的副本
    if (this.fallback) {
      await this.context.globalState.update(`sevenfa4.plain.${key}`, undefined);
    }
  }

  private downgrade(error: unknown): void {
    if (this.fallback) {
      return;
    }
    this.fallback = true;
    const reason = error instanceof Error ? error.message : String(error);
    this.onFallback?.(reason);
  }
}

/** 会话存在 SecretStorage 里（不落明文文件），按 host:port 分开。 */
export class SessionStore {
  private cache: Record<string, SessionEntry> | null = null;

  constructor(private readonly secrets: SecretLike) {}

  private async load(): Promise<Record<string, SessionEntry>> {
    if (this.cache) {
      return this.cache;
    }
    let parsed: Record<string, SessionEntry> = {};
    try {
      const raw = await this.secrets.get('sevenfa4.sessions');
      const data = raw ? JSON.parse(raw) : {};
      parsed = data && typeof data === 'object' ? data : {};
    } catch {
      parsed = {};
    }
    this.cache = parsed;
    return parsed;
  }

  async get(key: string): Promise<SessionEntry | undefined> {
    return (await this.load())[key];
  }

  async set(key: string, entry: SessionEntry): Promise<void> {
    const all = await this.load();
    all[key] = { ...entry, updatedAt: new Date().toISOString() };
    await this.secrets.store('sevenfa4.sessions', JSON.stringify(all));
  }

  async delete(key: string): Promise<void> {
    const all = await this.load();
    if (all[key]) {
      delete all[key];
      await this.secrets.store('sevenfa4.sessions', JSON.stringify(all));
    }
  }

  async keys(): Promise<string[]> {
    return Object.keys(await this.load());
  }
}

/** 把浏览器里复制的 Cookie 文本解析成键值对，支持 `a=1; b=2`、多行、YAML。 */
export function parseCookieText(text: string): Record<string, string> {
  const skip = new Set(['cookie', 'path', 'domain', 'expires', 'httponly', 'secure', 'samesite', 'max-age']);
  const out: Record<string, string> = {};
  for (const rawLine of (text || '').split(/\r?\n/)) {
    let line = rawLine.trim().replace(/;+$/, '');
    if (!line || line.startsWith('#') || line.startsWith('---')) {
      continue;
    }
    if (/^cookie:/i.test(line)) {
      line = line.slice(line.indexOf(':') + 1).trim();
    }
    for (const chunk of line.split(';')) {
      const m = /^([A-Za-z0-9_.\-]+)\s*[:=]\s*(\S.*)$/.exec(chunk.trim());
      if (!m) {
        continue;
      }
      const name = m[1].trim();
      const value = m[2].trim().replace(/^["']|["']$/g, '');
      if (name && !skip.has(name.toLowerCase())) {
        out[name] = value;
      }
    }
  }
  return out;
}

export function jarFrom(entry: SessionEntry | undefined): CookieJar {
  return CookieJar.from(entry?.cookies);
}

export function firstWorkspaceFolder(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/** 题目根目录：相对路径按第一个工作区解析；没开工作区就用扩展的 globalStorage。 */
export function problemRoot(context?: vscode.ExtensionContext): string {
  const configured = settings().problemDir;
  if (path.isAbsolute(configured)) {
    return configured;
  }
  const folder = firstWorkspaceFolder();
  if (folder) {
    return path.join(folder, configured || 'problems');
  }
  if (context) {
    return path.join(context.globalStorageUri.fsPath, configured || 'problems');
  }
  return path.join(process.cwd(), configured || 'problems');
}

/**
 * 模板文件的查找顺序：配置的路径优先，其次几个常见落点。
 * 插件更新后旧模板文件可能消失，靠这套候选自动找回来。
 */
export function templateCandidates(configured?: string, context?: vscode.ExtensionContext): string[] {
  const list: string[] = [];
  const value = (configured ?? settings().template).trim();
  const folder = firstWorkspaceFolder();
  if (value) {
    list.push(value);
    if (folder) {
      list.push(path.join(folder, value));
    }
  }
  if (folder) {
    list.push(path.join(folder, 'templates', 'template.cpp'));
    list.push(path.join(folder, 'template.cpp'));
  }
  if (context) {
    list.push(path.join(context.globalStorageUri.fsPath, 'templates', 'template.cpp'));
  }
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home) {
    list.push(path.join(home, '.7fa4', 'template.cpp'));
  }
  return list;
}

/** 读取代码模板：配置了文件就用文件；没有或文件被删时自动找常见位置，最后退回内置模板。 */
export function templateText(context?: vscode.ExtensionContext): string {
  for (const candidate of templateCandidates(undefined, context)) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return fs.readFileSync(candidate, 'utf8');
      }
    } catch {
      // 忽略不可读的模板，继续找下一个
    }
  }
  return DEFAULT_TEMPLATE;
}
