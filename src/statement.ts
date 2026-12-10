/** 题面解析：HTML → markdown、样例提取、文件 IO 识别、模板占位符。 */

/** 渲染页里的 <table> → 标准 Markdown 表格（带分隔行）。 */
function tableToMarkdown(tableHtml: string): string {
  const rows: string[][] = [];
  for (const tr of tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells: string[] = [];
    for (const cell of tr[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)) {
      cells.push(htmlPlainText(cell[1]).replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|'));
    }
    if (cells.length) {
      rows.push(cells);
    }
  }
  if (!rows.length) {
    return '';
  }
  const width = Math.max(...rows.map((row) => row.length));
  const format = (row: string[]) => `| ${[...row, ...Array(width - row.length).fill('')].join(' | ')} |`;
  return [
    format(rows[0]),
    `| ${Array(width).fill('---').join(' | ')} |`,
    ...rows.slice(1).map(format),
  ].join('\n');
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…', mdash: '—', ndash: '–',
  times: '×', divide: '÷', le: '≤', ge: '≥', ne: '≠', minus: '−', middot: '·',
};

function codePoint(value: number, whole: string): string {
  try {
    return Number.isFinite(value) ? String.fromCodePoint(value) : whole;
  } catch {
    return whole;
  }
}

export function decodeEntities(text: string): string {
  return (text || '')
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex: string) => codePoint(parseInt(hex, 16), whole))
    .replace(/&#(\d+);/g, (whole, dec: string) => codePoint(parseInt(dec, 10), whole))
    .replace(/&([a-z][a-z0-9]*);/gi, (whole, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? whole);
}

export function stripTags(text: string): string {
  return decodeEntities((text || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** HTML → 纯文本：块级元素换行、表格单元格用空格分开，保留「输入文件：x.in」这种写法。 */
export function htmlPlainText(html: string): string {
  let text = (html || '').replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  text = text.replace(/<\/t[dh]>/gi, ' ');
  text = text.replace(/<\/(p|div|tr|li|h[1-6]|table|section|pre)>/gi, '\n');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = decodeEntities(text.replace(/<[^>]+>/g, '').replace(/\u00a0/g, ' '));
  return text.replace(/[ \t]+/g, ' ');
}

/** TeX 里的 `<` / `>` 先转义，否则后面剥标签的正则会把 `$a < b > c$` 当成一个 HTML 标签吃掉。 */
function escapeAngles(text: string): string {
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 渲染后的题面 HTML → markdown（标题/列表/代码块/表格/公式尽量保留）。 */
export function htmlToText(html: string): string {
  let text = (html || '').replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '');

  // MathJax 渲染出来是一大坨 SVG，只保留 <title> 里的原始 TeX
  text = text.replace(
    /(<span[^>]*class="[^"]*\bmjpage\b[^"]*"[^>]*>)[\s\S]*?<title[^>]*>([\s\S]*?)<\/title>[\s\S]*?<\/span>/gi,
    (_: string, open: string, tex: string) => {
      const delimiter = /mjpage__block/.test(open) ? '$$' : '$';
      return `${delimiter}${escapeAngles(stripTags(tex))}${delimiter}`;
    },
  );
  // MathJax v3 用 <annotation encoding="application/x-tex">
  text = text.replace(
    /<annotation[^>]*encoding=["']application\/x-tex["'][^>]*>([\s\S]*?)<\/annotation>/gi,
    (_: string, tex: string) => `$${escapeAngles(stripTags(tex))}$`,
  );

  text = text.replace(/<img[^>]*src="([^"]+)"[^>]*>/gi, (_, src: string) => `\n![图片](${decodeEntities(src)})\n`);

  // 代码块里的换行要保留，先挖出来占位
  const stash: string[] = [];
  text = text.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, body: string) => {
    const language = /class="[^"]*language-([\w+-]+)/i.exec(body)?.[1] || '';
    const content = decodeEntities(
      body.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''),
    ).replace(/^\n+|\n+$/g, '');
    stash.push(`\`\`\`${language}\n${content}\n\`\`\``);
    return `\n\u0000CODE${stash.length - 1}\u0000\n`;
  });
  // 表格同样先挖出来：必须自带分隔行，否则会退化成普通段落
  text = text.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, body: string) => {
    const markdown = tableToMarkdown(body);
    if (!markdown) {
      return ' ';
    }
    stash.push(`\n${markdown}\n`);
    return `\n\u0000CODE${stash.length - 1}\u0000\n`;
  });

  // 其余部分把源码里的换行/缩进折成空格，否则 SVG 这类多行标签会把一句话拆散
  text = text.replace(/[ \t\r\n]+/g, ' ');

  text = text.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, body: string) => `\`${stripTags(body)}\``);
  // 渲染页里的 <strong>/<em> 还原成 markdown 强调，别直接丢掉
  text = text.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, (_: string, __: string, body: string) => `**${stripTags(body)}**`);
  text = text.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, (_: string, __: string, body: string) => `*${stripTags(body)}*`);

  for (let level = 1; level <= 6; level++) {
    const re = new RegExp(`<h${level}[^>]*>([\\s\\S]*?)<\\/h${level}>`, 'gi');
    text = text.replace(re, (_, body: string) => {
      const title = stripTags(body);
      return title ? `\n${'#'.repeat(level)} ${title}\n` : '';
    });
  }

  text = text.replace(/<li[^>]*>/gi, '\n- ');
  text = text.replace(/<\/t[dh]>/gi, ' | ');
  text = text.replace(/<\/tr>/gi, '\n');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|h[1-6]|tr|li|pre|table|blockquote)>/gi, '\n');
  text = decodeEntities(text.replace(/<[^>]+>/g, ''));
  text = text.replace(/[ \t\u00a0]+/g, ' ');
  text = text.replace(/ *\n */g, '\n');

  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, index: string) => '\n' + stash[Number(index)] + '\n');
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

