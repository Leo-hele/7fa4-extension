import * as vscode from 'vscode';
import {
  LessonMedia, ProblemMeta, SevenFa4Client, SubmissionItem, isLessonNo, lessonHasMedia,
  parseProblemRows, resultState,
} from './api';
import { LocalProblem, ProblemWorkspace } from './local';
import { noSortKey, splitProblemName } from './statement';

export interface ProblemRef {
  pid: string;
  label: string;
  /** 用户输入的原始 token（题号/关键字），没填时就用 pid */
  token: string;
  localDir?: string;
  /** 以下只在本地题目（meta.json）里可能有 */
  no?: string;
  time?: string;
  memory?: string;
  url?: string;
  rank?: string;
  judgeStatus?: string;
  deadline?: string;
}

type ProblemNode =
  | { kind: 'group'; id: string; label: string; description?: string; icon?: string; children: TreeItemLike[] }
  | { kind: 'problem'; ref: ProblemRef }
  | { kind: 'info'; label: string; description?: string; command?: vscode.Command };

type TreeItemLike = ProblemNode;

export class ProblemsProvider implements vscode.TreeDataProvider<TreeItemLike> {
  private readonly emitter = new vscode.EventEmitter<TreeItemLike | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private online: ProblemMeta[] = [];
  /** L 教程（不是题）：单独存，题目树里不显示。 */
  private lessons: ProblemMeta[] = [];
  private loading = false;
  /** 教程列表更新时通知（教程视图用它刷新）。 */
  onLessonsChanged?: (lessons: ProblemMeta[]) => void;
  private error?: string;
  /** 被用户「跳过」的题目 ID（不再出现在题目视图里） */
  private ignored = new Set<string>();
  /** 隐藏「已通过 + 已跳过」的题目（配置 sevenfa4.hideDoneProblems） */
  private hideDone = false;

  constructor(
    private readonly workspace: ProblemWorkspace,
    private readonly getClient: () => Promise<SevenFa4Client | undefined>,
  ) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  /** 已加载的在线题目：命令面板里调「发送至 CPH」这类没带 ref 的命令时用来选。 */
  listOnline(): ProblemMeta[] {
    return this.online.slice();
  }

  get ignoredIds(): string[] {
    return [...this.ignored].sort();
  }

  setIgnored(ids: string[]): void {
    this.ignored = new Set(ids.map(String));
    this.refresh();
  }

  /** 「隐藏已通过 / 已跳过」开关：配置项与标题栏按钮都走这里。 */
  setHideDone(value: boolean): void {
    if (this.hideDone === value) {
      return;
    }
    this.hideDone = value;
    this.refresh();
  }

  get hidingDone(): boolean {
    return this.hideDone;
  }

  isIgnored(pid: string): boolean {
    return this.ignored.has(String(pid));
  }

  skip(pid: string): void {
    this.ignored.add(String(pid));
    this.refresh();
  }

  unskip(pid: string): void {
    this.ignored.delete(String(pid));
    this.refresh();
  }

  /** 退出登录时把在线题目清掉。 */
  clear(): void {
    this.online = [];
    this.lessons = [];
    this.error = undefined;
    this.onLessonsChanged?.([]);
    this.refresh();
  }

  /** 拉一次练习列表（`/problems/exercises`）填进「在线题目」。 */
  async loadOnline(): Promise<void> {
    if (this.loading) {
      return;
    }
    this.loading = true;
    this.refresh();
    try {
      const client = await this.getClient();
      if (!client) {
        this.error = '未登录';
        this.online = [];
        return;
      }
      // 列表可能分页：跟着「下一页」一直抓，按题目 ID 去重
      const merged: ProblemMeta[] = [];
      const seenPids = new Set<string>();
      const visited = new Set<string>();
      let path = '/problems/exercises';
      for (let page = 0; page < 100 && path && !visited.has(path); page++) {
        visited.add(path);
        const response = await client.get(path);
        if (response.text.includes('错误 - 7FA4')) {
          if (!merged.length) {
            this.error = '无法访问题目列表（请确认已登录）';
            this.online = [];
            return;
          }
          break;
        }
        for (const meta of parseProblemLinks(response.text)) {
          const pid = String(meta.id);
          if (seenPids.has(pid)) {
            continue;
          }
          seenPids.add(pid);
          merged.push(meta);
        }
        let next = nextPagePath(response.text, path);
        if (!next && page === 0 && merged.length >= 20) {
          // 没有「下一页」控件但首页是满的：再探一次第二页，防止站点不渲染分页控件
          next = '/problems/exercises?page=2';
        }
        path = next || '';
      }
      this.error = undefined;
      // L 开头的是教程（讲义/视频课），不是题：从题目树里拿掉，单独交给教程视图
      this.lessons = merged.filter((meta) => isLessonNo(meta.no));
      this.online = merged.filter((meta) => !isLessonNo(meta.no));
      this.onLessonsChanged?.(this.lessons.slice());
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.online = [];
      this.lessons = [];
    } finally {
      this.loading = false;
      this.refresh();
    }
  }

