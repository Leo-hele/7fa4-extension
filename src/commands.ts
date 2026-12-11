import { spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ERRORS, HINT_CONFIRM_REQUIRED, ProblemMeta, SevenFa4Client, SubmissionDetailProbe, fetchVjudgeProblem,
  foreignOf, isVjudgeForeign, parseProblemRows, resultState, vjudgeUrl,
} from './api';
import { DEFAULT_TEMPLATE } from './constants';
import { SecretLike, settings, templateCandidates, VJ_COOKIE_KEY, XYD_COOKIE_KEY, XYD_TOKEN_KEY, XYD_USER_KEY } from './config';
import { CookieJar, HttpClient } from './http';
import { SampleCaseResult, setSampleRun } from './sampleResults';
import {
  CPP_EXTS, ProblemWorkspace, firstDiffLine, normalizeOutput, readTextAny, writeText,
} from './local';
import { SessionManager } from './session';
import { connectSftpGo, SftpGoClient, sftpgoHosts } from './sftpgo';
import { resolveSftpGoAuth, sftpgoSecretKey } from './uploadAuth';
import { detectIo, htmlToText, isSpecialJudge, parseSamples, sanitizeName, splitProblemName, stripTags } from './statement';
import { StatementPanel } from './statementPanel';
import { openLessonPanel } from './lessonPanel';
import { openSubmissionPanel } from './submissionPanel';
import { checkForUpdate } from './update';
import { openUserPage } from './userPagePanel';
import { fetchXydProblem, xydLogin, xydProblemId } from './xyd';
import { ProblemRef, ProblemsProvider, SubmissionFilter, SubmissionsProvider, hasFilter } from './views';
import { activeFileUri } from './ui';
import { unzipTo } from './zip';

export interface CommandDeps {
  context: vscode.ExtensionContext;
  session: SessionManager;
  workspace: ProblemWorkspace;
  problems: ProblemsProvider;
  submissions: SubmissionsProvider;
  output: vscode.OutputChannel;
  /** SecretStorage（Linux 无 keyring 时自动降级到 globalState） */
  secrets: SecretLike;
}

interface PracticeTimerState {
  endAt: number;
  label: string;
  bar: vscode.StatusBarItem;
  handle: ReturnType<typeof setInterval>;
}

let practiceTimer: PracticeTimerState | undefined;

function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** 停止当前模板练习计时。 */
export function stopPracticeTimer(notify = false): void {
  if (!practiceTimer) {
    return;
  }
  clearInterval(practiceTimer.handle);
  practiceTimer.bar.dispose();
  practiceTimer = undefined;
  if (notify) {
    vscode.window.showInformationMessage('模板练习计时已结束');
  }
}

/** 开始/重置模板练习计时：状态栏实时倒计时，到点提示。 */
function startPracticeTimer(label: string, minutes: number): void {
  stopPracticeTimer();
  const endAt = Date.now() + Math.max(1, minutes) * 60_000;
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 88);
  bar.command = 'sevenfa4.practiceTimer';
  bar.tooltip = `模板练习：${label}（点击查看/结束计时）`;
  bar.show();
  const state: PracticeTimerState = { endAt, label, bar, handle: 0 as unknown as ReturnType<typeof setInterval> };
  practiceTimer = state;
  const tick = () => {
    if (practiceTimer !== state) {
      return;
    }
    const left = state.endAt - Date.now();
    if (left <= 0) {
      stopPracticeTimer();
      vscode.window.showWarningMessage(`模板练习时间到：${state.label}`);
      return;
    }
    bar.text = `$(stopwatch) 练习 ${formatClock(left)}`;
  };
  tick();
  state.handle = setInterval(tick, 1000);
}

/** 点击状态栏倒计时：显示剩余时间或结束计时。 */
export async function cmdPracticeTimer(): Promise<void> {
  if (!practiceTimer) {
    vscode.window.showInformationMessage('当前没有进行中的模板练习计时');
    return;
  }
  const left = formatClock(practiceTimer.endAt - Date.now());
  const choice = await vscode.window.showInformationMessage(
    `模板练习「${practiceTimer.label}」剩余 ${left}`,
    { modal: true },
    '继续练习',
    '结束计时',
  );
  if (choice === '结束计时') {
    stopPracticeTimer();
  }
}

/** 视图右键/内联按钮传进来的是树节点（`{kind:'problem', ref}`），命令参数统一成 ProblemRef。 */
export function asProblemRef(arg: unknown): ProblemRef | undefined {
  if (!arg || typeof arg !== 'object') {
    return undefined;
  }
  const value = arg as Record<string, unknown>;
  if (typeof value.pid === 'string' && typeof value.token === 'string') {
    return arg as ProblemRef;
  }
  const ref = value.ref as ProblemRef | undefined;
  return ref && typeof ref.pid === 'string' ? ref : undefined;
}

/** 提交记录节点 `{kind:'submission', sid}` 或纯编号。 */
function asSubmissionId(arg: unknown): string | undefined {
  if (typeof arg === 'string' && arg.trim()) {
    const match = /id=(\d+)/.exec(arg);
    return match ? match[1] : arg.trim();
  }
  if (arg && typeof arg === 'object') {
    const sid = (arg as Record<string, unknown>).sid;
    if (typeof sid === 'string' && sid) {
      const match = /id=(\d+)/.exec(sid);
      return match ? match[1] : sid;
    }
  }
  return undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 本地跑样例的时限：优先用题目 meta.json 里的 `time`（题面写的 "1000 ms" / "1 s"），
 * 没有才退回设置 sevenfa4.timeLimit（秒）。这样站点 1s 的题本地就是 1s 判 TLE。
 */
function timeLimitMsOf(meta: { time?: unknown } | undefined, fallbackSec: number): number {
  const text = String(meta?.time ?? '').trim();
  const match = /(\d+(?:\.\d+)?)\s*(ms|s|毫秒|秒)?/i.exec(text);
  if (match) {
    const value = Number(match[1]);
    const unit = (match[2] || '').toLowerCase();
    if (Number.isFinite(value) && value > 0) {
      return unit === 's' || unit === '秒' ? Math.round(value * 1000) : Math.round(value);
    }
  }
  return Math.max(1, Number(fallbackSec) || 5) * 1000;
}

function fmtLimit(ms: number): string {
  return ms >= 1000 ? `${Number((ms / 1000).toFixed(2))}s` : `${ms}ms`;
}

/** vjudge Cookie：没有就返回空串（千万别在这里递归，之前会把扩展主机内存吃光）。 */
async function vjudgeCookieOf(deps: CommandDeps): Promise<string> {
  try {
    return (await deps.secrets.get(VJ_COOKIE_KEY)) || '';
  } catch {
    return '';
  }
}

/** 把从浏览器里复制的一大段（可能带换行/表头）压成一行 cookie。 */
function normalizeCookieInput(text: string): string {
  return text
    .replace(/\r?\n/g, ' ')
    .replace(/^\s*cookie\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function cmdSetVjudgeCookie(deps: CommandDeps): Promise<void> {
  // 单行输入框贴不了带换行的整段 Cookie，先给「从剪贴板读取」
  let clip = '';
  try {
    clip = normalizeCookieInput(await vscode.env.clipboard.readText());
  } catch {
    clip = '';
  }
  const mode = await vscode.window.showQuickPick(
    [
      ...(clip ? [{ label: '$(clippy) 从剪贴板读取', description: clip.length > 90 ? `${clip.slice(0, 90)}…` : clip, id: 'clip' }] : []),
      { label: '$(keyboard) 手动输入', id: 'input' },
      { label: '$(trash) 清除已保存的 Cookie', id: 'clear' },
    ],
    { placeHolder: 'vjudge Cookie 怎么给？', ignoreFocusOut: true },
  );
  if (!mode) {
    return;
  }
  if (mode.id === 'clear') {
    await deps.secrets.delete(VJ_COOKIE_KEY);
    log(deps, '[vjudge] Cookie 已清除');
    vscode.window.showInformationMessage('vjudge Cookie 已清除');
    return;
  }
  let value = mode.id === 'clip' ? clip : undefined;
  if (value === undefined) {
    value = await vscode.window.showInputBox({
      prompt: 'vjudge Cookie（JSESSIONID=...，留空清除）',
      ignoreFocusOut: true,
    });
    if (value === undefined) {
      return;
    }
    value = normalizeCookieInput(value);
  }
  if (value.trim()) {
    await deps.secrets.store(VJ_COOKIE_KEY, value.trim());
    log(deps, '[vjudge] Cookie 已保存');
    vscode.window.showInformationMessage('vjudge Cookie 已保存');
  } else {
    await deps.secrets.delete(VJ_COOKIE_KEY);
    log(deps, '[vjudge] Cookie 已清除');
    vscode.window.showInformationMessage('vjudge Cookie 已清除');
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function log(deps: CommandDeps, line: string): void {
  deps.output.appendLine(line);
}

function activeFile(): string | undefined {
  // activeFileUri() 在 webview 抢焦点时退回最近打开的本地文件
  const uri = activeFileUri();
  if (!uri || uri.scheme !== 'file') {
    return undefined;
  }
  return CPP_EXTS.includes(path.extname(uri.fsPath).toLowerCase()) ? uri.fsPath : undefined;
}

function isCpp(file: string): boolean {
  return CPP_EXTS.includes(path.extname(file).toLowerCase());
}

async function askToken(placeholder = '题目 ID / 题号（如 6.4.6.1、Q6.4.6.1）/ 标题关键字'): Promise<string | undefined> {
  return vscode.window.showInputBox({ prompt: '题目', placeHolder: placeholder, ignoreFocusOut: true });
}

/** 题目参数：显式给的 > 当前文件所在题目目录的 meta.json > 让用户输入。 */
async function tokenFor(deps: CommandDeps, file?: string): Promise<string | undefined> {
  const fromFile = file ? deps.workspace.readMeta(path.dirname(file)) : undefined;
  if (fromFile?.id) {
    return String(fromFile.id);
  }
  return askToken();
}

interface Prepared {
  pid: string;
  label: string;
  meta: ProblemMeta;
  rank?: string;
  judgeStatus?: string;
  deadline?: string;
}

async function prepare(deps: CommandDeps, client: SevenFa4Client, token: string): Promise<Prepared> {
  if (/^\d+$/.test(token.trim())) {
    const meta = await client.problemMeta(token.trim());
    return { pid: token.trim(), label: meta.title, meta };
  }
  const { pid, label } = await client.resolveProblem(token);
  const meta = await client.problemMeta(pid);
  return { pid, label, meta };
}

function urlOfImage(src: string, base: string): string | undefined {
  const trimmed = src.trim();
  if (!trimmed || trimmed.startsWith('data:')) {
    return undefined;
  }
  if (trimmed.startsWith('//')) {
    return 'https:' + trimmed;
  }
  if (/^https?:\/\//.test(trimmed)) {
    return trimmed;
  }
  const fixed = trimmed.startsWith('/../') ? trimmed.slice(4) : trimmed;
  return fixed.startsWith('/') ? base + fixed : `${base}/${fixed.replace(/^\.\//, '')}`;
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);

/** 把题面里的图片下载到 images/，markdown 改成本地相对路径。 */
async function downloadImages(client: SevenFa4Client, markdown: string, folder: string, referer?: string): Promise<{ markdown: string; saved: string[] }> {
  if (!markdown) {
    return { markdown, saved: [] };
  }
  const cache = new Map<string, string | null>();
  const saved: string[] = [];
  // 外站图片用独立客户端：不把 7FA4 的 Cookie 带给别人
  const external = new HttpClient(client.base, new CookieJar(), 25000);
  let index = 0;

  const grab = async (url: string): Promise<string | null> => {
    if (cache.has(url)) {
      return cache.get(url) ?? null;
    }
    let data: Buffer | undefined;
    try {
      if (url.startsWith(client.base)) {
        const response = await client.http.get(url);
        data = response.status === 200 ? response.body : undefined;
      } else {
        const response = await external.get(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36',
            Referer: referer || client.base + '/',
          },
        });
        data = response.status === 200 ? response.body : undefined;
      }
    } catch {
      data = undefined;
    }
    if (!data || !data.length) {
      cache.set(url, null);
      return null;
    }
    let ext = path.extname(url.split('?')[0].split('#')[0]).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) {
      ext = '.png';
    }
    index += 1;
    const name = `img${index}${ext}`;
    fs.mkdirSync(path.join(folder, 'images'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'images', name), data);
    const rel = `images/${name}`;
    cache.set(url, rel);
    saved.push(rel);
    return rel;
  };

  try {
    let out = await replaceAsync(markdown, /<img[^>]*\bsrc="([^"]+)"[^>]*>/gi, async (whole, src: string) => {
      const url = urlOfImage(src, client.base);
      if (!url) {
        return whole;
      }
      const local = await grab(url);
      return local ? `![图片](${local})` : whole;
    });
    out = await replaceAsync(out, /!\[([^\]]*)\]\(([^)\s]+)\)/g, async (whole, alt: string, src: string) => {
      const url = urlOfImage(src, client.base);
      if (!url) {
        return whole;
      }
      const local = await grab(url);
      return local ? `![${alt}](${local})` : whole;
    });
    return { markdown: out, saved };
  } finally {
    external.dispose();
  }
}

async function replaceAsync(text: string, re: RegExp, replacer: (...args: string[]) => Promise<string>): Promise<string> {
  const parts: Array<string | Promise<string>> = [];
  let last = 0;
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    parts.push(text.slice(last, match.index));
    parts.push(replacer(...(match as unknown as string[])));
    last = match.index + match[0].length;
  }
  parts.push(text.slice(last));
  const resolved = await Promise.all(parts);
  return resolved.join('');
}

// ---------------------------------------------------------------- 登录

export async function cmdLogin(deps: CommandDeps): Promise<void> {
  const username = await vscode.window.showInputBox({ prompt: '7FA4 用户名（学号）', ignoreFocusOut: true });
  if (!username) {
    return;
  }
  const password = await vscode.window.showInputBox({ prompt: '密码', password: true, ignoreFocusOut: true });
  if (password === undefined) {
    return;
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '正在登录 7FA4…' },
      async () => deps.session.login(username.trim(), password),
    );
    const client = deps.session.current;
    // 登录接口已经成功就按成功处理：首页没带 /logout 标记不代表会话无效
    await saveSeatPassword(deps, password);
    log(deps, `[登录] ${username} @ ${client?.base} -> 成功`);
    vscode.window.showInformationMessage(`已登录 7FA4：${username}`);
    await deps.problems.loadOnline();
    await deps.submissions.reload();
  } catch (error) {
    vscode.window.showErrorMessage(messageOf(error));
  }
}

export async function cmdLoginWithCookie(deps: CommandDeps): Promise<void> {
  let text = '';
  try {
    // 输入框是单行的，长 Cookie 粘进去会被截断，优先用剪贴板/文件
    let clipboard = '';
    try {
      clipboard = await Promise.resolve(vscode.env.clipboard.readText());
    } catch {
      clipboard = '';
    }
    const looksCookie = /(?:^|[;\s\n])(connect\.sid|login|JSESSIONID)=/.test(clipboard || '');
    const picked = await vscode.window.showQuickPick([
      ...(looksCookie
        ? [{ label: '$(clippy) 使用剪贴板里的 Cookie', description: `${clipboard.trim().slice(0, 48)}…`, id: 'clipboard' }]
        : []),
      { label: '$(file) 从文件读取（.txt / .yaml / .json）', description: '浏览器「下载当前凭证」得到的文件', id: 'file' },
      { label: '$(edit) 手动输入', description: '形如 login=...; connect.sid=...', id: 'manual' },
    ], { placeHolder: 'Cookie 从哪来？', ignoreFocusOut: true });
    if (!picked) {
      return;
    }
    if (picked.id === 'clipboard') {
      text = clipboard;
    } else if (picked.id === 'file') {
      const file = await vscode.window.showOpenDialog({
        canSelectMany: false,
        openLabel: '选择 Cookie 文件',
        filters: { Cookie: ['txt', 'yaml', 'yml', 'json'], 所有文件: ['*'] },
      });
      if (!file?.length) {
        return;
      }
      text = readTextAny(file[0].fsPath);
    } else {
      text = (await vscode.window.showInputBox({
        prompt: '粘贴浏览器里的 Cookie（login=...; connect.sid=...）',
        ignoreFocusOut: true,
      })) || '';
    }
  } catch (error) {
    vscode.window.showErrorMessage(messageOf(error));
    return;
  }
  if (!text.trim()) {
    return;
  }
  try {
    const result = await deps.session.loginWithCookie(text);
    if (result.ok) {
      vscode.window.showInformationMessage(`7FA4：${result.message}`);
      await deps.problems.loadOnline();
      await deps.submissions.reload();
    } else {
      vscode.window.showErrorMessage(result.message);
    }
  } catch (error) {
    vscode.window.showErrorMessage(messageOf(error));
  }
}

