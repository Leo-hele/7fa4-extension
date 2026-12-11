import { createHash } from 'crypto';
import { CookieJar, HttpClient, HttpResponse, RequestOptions } from './http';
import { PASSWORD_SALT } from './constants';
import {
  decodeEntities, detectIo, extractBalancedDiv, extractStatementHtml, htmlToText, isProblemNo,
  noDigits, noSortKey, parseForeign, parseSamples, splitProblemName, stripTags, IoInfo,
} from './statement';

export interface HomeNotice {
  id: string;
  text: string;
  url?: string;
}

export interface HomeArticle {
  title: string;
  time: string;
  url: string;
}

export interface HomeInfo {
  notices: HomeNotice[];
  articles: HomeArticle[];
}

export const VJ_BASE = 'https://vjudge.net';

/** 7FA4 的「外站题号」oj 代号 → vjudge 的 OJ 名称 */
export const VJ_OJ_NAMES: Record<string, string> = {
  luogu: '洛谷', cf: 'CodeForces', codeforces: 'CodeForces',
  atcoder: 'AtCoder', uoj: 'UOJ', qoj: 'QOJ', loj: 'LibreOJ',
  nowcoder: 'NowCoder', hdu: 'HDU', poj: 'POJ', codechef: 'CodeChef',
  spoj: 'SPOJ', acwing: 'AcWing', gym: 'CodeForces::Gym',
};

export const ERRORS: Record<number, string> = {
  1001: '用户不存在',
  1002: '密码错误',
  1003: '您尚未设置密码，请通过「找回密码」设置',
  1004: '账号长时间未登录，已暂停使用',
  1005: '当前无可用排课（课内无课）',
};

export interface Language {
  value: string;
  label: string;
}

export interface ProblemMeta {
  id: string;
  title: string;
  url: string;
  memory: string;
  time: string;
  type: string;
  judge: string;
  short: string;
  foreign: string;
  submitAction: string;
  languages: Language[];
  /** 练习列表里的题号，如 TR.12.9.1 */
  no?: string;
  /** 评价（S / A+ / 已跳过 / 未提交 …） */
  rank?: string;
  /** 评测状态（AC / WA …） */
  judgeStatus?: string;
  /** 作业期限 */
  deadline?: string;
}

export interface SearchResult {
  name: string;
  value: string | number;
}

export interface SubmissionInfo {
  submissionId?: number | string;
  problemId?: number | string;
  problemEid?: string;
  problemName?: string;
  language?: string;
  codeSize?: number;
  submitTime?: string;
  /** 评测结果更新时间（详情页 roughData 里带的） */
  resultUpdatedAt?: string;
  nickname?: string;
  user?: string;
  uid?: string | number;
  userId?: number | string;
}

export interface SubmissionResult {
  result?: string;
  score?: number;
  time?: number;
  memory?: number;
}

export interface SubmissionItem {
  info?: SubmissionInfo;
  result?: SubmissionResult;
  running?: boolean;
}

/** 单个测试点的评测结果（/submission/<id> 页里的 detailResult）。 */
export interface SubmissionCase {
  status?: number;
  result?: {
    type?: number;
    time?: number;
    memory?: number;
    scoringRate?: number;
    systemMessage?: string;
    spjMessage?: string;
    input?: { name?: string; content?: string };
    output?: { name?: string; content?: string };
    userOutput?: string;
    userError?: string;
  };
}

export interface SubmissionDetail {
  info: SubmissionInfo;
  result: SubmissionResult;
  detailResult?: {
    compile?: { status?: number };
    judge?: { subtasks?: Array<{ score?: number; cases?: SubmissionCase[] }> };
  };
  code?: string;
}

/** 详情页探测结果：要么拿到 detail，要么是站点的「二级/三级帮助」提示页。 */
export interface SubmissionDetailProbe {
  detail?: SubmissionDetail;
  /** true：站点先给提示页，带 confirm=1 才进详情（等于替用户点了帮助） */
  needConfirm: boolean;
  /** 提示页里写的帮助级别（二级帮助 / 三级帮助），没有就空 */
  hintLevel?: string;
  /** 提示页的站点原话（header + 正文），给用户看原文比转述更准 */
  hintNotice?: string;
}

/** submissionCode 撞到「二级帮助」提示页时抛这个，调用方据此弹确认。 */
export const HINT_CONFIRM_REQUIRED = '站点先要求确认「二级帮助」';

export interface SubmissionState {
  text: string;
  final: boolean;
  score: string;
  time?: number;
  memory?: number;
}

const PENDING_WORDS = new Set([
  'judging', 'compiling', 'running', 'waiting', 'pending', 'queued', 'rejudging',
  'submitted', 'captcha required', '等待评测', '评测中', '等待', '排队中',
]);

export function resultState(item: SubmissionItem | undefined): SubmissionState {
  const result = (item?.result || {}) as Record<string, unknown>;
  const running = Boolean(item?.running);
  let text = String(result.result || '').trim();
  if (!text) {
    text = running ? '评测中' : '等待评测';
  }
  const final = !PENDING_WORDS.has(text.toLowerCase()) && !PENDING_WORDS.has(text);
  // 站点有时给数字、有时给字符串，字段名也有 score / userScore / user_score 几种
  const rawScore = result.score ?? result.userScore ?? result.user_score;
  let score = '-';
  if (typeof rawScore === 'number' && Number.isFinite(rawScore)) {
    score = String(rawScore);
  } else if (typeof rawScore === 'string' && /^-?\d+(\.\d+)?$/.test(rawScore.trim())) {
    score = rawScore.trim();
  }
  const time = typeof result.time === 'number' ? result.time : undefined;
  const memory = typeof result.memory === 'number' ? result.memory : undefined;
  return { text, final, score, time, memory };
}

