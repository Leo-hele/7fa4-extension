import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { resultState } from './api';
import { applyFilter, CommandDeps, forgetSeatPassword, saveSeatPassword } from './commands';
import { InteractivePanel, PanelPost } from './interactivePanel';
import { MirrorOutputChannel } from './logbus';
import { getSampleRun, onSampleRun } from './sampleResults';
import { ProblemRef, SubmissionFilter } from './views';
import { activeFileUri, BASE_CSS } from './ui';

const KEY = 'hub:panel';
const LANGS = ['cpp17', 'cpp14', 'cpp11', 'c11', 'python3', 'java'];

export type HubTab = 'problem' | 'account' | 'search' | 'filter' | 'more';
const HUB_TITLES: Record<HubTab, string> = {
  problem: '7FA4 题目',
  account: '7FA4 账号',
  search: '7FA4 搜索',
  filter: '7FA4 提交记录',
  more: '7FA4 命令',
};

/** 「更多」页：把命令面板里的常用命令搬到界面上。 */
const MORE_COMMANDS: Array<{ id: string; label: string }> = [
  { id: 'sevenfa4.pull', label: '拉取题目' },
  { id: 'sevenfa4.statement', label: '查看题面' },
  { id: 'sevenfa4.submit', label: '提交代码' },
  { id: 'sevenfa4.stress', label: '对拍' },
  { id: 'sevenfa4.openSubmission', label: '看某条提交' },
  { id: 'sevenfa4.filterSubmissions', label: '筛选提交' },
  { id: 'sevenfa4.planWeb', label: '计划' },
  { id: 'sevenfa4.reviewWeb', label: '复盘' },
  { id: 'sevenfa4.chatWeb', label: '聊天' },
  { id: 'sevenfa4.notifications', label: '通知公告' },
  { id: 'sevenfa4.ranklist.focus', label: '榜单' },
  { id: 'sevenfa4.console', label: '控制台' },
  { id: 'sevenfa4.sftpSync', label: '同步 SFTP' },
  { id: 'sevenfa4.sftpStatus', label: '同步到哪了' },
  { id: 'sevenfa4.templatePractice', label: '模板练习' },
  { id: 'sevenfa4.editTemplate', label: '代码模板' },
  { id: 'sevenfa4.problemHelp', label: '题目帮助' },
  { id: 'sevenfa4.whoami', label: '登录状态' },
  { id: 'sevenfa4.leaveSeat', label: '离座 / 返回' },
  { id: 'sevenfa4.doctor', label: '自检' },
  { id: 'sevenfa4.checkUpdate', label: '检查更新' },
  { id: 'sevenfa4.openSettings', label: '设置' },
  { id: 'sevenfa4.logout', label: '退出登录' },
];

let sampleBinding: vscode.Disposable | undefined;