export async function cmdLogout(deps: CommandDeps): Promise<void> {
  const answer = await vscode.window.showWarningMessage('确定退出 7FA4 登录吗？', { modal: true }, '退出');
  if (answer !== '退出') {
    return;
  }
  await deps.session.logout();
  deps.problems.clear();
  deps.submissions.clear();
  await deps.context.workspaceState.update('sevenfa4.submissionFilter', {});
  vscode.window.showInformationMessage('已清除本地会话');
}

export async function cmdWhoami(deps: CommandDeps): Promise<void> {
  try {
    const detected = await deps.session.whoami();
    const client = deps.session.current;
    const jar = client?.jar.names() || [];
    const username = client?.username || await deps.session.storedUsername();
    // 首页判定不可靠：有会话 cookie / 记得用户名就当已登录，别把好会话报成「请先登录」
    const logged = detected || Boolean(username) || jar.length > 0;
    log(deps, `[站点] ${client?.base}`);
    log(deps, `[状态] ${logged ? '已登录' : '未登录'}${username ? `（${username}）` : ''}`);
    log(deps, `[会话] ${jar.map((name) => `${name}(${client?.jar.get(name)?.length || 0})`).join(', ') || '（空）'}`);
    if (logged) {
      vscode.window.showInformationMessage(`7FA4 已登录：${username || '当前账号'}（${client?.base}）`);
      await deps.problems.loadOnline();
    } else {
      vscode.window.showWarningMessage('7FA4 未登录，请先登录。');
    }
  } catch (error) {
    vscode.window.showErrorMessage(messageOf(error));
  }
}

// ---------------------------------------------------------------- 题目

export async function cmdSearchProblem(deps: CommandDeps): Promise<void> {
  const token = await askToken();
  if (!token) {
    return;
  }
  try {
    const client = await deps.session.connect();
    // 关键词给一组结果让用户输入时就能过滤，纯数字直接当题目 ID
    const rows = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `搜索「${token}」`, cancellable: false },
      async () => {
        if (/^\d+$/.test(token.trim())) {
          return [{ pid: token.trim(), label: `题目 #${token.trim()}`, no: '', title: '' }];
        }
        const results = await client.searchProblems(token.trim());
        return results.map((item) => {
          const [no, title] = splitProblemName(item.name || '');
          return {
            pid: String(item.value),
            label: no && title ? `${no}. ${title}` : item.name || String(item.value),
            no,
            title,
          };
        });
      },
    );
    if (!rows.length) {
      vscode.window.showWarningMessage(`没有搜到「${token}」相关的题目`);
      return;
    }
    const picked = await vscode.window.showQuickPick(
      rows.map((row) => ({
        label: row.label,
        description: [`#${row.pid}`, deps.workspace.findDir(row.pid) ? '已拉取' : ''].filter(Boolean).join(' · '),
        row,
      })),
      { placeHolder: `搜到 ${rows.length} 题，输入可继续过滤`, matchOnDescription: true, ignoreFocusOut: true },
    );
    if (!picked) {
      return;
    }
    const prepared = await prepare(deps, client, picked.row.no || picked.row.pid);
    const action = await vscode.window.showQuickPick([
      { label: '$(book) 查看题面', id: 'statement' },
      { label: '$(cloud-download) 拉取题目（题面 + 样例 + 代码）', id: 'pull' },
      { label: '$(link-external) 在浏览器打开', id: 'browser' },
    ], { placeHolder: `${prepared.label}（#${prepared.pid}）`, ignoreFocusOut: true });
    const localDir = deps.workspace.findDir(prepared.pid);
    if (!action || action.id === 'statement') {
      await showStatement(deps, client, prepared, localDir);
    } else if (action.id === 'pull') {
      await pullProblem(deps, client, prepared);
    } else {
      await vscode.env.openExternal(vscode.Uri.parse(prepared.meta.url));
    }
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

export async function cmdOpenProblem(deps: CommandDeps, refArg?: unknown): Promise<void> {
  const ref = asProblemRef(refArg);
  try {
    // 本地题目：先开代码（离线也能用），有题面就顺带展示
    if (ref?.localDir) {
      const localDir = ref.localDir;
      const source = deps.workspace.pickSource(localDir);
      if (source) {
        const document = await vscode.workspace.openTextDocument(source);
        await vscode.window.showTextDocument(document, { preview: false });
      }
      const statement = deps.workspace.readStatement(localDir);
      if (statement) {
        let url: string | undefined;
        try {
          url = (await deps.session.connect()).base + `/problem/${ref.pid}`;
        } catch {
          url = undefined;
        }
        StatementPanel.show(deps.context, ref.label, statement, {
          baseDir: localDir,
          url,
          key: `statement:${ref.pid}`,
          pullToken: String(ref.pid),
        });
      }
      if (source || statement) {
        return;
      }
    }

    const token = ref?.token || await askToken();
    if (!token) {
      return;
    }
    const client = await deps.session.connect();
    const prepared = ref
      ? { pid: ref.pid, label: ref.label, meta: await client.problemMeta(ref.pid) }
      : await prepare(deps, client, token);
    await showStatement(deps, client, prepared, deps.workspace.findDir(prepared.pid));
  } catch (error) {
    vscode.window.showErrorMessage(messageOf(error));
  }
}

/** 题面面板顶部那行小字：题号 · 时限 · 内存 · 评测方式。 */
function subtitleOf(meta: ProblemMeta, no?: string): string {
  return [
    no,
    meta.time ? `时间限制 ${meta.time}` : '',
    meta.memory ? `内存限制 ${meta.memory}` : '',
    meta.type ? `类型 ${meta.type}` : '',
    meta.judge ? `评测 ${meta.judge}` : '',
  ].filter(Boolean).join(' · ');
}

async function showStatement(deps: CommandDeps, client: SevenFa4Client, prepared: Prepared, localDir: string | undefined): Promise<void> {
  const localMeta = localDir ? deps.workspace.readMeta(localDir) : {};
  const subtitle = subtitleOf(prepared.meta, String(localMeta.no || ''));
  if (localDir) {
    const local = deps.workspace.readStatement(localDir);
    if (local) {
      StatementPanel.show(deps.context, prepared.label, local, {
        baseDir: localDir,
        url: prepared.meta.url,
        subtitle,
        key: `statement:${prepared.pid}`,
        pullToken: String(prepared.pid),
      });
      return;
    }
  }
  const { markdown, notice } = await fetchStatement(deps, client, prepared);
  StatementPanel.show(deps.context, prepared.label, markdown, {
    url: prepared.meta.url,
    notice,
    subtitle,
    key: `statement:${prepared.pid}`,
    pullToken: String(prepared.pid),
  });
  log(deps, `[题面] ${prepared.label}（${prepared.meta.url}）`);
}

async function fetchStatement(
  deps: CommandDeps,
  client: SevenFa4Client,
  prepared: Prepared,
): Promise<{ markdown: string; notice?: string }> {
  const { pid, meta } = prepared;
  let markdown = '';
  let source = 'markdown 源码';
  try {
    markdown = await client.problemMarkdown(pid);
  } catch (error) {
    log(deps, `[题面] 读取源码失败：${messageOf(error)}`);
  }

  let notice: string | undefined;
  if (isVjudgeForeign(meta.foreign)) {
    const parsed = foreignOf(meta);
    const cookie = parsed ? await vjudgeCookieOf(deps) : '';
    if (parsed && !cookie) {
      // 没配 vjudge Cookie 就别去请求了，直接用本站渲染好的题面
      notice = `外站题（${meta.foreign}）：没配 vjudge Cookie，先看本站题面；想看原始题面可执行「7FA4: 设置 vjudge Cookie」`;
      log(deps, `[外站] 没有 vjudge Cookie，改用本站题面（${meta.foreign}）`);
    } else if (parsed) {
      try {
        const vj = await fetchVjudgeProblem(parsed[0], parsed[1], cookie);
        markdown = vj.markdown;
        notice = `题面来自 vjudge：${vj.url}`;
        source = 'vjudge';
      } catch (error) {
        notice = `外站题面没取到：${messageOf(error)}`;
        log(deps, `[外站] ${notice}`);
      }
    }
  }

  // vjudge 没拿到（或没配 Cookie）时，退回本站渲染好的题面，别让面板空着
  if (!markdown.trim()) {
    try {
      const html = await client.problemHtml(pid);
      markdown = client.renderedStatement(html);
      source = '渲染后的 HTML';
    } catch (error) {
      log(deps, `[题面] 退回 markdown 源码（${messageOf(error)}）`);
    }
  }
  if (meta.foreign && !notice) {
    // xyd# / 7fa4# 这类指针不是 vjudge，别显示“没拉到 vjudge”
    notice = `外站来源 ${meta.foreign}（本站有题面数据）`;
  }
  if (!markdown.trim()) {
    notice = notice || '该题暂无题面';
  }
  log(deps, `[题面] 来源：${source}`);
  return { markdown, notice };
}

export async function cmdPull(deps: CommandDeps, refArg?: unknown): Promise<void> {
  const ref = asProblemRef(refArg);
  try {
    const token = ref?.token || await tokenFor(deps, activeFile());
    if (!token) {
      return;
    }
    const client = await deps.session.connect();
    const prepared = await prepare(deps, client, token);
    prepared.rank = ref?.rank;
    prepared.judgeStatus = ref?.judgeStatus;
    prepared.deadline = ref?.deadline;
    await pullProblem(deps, client, prepared);
    await deps.problems.loadOnline();
  } catch (error) {
    vscode.window.showErrorMessage(messageOf(error));
  }
}

async function pullProblem(deps: CommandDeps, client: SevenFa4Client, prepared: Prepared): Promise<void> {
  const { pid, label, meta } = prepared;
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `拉取 ${label}…`, cancellable: false },
    async (progress) => {
      progress.report({ message: '读取题面' });
      let markdown = '';
      let notice: string | undefined;
      const vjSamples: Record<string, string> = {};
      let vjLink = '';
      if (isVjudgeForeign(meta.foreign)) {
        const parsed = foreignOf(meta)!;
        vjLink = vjudgeUrl(parsed[0], parsed[1]);
        const cookie = await vjudgeCookieOf(deps);
        if (cookie) {
          try {
            const vj = await fetchVjudgeProblem(parsed[0], parsed[1], cookie);
            markdown = vj.markdown;
            Object.assign(vjSamples, vj.samples);
            notice = `题面来自 vjudge：${vj.url}`;
          } catch (error) {
            notice = `vjudge 题面没取到：${messageOf(error)}；已用本站题面`;
            log(deps, `[外站] ${notice}`);
          }
        } else {
          notice = `没配 vjudge Cookie，已用本站题面（外站：${meta.foreign}）`;
          log(deps, `[外站] ${notice}`);
        }
        if (!markdown.trim()) {
          // 本站渲染好的题面兜底：vjudge 没 Cookie / 取不到时也能把题拉下来
          const local = await fetchStatement(deps, client, prepared);
          markdown = local.markdown;
          notice = local.notice || notice;
        }
      } else {
        // xyd# / 7fa4# 这类外站指针，站点自己就有完整数据，直接用本站题面
        const fetched = await fetchStatement(deps, client, prepared);
        markdown = fetched.markdown;
        notice = fetched.notice;
      }

      const short = sanitizeName(meta.short || String(pid), String(pid));
      const folder = deps.workspace.problemDir(pid, short);
      fs.mkdirSync(folder, { recursive: true });

      progress.report({ message: '下载题面图片' });
      const images = await downloadImages(client, markdown, folder, meta.url);
      markdown = images.markdown;
      writeText(path.join(folder, 'statement.md'), markdown + '\n');
      if (vjLink) {
        writeText(path.join(folder, 'vjudge.txt'), `外站题号: ${meta.foreign}\nvjudge: ${vjLink}\n`);
      } else if (meta.foreign) {
        writeText(path.join(folder, 'foreign.txt'), `外站来源: ${meta.foreign}\n本站题面: ${meta.url}\n说明: 该题可直接使用本站数据和提交\n`);
      }

      const samples: Record<string, string> = { ...parseSamples(markdown), ...vjSamples };
      for (const [key, content] of Object.entries(samples)) {
        const [index, kind] = key.split(':');
        // 文件输入输出题靠模板里的 freopen 读样例：只在末尾留一个换行，开头保持原样
        const padded = content.replace(/\n+$/, '') + '\n';
        writeText(path.join(folder, 'samples', `sample${index}.${kind === '输入' ? 'in' : 'out'}`), padded);
      }

      progress.report({ message: '解压相关文件' });
      let unzipped: string[] = [];
      try {
        const blob = await client.problemAdditionalZip(pid);
        if (blob) {
          unzipped = unzipTo(blob, path.join(folder, 'samples'));
        }
      } catch (error) {
        log(deps, `[解压] ${messageOf(error)}`);
      }

      progress.report({ message: '生成代码' });
      // 外站题也可能有「输入文件 / 输出文件」标签，所以始终抓一次页面
      const pageHtml = await client.problemHtml(pid).catch(() => '');
      const io = detectIo(markdown, pageHtml);
      let [no] = splitProblemName(label === String(pid) ? meta.title : label);
      if (!no) {
        // 只给了题目 ID 时，标题里没有题号，用搜索接口反查一次
        progress.report({ message: '反查题号' });
        no = await client.problemNo(pid, meta.title);
      }
      const cppPath = path.join(folder, deps.workspace.sourceFileName(pid, short));
      if (!fs.existsSync(cppPath)) {
        writeText(cppPath, deps.workspace.renderCode(meta, short, io, no));
      }
      deps.workspace.writeMeta(folder, {
        ...meta,
        no,
        short,
        ...(prepared.rank ? { rank: prepared.rank } : {}),
        ...(prepared.judgeStatus ? { judgeStatus: prepared.judgeStatus } : {}),
        ...(prepared.deadline ? { deadline: prepared.deadline } : {}),
        cpp: path.relative(deps.workspace.root, cppPath),
        folder: path.relative(deps.workspace.root, folder),
        io,
        ...(isSpecialJudge(meta.judge) ? { spj: true } : {}),
        ...(vjLink ? { vjudge: vjLink } : {}),
      });

      log(deps, `[目录] ${folder}`);
      log(deps, `[题目] ${subtitleOf(meta, no) || meta.title}`);
      log(deps, `[题面] statement.md（${notice || 'markdown 源码'}）`);
      log(deps, `[输入输出] ${io.mode === 'file' ? `文件 ${io.input} -> ${io.output}` : '标准输入输出'}`);
      log(deps, `[评测] ${meta.judge || '未知'}${isSpecialJudge(meta.judge) ? '（SPJ，本地比对仅供参考，可放 checker.cpp 做对拍）' : ''}`);
      if (Object.keys(samples).length) {
        log(deps, `[样例] ${Object.keys(samples).length} 个块 -> samples/`);
      }
      if (unzipped.length) {
        log(deps, `[解压] ${unzipped.length} 个文件：${unzipped.sort().join(', ')}`);
      }
      if (images.saved.length) {
        log(deps, `[图片] ${images.saved.length} 张 -> images/`);
      }
      log(deps, `[代码] ${path.basename(cppPath)}`);

      StatementPanel.show(deps.context, `${label}`, markdown, {
        baseDir: folder,
        url: meta.url,
        notice,
        subtitle: subtitleOf(meta, no),
        key: `statement:${pid}`,
        pullToken: String(pid),
      });
      const document = await vscode.workspace.openTextDocument(cppPath);
      await vscode.window.showTextDocument(document, { preview: false });
      deps.problems.refresh();
    },
  );
}

/** 用扩展自带的渲染器（KaTeX）预览任意 markdown 文件，补上 VS Code 内置预览没有公式的短板。 */
export async function cmdPreviewMarkdown(deps: CommandDeps, uriArg?: unknown): Promise<void> {
  try {
    const candidate = uriArg as { scheme?: string; fsPath?: string } | undefined;
    const active = vscode.window.activeTextEditor?.document.uri;
    let file = candidate?.scheme === 'file' && typeof candidate.fsPath === 'string'
      ? candidate.fsPath
      : active && active.scheme === 'file' && /\.(md|markdown)$/i.test(active.fsPath)
        ? active.fsPath
        : undefined;
    if (!file) {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        openLabel: '选择 Markdown 文件',
        filters: { Markdown: ['md', 'markdown'], 所有文件: ['*'] },
      });
      if (!picked?.length) {
        return;
      }
      file = picked[0].fsPath;
    }
    const markdown = readTextAny(file);
    StatementPanel.show(deps.context, path.basename(file), markdown, {
      baseDir: path.dirname(file),
      subtitle: file,
      key: `preview:${file}`,
    });
    log(deps, `[预览] ${file}（${markdown.length} 字符）`);
  } catch (error) {
    vscode.window.showErrorMessage(messageOf(error));
  }
}