  getTreeItem(node: TreeItemLike): vscode.TreeItem {
    if (node.kind === 'group') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = node.id;
      item.description = node.description;
      item.iconPath = new vscode.ThemeIcon(node.icon || 'folder-library');
      item.contextValue = 'group';
      return item;
    }
    if (node.kind === 'info') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
      item.description = node.description;
      item.iconPath = new vscode.ThemeIcon('info');
      item.command = node.command;
      return item;
    }
    const { ref } = node;
    const item = new vscode.TreeItem(ref.label, vscode.TreeItemCollapsibleState.None);
    item.id = `problem:${ref.pid}:${ref.localDir || ''}`;
    const state = [ref.rank, ref.judgeStatus].filter(Boolean).join('/');
    item.description = ref.localDir
      ? [`#${ref.pid}`, formatLimits(ref), state].filter(Boolean).join(' · ')
      : [`#${ref.pid}`, state].filter(Boolean).join(' · ');
    item.tooltip = new vscode.MarkdownString([
      `**${ref.label}**`,
      '',
      `- 题目 ID：${ref.pid}`,
      ref.no ? `- 题号：${ref.no}` : '',
      ref.rank ? `- 评价：${ref.rank}` : '',
      ref.judgeStatus ? `- 评测状态：${ref.judgeStatus}` : '',
      ref.deadline ? `- 截止：${ref.deadline}` : '',
      ref.time ? `- 时间限制：${ref.time}` : '',
      ref.memory ? `- 内存限制：${ref.memory}` : '',
      ref.url ? `- 链接：${ref.url}` : '',
      ref.localDir ? `- 本地目录：${ref.localDir}` : '',
    ].filter(Boolean).join('\n'));
    item.contextValue = 'problem';
    item.iconPath = new vscode.ThemeIcon(ref.localDir ? 'folder-opened' : 'file-text');
    item.command = {
      command: 'sevenfa4.openProblem',
      title: '打开题目',
      arguments: [ref],
    };
    return item;
  }

  getChildren(node?: TreeItemLike): TreeItemLike[] {
    if (node) {
      return node.kind === 'group' ? node.children : [];
    }
    return this.roots();
  }

  private roots(): TreeItemLike[] {
    const roots: TreeItemLike[] = [];
    const statusById = new Map(
      this.online.map((meta) => [String(meta.id), meta] as const),
    );
    const local = this.workspace.listLocal().filter((item) => {
      const pid = String(item.meta.id || item.name.split('_')[0] || item.name);
      if (this.isIgnored(pid)) {
        return false;
      }
      if (!this.hideDone) {
        return true;
      }
      const onlineMeta = statusById.get(pid);
      return !isSolved({
        rank: String(item.meta.rank || onlineMeta?.rank || ''),
        judgeStatus: String(item.meta.judgeStatus || onlineMeta?.judgeStatus || ''),
      });
    });
    roots.push({
      kind: 'group',
      id: 'group:local',
      label: '本地题目',
      description: String(local.length),
      icon: 'folder',
      children: local.length ? local.map((item) => {
        const pid = String(item.meta.id || item.name.split('_')[0] || item.name);
        return this.localNode(item, statusById.get(pid));
      }) : [
        { kind: 'info', label: '还没有 pull 过题目' },
      ],
    });

    if (this.loading) {
      roots.push({ kind: 'info', label: '正在加载在线题目…' });
    } else if (this.error) {
      roots.push({ kind: 'info', label: '在线题目加载失败', description: this.error });
    } else if (!this.online.length) {
      roots.push({ kind: 'info', label: '在线题目为空', description: '点标题栏的刷新按钮加载' });
    } else {
      const online = this.online.filter((meta) => {
        if (this.isIgnored(meta.id)) {
          return false;
        }
        return !this.hideDone || !isSolved(meta);
      });
      if (!online.length) {
        roots.push({
          kind: 'info',
          label: this.hideDone ? '已通过 / 已跳过的题目都隐藏了' : '所有在线题目都被跳过了',
          description: this.hideDone ? '点标题栏的「隐藏已完成」开关可显示' : '命令「管理跳过的题目」可恢复',
        });
      }
      for (const [chapter, items] of this.groupByChapter(online)) {
        roots.push({
          kind: 'group',
          id: `group:online:${chapter}`,
          label: chapter,
          description: String(items.length),
          icon: 'list-unordered',
          children: items.map((meta) => ({
            kind: 'problem' as const,
            ref: {
              pid: meta.id,
              label: describe(meta),
              token: meta.id,
              no: meta.no,
              rank: meta.rank,
              judgeStatus: meta.judgeStatus,
              deadline: meta.deadline,
            },
          })),
        });
      }
    }
    return roots;
  }

  private localNode(item: LocalProblem, online?: ProblemMeta): TreeItemLike {
    const pid = String(item.meta.id || item.name.split('_')[0] || item.name);
    const no = String(item.meta.no || online?.no || '');
    const title = String(item.meta.title || '');
    return {
      kind: 'problem',
      ref: {
        pid,
        label: no && title ? `${no}. ${title}` : title || item.name,
        token: pid,
        localDir: item.dir,
        no,
        time: String(item.meta.time || ''),
        memory: String(item.meta.memory || ''),
        url: String(item.meta.url || ''),
        rank: String(item.meta.rank || online?.rank || ''),
        judgeStatus: String(item.meta.judgeStatus || online?.judgeStatus || ''),
        deadline: String(item.meta.deadline || online?.deadline || ''),
      },
    };
  }

  private groupByChapter(list: ProblemMeta[]): Map<string, ProblemMeta[]> {
    const groups = new Map<string, ProblemMeta[]>();
    const sorted = [...list].sort((a, b) => {
      const left = noSortKey(a.short || a.title);
      const right = noSortKey(b.short || b.title);
      for (let i = 0; i < Math.min(left.length, right.length); i++) {
        if (left[i] !== right[i]) {
          return left[i] - right[i];
        }
      }
      return left.length - right.length;
    });
    for (const meta of sorted) {
      const [no] = splitProblemName(meta.short || meta.title || '');
      const digits = no.replace(/^[A-Za-z]+/, '');
      const parts = digits.split('.').filter(Boolean);
      const chapter = parts.length >= 2 ? parts.slice(0, 2).join('.') : (parts[0] || '其他');
      const key = (no.match(/^[A-Za-z]+/)?.[0] || '') + chapter;
      const bucket = groups.get(key) || [];
      bucket.push(meta);
      groups.set(key, bucket);
    }
    return groups;
  }
}