const STYLE = `${BASE_CSS}
  body { padding-bottom: 20px; }
  .tab.hidden { display: none; }

  /* ---- 题目页头部：照 CPH 的「标题 / 限制 / 计时 / 通过统计」排 ---- */
  .probhead { padding: 14px 16px 12px; margin-bottom: 10px; }
  .prob-line { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
  .prob-select { flex: 1; min-width: 0; max-width: 520px; }
  .lang-select { width: 110px; }
  .prob-title { font-size: 17px; font-weight: 700; line-height: 1.4; }
  .prob-meta { display: flex; gap: 24px; margin-top: 6px; font-size: 13px; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  .chips { display: flex; gap: 8px; margin-top: 12px; }
  .chip { display: inline-flex; align-items: center; gap: 6px; padding: 1px 10px 1px 4px; border: 1px solid var(--vscode-panel-border); border-radius: 999px; font-size: 13px; font-weight: 700; color: var(--vscode-descriptionForeground); }
  .chip .dot { width: 18px; height: 18px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; color: #fff; font-style: normal; }
  .chip.ok { color: #3fb950; border-color: #3fb950; }
  .chip.ok .dot { background: #2ea043; }
  .chip.bad { color: #f85149; border-color: #f85149; }
  .chip.bad .dot { background: #da3633; }
  .chip.zero { display: none; }

  /* ---- 测试点列表：CPH 那种「整块卡片 + 左侧彩色竖条 + 徽标 + 用时胶囊」---- */
  .tc-list { border: 1px solid var(--vscode-panel-border); border-radius: 8px; overflow: hidden; background: var(--vscode-editorWidget-background, transparent); }
  .tc-list:empty { display: none; }
  .tc { border-left: 4px solid transparent; border-bottom: 1px solid var(--vscode-panel-border); }
  .tc:last-child { border-bottom: none; }
  .tc.ac { border-left-color: #2ea043; background: rgba(46, 160, 67, .07); }
  .tc.bad { border-left-color: #f85149; background: rgba(248, 81, 73, .07); }
  .tc.out { border-left-color: var(--vscode-panel-border); }
  .tc-head { display: flex; align-items: center; gap: 10px; padding: 10px 14px; cursor: pointer; user-select: none; }
  .tc-head:hover { background: var(--vscode-list-hoverBackground); }
  .tc-no { font-weight: 700; font-size: 14px; min-width: 34px; }
  .tc-time { margin-left: auto; border: 1px solid var(--vscode-panel-border); border-radius: 999px; padding: 1px 10px; font-size: 12px; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  .tc-run { font: inherit; font-size: 12px; line-height: 1; min-width: 26px; padding: 4px 7px; border-radius: 999px; cursor: pointer; color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); background: var(--vscode-button-secondaryBackground, transparent); border: 1px solid var(--vscode-panel-border); }
  .tc-run:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground)); }
  .tc-chev { color: var(--vscode-descriptionForeground); font-size: 14px; transform: rotate(90deg); transition: transform .12s; }
  .tc.collapsed .tc-chev { transform: rotate(0deg); }
  .tc-body { padding: 0 14px 12px; }
  .tc.collapsed .tc-body { display: none; }
  .tc-msg { font-size: 12px; color: var(--vscode-descriptionForeground); margin-top: 8px; }

  .io { margin-top: 10px; }
  .io-head { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
  .io-head .spacer { flex: 1; }
  .io-head .mini { background: transparent; border: 1px solid transparent; border-radius: 4px; padding: 2px 5px; cursor: pointer; color: var(--vscode-textLink-foreground); font-size: 12px; }
  .io-head .mini:hover { background: var(--vscode-list-hoverBackground); border-color: var(--vscode-panel-border); }
  .io-box { margin: 0; padding: 6px 10px; border: 1px solid var(--vscode-panel-border); border-radius: 5px; background: var(--vscode-textCodeBlock-background); font-family: var(--vscode-editor-font-family); font-size: 12px; line-height: 1.5; white-space: pre; overflow: auto; max-height: 150px; }
  .io-box.diff { border-color: #f85149; }

  /* ---- 底部工具条：CPH 那种图标按钮（没有删除题目）---- */
  .toolbar { display: flex; gap: 6px; align-items: center; margin-top: 12px; padding: 8px 12px; background: var(--vscode-sideBar-background); border: 1px solid var(--vscode-panel-border); border-radius: 8px; }
  .toolbar .spacer { flex: 1; }
  .icon-btn { min-width: 34px; height: 30px; display: inline-flex; align-items: center; justify-content: center; gap: 5px; background: transparent; border: 1px solid transparent; border-radius: 6px; color: var(--vscode-foreground); font-size: 13px; cursor: pointer; position: relative; }
  .icon-btn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, .31)); border-color: var(--vscode-panel-border); }
  .icon-btn.play { color: #3fb950; }
  .icon-btn.up { color: var(--vscode-textLink-foreground); }
  .icon-btn[data-tip]:hover::after { content: attr(data-tip); position: absolute; top: 34px; left: 50%; transform: translateX(-50%); padding: 2px 8px; border-radius: 4px; background: var(--vscode-editorHoverWidget-background, #252526); border: 1px solid var(--vscode-panel-border); color: var(--vscode-foreground); font-size: 11px; white-space: nowrap; z-index: 10; }

  /* ---- 搜索结果 ---- */
  .hits { margin-top: 12px; }
  .hit { display: flex; width: 100%; align-items: center; gap: 10px; text-align: left; padding: 9px 12px; margin-bottom: 6px; background: var(--vscode-editorWidget-background, transparent); border: 1px solid var(--vscode-panel-border); border-radius: 6px; color: var(--vscode-foreground); cursor: pointer; font: inherit; }
  .hit:hover { background: var(--vscode-list-hoverBackground); }
  .hit small { margin-left: auto; color: var(--vscode-descriptionForeground); }

  /* ---- 轻提示：替代原来的日志区 ---- */
  #toast { position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%); max-width: 70%; padding: 8px 14px; border-radius: 8px; background: var(--vscode-editorHoverWidget-background, #252526); border: 1px solid var(--vscode-panel-border); color: var(--vscode-foreground); font-size: 12px; white-space: pre-wrap; word-break: break-word; opacity: 0; transition: opacity .18s; pointer-events: none; z-index: 20; }
  #toast.show { opacity: 1; }
  #toast.err { border-color: #f85149; color: var(--vscode-errorForeground); }

  /* ---- 提交记录：筛选表单和列表合成一页（照站点 /submissions 排） ---- */
  .subs-bar { display: flex; align-items: center; gap: 8px; margin: 14px 0 8px; }
  .subs-bar .spacer { flex: 1; }
  .subs { border: 1px solid var(--vscode-panel-border); border-radius: 8px; overflow: auto; background: var(--vscode-editorWidget-background, transparent); }
  .subs:empty { display: none; }
  .sub-row { display: grid; grid-template-columns: 64px minmax(120px, 1fr) 88px 92px 44px 62px 58px 58px 124px; gap: 8px; align-items: center; padding: 7px 12px; border-bottom: 1px solid var(--vscode-panel-border); font-size: 12.5px; font-variant-numeric: tabular-nums; cursor: pointer; }
  .sub-row:last-child { border-bottom: none; }
  .sub-row:hover { background: var(--vscode-list-hoverBackground); }
  .sub-row.head { cursor: default; font-size: 11px; color: var(--vscode-descriptionForeground); background: var(--vscode-sideBar-background); }
  .sub-row.head:hover { background: var(--vscode-sideBar-background); }
  .sub-row .sid { color: var(--vscode-textLink-foreground); }
  .sub-row .prob, .sub-row .who, .sub-row .time { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub-row .prob-link { color: var(--vscode-textLink-foreground); }
  .sub-row .prob-link:hover { text-decoration: underline; }

  /* ---- 样例：照 CPH-NG 的测试点卡片，输入/答案直接在卡片里改 ---- */
  .sample-list { display: flex; flex-direction: column; gap: 10px; }
  .sample-list:empty { display: none; }
  .sample-card { border: 1px solid var(--vscode-panel-border); border-radius: 10px; padding: 8px 12px 10px; background: var(--vscode-editorWidget-background, transparent); display: flex; flex-direction: column; gap: 6px; }
  .sample-head { display: flex; align-items: center; gap: 8px; font-size: 12.5px; }
  .sample-head .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sample-head button, .sample-card > button { font: inherit; font-size: 12px; padding: 2px 10px; cursor: pointer; }
  .sample-field { display: flex; flex-direction: column; gap: 2px; font-size: 11px; color: var(--vscode-descriptionForeground); }
  .sample-box { width: 100%; box-sizing: border-box; resize: vertical; font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; line-height: 1.45; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-input-background); color: var(--vscode-input-foreground); }
  .sample-card > button { align-self: flex-start; }

  /* ---- 「更多」页：命令按钮网格 ---- */
  .cmd-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 8px; margin-top: 10px; }
  .cmd-btn { font: inherit; font-size: 12.5px; padding: 8px 10px; text-align: left; cursor: pointer; border: 1px solid var(--vscode-panel-border); border-radius: 8px; background: var(--vscode-button-secondaryBackground, transparent); color: var(--vscode-button-secondaryForeground, inherit); }
  .cmd-btn:hover { border-color: var(--vscode-focusBorder); }
  .sub-empty { padding: 20px 14px; text-align: center; font-size: 12px; color: var(--vscode-descriptionForeground); }
  .subs-more { display: flex; justify-content: center; align-items: center; gap: 8px; margin-top: 10px; }
`;