export async function cmdStatement(deps: CommandDeps, refArg?: unknown): Promise<void> {
  const ref = asProblemRef(refArg);
  try {
    const token = ref?.token || await tokenFor(deps, activeFile());
    if (!token) {
      return;
    }
    const client = await deps.session.connect();
    const prepared = await prepare(deps, client, token);
    await showStatement(deps, client, prepared, ref?.localDir || deps.workspace.findDir(prepared.pid));
  } catch (error) {
    vscode.window.showErrorMessage(messageOf(error));
  }
}

// ---------------------------------------------------------------- 提交

function pickLanguage(meta: ProblemMeta, wanted: string): string {
  const values = meta.languages.map((item) => item.value);
  if (!meta.languages.length) {
    return wanted || 'cpp';
  }
  if (values.includes(wanted)) {
    return wanted;
  }
  const fuzzy = meta.languages.find((item) =>
    item.label.toLowerCase().includes(wanted.toLowerCase()) || item.value.toLowerCase().includes(wanted.toLowerCase()));
  if (fuzzy) {
    return fuzzy.value;
  }
  for (const candidate of ['cpp17', 'cpp14', 'cpp11', 'cpp']) {
    if (values.includes(candidate)) {
      return candidate;
    }
  }
  return values[0];
}

/** 跟进评测；返回是否等到终态。超时后返回 false，不再无限转圈。 */
async function followSubmission(
  client: SevenFa4Client,
  sid: string,
  progress: vscode.Progress<{ message?: string }>,
  cancel?: vscode.CancellationToken,
): Promise<boolean> {
  let last = '';
  const started = Date.now();
  const maxWait = 120000;
  for (let i = 0; i < 240; i++) {
    if (cancel?.isCancellationRequested) {
      return false;
    }
    if (Date.now() - started >= maxWait) {
      return false;
    }
    const item = await client.submissionItem(sid);
    if (item) {
      const state = resultState(item);
      if (state.text !== last) {
        progress.report({ message: `#${sid} ${state.text}` });
        last = state.text;
      }
      if (state.final) {
        return true;
      }
    }
    await sleep(i < 40 ? 800 : 1200);
  }
  return false;
}

async function waitNewSubmission(
  client: SevenFa4Client,
  submitter: string,
  baseline: number,
  progress: vscode.Progress<{ message?: string }>,
): Promise<string | undefined> {
  for (let i = 0; i < 60; i++) {
    const items = await client.submissions({ submitter });
    const ids = items
      .map((item) => Number(item.info?.submissionId || 0))
      .filter((id) => id > baseline);
    if (ids.length) {
      const sid = String(Math.max(...ids));
      progress.report({ message: `新提交 #${sid}` });
      return sid;
    }
    await sleep(800);
  }
  return undefined;
}

/** 直接按信友队 contest 题目链接拉题，不经过 7FA4。 */
export async function cmdXydPull(deps: CommandDeps, urlArg?: unknown): Promise<void> {
  const url = typeof urlArg === 'string' && urlArg.trim()
    ? urlArg.trim()
    : await vscode.window.showInputBox({ prompt: '信友队题目链接', placeHolder: 'https://www.xinyoudui.com/ac/contest/.../problem/48895', ignoreFocusOut: true });
  if (!url) {
    return;
  }
  try {
    const id = xydProblemId(url);
    if (!/^\d+$/.test(id)) {
      throw new Error('链接里没有题目编号');
    }
    const token = await deps.secrets.get(XYD_TOKEN_KEY).catch(() => undefined) || '';
    const problem = await fetchXydProblem(id, token, url);
    const folder = deps.workspace.problemDir(id, id);
    fs.mkdirSync(folder, { recursive: true });
    writeText(path.join(folder, 'statement.md'), problem.markdown + '\n');
    for (const [key, content] of Object.entries(problem.samples)) {
      const [index, kind] = key.split(':');
      writeText(
        path.join(folder, 'samples', `sample${index}.${kind === '输入' ? 'in' : 'out'}`),
        content.replace(/\n+$/, '') + '\n',
      );
    }
    deps.workspace.writeMeta(folder, {
      id,
      no: id,
      short: id,
      title: problem.title,
      url: problem.url,
      foreign: `xyd#${id}`,
      languages: [],
      submitAction: '',
      memory: '',
      time: '',
      type: '',
      judge: '',
    });
    StatementPanel.show(deps.context, problem.title, problem.markdown, {
      baseDir: folder,
      url: problem.url,
      key: `xyd:${id}`,
    });
    log(deps, `[信友队] 已拉取 #${id} -> ${folder}`);
    vscode.window.showInformationMessage(`已拉取信友队题目 #${id}`);
  } catch (error) {
    log(deps, `[信友队拉取失败] ${messageOf(error)}`);
    vscode.window.showErrorMessage(`信友队拉取失败：${messageOf(error)}`);
  }
}

/** 信友队账号密码登录：oauth 接口返回 token，凭据单独存在 SecretStorage。 */
export async function cmdXydLogin(deps: CommandDeps): Promise<void> {
  const savedUser = await deps.secrets.get(XYD_USER_KEY).catch(() => undefined);
  const user = await vscode.window.showInputBox({
    prompt: '信友队账号',
    value: savedUser || '',
    ignoreFocusOut: true,
  });
  if (!user?.trim()) {
    return;
  }
  const password = await vscode.window.showInputBox({
    prompt: '信友队密码',
    password: true,
    ignoreFocusOut: true,
  });
  if (!password) {
    return;
  }
  try {
    const token = await xydLogin(user, password);
    await deps.secrets.store(XYD_TOKEN_KEY, token);
    await deps.secrets.store(XYD_COOKIE_KEY, `token=${token}`);
    await deps.secrets.store(XYD_USER_KEY, user.trim());
    log(deps, `[信友队] 登录成功：${user.trim()}`);
    vscode.window.showInformationMessage(`信友队登录成功（${user.trim()}）`);
  } catch (error) {
    log(deps, `[信友队登录失败] ${messageOf(error)}`);
    vscode.window.showErrorMessage(`信友队登录失败：${messageOf(error)}`);
  }
}

/** 信友队 Cookie 单独存在 SecretStorage，和 7FA4 / vjudge 的会话完全分开。 */
export async function cmdSetXydCookie(deps: CommandDeps): Promise<void> {
  const value = await vscode.window.showInputBox({
    prompt: '信友队 Cookie（留空并回车可清除）',
    placeHolder: '例如 JSESSIONID=...',
    password: true,
    ignoreFocusOut: true,
  });
  if (value === undefined) {
    return;
  }
  const trimmed = value.trim();
  if (trimmed) {
    await deps.secrets.store(XYD_COOKIE_KEY, trimmed);
    log(deps, '[信友队] Cookie 已保存');
    vscode.window.showInformationMessage('信友队 Cookie 已保存');
  } else {
    await deps.secrets.delete(XYD_COOKIE_KEY);
    log(deps, '[信友队] Cookie 已清除');
    vscode.window.showInformationMessage('信友队 Cookie 已清除');
  }
}

async function submitForeign(deps: CommandDeps, client: SevenFa4Client, prepared: Prepared, language: string, code: string): Promise<void> {
  const { pid, label, meta } = prepared;
  // 信友队是独立站点，7FA4 没有它的登录态，绝不能误走 vjudge 代理或本站提交
  if (/^xyd#/i.test(String(meta.foreign || ''))) {
    const saved = Boolean(await deps.secrets.get(XYD_TOKEN_KEY).catch(() => undefined));
    const answer = await vscode.window.showWarningMessage(
      `${label} 是信友队题（${meta.foreign}），7FA4 上没有它的登录态，请在信友队网站提交。${saved ? '已登录信友队。' : '尚未登录信友队。'}`,
      '信友队登录',
      '保存 Cookie',
    );
    if (answer === '信友队登录') {
      await cmdXydLogin(deps);
    } else if (answer === '保存 Cookie') {
      await cmdSetXydCookie(deps);
    }
    return;
  }
  // 提交方式跟设置走：7fa4 = 站点代理；vjudge = 打开 vjudge 提交页；origin = 打开原站
  const via = settings().vjudgeSubmitVia;
  if (via === 'none') {
    vscode.window.showWarningMessage(`${label} 是外站题（${meta.foreign}），请到站点上提交：${meta.url || ''}`);
    return;
  }
  if (via !== '7fa4') {
    const parsed = foreignOf(meta);
    const isVj = isVjudgeForeign(meta.foreign);
    const link = via === 'vjudge' && parsed && isVj ? vjudgeUrl(parsed[0], parsed[1]) : (meta.url || '');
    if (!link) {
      vscode.window.showWarningMessage(`${label} 没有可打开的提交地址，请到站点上提交。`);
      return;
    }
    const answer = await vscode.window.showInformationMessage(
      `${label} 是外站题（${meta.foreign}），按设置（${via}）打开提交页：${link}`,
      '打开页面',
    );
    if (answer === '打开页面') {
      await vscode.env.openExternal(vscode.Uri.parse(link));
    }
    return;
  }

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `提交 ${label}（7FA4 代理）…`, cancellable: true },
    async (progress, token) => {
      const taskId = await client.vjudgeSubmit(pid, language, code);
      log(deps, `[任务] vjudge 任务 #${taskId}`);
      const deadline = Date.now() + 180000;
      let captchaTries = 0;
      while (Date.now() < deadline) {
        if (token.isCancellationRequested) {
          log(deps, `[停止] 已取消跟进，任务 #${taskId} 可稍后查看`);
          return;
        }
        const task = await client.vjudgeTask(taskId);
        const status = String(task.status || '').toUpperCase();
        progress.report({ message: `任务 #${taskId} ${status || '处理中'}` });

        if (status === 'SUBMIT_CAPTCHA') {
          captchaTries += 1;
          if (captchaTries > 5) {
            throw new Error('验证码尝试次数过多，稍后可在网页上继续');
          }
          const image = String(task.captchaImage || task.captcha || task.captchaUrl || task.captcha_url || '');
          const imagePath = saveDataUrl(image, `captcha_task${taskId}.png`);
          if (imagePath) {
            await vscode.env.openExternal(vscode.Uri.file(imagePath));
          } else if (image.startsWith('http')) {
            await vscode.env.openExternal(vscode.Uri.parse(image));
          }
          const captcha = await vscode.window.showInputBox({ prompt: '输入验证码', ignoreFocusOut: true });
          if (!captcha) {
            throw new Error(`需要验证码，任务 #${taskId} 尚未完成`);
          }
          const result = await client.vjudgeCaptcha(taskId, captcha);
          if (!result.success) {
            log(deps, `[验证码] ${String(result.err || '提交失败')}`);
          }
          continue;
        }

        if (['COMPLETED', 'DONE', 'FINISHED', 'SUCCESS'].includes(status)) {
          const sid = String(task.judge_state_id || '');
          log(deps, `[完成] ${client.base}/submission/${sid}`);
          const folder = deps.workspace.findDir(pid);
          if (folder) {
            const local = deps.workspace.readMeta(folder);
            deps.workspace.writeMeta(folder, {
              ...local,
              vj: {
                task_id: task.id || task.task_id || taskId,
                status: task.status,
                judge_state_id: task.judge_state_id,
                saved_at: new Date().toISOString(),
              },
            });
          }
          if (sid) {
            await followSubmission(client, sid, progress, token);
            await deps.submissions.reload();
            // 外站提交任务完成后也切到「提交记录」页
            void vscode.commands.executeCommand('sevenfa4.revealSubmissions');
          }
          return;
        }

        if (['FAILED', 'ERROR', 'CANCELED', 'CANCELLED', 'CANCEL', 'DUPLICATE'].includes(status)) {
          const err = String(task.error_message || task.err || status);
          throw new Error(`任务 #${taskId} 失败：${err}`);
        }
        await sleep(2000);
      }
      throw new Error(`任务 #${taskId} 超时，可稍后在网页上查看`);
    },
  );
}

function saveDataUrl(image: string, name: string): string | undefined {
  if (!image) {
    return undefined;
  }
  const match = /^data:image\/[a-zA-Z+]+;base64,(.*)$/.exec(image);
  if (!match) {
    return undefined;
  }
  try {
    const file = path.join(os.tmpdir(), `7fa4_${name}`);
    fs.writeFileSync(file, Buffer.from(match[1], 'base64'));
    return file;
  } catch {
    return undefined;
  }
}