/** 字符串感知地从 JS 源码里配对方括号/花括号，取 JSON。 */
function extractJson(text: string, marker: string, open: '[' | '{'): unknown {
  const at = text.indexOf(marker);
  if (at < 0) {
    return null;
  }
  const start = text.indexOf(open, at);
  if (start < 0) {
    return null;
  }
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function extractJsonArray(text: string, marker: string): unknown[] {
  const parsed = extractJson(text, marker, '[');
  return Array.isArray(parsed) ? parsed : [];
}

function extractJsString(text: string, name: string): string | null {
  const re = new RegExp(`const ${name} = ("(?:[^"\\\\]|\\\\.)*")`);
  const match = re.exec(text);
  if (!match) {
    return null;
  }
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function field(html: string, label: string): string {
  const match = new RegExp(`${label}：\\s*([^<\\n]*)`).exec(html);
  return match ? decodeEntities(match[1]).trim() : '';
}

function titleOf(html: string): string {
  const match = /<title>([\s\S]*?)<\/title>/i.exec(html);
  return match ? match[1] : '';
}

function bodyMessage(html: string): string {
  const marker = 'ui main container';
  const tail = html.includes(marker) ? html.slice(html.indexOf(marker)) : html;
  return stripTags(tail).slice(0, 300);
}

export interface LoginDiagnostics {
  status: number;
  setCookie: string;
  contentType: string;
  fields: string[];
}

export class SevenFa4Client {
  readonly http: HttpClient;
  username?: string;
  lastLogin?: LoginDiagnostics;
  private lastProblemHtml?: { pid: string; html: string };

  constructor(readonly base: string, readonly jar: CookieJar, timeoutMs = 20000) {
    this.http = new HttpClient(base, jar, timeoutMs);
  }

  get(path: string): Promise<HttpResponse> {
    return this.http.get(path);
  }

  post(path: string, options: RequestOptions = {}): Promise<HttpResponse> {
    return this.http.post(path, options);
  }

  async login(username: string, password: string): Promise<void> {
    const digest = createHash('md5').update(password + PASSWORD_SALT, 'utf8').digest('hex');
    const response = await this.post('/api/login', {
      form: { username, password: digest },
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json, text/javascript, */*; q=0.01',
        Referer: `${this.base}/login`,
        Origin: this.base,
      },
    });
    this.lastLogin = {
      status: response.status,
      setCookie: String(response.headers['set-cookie'] || ''),
      contentType: String(response.headers['content-type'] || ''),
      fields: [],
    };
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(response.text);
    } catch {
      throw new Error(`登录响应不是 JSON（HTTP ${response.status}）：${response.text.slice(0, 120)}`);
    }
    const code = data.error_code as number | string | undefined;
    if (code === undefined || code === null || code === 1 || code === '1') {
      this.username = username;
      this.lastLogin.fields = Object.keys(data).sort();
      const sessionId = data.session_id;
      if (sessionId) {
        // 页面登录成功后浏览器会把 session_id 存成 login cookie，这里也得自己写
        this.jar.set('login', String(sessionId));
      }
      return;
    }
    throw new Error(ERRORS[Number(code)] || `登录失败，error_code=${code}`);
  }

  /** 原 CLI 的 get/post/raw 的替代：直接发一次请求，把响应交给调用方展示。 */
  async raw(method: string, pathOrUrl: string, body?: string): Promise<{ status: number; text: string; url: string }> {
    const response = await this.http.request(method.toUpperCase(), pathOrUrl, body
      ? { body, contentType: 'application/x-www-form-urlencoded' }
      : {});
    return { status: response.status, text: response.text, url: response.url };
  }

  async whoami(): Promise<boolean> {
    const response = await this.get('/');
    const logged = response.text.includes('/logout') || response.text.includes('退出');
    // 没判出登录态也不清 username：首页改版/被跳转时 cookie 常常还是好的，
    // 清掉只会让面板显示「未登录」，和状态栏自相矛盾。
    if (logged && !this.username) {
      const hit = /\/user\/(\d+)"[^>]*>([^<]{1,40})</.exec(response.text);
      if (hit) {
        this.username = hit[2].trim();
      }
    }
    return logged;
  }

  async problemMeta(pid: string): Promise<ProblemMeta> {
    const response = await this.get(`/problem/${pid}`);
    const html = response.text;
    this.lastProblemHtml = { pid: String(pid), html };
    if (titleOf(html).includes('错误 - 7FA4')) {
      throw new Error(`题目 ${pid} 不存在或无权访问（请确认已登录）`);
    }
    const rawTitle = titleOf(html) || '';
    const title = rawTitle.replace(/\s*-\s*题目\s*-\s*7FA4\s*$/, '').trim();
    const meta: ProblemMeta = {
      id: String(pid),
      title,
      url: `${this.base}/problem/${pid}`,
      memory: field(html, '内存限制'),
      time: field(html, '时间限制'),
      type: field(html, '题目类型'),
      judge: field(html, '评测方式'),
      short: field(html, '题目名称'),
      foreign: field(html, '外站题号'),
      submitAction: `/problem/${pid}/submit`,
      languages: [],
    };
    const action = /<form[^>]*action="([^"]+)"[^>]*id="submit_code"/.exec(html);
    if (action) {
      meta.submitAction = decodeEntities(action[1]);
    }
    const langRe = /data-value="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    let match: RegExpExecArray | null;
    while ((match = langRe.exec(html)) !== null) {
      const value = match[1];
      const label = stripTags(match[2]).split(' GCC')[0].split(' Clang')[0];
      if (value && !value.startsWith('/')) {
        meta.languages.push({ value, label });
      }
    }
    return meta;
  }

  async problemMarkdown(pid: string): Promise<string> {
    const response = await this.get(`/problem/${pid}/markdown/html`);
    if (response.status !== 200) {
      throw new Error(`获取题面失败（HTTP ${response.status}）`);
    }
    const match = /<pre[^>]*>([\s\S]*)<\/pre>/i.exec(response.text);
    const text = decodeEntities(match ? match[1] : response.text);
    return text.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
  }

  async problemHtml(pid: string): Promise<string> {
    if (this.lastProblemHtml?.pid === String(pid)) {
      return this.lastProblemHtml.html;
    }
    const html = (await this.get(`/problem/${pid}`)).text;
    this.lastProblemHtml = { pid: String(pid), html };
    return html;
  }

  /** 渲染后的题面 HTML → markdown；容器没定位到或噪声太多时抛错由调用方退回源码。 */
  renderedStatement(html: string): string {
    if (html.includes('错误 - 7FA4') && html.includes('请登录')) {
      throw new Error('题目需要登录后才能查看');
    }
    const text = htmlToText(extractStatementHtml(html));
    if (text.length < 40) {
      throw new Error('渲染后的题面为空');
    }
    const noisy = ['提交代码', '评测记录', '相关文件', '题目信息', '我的提交', '题解']
      .filter((word) => text.includes(word)).length;
    if (noisy >= 2) {
      throw new Error('HTML 里没定位到题面正文');
    }
    return text;
  }

  async problemAdditionalZip(pid: string): Promise<Buffer | null> {
    const response = await this.get(`/problem/${pid}/download/additional_file`);
    if (response.status !== 200 || response.body.subarray(0, 2).toString() !== 'PK') {
      return null;
    }
    return response.body;
  }

  async submit(
    pid: string,
    language: string,
    code: string,
    filename = 'answer.cpp',
    knownMeta?: ProblemMeta,
  ): Promise<{ response: HttpResponse; meta: ProblemMeta }> {
    // 调用方已经取过题面元数据时直接复用，省一次网络往返
    const meta = knownMeta || await this.problemMeta(pid);
    const values = new Set(meta.languages.map((item) => item.value));
    if (values.size && !values.has(language)) {
      throw new Error(`不支持的语言 ${language}，可选：${[...values].sort().join(', ')}`);
    }
    // 和 CLI 一致：language / code 都是普通表单字段（没有 filename），
    // 带 filename 时服务端会当成上传文件，表单里取不到 code 就会 500。
    const response = await this.http.request('POST', meta.submitAction, {
      files: [
        { name: 'language', filename: '', contentType: '', data: language },
        { name: 'code', filename: '', contentType: 'text/plain', data: code },
      ],
      allowRedirects: false,
    });
    return { response, meta };
  }

  /** 离座记录：/leave_seat/now 没在离座时只有 {success:true}，离座中带 data。 */
  async leaveSeatNow(): Promise<LeaveSeatRecord | undefined> {
    const response = await this.get('/leave_seat/now');
    let data: { success?: boolean; data?: LeaveSeatRecord; err?: string };
    try {
      data = JSON.parse(response.text) as typeof data;
    } catch {
      throw new Error(`读取离座状态失败：${response.status}`);
    }
    if (!data.success) {
      throw new Error(data.err || '读取离座状态失败');
    }
    return data.data;
  }

  /** 离座：POST /leave_seat/add，字段 leave_type 和 info。 */
  async leaveSeatStart(leaveType: string, info: string): Promise<void> {
    const response = await this.post('/leave_seat/add', {
      form: { leave_type: leaveType, info },
      allowRedirects: false,
    });
    if (response.status >= 400 || (response.status === 200 && response.text.includes('错误 - 7FA4'))) {
      throw new Error(`离座失败：HTTP ${response.status} ${stripTags(response.text).slice(0, 160)}`.trim());
    }
  }

  /** 返回座位：GET /leave_seat/end?id=<id>&password=<md5(密码+salt)>。 */
  async leaveSeatEnd(id: number, password: string): Promise<void> {
    const digest = createHash('md5').update(password + PASSWORD_SALT, 'utf8').digest('hex');
    const response = await this.get(`/leave_seat/end?id=${id}&password=${digest}`);
    let data: { success?: boolean; err?: string };
    try {
      data = JSON.parse(response.text) as typeof data;
    } catch {
      throw new Error(`结束离座失败：HTTP ${response.status}`);
    }
    if (!data.success) {
      throw new Error(data.err || '结束离座失败（密码可能不对）');
    }
  }

  async searchProblems(query: string): Promise<SearchResult[]> {
    const response = await this.get('/api/v2/search/problems/' + encodeURIComponent(String(query)));
    let data: { success?: boolean; results?: SearchResult[] };
    try {
      data = JSON.parse(response.text);
    } catch {
      throw new Error(`搜索接口返回异常（HTTP ${response.status}）`);
    }
    if (!data.success) {
      throw new Error('搜索失败，请确认已登录');
    }
    return data.results || [];
  }

  /** 77425 / Q6.1.1.1 / 标题关键字 → (题目 ID, 显示名) */
  async resolveProblem(token: string): Promise<{ pid: string; label: string }> {
    const text = (token || '').trim();
    if (!text) {
      throw new Error('题目参数为空');
    }
    if (/^\d+$/.test(text)) {
      return { pid: text, label: text };
    }

    const asNo = /^([A-Za-z]{0,4})\.?(\d+(?:\.\d+)+)$/.exec(text);
    const results = await this.searchProblems(asNo ? asNo[2] : text);
    if (!results.length) {
      let logged = true;
      try {
        logged = await this.whoami();
      } catch {
        logged = true;
      }
      if (!logged) {
        throw new Error('未登录（或会话已过期），站点搜索对未登录用户返回空结果；先登录再试');
      }
      throw new Error(`没有匹配的题目：${text}`);
    }

    if (asNo) {
      const prefix = (asNo[1] || '').toUpperCase();
      const digits = asNo[2];
      const candidates: Array<{ exact: boolean; no: string; title: string; pid: string }> = [];
      for (const item of results) {
        const [no, title] = splitProblemName(item.name || '');
        if (!no) {
          continue;
        }
        const letters = no.replace(/[^A-Za-z]/g, '').toUpperCase();
        const d = noDigits(no);
        if (!(d === digits || d.startsWith(digits + '.'))) {
          continue;
        }
        if (prefix && letters !== prefix) {
          continue;
        }
        candidates.push({ exact: d === digits, no, title, pid: String(item.value) });
      }
      const exact = candidates.filter((item) => item.exact);
      const chosen = exact.length ? exact : candidates;
      if (chosen.length === 1) {
        return { pid: chosen[0].pid, label: `${chosen[0].no}. ${chosen[0].title}` };
      }
      if (!chosen.length) {
        throw new Error(`没有匹配的题号：${text}`);
      }
      const listing = chosen.slice(0, 20).map((item) => `  ${item.no}. ${item.title} -> ${item.pid}`).join('\n');
      throw new Error(`题号 ${text} 匹配到多道题，请写更完整（可加 L/Q/H 前缀）：\n${listing}`);
    }

    if (results.length === 1) {
      const [no, title] = splitProblemName(results[0].name || '');
      return { pid: String(results[0].value), label: no ? `${no}. ${title}` : results[0].name };
    }
    const listing = results.slice(0, 15).map((item) => `  ${item.name} -> ${item.value}`).join('\n');
    throw new Error(`关键字 ${text} 匹配到多道题，请用题号或更精确的关键字：\n${listing}`);
  }

  /** 首页的通知消息（.notice_modal）与公告表格。 */
  async homeInfo(): Promise<HomeInfo> {
    const html = (await this.get('/')).text;
    const notices: HomeNotice[] = [];
    const at = /<div[^>]*class="[^"]*\bnotice_modal\b[^"]*"[^>]*>/i.exec(html)?.index;
    if (at !== undefined) {
      const modal = extractBalancedDiv(html, at);
      for (const match of modal.matchAll(/id="notice-(\d+)"/gi)) {
        const index = match.index ?? 0;
        const chunk = modal.slice(Math.max(0, index - 400), index + 400);
        const text = stripTags(chunk).replace(/\s+/g, ' ').trim().slice(0, 200);
        const url = /href="([^"]+)"/i.exec(chunk)?.[1];
        notices.push({ id: match[1], text: text || `通知 #${match[1]}`, ...(url ? { url } : {}) });
      }
    }
    const articles: HomeArticle[] = [];
    const announceAt = html.search(/公告<\/h4>/i);
    if (announceAt >= 0) {
      const tbody = /<tbody[^>]*>([\s\S]*?)<\/tbody>/i.exec(html.slice(announceAt))?.[1] || '';
      for (const row of tbody.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)]
          .map((cell) => stripTags(cell[1]).replace(/\s+/g, ' ').trim());
        if (!cells[0]) {
          continue;
        }
        articles.push({
          title: cells[0],
          time: cells[1] || '',
          url: /href="([^"]+)"/i.exec(row[1])?.[1] || '',
        });
      }
    }
    return { notices, articles };
  }

  /** 首页通知的「标为已读」。 */
  async markNoticeRead(id: string): Promise<boolean> {
    const response = await this.get(`/notice/${encodeURIComponent(id)}/checked/1`);
    try {
      return Boolean(JSON.parse(response.text).success);
    } catch {
      return response.status === 200;
    }
  }

  // ---------- 聊天 ----------

  private jsonResponse(text: string, what: string): Record<string, any> {
    let data: Record<string, any>;
    try {
      data = JSON.parse(text) as Record<string, any>;
    } catch {
      throw new Error(`${what}返回异常：${text.slice(0, 160)}`);
    }
    if (data.success === false) {
      throw new Error(String(data.err?.message || data.err || `${what}失败`));
    }
    return data;
  }

  async chatInfo(): Promise<Record<string, any>> {
    return this.jsonResponse((await this.get('/chat/info')).text, '会话列表');
  }

  async chatMessages(type: string, targetId: string | number, take = 30): Promise<Record<string, any>[]> {
    const query = `type=${encodeURIComponent(type)}&target_id=${encodeURIComponent(String(targetId))}&take=${take}`;
    const data = this.jsonResponse((await this.get(`/chat/chat?${query}`)).text, '消息');
    return Array.isArray(data.chats) ? data.chats : [];
  }

  async sendChat(type: string, targetId: string | number, content: string): Promise<void> {
    const response = await this.post('/chat/chat', { form: { type, target_id: String(targetId), content } });
    this.jsonResponse(response.text, '发送消息');
  }

  // ---------- 计划 ----------

  /** date 是本地零点 Unix 秒（见 CLI 的 plan_timestamp）。 */
  async userPlan(date: number, userId: number, type = 'day'): Promise<Record<string, any> | undefined> {
    const query = `format=json&user_id=${userId}&date=${date}&type=${type}`;
    const data = this.jsonResponse((await this.get(`/user_plan?${query}`)).text, '计划');
    return data.user_plan as Record<string, any> | undefined;
  }

  async saveUserPlan(payload: Record<string, unknown>): Promise<number | undefined> {
    const data = this.jsonResponse((await this.post('/user_plan', { json: payload })).text, '保存计划');
    return data.id === undefined ? undefined : Number(data.id);
  }

  async problemTitles(ids: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const id of ids.slice(0, 40)) {
      try {
        const data = this.jsonResponse(
          (await this.get(`/api/v2/search/problems/${encodeURIComponent(id)}`)).text,
          '题目',
        );
        const result = (data.results || [])[0];
        if (result?.name) {
          out[id] = String(result.name);
        }
      } catch {
        // 单题标题取不到不影响整份计划
      }
    }
    return out;
  }

  // ---------- 复盘 ----------

  async reviewTag(userId: number, tagId: string | number): Promise<Record<string, any>> {
    const query = `format=json&user_id=${userId}&tag_id=${encodeURIComponent(String(tagId))}`;
    return this.jsonResponse((await this.get(`/review/user_tag/edit?${query}`)).text, '复盘');
  }

  async saveReview(payload: Record<string, unknown>): Promise<void> {
    const response = await this.post('/review/user_tag/edit', { form: { data: JSON.stringify(payload) } });
    this.jsonResponse(response.text, '保存复盘');
  }

  /** 站点真实动作：GET /problem/<pid>/skip（和网页链接一致；POST 会 404）。 */
  async skipProblem(pid: string): Promise<void> {
    const response = await this.http.get(`/problem/${pid}/skip`, { allowRedirects: false });
    if (response.status >= 400 || (response.status === 200 && response.text.includes('错误 - 7FA4'))) {
      throw new Error(`跳过题目 #${pid} 失败：HTTP ${response.status} ${stripTags(response.text).slice(0, 200)}`.trim());
    }
  }

  /**
   * L 教程页（不是题，是讲义/视频课）里的媒体：iframe（bilibili 等外链播放器）与
   * <video> / mp4 直链。没有就返回空数组——这类教程「啥都没有」，不用单独列出。
   */
  async lessonMedia(pid: string): Promise<LessonMedia> {
    const html = await this.problemHtml(pid);
    const iframes = [...html.matchAll(/<iframe[^>]*src="([^"]+)"/gi)]
      .map((match) => match[1])
      .filter((src) => /bilibili|player\.|video|v\.qq\.com|ixigua|youtube/i.test(src));
    const videos = [...html.matchAll(/<(?:video|source)[^>]*src="([^"]+)"/gi)].map((match) => match[1]);
    for (const match of html.matchAll(/https?:\/\/[^\s"'<>\\]+\.mp4[^\s"'<>\\]*/gi)) {
      videos.push(match[0]);
    }
    return { iframes: [...new Set(iframes)], videos: [...new Set(videos)] };
  }

  /** 题面页里的「题解 / 题解视频」等二级帮助入口。 */
  async problemHints(pid: string): Promise<ProblemHintSummary[]> {
    const html = await this.problemHtml(pid);
    const out: ProblemHintSummary[] = [];
    // 按钮就在各自的 <h2> 里，按 h2 块配对，标题去掉「二级帮助 / 显示提示」标签文字
    for (const heading of html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)) {
      const id = /id="hint_id-(\d+)"/i.exec(heading[1])?.[1];
      if (!id) {
        continue;
      }
      const title = stripTags(decodeEntities(heading[1]))
        .replace(/\s+/g, ' ')
        .split(/二级帮助|显示提示/)[0]
        .trim() || '题解';
      // 同一 hint 可能在页面里出现两次（84237 这类题有两个帮助入口），
      // 只有 id + 标题都相同才算重复，标题不同的入口都要保留
      if (out.some((item) => item.id === id && item.title === title)) {
        continue;
      }
      out.push({ id, title });
    }
    return out;
  }

  /** 站点提示内容（查看会被站点记录，调用前先让用户确认）。 */
  async problemHint(id: string): Promise<ProblemHint> {
    const response = await this.get(`/problem-hint/${id}`);
    let data: { success?: boolean; err?: string; problem_hint?: Record<string, unknown> };
    try {
      data = JSON.parse(response.text) as typeof data;
    } catch {
      throw new Error(`读取题解失败：HTTP ${response.status}`);
    }
    if (!data.success) {
      throw new Error(data.err || '读取题解失败');
    }
    const hint = data.problem_hint || {};
    return {
      id: Number(hint.id) || undefined,
      description: typeof hint.description === 'string' ? hint.description : '',
      solutionId: Number(hint.solution_id) || undefined,
      videoId: Number(hint.video_id) || undefined,
      watchTimeShow: typeof hint.watch_time_show === 'string' ? hint.watch_time_show : undefined,
    };
  }

  /** 章节号（`6.1.1` / `Q6.1.1`）→ 该章节下的题目（对应 CLI 的 `list 6.1.1`）。 */
  async listByChapter(query: string): Promise<ProblemRow[]> {
    const text = (query || '').trim();
    if (!text) {
      throw new Error('章节号为空');
    }
    const prefix = /^[A-Za-z]+/.exec(text)?.[0] || '';
    const digits = text.slice(prefix.length).replace(/^\./, '').trim();
    const results = await this.searchProblems(digits);
    const rows: ProblemRow[] = [];
    for (const item of results) {
      const [no, title] = splitProblemName(item.name || '');
      if (!no) {
        continue;
      }
      const d = noDigits(no);
      if (!(d === digits || d.startsWith(`${digits}.`))) {
        continue;
      }
      if (prefix && no.replace(/[^A-Za-z]/g, '').toUpperCase() !== prefix.toUpperCase()) {
        continue;
      }
      rows.push({ pid: String(item.value), label: item.name || `${no}. ${title}`, no, title });
    }
    rows.sort((a, b) => {
      const left = noSortKey(a.no);
      const right = noSortKey(b.no);
      for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const x = left[i] ?? -1;
        const y = right[i] ?? -1;
        if (x !== y) {
          return x - y;
        }
      }
      return 0;
    });
    return rows;
  }

  /** 任意列表页（`/problems/exercises`、`/problems/tag/1060506`）→ 题目列表。 */
  async listByPath(pathname: string): Promise<ProblemRow[]> {
    const path = (pathname || '').trim() || '/problems/exercises';
    const response = await this.get(path);
    if (response.status === 404 || response.text.includes('错误 - 7FA4')) {
      throw new Error(`${path} 无法访问（HTTP ${response.status}），请确认已登录`);
    }
    return parseProblemRows(response.text);
  }

  /** 只有题目 ID 时，用标题反查出题号（列表页拿到的标签里才有题号）。 */
  async problemNo(pid: string, title: string): Promise<string> {
    const keyword = (title || '').trim();
    if (!keyword) {
      return '';
    }
    try {
      const results = await this.searchProblems(keyword);
      for (const item of results) {
        if (String(item.value) === String(pid)) {
          return splitProblemName(item.name || '')[0];
        }
      }
    } catch {
      // 反查失败不影响拉题
    }
    return '';
  }

  async submissions(params: Record<string, string | number>, page = 1): Promise<SubmissionItem[]> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== '' && value !== undefined && value !== null) {
        query.set(key, String(value));
      }
    }
    query.set('page', String(page));
    const response = await this.get('/submissions?' + query.toString());
    return extractJsonArray(response.text, 'itemList') as SubmissionItem[];
  }

  async submissionItem(sid: string): Promise<SubmissionItem | undefined> {
    const response = await this.get(`/submissions/?id=${encodeURIComponent(sid)}`);
    const items = extractJsonArray(response.text, 'itemList') as SubmissionItem[];
    return items.find((item) => String(item.info?.submissionId) === String(sid));
  }

  /**
   * 提交详情页（/submission/<id>）里的结构化数据：信息、评测子任务、代码。
   *
   * 注意：站点对自己「未通过」题目的提交会先给一张「二级帮助」提示页，只有带
   * `confirm=1` 才真正进详情——而带 confirm=1 就等于替用户点了二级帮助，站点会
   * 记下查看时间、可能影响评级。所以默认**不带** confirm，先看站点给的是什么页：
   * 是提示页就返回 needConfirm，由调用方问过用户再带 confirm 重取。
   */
  async submissionDetail(sid: string, confirm = false): Promise<SubmissionDetailProbe | undefined> {
    const response = await this.get(`/submission/${encodeURIComponent(sid)}${confirm ? '?confirm=1' : ''}`);
    if (response.status !== 200) {
      return undefined;
    }
    const html = response.text;
    // roughData 里混着 JS 表达式（displayConfig、code: false ? ...），整块不是合法 JSON，
    // 所以按字段分别配对括号取 JSON。
    const info = extractJson(html, 'info: {', '{') as SubmissionInfo | null;
    if (!info) {
      // 拿不到详情数据：可能是「二级/三级帮助」提示页，也可能是权限不足的错误页。
      // 只要不是明确的错误页，都交给用户决定（绝不自动带 confirm=1）。
      if (html.includes('错误 - 7FA4')) {
        return undefined;
      }
      // 提示页结构：<div class="header">继续访问该页面将记为二级/三级帮助。</div>
      //            <p>未通过题目前查看自己的评测结果 / 他人答案将获得较低的评级…</p>
      const headerHtml = /<div class="header"[^>]*>([\s\S]*?)<\/div>/i.exec(html)?.[1] || '';
      const bodyHtml = /<div class="ui negative icon message"[\s\S]*?<p>([\s\S]*?)<\/p>/i.exec(html)?.[1] || '';
      const header = stripTags(headerHtml);
      const level = /(二级|三级)帮助/.exec(header)?.[0];
      const notice = [header, stripTags(bodyHtml)].filter(Boolean).join(' ');
      return { needConfirm: true, hintLevel: level || undefined, hintNotice: notice || undefined };
    }
    const result = extractJson(html, 'result: {', '{') as SubmissionResult | null;
    const detailResult = extractJson(html, 'detailResult: {', '{') as SubmissionDetail['detailResult'];
    return {
      needConfirm: false,
      detail: {
        info,
        result: result || {},
        detailResult: detailResult || undefined,
        code: extractJsString(html, 'unformattedCode') || undefined,
      },
    };
  }

  /**
   * 提交代码。同样默认不带 confirm=1；如果站点先给「二级帮助」提示页，
   * 抛出 HINT_CONFIRM_REQUIRED，让调用方问过用户再带 confirm 重取。
   */
  async submissionCode(sid: string, confirm = false): Promise<string> {
    const response = await this.get(`/submission/${encodeURIComponent(sid)}${confirm ? '?confirm=1' : ''}`);
    const code = extractJsString(response.text, 'unformattedCode');
    if (code === null) {
      if (response.text.includes('错误 - 7FA4')) {
        throw new Error(`代码页返回错误：${bodyMessage(response.text) || '他人提交或权限不足'}`);
      }
      if (!confirm && /confirm=1/i.test(response.text)) {
        throw new Error(HINT_CONFIRM_REQUIRED);
      }
      throw new Error('取不到代码（他人提交 / 比赛内提交 / 纸面题答案图）');
    }
    return code;
  }

  async submissionAction(sid: string, action: 'revoke' | 'deleted' | 'rejudge'): Promise<HttpResponse> {
    return this.http.request('POST', `${this.base}/submission/${sid}/${action}`, {
      allowRedirects: false,
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
  }

  async latestSubmissionId(submitter: string): Promise<number> {
    const items = await this.submissions({ submitter });
    const ids = items.map((item) => Number(item.info?.submissionId || 0));
    return ids.length ? Math.max(...ids) : 0;
  }

  async currentUserId(): Promise<number> {
    const html = (await this.get('/')).text;
    const match = /\/user_plans\/(\d+)/.exec(html);
    if (!match) {
      throw new Error('没能从首页取到用户 ID（请确认已登录）');
    }
    return Number(match[1]);
  }

  async currentSubmitter(): Promise<string> {
    const uid = await this.currentUserId();
    const html = (await this.get(`/user/${uid}`)).text;
    const match = /<title>\s*(\d+)\s*-\s*用户/.exec(html) || /\b(20\d{8})\b/.exec(html);
    if (!match) {
      throw new Error('没能取到学号，可在设置里手动填写提交者');
    }
    return match[1];
  }

  // ---------- 外站题（7FA4 代理） ----------
  async vjudgeSubmit(pid: string, language: string, code: string): Promise<string> {
    const response = await this.post('/vjudge/submit', {
      form: { problem_id: pid, code, language },
    });
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(response.text);
    } catch {
      throw new Error(`vjudge 提交返回异常（HTTP ${response.status}）：${response.text.slice(0, 200)}`);
    }
    if (!data.success) {
      throw new Error(`vjudge 提交失败：${String(data.err || JSON.stringify(data))}`);
    }
    return String(data.task_id);
  }

  async vjudgeTask(taskId: string): Promise<Record<string, unknown>> {
    const response = await this.get(`/vjudge/task/${taskId}`);
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(response.text);
    } catch {
      throw new Error(`任务查询返回异常（HTTP ${response.status}）`);
    }
    if (!data.success) {
      throw new Error(`任务查询失败：${String(data.err || JSON.stringify(data))}`);
    }
    return (data.task || {}) as Record<string, unknown>;
  }

  async vjudgeCaptcha(taskId: string, text: string): Promise<Record<string, unknown>> {
    const response = await this.post(`/vjudge/task/${taskId}/submit-captcha`, { form: { captcha: text } });
    try {
      return JSON.parse(response.text);
    } catch {
      return { success: false, err: `HTTP ${response.status}` };
    }
  }

  /** 把 vjudge 的 AC 记录同步到 7FA4（/foreign_oj 接口）。 */
  async pushRecord(payload: Record<string, unknown>): Promise<string> {
    const response = await this.http.request('POST', '/foreign_oj', { json: payload });
    let data: Record<string, unknown> | null = null;
    try {
      data = JSON.parse(response.text);
    } catch {
      data = null;
    }
    if (data && data.success) {
      return String(data.info || 'OK');
    }
    throw new Error(`7FA4 拒绝（HTTP ${response.status}）：${String(data?.err ?? response.text.slice(0, 200))}`);
  }
}