const STATEMENT_CONTAINERS = [
  /<div[^>]*id="problem-content"[^>]*>/i,
  /<div[^>]*class="[^"]*markdown-body[^"]*"[^>]*>/i,
  /<div[^>]*class="[^"]*problem-statement[^"]*"[^>]*>/i,
  /<div[^>]*class="[^"]*ui bottom attached segment[^"]*"[^>]*>/i,
  /<div[^>]*class="[^"]*\bstatement\b[^"]*"[^>]*>/i,
];

/** start 指向某个 '<div'，返回该 div 的内部 HTML（正确配对嵌套）。 */
export function extractBalancedDiv(html: string, start: number): string {
  const tagRe = /<div\b[^>]*>|<\/div\s*>/gi;
  tagRe.lastIndex = start;
  const first = tagRe.exec(html);
  if (!first || first.index !== start) {
    return '';
  }
  const innerStart = tagRe.lastIndex;
  let depth = 1;
  let pos = innerStart;
  while (depth > 0) {
    tagRe.lastIndex = pos;
    const match = tagRe.exec(html);
    if (!match) {
      return html.slice(innerStart);
    }
    if (match[0].toLowerCase().startsWith('</')) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(innerStart, match.index);
      }
    } else {
      depth += 1;
    }
    pos = tagRe.lastIndex;
  }
  return '';
}

/** 兜底时整页转题面，先把菜单/导航/页脚这类整块 div 挖掉，避免把「贡献」等噪声带进题面。 */
function stripNoiseDivs(html: string): string {
  let out = html;
  const pattern = /<div[^>]*class="[^"]*\b(ui menu|menu|breadcrumb|footer|pagination|secondary)\b[^"]*"[^>]*>/gi;
  let guard = 0;
  let match: RegExpExecArray | null;
  while (guard++ < 60 && (match = pattern.exec(out)) !== null) {
    const inner = extractBalancedDiv(out, match.index);
    if (!inner) {
      pattern.lastIndex = match.index + match[0].length;
      continue;
    }
    const end = match.index + match[0].length + inner.length + '</div>'.length;
    out = out.slice(0, match.index) + ' ' + out.slice(end);
    pattern.lastIndex = 0;
  }
  return out;
}