/** 提交接口的 302 可能指向 /submission/123、/submissions?id=123 或直接给带编号的页面。 */
export function submissionIdFrom(text: string): string | undefined {
  const value = String(text || '');
  for (const re of [/\/submission\/(\d+)/, /[?&]id=(\d+)/, /submissionId["'=:\s]+(\d+)/]) {
    const match = re.exec(value);
    if (match) {
      return match[1];
    }
  }
  return undefined;
}

export async function cmdSubmit(deps: CommandDeps, uri?: vscode.Uri): Promise<void> {
  let submitInfo: { client: SevenFa4Client; prepared: Prepared; language: string; code: string } | undefined;
  try {
    const editorFile = uri?.scheme === 'file' ? uri.fsPath : activeFile();
    if (vscode.window.activeTextEditor && editorFile === vscode.window.activeTextEditor.document.fileName) {
      await vscode.window.activeTextEditor.document.save();
    }
    let source = editorFile && isCpp(editorFile) ? editorFile : undefined;
    let folder = source ? path.dirname(source) : undefined;
    let localMeta = folder ? deps.workspace.readMeta(folder) : undefined;
    let pid = localMeta?.id ? String(localMeta.id) : undefined;
    if (!pid) {
      const token = await askToken();
      if (!token) {
        return;
      }
      const client = await deps.session.connect();
      const prepared = await prepare(deps, client, token);
      pid = prepared.pid;
    }
    if (!source) {
      folder = deps.workspace.findDir(pid);
      source = deps.workspace.pickSource(folder);
    }
    if (!source || !fs.existsSync(source)) {
      const picked = await vscode.window.showOpenDialog({ filters: { 'C++ 代码': ['cpp', 'cc', 'cxx'] }, canSelectMany: false });
      if (!picked?.length) {
        return;
      }
      source = picked[0].fsPath;
      folder = path.dirname(source);
    }
    const code = readTextAny(source);
    if (!code.trim()) {
      throw new Error(`代码为空：${source}`);
    }

    const client = await deps.session.connect();
    const prepared = await prepare(deps, client, String(pid));
    const language = pickLanguage(prepared.meta, settings().language);
    submitInfo = { client, prepared, language, code };
    log(deps, `[提交] ${prepared.label}  语言=${language}  文件=${path.basename(source)} ${code.length} 字符`);

    // 有些外站题（如 79539）在内站登记了语言和提交入口，直接走本站提交即可，
    // 不要再绕到 vjudge 代理（那条路要验证码、还会多建一次外站任务）
    // 信友队 xyd 不是这类：7FA4 上没有它的登录态，必须走外站并单独保存 Cookie
    const nativeSubmit = prepared.meta.languages.length > 0 && /\/problem\//.test(prepared.meta.submitAction);
    if (prepared.meta.foreign && !nativeSubmit) {
      await submitForeign(deps, client, prepared, language, code);
      return;
    }
    if (prepared.meta.foreign) {
      log(deps, `[提交] 外站题 ${prepared.meta.foreign} 支持内站提交，直接提交本站`);
    }

    // 跟进用的 submitter / baseline 只在 POST 后拿不到编号时才需要，
    // 不能放在提交前：这三个 GET 会明显拖慢「点击按钮 → 站点真正收到提交」的时间
    let submitter: string | undefined;
    let baseline = 0;

    let submittedSid: string | undefined;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `提交 ${prepared.label}…`, cancellable: true },
      async (progress) => {
        const { response, meta: submitMeta } = await client.submit(
          String(pid), language, code, path.basename(source!), prepared.meta,
        );
        const location = String(response.headers.location || '');
        let sid = submissionIdFrom(location) || submissionIdFrom(response.text);
        log(deps, `[提交] POST ${submitMeta.submitAction} -> HTTP ${response.status}${location ? ` Location=${location}` : ''}`);

        if (response.status === 200 && response.text.includes('错误 - 7FA4')) {
          const tail = response.text.split('ui main container').pop() || response.text;
          throw new Error(`提交被拒绝：${stripTags(tail).slice(0, 300)}`);
        }
        if (response.status >= 500) {
          const snippet = stripTags(response.text).replace(/\s+/g, ' ').trim().slice(0, 300);
          log(deps, `[提交] 服务端返回 ${response.status}：${snippet || '(空)'}`);
          throw new Error(`提交失败：HTTP ${response.status}${snippet ? `（${snippet}）` : ''}；语言 ${language}，可在「输出 → 7FA4」看到请求详情`);
        }
        // 3xx 是提交成功后的正常跳转，不要当成失败；目标页里再找一次编号
        if (!sid && response.status >= 300 && response.status < 400 && location) {
          const target = /^https?:\/\//i.test(location) ? location : `${client.base}${location}`;
          let followed: Awaited<ReturnType<SevenFa4Client['get']>> | undefined;
          try {
            followed = await client.get(target);
          } catch (error) {
            log(deps, `[跟进] 302 目标读取失败：${messageOf(error)}`);
          }
          if (followed) {
            if (followed.text.includes('错误 - 7FA4')) {
              throw new Error(`提交被拒绝：${stripTags(followed.text).slice(0, 300)}`);
            }
            sid = submissionIdFrom(followed.url || '') || submissionIdFrom(followed.text);
          }
        }
        if (!sid) {
          const contentType = String(response.headers['content-type'] || '');
          if (contentType.includes('json')) {
            let data: Record<string, unknown> = {};
            try {
              data = JSON.parse(response.text);
            } catch {
              data = {};
            }
            const code2 = data.error_code as number | string | undefined;
            if (code2 !== undefined && code2 !== null && code2 !== 1 && code2 !== '1') {
              throw new Error(ERRORS[Number(code2)] || `提交失败：error_code=${code2}`);
            }
          } else if (!(response.status >= 200 && response.status < 400)) {
            const snippet = stripTags(response.text).replace(/\s+/g, ' ').trim().slice(0, 200);
            throw new Error(`提交失败：HTTP ${response.status}${snippet ? `（${snippet}）` : ''}`);
          }
        }
        if (!sid && settings().autoRefreshSubmissions) {
          try {
            submitter = await client.currentSubmitter();
            baseline = await client.latestSubmissionId(submitter);
          } catch (error) {
            log(deps, `[跟进] 跳过（${messageOf(error)}）`);
          }
          if (submitter) {
            progress.report({ message: '等待评测排队…' });
            sid = await waitNewSubmission(client, submitter, baseline, progress);
          }
        }
        if (!sid) {
          log(deps, '[结果] 已提交，但没有定位到评测记录');
          vscode.window.showWarningMessage('已提交，但没有定位到评测记录；稍后在提交记录里查看。');
          await deps.submissions.reload();
          // 提交成功后切到面板的「提交记录」页
          void vscode.commands.executeCommand('sevenfa4.revealSubmissions');
          return;
        }
        log(deps, `[评测] ${client.base}/submission/${sid}`);
        submittedSid = sid;
        // 提交记录立刻刷新，让用户马上看到刚提交的那一笔
        deps.submissions.refresh();
        void deps.submissions.reload();
        // 提交成功后切到面板的「提交记录」页（面板没开就打开）
        void vscode.commands.executeCommand('sevenfa4.revealSubmissions');
        if (!settings().autoRefreshSubmissions) {
          vscode.window.showInformationMessage(`已提交：${client.base}/submission/${sid}`);
        }
        // 提交动作到此结束，评测跟进放到后台，不再让进度通知一直转
      },
    );

    if (submittedSid && settings().autoRefreshSubmissions) {
      const sid = submittedSid;
      vscode.window.showInformationMessage(`已提交 #${sid}，评测结果出来后会通知你。`);
      void (async () => {
        try {
          const finished = await followSubmission(client, sid, { report: () => undefined });
          await deps.submissions.reload();
          if (!finished) {
            log(deps, `[评测] 跟进超时，#${sid} 仍在评测中`);
            return;
          }
          const item = await client.submissionItem(sid);
          if (!item) {
            return;
          }
          const state = resultState(item);
          const line = `#${sid} ${state.text}  分数 ${state.score}  用时 ${state.time ?? 0} ms  内存 ${state.memory ?? 0} KB`;
          log(deps, `[结果] ${line}`);
          const action = await vscode.window.showInformationMessage(
            state.text.toLowerCase().includes('accept') ? `Accepted！${line}` : `7FA4：${state.text}（#${sid}）`,
            '打开详情',
          );
          if (action === '打开详情') {
            await cmdOpenSubmission(deps, sid);
          }
        } catch (error) {
          log(deps, `[评测跟进失败] ${messageOf(error)}`);
        }
      })();
    }
  } catch (error) {
    const message = messageOf(error);
    log(deps, `[错误] ${message}`);
    // 本站提交失败时，vjudge 外站题可以改用 7FA4 代理再试一次
    if (submitInfo && isVjudgeForeign(submitInfo.prepared.meta.foreign)) {
      const answer = await vscode.window.showWarningMessage(
        `本站提交失败：${message.slice(0, 120)}。是否改用 7FA4 代理提交到外站？`,
        '改用外站提交',
        '取消',
      );
      if (answer === '改用外站提交') {
        try {
          await submitForeign(deps, submitInfo.client, submitInfo.prepared, submitInfo.language, submitInfo.code);
          return;
        } catch (fallbackError) {
          log(deps, `[外站回退失败] ${messageOf(fallbackError)}`);
          vscode.window.showErrorMessage(messageOf(fallbackError));
          return;
        }
      }
    }
    vscode.window.showErrorMessage(message);
  }
}

// ---------------------------------------------------------------- 本地运行 / 对拍

async function sourceForLocal(deps: CommandDeps, uri?: vscode.Uri): Promise<{ source: string; folder?: string } | undefined> {
  const file = uri?.scheme === 'file' ? uri.fsPath : activeFile();
  if (file && isCpp(file)) {
    return { source: file, folder: path.dirname(file) };
  }
  const token = await tokenFor(deps);
  if (!token) {
    return undefined;
  }
  let pid = token;
  if (!/^\d+$/.test(token)) {
    const client = await deps.session.connect();
    pid = (await client.resolveProblem(token)).pid;
  }
  const folder = deps.workspace.findDir(pid);
  if (!folder) {
    throw new Error(`本地没有题目目录，先拉取题目（pid=${pid}）`);
  }
  const source = deps.workspace.pickSource(folder);
  if (!source) {
    throw new Error('题目目录里没有 C++ 文件');
  }
  return { source, folder };
}

export async function cmdRunSamples(deps: CommandDeps, uri?: vscode.Uri, options?: { onlyIndex?: number }): Promise<void> {
  try {
    if (vscode.window.activeTextEditor) {
      await vscode.window.activeTextEditor.document.save();
    }
    const picked = await sourceForLocal(deps, uri);
    if (!picked) {
      return;
    }
    const folder = picked.folder;
    if (!folder) {
      throw new Error('请先保存文件到题目目录');
    }
    const localMeta = deps.workspace.readMeta(folder);
    const spj = isSpecialJudge(String(localMeta.judge || '')) || localMeta.spj === true;
    if (spj) {
      log(deps, `[SPJ] 该题评测方式为 ${String(localMeta.judge || 'Special Judge')}`);
    }
    let cases = deps.workspace.collectSamples(folder);
    if (!cases.length) {
      throw new Error(`${path.join(folder, 'samples')} 下没有 .in 样例，先拉取题目`);
    }
    const onlyIndex = options?.onlyIndex;
    if (onlyIndex !== undefined) {
      if (!Number.isInteger(onlyIndex) || onlyIndex < 0 || onlyIndex >= cases.length) {
        throw new Error(`没有第 ${onlyIndex + 1} 组样例（共 ${cases.length} 组）`);
      }
      log(deps, `[样例] 只跑第 ${onlyIndex + 1} 组：${cases[onlyIndex].name}`);
      cases = [cases[onlyIndex]];
    }
    const io = deps.workspace.ioOf(folder);
    const cfg = settings();
    // 构建目录按源码路径固定下来：源码没改时 compile() 直接复用上次的 exe，
    // 不再每次跑样例都重编一遍（每次 mkdtemp 会逼出一次全量编译）。
    const tag = createHash('sha1').update(path.resolve(picked.source)).digest('hex').slice(0, 12);
    const tempDir = path.join(os.tmpdir(), `7fa4-run-${tag}`);
    fs.mkdirSync(tempDir, { recursive: true });
    const exe = path.join(tempDir, process.platform === 'win32' ? 'main.exe' : 'main');

    log(deps, `[编译] ${picked.source}  (${cfg.compiler} ${cfg.compileArgs})`);
    const compiled = await deps.workspace.compile(picked.source, exe);
    if (!compiled.ok) {
      log(deps, '[编译失败]');
      log(deps, compiled.log.trim().slice(0, 3000) || '(无输出)');
      setSampleRun({
        total: 0,
        passed: 0,
        cases: [],
        error: '编译失败',
        compileLog: compiled.log.trim().slice(0, 4000) || '(编译器没有输出)',
      });
      void vscode.commands.executeCommand('sevenfa4.actions');
      vscode.window.showErrorMessage('编译失败，面板里能看到完整编译输出');
      return;
    }
    log(deps, '[编译] 通过');

    if (cfg.sampleRunner) {
      log(deps, `[样例] 自定义测试器：${cfg.sampleRunner}`);
    }
    // SPJ 题：目录里放了 checker.cpp / spj.cpp 就用它判定样例，而不是逐行比对
    let checkerExe = '';
    if (spj) {
      const checkerSource = findCheckerFile(folder, String(localMeta.checker || '') || undefined);
      if (checkerSource) {
        const suffix = process.platform === 'win32' ? '.exe' : '';
        checkerExe = path.join(tempDir, 'checker' + suffix);
        log(deps, `[SPJ] 用 ${path.basename(checkerSource)} 判定样例`);
        const built = await deps.workspace.compile(checkerSource, checkerExe);
        if (!built.ok) {
          log(deps, '[SPJ] checker 编译失败，退回逐行比较');
          log(deps, built.log.trim().slice(0, 1200));
          checkerExe = '';
        }
      } else {
        log(deps, '[SPJ] 未找到 checker.cpp / spj.cpp / judge.cpp，逐行比较仅供参考');
      }
    }

    let passed = 0;
    const results: SampleCaseResult[] = [];
    const timeoutMs = timeLimitMsOf(localMeta, cfg.timeLimit);
    if (timeoutMs !== cfg.timeLimit * 1000) {
      log(deps, `[时限] 用题目时限 ${fmtLimit(timeoutMs)}（设置 sevenfa4.timeLimit = ${cfg.timeLimit}s）`);
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `运行样例（${cases.length} 组）`, cancellable: true },
      async (progress, token) => {
        for (let i = 0; i < cases.length; i++) {
          if (token.isCancellationRequested) {
            break;
          }
          const item = cases[i];
          progress.report({ message: `${i + 1}/${cases.length} ${item.name}` });
          const input = fs.readFileSync(item.inputPath, 'utf8');
          const result = await deps.workspace.runWithIo(exe, input, timeoutMs, io);
          // 程序自己的 stderr 一律带到面板里（调试输出、运行时错误都在这里）
          const stderrText = result.stderr.trim() ? result.stderr.slice(0, 2000) : '';

          const sampleDir = path.dirname(item.inputPath);
          const stem = item.name.replace(/\.in$/i, '');
          let outFile = path.join(sampleDir, `${stem}.out`);
          if (item.expectedPath && path.resolve(outFile) === path.resolve(item.expectedPath)) {
            outFile = path.join(sampleDir, `${stem}.user.out`);
          }
          try {
            fs.writeFileSync(outFile, result.stdout, 'utf8');
            fs.writeFileSync(path.join(sampleDir, `${stem}.err`), result.stderr, 'utf8');
          } catch (error) {
            log(deps, `      [警告] 写入输出失败：${messageOf(error)}`);
          }

          if (result.error === 'TLE') {
            log(deps, `  [${i + 1}/${cases.length}] ${item.name}  TLE  >${fmtLimit(timeoutMs)}`);
            results.push({
              name: item.name,
              verdict: 'TLE',
              elapsed: result.elapsed,
              input: input.slice(0, 4000),
              message: `超过时限 ${fmtLimit(timeoutMs)} 还没跑完`,
              stderr: stderrText,
            });
            continue;
          }
          if (result.error === 'RE') {
            log(deps, `  [${i + 1}/${cases.length}] ${item.name}  RE  ${result.elapsed.toFixed(3)}s`);
            const firstErr = result.stderr.trim().split('\n')[0]?.slice(0, 200) || '';
            if (firstErr) {
              log(deps, '      stderr: ' + firstErr);
            }
            results.push({
              name: item.name,
              verdict: 'RE',
              elapsed: result.elapsed,
              input: input.slice(0, 4000),
              message: firstErr || '运行出错（没有 stderr 输出）',
              stderr: stderrText,
            });
            continue;
          }
          if (!item.expectedPath) {
            log(deps, `  [${i + 1}/${cases.length}] ${item.name}  运行完成  ${result.elapsed.toFixed(3)}s（无期望输出）`);
            log(deps, '      输出: ' + (result.stdout.trim().split('\n')[0]?.slice(0, 120) || '(空)'));
            results.push({
              name: item.name,
              verdict: 'NO_EXPECT',
              elapsed: result.elapsed,
              input: input.slice(0, 4000),
              actual: result.stdout.slice(0, 800),
              stderr: stderrText,
            });
            continue;
          }
          const expected = readTextAny(item.expectedPath);
          const verdict = cfg.sampleRunner
            ? await runCustomSampleChecker(cfg.sampleRunner, folder, {
              exe,
              input: item.inputPath,
              expected: item.expectedPath || '',
              output: outFile,
              checker: checkerExe,
              folder,
            })
            : checkerExe
              ? await runChecker(checkerExe, input, result.stdout, expected)
              : undefined;
          const ok = verdict ? verdict.ok : normalizeOutput(result.stdout) === normalizeOutput(expected);
          if (ok) {
            passed += 1;
            log(deps, `  [${i + 1}/${cases.length}] ${item.name}  AC${verdict ? '（checker）' : ''}  ${result.elapsed.toFixed(3)}s`);
            results.push({
              name: item.name,
              verdict: 'AC',
              elapsed: result.elapsed,
              input: input.slice(0, 4000),
              stderr: stderrText,
            });
          } else {
            const diff = firstDiffLine(expected, result.stdout);
            log(deps, `  [${i + 1}/${cases.length}] ${item.name}  ${spj ? '输出不同（SPJ）' : 'WA'}  ${result.elapsed.toFixed(3)}s`);
            if (verdict) {
              log(deps, `      checker: ${verdict.message}`);
            }
            log(deps, `      第 ${diff.line} 行  期望: ${diff.expected.slice(0, 120)}`);
            log(deps, `      第 ${diff.line} 行  实际: ${diff.actual.slice(0, 120)}`);
            results.push({
              name: item.name,
              verdict: 'WA',
              elapsed: result.elapsed,
              input: input.slice(0, 4000),
              expected: expected.slice(0, 800),
              actual: result.stdout.slice(0, 800),
              diffLine: diff.line,
              message: verdict ? verdict.message : (spj ? 'SPJ 判定输出不同' : '与期望输出不一致'),
              stderr: stderrText,
            });
          }
        }
      },
    );
    fs.rmSync(tempDir, { recursive: true, force: true });
    log(deps, `[结果] 通过 ${passed}/${cases.length}`);
    setSampleRun({ total: cases.length, passed, cases: results });
    // 直接开面板：通过/失败、每组差异都在界面上，不用翻输出
    void vscode.commands.executeCommand('sevenfa4.actions');
    vscode.window.showInformationMessage(
      passed === cases.length ? `样例全部通过（${passed}/${cases.length}）` : `样例通过 ${passed}/${cases.length}，详见面板`,
    );
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    setSampleRun({ total: 0, passed: 0, cases: [], error: messageOf(error) });
    void vscode.commands.executeCommand('sevenfa4.actions');
    vscode.window.showErrorMessage(messageOf(error));
  }
}

