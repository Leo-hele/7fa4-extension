import * as vscode from 'vscode';
import { escapeHtml, InteractivePanel } from './interactivePanel';

/** 站点会话客户端，只要能用 Cookie 发 GET 就够。 */
export interface PageClient {
  get(path: string, options?: unknown): Promise<{ status: number; text: string }>;
}

const STYLE = `
  /* 站点本身是浅色主题，这里跟着白底，别让 Semantic UI 的深字落在深色底上 */
  body { background: #fff; color: #222; padding: 12px 16px 40px; font-size: 13px; }
  header { display: flex; align-items: baseline; gap: 12px; border-bottom: 1px solid #ddd; padding-bottom: 8px; margin-bottom: 10px; }
  header h1 { font-size: 15px; margin: 0; flex: 1; color: #222; }
  a { color: #1678c2; }
  img { max-width: 100%; }
  .ui.main.container { max-width: none !important; }`;

function absolute(value: string, base: string): string {
  if (/^(https?:|data:|mailto:|#)/i.test(value)) {
    return value;
  }
  try {
    return new URL(value, `${base}/`).toString();
  } catch {
    return value;
  }
}

/** 页面头部引用的样式表（站点的 Semantic UI / 主题），补成绝对地址带进来。 */
function stylesheetLinks(html: string, base: string): string {
  const links = html.match(/<link[^>]+rel=["']?stylesheet["']?[^>]*>/gi) || [];
  return links
    .map((tag) => {
      const href = /href\s*=\s*"([^"]+)"/i.exec(tag);
      return href ? `<link rel="stylesheet" href="${escapeHtml(absolute(href[1], base))}">` : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** 去掉脚本 / 内联事件 / 弹窗，留下主体容器那一块，并把相对链接补成绝对地址。 */
function mainRegion(html: string, base: string): string {
  let out = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/href\s*=\s*"javascript:[^"]*"/gi, 'href="#"');

  // 站点导航、签到弹窗都在 <div class="ui main container"> 之前，把它前面整段砍掉
  const marker = /class="[^"]*ui main container[^"]*"/i.exec(out);
  if (marker && marker.index > 0) {
    const start = out.lastIndexOf('<div', marker.index);
    const bodyEnd = out.lastIndexOf('</body>');
    out = out.slice(start > 0 ? start : marker.index, bodyEnd > marker.index ? bodyEnd : out.length);
  }
  return out.replace(/\s(href|src)\s*=\s*"([^"]+)"/gi, (_whole, attr: string, value: string) =>
    ` ${attr.toLowerCase()}="${escapeHtml(absolute(value, base))}"`);
}

function titleOf(html: string, uid: string): string {
  const match = /<title>\s*([^<]{1,80}?)\s*<\/title>/i.exec(html);
  const raw = match ? match[1].replace(/\s+/g, ' ').trim() : '';
  // 形如「2025005011 - 用户 - 7FA4」：取第一段当学号/昵称
  const head = (raw.split(/\s+[-–|]\s+/)[0] || '').trim();
  return head && head !== uid ? `用户 ${head}（#${uid}）` : `用户 #${uid}`;
}

/**
 * 在编辑器旁边用 Webview 打开站点上的用户主页：走已登录会话抓 HTML，
 * 带上站点样式表渲染，链接点击交给系统浏览器。返回 false 表示没打开（调用方退回浏览器）。
 */
export async function openUserPage(
  context: vscode.ExtensionContext,
  client: PageClient,
  base: string,
  uid: string,
): Promise<boolean> {
  const url = `${base}/user/${uid}`;
  const page = await client.get(`/user/${uid}`);
  if (page.status !== 200) {
    return false;
  }
  const html = page.text || '';
  const title = titleOf(html, uid);

  InteractivePanel.open(
    context,
    `user:${uid}`,
    title,
    {
      body: `${stylesheetLinks(html, base)}
        <header><h1>${escapeHtml(title)}</h1><a href="${escapeHtml(url)}">在浏览器打开</a></header>
        <div id="page">${mainRegion(html, base)}</div>`,
      style: STYLE,
      styleSources: `'unsafe-inline' ${escapeHtml(new URL(base).origin)}`,
      cspExtra: 'img-src https: http: data:; font-src https: data:;',
      script: `document.addEventListener('click', function (e) {
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a) return;
        var href = a.getAttribute('href') || '';
        if (!href || href.charAt(0) === '#') return;
        e.preventDefault();
        vscode.postMessage({ type: 'open', url: a.href });
      });`,
    },
    async (message) => {
      if (message.type === 'open' && message.url) {
        await vscode.env.openExternal(vscode.Uri.parse(String(message.url)));
      }
    },
  );
  return true;
}