/** only 有值时只显示那一页（每个页面开成 VS Code 的独立标签页）。 */
function bodyHtml(language: string, only?: string): string {
  return `<div class="topbar"><span class="brand">7FA4</span><span class="pill pill-ghost" id="who">未登录</span><span class="spacer"></span><span class="muted small" id="file"></span></div>

  <div class="tabs"${only ? ' style="display:none"' : ''}>
    <button class="tab active" data-tab="problem">题目</button>
    <button class="tab" data-tab="account" id="tab-account">账号</button>
    <button class="tab" data-tab="search">搜索</button>
    <button class="tab" data-tab="filter">提交记录</button>
    <button class="tab" data-tab="more">更多</button>
  </div>

  <section class="panel active" data-panel="problem">
    <div class="card probhead">
      <div class="prob-line">
        <select id="problem" class="prob-select"></select>
        <select id="lang" class="lang-select">${LANGS.map((name) => `<option value="${name}"${name === language ? ' selected' : ''}>${name}</option>`).join('')}</select>
      </div>
      <div class="prob-title" id="prob-title">未选择题目</div>
      <div class="prob-meta">
        <span id="lim-time">— ms</span>
        <span id="lim-mem">— MB</span>
        <span id="timer">00:00:00</span>
      </div>
      <div class="chips">
        <span class="chip ok zero" id="chip-ok"><i class="dot">✓</i><b id="cnt-ok">0</b></span>
        <span class="chip bad zero" id="chip-bad"><i class="dot">!</i><b id="cnt-bad">0</b></span>
      </div>
    </div>
    <div class="tc-list" id="result"></div>
    <div class="subs-bar">
      <span class="section-title">样例</span>
      <span class="spacer"></span>
      <button class="icon-btn" data-act="sampleNew" data-tip="新建样例">＋</button>
    </div>
    <div class="sample-list" id="samples"></div>
    <div class="toolbar">
      <button class="icon-btn play" data-act="run" data-tip="跑样例">▶</button>
      <button class="icon-btn up" data-act="submit" data-tip="提交">↑</button>
      <button class="icon-btn up" data-act="stress" data-tip="对拍">⇄</button>
      <button class="icon-btn" data-act="statement" data-tip="看题面">▤</button>
      <button class="icon-btn" data-act="pull" data-tip="拉取题目">↓</button>
      <button class="icon-btn" data-act="cph" data-tip="发送至 CPH">↗</button>
      <span class="spacer"></span>
      <button class="icon-btn" data-act="refreshProblems" data-tip="刷新题目">⟳</button>
      <button class="icon-btn" data-act="ranklist" data-tip="榜单">☰</button>
      <button class="icon-btn" data-act="console" data-tip="控制台">⌨</button>
    </div>
  </section>

  <section class="panel" data-panel="account" id="sec-login">
    <div class="form">
      <h2>登录 7FA4</h2>
      <p class="hint">用站点账号登录，会话保存在 VS Code 里；也可以在浏览器登录后，用 Cookie 直接同步会话。</p>
      <div class="field"><label for="user">用户名 / 学号</label><input id="user" autocomplete="username"></div>
      <div class="field"><label for="pass">密码</label><input id="pass" type="password" autocomplete="current-password"></div>
      <button class="btn-block" data-act="login">登录</button>
      <div class="divider">或</div>
      <button class="btn-block btn-secondary" data-act="cookie">用浏览器 Cookie 登录</button>
    </div>
  </section>

  <section class="panel" data-panel="search" id="sec-search">
    <div class="card card-pad">
      <div class="field"><label for="query">关键字</label><input id="query" placeholder="题号 / 关键字 / 题目 ID"></div>
      <button class="btn-block" data-act="search">搜索</button>
    </div>
    <div class="hits" id="hits"></div>
  </section>

  <section class="panel" data-panel="more" id="sec-more">
    <div class="card card-pad">
      <h2>常用命令</h2>
      <p class="hint">原来要 Ctrl+Shift+P 找的命令都放这里，点一下就执行。</p>
      <div class="cmd-grid">
        ${MORE_COMMANDS.map((item) => `<button class="cmd-btn" data-command="${item.id}">${item.label}</button>`).join('')}
      </div>
    </div>
  </section>

  <section class="panel" data-panel="filter" id="sec-filter">
    <div class="card card-pad">
      <div class="grid">
        <div class="field"><label for="f_problem">题目 ID</label><input id="f_problem"></div>
        <div class="field"><label for="f_submitter">提交者</label><input id="f_submitter"></div>
        <div class="field"><label for="f_contest">比赛 ID</label><input id="f_contest"></div>
        <div class="field"><label for="f_status">状态</label><input id="f_status"></div>
        <div class="field"><label for="f_language">语言</label><input id="f_language"></div>
        <div class="field"><label for="f_min">最低分</label><input id="f_min"></div>
        <div class="field"><label for="f_max">最高分</label><input id="f_max"></div>
      </div>
      <button data-act="filter">应用筛选</button>
      <button class="btn-secondary" data-act="clearFilter">清除筛选</button>
    </div>
    <div class="subs-bar">
      <span class="section-title" id="subs-count">提交记录</span>
      <span class="spacer"></span>
      <button class="icon-btn" data-act="refreshSubs" data-tip="刷新提交记录">⟳</button>
    </div>
    <div class="subs" id="subs"></div>
    <div class="subs-more" id="subs-more"></div>
  </section>

  <div id="toast"></div>`;
}

const COPY_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h2.5"/></svg>';