/** 只跑一组样例：带了索引直接跑（面板「只跑这组」），否则先选一组。 */
export async function cmdRunOneSample(deps: CommandDeps, uri?: vscode.Uri, indexArg?: unknown): Promise<void> {
  try {
    const picked = await sourceForLocal(deps, uri);
    if (!picked?.folder) {
      vscode.window.showWarningMessage('先打开题目目录里的代码文件，才知道样例在哪儿。');
      return;
    }
    const cases = deps.workspace.collectSamples(picked.folder);
    if (!cases.length) {
      vscode.window.showWarningMessage(`${path.join(picked.folder, 'samples')} 下还没有样例：先拉题，或用「添加 / 修改样例」自己建一组。`);
      return;
    }
    let index = Number(indexArg);
    if (!Number.isInteger(index) || index < 0 || index >= cases.length) {
      const pick = await vscode.window.showQuickPick(
        cases.map((item, i) => ({
          label: `#${i + 1} ${item.name}`,
          description: item.expectedPath ? `答案 ${path.basename(item.expectedPath)}` : '没有期望输出',
          index: i,
        })),
        { placeHolder: `只跑一组（共 ${cases.length} 组）`, matchOnDescription: true, ignoreFocusOut: true },
      );
      if (!pick) {
        return;
      }
      index = pick.index;
    }
    await cmdRunSamples(deps, uri, { onlyIndex: index });
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

function sampleStem(name: string): string {
  return name.replace(/\.in$/i, '');
}

/** 样例维护：新建一组（N.in / N.ans 左右打开）、改输入 / 改答案 / 只跑这组 / 删除。 */
export async function cmdEditSample(deps: CommandDeps, uri?: vscode.Uri, indexArg?: unknown): Promise<void> {
  try {
    const picked = await sourceForLocal(deps, uri);
    if (!picked?.folder) {
      vscode.window.showWarningMessage('先打开题目目录里的代码文件，才知道样例存哪儿。');
      return;
    }
    const folder = picked.folder;
    const sampleDir = path.join(folder, 'samples');
    fs.mkdirSync(sampleDir, { recursive: true });
    const cases = deps.workspace.collectSamples(folder);

    const openPair = async (inPath: string, ansPath: string): Promise<void> => {
      await vscode.window.showTextDocument(vscode.Uri.file(inPath), {
        preview: false,
        viewColumn: vscode.ViewColumn.One,
      });
      await vscode.window.showTextDocument(vscode.Uri.file(ansPath), {
        preview: false,
        viewColumn: vscode.ViewColumn.Two,
      });
    };

    const createSample = async (): Promise<void> => {
      let num = cases.reduce((max, item) => {
        const stem = sampleStem(item.name);
        return /^\d+$/.test(stem) ? Math.max(max, Number(stem)) : max;
      }, 0) + 1;
      while (fs.existsSync(path.join(sampleDir, `${num}.in`)) || fs.existsSync(path.join(sampleDir, `${num}.ans`))) {
        num += 1;
      }
      const inPath = path.join(sampleDir, `${num}.in`);
      const ansPath = path.join(sampleDir, `${num}.ans`);
      writeText(inPath, '');
      writeText(ansPath, '');
      log(deps, `[样例] 新建 #${num}：${inPath} / ${ansPath}`);
      await openPair(inPath, ansPath);
      vscode.window.showInformationMessage(`已新建样例 #${num}：左边填输入、右边填期望输出，保存后可「只跑这组」验证。`);
    };

    const editOne = async (index: number): Promise<void> => {
      const item = cases[index];
      const stem = sampleStem(item.name);
      const action = await vscode.window.showQuickPick(
        [
          { label: '$(edit) 编辑输入', id: 'in' },
          { label: '$(edit) 编辑期望输出', id: 'ans' },
          { label: '$(play) 只跑这组', id: 'run' },
          { label: '$(trash) 删除这组', id: 'del' },
        ],
        { placeHolder: `样例 #${index + 1}（${item.name}）`, ignoreFocusOut: true },
      );
      if (!action) {
        return;
      }
      if (action.id === 'run') {
        await cmdRunOneSample(deps, uri, index);
        return;
      }
      if (action.id === 'del') {
        const answer = await vscode.window.showWarningMessage(
          `删除样例 #${index + 1}（${item.name}）？相关 .ans / .out / .err 一起删掉。`,
          { modal: true },
          '删除',
        );
        if (answer !== '删除') {
          return;
        }
        for (const ext of ['.in', '.ans', '.out', '.err', '.exp', '.answer', '.user.out']) {
          const file = path.join(sampleDir, stem + ext);
          if (fs.existsSync(file)) {
            fs.rmSync(file, { force: true });
          }
        }
        log(deps, `[样例] 已删除 #${index + 1}（${stem}.*）`);
        vscode.window.showInformationMessage(`已删除样例 #${index + 1}`);
        return;
      }
      if (action.id === 'in') {
        await vscode.window.showTextDocument(vscode.Uri.file(item.inputPath), { preview: false });
        return;
      }
      const ansPath = item.expectedPath || path.join(sampleDir, `${stem}.ans`);
      if (!fs.existsSync(ansPath)) {
        writeText(ansPath, '');
      }
      await vscode.window.showTextDocument(vscode.Uri.file(ansPath), { preview: false });
    };

    const presetIndex = Number(indexArg);
    if (Number.isInteger(presetIndex) && presetIndex >= 0 && presetIndex < cases.length) {
      await editOne(presetIndex);
      return;
    }

    const items: Array<vscode.QuickPickItem & { mode: 'new' | 'case'; index?: number }> = [
      { label: '$(add) 新建样例', description: '生成 N.in / N.ans，左右并排打开', mode: 'new' },
      ...cases.map((item, i) => ({
        label: `${i + 1}. ${item.name}`,
        description: item.expectedPath ? `答案 ${path.basename(item.expectedPath)}` : '没有期望输出',
        mode: 'case' as const,
        index: i,
      })),
    ];
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: `样例（共 ${cases.length} 组，${sampleDir}）`,
      matchOnDescription: true,
      ignoreFocusOut: true,
    });
    if (!pick) {
      return;
    }
    if (pick.mode === 'new') {
      await createSample();
      return;
    }
    if (pick.index !== undefined) {
      await editOne(pick.index);
    }
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

/**
 * 面板里的样例直操作（照 CPH-NG 的测试点卡片：不用先按 ✎ 弹选择框）。
 * act: new（新建一组）/ in（改输入）/ ans（改期望输出）/ run（只跑这组）/ del（删除）
 */
export async function cmdSampleAction(deps: CommandDeps, uri?: vscode.Uri, act?: unknown, indexArg?: unknown): Promise<void> {
  try {
    const picked = await sourceForLocal(deps, uri);
    if (!picked?.folder) {
      vscode.window.showWarningMessage('先打开题目目录里的代码文件，才知道样例存哪儿。');
      return;
    }
    const folder = picked.folder;
    const sampleDir = path.join(folder, 'samples');
    fs.mkdirSync(sampleDir, { recursive: true });
    const cases = deps.workspace.collectSamples(folder);
    const action = String(act || '');

    if (action === 'new') {
      let num = cases.reduce((max, item) => {
        const stem = sampleStem(item.name);
        return /^\d+$/.test(stem) ? Math.max(max, Number(stem)) : max;
      }, 0) + 1;
      while (fs.existsSync(path.join(sampleDir, `${num}.in`)) || fs.existsSync(path.join(sampleDir, `${num}.ans`))) {
        num += 1;
      }
      const inPath = path.join(sampleDir, `${num}.in`);
      const ansPath = path.join(sampleDir, `${num}.ans`);
      writeText(inPath, '');
      writeText(ansPath, '');
      log(deps, `[样例] 新建 #${num}：${inPath} / ${ansPath}`);
      await vscode.window.showTextDocument(vscode.Uri.file(inPath), { preview: false, viewColumn: vscode.ViewColumn.One });
      await vscode.window.showTextDocument(vscode.Uri.file(ansPath), { preview: false, viewColumn: vscode.ViewColumn.Two });
      return;
    }

    const index = Number(indexArg);
    if (!Number.isInteger(index) || index < 0 || index >= cases.length) {
      throw new Error(`没有第 ${Number.isFinite(index) ? index + 1 : '?'} 组样例（共 ${cases.length} 组）`);
    }
    const item = cases[index];
    const stem = sampleStem(item.name);
    if (action === 'run') {
      await cmdRunOneSample(deps, uri, index);
      return;
    }
    if (action === 'in') {
      await vscode.window.showTextDocument(vscode.Uri.file(item.inputPath), { preview: false });
      return;
    }
    if (action === 'ans') {
      const ansPath = item.expectedPath || path.join(sampleDir, `${stem}.ans`);
      if (!fs.existsSync(ansPath)) {
        writeText(ansPath, '');
      }
      await vscode.window.showTextDocument(vscode.Uri.file(ansPath), { preview: false });
      return;
    }
    if (action === 'del') {
      const answer = await vscode.window.showWarningMessage(
        `删除样例 #${index + 1}（${item.name}）？相关 .ans / .out / .err 一起删掉。`,
        { modal: true },
        '删除',
      );
      if (answer !== '删除') {
        return;
      }
      for (const ext of ['.in', '.ans', '.out', '.err', '.exp', '.answer', '.user.out']) {
        const file = path.join(sampleDir, stem + ext);
        if (fs.existsSync(file)) {
          fs.rmSync(file, { force: true });
        }
      }
      log(deps, `[样例] 已删除 #${index + 1}（${stem}.*）`);
      return;
    }
    throw new Error(`未知的样例操作：${action}`);
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

const STRESS_HINTS: Record<'brute' | 'gen', string[]> = {
  brute: ['brute', 'baoli', 'bf', '暴力', 'wrong', 'naive'],
  gen: ['gen', 'maker', 'make', 'rand', 'data'],
};

/** SPJ 判定器：站上可能叫 checker.cpp，也可能叫 spj.cpp（大小写、前缀都兼容）。 */
function findCheckerFile(folder: string, configured?: string): string | undefined {
  if (configured) {
    const file = path.isAbsolute(configured) ? configured : path.join(folder, configured);
    if (fs.existsSync(file)) {
      return file;
    }
  }
  const files = fs.readdirSync(folder).filter((name) => CPP_EXTS.includes(path.extname(name).toLowerCase()));
  for (const hint of ['checker', 'spj', 'judge', 'chk']) {
    const hit = files.find((name) => name.toLowerCase().includes(hint));
    if (hit) {
      return path.join(folder, hit);
    }
  }
  return undefined;
}

function findStressFile(folder: string, kind: 'brute' | 'gen', exclude: string[]): string | undefined {
  const files = fs.readdirSync(folder)
    .filter((name) => CPP_EXTS.includes(path.extname(name).toLowerCase()))
    .filter((name) => !exclude.includes(name))
    // 别把 SPJ 判定器误当成暴力/生成器
    .filter((name) => !/checker|spj|judge|chk/i.test(name));
  for (const hint of STRESS_HINTS[kind]) {
    const hit = files.find((name) => name.toLowerCase().includes(hint));
    if (hit) {
      return path.join(folder, hit);
    }
  }
  return undefined;
}

/** 意见箱：读 feedback.jsonl，勾选已处理的从文件里删掉。 */
export async function cmdFeedback(deps: CommandDeps): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('sevenfa4');
  let file = String(cfg.get('feedbackFile') || '').trim();
  if (!file) {
    const guess = process.platform === 'win32' ? 'F:\\share\\feedback.jsonl' : '';
    if (guess && fs.existsSync(guess)) {
      file = guess;
    }
  }
  if (!file || !fs.existsSync(file)) {
    const picked = await vscode.window.showOpenDialog({
      filters: { 'feedback.jsonl': ['jsonl', 'json'] },
      openLabel: '选择 feedback.jsonl',
    });
    if (!picked?.length) {
      vscode.window.showWarningMessage('没找到意见文件，可在设置 sevenfa4.feedbackFile 里指定路径。');
      return;
    }
    file = picked[0].fsPath;
    await cfg.update('feedbackFile', file, vscode.ConfigurationTarget.Global);
  }
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) {
    vscode.window.showInformationMessage('意见箱是空的。');
    return;
  }
  const items = lines.map((line) => {
    try {
      const item = JSON.parse(line) as { time?: string; text?: string };
      return { label: String(item.text || line).slice(0, 120), description: String(item.time || ''), line };
    } catch {
      return { label: line.slice(0, 120), description: '', line };
    }
  });
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    placeHolder: `勾选已处理完的意见（共 ${lines.length} 条），确定后从文件里删掉`,
    matchOnDescription: true,
    ignoreFocusOut: true,
  });
  if (!picked?.length) {
    return;
  }
  const drop = new Set(picked.map((item) => item.line));
  const left = lines.filter((line) => !drop.has(line));
  fs.writeFileSync(file, left.length ? `${left.join('\n')}\n` : '', 'utf8');
  log(deps, `[意见箱] 删除 ${picked.length} 条，剩 ${left.length} 条（${file}）`);
  vscode.window.showInformationMessage(`已删除 ${picked.length} 条已处理意见，还剩 ${left.length} 条。`);
}

/** 设置编译参数（不再有固定 -std=）。 */
export async function cmdSetCompileArgs(deps: CommandDeps): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('sevenfa4');
  const value = await vscode.window.showInputBox({
    prompt: '编译参数（空格分隔，原样放在源码文件名之前）',
    value: settings().compileArgs,
    placeHolder: '-std=c++20 -O2 -pipe',
    ignoreFocusOut: true,
  });
  if (value === undefined) {
    return;
  }
  await cfg.update('compileArgs', value.trim(), vscode.ConfigurationTarget.Global);
  log(deps, `[编译] 参数已保存：${settings().compiler} ${value.trim()}`);
  vscode.window.showInformationMessage(`编译参数已保存：${value.trim() || '（空）'}`);
}

export async function cmdStress(deps: CommandDeps, uri?: vscode.Uri): Promise<void> {
  try {
    const picked = await sourceForLocal(deps, uri);
    if (!picked?.folder) {
      return;
    }
    const folder = picked.folder;
    // 正解优先用题目目录里那份主代码（meta.cpp / {short}.cpp）：
    // 在 gen.cpp 上点对拍时，别把生成器当成正解。
    const mainSource = deps.workspace.pickSource(folder);
    const solution = /(^|[\\/])(gen|maker|rand|brute|baoli|bf)\b/i.test(picked.source) && mainSource
      ? mainSource
      : picked.source;
    let brute = findStressFile(folder, 'brute', [path.basename(solution)]);
    if (!brute) {
      const chosen = await vscode.window.showOpenDialog({
        defaultUri: vscode.Uri.file(folder),
        filters: { '暴力代码': ['cpp', 'cc', 'cxx'] },
        canSelectMany: false,
        openLabel: '选择暴力代码',
      });
      brute = chosen?.[0]?.fsPath;
    }
    let gen = findStressFile(folder, 'gen', []);
    if (!gen) {
      const chosen = await vscode.window.showOpenDialog({
        defaultUri: vscode.Uri.file(folder),
        filters: { '数据生成器': ['cpp', 'cc', 'cxx'] },
        canSelectMany: false,
        openLabel: '选择数据生成器',
      });
      gen = chosen?.[0]?.fsPath;
    }
    if (!brute || !gen) {
      throw new Error('需要正解、暴力与数据生成器（文件名带 brute/baoli/bf、gen/maker/rand 可自动识别）');
    }
    const timesText = await vscode.window.showInputBox({
      prompt: '对拍轮数',
      value: String(settings().stressTimes),
      validateInput: (value) => (/^\d+$/.test(value) ? undefined : '请输入正整数'),
    });
    if (!timesText) {
      return;
    }
    const times = Math.max(1, Number(timesText));
    const io = deps.workspace.ioOf(folder);
    const cfg = settings();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), '7fa4-stress-'));
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const exes: Record<string, string> = {};
    for (const [key, source] of Object.entries({ sol: solution, brute, gen })) {
      const exe = path.join(tempDir, key + suffix);
      log(deps, `[编译] ${path.basename(source)}`);
      const compiled = await deps.workspace.compile(source, exe);
      if (!compiled.ok) {
        log(deps, `[编译失败] ${path.basename(source)}`);
        log(deps, compiled.log.trim().slice(0, 2000));
        deps.output.show(true);
        throw new Error(`编译失败：${path.basename(source)}`);
      }
      exes[key] = exe;
    }

    // SPJ 题目：目录里放了 checker.cpp 就用它判定（testlib 约定：exit code 0 = 通过）
    const stressMeta = deps.workspace.readMeta(folder);
    const spj = isSpecialJudge(String(stressMeta.judge || '')) || stressMeta.spj === true;
    let checker = '';
    if (spj) {
      const checkerSource = findCheckerFile(folder, String(stressMeta.checker || '') || undefined);
      if (checkerSource) {
        checker = path.join(tempDir, 'checker' + suffix);
        log(deps, `[SPJ] 用 ${path.basename(checkerSource)} 判定`);
        const built = await deps.workspace.compile(checkerSource, checker);
        if (!built.ok) {
          log(deps, '[SPJ] checker 编译失败，退回逐行比较');
          log(deps, built.log.trim().slice(0, 1200));
          checker = '';
        }
      } else {
        log(deps, `[SPJ] 评测方式是「${String(stressMeta.judge || 'Special Judge')}」但目录里没有 checker.cpp / spj.cpp，按逐行比较（可能误判）`);
      }
    }

    const failDir = path.join(folder, 'stress');
    let failed = false;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `对拍 ${times} 轮`, cancellable: true },
      async (progress, token) => {
        for (let i = 1; i <= times; i++) {
          if (token.isCancellationRequested || failed) {
            break;
          }
          progress.report({ message: `${i}/${times}` });
          const stressLimitMs = timeLimitMsOf(deps.workspace.readMeta(folder), cfg.timeLimit);
        const generated = await deps.workspace.runWithIo(exes.gen, '', stressLimitMs, io, [String(i)], true);
          if (generated.error) {
            throw new Error(`生成器第 ${i} 轮失败：${generated.error}`);
          }
          const got = await deps.workspace.runWithIo(exes.sol, generated.stdout, stressLimitMs, io);
          if (got.error) {
            saveStressCase(failDir, i, generated.stdout, got.stdout, '', `正解 ${got.error}`);
            failed = true;
            log(deps, `  [${i}] 正解 ${got.error}，用例已保存`);
            break;
          }
          const want = await deps.workspace.runWithIo(exes.brute, generated.stdout, stressLimitMs, io);
          if (want.error) {
            log(deps, `  [${i}] 暴力 ${want.error}，跳过（可能太慢或数据超范围）`);
            continue;
          }
          let same = normalizeOutput(got.stdout) === normalizeOutput(want.stdout);
          let reason = '';
          if (checker) {
            const verdict = await runChecker(checker, generated.stdout, got.stdout, want.stdout);
            same = verdict.ok;
            reason = verdict.message;
          }
          if (!same) {
            const diff = firstDiffLine(want.stdout, got.stdout);
            saveStressCase(failDir, i, generated.stdout, got.stdout, want.stdout,
              checker ? `checker 判错：${reason}` : `第 ${diff.line} 行不同`);
            failed = true;
            log(deps, `  [${i}] 发现差异${checker ? `（checker: ${reason}）` : `（第 ${diff.line} 行）`}`);
            log(deps, `      暴力: ${diff.expected.slice(0, 200)}`);
            log(deps, `      正解: ${diff.actual.slice(0, 200)}`);
            log(deps, `[保存] 用例 -> ${path.join(failDir, `fail${i}`)}`);
            break;
          }
          if (i % 50 === 0 || i === times) {
            log(deps, `  [${i}/${times}] 一致`);
          }
        }
      },
    );
    fs.rmSync(tempDir, { recursive: true, force: true });
    deps.output.show(true);
    if (failed) {
      vscode.window.showWarningMessage(
        '对拍发现差异，用例已保存到 stress/ 目录',
        '打开目录',
      ).then((action) => {
        if (action === '打开目录') {
          void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.join(folder, 'stress')));
        }
      });
    } else {
      vscode.window.showInformationMessage('对拍通过：所有轮次正解与暴力一致');
    }
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