/** 分页链接归一化成 client.get 能吃的 path（相对 / 绝对 / ?page=2 都兼容）。 */
function pagePath(current: string, href: string): string | undefined {
  const value = href.trim();
  if (!value || value.startsWith('javascript:') || value.startsWith('#')) {
    return undefined;
  }
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return `${url.pathname}${url.search}`;
    } catch {
      return undefined;
    }
  }
  if (value.startsWith('?')) {
    return current.split('?')[0] + value;
  }
  return value.startsWith('/') ? value : undefined;
}

/**
 * 找「下一页」：优先 rel=next / 「下一页」文字，其次比当前页码大的最小页码链接。
 * 站点列表是多页的，只看第一页会漏题。
 */
function nextPagePath(html: string, current: string): string | undefined {
  const rel = /<a[^>]+rel=["']next["'][^>]*href=["']([^"']+)["']/i.exec(html)
    || /<a[^>]+href=["']([^"']+)["'][^>]*rel=["']next["']/i.exec(html);
  if (rel) {
    return pagePath(current, rel[1]);
  }
  for (const match of html.matchAll(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const text = match[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (/^(下一页|下页|next|›|»|→)$/i.test(text)) {
      return pagePath(current, match[1]);
    }
  }
  const currentPage = Number(/[?&]page=(\d+)/.exec(current)?.[1] || 1);
  const candidates = [...html.matchAll(/href="([^"]*[?&]page=(\d+)[^"]*)"/gi)]
    .map((match) => ({ href: match[1], page: Number(match[2]) }))
    .filter((entry) => entry.page > currentPage)
    .sort((a, b) => a.page - b.page);
  return candidates.length ? pagePath(current, candidates[0].href) : undefined;
}

/**
 * 题目是否已经通过。
 * 站点主要给「评价」字段（S / A+ / 已跳过 / 未通过 / 未提交 …）：
 * 评价只要不是「未通过 / 未提交」，就算做过；没填评价时退回看评测状态。
 */
export function isSolved(meta: { rank?: string; judgeStatus?: string }): boolean {
  const rank = String(meta.rank || '').trim();
  if (rank) {
    return !/未通过|未提交|未做|未开始/i.test(rank);
  }
  const status = String(meta.judgeStatus || '').trim();
  if (!status) {
    return false;
  }
  if (/未通过|未提交|未做|未开始/i.test(status)) {
    return false;
  }
  return /AC|accept|通过/i.test(status);
}

/** 树里的 `⏱ 1s · 256MB` 小标签。 */
function formatLimits(ref: ProblemRef): string {
  const time = (ref.time || '').trim();
  const memory = (ref.memory || '').trim();
  if (!time && !memory) {
    return '';
  }
  return [time && `⏱ ${time}`, memory && `💾 ${memory}`].filter(Boolean).join(' · ');
}

function describe(meta: ProblemMeta): string {
  const [no, title] = splitProblemName(meta.short || meta.title || '');
  if (no && title) {
    return `${no}. ${title}`;
  }
  return meta.title || meta.id;
}

function parseProblemLinks(html: string): ProblemMeta[] {
  return parseProblemRows(html).map((row) => ({
    id: row.pid,
    title: row.title,
    short: row.no ? `${row.no}. ${row.title}` : row.title,
    url: `/problem/${row.pid}`,
    memory: '', time: '', type: '', judge: '', foreign: '',
    submitAction: `/problem/${row.pid}/submit`,
    languages: [],
    no: row.no,
    rank: row.rank,
    judgeStatus: row.judgeStatus,
    deadline: row.deadline,
  }));
}

type SubmissionNode =
  | { kind: 'submission'; sid: string; item: SubmissionItem }
  | { kind: 'info'; label: string; description?: string; command?: string }
  | { kind: 'more'; nextPage: number };

/** `/submissions` 的筛选参数，和 CLI 的 --problem/--submitter/--status/--language/--min-score/--max-score 一致。 */
export interface SubmissionFilter {
  problem_id?: string;
  submitter?: string;
  contest_id?: string;
  status?: string;
  language?: string;
  min_score?: string;
  max_score?: string;
}

export function hasFilter(filter: SubmissionFilter | undefined): boolean {
  return Boolean(filter) && Object.values(filter!).some((value) => value !== undefined && value !== '');
}

export function describeFilter(filter: SubmissionFilter | undefined): string {
  if (!filter) {
    return '';
  }
  const parts: string[] = [];
  if (filter.problem_id) {
    parts.push(`题目 ${filter.problem_id}`);
  }
  if (filter.submitter) {
    parts.push(`提交者 ${filter.submitter}`);
  }
  if (filter.contest_id) {
    parts.push(`比赛 ${filter.contest_id}`);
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
  return parts.join(' · ');
}

export class SubmissionsProvider implements vscode.TreeDataProvider<SubmissionNode> {
  private readonly emitter = new vscode.EventEmitter<SubmissionNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private items: SubmissionItem[] = [];
  private page = 1;
  private error?: string;
  private loading = false;
  /** 正在跑的那次请求：reload/loadMore 互相等待，避免并发导致状态锁死 */
  private inflight?: Promise<void>;
  /** 某一页返回空数组后就不再给「加载更多」，否则面板里会一直点下去。 */
  private exhausted = false;
  filter: SubmissionFilter = {};

  constructor(private readonly getClient: () => Promise<SevenFa4Client | undefined>) {}

  /** 面板要把列表画在 Webview 里，直接读快照。 */
  get list(): SubmissionItem[] {
    return this.items.slice();
  }

  get isLoading(): boolean {
    return this.loading;
  }

  get lastError(): string | undefined {
    return this.error;
  }

  get hasMore(): boolean {
    return this.items.length > 0 && !this.exhausted && !this.loading;
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  clear(): void {
    this.items = [];
    this.page = 1;
    this.error = undefined;
    this.exhausted = false;
    this.filter = {};
    this.refresh();
  }

  async setFilter(filter: SubmissionFilter): Promise<void> {
    this.filter = filter;
    await this.reload();
  }

  async reload(): Promise<void> {
    // 上一轮还没回来就干等它结束：直接 return 会让调用方拿到「空 + loading」的快照，
    // 面板就会永远停在「正在加载提交记录…」。
    if (this.inflight) {
      await this.inflight.catch(() => undefined);
    }
    this.page = 1;
    this.items = [];
    this.exhausted = false;
    this.error = undefined;
    await this.loadMore();
  }

  async loadMore(): Promise<void> {
    if (this.inflight) {
      await this.inflight.catch(() => undefined);
    }
    const run = this.fetchPage();
    this.inflight = run;
    try {
      await run;
    } finally {
      if (this.inflight === run) {
        this.inflight = undefined;
      }
    }
  }

  private async fetchPage(): Promise<void> {
    this.loading = true;
    this.refresh();
    try {
      const client = await this.getClient();
      if (!client) {
        this.error = '未登录';
        return;
      }
      const items = await client.submissions({ ...this.filter }, this.page);
      this.error = undefined;
      this.items.push(...items);
      if (items.length) {
        this.page += 1;
      } else {
        this.exhausted = true;
      }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
      this.refresh();
    }
  }

  getTreeItem(node: SubmissionNode): vscode.TreeItem {
    if (node.kind === 'info') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
      item.description = node.description;
      item.iconPath = new vscode.ThemeIcon(
        node.label.includes('失败') ? 'warning' : node.command ? 'filter' : 'info',
      );
      if (node.command) {
        item.command = { command: node.command, title: '修改筛选' };
      }
      return item;
    }
    if (node.kind === 'more') {
      const item = new vscode.TreeItem('加载更多…', vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon('ellipsis');
      item.command = { command: 'sevenfa4.loadMoreSubmissions', title: '加载更多' };
      return item;
    }
    const info = node.item.info || {};
    const state = resultState(node.item);
    const no = info.problemEid || info.problemId || '-';
    // 提交者：站点通常给 user / nickname，个别接口只给 uid
    const who = String(info.user || info.nickname || (info.uid !== undefined ? info.uid : '') || '').trim();
    const item = new vscode.TreeItem(`#${info.submissionId}  ${no} ${info.problemName || ''}`.trim(), vscode.TreeItemCollapsibleState.None);
    item.description = [
      who ? `@${who}` : '',
      state.text,
      state.score !== '-' ? `${state.score} 分` : '',
      state.time ? `${state.time} ms` : '',
      state.memory ? `${Math.max(1, Math.round(state.memory / 1024))} MB` : '',
      info.language || '',
    ].filter(Boolean).join(' · ');
    item.tooltip = new vscode.MarkdownString(
      `**#${info.submissionId}** ${info.problemEid || ''} ${info.problemName || ''}\n\n` +
      `- 提交者：${who || '未知'}（uid ${info.uid ?? '-'} / id ${info.userId ?? '-'}）\n` +
      `- 状态：${state.text}\n- 分数：${state.score}\n- 用时：${state.time ?? 0} ms\n- 内存：${state.memory ?? 0} KB\n- 提交：${info.submitTime || ''}`,
    );
    item.contextValue = 'submission';
    item.iconPath = new vscode.ThemeIcon(iconFor(state.text));
    item.command = { command: 'sevenfa4.openSubmission', title: '查看提交', arguments: [String(info.submissionId)] };
    return item;
  }

  getChildren(node?: SubmissionNode): SubmissionNode[] {
    if (node) {
      return [];
    }
    const nodes: SubmissionNode[] = [];
    if (hasFilter(this.filter)) {
      nodes.push({
        kind: 'info',
        label: `筛选：${describeFilter(this.filter)}`,
        description: '点击修改',
        command: 'sevenfa4.filterSubmissions',
      });
    }
    if (this.loading && !this.items.length) {
      return [...nodes, { kind: 'info', label: '正在加载提交记录…' }];
    }
    if (this.error) {
      return [...nodes, { kind: 'info', label: '提交记录加载失败', description: this.error }];
    }
    if (!this.items.length) {
      return [...nodes, { kind: 'info', label: hasFilter(this.filter) ? '没有符合条件的提交' : '没有提交记录' }];
    }
    return [
      ...nodes,
      ...this.items.map((item) => ({ kind: 'submission' as const, sid: String(item.info?.submissionId || ''), item })),
      ...(this.hasMore ? [{ kind: 'more' as const, nextPage: this.page }] : []),
    ];
  }
}

function iconFor(status: string): string {
  const text = status.toLowerCase();
  if (text.includes('accept') || status.includes('通过')) {
    return 'pass-filled';
  }
  if (text.includes('judging') || text.includes('running') || text.includes('pending') || status.includes('评测中')) {
    return 'clock';
  }
  if (text.includes('compile')) {
    return 'warning';
  }
  return 'error';
}

type LessonNode =
  | { kind: 'info'; label: string; description?: string }
  | { kind: 'lesson'; meta: ProblemMeta; media: LessonMedia };

/**
 * 教程视图：L 开头的条目不是题，是讲义/视频课。
 * 题目树里已经把它们隐藏，这里只把「有视频」的单独列出来，点击直接播放。
 */
export class LessonsProvider implements vscode.TreeDataProvider<LessonNode> {
  private readonly emitter = new vscode.EventEmitter<LessonNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private lessons: ProblemMeta[] = [];
  private media = new Map<string, LessonMedia>();
  private detecting = false;
  private error?: string;

  constructor(private readonly getClient: () => Promise<SevenFa4Client | undefined>) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  setLessons(list: ProblemMeta[]): void {
    this.lessons = list.slice();
    const ids = new Set(list.map((meta) => meta.id));
    for (const id of [...this.media.keys()]) {
      if (!ids.has(id)) {
        this.media.delete(id);
      }
    }
    this.error = undefined;
    this.refresh();
  }

  /** 逐个抓教程页，看有没有能播的（外链播放器 iframe 或 <video>/mp4 直链）。 */
  async detect(): Promise<void> {
    if (this.detecting || !this.lessons.length) {
      return;
    }
    this.detecting = true;
    this.refresh();
    try {
      const client = await this.getClient();
      if (!client) {
        this.error = '未登录';
        return;
      }
      const todo = this.lessons.filter((meta) => !this.media.has(meta.id));
      const results = await Promise.allSettled(
        todo.map(async (meta) => ({ id: meta.id, media: await client.lessonMedia(meta.id) })),
      );
      for (const result of results) {
        if (result.status === 'fulfilled') {
          this.media.set(result.value.id, result.value.media);
        }
      }
      this.error = undefined;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.detecting = false;
      this.refresh();
    }
  }

  getTreeItem(node: LessonNode): vscode.TreeItem {
    if (node.kind === 'info') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
      item.description = node.description;
      item.iconPath = new vscode.ThemeIcon('info');
      return item;
    }
    const { meta, media } = node;
    const item = new vscode.TreeItem(meta.short || meta.title || `#${meta.id}`, vscode.TreeItemCollapsibleState.None);
    item.description = [
      meta.no,
      media.iframes.length ? `外链视频 ×${media.iframes.length}` : `视频 ×${media.videos.length}`,
    ].filter(Boolean).join(' · ');
    item.iconPath = new vscode.ThemeIcon('play-circle');
    item.contextValue = 'lesson';
    item.command = { command: 'sevenfa4.openLesson', title: '打开教程', arguments: [meta] };
    item.tooltip = new vscode.MarkdownString(
      `**${meta.short || meta.title}**\n\n- 题号：${meta.no || '-'}\n- 教程 ID：${meta.id}\n` +
      `- 视频：外链播放器 ${media.iframes.length} 个 / 直链 ${media.videos.length} 个`,
    );
    return item;
  }

  getChildren(node?: LessonNode): LessonNode[] {
    if (node) {
      return [];
    }
    if (this.error) {
      return [{ kind: 'info', label: '教程检查失败', description: this.error }];
    }
    if (!this.lessons.length) {
      return [{ kind: 'info', label: '没有教程（L 开头的讲义/视频课会显示在这里）' }];
    }
    if (this.detecting && !this.media.size) {
      return [{ kind: 'info', label: '正在检查教程里的视频…' }];
    }
    const withMedia = this.lessons
      .map((meta) => ({ meta, media: this.media.get(meta.id) }))
      .filter((entry) => lessonHasMedia(entry.media))
      .sort((a, b) => {
        const left = noSortKey(a.meta.no || a.meta.title);
        const right = noSortKey(b.meta.no || b.meta.title);
        for (let i = 0; i < Math.min(left.length, right.length); i++) {
          if (left[i] !== right[i]) {
            return left[i] - right[i];
          }
        }
        return left.length - right.length;
      })
      .map((entry) => ({ kind: 'lesson' as const, meta: entry.meta, media: entry.media! }));
    if (!withMedia.length) {
      return [{ kind: 'info', label: '暂无带视频的教程', description: `${this.lessons.length} 条教程里都没有可播放的视频` }];
    }
    return withMedia;
  }
}