// ---------------------------------------------------------------- vjudge 题面

function vjudgeKey(oj: string, prob: string): string {
  return `${VJ_OJ_NAMES[(oj || '').toLowerCase()] || oj}-${prob}`;
}

export function vjudgeUrl(oj: string, prob: string): string {
  return `${VJ_BASE}/problem/${encodeURIComponent(vjudgeKey(oj, prob))}`;
}

const VJ_SECTION_NAMES: Record<string, string> = {
  background: '题目背景', description: '题目描述', input: '输入格式',
  output: '输出格式', hint: '提示', note: '提示', notes: '提示',
  interaction: '交互', samples: '样例',
};

/**
 * 从页面里抠出 JSON。
 * vjudge 不同版本把数据放在 <textarea name="dataJson">、<textarea id="data-json-container">
 * 或 class 里，之前只按单一属性匹配，属性顺序一变就全空 → 题面直接取不到。
 */
function vjudgeJsonTextarea(html: string, name?: string, cls?: string): Record<string, unknown> | null {
  const trimmed = html.trim();
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      // 不是裸 JSON，继续按 HTML 处理
    }
  }
  const blocks: Array<{ open: string; body: string }> = [];
  const re = /<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    blocks.push({ open: match[1], body: match[2] });
  }
  const wantName = name ? new RegExp(`(?:name|id)\\s*=\\s*["']?${name}`, 'i') : undefined;
  const wantCls = cls ? new RegExp(`(?:class|id)\\s*=\\s*["'][^"']*${cls}`, 'i') : undefined;
  const ordered = [
    ...blocks.filter((block) => (wantName && wantName.test(block.open)) || (wantCls && wantCls.test(block.open))),
    ...blocks.filter((block) => !((wantName && wantName.test(block.open)) || (wantCls && wantCls.test(block.open)))),
  ];
  for (const block of ordered) {
    try {
      const data = JSON.parse(decodeEntities(block.body));
      if (data && typeof data === 'object') {
        return data as Record<string, unknown>;
      }
    } catch {
      // 不是 JSON 的 textarea（比如普通文本域）跳过
    }
  }
  return null;
}