/** 跑 SPJ checker：checker <input> <contestant_output> <answer>，退出码 0 视为通过。 */
function runChecker(checker: string, input: string, output: string, answer: string): Promise<{ ok: boolean; message: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '7fa4-checker-'));
  const inputFile = path.join(dir, 'input.txt');
  const outputFile = path.join(dir, 'output.txt');
  const answerFile = path.join(dir, 'answer.txt');
  fs.writeFileSync(inputFile, input, 'utf8');
  fs.writeFileSync(outputFile, output, 'utf8');
  fs.writeFileSync(answerFile, answer, 'utf8');
  return new Promise((resolve) => {
    const child = spawn(checker, [inputFile, outputFile, answerFile], { windowsHide: true });
    let text = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    child.on('error', (error) => resolve({ ok: false, message: messageOf(error) }));
    child.on('close', (code) => {
      resolve({ ok: code === 0, message: text.trim().split('\n').pop()?.slice(0, 160) || `exit ${String(code)}` });
    });
  });
}

/** 自定义样例测试器：退出码 0 = AC；占位符 {exe} {input} {expected} {output} {checker} {folder}。 */
function runCustomSampleChecker(
  command: string,
  cwd: string,
  vars: Record<string, string>,
): Promise<{ ok: boolean; message: string }> {
  const expanded = command.replace(
    /\{(exe|input|expected|output|checker|folder)\}/g,
    (whole, key: string) => vars[key] ?? whole,
  );
  return new Promise((resolve) => {
    const child = spawn(expanded, { shell: true, cwd, windowsHide: true });
    let text = '';
    child.stdout?.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    child.on('error', (error) => resolve({ ok: false, message: messageOf(error) }));
    child.on('close', (code) => resolve({
      ok: code === 0,
      message: text.trim().split('\n').pop()?.slice(0, 160) || `exit ${String(code)}`,
    }));
  });
}

function saveStressCase(failDir: string, index: number, input: string, solOut: string, bruteOut: string, note: string): void {
  const caseDir = path.join(failDir, `fail${index}`);
  fs.mkdirSync(caseDir, { recursive: true });
  fs.writeFileSync(path.join(caseDir, '1.in'), input, 'utf8');
  fs.writeFileSync(path.join(caseDir, 'sol.out'), solOut, 'utf8');
  if (bruteOut) {
    fs.writeFileSync(path.join(caseDir, 'brute.out'), bruteOut, 'utf8');
  }
  writeText(path.join(caseDir, 'note.txt'), note + '\n');
}

// ---------------------------------------------------------------- 提交记录

export async function cmdOpenSubmission(deps: CommandDeps, sidArg?: unknown): Promise<void> {
  try {
    const sid = asSubmissionId(sidArg) || await vscode.window.showInputBox({ prompt: '提交编号', ignoreFocusOut: true });
    if (!sid) {
      return;
    }
    const client = await deps.session.connect();
    const item = await client.submissionItem(sid);
    if (!item) {
      vscode.window.showWarningMessage(`没有找到提交 #${sid}（可能是比赛内提交）`);
      return;
    }
    const info = item.info || {};
    const state = resultState(item);
    const summary = `#${sid}  ${state.text} · ${state.score} 分 · ${state.time ?? 0} ms · ${state.memory ?? 0} KB`;
    log(deps, `[提交] #${info.submissionId}  ${info.problemEid || ''} ${info.problemName || ''}`);
    log(deps, `[信息] ${info.language || ''}  ${info.codeSize || 0} 字符  提交 ${info.submitTime || ''}`);
    log(deps, `[状态] ${state.text}  分数 ${state.score}  用时 ${state.time ?? 0} ms  内存 ${state.memory ?? 0} KB`);

    // 探测详情页（不带 confirm=1）：站点对「未通过题目 / 别人的提交」会先给帮助提示页，
    // 只有 confirm=1 才算真看了。这里只判断有没有被拦，不替用户确认——
    // 需要确认时面板里只画概要，把「查看具体数据」按钮交给用户自己按。
    let probe: SubmissionDetailProbe | undefined;
    try {
      probe = await client.submissionDetail(sid);
    } catch (error) {
      log(deps, `[提交] 详情页探测失败：${messageOf(error)}`);
    }
    if (probe?.needConfirm) {
      log(deps, `[提交] #${sid} 站点要求先确认${probe.hintLevel || '帮助'}，面板里只显示概要`);
    }

    // 「查看代码」：同样先不带 confirm=1，未通过题目的提交会先撞「二级帮助」提示页
    const openCode = async (): Promise<string> => {
      let code: string;
      try {
        code = await client.submissionCode(sid);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== HINT_CONFIRM_REQUIRED) {
          throw error;
        }
        const answer = await vscode.window.showWarningMessage(
          `#${sid} 的代码受站点帮助限制：这次查看会记为二级/三级帮助，留下查看记录，可能影响评级。仍然查看？`,
          { modal: true },
          '确认查看',
        );
        if (answer !== '确认查看') {
          log(deps, `[提交] #${sid} 需要二级帮助确认，已取消查看代码`);
          return '已取消查看代码';
        }
        code = await client.submissionCode(sid, true);
      }
      const language = String(info.language || '').toLowerCase();
      const document = await vscode.workspace.openTextDocument({
        content: code,
        language: language.includes('cpp') || language.includes('c++') ? 'cpp' : 'plaintext',
      });
      await vscode.window.showTextDocument(document, { preview: true });
      return '已打开代码';
    };

    const changeSubmission = async (act: 'revoke' | 'delete'): Promise<string> => {
      const label = act === 'revoke' ? '作废' : '删除';
      const confirm = await vscode.window.showWarningMessage(
        `确定${label}提交 #${sid}？${act === 'delete' ? '删除后记录无法再访问。' : '作废只是评测作废。'}`,
        { modal: true },
        label,
      );
      if (confirm !== label) {
        return '已取消';
      }
      const response = await client.submissionAction(sid, act === 'revoke' ? 'revoke' : 'deleted');
      const ok = (response.status >= 300 && response.status < 400)
        || (response.status === 200 && !response.text.includes('错误 - 7FA4'));
      if (!ok) {
        throw new Error(`${label}被拒绝：${stripTags(response.text).slice(0, 200)}`);
      }
      log(deps, `[提交] 已${label} #${sid}`);
      await deps.submissions.reload();
      return `已${label} #${sid}`;
    };

    // 先内部打开提交详情（模仿站点原生页面），操作按钮都在详情里，不再弹 QuickPick
    let opened = false;
    try {
      opened = await openSubmissionPanel(deps.context, client, client.base, String(sid), summary, {
        summary: item,
        probe,
        onAction: async (act) => (act === 'code' ? openCode() : changeSubmission(act)),
      });
    } catch (error) {
      log(deps, `[提交] 详情页内部打开失败：${messageOf(error)}`);
    }
    if (!opened) {
      log(deps, `[提交] 内部详情页不可用，改用浏览器：${client.base}/submission/${sid}`);
      await vscode.env.openExternal(vscode.Uri.parse(`${client.base}/submission/${sid}`));
    }
  } catch (error) {
    vscode.window.showErrorMessage(messageOf(error));
  }
}

// ---------------------------------------------------------------- 其他

export async function cmdEditTemplate(deps: CommandDeps): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('sevenfa4');
  const configured = String(cfg.get('template') || '').trim();
  const base = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || deps.context.globalStorageUri.fsPath;
  // 配置的路径优先；没了就按常见落点自动找回（插件更新会删掉旧模板文件）
  const found = templateCandidates(configured, deps.context)
    .map((file) => (path.isAbsolute(file) ? file : path.join(base, file)))
    .find((file) => fs.existsSync(file));
  const absolute = found || path.join(base, 'templates', 'template.cpp');
  if (!fs.existsSync(absolute)) {
    writeText(absolute, DEFAULT_TEMPLATE);
  }
  const value = vscode.workspace.workspaceFolders?.length && absolute.startsWith(base)
    ? path.relative(base, absolute).replace(/\\/g, '/')
    : absolute;
  await cfg.update('template', value, vscode.ConfigurationTarget.Global);
  const document = await vscode.workspace.openTextDocument(absolute);
  await vscode.window.showTextDocument(document);
  vscode.window.showInformationMessage(`代码模板：${absolute}`);
}

/** 打开 L 教程（讲义/视频课）：有视频就在面板里直接播放。 */
export async function cmdOpenLesson(deps: CommandDeps, metaArg?: unknown): Promise<void> {
  try {
    const meta = (metaArg || {}) as ProblemMeta;
    const pid = String(meta.id || '');
    if (!pid) {
      vscode.window.showWarningMessage('没有指定教程');
      return;
    }
    const client = await deps.session.connect();
    const resolved: ProblemMeta = meta.no ? meta : { ...meta, id: pid };
    await openLessonPanel(deps.context, client, client.base, resolved);
  } catch (error) {
    log(deps, `[教程] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

/** 站点题目页里的「题解 / 题解视频」等二级帮助；查看会被站点记录，先确认。 */
export async function cmdProblemHelp(deps: CommandDeps, refArg?: unknown): Promise<void> {
  const ref = asProblemRef(refArg);
  let pid = ref?.pid || '';
  if (!pid) {
    const file = activeFile();
    if (file) {
      pid = String(deps.workspace.readMeta(path.dirname(file)).id || '');
    }
  }
  if (!pid) {
    const token = await askToken();
    if (!token) {
      return;
    }
    pid = token;
  }
  try {
    const client = await deps.session.connect();
    if (!/^\d+$/.test(pid)) {
      pid = (await client.resolveProblem(pid)).pid;
    }
    const hints = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `读取 #${pid} 的题解入口`, cancellable: false },
      () => client.problemHints(pid),
    );
    if (!hints.length) {
      vscode.window.showInformationMessage(`#${pid} 没有题解/帮助内容`);
      return;
    }
    const picked = await vscode.window.showQuickPick(
      hints.map((hint) => ({ label: `$(lightbulb) ${hint.title}`, description: `#${hint.id}`, hint })),
      { placeHolder: `题目 #${pid} 的题解与帮助`, ignoreFocusOut: true },
    );
    if (!picked) {
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      '站点规定：未通过题目前查看提示会降低评级，且会记录查看时间。确定查看？',
      { modal: true },
      '查看题解',
    );
    if (confirm !== '查看题解') {
      return;
    }
    const hint = await client.problemHint(picked.hint.id);
    const raw = hint.description || '';
    const looksLikeHtml = /<\/?(?:p|div|br|img|pre|table|h[1-6]|strong|em|b|i|li|ul|ol|span|a|blockquote|code)\b/i.test(raw);
    let markdown = looksLikeHtml ? htmlToText(raw) : raw;
    if (!markdown.trim()) {
      markdown = '（该题解正文为空）';
    }
    if (hint.solutionId) {
      markdown += `\n\n[下载题解文件](${client.base}/problem-hint/${hint.id}/solution/solution)\n`;
    }
    if (hint.videoId) {
      markdown += `\n[观看题解视频](${client.base}/problem-hint/${hint.id}/video)\n`;
    }
    if (hint.watchTimeShow) {
      markdown += `\n> 站点记录的查看时间：${hint.watchTimeShow}\n`;
    }
    StatementPanel.show(deps.context, `${picked.hint.title}（#${pid}）`, markdown, {
      url: `${client.base}/problem/${pid}`,
      subtitle: `题解 #${picked.hint.id}`,
      key: `hint:${pid}:${picked.hint.id}:${picked.hint.title}`,
    });
    log(deps, `[题解] #${pid} ${picked.hint.title}（hint ${picked.hint.id}）`);
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

export function cmdOpenSettings(): void {
  void vscode.commands.executeCommand('workbench.action.openSettings', 'sevenfa4');
}

/** 打开扩展自带的使用说明（VSIX 里打包的 README），顺便展示加载进度。 */
export async function cmdHelp(deps: CommandDeps): Promise<void> {
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '加载 7FA4 帮助', cancellable: false },
    async (progress) => {
      progress.report({ message: '读取使用说明' });
      let markdown = '';
      const base = deps.context.extensionUri.fsPath;
      for (const file of [path.join(base, 'README.md'), path.join(base, '..', 'README.md')]) {
        if (fs.existsSync(file)) {
          markdown = readTextAny(file);
          break;
        }
      }
      if (!markdown) {
        markdown = [
          '# 7FA4 插件',
          '',
          '- 点状态栏「7FA4」登录，侧边栏题目树可刷新/搜索/拉取',
          '- 编辑器右上角：跑样例 / 提交 / 对拍',
          '- 命令面板输入 `7FA4` 查看全部命令，设置里搜 `sevenfa4`',
          '',
          '完整说明见项目 README.md。',
        ].join('\n');
      }
      StatementPanel.show(deps.context, '7FA4 帮助', markdown, { key: 'help:main' });
      log(deps, '[帮助] 已打开使用说明');
    },
  );
}

/**
 * 原 CLI 的 get / post / raw：不带浏览器直接对站点发一次请求，
 * 结果开成一个只读文档，方便复制。参数可以是相对路径（如 /user/2194）或完整 URL。
 */
export async function cmdHttpRequest(deps: CommandDeps): Promise<void> {
  const client = deps.session.current || (await deps.session.connect());
  const method = await vscode.window.showQuickPick(['GET', 'POST'], { placeHolder: '请求方法' });
  if (!method) {
    return;
  }
  const target = await vscode.window.showInputBox({
    prompt: '路径或完整 URL（例如 /user/2194、/problem/123/statistics）',
    value: '/',
    ignoreFocusOut: true,
  });
  if (!target) {
    return;
  }
  let body: string | undefined;
  if (method === 'POST') {
    body = await vscode.window.showInputBox({
      prompt: '请求体（a=1&b=2 形式，可留空）',
      ignoreFocusOut: true,
    });
    if (body === undefined) {
      return;
    }
  }
  const result = await client.raw(method, target, body || undefined);
  log(deps, `[请求] ${method} ${result.url} -> ${result.status}（${result.text.length} 字符）`);
  const document = await vscode.workspace.openTextDocument({
    content: `/* ${method} ${result.url} -> HTTP ${result.status} */\n\n${result.text}`,
    language: /json/i.test(result.text.slice(0, 200)) ? 'json' : 'html',
  });
  await vscode.window.showTextDocument(document, { preview: true });
}

// ---------------------------------------------------------------- 上传（SFTPGo 5308）

function activeAnyFile(): string | undefined {
  const uri = activeFileUri();
  return uri && uri.scheme === 'file' ? uri.fsPath : undefined;
}

