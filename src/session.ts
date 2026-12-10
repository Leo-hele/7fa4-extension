import * as net from 'net';
import { SevenFa4Client } from './api';
import { hostCandidates, jarFrom, parseCookieText, SessionStore, settings, writeCliSession } from './config';
import { CookieJar } from './http';

function probe(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export class SessionManager {
  private client?: SevenFa4Client;
  private resolvedHost?: string;
  private changeListeners: Array<() => void> = [];
  /** 上次操作留下的提示（未登录/站点不可达等） */
  hint?: string;

  constructor(private readonly store: SessionStore) {}

  onChange(listener: () => void): void {
    this.changeListeners.push(listener);
  }

  private notify(): void {
    for (const listener of this.changeListeners) {
      listener();
    }
  }

  get current(): SevenFa4Client | undefined {
    return this.client;
  }

  get host(): string | undefined {
    return this.resolvedHost;
  }

  /** 自动探测站点：优先配置里指定的，其次 in，然后 jx。 */
  async detectHost(): Promise<string> {
    if (this.resolvedHost) {
      return this.resolvedHost;
    }
    const port = settings().port;
    const candidates = hostCandidates();
    const configured = settings().host.toLowerCase();
    if (configured && configured !== 'auto' && configured !== 'none') {
      this.resolvedHost = candidates[0];
      return this.resolvedHost;
    }
    for (const host of candidates) {
      if (await probe(host, port)) {
        this.resolvedHost = host;
        return host;
      }
    }
    this.hint = `${port} 端口上 jx / in 都连不上，先按 ${candidates[0]} 尝试`;
    this.resolvedHost = candidates[0];
    return this.resolvedHost;
  }

  async connect(): Promise<SevenFa4Client> {
    if (this.client) {
      return this.client;
    }
    const host = await this.detectHost();
    const port = settings().port;
    const key = `${host}:${port}`;
    const entry = await this.store.get(key);
    const jar = jarFrom(entry);
    const client = new SevenFa4Client(`https://${host}:${port}`, jar);
    client.username = entry?.username;
    this.client = client;
    this.notify();
    return client;
  }

  async login(username: string, password: string): Promise<void> {
    const client = await this.connect();
    await client.login(username, password);
    await this.persist();
    this.notify();
  }

  /** 用浏览器 Cookie 导入会话：先验证，验证通过才保存（失败不动原有会话）。 */
  async loginWithCookie(text: string): Promise<{ ok: boolean; message: string }> {
    const cookies = parseCookieText(text);
    if (!Object.keys(cookies).length) {
      return { ok: false, message: '没解析出 Cookie（需要形如 login=xxx; connect.sid=yyy）' };
    }
    const host = await this.detectHost();
    const port = settings().port;
    const client = new SevenFa4Client(`https://${host}:${port}`, CookieJar.from(cookies));
    const logged = await client.whoami();
    if (!logged) {
      return { ok: false, message: 'Cookie 无效或已过期（站点首页没有登录标记）' };
    }
    this.disposeClient();
    this.client = client;
    await this.persist();
    this.notify();
    return { ok: true, message: `已导入 ${Object.keys(cookies).length} 项 Cookie` };
  }

  /** 已保存会话里的用户名：客户端还没连过、或只有 Cookie 时，面板靠它显示登录人。 */
  async storedUsername(): Promise<string | undefined> {
    if (this.client?.username) {
      return this.client.username;
    }
    try {
      for (const key of await this.store.keys()) {
        const entry = await this.store.get(key);
        if (entry?.username) {
          return entry.username;
        }
      }
    } catch {
      // 读不到就算了，面板显示「已登录」即可
    }
    return undefined;
  }

  async whoami(): Promise<boolean> {
    const client = await this.connect();
    const logged = await client.whoami();
    await this.persist();
    this.notify();
    return logged;
  }

  async logout(): Promise<void> {
    const client = this.client;
    if (client) {
      const key = this.sessionKey(client.base);
      await this.store.delete(key);
      writeCliSession(key, null);
    }
    this.disposeClient();
    this.notify();
  }

  async persist(): Promise<void> {
    const client = this.client;
    if (!client) {
      return;
    }
    const key = this.sessionKey(client.base);
    const existing = await this.store.get(key);
    const cookies = client.jar.toJSON();
    // 服务端会回空 set-cookie（login=;），别把本地有效值盖掉
    for (const [name, value] of Object.entries(existing?.cookies || {})) {
      if (value && !cookies[name]) {
        cookies[name] = value;
      }
    }
    if (!Object.keys(cookies).length) {
      return;
    }
    await this.store.set(key, {
      username: client.username || existing?.username,
      cookies,
    });
    // 同步到 7fa4_terminal 的 config.json，终端免登录直接用插件的 Cookie
    writeCliSession(key, { username: client.username || existing?.username, cookies });
  }

  /** 配置（端口/站点）变了以后要重新建客户端。 */
  reset(): void {
    this.disposeClient();
    this.resolvedHost = undefined;
    this.notify();
  }

  private disposeClient(): void {
    this.client?.http.dispose();
    this.client = undefined;
  }

  private sessionKey(base: string): string {
    return base.replace(/^https?:\/\//, '');
  }
}