const SCRIPT = `const $ = (id) => document.getElementById(id);
  const problemSel = $('problem');
  const hitsEl = $('hits');
  const resultEl = $('result');
  const toastEl = $('toast');

  function showTab(name) {
    document.querySelectorAll('.tab').forEach((el) => el.classList.toggle('active', el.dataset.tab === name));
    document.querySelectorAll('.panel').forEach((el) => el.classList.toggle('active', el.dataset.panel === name));
  }

  /* ---- 轻提示：替代日志区，2.6 秒后淡出 ---- */
  let toastTimer = null;
  function toast(text, isErr) {
    toastEl.textContent = String(text || '').replace(/\\n+$/, '');
    toastEl.classList.toggle('err', Boolean(isErr));
    toastEl.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 2600);
  }

  /* ---- 计时：点「跑样例」开始走，出结果停 ---- */
  let timerId = null;
  let timerStart = 0;
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function updateTimer() {
    const total = Math.max(0, Math.floor((Date.now() - timerStart) / 1000));
    $('timer').textContent = pad2(Math.floor(total / 3600)) + ':' + pad2(Math.floor(total % 3600 / 60)) + ':' + pad2(total % 60);
  }
  function startTimer() { stopTimer(); timerStart = Date.now(); updateTimer(); timerId = setInterval(updateTimer, 250); }
  function stopTimer() { if (timerId) { clearInterval(timerId); timerId = null; } }

  function setChips(ok, bad) {
    $('cnt-ok').textContent = ok;
    $('cnt-bad').textContent = bad;
    $('chip-ok').classList.toggle('zero', !ok);
    $('chip-bad').classList.toggle('zero', !bad);
  }

  function fmtLimit(value, unit) {
    let text = String(value || '').trim();
    if (!text) return '— ' + unit;
    if (/^\\d+$/.test(text)) return text + ' ' + unit;
    return text.replace(/(\\d)(ms|MB|KB|GB|s)\\b/gi, '$1 $2');
  }

  function setProblem(info) {
    info = info || {};
    $('prob-title').textContent = info.label ? String(info.label) : '未选择题目';
    $('lim-time').textContent = fmtLimit(info.time, 'ms');
    $('lim-mem').textContent = fmtLimit(info.memory, 'MB');
  }

  function setUser(name) {
    $('who').textContent = name ? ('● ' + name) : '未登录';
    $('who').classList.toggle('pill-ok', Boolean(name));
    $('who').classList.toggle('pill-ghost', !name);
    /* 登录了就藏起「账号」页；没登录才显示 */
    $('tab-account').classList.toggle('hidden', Boolean(name));
    if (name && document.querySelector('.panel.active') && document.querySelector('.panel.active').dataset.panel === 'account') {
      showTab('problem');
    }
  }

  function ioBlock(label, text, cls, kind, index) {
    const wrap = document.createElement('div');
    wrap.className = 'io';
    const head = document.createElement('div');
    head.className = 'io-head';
    const name = document.createElement('span');
    name.textContent = label;
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    const open = document.createElement('button');
    open.className = 'mini';
    open.type = 'button';
    open.title = '在编辑器里打开这个文件';
    open.textContent = '打开文件';
    open.addEventListener('click', function (event) {
      event.stopPropagation();
      vscode.postMessage({ type: 'openIo', kind: kind, index: index });
    });
    const copy = document.createElement('button');
    copy.className = 'mini';
    copy.type = 'button';
    copy.title = '复制';
    copy.innerHTML = '${COPY_SVG}';
    copy.addEventListener('click', function (event) {
      event.stopPropagation();
      vscode.postMessage({ type: 'copy', text: String(text == null ? '' : text) });
    });
    head.appendChild(name);
    head.appendChild(spacer);
    head.appendChild(open);
    head.appendChild(copy);
    wrap.appendChild(head);
    const pre = document.createElement('pre');
    pre.className = 'io-box' + (cls ? ' ' + cls : '');
    pre.textContent = String(text == null || text === '' ? '(空)' : text);
    wrap.appendChild(pre);
    return wrap;
  }

  /** 后端 elapsed 是「秒」（Date.now 差值 / 1000），按量级显示成 ms / s，别再一律标 ms。 */
  function fmtElapsed(value) {
    const sec = Number(value == null ? 0 : value);
    if (!isFinite(sec) || sec <= 0) return '0 ms';
    return sec >= 1 ? sec.toFixed(2) + ' s' : Math.round(sec * 1000) + ' ms';
  }

  function caseRow(item, index) {
    const verdict = String(item.verdict || '');
    const ok = verdict === 'AC';
    const row = document.createElement('div');
    row.className = 'tc ' + (ok ? 'ac' : verdict === 'NO_EXPECT' ? 'out' : 'bad');

    const head = document.createElement('div');
    head.className = 'tc-head';
    const no = document.createElement('span');
    no.className = 'tc-no';
    no.textContent = '#' + (index + 1);
    const badge = document.createElement('span');
    badge.className = 'pill ' + (ok ? 'pill-ok' : verdict === 'NO_EXPECT' ? 'pill-ghost' : 'pill-bad');
    badge.textContent = verdict === 'NO_EXPECT' ? '输出' : verdict;
    const time = document.createElement('span');
    time.className = 'tc-time';
    time.textContent = (verdict === 'TLE' ? '>' : '') + fmtElapsed(item.elapsed);
    const chev = document.createElement('span');
    chev.className = 'tc-chev';
    chev.textContent = '›';
    // 注意：这里千万别 stopPropagation，委托在 document 上的 click 处理靠冒泡才收得到
    const runOne = document.createElement('button');
    runOne.type = 'button';
    runOne.className = 'tc-run';
    runOne.setAttribute('data-act', 'runOne');
    runOne.setAttribute('data-index', String(index));
    runOne.title = '只跑这组';
    runOne.textContent = '▶';
    head.appendChild(no);
    head.appendChild(badge);
    head.appendChild(time);
    head.appendChild(runOne);
    head.appendChild(chev);
    row.appendChild(head);

    const body = document.createElement('div');
    body.className = 'tc-body';
    if (item.message) {
      const msg = document.createElement('div');
      msg.className = 'tc-msg';
      msg.textContent = String(item.message);
      body.appendChild(msg);
    }
    if (item.diffLine) {
      const diff = document.createElement('div');
      diff.className = 'tc-msg';
      diff.textContent = '从第 ' + item.diffLine + ' 行开始不同';
      body.appendChild(diff);
    }
    if (item.input !== undefined && item.input !== null) body.appendChild(ioBlock('输入', item.input, '', 'in', index));
    if (item.expected !== undefined && item.expected !== null) body.appendChild(ioBlock('答案', item.expected, ok ? '' : 'diff', 'ans', index));
    if (item.actual !== undefined && item.actual !== null) body.appendChild(ioBlock('输出', item.actual, ok ? '' : 'diff', 'out', index));
    if (item.stderr) body.appendChild(ioBlock('stderr', item.stderr, 'diff', 'err', index));
    row.appendChild(body);

    if (ok) row.classList.add('collapsed');
    head.addEventListener('click', function (e) {
      // 点卡片上的按钮（只跑这组）时别顺手把卡片折叠了
      if (e.target && e.target.closest && e.target.closest('button')) return;
      row.classList.toggle('collapsed');
    });
    return row;
  }

  function renderResult(data) {
    stopTimer();
    resultEl.textContent = '';
    if (!data) { setChips(0, 0); return; }
    if (data.error) {
      setChips(0, 0);
      const card = document.createElement('div');
      card.className = 'tc bad';
      const head = document.createElement('div');
      head.className = 'tc-head';
      head.style.cursor = 'default';
      const no = document.createElement('span');
      no.className = 'tc-no';
      no.textContent = '✗';
      const badge = document.createElement('span');
      badge.className = 'pill pill-bad';
      badge.textContent = 'CE';
      const text = document.createElement('span');
      text.textContent = String(data.error);
      head.appendChild(no);
      head.appendChild(badge);
      head.appendChild(text);
      card.appendChild(head);
      if (data.compileLog) card.appendChild((function () {
        const body = document.createElement('div');
        body.className = 'tc-body';
        body.appendChild(ioBlock('编译输出', data.compileLog, 'diff'));
        return body;
      })());
      resultEl.appendChild(card);
      return;
    }
    const cases = data.cases || [];
    setChips(data.passed, cases.length - data.passed);
    cases.forEach(function (item, index) { resultEl.appendChild(caseRow(item, index)); });
  }

  function renderFilter(filter) {
    filter = filter || {};
    ['problem', 'submitter', 'contest', 'status', 'language', 'min', 'max'].forEach((key) => {
      const el = $('f_' + key);
      if (el) el.value = filter[key === 'problem' ? 'problem_id' : key === 'contest' ? 'contest_id' : key === 'min' ? 'min_score' : key === 'max' ? 'max_score' : key] || '';
    });
  }

  /* ---- 提交记录：照着站点 /submissions 的表格画（和上面的筛选是同一页） ---- */
  const SUBS_COLS = ['编号', '题目', '提交者', '状态', '分数', '用时', '内存', '语言', '提交时间'];

  function verdictKind(text) {
    const t = String(text || '').toLowerCase();
    if (/accept|通过|correct/.test(t)) return 'ok';
    if (/partial|部分/.test(t)) return 'mid';
    if (/judg|pending|running|waiting|compil|unknown|等待|评测中|排队/.test(t)) return 'wait';
    return 'bad';
  }

  function subCell(text, cls) {
    const el = document.createElement('span');
    if (cls) el.className = cls;
    el.textContent = text === undefined || text === null || text === '' ? '-' : String(text);
    return el;
  }

  function subEmpty(text) {
    const el = document.createElement('div');
    el.className = 'sub-empty';
    el.textContent = String(text || '');
    return el;
  }

  function subRow(item) {
    const row = document.createElement('div');
    row.className = 'sub-row';
    row.dataset.act = 'openSubmission';
    row.dataset.sid = String(item.sid || '');
    const title = [item.no, item.name].filter(Boolean).join(' ');
    row.title = (title ? title + '  ' : '') + '提交 #' + (item.sid || '') + (item.submitTime ? '  ' + item.submitTime : '');
    row.appendChild(subCell('#' + (item.sid || ''), 'sid'));
    const probCell = subCell(title, 'prob');
    if (item.pid) {
      // 点题目列跳题目，点行里其他地方还是看这条提交
      probCell.classList.add('prob-link');
      probCell.dataset.problem = String(item.pid);
      probCell.title = '打开题目';
    }
    row.appendChild(probCell);
    row.appendChild(subCell(item.who ? '@' + item.who : '-', 'who'));
    const pillCell = document.createElement('span');
    const pill = document.createElement('span');
    const kind = verdictKind(item.verdict);
    pill.className = 'pill ' + (kind === 'ok' ? 'pill-ok' : kind === 'mid' ? 'pill-warn' : kind === 'wait' ? 'pill-ghost' : 'pill-bad');
    pill.textContent = String(item.verdict || '-');
    pillCell.appendChild(pill);
    row.appendChild(pillCell);
    row.appendChild(subCell(item.score, 'num'));
    row.appendChild(subCell(item.time === undefined || item.time === null ? '-' : item.time + ' ms', 'num'));
    row.appendChild(subCell(item.memory === undefined || item.memory === null ? '-' : Math.max(1, Math.round(item.memory / 1024)) + ' MB', 'num'));
    row.appendChild(subCell(item.language || '-'));
    row.appendChild(subCell(item.submitTime || '-', 'time'));
    return row;
  }

  function renderSamples(data) {
    const list = $('samples');
    list.textContent = '';
    const items = (data && data.items) || [];
    if (!items.length) {
      const tip = document.createElement('div');
      tip.className = 'muted small';
      tip.textContent = data && data.hint ? String(data.hint) : '还没有样例：点右上角「＋」新建一组';
      list.appendChild(tip);
      return;
    }
    items.forEach((item) => {
      /* 照 CPH-NG：一张卡片 = 一组样例，输入/答案直接在卡片里改，不用打开文件 */
      const card = document.createElement('div');
      card.className = 'sample-card';
      card.dataset.index = String(item.index);

      const head = document.createElement('div');
      head.className = 'sample-head';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = '#' + (item.index + 1) + '  ' + item.name;
      head.appendChild(name);
      const saved = document.createElement('span');
      saved.className = 'muted small';
      saved.dataset.tip = '1';
      head.appendChild(saved);
      [['run', '▶ 运行'], ['del', '✕']].forEach(([act, label]) => {
        const btn = document.createElement('button');
        btn.className = act === 'del' ? 'btn-secondary' : '';
        btn.dataset.sact = act;
        btn.dataset.index = String(item.index);
        btn.textContent = label;
        head.appendChild(btn);
      });
      card.appendChild(head);

      [['input', '输入'], ['answer', '期望输出']].forEach(([field, label]) => {
        const wrap = document.createElement('label');
        wrap.className = 'sample-field';
        const cap = document.createElement('span');
        cap.textContent = label;
        wrap.appendChild(cap);
        const area = document.createElement('textarea');
        area.className = 'sample-box';
        area.dataset.field = field;
        area.rows = 4;
        area.spellcheck = false;
        area.value = String(item[field] || '');
        wrap.appendChild(area);
        card.appendChild(wrap);
      });

      // CPH-NG 是自动保存的：输入框失焦 / 停止输入 600ms 就写回文件，不设保存按钮
      card.querySelectorAll('textarea[data-field]').forEach((area) => {
        area.addEventListener('blur', () => postSample(card));
        area.addEventListener('input', () => {
          clearTimeout(card._saveTimer);
          card._saveTimer = setTimeout(() => postSample(card), 600);
        });
      });

      list.appendChild(card);
    });
  }

  /** 保存卡片里的输入/答案（写回 samples/N.in / N.ans）。 */
  function collectSample(card) {
    const pick = (field) => {
      const area = card.querySelector('textarea[data-field="' + field + '"]');
      return area ? area.value : '';
    };
    return { input: pick('input'), answer: pick('answer') };
  }

  /** 自动保存：不重画列表，免得输入到一半光标丢了。 */
  function postSample(card) {
    if (!card) return;
    const index = Number(card.dataset.index);
    const body = Object.assign({ type: 'sampleSave', pid: problemSel.value, index: index }, collectSample(card));
    const tip = card.querySelector('[data-tip]');
    if (tip) tip.textContent = '保存中…';
    vscode.postMessage(body);
  }

  function renderSubs(data) {
    data = data || {};
    const items = data.items || [];
    const list = $('subs');
    const more = $('subs-more');
    list.textContent = '';
    more.textContent = '';
    if (data.error) {
      list.appendChild(subEmpty('提交记录加载失败：' + data.error));
    } else if (!items.length) {
      list.appendChild(subEmpty(data.loading ? '正在加载提交记录…' : (data.filtered ? '没有符合条件的提交' : '没有提交记录')));
    } else {
      const head = document.createElement('div');
      head.className = 'sub-row head';
      SUBS_COLS.forEach((label) => head.appendChild(subCell(label)));
      list.appendChild(head);
      items.forEach((item) => list.appendChild(subRow(item)));
    }
    if (data.hasMore) {
      const btn = document.createElement('button');
      btn.className = 'btn-secondary';
      btn.dataset.act = 'moreSubs';
      btn.textContent = '加载更多';
      more.appendChild(btn);
    } else if (data.loading && items.length) {
      more.appendChild(subCell('正在加载…', 'muted small'));
    }
    $('subs-count').textContent = items.length ? '提交记录 · 已加载 ' + items.length + ' 条' : '提交记录';
  }

  window.addEventListener('message', (e) => {
    const data = e.data || {};
    if (data.type === 'msg') toast(data.text, data.err);
    if (data.type === 'user') setUser(data.name);
    if (data.type === 'file') $('file').textContent = data.name ? (String(data.name).split(/[\\\\/]/).pop() || '') : '';
    if (data.type === 'sample') {
      renderResult(data.data);
      if (data.data) showTab('problem');
    }
    if (data.type === 'filter') renderFilter(data.data);
    if (data.type === 'subs') renderSubs(data.data);
    if (data.type === 'samples') renderSamples(data.data);
    if (data.type === 'sampleSaved') {
      const card = document.querySelector('.sample-card[data-index="' + data.index + '"]');
      const tip = card && card.querySelector('[data-tip]');
      if (tip) tip.textContent = String(data.text || '已保存');
    }
    if (data.type === 'problem') setProblem(data.data);
    if (data.type === 'problems') {
      problemSel.innerHTML = '';
      (data.items || []).forEach((item) => {
        const option = document.createElement('option');
        option.value = String(item.pid);
        option.textContent = String(item.label);
        problemSel.appendChild(option);
      });
      if (data.current) problemSel.value = String(data.current);
    }
    if (data.type === 'focus') {
      const map = { login: 'account', search: 'search', filter: 'filter' };
      const area = map[String(data.area || '')] || 'problem';
      showTab(area);
      if (area === 'filter') vscode.postMessage({ type: 'subsReq' });
    }
    if (data.type === 'hits') {
      hitsEl.textContent = '';
      if (!(data.items || []).length) {
        const tip = document.createElement('div');
        tip.className = 'muted small';
        tip.textContent = data.empty || '没有结果';
        hitsEl.appendChild(tip);
      }
      (data.items || []).forEach((item) => {
        const btn = document.createElement('button');
        btn.className = 'hit';
        btn.dataset.act = 'openHit';
        btn.dataset.pid = String(item.pid);
        btn.textContent = String(item.label || item.pid);
        const small = document.createElement('small');
        small.textContent = '#' + item.pid;
        btn.appendChild(small);
        hitsEl.appendChild(btn);
      });
    }
  });

  document.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('button[data-tab]');
    if (tabBtn) { showTab(tabBtn.dataset.tab); if (tabBtn.dataset.tab === 'filter') vscode.postMessage({ type: 'subsReq' }); return; }
    const probEl = e.target.closest('[data-problem]');
    if (probEl) { vscode.postMessage({ type: 'openProblem', pid: probEl.dataset.problem }); return; }
    const sampleBtn = e.target.closest('[data-sact]');
    if (sampleBtn) {
      vscode.postMessage({ type: 'sampleAction', act: sampleBtn.dataset.sact, pid: problemSel.value, index: Number(sampleBtn.dataset.index) });
      return;
    }
    const cmdBtn = e.target.closest('[data-command]');
    if (cmdBtn) { vscode.postMessage({ type: 'runCommand', id: cmdBtn.dataset.command }); return; }
    const subRowEl = e.target.closest('.sub-row[data-sid]');
    if (subRowEl) { vscode.postMessage({ type: 'openSubmission', sid: subRowEl.dataset.sid }); return; }
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'openHit') { vscode.postMessage({ type: 'openHit', pid: btn.dataset.pid }); return; }
    if (act === 'search') { vscode.postMessage({ type: 'search', query: $('query').value }); return; }
    if (act === 'refreshSubs') { vscode.postMessage({ type: 'refreshSubs' }); return; }
    if (act === 'moreSubs') { vscode.postMessage({ type: 'moreSubs' }); return; }
    if (act === 'filter') {
      vscode.postMessage({ type: 'filter', filter: {
        problem_id: $('f_problem').value, submitter: $('f_submitter').value, contest_id: $('f_contest').value,
        status: $('f_status').value, language: $('f_language').value,
        min_score: $('f_min').value, max_score: $('f_max').value,
      } });
      return;
    }
    if (act === 'login') { vscode.postMessage({ type: 'login', user: $('user').value, pass: $('pass').value }); return; }
    if (act === 'run' || act === 'runOne') startTimer();
    vscode.postMessage({ type: 'action', act: act, pid: problemSel.value, index: btn.dataset.index });
  });

  problemSel.addEventListener('change', () => vscode.postMessage({ type: 'select', pid: problemSel.value }));
  $('lang').addEventListener('change', (e) => vscode.postMessage({ type: 'language', value: e.target.value }));
  // 停在「提交记录」页时每 15 秒静默刷新一次，评测状态出来能自己变
  setInterval(() => {
    const panel = document.querySelector('.panel.active');
    if (panel && panel.dataset.panel === 'filter') vscode.postMessage({ type: 'refreshSubsQuiet' });
  }, 15000);
  vscode.postMessage({ type: 'ready' });`;

