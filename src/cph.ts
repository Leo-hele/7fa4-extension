import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import { samplesFromMarkdown } from './api';
import { asProblemRef, CommandDeps } from './commands';
import { ProblemRef } from './views';

/** CPH-NG 默认监听 127.0.0.1:27121（老版 CP Editor 是 10043），POST / 一个 JSON 即可塞题。 */
const CPH_HOST = '127.0.0.1';
const CPH_DEFAULT_PORT = 27121;

/** 端口走设置 sevenfa4.cphPort，填错就退回默认值。 */
function cphPort(): number {
  const value = Number(vscode.workspace.getConfiguration('sevenfa4').get('cphPort'));
  if (!Number.isFinite(value) || value <= 0 || value > 65535) {
    return CPH_DEFAULT_PORT;
  }
  return Math.floor(value);
}

interface CphTest {
  input: string;
  output: string;
}

/** "1s" / "1500ms" / "2" -> 毫秒；认不出给 undefined。 */
function toMs(text?: string): number | undefined {
  const match = /([\d.]+)\s*(ms|s)?/i.exec((text || '').trim());
  if (!match) {
    return undefined;
  }
  const value = Number(match[1]);
  if (!isFinite(value) || value <= 0) {
    return undefined;
  }
  return (match[2] || '').toLowerCase() === 's' ? Math.round(value * 1000) : Math.round(value);
}

/** "256MB" / "512M" / "262144KB" -> MB；认不出给 undefined。 */
function toMb(text?: string): number | undefined {
  const match = /([\d.]+)\s*(kb|mb|gb|k|m|g)?/i.exec((text || '').trim());
  if (!match) {
    return undefined;
  }
  const value = Number(match[1]);
  if (!isFinite(value) || value <= 0) {
    return undefined;
  }
  const unit = (match[2] || 'mb').toLowerCase();
  if (unit.startsWith('g')) {
    return Math.round(value * 1024);
  }
  if (unit.startsWith('k')) {
    return Math.max(1, Math.round(value / 1024));
  }
  return Math.round(value);
}

/** 拉过的题目目录里 samples/sampleN.in / .out 就是最好的样例来源。 */
function loadLocalTests(dir: string): CphTest[] {
  const samplesDir = path.join(dir, 'samples');
  if (!fs.existsSync(samplesDir)) {
    return [];
  }
  const tests: CphTest[] = [];
  // 本地样例实际叫 1.in / 1.ans（拉题后就是这样），以前只认 sampleN.in 会一组都发不过去
  for (const name of fs.readdirSync(samplesDir).sort()) {
    const match = /^(?:sample)?(\d+)\.in$/i.exec(name);
    if (!match) {
      continue;
    }
    const stem = name.replace(/\.in$/i, '');
    const readAny = (...exts: string[]): string => {
      for (const ext of exts) {
        const file = path.join(samplesDir, stem + ext);
        if (fs.existsSync(file)) {
          return fs.readFileSync(file, 'utf8');
        }
      }
      return '';
    };
    tests.push({ input: readAny('.in'), output: readAny('.ans', '.out', '.exp') });
  }
  return tests;
}

/** 没拉题时退回站点题面：解析 markdown 里的「样例 N 输入/输出」。 */
function testsFromMarkdown(markdown: string): CphTest[] {
  const raw = samplesFromMarkdown(markdown);
  const byIndex = new Map<string, CphTest>();
  for (const [key, value] of Object.entries(raw)) {
    const [index, kind] = key.split(':');
    const test = byIndex.get(index) || { input: '', output: '' };
    if (kind === '输入') {
      test.input = value;
    } else {
      test.output = value;
    }
    byIndex.set(index, test);
  }
  return [...byIndex.entries()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([, test]) => test);
}

function postJson(payload: unknown, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request(
      {
        host: CPH_HOST,
        port: cphPort(),
        path: '/',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve());
      },
    );
    req.on('timeout', () => req.destroy(new Error('连接 CPH 超时')));
    req.on('error', reject);
    req.end(body);
  });
}

/** 命令面板里调用时没有 ref：从已加载的题目里选，或手输题号现场解析。 */
async function pickProblem(deps: CommandDeps): Promise<ProblemRef | undefined> {
  const online = deps.problems.listOnline();
  if (online.length) {
    const pick = await vscode.window.showQuickPick(
      online.map((meta) => ({
        label: meta.short || meta.title || String(meta.id),
        description: String(meta.id),
        meta,
      })),
      { placeHolder: '选择要发送到 CPH 的题目', ignoreFocusOut: true, matchOnDescription: true },
    );
    if (!pick) {
      return undefined;
    }
    return {
      pid: String(pick.meta.id),
      label: pick.meta.short || pick.meta.title || String(pick.meta.id),
      token: String(pick.meta.id),
      no: pick.meta.no,
      time: pick.meta.time,
      memory: pick.meta.memory,
      url: pick.meta.url,
    };
  }

  const input = await vscode.window.showInputBox({
    prompt: '题目 ID 或题号（例：1234 / A+B）',
    placeHolder: '输入后回车',
    ignoreFocusOut: true,
  });
  if (!input || !input.trim()) {
    return undefined;
  }
  const client = deps.session.current;
  if (!client) {
    vscode.window.showWarningMessage('还没登录 7FA4，先在侧边栏登录。');
    return undefined;
  }
  try {
    const resolved = await client.resolveProblem(input.trim());
    return { pid: resolved.pid, label: resolved.label, token: input.trim() };
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

export async function cmdSendToCph(deps: CommandDeps, refArg?: unknown): Promise<void> {
  // 视图右键/行内按钮传的是树节点 {kind:'problem', ref}，统一取成 ProblemRef，
  // 这样点了哪个题目就用哪个，不会再让你选一次。
  let ref = asProblemRef(refArg);
  if (!ref || !ref.pid) {
    ref = await pickProblem(deps);
    if (!ref) {
      return;
    }
  }

  const client = deps.session.current;
  const base = client?.base || '';
  let url = '';
  if (ref.url) {
    try {
      url = new URL(ref.url, base || undefined).toString();
    } catch {
      url = ref.url;
    }
  } else if (base) {
    url = `${base}/problem/${ref.pid}`;
  }

  let tests: CphTest[] = [];
  if (ref.localDir) {
    tests = loadLocalTests(ref.localDir);
  }
  if (!tests.length && client) {
    try {
      tests = testsFromMarkdown(await client.problemMarkdown(ref.pid));
    } catch {
      // 题面拿不到就只发题目信息，CPH 里还能用 url 打开
    }
  }

  const payload = {
    name: ref.label || `题目 ${ref.pid}`,
    group: '7FA4',
    url,
    interactive: false,
    memoryLimit: toMb(ref.memory) ?? 256,
    timeLimit: toMs(ref.time) ?? 1000,
    tests,
    testType: 'single',
  };

  try {
    await postJson(payload);
    vscode.window.showInformationMessage(
      `已发送到 CPH：${payload.name}（${tests.length} 组样例，${payload.timeLimit} ms / ${payload.memoryLimit} MB）`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/ECONNREFUSED|ECONNRESET|connect|超时/i.test(message)) {
      vscode.window.showWarningMessage(
        `CPH 没在运行：先打开 CPH-NG，它会在 127.0.0.1:${cphPort()} 上等题（端口可在设置 sevenfa4.cphPort 里改）。`,
      );
    } else {
      vscode.window.showErrorMessage(`发送到 CPH 失败：${message}`);
    }
  }
}
