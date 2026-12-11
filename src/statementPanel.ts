import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { problemRoot } from './config';
import { decodeEntities } from './statement';
import { BASE_CSS } from './ui';

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 允许直接出现在题面里的行内 HTML（其余标签一律当文本转义，避免 XSS）。 */
const INLINE_TAG_SET = new Set([
  'b', 'strong', 'i', 'em', 'u', 's', 'del', 'sub', 'sup', 'code', 'kbd', 'span',
  'font', 'center', 'a', 'img', 'br', 'wbr', 'mark', 'small', 'big',
]);
const BLOCK_TAG_SET = new Set([
  'p', 'div', 'center', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'hr',
  'ul', 'ol', 'li', 'pre', 'blockquote', 'details', 'summary', 'section', 'figure', 'figcaption',
]);
const TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;

function cleanAttributes(raw: string): string {
  const allowed = new Set(['href', 'src', 'alt', 'title', 'width', 'height', 'align', 'colspan', 'rowspan', 'target', 'rel']);
  const attrs: string[] = [];
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw || '')) !== null) {
    const name = match[1].toLowerCase();
    if (!allowed.has(name) || name.startsWith('on')) {
      continue;
    }
    const value = (match[3] ?? match[4] ?? match[5] ?? '').replace(/"/g, '&quot;');
    if ((name === 'href' || name === 'src') && /^\s*(javascript|data:text\/html|vbscript)/i.test(value)) {
      continue;
    }
    attrs.push(`${name}="${value}"`);
  }
  return attrs.length ? ` ${attrs.join(' ')}` : '';
}

/** 一整行都是 HTML（或块级标签开头）时：白名单标签保留，其余文本转义。 */
function sanitizeHtmlLine(raw: string): string {
  let out = '';
  let last = 0;
  TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TAG_RE.exec(raw)) !== null) {
    out += escapeHtml(raw.slice(last, match.index));
    const tag = match[1].toLowerCase();
    const allowed = BLOCK_TAG_SET.has(tag) || INLINE_TAG_SET.has(tag);
    if (!allowed) {
      out += escapeHtml(match[0]);
    } else if (match[0].startsWith('</')) {
      out += `</${tag}>`;
    } else {
      out += `<${tag}${cleanAttributes(match[2])}${/\/\s*>$/.test(match[0]) ? ' />' : '>'}`;
    }
    last = match.index + match[0].length;
  }
  return out + escapeHtml(raw.slice(last));
}

/** `$$..$$` / `\[..\]` 是行间公式，`$..$` / `\(..\)` 是行内公式；结束的 `$` 后面不能紧跟数字（避免误吞价格）。 */
const MATH_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$([^\s$][^$\n]*?)\$(?!\d)/g;

/**
 * 站点（MathJax）容忍但 KaTeX 会报错的写法，统一补成安全形式：
 * `s_\min` / `a^\max` / `_\le` 这类「上下标直接跟命令」要加花括号，
 * 否则 KaTeX 只把 `\min` 当单 token，渲染成红色原文（题 72806 就是这种）。
 */
function normalizeTex(tex: string): string {
  return tex
    .replace(/([_^])\s*(\\[A-Za-z]+)/g, '$1{$2}')
    // 有的题把 min/max 写成 \operatorname{min}，KaTeX 里换成内置命令更保险
    .replace(/\\operatorname\*?\{(min|max|lim|arg)\}/g, '\\$1');
}