/** 提交记录页的数据：把提交项压成 Webview 好画的扁平结构。 */
function submissionsPayload(deps: CommandDeps): Record<string, unknown> {
  const items = deps.submissions.list.map((item) => {
    const info = item.info || {};
    const state = resultState(item);
    return {
      sid: String(info.submissionId || ''),
      pid: String(info.problemId || ''),
      no: String(info.problemEid || info.problemId || ''),
      name: String(info.problemName || ''),
      who: String(info.user || info.nickname || '').trim(),
      verdict: state.text,
      score: state.score,
      time: state.time,
      memory: state.memory,
      language: String(info.language || ''),
      submitTime: String(info.submitTime || ''),
    };
  });
  const filter = deps.submissions.filter || {};
  return {
    items,
    loading: deps.submissions.isLoading,
    error: deps.submissions.lastError || '',
    hasMore: deps.submissions.hasMore,
    filter,
    filtered: Object.values(filter).some((value) => value !== undefined && value !== ''),
  };
}

/** 一个面板装下所有需要输入的操作：选题、跑样例、登录、搜索、筛选、提交记录。 */
export async function cmdOpenHub(
  deps: CommandDeps,
  channel: MirrorOutputChannel,
  focus?: 'login' | 'search' | 'filter',
  tab?: HubTab,
): Promise<void> {
  // 每个页面开成独立的 VS Code 标签页：只渲染那一页，不挤在一个面板里
  const key = tab ? `${KEY}:${tab}` : KEY;
  const title = tab ? HUB_TITLES[tab] : '7FA4 面板';
  const online = deps.problems.listOnline();
  const language = String(vscode.workspace.getConfiguration('sevenfa4').get('language') || 'cpp17');
  let selectedPid = online.length ? String(online[0].id) : '';
  let pendingFocus: string | undefined = focus;

  const refOf = (pid: string): ProblemRef | undefined => {
    if (!pid) {
      return undefined;
    }
    const meta = online.find((item) => String(item.id) === pid);
    return meta
      ? {
          pid,
          label: meta.short || meta.title || pid,
          token: pid,
          no: meta.no,
          time: meta.time,
          memory: meta.memory,
          url: meta.url,
        }
      : { pid, label: pid, token: pid };
  };

  const problemInfo = (pid: string): Record<string, string> => {
    const hit = online.find((item) => String(item.id) === pid);
    const dir = pid ? deps.workspace.findDir(pid) : undefined;
    const local = dir ? deps.workspace.readMeta(dir) : {};
    return {
      label: hit ? (hit.short || hit.title || pid) : labelOf(pid),
      time: hit?.time || String(local.time || ''),
      memory: hit?.memory || String(local.memory || ''),
    };
  };

  // 面板抢到焦点后 activeTextEditor 会空，用「最近打开的文件」兜底
  /** 面板里画的样例卡片数据：题目目录里的 .in / .ans。 */
  const sampleList = (pid: string): Record<string, unknown> => {
    const dir = pid ? deps.workspace.findDir(pid) : undefined;
    if (!dir) {
      return { items: [], hint: pid ? '这道题还没拉到本地（先拉题）' : '先在上方选一道题' };
    }
    const cases = deps.workspace.collectSamples(dir);
    const read = (file?: string): string => {
      if (!file) {
        return '';
      }
      try {
        const text = fs.readFileSync(file, 'utf8');
        return text.length > 20000 ? `${text.slice(0, 20000)}\n…（内容过长，只在文件里编辑）` : text;
      } catch {
        return '';
      }
    };
    return {
      items: cases.map((item, i) => ({
        index: i,
        name: item.name,
        hasAns: Boolean(item.expectedPath),
        input: read(item.inputPath),
        answer: read(item.expectedPath),
      })),
      hint: '题目目录 samples/ 下没有样例，点「＋」新建一组',
    };
  };

  const activeUri = (): vscode.Uri | undefined => activeFileUri();

  /** 样例操作要作用的源码：优先当前文件，其次题目目录里那份。 */
  const sampleTarget = (pid: string): vscode.Uri | undefined => {
    const dir = pid ? deps.workspace.findDir(pid) : undefined;
    if (!dir) {
      return activeUri();
    }
    const uri = activeUri();
    const source = uri && uri.scheme === 'file' && path.dirname(uri.fsPath) === dir ? uri.fsPath : deps.workspace.pickSource(dir);
    return source ? vscode.Uri.file(source) : undefined;
  };

  /** 当前打开的文件属于哪道题（看同目录 meta.json 的 id）。 */
  const pidOfActive = (): string => {
    const uri = activeUri();
    if (!uri || uri.scheme !== 'file') {
      return '';
    }
    const meta = deps.workspace.readMeta(path.dirname(uri.fsPath));
    return String(meta.id || '');
  };

  /** 下拉框某一项的名字：优先线上题号/标题，其次本地 meta。 */
  const labelOf = (pid: string): string => {
    const hit = online.find((item) => String(item.id) === pid);
    if (hit) {
      return hit.short || hit.title || pid;
    }
    const dir = deps.workspace.findDir(pid);
    const meta = dir ? deps.workspace.readMeta(dir) : {};
    if (meta.no && meta.title) {
      return `${meta.no}. ${meta.title}`;
    }
    return meta.title ? String(meta.title) : `#${pid}`;
  };

  const currentFilter = (): SubmissionFilter => deps.submissions.filter || {};

  const postSubs = async (post: PanelPost): Promise<void> => {
    await post({ type: 'subs', data: submissionsPayload(deps) });
  };

  // 面板已经开着就别重画 HTML（会把列表和输入框都清掉），只切页签
  if (focus && InteractivePanel.isOpen(key)) {
    InteractivePanel.post(key, { type: 'focus', area: focus });
    return;
  }

  channel.appendLine(`[面板] 打开 ${title}…`);
  try {
  InteractivePanel.open(
    deps.context,
    key,
    title,
    {
      body: bodyHtml(language, tab),
      script: tab
        ? `${SCRIPT}\nshowTab(${JSON.stringify(tab)});${tab === 'filter' ? "vscode.postMessage({ type: 'subsReq' });" : ''}`
        : SCRIPT,
      style: STYLE,
    },
    async (message, post: PanelPost) => {
      /** 反馈：写进「输出」频道，面板里用轻提示显示（不再解析输出日志）。 */
      const say = async (text: string, isErr?: boolean): Promise<void> => {
        channel.appendLine(text.replace(/\n$/, ''));
        await post({ type: 'msg', text, err: Boolean(isErr) });
      };

      switch (String(message.type || '')) {
        case 'ready': {
          sampleBinding?.dispose();
          sampleBinding = onSampleRun((run) => {
            void post({ type: 'sample', data: run });
          });
          // 默认跟着当前打开的文件走：否则面板停在列表第一题，跑样例却用当前文件的题目，容易对不上
          const activePid = pidOfActive();
          if (activePid) {
            selectedPid = activePid;
          }
          await post({ type: 'user', name: (await deps.session.storedUsername()) || '' });
          await post({ type: 'file', name: activeUri()?.fsPath || '' });
          await post({ type: 'sample', data: getSampleRun() });
          await post({ type: 'filter', data: currentFilter() });
          await postSubs(post);
          // 面板一开就把提交记录拉起来（还没数据时），之后筛选/刷新都会重新拉
          if (!deps.submissions.list.length && !deps.submissions.isLoading && deps.session.current) {
            void (async () => {
              await deps.submissions.reload();
              await postSubs(post);
            })();
          }
          await post({ type: 'problem', data: problemInfo(selectedPid) });
          await post({ type: 'samples', data: sampleList(selectedPid) });
          const items = online.map((meta) => ({ pid: String(meta.id), label: meta.short || meta.title || String(meta.id) }));
          if (selectedPid && !items.some((item) => item.pid === selectedPid)) {
            items.unshift({ pid: selectedPid, label: labelOf(selectedPid) });
          }
          await post({ type: 'problems', items, current: selectedPid });
          if (pendingFocus) {
            await post({ type: 'focus', area: pendingFocus });
            pendingFocus = undefined;
          }
          return;
        }

        case 'copy':
          if (String(message.text || '')) {
            await vscode.env.clipboard.writeText(String(message.text));
          }
          return;

        case 'select':
          selectedPid = String(message.pid || '');
          await post({ type: 'problem', data: problemInfo(selectedPid) });
          await post({ type: 'samples', data: sampleList(selectedPid) });
          return;

        case 'samplesReq':
          await post({ type: 'samples', data: sampleList(selectedPid) });
          return;

        // 样例自动保存：只写文件、回一条时间，不重画列表（保证光标不跳）
        case 'sampleSave': {
          const pid = String(message.pid || selectedPid);
          const index = Number(message.index);
          const dir = pid ? deps.workspace.findDir(pid) : undefined;
          const cases = dir ? deps.workspace.collectSamples(dir) : [];
          const item = cases[index];
          if (!dir || !item) {
            await post({ type: 'sampleSaved', index, text: '保存失败' });
            return;
          }
          try {
            fs.mkdirSync(path.join(dir, 'samples'), { recursive: true });
            fs.writeFileSync(item.inputPath, String(message.input ?? ''), 'utf8');
            const ansPath = item.expectedPath || path.join(dir, 'samples', `${item.name.replace(/\.in$/i, '')}.ans`);
            fs.writeFileSync(ansPath, String(message.answer ?? ''), 'utf8');
            await post({ type: 'sampleSaved', index, text: '已保存' });
          } catch (error) {
            await post({ type: 'sampleSaved', index, text: `保存失败：${error instanceof Error ? error.message : String(error)}` });
          }
          return;
        }

        // 结果卡片上的「打开文件」：输入/答案/输出/stderr 直接开成编辑器文档
        case 'openIo': {
          const pid = String(message.pid || selectedPid);
          const index = Number(message.index);
          const kind = String(message.kind || '');
          const dir = pid ? deps.workspace.findDir(pid) : undefined;
          const cases = dir ? deps.workspace.collectSamples(dir) : [];
          const item = cases[index];
          if (!dir || !item) {
            await say('[样例] 找不到这一组样例文件', true);
            return;
          }
          const stem = item.name.replace(/\.in$/i, '');
          const sampleDir = path.join(dir, 'samples');
          const target = kind === 'in'
            ? item.inputPath
            : kind === 'ans'
              ? (item.expectedPath || path.join(sampleDir, `${stem}.ans`))
              : path.join(sampleDir, `${stem}.${kind === 'err' ? 'err' : 'out'}`);
          if (!fs.existsSync(target)) {
            try {
              fs.writeFileSync(target, '', 'utf8');
            } catch (error) {
              await say(`[样例] 打不开 ${path.basename(target)}：${error instanceof Error ? error.message : String(error)}`, true);
              return;
            }
          }
          const document = await vscode.workspace.openTextDocument(target);
          await vscode.window.showTextDocument(document, { preview: true });
          return;
        }

        case 'sampleAction': {
          const act = String(message.act || '');
          const pid = String(message.pid || selectedPid);
          selectedPid = pid;
          await vscode.commands.executeCommand('sevenfa4.sampleAction', sampleTarget(pid), act, Number(message.index));
          await post({ type: 'samples', data: sampleList(pid) });
          return;
        }

        case 'language':
          await vscode.workspace
            .getConfiguration('sevenfa4')
            .update('language', String(message.value || ''), vscode.ConfigurationTarget.Global);
          return;

        case 'login': {
          const user = String(message.user || '').trim();
          const pass = String(message.pass || '');
          if (!user || !pass) {
            await say('[登录] 用户名和密码都要填。', true);
            return;
          }
          try {
            await deps.session.login(user, pass);
            // 登录接口自己成功了就以它为准：站点首页不一定带 /logout 标记，
            // 用 whoami 兜底判定会把刚登录的会话报成「无效」。
            await saveSeatPassword(deps, pass);
            await post({ type: 'user', name: user });
            await say(`[登录] ${user} -> 成功`);
            await deps.problems.loadOnline();
            await deps.submissions.reload();
            await postSubs(post);
          } catch (error) {
            // 登录失败说明之前记住的密码也不对，别留着继续用
            await forgetSeatPassword(deps);
            await say(`[登录失败] ${error instanceof Error ? error.message : String(error)}`, true);
          }
          return;
        }

        case 'search': {
          const query = String(message.query || '').trim();
          if (!query) {
            await post({ type: 'hits', items: [], empty: '先输入题号或关键字' });
            return;
          }
          const client = deps.session.current;
          if (!client) {
            await say('[搜索] 先登录。', true);
            await post({ type: 'hits', items: [], empty: '未登录' });
            return;
          }
          try {
            // L 开头的是教程不是题，搜索结果里也别冒出来
            const results = (await client.searchProblems(query)).filter((item) => !/^L\d/i.test(item.name));
            await post({
              type: 'hits',
              items: results.slice(0, 30).map((item) => ({ pid: String(item.value), label: String(item.name) })),
              empty: '没有匹配的题目',
            });
          } catch (error) {
            await say(`[搜索失败] ${error instanceof Error ? error.message : String(error)}`, true);
            await post({ type: 'hits', items: [], empty: '搜索失败' });
          }
          return;
        }

        case 'openHit': {
          const pid = String(message.pid || '');
          selectedPid = pid;
          await post({ type: 'problems', items: online.map((meta) => ({ pid: String(meta.id), label: meta.short || meta.title || String(meta.id) })), current: pid });
          await post({ type: 'problem', data: problemInfo(pid) });
          await vscode.commands.executeCommand('sevenfa4.openProblem', refOf(pid));
          return;
        }

        case 'filter': {
          const raw = (message.filter || {}) as Record<string, string>;
          const filter: SubmissionFilter = {};
          for (const key of ['problem_id', 'submitter', 'contest_id', 'status', 'language', 'min_score', 'max_score'] as const) {
            const value = String(raw[key] || '').trim();
            if (value) {
              filter[key] = value;
            }
          }
          await applyFilter(deps, filter);
          await post({ type: 'filter', data: filter });
          await postSubs(post);
          const count = Object.keys(filter).length;
          await say(count ? `[筛选] 已应用 ${count} 个条件` : '[筛选] 已清除');
          return;
        }

        case 'clearFilter':
          await applyFilter(deps, {});
          await post({ type: 'filter', data: {} });
          await postSubs(post);
          await say('[筛选] 已清除');
          return;

        case 'subsReq': {
          if (!deps.submissions.list.length && !deps.submissions.isLoading && deps.session.current) {
            await deps.submissions.reload();
          }
          await postSubs(post);
          return;
        }

        case 'refreshSubs':
          await deps.submissions.reload();
          await postSubs(post);
          return;

        case 'moreSubs':
          await deps.submissions.loadMore();
          await postSubs(post);
          return;

        case 'openSubmission': {
          const sid = String(message.sid || '');
          if (sid) {
            await vscode.commands.executeCommand('sevenfa4.openSubmission', sid);
          }
          return;
        }

        // 「更多」页：直接执行命令（有参数的会自己弹输入框）
        case 'runCommand': {
          const id = String(message.id || '');
          if (id.startsWith('sevenfa4.')) {
            const ref = selectedPid ? refOf(selectedPid) : undefined;
            await vscode.commands.executeCommand(id, ref);
          }
          return;
        }

        case 'openProblem': {
          const pid = String(message.pid || '');
          if (!pid) {
            return;
          }
          selectedPid = pid;
          await post({ type: 'problem', data: problemInfo(pid) });
          await vscode.commands.executeCommand('sevenfa4.openProblem', refOf(pid));
          return;
        }

        // 提交记录页的静默自动刷新（页面每 15 秒发一次）
        case 'refreshSubsQuiet': {
          if (deps.session.current && !deps.submissions.isLoading) {
            await deps.submissions.reload();
          }
          await postSubs(post);
          return;
        }

        case 'action': {
          const act = String(message.act || '');
          const pid = String(message.pid || selectedPid);
          selectedPid = pid;
          const ref = refOf(pid);
          const uri = activeUri();

          if (act === 'cookie') {
            await vscode.commands.executeCommand('sevenfa4.loginWithCookie');
            return;
          }
          if (act === 'refreshProblems') {
            await vscode.commands.executeCommand('sevenfa4.refreshProblems');
            return;
          }
          if (act === 'refreshSubs') {
            await vscode.commands.executeCommand('sevenfa4.refreshSubmissions');
            return;
          }
          if (act === 'ranklist') {
            await vscode.commands.executeCommand('sevenfa4.ranklist.focus');
            return;
          }
          if (act === 'console') {
            await vscode.commands.executeCommand('sevenfa4.console');
            return;
          }
          if (act === 'sampleNew') {
            await vscode.commands.executeCommand('sevenfa4.sampleAction', sampleTarget(pid), 'new');
            await post({ type: 'samples', data: sampleList(pid) });
            return;
          }
          if (act === 'run' || act === 'runOne' || act === 'runOnePick' || act === 'sampleEdit' || act === 'submit' || act === 'stress') {
            // 以面板选中的题目为准；当前文件恰好属于它时优先用当前文件
            let selectedDir = pid ? deps.workspace.findDir(pid) : undefined;
            const activeDir = uri && uri.scheme === 'file' ? path.dirname(uri.fsPath) : '';
            const activePid = activeDir ? String(deps.workspace.readMeta(activeDir).id || '') : '';
            let target = uri;
            // 选中的题还没拉到本地：自动拉一次（用户点 run/submit 就是想切到这道题）
            if (!selectedDir && pid && pid !== activePid && ref) {
              await post({ type: 'focus', area: 'problem' });
              await say(`[拉取] ${labelOf(pid)} 还没在本地，先拉题…`);
              try {
                await vscode.commands.executeCommand('sevenfa4.pull', ref);
              } catch (error) {
                await say(`[拉取失败] ${error instanceof Error ? error.message : String(error)}`, true);
                return;
              }
              selectedDir = deps.workspace.findDir(pid);
            }
            if (selectedDir) {
              const source = uri && activeDir === selectedDir ? uri.fsPath : deps.workspace.pickSource(selectedDir);
              if (!source) {
                await say(`[提示] ${labelOf(pid)} 的题目目录里没有 C++ 文件，先拉题或放一份代码进去。`, true);
                return;
              }
              target = vscode.Uri.file(source);
            } else if (activePid && pid && activePid !== pid) {
              // 选中的题没拉下来，而当前文件是另一道题：别悄悄跑错题
              await say(`[提示] 选中的题目（${labelOf(pid)}）还没拉到本地，先拉题再跑；当前文件属于 #${activePid}。`, true);
              return;
            }
            if (!target) {
              await say('[提示] 先打开一个代码文件再跑样例或提交。', true);
              return;
            }
            const map: Record<string, string> = {
              run: 'sevenfa4.runSamples',
              runOne: 'sevenfa4.runOneSample',
              runOnePick: 'sevenfa4.runOneSample',
              sampleEdit: 'sevenfa4.editSample',
              submit: 'sevenfa4.submit',
              stress: 'sevenfa4.stress',
            };
            const index = Number(message.index);
            if (act === 'runOne' && Number.isInteger(index)) {
              await vscode.commands.executeCommand(map[act], target, index);
            } else {
              await vscode.commands.executeCommand(map[act], target);
            }
            return;
          }
          if (act === 'cph') {
            if (!ref) {
              await say('[提示] 先在上面选一道题。', true);
              return;
            }
            await vscode.commands.executeCommand('sevenfa4.sendToCph', ref);
            return;
          }
          if (act === 'statement' || act === 'pull') {
            if (!ref) {
              await say('[提示] 先在上面选一道题。', true);
              return;
            }
            await vscode.commands.executeCommand(act === 'statement' ? 'sevenfa4.statement' : 'sevenfa4.pull', ref);
            return;
          }
          return;
        }

        default:
          return;
      }
    },
  );
    channel.appendLine('[面板] 已打开');
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    channel.appendLine(`[面板] 打开失败：${text}`);
    void vscode.window.showErrorMessage(`打开 7FA4 面板失败：${text}`);
  }
}

/** 提交之后把面板切到「提交记录」页（没开就打开到这一页），并补一次刷新。 */
export async function cmdRevealSubmissions(
  deps: CommandDeps,
  channel: MirrorOutputChannel,
): Promise<void> {
  if (!InteractivePanel.isOpen(KEY)) {
    await cmdOpenHub(deps, channel, 'filter');
    return;
  }
  InteractivePanel.post(KEY, { type: 'focus', area: 'filter' });
  void deps.submissions.reload().then(() => {
    InteractivePanel.post(KEY, { type: 'subs', data: submissionsPayload(deps) });
  });
}