export interface ProblemHintSummary {
  id: string;
  title: string;
}

/** L 教程页里能直接播放的媒体。 */
export interface LessonMedia {
  /** 外链播放器（bilibili 等），适合 iframe 直嵌 */
  iframes: string[];
  /** <video>/<source>/mp4 直链 */
  videos: string[];
}

/** 教程的题号以 L 开头（L7.2.1.1 这种），不是题，别混进题目列表。 */
export function isLessonNo(no?: string): boolean {
  return /^L/i.test(String(no || ''));
}

export function lessonHasMedia(media: LessonMedia | undefined): boolean {
  return Boolean(media && (media.iframes.length || media.videos.length));
}

export interface ProblemHint {
  id?: number;
  description?: string;
  solutionId?: number;
  videoId?: number;
  watchTimeShow?: string;
}

export interface LeaveSeatRecord {
  id: number;
  user_id?: number;
  leave_type?: string;
  info?: string;
  start_time?: number;
  end_time?: number;
}

export interface ProblemRow {
  pid: string;
  /** 列表里的原始文字，通常形如 `Q6.1.1. 题目名` */
  label: string;
  no: string;
  title: string;
  rank?: string;
  judgeStatus?: string;
  deadline?: string;
}

/** 站点 /self/script.js 里的 rankIcon / rankColor 对应关系。 */
const RANK_LABELS: Record<string, string> = {
  rocket: 'S', plane: 'A+', train: 'A', car: 'B+', motorcycle: 'B', bicycle: 'C+', 'street view': 'C',
  'pencil alternate': '已提交', edit: '已重交', minus: '未通过', question: '未提交', lock: '无权限',
  'hourglass half': '待开放', coffee: '已跳过', 'thumbs down': '已禁用',
};

