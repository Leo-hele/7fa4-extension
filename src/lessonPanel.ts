import * as http from 'http';
import * as https from 'https';
import * as vscode from 'vscode';
import { LessonMedia, ProblemMeta, SevenFa4Client } from './api';
import { CookieJar } from './http';
import { escapeHtml, InteractivePanel } from './interactivePanel';

/**
 * 教程播放面板：L 教程不是题，正文里只有标题（有的带视频）。
 *
 * 站内视频（如 /problem/<id>/video）需要登录 Cookie，而 Webview 里 <video> 的请求
 * 不带站点 Cookie——所以这里起一个本地流代理（带 Cookie、透传 Range 支持拖进度条），
 * 面板关闭时自动停掉。外链播放器（bilibili 等）公开可看，iframe 直嵌即可。
 */

const STYLE = `
  body { background: #f7f7f7; color: #222; padding: 0; }
  .wrap { max-width: 980px; margin: 0 auto; padding: 18px 20px 48px; }
  .native-head { display: flex; align-items: baseline; gap: 12px; margin-bottom: 14px; }
  .native-head h1 { font-size: 18px; margin: 0; flex: 1; color: #222; }
  .native-head a { color: #1678c2; font-size: 12px; }
  .lesson-tag { color: #666; font-size: 12px; margin-bottom: 14px; }
  .player { max-width: 960px; margin: 0 auto 18px; }
  .player iframe, .player video { width: 100%; height: 480px; border: 0; border-radius: 8px; background: #000; display: block; }
  .player .caption { color: #666; font-size: 12px; margin-top: 4px; word-break: break-all; }
  .meta { color: #666; font-size: 13px; }`;

const PASSTHROUGH_HEADERS = new Set(['content-type', 'content-length', 'accept-ranges', 'content-range', 'last-modified', 'etag']);

/** 本地流代理：把带 Cookie 的站内视频流转成 127.0.0.1 上的普通 http 地址。 */
class LessonStreamProxy {
  private server?: http.Server;
  private readonly targets: string[] = [];

  constructor(private readonly jar: CookieJar) {}

  async start(): Promise<string> {
    if (this.server) {
      return this.root();
    }
    const server = http.createServer((req, res) => {
      const index = Number((req.url || '').replace(/^\/p\//, ''));
      const target = this.targets[Number.isInteger(index) ? index : -1];
      if (!target) {
        res.writeHead(404);
        res.end();
        return;
      }
      const url = new URL(target);
      const transport = url.protocol === 'http:' ? http : https;
      const request = transport.request(url, {
        method: 'GET',
        headers: {
          cookie: this.jar.header(),
          range: String(req.headers.range || ''),
          accept: '*/*',
        },
      }, (upstream) => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(upstream.headers)) {
          if (PASSTHROUGH_HEADERS.has(name.toLowerCase()) && typeof value === 'string') {
            headers[name] = value;
          }
        }
        res.writeHead(upstream.statusCode || 502, headers);
        upstream.pipe(res);
      });
      request.on('error', () => {
        try {
          res.writeHead(502);
          res.end();
        } catch {
          // 上游挂了还得把响应收尾
        }
      });
      request.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.server = server;
    return this.root();
  }

  /** 登记一条要代理的站内地址，返回本地代理路径。 */
  add(target: string): string {
    const index = this.targets.push(target) - 1;
    return `/p/${index}`;
  }

  private root(): string {
    const address = this.server?.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return `http://127.0.0.1:${port}`;
  }

  stop(): void {
    this.server?.close();
    this.server = undefined;
  }
}

/** 站内地址（相对路径或与站点同源）才需要代理；外链播放器公开可看。 */
function isSameSite(src: string, base: string): boolean {
  if (/^https?:\/\//i.test(src)) {
    try {
      return new URL(src).origin === new URL(base).origin;
    } catch {
      return false;
    }
  }
  return true;
}

export async function openLessonPanel(
  context: vscode.ExtensionContext,
  client: SevenFa4Client,
  base: string,
  meta: ProblemMeta,
): Promise<void> {
  const title = meta.short || meta.title || `教程 #${meta.id}`;
  const url = `${base}/problem/${meta.id}`;
  let media: LessonMedia = { iframes: [], videos: [] };
  try {
    media = await client.lessonMedia(meta.id);
  } catch {
    // 抓不到就当没有视频，页面上有「在浏览器打开」兜底
  }

  const proxy = new LessonStreamProxy(client.jar);
  let proxyRoot = '';
  const players: string[] = [];
  for (const src of media.iframes) {
    players.push(
      `<div class="player"><iframe src="${escapeHtml(src)}" allowfullscreen scrolling="no" frameborder="0" referrerpolicy="no-referrer"></iframe></div>`,
    );
  }
  for (const raw of media.videos) {
    const abs = /^https?:\/\//i.test(raw) ? raw : new URL(raw, base).href;
    let playSrc = abs;
    let caption = '';
    if (isSameSite(raw, base)) {
      try {
        proxyRoot = await proxy.start();
        playSrc = proxyRoot + proxy.add(abs);
        caption = '站内视频已走本地代理（带登录态），拖进度条正常；';
      } catch {
        // 代理起不来就退回直链（多半播不动），靠下面的浏览器兜底
      }
    }
    players.push(
      `<div class="player"><video src="${escapeHtml(playSrc)}" controls preload="metadata"></video>` +
      `<div class="caption">${escapeHtml(caption)}如果播不出来，<a href="${escapeHtml(abs)}">点这里在浏览器播放</a></div></div>`,
    );
  }

  const body = `
  <div class="wrap">
    <div class="native-head"><h1>${escapeHtml(title)}</h1><a href="${escapeHtml(url)}">在浏览器打开</a></div>
    <div class="lesson-tag">${escapeHtml(meta.no || '')}</div>
    ${players.length ? players.join('\n') : '<div class="meta">这条教程没有可播放的视频。</div>'}
  </div>`;

  InteractivePanel.open(
    context,
    `lesson:${meta.id}`,
    title,
    {
      body,
      style: STYLE,
      styleSources: `'unsafe-inline' ${escapeHtml(new URL(base).origin)}`,
      frameSources: 'https: http: data:;',
      cspExtra: 'media-src http://127.0.0.1:* https: http: data:; img-src https: http: data:; connect-src http://127.0.0.1:*;',
      script: `document.addEventListener('click', function (e) {
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a) return;
        var href = a.getAttribute('href') || '';
        if (!href || href.charAt(0) === '#') return;
        e.preventDefault();
        vscode.postMessage({ type: 'open', url: a.href });
      });`,
      onDisposed: () => proxy.stop(),
    },
    async (message) => {
      if (message.type === 'open' && message.url) {
        await vscode.env.openExternal(vscode.Uri.parse(String(message.url)));
      }
    },
  );
}