/** 从题目页 HTML 里取题面正文；取不到就返回去掉导航/表单的整页。 */
export function extractStatementHtml(html: string): string {
  const page = html || '';
  for (const pattern of STATEMENT_CONTAINERS) {
    const match = pattern.exec(page);
    if (!match) {
      continue;
    }
    const fragment = extractBalancedDiv(page, match.index);
    if (stripTags(fragment).length > 40) {
      return fragment;
    }
  }
  let body = stripNoiseDivs(page);
  body = body.replace(/<div[^>]*class="[^"]*\bui menu\b[^"]*"[^>]*>[\s\S]*?<\/div>\s*<\/div>/gi, ' ');
  body = body.replace(/<form[^>]*id="submit_code"[^>]*>[\s\S]*?<\/form>/gi, ' ');
  body = body.replace(/<div[^>]*class="[^"]*ui main container[^"]*"[^>]*>/gi, ' ');
  return body;
}

export interface Samples {
  [key: string]: string;
}

/** 题面里的「样例 N 输入/输出」小节 → { 'N:输入': 内容 }。 */
export function parseSamples(markdown: string): Samples {
  const samples: Samples = {};
  const sectionRe = /^#{1,6}\s*样例\s*(\d+)\s*(输入|输出)\s*$([\s\S]*?)(?=^#{1,6}\s|(?![\s\S]))/gm;
  let match: RegExpExecArray | null;
  while ((match = sectionRe.exec(markdown)) !== null) {
    const index = match[1];
    const kind = match[2];
    const block = match[3];
    const fence = /```[^\n]*\n([\s\S]*?)```/.exec(block);
    const content = fence ? fence[1] : block.trim();
    samples[`${index}:${kind}`] = content.replace(/\n+$/, '') + '\n';
  }
  return samples;
}

export interface IoInfo {
  mode: 'stdin' | 'file';
  input: string;
  output: string;
}

const IO_VALUE = '([^\\s，。；、,;:：<>"\'（）()]{1,60})';
const IO_SKIP_WORDS = ['标准', '无', '不给', '省略', '同上', '格式', '说明', '文件', '以下', '见'];

const IO_IN_PATTERNS = [
  `输入文件(?:名)?\\s*(?:为|是)?\\s*[:：]\\s*${IO_VALUE}`,
  `输入文件(?:名)\\s*(?:为|是)\\s*${IO_VALUE}`,
  `输入文件(?:名)?\\s+${IO_VALUE}`,
  `从文件\\s*${IO_VALUE}\\s*(?:中)?(?:读|输入)`,
  `(?:input|in)\\s*file(?:name)?\\s*(?:is)?\\s*[:：]\\s*${IO_VALUE}`,
];

const IO_OUT_PATTERNS = [
  `输出文件(?:名)?\\s*(?:为|是)?\\s*[:：]\\s*${IO_VALUE}`,
  `输出文件(?:名)\\s*(?:为|是)\\s*${IO_VALUE}`,
  `输出文件(?:名)?\\s+${IO_VALUE}`,
  `输出(?:到|至|入)\\s*文件\\s*${IO_VALUE}`,
  `(?:output|out)\\s*file(?:name)?\\s*(?:is)?\\s*[:：]\\s*${IO_VALUE}`,
];

