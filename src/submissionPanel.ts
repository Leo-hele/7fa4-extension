import * as vscode from 'vscode';
import { SubmissionCase, SubmissionDetail, SubmissionDetailProbe, SubmissionItem } from './api';
import { escapeHtml, InteractivePanel } from './interactivePanel';

/** 打开提交详情：照站点原生页面（Semantic UI）排版，在编辑器旁用 Webview 显示。 */

export interface DetailClient {
  submissionDetail(sid: string, confirm?: boolean): Promise<SubmissionDetailProbe | undefined>;
}

const STYLE = `
  /* 站点是浅色主题，跟着白底才像原生页 */
  body { background: #f7f7f7; color: #222; padding: 0; }
  .wrap { max-width: 980px; margin: 0 auto; padding: 18px 20px 48px; }
  .native-head { display: flex; align-items: baseline; gap: 12px; margin-bottom: 14px; }
  .native-head h1 { font-size: 18px; margin: 0; flex: 1; color: #222; }
  .native-head a { color: #1678c2; font-size: 12px; }
  .meta { color: #666; font-size: 13px; line-height: 1.9; }
  .meta b { color: #333; font-weight: 600; }
  .verdict { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 12px 0 4px; }
  .verdict .pill { font-size: 13px; padding: 4px 12px; border-radius: 999px; color: #fff; font-weight: 600; }
  .pill.ok { background: #21ba45; }
  .pill.bad { background: #db2828; }
  .pill.mid { background: #f2711c; }
  .pill.grey { background: #767676; }
  .stat { font-size: 12px; color: #555; border: 1px solid #ddd; border-radius: 999px; padding: 2px 10px; background: #fff; }
  .sub-head { font-weight: 600; margin-bottom: 6px; }
  table.cases { width: 100%; border-collapse: collapse; font-size: 12px; }
  table.cases th, table.cases td { border-bottom: 1px solid #eaeaea; padding: 5px 8px; text-align: left; }
  table.cases th { color: #888; font-weight: 400; }
  table.cases td.num { font-variant-numeric: tabular-nums; }
  .case-ok { color: #21ba45; }
  .case-bad { color: #db2828; }
  details.iobox { margin: 8px 0 2px; }
  details.iobox summary { cursor: pointer; color: #1678c2; font-size: 12px; }
  pre.box { background: #fff; border: 1px solid #e3e3e3; border-radius: 4px; padding: 8px 10px; font-size: 12px; overflow: auto; max-height: 260px; white-space: pre-wrap; word-break: break-all; }
  pre.code { background: #fff; border: 1px solid #e3e3e3; border-top: none; border-radius: 0 0 4px 4px; padding: 12px 14px; font-size: 12.5px; line-height: 1.55; overflow: auto; max-height: 62vh; }
  .code-head { display: flex; align-items: center; gap: 10px; background: #f0f0f0; border: 1px solid #e3e3e3; border-bottom: none; border-radius: 4px 4px 0 0; padding: 7px 12px; font-weight: 600; font-size: 13px; }
  .code-head button { margin-left: auto; font: inherit; font-size: 12px; padding: 2px 10px; cursor: pointer; border: 1px solid #ccc; border-radius: 4px; background: #fff; }
  /* 帮助确认：插件不替你点，按钮在用户按之前什么都不请求 */
  #gate button { font: inherit; font-size: 13px; padding: 5px 12px; margin: 10px 8px 0 0; cursor: pointer; border: 1px solid #1678c2; border-radius: 4px; background: #1678c2; color: #fff; }
  #gate button:disabled { opacity: .6; cursor: default; }
  #gate a { font-size: 12px; color: #1678c2; }
  #gate-tip { margin-top: 8px; font-size: 12px; color: #b3261e; }
  /* 详情页自己的操作条：查看代码 / 作废 / 删除，不用再弹选择框 */
  .actions { display: flex; align-items: center; gap: 8px; margin: 14px 0 6px; flex-wrap: wrap; }
  .actions button { font: inherit; font-size: 12.5px; padding: 4px 12px; cursor: pointer; border: 1px solid #ccc; border-radius: 4px; background: #fff; color: #222; }
  .actions button.primary { border-color: #1678c2; background: #1678c2; color: #fff; }
  /* 作废按钮以前和背景糊在一起：给个实色底，暗色主题下也看得见 */
  .actions button.danger { border-color: #db2828; background: #ffecec; color: #b3261e; }
  .actions button.danger:hover { background: #db2828; color: #fff; }
  .actions button:disabled { opacity: .6; cursor: default; }
  #action-tip { font-size: 12px; color: #555; }`;