/** 登录 5308；成功后把密码缓存进 SecretStorage。 */
async function sftpgoLogin(deps: CommandDeps): Promise<{ client: SftpGoClient; user: string }> {
  const auth = await resolveSftpGoAuth(deps.secrets, deps.session.host, { interactive: true });
  const hosts = sftpgoHosts(auth.host);
  const key = sftpgoSecretKey(auth.host, auth.port, auth.user);
  let connected: { client: SftpGoClient; host: string };
  try {
    connected = await connectSftpGo(hosts, auth.port, auth.user, auth.password);
  } catch (error) {
    await deps.secrets.delete(key);
    throw new Error(
      `连不上 SFTPGo（试过 ${hosts.join(' / ')}:${auth.port}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const client = connected.client;
  await deps.secrets.store(key, auth.password);
  return { client, user: auth.user };
}

/** 上传文件到 5308（SFTPGo Web 端），对应 CLI 的 sftp put / upload.py 的 SFTP 部分。 */
export async function cmdUpload(deps: CommandDeps, uriArg?: unknown): Promise<void> {
  try {
    const candidate = uriArg as { scheme?: string; fsPath?: string } | undefined;
    const fromArg = candidate && candidate.scheme === 'file' && typeof candidate.fsPath === 'string'
      ? candidate.fsPath
      : undefined;
    let file = fromArg || activeAnyFile();
    if (!file) {
      const picked = await vscode.window.showOpenDialog({ openLabel: '选择要上传的文件', canSelectMany: false });
      if (!picked?.length) {
        return;
      }
      file = picked[0].fsPath;
    }
    if (!fs.existsSync(file)) {
      throw new Error(`文件不存在：${file}`);
    }
    const size = fs.statSync(file).size;
    const dir = (settings().uploadDir || '').replace(/\/+$/, '');
    const suggested = `${dir}/${path.basename(file)}`;
    const remote = await vscode.window.showInputBox({
      prompt: '远程路径（5308 上的绝对路径）',
      value: suggested,
      valueSelection: [dir.length + 1, suggested.length],
      ignoreFocusOut: true,
    });
    if (!remote) {
      return;
    }
    if (!remote.startsWith('/')) {
      throw new Error('远程路径要以 / 开头（如 /a.cpp）');
    }

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '7FA4 上传', cancellable: false },
      async (progress) => {
        progress.report({ message: '登录 SFTPGo…' });
        const { client, user } = await sftpgoLogin(deps);
        try {
          progress.report({ message: `${path.basename(file!)}（${(size / 1024).toFixed(1)} KB）→ ${remote}` });
          const result = await client.upload(remote, fs.readFileSync(file!));
          log(deps, `[上传] ${file} -> ${client.base}${remote}（${user}，${result.message}）`);
          const action = await vscode.window.showInformationMessage(`已上传 ${remote}`, '打开网页');
          if (action === '打开网页') {
            await vscode.env.openExternal(vscode.Uri.parse(client.webUrl(remote)));
          }
        } finally {
          client.dispose();
        }
      },
    );
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

// ---------------------------------------------------------------- 提交筛选

export async function applyFilter(deps: CommandDeps, filter: SubmissionFilter): Promise<void> {
  await deps.submissions.setFilter(filter);
  await deps.context.workspaceState.update('sevenfa4.submissionFilter', filter);
  const desc = hasFilter(filter) ? `筛选：${describePlain(filter)}` : '已清除筛选';
  vscode.window.showInformationMessage(`提交记录${desc}`);
}

function describePlain(filter: SubmissionFilter): string {
  const parts: string[] = [];
  if (filter.problem_id) {
    parts.push(`题目 ${filter.problem_id}`);
  }
  if (filter.submitter) {
    parts.push(`提交者 ${filter.submitter}`);
  }
  if (filter.status) {
    parts.push(filter.status);
  }
  if (filter.language) {
    parts.push(filter.language);
  }
  if (filter.min_score || filter.max_score) {
    parts.push(`分数 ${filter.min_score || '0'}~${filter.max_score || '∞'}`);
  }
  return parts.join('，');
}

const STATUS_CHOICES = [
  'Accepted',
  'Partially Accepted',
  'Wrong Answer',
  'Time Limit Exceeded',
  'Memory Limit Exceeded',
  'Runtime Error',
  'Compile Error',
  'System Error',
];

const LANGUAGE_CHOICES = ['cpp17', 'cpp14', 'cpp11', 'cpp98', 'c', 'c11', 'python3', 'java'];

/** 自定义输入：先给一排预设，最后一项允许手填。 */
async function pickOrInput(title: string, presets: string[], current?: string): Promise<string | undefined> {
  const picked = await vscode.window.showQuickPick(
    [
      ...presets.map((preset) => ({ label: preset, description: preset === current ? '当前' : '' })),
      { label: '$(edit) 自定义…', description: '' },
      { label: '$(clear-all) 不限', description: '' },
    ],
    { placeHolder: `${title}（Esc 取消）`, ignoreFocusOut: true },
  );
  if (!picked) {
    return undefined;
  }
  if (picked.label.startsWith('$(clear-all)')) {
    return '';
  }
  if (picked.label.startsWith('$(edit)')) {
    return vscode.window.showInputBox({ prompt: title, value: current || '', ignoreFocusOut: true });
  }
  return picked.label;
}

/** 提交筛选器：题目/提交者/状态/语言/分数范围，和 CLI 的 submissions 参数一致。 */
export async function cmdFilterSubmissions(deps: CommandDeps): Promise<void> {
  const filter: SubmissionFilter = { ...deps.submissions.filter };
  for (;;) {
    const pick = await vscode.window.showQuickPick([
      { label: '$(symbol-numeric) 题目', description: filter.problem_id || '不限', id: 'problem_id' },
      { label: '$(person) 提交者', description: filter.submitter || '不限', id: 'submitter' },
      { label: '$(trophy) 比赛 ID', description: filter.contest_id || '不限', id: 'contest_id' },
      { label: '$(check) 状态', description: filter.status || '不限', id: 'status' },
      { label: '$(code) 语言', description: filter.language || '不限', id: 'language' },
      {
        label: '$(dashboard) 分数范围',
        description: filter.min_score || filter.max_score ? `${filter.min_score || '0'} ~ ${filter.max_score || '∞'}` : '不限',
        id: 'score',
      },
      { label: '$(check-all) 应用筛选', id: 'apply' },
      { label: '$(clear-all) 清除筛选', id: 'clear' },
    ], { placeHolder: '选择要改的筛选项', ignoreFocusOut: true });

    if (!pick) {
      return;
    }
    if (pick.id === 'apply') {
      await applyFilter(deps, filter);
      return;
    }
    if (pick.id === 'clear') {
      await applyFilter(deps, {});
      return;
    }
    if (pick.id === 'problem_id') {
      const value = await vscode.window.showInputBox({
        prompt: '题目 ID 或题号（留空不筛）',
        value: filter.problem_id || '',
        ignoreFocusOut: true,
      });
      if (value === undefined) {
        continue;
      }
      if (!value.trim()) {
        delete filter.problem_id;
        continue;
      }
      try {
        const client = await deps.session.connect();
        const token = value.trim();
        filter.problem_id = /^\d+$/.test(token) ? token : (await client.resolveProblem(token)).pid;
      } catch (error) {
        vscode.window.showErrorMessage(messageOf(error));
      }
      continue;
    }
    if (pick.id === 'submitter') {
      const value = await vscode.window.showInputBox({
        prompt: '提交者账号（留空不筛）',
        value: filter.submitter || '',
        placeHolder: deps.session.current?.username || '学号',
        ignoreFocusOut: true,
      });
      if (value === undefined) {
        continue;
      }
      if (value.trim()) {
        filter.submitter = value.trim();
      } else {
        delete filter.submitter;
      }
      continue;
    }
    if (pick.id === 'contest_id') {
      const value = await vscode.window.showInputBox({
        prompt: '比赛 ID（留空不筛）',
        value: filter.contest_id || '',
        placeHolder: '例如 1234',
        ignoreFocusOut: true,
      });
      if (value === undefined) {
        continue;
      }
      if (value.trim()) {
        filter.contest_id = value.trim();
      } else {
        delete filter.contest_id;
      }
      continue;
    }
    if (pick.id === 'status') {
      const value = await pickOrInput('状态', STATUS_CHOICES, filter.status);
      if (value === undefined) {
        continue;
      }
      if (value) {
        filter.status = value;
      } else {
        delete filter.status;
      }
      continue;
    }
    if (pick.id === 'language') {
      const value = await pickOrInput('语言', LANGUAGE_CHOICES, filter.language);
      if (value === undefined) {
        continue;
      }
      if (value) {
        filter.language = value;
      } else {
        delete filter.language;
      }
      continue;
    }
    const min = await vscode.window.showInputBox({
      prompt: '最低分（留空不限）',
      value: filter.min_score || '',
      ignoreFocusOut: true,
    });
    if (min === undefined) {
      continue;
    }
    const max = await vscode.window.showInputBox({
      prompt: '最高分（留空不限）',
      value: filter.max_score || '',
      ignoreFocusOut: true,
    });
    if (max === undefined) {
      continue;
    }
    if (min.trim()) {
      filter.min_score = min.trim();
    } else {
      delete filter.min_score;
    }
    if (max.trim()) {
      filter.max_score = max.trim();
    } else {
      delete filter.max_score;
    }
  }
}

export async function cmdClearSubmissionFilter(deps: CommandDeps): Promise<void> {
  if (!hasFilter(deps.submissions.filter)) {
    vscode.window.showInformationMessage('当前没有筛选条件');
    return;
  }
  await applyFilter(deps, {});
}

/** 只看自己的提交（再执行一次取消）。 */
export async function cmdOnlyMySubmissions(deps: CommandDeps): Promise<void> {
  const filter: SubmissionFilter = { ...deps.submissions.filter };
  if (filter.submitter) {
    delete filter.submitter;
  } else {
    const me = deps.session.current?.username || (await vscode.window.showInputBox({
      prompt: '只看谁的提交（学号）',
      ignoreFocusOut: true,
    }));
    if (!me) {
      return;
    }
    filter.submitter = me;
  }
  await applyFilter(deps, filter);
}

/** 打开某个用户的主页：榜单行点击、提交记录右键都走这里。 */
export async function cmdOpenUserPage(deps: CommandDeps, target?: unknown): Promise<void> {
  let uid = '';
  if (typeof target === 'string' || typeof target === 'number') {
    uid = String(target);
  } else {
    const info = (target as { item?: { info?: Record<string, unknown> } } | undefined)?.item?.info;
    uid = String(info?.uid ?? info?.userId ?? '');
  }
  const base = deps.session.current?.base;
  if (!/^\d+$/.test(uid)) {
    vscode.window.showWarningMessage('这条记录没带用户 ID，打不开主页。');
    return;
  }
  if (!base) {
    vscode.window.showWarningMessage('先登录 7FA4。');
    return;
  }
  // 先试着在编辑器旁用 Webview 打开（带登录态抓页面），不行再退回浏览器
  try {
    const client = await deps.session.connect();
    if (await openUserPage(deps.context, client, client.base || base, uid)) {
      return;
    }
    log(deps, `[用户主页] 站内打开失败（HTTP 非 200），改用浏览器：${base}/user/${uid}`);
  } catch (error) {
    log(deps, `[用户主页] 站内打开失败：${messageOf(error)}`);
  }
  await vscode.env.openExternal(vscode.Uri.parse(`${base}/user/${uid}`));
}

/** 递归删除目录，返回没删掉的路径（空数组 = 全干净）。 */
function removeDirHard(dir: string): string[] {
  const left: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [dir];
  }
  for (const name of names) {
    const target = path.join(dir, name);
    try {
      const stat = fs.lstatSync(target);
      if (stat.isDirectory()) {
        left.push(...removeDirHard(target));
      } else {
        try {
          fs.chmodSync(target, 0o666);
        } catch {
          // chmod 失败也照删
        }
        fs.unlinkSync(target);
      }
    } catch {
      left.push(target);
    }
  }
  try {
    fs.rmdirSync(dir);
  } catch {
    left.push(dir);
  }
  return left;
}

/** 把题目从本地删掉：只删题目目录，站点上的题目与提交都不动。 */
export async function cmdDeleteLocalProblem(deps: CommandDeps, refArg?: unknown): Promise<void> {
  const ref = asProblemRef(refArg);
  if (!ref || !ref.pid) {
    vscode.window.showWarningMessage('在侧边栏题目上右键选择「删除本地题目」。');
    return;
  }
  if (!ref.localDir) {
    vscode.window.showInformationMessage(`「${ref.label}」还没拉到本地，没有可删的文件。`);
    return;
  }
  const dir = ref.localDir;
  if (!fs.existsSync(dir)) {
    vscode.window.showInformationMessage(`目录已经不在了：${dir}`);
    deps.problems.refresh();
    return;
  }
  const answer = await vscode.window.showWarningMessage(
    `删除本地题目「${ref.label}」？`,
    {
      modal: true,
      detail: `会删掉整个目录（代码、样例、题面都在里面）：\n${dir}\n\n站点上的题目和提交记录不受影响，之后还能重新拉取。`,
    },
    '删除',
  );
  if (answer !== '删除') {
    return;
  }
  try {
    // 递归删干净：Windows 上只读文件 / 还开着的编辑器会让 rmSync 静默留下空目录（以前剩的 samples 就是这样）
    const left = removeDirHard(dir);
    if (left.length) {
      vscode.window.showWarningMessage(`有 ${left.length} 个文件没删掉（可能被占用），已列在输出里。`, '打开输出');
      left.slice(0, 20).forEach((file) => log(deps, `[删除] 残留：${file}`));
    }
  } catch (error) {
    vscode.window.showErrorMessage(`删除失败：${messageOf(error)}`);
    return;
  }
  deps.problems.refresh();
  vscode.window.showInformationMessage(`已删除本地题目：${path.basename(dir)}`);
}

// ---------------------------------------------------------------- 环境自检

function runCapture(command: string, args: string[], timeoutMs = 4000): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const finish = (ok: boolean) => {
      if (!settled) {
        settled = true;
        resolve({ ok, text: output.trim() });
      }
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { windowsHide: true });
    } catch (error) {
      resolve({ ok: false, text: messageOf(error) });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(false);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      output += messageOf(error);
      finish(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code === 0);
    });
  });
}

function tcpProbe(host: string, port: number, timeoutMs = 2500): Promise<boolean> {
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

/** 环境自检：Linux 机房（无 keyring / 没装 g++）时用这个定位问题。 */
export async function cmdDoctor(deps: CommandDeps): Promise<void> {
  const cfg = settings();
  const line = (text: string) => log(deps, text);

  line('==== 7FA4 环境自检 ====');
  line(`[系统] ${process.platform} ${process.arch}  Node ${process.version}  VS Code ${vscode.version}`);
  line(`[工作区] ${vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '（未打开文件夹，题目会落到扩展存储目录）'}`);
  line(`[题目目录] ${deps.workspace.root}`);
  line(`[设置] 站点 ${cfg.host}:${cfg.port}  编译器 ${cfg.compiler}  语言 ${cfg.language}`);

  const gcc = await runCapture(cfg.compiler, ['--version']);
  line(gcc.ok ? `[编译器] ${gcc.text.split('\n')[0]}` : `[编译器] 不可用（${gcc.text.split('\n')[0] || cfg.compiler}）—— Linux 装 build-essential，Windows 装 MinGW`);

  const python = await runCapture(process.platform === 'win32' ? 'python' : 'python3', ['--version']);
  line(python.ok ? `[Python] ${python.text.split('\n')[0]}（「运行 CLI 命令」可用）` : '[Python] 未找到 python3（只用扩展原生功能可以忽略）');

  try {
    const client = await deps.session.connect();
    const logged = await client.whoami();
    line(`[站点] ${client.base}  联通  ${logged ? `已登录 ${client.username || ''}` : '未登录'}`);
    const samples = await client.submissions({}, 1).then((items) => items.length).catch(() => -1);
    line(`[接口] /submissions 返回 ${samples >= 0 ? `${samples} 条` : '失败（可能要重新登录）'}`);
  } catch (error) {
    line(`[站点] 连接失败：${messageOf(error)}`);
  }

  try {
    await deps.secrets.store('sevenfa4.doctor', 'ok');
    const value = await deps.secrets.get('sevenfa4.doctor');
    await deps.secrets.delete('sevenfa4.doctor');
    if (value !== 'ok') {
      line('[密钥存储] 读写异常，会话/密码会落到 globalState（明文）');
    } else if (deps.secrets.usingFallback) {
      line('[密钥存储] SecretStorage 不可用，已降级到 globalState（明文）。想加密可装 libsecret：apt install libsecret-1-0 gnome-keyring');
    } else {
      line('[密钥存储] SecretStorage 可用');
    }
  } catch (error) {
    line(`[密钥存储] 不可用（${messageOf(error)}），会话/密码会落到 globalState（明文）`);
  }

  const uploadHost = cfg.sftpgoHost || deps.session.host || 'jx.7fa4.cn';
  const reachable = await tcpProbe(uploadHost, cfg.sftpgoPort);
  line(`[上传服务] ${uploadHost}:${cfg.sftpgoPort} ${reachable ? '可连通' : '连不上（上传功能暂不可用）'}`);

  line('==== 自检结束 ====');
  deps.output.show(true);
  vscode.window.showInformationMessage('7FA4 环境自检完成，详见「7FA4」输出面板');
}

// ---------------------------------------------------------------- 题目列表 / 跳过

/** 对应 CLI 的 `list`：`list 6.1.1` 按章节，`list /problems/tag/…` 按路径。 */
export async function cmdListProblems(deps: CommandDeps): Promise<void> {
  try {
    const mode = await vscode.window.showQuickPick([
      { label: '$(symbol-numeric) 按章节号', description: '如 6.1.1 / Q6.1.1', id: 'chapter' },
      { label: '$(file-directory) 按列表页路径', description: '默认 /problems/exercises，也可 /problems/tag/…', id: 'path' },
    ], { placeHolder: '怎么列题目？', ignoreFocusOut: true });
    if (!mode) {
      return;
    }
    const value = await vscode.window.showInputBox({
      prompt: mode.id === 'chapter' ? '章节号（如 6.1.1）' : '列表页路径',
      value: mode.id === 'chapter' ? '' : '/problems/exercises',
      ignoreFocusOut: true,
    });
    if (value === undefined) {
      return;
    }
    const client = await deps.session.connect();
    const rows = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '加载题目列表' },
      async () => (mode.id === 'chapter'
        ? client.listByChapter(value.trim())
        : client.listByPath(value.trim() || '/problems/exercises')),
    );
    if (!rows.length) {
      vscode.window.showWarningMessage('没有解析到题目（未登录时搜索/列表接口可能返回空）');
      return;
    }
    const items = rows.map((row) => ({
      label: row.label,
      description: [
        `#${row.pid}`,
        row.rank || '',
        row.judgeStatus || '',
        deps.workspace.findDir(row.pid) ? '已拉取' : '',
        deps.problems.isIgnored(row.pid) ? '本地已忽略' : '',
      ].filter(Boolean).join(' · '),
      row,
    }));
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: `共 ${rows.length} 题`,
      matchOnDescription: true,
      ignoreFocusOut: true,
    });
    if (!pick) {
      return;
    }
    const action = await vscode.window.showQuickPick([
      { label: '$(cloud-download) 拉取题目', id: 'pull' },
      { label: '$(book) 查看题面', id: 'statement' },
      { label: '$(link-external) 在浏览器打开', id: 'browser' },
      {
        label: deps.problems.isIgnored(pick.row.pid) ? '$(history) 取消跳过' : '$(circle-slash) 跳过这个题目',
        id: 'skip',
      },
    ], { placeHolder: pick.row.label, ignoreFocusOut: true });
    if (!action) {
      return;
    }
    const ref: ProblemRef = {
      pid: pick.row.pid,
      label: pick.row.label,
      token: pick.row.no || pick.row.pid,
      no: pick.row.no,
      rank: pick.row.rank,
      judgeStatus: pick.row.judgeStatus,
      deadline: pick.row.deadline,
    };
    if (action.id === 'pull') {
      await cmdPull(deps, ref);
    } else if (action.id === 'statement') {
      await cmdStatement(deps, ref);
    } else if (action.id === 'browser') {
      await vscode.env.openExternal(vscode.Uri.parse(`${client.base}/problem/${pick.row.pid}`));
    } else if (pick.row.rank === '已跳过') {
      vscode.window.showInformationMessage(`#${pick.row.pid} 已是「已跳过」；站点上没找到取消接口，请到网页操作`);
    } else {
      await cmdSkipProblem(deps, { pid: pick.row.pid, label: pick.row.label, token: pick.row.no || pick.row.pid });
    }
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

