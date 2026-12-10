import { CookieJar, HttpClient } from './http';

/** 远程路径的父目录（posix 语义，不依赖宿主平台）。 */
function dirOf(remotePath: string): string {
  const normalized = remotePath.replace(/\/+$/, '');
  const index = normalized.lastIndexOf('/');
  return index <= 0 ? '/' : normalized.slice(0, index);
}

export interface SftpGoUploadResult {
  status: number;
  message: string;
}

/** 5308 只在校内网开放：公网 jx 连不上时自动换 in.7fa4.cn 再试。 */
export function sftpgoHosts(preferred?: string): string[] {
  const list = [preferred, 'in.7fa4.cn', 'jx.7fa4.cn'].filter((item): item is string => Boolean(item));
  return Array.from(new Set(list));
}

/** 依次尝试候选主机，返回第一个能登录成功的客户端。 */
export async function connectSftpGo(
  hosts: string[],
  port: number,
  user: string,
  password: string,
): Promise<{ client: SftpGoClient; host: string }> {
  let last: unknown;
  for (const host of hosts) {
    const client = new SftpGoClient(host, port);
    try {
      await client.login(user, password);
      return { client, host };
    } catch (error) {
      client.dispose();
      last = error;
    }
  }
  throw last instanceof Error ? last : new Error('SFTPGo 连接失败');
}

export interface RemoteEntry {
  name: string;
  isDirectory: boolean;
  size: number;
  mtime: number;
}

/**
 * 站点 5308 端口上的 SFTPGo WebClient。
 *
 * 流程和网页一致：
 * 1. GET  /web/client/login  拿到 jwt Cookie 和 `_form_token`
 * 2. POST /web/client/login  表单登录，成功是 302 → /web/client/files
 * 3. GET  /web/client/files  页面内联脚本里带 `X-CSRF-TOKEN`
 * 4. POST /web/client/file?path=<绝对路径>&mkdir_parents=true  原始字节上传
 */
export class SftpGoClient {
  readonly jar = new CookieJar();
  readonly base: string;
  private readonly http: HttpClient;
  private csrf?: string;

  constructor(public readonly host: string, public readonly port: number) {
    this.base = `https://${host}:${port}`;
    this.http = new HttpClient(this.base, this.jar, 60000);
  }

  /** 网页端查看某目录/文件的地址。 */
  webUrl(remotePath: string): string {
    return `${this.base}/web/client/files?path=${encodeURIComponent(remotePath)}`;
  }