function verdictClass(text: string): string {
  const value = text.toLowerCase();
  if (/accept|通过|correct/.test(value)) {
    return 'ok';
  }
  if (/partial|部分/.test(value)) {
    return 'mid';
  }
  if (/pending|waiting|judging|compiling|running|unknown|排队|评测中/.test(value)) {
    return 'grey';
  }
  return 'bad';
}

function caseOk(item: SubmissionCase): boolean {
  return Number(item.result?.scoringRate ?? 0) >= 1;
}

function caseStatus(item: SubmissionCase): string {
  if (item.result?.type === undefined) {
    return '未评测';
  }
  return caseOk(item) ? 'AC' : 'WA';
}

function subtaskHtml(index: number, subtask: { score?: number; cases?: SubmissionCase[] }): string {
  const cases = subtask.cases || [];
  const rows = cases.map((item, i) => {
    const ok = caseOk(item);
    const r = item.result || {};
    const score = Math.trunc((r.scoringRate ?? 0) * 100);
    const note = [r.spjMessage, r.systemMessage]
      .filter((text) => text && text !== 'Exited with return code 0')
      .join(' / ')
      .slice(0, 120);
    return `<tr>
      <td class="num">${i + 1}</td>
      <td class="${ok ? 'case-ok' : 'case-bad'}">${caseStatus(item)}</td>
      <td class="num">${score}</td>
      <td class="num">${Number(r.time ?? 0)} ms</td>
      <td class="num">${Number(r.memory ?? 0)} KiB</td>
      <td>${escapeHtml(note)}</td>
    </tr>`;
  }).join('');
  const boxes = cases.map((item, i) => {
    if (caseOk(item) && !item.result?.spjMessage) {
      return '';
    }
    const r = item.result || {};
    const blocks = [
      r.input?.content ? `<div><b>输入</b><pre class="box">${escapeHtml(r.input.content)}</pre></div>` : '',
      r.output?.content ? `<div><b>答案</b><pre class="box">${escapeHtml(r.output.content)}</pre></div>` : '',
      r.userOutput ? `<div><b>你的输出</b><pre class="box">${escapeHtml(r.userOutput)}</pre></div>` : '',
      r.userError ? `<div><b>stderr</b><pre class="box">${escapeHtml(r.userError)}</pre></div>` : '',
      r.spjMessage ? `<div><b>checker</b><pre class="box">${escapeHtml(r.spjMessage)}</pre></div>` : '',
    ].filter(Boolean).join('');
    return blocks
      ? `<details class="iobox"><summary>测试点 #${i + 1} 数据</summary>${blocks}</details>`
      : '';
  }).join('');
  return `<div class="ui segment">
    <div class="sub-head">子任务 #${index + 1} · 得分 ${Math.trunc(Number(subtask.score ?? 0))}</div>
    ${cases.length ? `<table class="cases"><thead><tr><th>#</th><th>状态</th><th>得分</th><th>用时</th><th>内存</th><th>说明</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="meta">没有测试点数据</div>'}
    ${boxes}
  </div>`;
}

function stylesheetLinks(base: string): string {
  const origin = new URL(base).origin;
  return [
    '/cdnjs/semantic-ui/2.4.1/semantic.min.css',
    '/self/style.css?20181212',
  ].map((item) => `<link rel="stylesheet" href="${origin}${item}">`).join('\n');
}

/** 子任务 / 测试点 / 代码：这些才是站点「二级/三级帮助」真正限制的「具体数据」。 */
function detailSectionsHtml(detail: SubmissionDetail): string {
  const subtasks = detail.detailResult?.judge?.subtasks || [];
  const parts: string[] = [];
  parts.push(subtasks.length
    ? subtasks.map((item, index) => subtaskHtml(index, item)).join('')
    : '<div class="ui segment"><div class="meta">这次提交没有子任务/测试点明细（可能是编译失败或题目不是传统判题）。</div></div>');
  if (detail.code) {
    parts.push(`<div class="code-head">代码<button id="copy">复制</button></div><pre class="code">${escapeHtml(detail.code)}</pre>`);
  }
  return parts.join('\n');
}

export interface OpenSubmissionOptions {
  /** 列表接口（/submissions?id=）的概要：没有详情数据时也能显示题目/提交者/分数 */
  summary?: SubmissionItem;
  /** 已经探测过的结果，避免多请求一次 */
  probe?: SubmissionDetailProbe;
  /** 页面里的操作按钮（查看代码 / 作废 / 删除），返回一句提示文字 */
  onAction?: (action: 'code' | 'revoke' | 'delete') => Promise<string>;
}

/**
 * 在 Webview 里画提交详情（数据走 /submission/<id> 的 roughData）。
 * 返回 false 表示连概要都没有，调用方可以退回浏览器。
 *
 * 设计：站点对「未通过题目 / 别人的提交」会先给帮助提示页，只有 confirm=1 才算真看了。
 * 所以这里只画概要 + 明细；详情数据拿不到时，页面里放一个「查看具体数据」按钮，
 * 用户自己按了才由扩展带 confirm=1 请求——插件不替你点帮助。
 */
export async function openSubmissionPanel(
  context: vscode.ExtensionContext,
  client: DetailClient,
  base: string,
  sid: string,
  fallbackTitle?: string,
  options: OpenSubmissionOptions = {},
): Promise<boolean> {
  const probe = options.probe || (await client.submissionDetail(sid));
  if (!probe) {
    return false;
  }
  const detail = probe.detail;
  const info = detail?.info || options.summary?.info || {};
  if (!detail && !Object.keys(info).length) {
    return false;
  }
  const result = detail?.result || options.summary?.result || {};
  const state = String(result.result || '');
  const score = Number(result.score ?? 0);
  const time = Number(result.time ?? 0);
  const memory = Number(result.memory ?? 0);
  const title = fallbackTitle || `提交 #${sid}`;
  const url = `${base}/submission/${sid}`;
  const level = probe.hintLevel || '二级 / 三级帮助';

  const infoLine = [
    info.problemEid || info.problemId ? `<b>题目：</b>${escapeHtml(info.problemEid || '')} ${escapeHtml(info.problemName || '')}` : '',
    info.user || info.nickname ? `<b>提交者：</b>${escapeHtml(info.user || '')}${info.nickname ? ` ${escapeHtml(info.nickname)}` : ''}` : '',
    info.language ? `<b>语言：</b>${escapeHtml(info.language)}` : '',
    info.codeSize ? `<b>代码长度：</b>${Number(info.codeSize)} 字符` : '',
    info.submitTime ? `<b>提交时间：</b>${escapeHtml(info.submitTime)}` : '',
    info.resultUpdatedAt ? `<b>评测时间：</b>${escapeHtml(info.resultUpdatedAt)}` : '',
  ].filter(Boolean).map((line) => `<div>${line}</div>`).join('');

  const gate = detail ? '' : `<div class="ui segment" id="gate">
      <div class="sub-head">站点提示：${escapeHtml(level)}</div>
      <div class="meta">${escapeHtml(probe.hintNotice || '这次查看会在站点留下记录（可能影响评级）。插件不会替你点，只有你按下面的按钮才会真的去请求具体数据。')}</div>
      <button id="load-detail">查看具体数据（测试点 / 代码）</button>
      <a href="${escapeHtml(url)}">在浏览器打开</a>
      <div id="gate-tip"></div>
    </div>`;

  const body = `${stylesheetLinks(base)}
  <div class="wrap">
    <div class="native-head"><h1>${escapeHtml(title)}</h1><a href="${escapeHtml(url)}">在浏览器打开</a></div>
    <div class="ui segment">
      <div class="meta">${infoLine}</div>
      <div class="verdict">
        <span class="pill ${verdictClass(state)}">${escapeHtml(state || '未知状态')}</span>
        <span class="stat">分数 ${score}</span>
        <span class="stat">用时 ${time} ms</span>
        <span class="stat">内存 ${memory} KiB</span>
      </div>
    </div>
    <div class="actions">
      <button class="primary" data-subact="code">查看代码</button>
      <button data-subact="revoke">作废提交</button>
      <button class="danger" data-subact="delete">删除提交</button>
      <span id="action-tip"></span>
    </div>
    ${gate}
    <div id="detail-slot">${detail ? detailSectionsHtml(detail) : ''}</div>
  </div>`;

  InteractivePanel.open(
    context,
    `submission:${sid}`,
    title,
    {
      body,
      style: STYLE,
      styleSources: `'unsafe-inline' ${escapeHtml(new URL(base).origin)}`,
      cspExtra: 'img-src https: http: data:; font-src https: data:;',
      script: `const SID = ${JSON.stringify(String(sid))};
      let CODE = ${JSON.stringify(detail?.code || '')};
      document.addEventListener('click', function (e) {
        var t = e.target;
        var copy = t && t.closest ? t.closest('#copy') : null;
        if (copy) { vscode.postMessage({ type: 'copy', text: CODE }); return; }
        var sub = t && t.closest ? t.closest('[data-subact]') : null;
        if (sub) {
          var tip = document.getElementById('action-tip');
          if (tip) tip.textContent = '处理中…';
          vscode.postMessage({ type: 'action', act: sub.dataset.subact });
          return;
        }
        var load = t && t.closest ? t.closest('#load-detail') : null;
        if (load) {
          load.disabled = true;
          load.textContent = '正在向站点请求…';
          vscode.postMessage({ type: 'detail', sid: SID });
          return;
        }
        var a = t && t.closest ? t.closest('a[href]') : null;
        if (!a) return;
        var href = a.getAttribute('href') || '';
        if (!href || href.charAt(0) === '#') return;
        e.preventDefault();
        vscode.postMessage({ type: 'open', url: a.href });
      });
      window.addEventListener('message', function (e) {
        var data = e.data || {};
        if (data.type === 'render') {
          var slot = document.getElementById('detail-slot');
          if (slot) slot.innerHTML = String(data.html || '');
          if (data.code) CODE = String(data.code);
          var gate = document.getElementById('gate');
          if (gate) gate.remove();
        }
        if (data.type === 'gateError') {
          var btn = document.getElementById('load-detail');
          if (btn) { btn.disabled = false; btn.textContent = '再试一次'; }
          var tip = document.getElementById('gate-tip');
          if (tip) tip.textContent = String(data.text || '站点没有返回具体数据，可以点「在浏览器打开」。');
        }
        if (data.type === 'actionResult') {
          var atip = document.getElementById('action-tip');
          if (atip) atip.textContent = String(data.text || '');
        }
      });`,
    },
    async (message, post) => {
      if (message.type === 'copy' && message.text) {
        await vscode.env.clipboard.writeText(String(message.text));
      }
      if (message.type === 'open' && message.url) {
        await vscode.env.openExternal(vscode.Uri.parse(String(message.url)));
      }
      if (message.type === 'action' && message.act) {
        // 作废/删除/看代码都在详情页里完成，不再弹 QuickPick
        const act = String(message.act) as 'code' | 'revoke' | 'delete';
        if (!options.onAction) {
          return;
        }
        try {
          const text = await options.onAction(act);
          await post({ type: 'actionResult', text });
        } catch (error) {
          await post({ type: 'actionResult', text: error instanceof Error ? error.message : String(error) });
        }
      }
      if (message.type === 'detail') {
        // 用户自己按了「查看具体数据」：这时才带 confirm=1，站点会记录这次帮助
        try {
          const again = await client.submissionDetail(sid, true);
          if (again?.detail) {
            await post({
              type: 'render',
              html: detailSectionsHtml(again.detail),
              code: again.detail.code || '',
            });
          } else {
            await post({ type: 'gateError', text: '站点没有放行（可能权限不足），可以点「在浏览器打开」。' });
          }
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          await post({ type: 'gateError', text: `请求失败：${text}` });
        }
      }
    },
  );
  return true;
}
