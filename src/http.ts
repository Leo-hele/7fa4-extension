import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { randomBytes } from 'crypto';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'zlib';

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
  url: string;
}

export interface FormFile {
  name: string;
  /** 空字符串表示按普通表单字段发送（没有 filename） */
  filename?: string;
  contentType?: string;
  data: Buffer | string;
}

export interface RequestOptions {
  form?: Record<string, string>;
  json?: unknown;
  files?: FormFile[];
  /** 原始请求体（上传文件用） */
  body?: Buffer | string;
  /** 配合 body 的 Content-Type，默认 application/octet-stream */
  contentType?: string;
  headers?: Record<string, string>;
  /** 默认 true；提交代码时要拿 302 的 Location，所以会传 false */
  allowRedirects?: boolean;
  timeoutMs?: number;
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

/** 站点会话 Cookie：空值的 Set-Cookie 不会覆盖本地已有值（服务端登录失败时会回 login=;）。 */
export class CookieJar {
  private cookies = new Map<string, string>();

  static from(values: Record<string, string> | undefined): CookieJar {
    const jar = new CookieJar();
    for (const [name, value] of Object.entries(values || {})) {
      if (name && value) {
        jar.cookies.set(name, value);
      }
    }
    return jar;
  }

  toJSON(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, value] of this.cookies) {
      out[name] = value;
    }
    return out;
  }

  clear(): void {
    this.cookies.clear();
  }

  isEmpty(): boolean {
    return this.cookies.size === 0;
  }

  names(): string[] {
    return [...this.cookies.keys()].sort();
  }

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  set(name: string, value: string): void {
    if (name && value) {
      this.cookies.set(name, value);
    }
  }

  delete(name: string): void {
    this.cookies.delete(name);
  }

  header(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  absorb(headers: http.IncomingHttpHeaders): void {
    const raw = headers['set-cookie'];
    const lines = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const line of lines) {
      const pair = line.split(';')[0] || '';
      const eq = pair.indexOf('=');
      if (eq <= 0) {
        continue;
      }
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name && value) {
        this.cookies.set(name, value);
      }
    }
  }
}

function encodeMultipart(files: FormFile[]): { body: Buffer; contentType: string } {
  const boundary = '----7fa4' + randomBytes(8).toString('hex');
  const chunks: Buffer[] = [];
  for (const file of files) {
    let disposition = `Content-Disposition: form-data; name="${file.name}"`;
    if (file.filename) {
      disposition += `; filename="${file.filename}"`;
    }
    let header = `--${boundary}\r\n${disposition}\r\n`;
    if (file.contentType) {
      header += `Content-Type: ${file.contentType}\r\n`;
    }
    chunks.push(Buffer.from(header + '\r\n', 'utf8'));
    chunks.push(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8'));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

function encodeForm(form: Record<string, string>): string {
  return Object.entries(form)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}

export class HttpClient {
  private readonly agentHttp = new http.Agent({ keepAlive: true });
  private readonly agentHttps = new https.Agent({ keepAlive: true });

  constructor(
    public base: string,
    public jar: CookieJar,
    private readonly defaultTimeoutMs = 20000,
  ) {}

  get(path: string, options: RequestOptions = {}): Promise<HttpResponse> {
    return this.request('GET', path, options);
  }

  post(path: string, options: RequestOptions = {}): Promise<HttpResponse> {
    return this.request('POST', path, options);
  }

  async request(method: string, path: string, options: RequestOptions = {}): Promise<HttpResponse> {
    let url = path.startsWith('http') ? path : this.base + path;
    let verb = method.toUpperCase();
    let opts: RequestOptions = { ...options };

    for (let redirects = 0; ; redirects++) {
      const response = await this.once(verb, url, opts);
      const location = response.headers.location;
      const follow = options.allowRedirects !== false;
      if (!follow || !REDIRECT_CODES.has(response.status) || typeof location !== 'string' || redirects >= 5) {
        return response;
      }
      url = new URL(location, url).toString();
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && verb !== 'GET' && verb !== 'HEAD')) {
        verb = 'GET';
        opts = { ...opts, form: undefined, json: undefined, files: undefined };
      }
    }
  }

  private once(method: string, url: string, options: RequestOptions): Promise<HttpResponse> {
    return new Promise<HttpResponse>((resolve, reject) => {
      const target = new URL(url);
      const transport = target.protocol === 'http:' ? http : https;
      const headers: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (7fa4-vscode)',
        Accept: 'application/json, text/html;q=0.9,*/*;q=0.8',
        'Accept-Encoding': 'identity',
        ...(options.headers || {}),
      };
      const cookie = this.jar.header();
      if (cookie) {
        headers.Cookie = cookie;
      }

      let body: Buffer | undefined;
      if (options.json !== undefined) {
        body = Buffer.from(JSON.stringify(options.json), 'utf8');
        headers['Content-Type'] = 'application/json';
      } else if (options.files && options.files.length) {
        const encoded = encodeMultipart(options.files);
        body = encoded.body;
        headers['Content-Type'] = encoded.contentType;
      } else if (options.form) {
        body = Buffer.from(encodeForm(options.form), 'utf8');
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      } else if (options.body !== undefined) {
        body = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, 'utf8');
        headers['Content-Type'] = options.contentType || 'application/octet-stream';
      }
      if (body) {
        headers['Content-Length'] = String(body.length);
      }

      const request = transport.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'http:' ? 80 : 443),
        path: target.pathname + target.search,
        method,
        headers,
        agent: target.protocol === 'http:' ? this.agentHttp : this.agentHttps,
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          this.jar.absorb(response.headers);
          let data = Buffer.concat(chunks);
          // 有的中间层无视 Accept-Encoding: identity，还是压缩了
          const encoding = String(response.headers['content-encoding'] || '').toLowerCase();
          try {
            if (encoding.includes('gzip')) {
              data = gunzipSync(data);
            } else if (encoding.includes('deflate')) {
              data = inflateSync(data);
            } else if (encoding.includes('br')) {
              data = brotliDecompressSync(data);
            }
          } catch {
            // 解压失败就按原样返回
          }
          resolve({
            status: response.statusCode || 0,
            headers: response.headers,
            body: data,
            text: data.toString('utf8'),
            url,
          });
        });
      });

      request.setTimeout(options.timeoutMs ?? this.defaultTimeoutMs, () => {
        request.destroy(new Error(`请求超时：${url}`));
      });
      request.on('error', (error) => reject(new Error(`请求失败：${error.message}`)));
      if (body) {
        request.write(body);
      }
      request.end();
    });
  }

  dispose(): void {
    this.agentHttp.destroy();
    this.agentHttps.destroy();
  }
}
