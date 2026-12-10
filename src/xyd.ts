import { randomUUID } from 'crypto';
import { HttpClient, CookieJar, HttpResponse } from './http';

const AC_BASE = 'https://ac-api.xinyoudui.com';
const ID_BASE = 'https://id-api.turingstar.com.cn';
const ID_WEB_BASE = 'https://id.turingstar.com.cn';
const IAM_BASE = 'https://api.turingstar.com.cn';
const CLIENT_ID = 'YzAHqSSK0g4QOn3n';

export interface XydProblem {
  title: string;
  markdown: string;
  samples: Record<string, string>;
  url: string;
}

/** 从信友队题目页 URL 里取题目 ID。 */
export function xydProblemId(text: string): string {
  const match = /\/problem\/(\d+)/.exec(text || '');
  return match ? match[1] : (text || '').trim();
}

/** 从信友队 contest 题目页 URL 里取 contest ID（用作 acAuthorization 头）。 */
export function xydContestId(text: string): string {
  const match = /\/contest\/([0-9A-Za-z]+)/.exec(text || '');
  return match ? match[1] : '';
}

function parseJson(text: string): Record<string, unknown> {
  const data = JSON.parse(text) as Record<string, unknown>;
  if (Number(data.code) !== 200) {
    throw new Error(String(data.msg || `信友队接口失败（code ${data.code}）`));
  }
  return data;
}

/** gRPC-web-text 帧：1 字节压缩标志 + 4 字节长度 + protobuf 消息。 */
function grpcFrame(message: Buffer): string {
  const frame = Buffer.alloc(5 + message.length);
  frame.writeUInt32BE(message.length, 1);
  message.copy(frame, 5);
  return frame.toString('base64');
}

/** CreateSessionRequest.credentials = 字符串字段（tag 0x0a）。 */
function encodeCreateSession(credentials: string): string {
  const payload = Buffer.from(credentials, 'utf8');
  const message = Buffer.concat([Buffer.from([0x0a, payload.length]), payload]);
  return grpcFrame(message);
}

/** 从 CreateSessionResponse 里解出 session id（字段 1，字符串）。 */
function decodeCreateSession(text: string): string {
  try {
    const buf = Buffer.from(text.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
    if (buf.length < 6 || buf[5] !== 0x0a) {
      return '';
    }
    const len = buf[6];
    return buf.slice(7, 7 + len).toString('utf8');
  } catch {
    return '';
  }
}

/**
 * 信友队账号密码登录，返回真正可用于 ac-api 的 session token。
 * 浏览器链路：login_oauth 拿 id token -> PUT 到 id 域 -> oauth/authorize 拿 code
 *   -> gRPC CreateSession 用 code 换 session id（这才是 Authorization）。
 */
export async function xydLogin(user: string, password: string): Promise<string> {
  const jar = new CookieJar();
  const idApi = new HttpClient(ID_BASE, jar, 20000);
  const idWeb = new HttpClient(ID_WEB_BASE, jar, 20000);
  const iam = new HttpClient(IAM_BASE, jar, 20000);
  try {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      state: randomUUID().replace(/-/g, ''),
      redirect_uri: 'https://www.xinyoudui.com/login',
      xyd_device_id: randomUUID(),
    });
    const loginResponse = await idApi.post(`/login_oauth?${query.toString()}`, {
      form: { username: user.trim(), password, loginmode: 'normal' },
      headers: { Origin: ID_WEB_BASE, Referer: `${ID_WEB_BASE}/` },
      timeoutMs: 20000,
    });
    const idToken = String(parseJson(loginResponse.text).data || '');
    if (!idToken) {
      throw new Error('登录未返回 token');
    }

    await idWeb.request('PUT', '/apis/token', {
      json: { token: idToken },
      headers: { Origin: ID_WEB_BASE, Referer: `${ID_WEB_BASE}/` },
      timeoutMs: 20000,
    });

    const authorizeQuery = new URLSearchParams({
      response_type: 'code',
      state: '/',
      redirect_uri: 'https://www.xinyoudui.com/login',
      client_id: CLIENT_ID,
      xmode: 'notredirect',
    });
    const authorizeResponse = await idApi.get(`/oauth/authorize?${authorizeQuery.toString()}`, {
      headers: { Authorization: idToken, Origin: 'https://www.xinyoudui.com', Referer: 'https://www.xinyoudui.com/' },
      timeoutMs: 20000,
    });
    const code = String(parseJson(authorizeResponse.text).data || '');
    if (!code) {
      throw new Error('换取授权码失败');
    }

    const sessionResponse = await iam.post('/turingstar.iam.v1.Authentication/CreateSession', {
      body: encodeCreateSession(`TuRinGsTar_c0D3:${code}`),
      contentType: 'application/grpc-web-text',
      headers: {
        Accept: 'application/grpc-web-text',
        'X-Grpc-Web': '1',
        'X-User-Agent': 'grpc-web-javascript/0.1',
        Origin: 'https://www.xinyoudui.com',
        Referer: 'https://www.xinyoudui.com/',
      },
      timeoutMs: 20000,
    });
    checkGrpcStatus(sessionResponse);
    const sessionId = decodeCreateSession(sessionResponse.text);
    if (!sessionId) {
      throw new Error('换取会话 token 失败');
    }
    return sessionId;
  } finally {
    idApi.dispose();
    idWeb.dispose();
    iam.dispose();
  }
}

