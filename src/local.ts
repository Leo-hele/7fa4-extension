import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { problemRoot, settings, templateText } from './config';
import { ProblemMeta } from './api';
import { detectIo, IoInfo, ioFreopen, renderTemplate, sanitizeName } from './statement';

export interface LocalProblemMeta extends Partial<ProblemMeta> {
  no?: string;
  short?: string;
  cpp?: string;
  folder?: string;
  io?: IoInfo;
  vjudge?: string;
  vj?: Record<string, unknown>;
  /** 评测方式是 Special Judge（本地可放 checker.cpp / spj.cpp 做对拍判定） */
  spj?: boolean;
  /** 指定 SPJ 判定器文件名（默认自动找 checker/spj/judge/chk） */
  checker?: string;
}

export interface SampleCase {
  name: string;
  inputPath: string;
  expectedPath?: string;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  elapsed: number;
  error?: 'TLE' | 'RE';
}

export interface LocalProblem {
  dir: string;
  name: string;
  meta: LocalProblemMeta;
}

export function normalizeOutput(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/^\n+|\n+$/g, '').split('\n');
  return lines.map((line) => line.replace(/\s+$/, '')).join('\n').replace(/\s+$/, '');
}

export function firstDiffLine(expected: string, actual: string): { line: number; expected: string; actual: string } {
  const left = normalizeOutput(expected).split('\n');
  const right = normalizeOutput(actual).split('\n');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const a = i < left.length ? left[i] : '<无>';
    const b = i < right.length ? right[i] : '<无>';
    if (a !== b) {
      return { line: i + 1, expected: a, actual: b };
    }
  }
  return { line: 0, expected: '', actual: '' };
}

export function readTextAny(file: string): string {
  const buffer = fs.readFileSync(file);
  const utf8 = buffer.toString('utf8');
  // UTF-8 解码出现替换字符，多半是 GBK 文件
  if (!utf8.includes('\ufffd')) {
    return utf8.replace(/^\ufeff/, '');
  }
  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch {
    return utf8;
  }
}

export function writeText(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

export const CPP_EXTS = ['.cpp', '.cc', '.cxx'];

/** 路径/文件名里的 {pid} / {short} 占位符（代码模板用的是 {{...}}，不能混用）。 */
function expandPattern(pattern: string, values: Record<string, string>): string {
  let out = String(pattern || '');
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`{${key}}`).join(value);
  }
  return out;
}

export class ProblemWorkspace {
  constructor(private readonly context: vscode.ExtensionContext) {}

  get root(): string {
    const dir = problemRoot(this.context);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 题目目录：sevenfa4.problemPath 支持 {pid} / {short} 与子目录。 */
  problemDir(pid: string, shortName: string): string {
    const short = sanitizeName(shortName, String(pid));
    const pattern = settings().problemPath || '{pid}_{short}';
    const segments = pattern.split(/[\\/]+/).filter(Boolean).map((part) =>
      sanitizeName(expandPattern(part, { pid: String(pid), short }), String(pid) === short ? short : `${pid}_${short}`));
    return path.join(this.root, ...(segments.length ? segments : [`${pid}_${short}`]));
  }

  /** 自定义目录名后，靠 meta.json 里的 id 也能找到题目。 */
  findDir(pid: string): string | undefined {
    const root = this.root;
    if (!fs.existsSync(root)) {
      return undefined;
    }
    for (const name of fs.readdirSync(root).sort()) {
      const full = path.join(root, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) {
        continue;
      }
      if (name === String(pid) || name.startsWith(`${pid}_`)) {
        return full;
      }
      try {
        if (String(this.readMeta(full).id || '') === String(pid)) {
          return full;
        }
      } catch {
        // 没有 meta.json 就直接跳过
      }
    }
    return undefined;
  }

  /** 生成的代码文件名：sevenfa4.sourceName 支持 {pid} / {short}。 */
  sourceFileName(pid: string, shortName: string): string {
    const short = sanitizeName(shortName, String(pid));
    const pattern = settings().sourceName || '{short}.cpp';
    const name = sanitizeName(
      expandPattern(pattern, { pid: String(pid), id: String(pid), short }),
      `${short}.cpp`,
    );
    return /\.c(?:pp|cx|c)$/i.test(name) ? name : `${name}.cpp`;
  }

  listLocal(): LocalProblem[] {
    const root = this.root;
    const out: LocalProblem[] = [];
    for (const name of fs.readdirSync(root).sort()) {
      const dir = path.join(root, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(dir);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) {
        continue;
      }
      const meta = this.readMeta(dir);
      out.push({ dir, name, meta });
    }
    return out;
  }

  readMeta(dir: string): LocalProblemMeta {
    const file = path.join(dir, 'meta.json');
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return {};
    }
  }