  async login(username: string, password: string): Promise<void> {
    const page = await this.http.get('/web/client/login', { timeoutMs: 20000 });
    const formToken = /name="_form_token" value="([^"]+)"/.exec(page.text)?.[1];
    if (!formToken) {
      throw new Error(`登录页没有表单 token（${this.base} 可能不是 SFTPGo）`);
    }
    const response = await this.http.post('/web/client/login', {
      form: { username, password, _form_token: formToken },
      allowRedirects: false,
      headers: { Referer: `${this.base}/web/client/login`, Origin: this.base },
      timeoutMs: 25000,
    });
    if (!(response.status >= 300 && response.status < 400)) {
      throw new Error(this.serverMessage(response.text) || 'SFTPGo 登录失败（账号或密码不对）');
    }
    if (!this.jar.get('jwt')) {
      throw new Error('SFTPGo 登录后没拿到 jwt Cookie');
    }
    this.csrf = undefined;
  }

  async upload(remotePath: string, data: Buffer): Promise<SftpGoUploadResult> {
    const dir = dirOf(remotePath);
    const query = `path=${encodeURIComponent(remotePath)}&mkdir_parents=true`;
    const send = async (token: string) => this.http.post(`/web/client/file?${query}`, {
      body: data,
      contentType: 'application/octet-stream',
      headers: {
        'X-CSRF-TOKEN': token,
        'X-SFTPGO-MTIME': String(Math.floor(Date.now() / 1000)),
        Referer: this.webUrl(remotePath),
        Origin: this.base,
      },
      timeoutMs: 120000,
    });
    let response = await send(await this.csrfToken(dir));
    // CSRF token 和登录态绑定：服务重启（本地 9080/5308 换进程）后旧 token 一定 403，
    // 清掉缓存重新取一次再传，避免让用户看到莫名其妙的「上传失败：HTTP 403」。
    if (response.status === 403) {
      this.csrf = undefined;
      response = await send(await this.csrfToken(dir));
    }
    if (![200, 201, 204].includes(response.status)) {
      const hint = response.status === 403 ? '（登录态或 CSRF 已失效，重新登录 5308 再试）' : '';
      throw new Error(`上传失败：HTTP ${response.status}${hint} ${this.serverMessage(response.text)}`.trim());
    }
    return { status: response.status, message: this.serverMessage(response.text) || 'Upload completed' };
  }

  /** 下载远程文件（校验/备份用）。 */
  async download(remotePath: string): Promise<Buffer> {
    const token = await this.csrfToken(dirOf(remotePath));
    const response = await this.http.get(`/web/client/file?path=${encodeURIComponent(remotePath)}`, {
      headers: { 'X-CSRF-TOKEN': token },
      timeoutMs: 120000,
    });
    if (response.status !== 200) {
      throw new Error(`下载失败：HTTP ${response.status} ${this.serverMessage(response.text)}`.trim());
    }
    return response.body;
  }

  /** 目录列表：WebClient 的 /web/client/dirs 返回 JSON（type 1=目录，2=文件）。 */
  async list(remotePath: string): Promise<RemoteEntry[]> {
    const token = await this.csrfToken(remotePath);
    const response = await this.http.get(`/web/client/dirs?path=${encodeURIComponent(remotePath)}`, {
      headers: { 'X-CSRF-TOKEN': token },
      timeoutMs: 30000,
    });
    if (response.status !== 200) {
      throw new Error(`读取目录失败：HTTP ${response.status} ${this.serverMessage(response.text)}`.trim());
    }
    let rows: Record<string, unknown>[];
    try {
      rows = JSON.parse(response.text) as Record<string, unknown>[];
    } catch {
      throw new Error(`目录列表解析失败：${response.text.slice(0, 120)}`);
    }
    if (!Array.isArray(rows)) {
      throw new Error('目录列表不是数组');
    }
    return rows.filter((row) => Boolean(row?.name)).map((row) => ({
      name: String(row.name),
      isDirectory: String(row.type) === '1',
      size: Number(row.size) || 0,
      mtime: Number(row.last_modified) || 0,
    }));
  }

  async createDirectory(remotePath: string): Promise<void> {
    const token = await this.csrfToken(dirOf(remotePath));
    const response = await this.http.request('POST', `/web/client/dirs?path=${encodeURIComponent(remotePath)}`, {
      headers: { 'X-CSRF-TOKEN': token },
      timeoutMs: 30000,
    });
    if (![200, 201, 204].includes(response.status)) {
      throw new Error(`创建目录失败：HTTP ${response.status} ${this.serverMessage(response.text)}`.trim());
    }
  }

  async rename(from: string, to: string): Promise<void> {
    const token = await this.csrfToken(dirOf(from));
    const query = `path=${encodeURIComponent(from)}&target=${encodeURIComponent(to)}`;
    const response = await this.http.request('POST', `/web/client/file-actions/move?${query}`, {
      headers: { 'X-CSRF-TOKEN': token },
      timeoutMs: 30000,
    });
    if (![200, 201, 204].includes(response.status)) {
      throw new Error(`重命名失败：HTTP ${response.status} ${this.serverMessage(response.text)}`.trim());
    }
  }

  async remove(remotePath: string): Promise<void> {
    const token = await this.csrfToken(dirOf(remotePath));
    const response = await this.http.request('DELETE', `/web/client/files?path=${encodeURIComponent(remotePath)}`, {
      headers: { 'X-CSRF-TOKEN': token },
      timeoutMs: 30000,
    });
    if (![200, 204].includes(response.status)) {
      throw new Error(`删除失败：HTTP ${response.status} ${this.serverMessage(response.text)}`.trim());
    }
  }

  dispose(): void {
    this.http.dispose();
  }

  private async csrfToken(dir: string): Promise<string> {
    if (this.csrf) {
      return this.csrf;
    }
    const page = await this.http.get(`/web/client/files?path=${encodeURIComponent(dir)}`, {
      headers: { Referer: this.webUrl(dir), Origin: this.base },
      timeoutMs: 30000,
    });
    if (page.status !== 200) {
      throw new Error(`取 SFTPGo 目录失败：HTTP ${page.status}（登录可能已过期）`);
    }
    const token = /'X-CSRF-TOKEN':\s*'([^']+)'/.exec(page.text)?.[1];
    if (!token) {
      throw new Error('SFTPGo 页面里没找到 X-CSRF-TOKEN');
    }
    this.csrf = token;
    return token;
  }

  /** 服务端返回 {"message": ...} / {"error": ...}，取一句人话。 */
  private serverMessage(text: string): string {
    try {
      const data = JSON.parse(text) as { message?: unknown; error?: unknown };
      const value = data.message ?? data.error;
      return typeof value === 'string' ? value : '';
    } catch {
      return (text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    }
  }
}