interface PracticeRow {
  pid: string;
  no: string;
  title: string;
  noKey: number[];
  prefix: string;
}

/** 加载「我的模板」题库全部页（每页 50 题，自动翻页去重）。 */
async function loadTemplateBank(client: SevenFa4Client, progress?: (message: string) => void): Promise<import('./api').ProblemRow[]> {
  const base = '/problems?my_templates=1';
  const first = await client.get(base);
  if (first.status === 404 || first.text.includes('错误 - 7FA4')) {
    throw new Error('「我的模板」页面无法访问，请确认已登录');
  }
  const rows = parseProblemRows(first.text);
  const seenPages = new Set<number>([1]);
  const pageNums = new Set<number>();
  for (const m of first.text.matchAll(/my_templates=1(?:&amp;|&)page=(\d+)/g)) {
    const n = Number(m[1]);
    if (n >= 1) { pageNums.add(n); seenPages.add(n); }
  }
  const pages = [...pageNums].sort((a, b) => a - b).filter((n) => n > 1);
  progress?.(`题库 ${rows.length} 题 · 共 ${Math.max(1, pages.length + 1)} 页`);
  for (const page of pages) {
    if (seenPages.has(page)) { continue; }
    seenPages.add(page);
    const res = await client.get(`${base}&page=${page}`);
    for (const row of parseProblemRows(res.text)) {
      if (!rows.some((existing) => existing.pid === row.pid)) { rows.push(row); }
    }
  }
  return rows;
}

/** 题号里的字母前缀 + 点分数字，如 `TR.6.1.2` → { prefix:'TR', noKey:[6,1,2] }。 */
function practiceKey(no: string): { prefix: string; noKey: number[] } {
  const prefix = (/^[A-Za-z]+/.exec(no || '')?.[0] || '').toUpperCase();
  const digits = (no || '').replace(/^[A-Za-z]+/, '').replace(/^\./, '');
  const noKey = digits.split('.').filter((part) => /^\d+$/.test(part)).map((part) => Number(part));
  return { prefix, noKey };
}

/**
 * 模板练习：类似站点 contest 的随机抽题，支持限定题库（按篇/章）与计时。
 * 原版模式从全部题目随机抽；篇/章模式按题号前缀分组后抽；
 * 抽中后启动状态栏倒计时（时长 sevenfa4.practiceMinutes，默认 5 小时）。
 */
export async function cmdTemplatePractice(deps: CommandDeps): Promise<void> {
  try {
    const client = await deps.session.connect();
    const rows = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '加载我的模板题库' },
      () => loadTemplateBank(client),
    );
    if (!rows.length) {
      vscode.window.showWarningMessage('没有解析到模板题（未登录或该账号没有「我的模板」，可在站点 /problems?my_templates=1 查看）');
      return;
    }

    const practiceRows: PracticeRow[] = rows.map((row) => ({
      pid: row.pid,
      no: row.no,
      title: row.title,
      ...practiceKey(row.no),
    })).filter((row) => row.noKey.length > 0);
    if (!practiceRows.length) {
      vscode.window.showWarningMessage('题目列表里没有可识别的章节题号，无法按篇/章抽题');
      return;
    }

    const mode = await vscode.window.showQuickPick([
      { label: '$(shuffle) 原版随机', description: `不限题库：全部 ${practiceRows.length} 题随机抽一题`, id: 'all' },
      { label: '$(book) 按篇抽题（限定题库）', description: '先选篇（题号第一段），只在该篇内随机抽', id: 'part' },
      { label: '$(list-unordered) 按章抽题（限定题库）', description: '先选章（题号前两段），只在该章内随机抽', id: 'chapter' },
    ], { placeHolder: `模板练习：怎么抽题？抽中后计时 ${settings().practiceMinutes} 分钟`, ignoreFocusOut: true });
    if (!mode) {
      return;
    }

    let pool = practiceRows;
    if (mode.id !== 'all') {
      const take = mode.id === 'part' ? 1 : 2;
      const groups = new Map<string, PracticeRow[]>();
      for (const row of practiceRows) {
        const key = row.prefix + row.noKey.slice(0, take).join('.');
        const bucket = groups.get(key) || [];
        bucket.push(row);
        groups.set(key, bucket);
      }
      const picked = await vscode.window.showQuickPick(
        [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })).map(([key, items]) => ({
          label: `$(folder) ${key}`,
          description: `${items.length} 题`,
          key,
          items,
        })),
        { placeHolder: mode.id === 'part' ? '选哪一篇？' : '选哪一章？', ignoreFocusOut: true },
      );
      if (!picked) {
        return;
      }
      pool = picked.items;
    }

    const draw = pool[Math.floor(Math.random() * pool.length)];
    const label = draw.no ? `${draw.no}. ${draw.title}` : draw.title;
    const answer = await vscode.window.showInformationMessage(
      `抽到：${label}（#${draw.pid}）`,
      { modal: true },
      '拉取并开始练习',
    );
    if (answer !== '拉取并开始练习') {
      return;
    }
    const ref: ProblemRef = {
      pid: draw.pid,
      label,
      token: draw.no || draw.pid,
      no: draw.no,
    };
    await cmdPull(deps, ref);
    const minutes = settings().practiceMinutes;
    startPracticeTimer(label, minutes);
    log(deps, `[模板练习] 抽取 ${mode.id} → ${label}（#${draw.pid}），计时 ${minutes} 分钟`);
  } catch (error) {
    log(deps, `[模板练习失败] ${messageOf(error)}`);
    vscode.window.showErrorMessage(`模板练习失败：${messageOf(error)}`);
  }
}

/** 站点真实动作：GET /problem/<pid>/skip（网页上就是点这个链接）。 */
export async function cmdSkipProblem(deps: CommandDeps, refArg?: unknown): Promise<void> {
  const ref = asProblemRef(refArg);
  const token = ref?.pid || await askToken();
  if (!token) {
    return;
  }
  try {
    const client = await deps.session.connect();
    const pid = /^\d+$/.test(token) ? token : (await client.resolveProblem(token)).pid;
    const confirm = await vscode.window.showWarningMessage(
      `确定在 7FA4 上跳过题目 #${pid}？这是站点真实动作，评价会变成「已跳过」。`,
      { modal: true },
      '跳过',
    );
    if (confirm !== '跳过') {
      return;
    }
    await client.skipProblem(pid);
    log(deps, `[跳过] GET ${client.base}/problem/${pid}/skip -> 已跳过`);
    vscode.window.showInformationMessage(`已跳过 #${pid}`);
    await deps.problems.loadOnline();
    await deps.submissions.reload();
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

export async function cmdUnskipProblems(deps: CommandDeps): Promise<void> {
  const ids = deps.problems.ignoredIds;
  if (!ids.length) {
    vscode.window.showInformationMessage('没有被跳过的题目');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    ids.map((pid) => {
      const dir = deps.workspace.findDir(pid);
      const meta = dir ? deps.workspace.readMeta(dir) : {};
      return {
        label: meta.no && meta.title ? `${meta.no}. ${meta.title}` : `题目 #${pid}`,
        description: `#${pid}`,
        pid,
      };
    }),
    { placeHolder: `已跳过 ${ids.length} 题（回车恢复显示）`, canPickMany: true, ignoreFocusOut: true },
  );
  if (!picked?.length) {
    return;
  }
  for (const item of picked) {
    deps.problems.unskip(item.pid);
  }
  await deps.context.workspaceState.update('sevenfa4.ignored', deps.problems.ignoredIds);
  vscode.window.showInformationMessage(`已恢复 ${picked.length} 题`);
}

export async function cmdCheckUpdate(deps: CommandDeps): Promise<void> {
  await checkForUpdate({ context: deps.context, log: (line) => log(deps, line) }, { silent: false });
}

// ---------------------------------------------------------------- 离座（站点真实动作）

/** 离座时把可见编辑器设为只读（VS Code 没有全局锁屏 API，只能尽力而为）。 */
async function setEditorsLocked(locked: boolean): Promise<void> {
  const command = locked
    ? 'workbench.action.files.setActiveEditorReadonlyInSession'
    : 'workbench.action.files.setActiveEditorWritableInSession';
  for (const editor of [...vscode.window.visibleTextEditors]) {
    try {
      await vscode.window.showTextDocument(editor.document, {
        viewColumn: editor.viewColumn,
        preserveFocus: true,
        preview: false,
      });
      await vscode.commands.executeCommand(command);
    } catch {
      // 老版本 VS Code 没有这个命令就跳过
    }
  }
}

/** 登录/返回座位用的密码（只存在 SecretStorage，不落明文配置）。 */
const SEAT_PASSWORD_KEY = 'sevenfa4.seatPassword';

export async function saveSeatPassword(deps: CommandDeps, password: string): Promise<void> {
  // 登录成功后才调用（调用点都在成功分支里）；设置里可以整体关掉
  if (!password || !settings().rememberPassword) {
    return;
  }
  try {
    await deps.secrets.store(SEAT_PASSWORD_KEY, password);
  } catch {
    // SecretStorage 不可用时忽略：返回座位时再问一次密码
  }
}

/** 密码被站点拒绝时清掉，别一直拿错的去试。 */
export async function forgetSeatPassword(deps: CommandDeps): Promise<void> {
  try {
    await deps.secrets.delete(SEAT_PASSWORD_KEY);
  } catch {
    // 忽略
  }
}

export async function readSeatPassword(deps: CommandDeps): Promise<string | undefined> {
  try {
    return await deps.secrets.get(SEAT_PASSWORD_KEY);
  } catch {
    return undefined;
  }
}

const LEAVE_TYPES = [
  { label: '$(comment-discussion) 讨论', id: 'discuss', tip: '与谁讨论什么内容' },
  { label: '$(coffee) 休息', id: 'rest', tip: '具体什么情况，例如洗手间、接水、散步' },
  { label: '$(desktop-download) 公用机', id: 'search', tip: '' },
  { label: '$(book) 听课', id: 'lesson', tip: '在哪里上谁的课' },
  { label: '$(ellipsis) 其他', id: 'other', tip: '具体做什么事' },
];

/** 在座 → 离座；离座中 → 返回座位。和网页 /leave_seat 同一套接口。 */
export async function cmdLeaveSeat(deps: CommandDeps): Promise<void> {
  try {
    const client = await deps.session.connect();
    const current = await client.leaveSeatNow();
    if (current && !current.end_time) {
      const seconds = Math.max(0, Math.floor(Date.now() / 1000) - Number(current.start_time || 0));
      const minutes = Math.floor(seconds / 60);
      const typeName = LEAVE_TYPES.find((item) => item.id === current.leave_type)?.label.replace(/\$\([^)]+\)\s*/, '') || current.leave_type || '离座';
      const answer = await vscode.window.showInformationMessage(
        `当前离座中：${typeName} ${current.info || ''}（${minutes} 分钟）`,
        '返回座位',
        '取消',
      );
      if (answer !== '返回座位') {
        return;
      }
      // 登录时记住的密码直接用，省得每次返回座位都手输；没存过再问
      let password = await readSeatPassword(deps);
      if (!password) {
        password = await vscode.window.showInputBox({
          prompt: settings().rememberPassword
            ? '7FA4 密码（站点要求验证后才能结束离座，输入后会记住）'
            : '7FA4 密码（站点要求验证后才能结束离座）',
          password: true,
          ignoreFocusOut: true,
        });
        if (!password) {
          return;
        }
        await saveSeatPassword(deps, password);
      }
      try {
        await client.leaveSeatEnd(Number(current.id), password);
      } catch (error) {
        // 密码被拒：清掉记住的那个，下次重新问，别反复用错的
        await forgetSeatPassword(deps);
        throw error;
      }
      if (settings().lockOnLeaveSeat) {
        await setEditorsLocked(false);
      }
      log(deps, `[离座] 已结束 #${current.id}（${typeName}）`);
      vscode.window.showInformationMessage('已返回座位');
      return;
    }

    const picked = await vscode.window.showQuickPick(LEAVE_TYPES, {
      placeHolder: '离座原因',
      ignoreFocusOut: true,
    });
    if (!picked) {
      return;
    }
    const info = await vscode.window.showInputBox({
      prompt: picked.tip ? `说明（${picked.tip}）` : '说明（可留空）',
      value: '',
      ignoreFocusOut: true,
    });
    if (info === undefined) {
      return;
    }
    await client.leaveSeatStart(picked.id, info.trim());
    if (settings().lockOnLeaveSeat) {
      await setEditorsLocked(true);
    }
    log(deps, `[离座] ${picked.id} ${info.trim()} -> ${client.base}/leave_seat`);
    vscode.window.showWarningMessage('已离座：编辑器已设为只读，回来后用同一命令「返回座位」恢复');
  } catch (error) {
    log(deps, `[错误] ${messageOf(error)}`);
    vscode.window.showErrorMessage(messageOf(error));
  }
}

export function cmdRefreshProblems(deps: CommandDeps): void {
  deps.problems.refresh();
  void deps.problems.loadOnline();
}

export function cmdRefreshSubmissions(deps: CommandDeps): void {
  void deps.submissions.reload();
}

export function cmdLoadMoreSubmissions(deps: CommandDeps): void {
  void deps.submissions.loadMore();
}

export { log as logLine };