  writeMeta(dir: string, meta: LocalProblemMeta): void {
    writeText(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  }

  /** 题目目录里默认跑的代码：meta.json 里 pull 时生成的那份，否则最早创建的 cpp。 */
  pickSource(dir: string | undefined): string | undefined {
    if (!dir || !fs.existsSync(dir)) {
      return undefined;
    }
    const meta = this.readMeta(dir);
    const rel = String(meta.cpp || '').trim();
    if (rel) {
      const candidates: string[] = [];
      if (path.isAbsolute(rel)) {
        candidates.push(rel);
      } else {
        candidates.push(path.join(this.root, rel), path.join(dir, path.basename(rel)));
      }
      for (const candidate of candidates) {
        if (fs.existsSync(candidate) && CPP_EXTS.includes(path.extname(candidate).toLowerCase())) {
          return candidate;
        }
      }
    }
    const files = fs.readdirSync(dir)
      .filter((name) => CPP_EXTS.includes(path.extname(name).toLowerCase()))
      .map((name) => path.join(dir, name));
    if (!files.length) {
      return undefined;
    }
    const born = (file: string) => {
      try {
        const stat = fs.statSync(file);
        return stat.birthtimeMs || stat.ctimeMs;
      } catch {
        return Number.MAX_SAFE_INTEGER;
      }
    };
    // 没有 meta.cpp 时：先按题号/简称找主代码，再排除 gen/brute/checker 这类辅助文件
    const short = String(meta.short || '').trim().toLowerCase();
    if (short) {
      const hit = files.find((file) => path.basename(file).toLowerCase().startsWith(short));
      if (hit) {
        return hit;
      }
    }
    const helpers = /(^|[\\/])(gen|maker|rand|brute|baoli|bf|checker|spj|judge)[^\\/]*$/i;
    const main = files.filter((file) => !helpers.test(file));
    return (main.length ? main : files).sort((a, b) => born(a) - born(b))[0];
  }

  /** 扫描 samples/，相同输入只保留一份。 */
  collectSamples(dir: string): SampleCase[] {
    const sampleDir = path.join(dir, 'samples');
    if (!fs.existsSync(sampleDir)) {
      return [];
    }
    const cases: SampleCase[] = [];
    const seen = new Set<string>();
    for (const name of fs.readdirSync(sampleDir).sort()) {
      if (!name.toLowerCase().endsWith('.in')) {
        continue;
      }
      const inputPath = path.join(sampleDir, name);
      let digest: string;
      try {
        digest = fs.readFileSync(inputPath).toString('base64').slice(0, 64);
      } catch {
        digest = name;
      }
      if (seen.has(digest)) {
        continue;
      }
      seen.add(digest);
      const stem = name.slice(0, -3);
      let expectedPath: string | undefined;
      for (const ext of ['.ans', '.exp', '.answer', '.out']) {
        const candidate = path.join(sampleDir, stem + ext);
        if (fs.existsSync(candidate)) {
          expectedPath = candidate;
          break;
        }
      }
      cases.push({ name, inputPath, expectedPath });
    }
    return cases;
  }

  readStatement(dir: string): string | undefined {
    const file = path.join(dir, 'statement.md');
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  }

  /** 输入输出方式：优先 meta.json，旧目录现场从 statement.md 猜。 */
  ioOf(dir: string | undefined): IoInfo {
    const fallback: IoInfo = { mode: 'stdin', input: '', output: '' };
    if (!dir) {
      return fallback;
    }
    const meta = this.readMeta(dir);
    if (meta.io && meta.io.mode) {
      return meta.io;
    }
    const statement = this.readStatement(dir);
    if (statement) {
      return detectIo(statement);
    }
    return fallback;
  }

  renderCode(meta: ProblemMeta, shortName: string, io: IoInfo, no: string): string {
    return renderTemplate(templateText(this.context), {
      id: meta.id,
      title: meta.title,
      short: shortName,
      url: meta.url,
      no,
      time: meta.time || '未知',
      memory: meta.memory || '未知',
      type: meta.type || '',
      judge: meta.judge || '',
      date: new Date().toISOString().slice(0, 10),
      infile: io.input,
      outfile: io.output,
      io_mode: io.mode,
      freopen: ioFreopen(io),
    });
  }

  async compile(source: string, exe: string, signal?: AbortSignal): Promise<{ ok: boolean; log: string }> {
    const cfg = settings();
    // 编译参数完全由设置决定（默认 -O2 -pipe），想开什么标准自己写在 compileArgs 里
    const extra = cfg.compileArgs.split(/\s+/).filter(Boolean);
    const args = [...extra, source, '-o', exe];
    try {
      fs.mkdirSync(path.dirname(exe), { recursive: true });
    } catch {
      // 目录已存在
    }
    // 增量复用：源码没改过就直接用上次的可执行文件（exe 路径要稳定，见 cmdRunSamples）
    try {
      const srcTime = fs.statSync(source).mtimeMs;
      const exeStat = fs.statSync(exe);
      if (exeStat.isFile() && exeStat.size > 0 && exeStat.mtimeMs >= srcTime) {
        return { ok: true, log: '' };
      }
    } catch {
      // 没有旧产物：正常编译
    }
    return new Promise((resolve) => {
      const child = spawn(cfg.compiler, args, { windowsHide: true });
      let output = '';
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve({ ok, log: output });
      };
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
      });
      child.on('error', (error) => {
        output += `无法启动编译器 ${cfg.compiler}：${error.message}\n请确认已安装 MinGW（Windows）或 build-essential（Linux），或在设置里改 sevenfa4.compiler。`;
        finish(false);
      });
      child.on('close', (code) => finish(code === 0));
      signal?.addEventListener('abort', () => {
        child.kill();
        finish(false);
      });
    });
  }

  async runExe(exe: string, input: string, timeoutMs: number, argv: string[] = [], cwd?: string): Promise<RunResult> {
    const started = Date.now();
    return new Promise<RunResult>((resolve) => {
      const child = spawn(exe, argv, { cwd, windowsHide: true });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let timedOut = false;
      let settled = false;
      const finish = (result: RunResult) => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      // 程序提前退出时写 stdin 会 EPIPE，忽略即可
      child.stdin.on('error', () => undefined);
      child.on('error', (error) => {
        clearTimeout(timer);
        finish({ stdout: '', stderr: error.message, elapsed: (Date.now() - started) / 1000, error: 'RE' });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const elapsed = (Date.now() - started) / 1000;
        if (timedOut) {
          // 超时也把已经吐出来的输出带回去，方便排查卡在哪
          finish({
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8'),
            elapsed,
            error: 'TLE',
          });
          return;
        }
        finish({
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          elapsed,
          error: code === 0 ? undefined : 'RE',
        });
      });
      child.stdin.end(input);
    });
  }

  /** 跑程序并处理文件 IO：输入写进 .in，输出从 .out 读回。produceInput 用于数据生成器。 */
  async runWithIo(exe: string, input: string, timeoutMs: number, io: IoInfo, argv: string[] = [], produceInput = false): Promise<RunResult> {
    if (!io || io.mode !== 'file' || (!io.input && !io.output)) {
      return this.runExe(exe, input, timeoutMs, argv);
    }
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), '7fa4-io-'));
    try {
      if (!produceInput && io.input) {
        const inputPath = path.join(workdir, io.input);
        fs.mkdirSync(path.dirname(inputPath), { recursive: true });
        fs.writeFileSync(inputPath, input, 'utf8');
      }
      const result = await this.runExe(exe, io.input && !produceInput ? '' : input, timeoutMs, argv, workdir);
      const target = produceInput ? io.input : io.output;
      if (target) {
        const produced = path.join(workdir, target);
        if (fs.existsSync(produced)) {
          result.stdout = fs.readFileSync(produced, 'utf8');
        }
      }
      return result;
    } finally {
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  }
}