function ioFind(text: string, patterns: string[]): string {
  for (const pattern of patterns) {
    const re = new RegExp(pattern, 'gi');
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const value = (match[1] || '').trim().replace(/^[.,;，。；:：`'"]+|[.,;，。；:：`'"]+$/g, '');
      if (!value || IO_SKIP_WORDS.includes(value)) {
        continue;
      }
      // 文件名基本是 ASCII，可滤掉「输入文件格式」这类中文
      if (!/^[A-Za-z0-9_.\-]{1,64}$/.test(value)) {
        continue;
      }
      if (IO_SKIP_WORDS.some((word) => value.includes(word))) {
        continue;
      }
      return value;
    }
  }
  return '';
}

function stemOf(name: string): string {
  const index = name.lastIndexOf('.');
  return index > 0 ? name.slice(0, index) : name;
}

/** 从题面猜输入输出：先看页面 HTML，再看 markdown。 */
/** 评测方式里带 Special Judge / SPJ / 特殊 / 自定义 就是非逐行比较的题。 */
export function isSpecialJudge(judge?: string): boolean {
  return /special\s*judge|\bspj\b|specialjudge|自定义|特殊/i.test(String(judge || ''));
}

export function detectIo(markdown?: string, html?: string): IoInfo {
  const sources = [html ? htmlPlainText(html) : '', markdown || ''].filter(Boolean);
  let infile = '';
  let outfile = '';
  // 题目页顶部 brief 里的 label 最权威（正文里可能还有别的“输入文件”字样）
  if (html) {
    infile = /<span[^>]*class="[^"]*\bui label\b[^"]*"[^>]*>\s*输入文件(?:名)?\s*[:：]\s*([^<\s]+)/i.exec(html)?.[1] || '';
    outfile = /<span[^>]*class="[^"]*\bui label\b[^"]*"[^>]*>\s*输出文件(?:名)?\s*[:：]\s*([^<\s]+)/i.exec(html)?.[1] || '';
  }
  for (const text of sources) {
    infile = infile || ioFind(text, IO_IN_PATTERNS);
    outfile = outfile || ioFind(text, IO_OUT_PATTERNS);
    if (infile && outfile) {
      break;
    }
  }
  if (infile && !outfile) {
    outfile = stemOf(infile) + '.out';
  } else if (outfile && !infile) {
    infile = stemOf(outfile) + '.in';
  }
  if (!infile && !outfile) {
    return { mode: 'stdin', input: '', output: '' };
  }
  const base = (name: string) => name.replace(/\\/g, '/').split('/').pop() || '';
  return { mode: 'file', input: base(infile), output: base(outfile) };
}

export function ioFreopen(io: IoInfo | undefined): string {
  if (!io || io.mode !== 'file') {
    return '';
  }
  const lines: string[] = [];
  if (io.input) {
    lines.push(`    freopen("${io.input}", "r", stdin);`);
  }
  if (io.output) {
    lines.push(`    freopen("${io.output}", "w", stdout);`);
  }
  // 末尾保留一个换行，这样 {{freopen}} 独占一行时展开后能正确换行
  return lines.length ? lines.join('\n') + '\n' : '';
}

export function renderTemplate(text: string, values: Record<string, string>): string {
  let out = text;
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`{{${key}}}`).join(value);
  }
  return out;
}

export function sanitizeName(name: string | undefined, fallback = 'problem'): string {
  const cleaned = (name || '').trim().replace(/[\\/:*?"<>|\s]+/g, '_');
  return cleaned.replace(/^_+|_+$/g, '') || fallback;
}

/** 前缀可能是多字母（`Q` / `TR` / `S15` 之类），前缀后的点号可有可无。 */
const NO_PATTERN = /^\s*([A-Za-z]{0,4})(\.?)(\d+(?:\.\d+)+)\.?\s*(.*)$/;

/** 'Q6.5.5.1. 序列' → ['Q6.5.5.1', '序列']；'TR.12.9. 名字' → ['TR.12.9', '名字'] */
export function splitProblemName(name: string): [string, string] {
  const match = NO_PATTERN.exec(name || '');
  if (!match) {
    return ['', (name || '').trim()];
  }
  return [`${match[1]}${match[2]}${match[3]}`, match[4].trim()];
}

/** 'Q6.5.5.1' → '6.5.5.1'，'TR.12.9' → '12.9' */
export function noDigits(no: string): string {
  return (no || '').replace(/^[A-Za-z]*\.?/, '').trim().toLowerCase();
}

export function noSortKey(no: string): number[] {
  return ((no || '').match(/\d+/g) || []).map(Number);
}

export function isProblemNo(token: string): boolean {
  return /^[A-Za-z]{0,4}\.?\d+(?:\.\d+)+$/.test((token || '').trim());
}

/** 'luogu#P4597' → ['luogu', 'P4597'] */
export function parseForeign(text: string): [string, string] | null {
  const match = /^\s*([A-Za-z0-9_]+)\s*#\s*(\S+)\s*$/.exec(text || '');
  return match ? [match[1].toLowerCase(), match[2]] : null;
}