function renderInline(text: string): string {
  const stash: string[] = [];
  const keep = (html: string) => `@@PH${stash.push(html) - 1}@@`;

  // 1) 行内代码
  let out = text.replace(/`([^`]+)`/g, (_, code: string) => keep(`<code>${escapeHtml(code)}</code>`));
  // 2) 白名单里的原始 HTML（<br> / <img> / <sub> …），顺手过滤 on* 和 javascript:
  out = out.replace(TAG_RE, (whole: string, name: string, attrs: string) => {
    const tag = name.toLowerCase();
    if (!INLINE_TAG_SET.has(tag)) {
      return whole;
    }
    if (whole.startsWith('</')) {
      return keep(`</${tag}>`);
    }
    return keep(`<${tag}${cleanAttributes(attrs)}${/\/\s*>$/.test(whole) ? ' />' : '>'}`);
  });
  // 3) 公式
  out = out.replace(MATH_RE, (whole: string, d1?: string, d2?: string, i1?: string, i2?: string) => {
    const tex = normalizeTex((d1 ?? d2 ?? i1 ?? i2 ?? '').trim());
    if (!tex) {
      return whole;
    }
    const display = d1 !== undefined || d2 !== undefined;
    const escaped = escapeHtml(tex);
    // 交给页面里的 KaTeX auto-render，这里只还原定界符
    return keep(display ? `$$${escaped}$$` : `$${escaped}$`);
  });
  // 4) <https://…> 自动链接
  out = out.replace(/<((?:https?|ftp):\/\/[^>\s]+)>/g, (_: string, url: string) => keep(`<a href="${url}">${url}</a>`));

  // 5) 转义后处理行内语法
  out = escapeHtml(out);
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+?)(?:\s+"[^"]*")?\)/g, '<img alt="$1" src="$2">');
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+?)(?:\s+"[^"]*")?\)/g, '<a href="$2">$1</a>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/(^|[^_\w])_([^_\n]+)_(?![\w])/g, '$1<em>$2</em>');
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  out = out.replace(/@@PH(\d+)@@/g, (_: string, index: string) => stash[Number(index)]);
  return out;
}

/** 极简 markdown 渲染：标题、列表、代码块、表格、引用、图片、行内代码。 */
/** 表格单元格拆分：`\|` 当字面竖线，代码和公式里的 `|` 不拆。 */
function splitRow(row: string): string[] {
  const text = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  let inCode = false;
  let mathMark = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (!inCode && ch === '$') {
      if (mathMark === '') {
        mathMark = '$';
      } else {
        mathMark = '';
      }
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode && mathMark === '') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

const isTableSeparator = (line: string): boolean =>
  /-/.test(line) && /^[\s|:-]+$/.test(line) && (line.match(/\|/g) || []).length >= 1;

export function renderMarkdown(markdown: string): string {
  // 先把围栏代码块和跨行的 $$…$$ 抽成占位，逐行处理时就不会被拆散
  const blocks: string[] = [];
  const keepBlock = (htmlText: string) => `@@B${blocks.push(htmlText) - 1}@@`;
  // 题面里常见 &lt; &amp; &le; 这类实体（7FA4 存的是转义后的 HTML）
  let source = decodeEntities((markdown || '').replace(/\r\n/g, '\n'));
  source = source.replace(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm, (_: string, code: string) =>
    keepBlock(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`));
  source = source.replace(/^[ \t]*```[^\n]*\n([\s\S]*)$/m, (_: string, code: string) =>
    keepBlock(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`));
  source = source.replace(/^[ \t]*\$\$([\s\S]*?)\$\$[ \t]*$/gm, (_: string, tex: string) =>
    keepBlock(`<div class="math-block">$$${escapeHtml(tex.trim())}$$</div>`));

  const lines = source.split('\n');
  const html: string[] = [];
  let paragraph: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];
  let listType: 'ul' | 'ol' | null = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      html.push(`<p>${renderInline(paragraph.join(' '))}</p>`);
      paragraph = [];
    }
  };
  const closeList = () => {
    if (listType) {
      html.push(`</${listType}>`);
      listType = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const blockToken = /^@@B(\d+)@@$/.exec(line.trim());
    if (blockToken) {
      flushParagraph();
      closeList();
      html.push(blocks[Number(blockToken[1])] || '');
      continue;
    }
    const fence = /^```/.exec(line);
    if (fence) {
      if (inCode) {
        html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        inCode = false;
        codeLines = [];
      } else {
        flushParagraph();
        closeList();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      closeList();
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      closeList();
      const level = heading[1].length;
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }

    if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      flushParagraph();
      closeList();
      html.push('<hr>');
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      flushParagraph();
      closeList();
      const quoted: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoted.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      i--;
      html.push(`<blockquote>${quoted.map((text) => (text.trim() ? `<p>${renderInline(text)}</p>` : '')).join('')}</blockquote>`);
      continue;
    }

    // 表格：表头 + 分隔行；旧题面没有分隔行时，连续两行含竖线也按表格渲染
    const tableRow = (value: string) => /\|/.test(value) && splitRow(value).length >= 2;
    if (tableRow(line) && i + 1 < lines.length && (isTableSeparator(lines[i + 1]) || tableRow(lines[i + 1]))) {
      flushParagraph();
      closeList();
      const head = splitRow(line);
      const hasSeparator = isTableSeparator(lines[i + 1]);
      const rows: string[][] = [];
      i += hasSeparator ? 2 : 1;
      while (i < lines.length && lines[i].trim() && /\|/.test(lines[i])) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      i--;
      html.push('<table><thead><tr>' + head.map((cell) => `<th>${renderInline(cell)}</th>`).join('') + '</tr></thead><tbody>' +
        rows.map((row) => '<tr>' + row.map((cell) => `<td>${renderInline(cell)}</td>`).join('') + '</tr>').join('') +
        '</tbody></table>');
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      flushParagraph();
      const wanted: 'ul' | 'ol' = bullet ? 'ul' : 'ol';
      if (listType !== wanted) {
        closeList();
        listType = wanted;
        html.push(`<${wanted}>`);
      }
      html.push(`<li>${renderInline((bullet || ordered)![1])}</li>`);
      continue;
    }

    // 列表项的续行（缩进但不是新条目）
    if (listType && /^\s{2,}\S/.test(line)) {
      const index = html.length - 1;
      if (index >= 0 && html[index].startsWith('<li>')) {
        html[index] = `${html[index].slice(0, -5)} ${renderInline(line.trim())}</li>`;
        continue;
      }
    }

    // 4 空格 / tab 开头的缩进代码块
    if (/^(?: {4}|\t)/.test(line) && !paragraph.length) {
      const code: string[] = [];
      while (i < lines.length && (/^(?: {4}|\t)/.test(lines[i]) || !lines[i].trim())) {
        code.push(lines[i].replace(/^(?: {4}|\t)/, ''));
        i++;
      }
      i--;
      html.push(`<pre><code>${escapeHtml(code.join('\n').replace(/\n+$/, ''))}</code></pre>`);
      continue;
    }

    // 块级 HTML（<p> / <div> / <center> … 开头）原样输出，危险属性照样过滤
    if (/^\s*<\/?(?:p|div|center|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|pre|blockquote|details|summary|section|figure|figcaption|hr)\b/i.test(line)) {
      flushParagraph();
      closeList();
      html.push(sanitizeHtmlLine(line.trim()));
      continue;
    }

    closeList();
    paragraph.push(line.trim().replace(/\s+$/, ''));
    if (/\s{2,}$|\\$/.test(line)) {
      paragraph.push('<br>');
    }
  }

  flushParagraph();
  closeList();
  if (inCode) {
    html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }
  return html.join('\n');
}

/** key 相同的面板复用；不同 key 各开一个，避免题解/帮助互相覆盖。 */
export interface PanelOptions {
  baseDir?: string;
  url?: string;
  notice?: string;
  subtitle?: string;
  key?: string;
  /** 有值时在标题栏显示「拉取题目」按钮 */
  pullToken?: string;
}

export class StatementPanel {
  private static panels = new Map<string, StatementPanel>();
  private readonly panel: vscode.WebviewPanel;
  private pullToken?: string;

  private constructor(panel: vscode.WebviewPanel, private readonly extensionUri: vscode.Uri, private readonly key: string) {
    this.panel = panel;
    this.panel.onDidDispose(() => {
      if (StatementPanel.panels.get(this.key) === this) {
        StatementPanel.panels.delete(this.key);
      }
    });
    this.panel.webview.onDidReceiveMessage((message: { type?: string }) => {
      if (message?.type === 'pull' && this.pullToken) {
        void vscode.commands.executeCommand('sevenfa4.pull', { pid: this.pullToken, token: this.pullToken });
      }
    });
  }

  static show(
    context: vscode.ExtensionContext,
    title: string,
    markdown: string,
    options: PanelOptions = {},
  ): void {
    const key = options.key || '__default__';
    let panel = StatementPanel.panels.get(key);
    if (!panel) {
      const webviewPanel = vscode.window.createWebviewPanel(
        'sevenfa4.statement',
        title,
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [
          vscode.Uri.joinPath(context.extensionUri, 'resources'),
          vscode.Uri.file(problemRoot(context)),
          ...(vscode.workspace.workspaceFolders || []).map((folder) => folder.uri),
        ] },
      );
      panel = new StatementPanel(webviewPanel, context.extensionUri, key);
      StatementPanel.panels.set(key, panel);
    }
    panel.update(title, markdown, options);
    panel.panel.reveal(vscode.ViewColumn.Beside, true);
  }

  private update(title: string, markdown: string, options: PanelOptions): void {
    this.panel.title = title;
    this.pullToken = options.pullToken;
    const webview = this.panel.webview;
    let text = markdown;
    if (options.baseDir) {
      text = text.replace(/(!\[[^\]]*\]\()([^)\s]+)(\))/g, (whole, head: string, src: string, tail: string) => {
        if (/^(https?:|data:|vscode-)/.test(src)) {
          return whole;
        }
        const file = path.join(options.baseDir!, src.replace(/^\.\//, ''));
        if (!fs.existsSync(file)) {
          return whole;
        }
        return `${head}${webview.asWebviewUri(vscode.Uri.file(file)).toString()}${tail}`;
      });
    }
    const notice = options.notice ? `<div class="notice">${escapeHtml(options.notice)}</div>` : '';
    const link = options.url ? `<a class="source" href="${escapeHtml(options.url)}">在浏览器打开</a>` : '';
    const pull = options.pullToken
      ? '<button class="pull" id="pull-btn" type="button">↓ 拉取题目</button>'
      : '';
    const subtitle = options.subtitle ? `<div class="subtitle">${escapeHtml(options.subtitle)}</div>` : '';

    // 本地 KaTeX：离线也能渲染公式（打包在 resources/katex 里）
    const katexDir = vscode.Uri.joinPath(this.extensionUri, 'resources', 'katex');
    const katexCss = webview.asWebviewUri(vscode.Uri.joinPath(katexDir, 'katex.min.css'));
    const katexJs = webview.asWebviewUri(vscode.Uri.joinPath(katexDir, 'katex.min.js'));
    const autoRenderJs = webview.asWebviewUri(vscode.Uri.joinPath(katexDir, 'auto-render.min.js'));
    const nonce = randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, '');

    webview.html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data: ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src ${webview.cspSource} 'nonce-${nonce}';">
<link rel="stylesheet" href="${katexCss}">
<style>
  body { font-family: var(--vscode-font-family); font-size: 14px; line-height: 1.65; padding: 0 22px 40px; color: var(--vscode-foreground); }
  header { display: flex; align-items: baseline; gap: 12px; border-bottom: 1px solid var(--vscode-panel-border); padding: 14px 0; margin-bottom: 16px; position: sticky; top: 0; z-index: 100; isolation: isolate; background: var(--vscode-editor-background); }
  header h1 { font-size: 16px; margin: 0; flex: 1; }
  .source { font-size: 12px; color: var(--vscode-textLink-foreground); text-decoration: none; }
  .pull { font: inherit; font-size: 12px; padding: 4px 10px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 1px solid transparent; border-radius: 3px; }
  .pull:hover { background: var(--vscode-button-hoverBackground); }
  .notice { background: var(--vscode-inputValidation-warningBackground); border: 1px solid var(--vscode-inputValidation-warningBorder); padding: 8px 10px; border-radius: 4px; margin-bottom: 14px; }
  .subtitle { font-size: 12px; color: var(--vscode-descriptionForeground); margin: -6px 0 14px; }
  h1, h2, h3, h4 { line-height: 1.3; margin: 1.2em 0 .5em; }
  h1 { font-size: 1.5em; } h2 { font-size: 1.25em; } h3 { font-size: 1.1em; }
  pre { background: var(--vscode-textCodeBlock-background); padding: 10px 12px; border-radius: 4px; overflow-x: auto; }
  code { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  pre code { background: transparent; padding: 0; }
  table { border-collapse: collapse; margin: 12px 0; }
  th, td { border: 1px solid var(--vscode-panel-border); padding: 5px 10px; text-align: left; }
  img { max-width: 100%; background: #fff; padding: 4px; border-radius: 4px; }
  blockquote { margin: 10px 0; padding: 2px 12px; border-left: 3px solid var(--vscode-textLink-foreground); color: var(--vscode-descriptionForeground); }
  .math { font-family: var(--vscode-editor-font-family); color: var(--vscode-textPreformat-foreground); }
  .math-block { overflow-x: auto; padding: 2px 0; }
  blockquote p { margin: 4px 0; }
  td, th { max-width: 60ch; word-break: break-word; }
  h1, h2, h3, h4, h5, h6 { overflow: visible; line-height: 1.7; padding: 3px 0; }
  .katex { font-size: 1.05em; }
  .katex-display { overflow-x: auto; overflow-y: hidden; padding: 4px 0; }
  .katex-error { color: var(--vscode-errorForeground); }
  hr { border: none; border-top: 1px solid var(--vscode-panel-border); margin: 18px 0; }
  ${BASE_CSS}
</style>
</head>
<body>
<header><h1>${escapeHtml(title)}</h1>${pull}${link}</header>
${subtitle}
${notice}
${renderMarkdown(text)}
<script nonce="${nonce}" src="${katexJs}"></script>
<script nonce="${nonce}" src="${autoRenderJs}"></script>
<script nonce="${nonce}">
(function () {
  var bs = String.fromCharCode(92);
  var api = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  // 重载窗口后用来还原题面面板
  if (api) { try { api.setState({ sevenfa4Statement: ${JSON.stringify(this.key)} }); } catch (e) {} }
  var pullButton = document.getElementById('pull-btn');
  if (pullButton && api) {
    pullButton.addEventListener('click', function () { api.postMessage({ type: 'pull' }); });
  }
  function run() {
    if (typeof renderMathInElement !== 'function') { return; }
    try {
      renderMathInElement(document.body, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '$', right: '$', display: false },
          { left: bs + '(', right: bs + ')', display: false },
          { left: bs + '[', right: bs + ']', display: true }
        ],
        throwOnError: false,
        strict: false,
        ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code', 'option']
      });
    } catch (e) {}
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', run);
  } else {
    run();
  }
})();
</script>
</body>
</html>`;
  }
}