const JUDGE_LABELS: Record<string, string> = {
  accepted: 'AC', 'partially correct': 'PC', 'wrong answer': 'WA', 'runtime error': 'RE',
  'time limit exceeded': 'TLE', 'memory limit exceeded': 'MLE', 'compile error': 'CE',
  'system error': 'SE', skipped: 'SKIP', waiting: '等待', running: '评测中',
};

/** 解析练习列表（/problems/exercises → /problems/tag/<id>）里的整行：
 *  列顺序为 评价 | 状态 | 编号 | 名称 | 期限，题号在独立的 <b> 里，链接文字只有标题。 */
export function parseProblemRows(html: string): ProblemRow[] {
  const rows: ProblemRow[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/<tr[^>]*>[\s\S]*?<\/tr>/gi)) {
    const cells = [...match[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => cell[1]);
    const linkIndex = cells.findIndex((cell) => /href="\/problem\/\d+"/i.test(cell));
    if (linkIndex < 0) {
      continue;
    }
    const link = /href="\/problem\/(\d+)"[^>]*>([\s\S]*?)<\/a>/i.exec(cells[linkIndex]);
    if (!link) {
      continue;
    }
    const pid = link[1];
    const title = stripTags(decodeEntities(link[2])).replace(/\s+/g, ' ').trim();
    if (!pid || pid === '0' || !title || seen.has(pid)) {
      continue;
    }
    seen.add(pid);

    const rankCell = cells[Math.max(0, linkIndex - 3)] || '';
    const judgeCell = cells[Math.max(0, linkIndex - 2)] || '';
    const noCell = cells[Math.max(0, linkIndex - 1)] || '';
    const icon = /<i[^>]*class="([^"]+?) icon"/i.exec(rankCell)?.[1]?.trim().toLowerCase() || '';
    const judge = /class="status ([^"]+)"/i.exec(judgeCell)?.[1]?.trim().toLowerCase() || '';
    const no = stripTags(decodeEntities(/<b>([\s\S]*?)<\/b>/i.exec(noCell)?.[1] || '')).trim();

    rows.push({
      pid,
      title,
      no,
      label: no ? `${no}. ${title}` : title,
      rank: RANK_LABELS[icon] || icon || undefined,
      judgeStatus: JUDGE_LABELS[judge] || judge || undefined,
      deadline: stripTags(decodeEntities(cells[linkIndex + 1] || '')).trim() || undefined,
    });
  }
  return rows;
}