function checkGrpcStatus(response: HttpResponse): void {
  const raw = response.headers['grpc-status'];
  const status = Array.isArray(raw) ? raw[0] : raw;
  if (status && status !== '0') {
    const message = response.headers['grpc-message'];
    throw new Error(`信友队会话创建失败（grpc-status ${status}）：${Array.isArray(message) ? message[0] : message || ''}`);
  }
}

function asSamples(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(value)) {
    return out;
  }
  value.forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      return;
    }
    const row = item as Record<string, unknown>;
    const input = row.input ?? row.inputText ?? row.sampleInput ?? '';
    const output = row.output ?? row.outputText ?? row.sampleOutput ?? '';
    if (input !== '') {
      out[`${index + 1}:输入`] = String(input);
    }
    if (output !== '') {
      out[`${index + 1}:输出`] = String(output);
    }
  });
  return out;
}

/**
 * 信友队 contest 题不走 7FA4：用单独保存的 token 调 ac-api。
 * 真实前端请求：Authorization=登录 token，acAuthorization=contest id（从题目链接里取）。
 */
export async function fetchXydProblem(problemId: string, token: string, url = ''): Promise<XydProblem> {
  if (!token) {
    throw new Error('尚未登录信友队，请先执行「7FA4: 信友队登录（账号密码）」');
  }
  const contestId = xydContestId(url);
  const headers: Record<string, string> = {
    Origin: 'https://www.xinyoudui.com',
    Referer: 'https://www.xinyoudui.com/',
    Authorization: token,
  };
  if (contestId) {
    headers.acAuthorization = contestId;
  }
  const http = new HttpClient(AC_BASE, new CookieJar(), 30000);
  try {
    const response = await http.post('/problem/info', {
      json: { problemId: Number(problemId), studentMode: true, version: '' },
      headers,
      timeoutMs: 30000,
    });
    let data: { code?: number; msg?: string; data?: Record<string, unknown> };
    try {
      data = JSON.parse(response.text) as typeof data;
    } catch {
      throw new Error(`信友队题面返回异常：${response.text.slice(0, 160)}`);
    }
    if (data.code !== 200 || !data.data) {
      const msg = data.msg || `信友队题面读取失败（code ${data.code}）`;
      if (/not login/i.test(msg)) {
        throw new Error(`${msg}：登录 token 已失效（每次重新登录都会作废旧 token），请重新执行「7FA4: 信友队登录（账号密码）」后再拉题`);
      }
      throw new Error(msg);
    }
    const info = data.data;
    const title = String(info.titleZh || info.titleEn || `#${problemId}`);
    const statement = String(info.statementZh || info.statementEn || '');
    const input = String(info.inputFormatZh || info.inputFormatEn || '');
    const output = String(info.outputFormatZh || info.outputFormatEn || '');
    const constraint = String(info.constraintZh || info.constraints || '');
    const markdown = [
      `# ${title}`,
      '',
      '## 题目描述',
      statement,
      '',
      '## 输入格式',
      input,
      '',
      '## 输出格式',
      output,
      '',
      constraint ? '## 数据范围\n' + constraint : '',
    ].filter((part) => part !== undefined).join('\n');
    return {
      title,
      markdown,
      samples: asSamples(info.samples ?? info.sample ?? info.examples),
      url: url || `https://www.xinyoudui.com/ac/problem/${problemId}`,
    };
  } finally {
    http.dispose();
  }
}
