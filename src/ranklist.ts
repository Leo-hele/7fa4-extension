import * as vscode from 'vscode';
import { SevenFa4Client } from './api';

/** 榜单的两种数据源：进度排行（/ranklist）与 quiz 排行（/progress/quiz）。 */
export type RankMode = 'progress' | 'quiz';

const MODE_INFO: Record<RankMode, { url: string; title: string }> = {
  progress: { url: '/ranklist?default=1', title: '进度排行' },
  quiz: { url: '/progress/quiz', title: 'Quiz 排行' },
};

export interface RankRow {
  cells: string[];
  /** 行里带 /user/<uid> 链接时记下来，点击就能打开主页 */
  uid?: string;
}

interface TableData {
  headers: string[];
  rows: RankRow[];
}

type RankNode =
  | { kind: 'row'; row: RankRow }
  | { kind: 'info'; label: string; description?: string; command?: string };

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    // quiz 页有前端模板占位符（${result} / ${problemname}），原样显示没意义
    .replace(/\$\{[^}]*\}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 通用表格解析：表头取 th，行取 td，并记住每行的用户主页链接。
 * 进度表第一列是名次（纯数字），有这个特征就先按它过滤；quiz 表结构不确定，
 * 认不出名次列就保留所有行 —— 宁可多显示，也不要整张表空掉。
 */
export function parseTable(html: string): TableData {
  const headers = [...html.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)]
    .map((cell) => stripTags(cell[1]))
    .filter(Boolean);
  const all: RankRow[] = [];
  for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => stripTags(cell[1]));
    if (cells.length >= 2) {
      all.push({ cells, uid: /\/user\/(\d+)/.exec(tr[1])?.[1] });
    }
  }
  const ranked = all.filter((row) => /^\d+$/.test(row.cells[0]));
  return { headers, rows: ranked.length ? ranked : all };
}

export class RanklistProvider implements vscode.TreeDataProvider<RankNode> {
  private readonly emitter = new vscode.EventEmitter<RankNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private headers: string[] = [];
  private rows: RankRow[] = [];
  private error?: string;
  private loading = false;
  private me?: string;
  mode: RankMode = 'progress';
  limit = 50;

  constructor(private readonly getClient: () => Promise<SevenFa4Client | undefined>) {}

  refresh(): void {
    void this.reload();
  }

  toggleMode(): void {
    this.mode = this.mode === 'progress' ? 'quiz' : 'progress';
    this.rows = [];
    this.headers = [];
    this.error = undefined;
    this.refresh();
  }

  async reload(): Promise<void> {
    if (this.loading) {
      return;
    }
    this.loading = true;
    this.emitter.fire(undefined);
    try {
      const client = await this.getClient();
      if (!client) {
        this.error = '未登录';
        this.rows = [];
        return;
      }
      this.me = client.username;
      const response = await client.get(MODE_INFO[this.mode].url);
      const table = parseTable(response.text);
      this.headers = table.headers;
      this.rows = table.rows;
      this.error = table.rows.length ? undefined : `${MODE_INFO[this.mode].title}没能解析出数据（站点结构可能变了）`;
    } catch (error) {
      this.rows = [];
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
      this.emitter.fire(undefined);
    }
  }

  private isMine(cells: string[]): boolean {
    if (!this.me) {
      return false;
    }
    return cells.some((cell) => cell.includes(this.me as string));
  }

  getTreeItem(node: RankNode): vscode.TreeItem {
    if (node.kind === 'info') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
      item.description = node.description;
      item.iconPath = new vscode.ThemeIcon(
        node.command ? 'arrow-swap' : node.label.includes('失败') ? 'warning' : 'info',
      );
      if (node.command) {
        item.command = { command: node.command, title: '切换榜单' };
      }
      return item;
    }

    const cells = node.row.cells;
    const mine = this.isMine(cells);
    const rank = /^\d+$/.test(cells[0]) ? cells[0] : '';
    const name = cells[1] || '';
    const item = new vscode.TreeItem(
      `${rank ? `#${rank}  ` : ''}${name || cells[0]}${mine ? '（我）' : ''}`,
      vscode.TreeItemCollapsibleState.None,
    );
    // 从第 3 列开始按表头配对，例：通过 123 · 积分 456
    const details = cells.slice(2).map((value, index) => {
      const head = this.headers[index + 2] || '';
      if (!head || value === '') {
        return value;
      }
      return `${head} ${value}`;
    }).filter(Boolean);
    item.description = details.join(' · ');
    item.tooltip = new vscode.MarkdownString(
      this.headers.length
        ? this.headers.map((head, i) => `- ${head || `列${i + 1}`}：${cells[i] ?? ''}`).join('\n')
        : cells.join(' | '),
    );
    item.iconPath = new vscode.ThemeIcon(
      mine ? 'star-full' : rank && Number(rank) <= 3 ? 'trophy' : 'person',
    );
    if (node.row.uid) {
      item.command = {
        command: 'sevenfa4.openUserPage',
        title: '打开用户主页',
        arguments: [node.row.uid],
      };
    }
    return item;
  }

  getChildren(node?: RankNode): RankNode[] {
    if (node) {
      return [];
    }
    const nodes: RankNode[] = [
      {
        kind: 'info',
        label: `${MODE_INFO[this.mode].title}（点击切换进度 / Quiz）`,
        description: this.me ? `当前用户 ${this.me}` : undefined,
        command: 'sevenfa4.switchRanklist',
      },
    ];
    if (this.loading && !this.rows.length) {
      return [...nodes, { kind: 'info', label: '正在读取榜单…' }];
    }
    if (this.error) {
      return [...nodes, { kind: 'info', label: '榜单加载失败', description: this.error }];
    }
    if (!this.rows.length) {
      return [...nodes, { kind: 'info', label: '还没有排行数据' }];
    }
    return [
      ...nodes,
      ...this.rows.slice(0, this.limit).map((row) => ({ kind: 'row' as const, row })),
    ];
  }
}