export interface VjudgeStatement {
  markdown: string;
  samples: Record<string, string>;
  url: string;
  io: IoInfo;
}

/** 单次请求用完即释放连接池（vjudge 每次都用 Cookie 头，不需要保持会话）。 */
async function vjudgeGet(url: string, headers: Record<string, string>): Promise<HttpResponse> {
  const http = new HttpClient(VJ_BASE, new CookieJar(), 25000);
  try {
    return await http.get(url, { headers });
  } finally {
    http.dispose();
  }
}

/** 从 vjudge 取题面（需要登录 Cookie）。 */
export async function fetchVjudgeProblem(oj: string, prob: string, cookie?: string): Promise<VjudgeStatement> {
  const key = vjudgeKey(oj, prob);
  const url = vjudgeUrl(oj, prob);
  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Referer': url,
    'Origin': VJ_BASE,
  };
  if (cookie) {
    headers.Cookie = cookie.trim();
  }

  const page = await vjudgeGet(url, headers);
  if (page.status === 404) {
    throw new Error(`vjudge 上没有这道题：${key}`);
  }
  // vjudge 现在要求登录才能看题面：匿名访问会被 303 到 /?login=1
  if (/[?&]login=1/.test(page.url || '')) {
    throw new Error(`vjudge 要求登录：请从浏览器复制 JSESSIONID，执行「7FA4: 设置 vjudge Cookie」后重试（HTTP ${page.status}）`);
  }
  const info = vjudgeJsonTextarea(page.text, 'dataJson');
  if (!info) {
    if (!/dataJson|data-json|descBriefs/.test(page.text)) {
      throw new Error(`vjudge 返回的不是题目页（HTTP ${page.status}，${page.text.length} 字符）：Cookie 可能失效或该题需要登录`);
    }
    throw new Error(`vjudge 页面里的题目数据解析失败（HTTP ${page.status}，${page.text.length} 字符），请把这条信息发给我`);
  }
  if (info.hasStatementAccess === false) {
    throw new Error('当前 vjudge 账号无权查看这道题的题面');
  }
  const briefs = (info.descBriefs as Array<Record<string, unknown>>) || [];
  const usable = briefs.filter((brief) => brief.publicVisible !== false && brief.key);
  usable.sort((a, b) => {
    const score = (brief: Record<string, unknown>) => [
      String(brief.lang || '').toLowerCase().startsWith('zh') ? 0 : 1,
      brief.official ? 0 : 1,
      -Number(brief.version || 0),
    ];
    const left = score(a);
    const right = score(b);
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) {
        return left[i] - right[i];
      }
    }
    return 0;
  });
  const brief = usable[0];
  if (!brief) {
    throw new Error('vjudge 上没有可用的题面版本（可能是爬取失败）');
  }

  const detail = await vjudgeGet(`${VJ_BASE}/problem/description/${String(brief.key)}`, headers);
  const doc = vjudgeJsonTextarea(detail.text, undefined, 'data-json-container');
  if (!doc) {
    throw new Error(`vjudge 题面接口没返回数据（HTTP ${detail.status}）`);
  }

  const parts: string[] = [];
  const samples: Record<string, string> = {};
  let sampleNo = 0;
  for (const section of (doc.sections as Array<Record<string, unknown>>) || []) {
    const title = String(section.title || '').trim();
    const value = (section.value || {}) as Record<string, unknown>;
    const content = String(value.content || '');
    const format = String(value.format || 'MD').toUpperCase();
    const low = title.toLowerCase();

    if (low.startsWith('sample')) {
      sampleNo += 1;
      const pres = [...content.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)]
        .map((match) => decodeEntities(match[1]).replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, ''));
      if (pres.length >= 2) {
        samples[`${sampleNo}:输入`] = pres[0] + '\n';
        samples[`${sampleNo}:输出`] = pres[1] + '\n';
      }
      parts.push(`## 样例 ${sampleNo}\n\n${pres.map((p) => '```\n' + p + '\n```').join('\n\n')}`);
      continue;
    }

    const body = format === 'MD' ? content : htmlToText(content);
    const name = VJ_SECTION_NAMES[low] || title;
    if (name && body.trim()) {
      parts.push(`## ${name}\n\n${body.trim()}`);
    }
  }
  const markdown = parts.join('\n\n').trim();
  if (!markdown) {
    throw new Error('vjudge 题面是空的');
  }
  return { markdown, samples, url, io: detectIo(markdown) };
}

export function foreignOf(meta: ProblemMeta): [string, string] | null {
  return parseForeign(meta.foreign);
}

/** 除了 vjudge，7FA4 还会挂「信友队 xyd#…」和本站自己的外站指针，这些不能用 vjudge 链接/题面。 */
const NON_VJUDGE_OJS = new Set(['xyd', '7fa4', 'jx', 'in', 'hydro', 'local']);
export function isVjudgeForeign(foreign?: string): boolean {
  const parsed = parseForeign(foreign || '');
  return Boolean(parsed && !NON_VJUDGE_OJS.has(parsed[0]));
}

export function isProblemToken(token: string): boolean {
  return isProblemNo(token) || /^\d+$/.test(token.trim());
}

export function samplesFromMarkdown(markdown: string): Record<string, string> {
  return parseSamples(markdown);
}
