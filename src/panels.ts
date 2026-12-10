import * as vscode from 'vscode';
import { SevenFa4Client } from './api';
import { CommandDeps } from './commands';
import { escapeHtml, InteractivePanel, PanelMessage, PanelPost } from './interactivePanel';

const KEY = {
  notice: 'notice:home',
  plan: 'plan:web',
  chat: 'chat:web',
  review: 'review:web',
};

async function clientOf(deps: CommandDeps): Promise<SevenFa4Client> {
  return deps.session.connect();
}

function fail(post: PanelPost, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  void post({ type: 'error', message });
}

// ---------------------------------------------------------------- 首页通知

function noticeBody(notices: { id: string; text: string; url?: string }[], articles: { title: string; time: string; url: string }[]): string {
  const items = notices.length
    ? notices.map((item) => `<div class="card">
        <div>${escapeHtml(item.text)}</div>
        <div class="row">
          <button data-act="read" data-id="${escapeHtml(item.id)}">标为已读</button>
          ${item.url ? `<button data-act="open" data-url="${escapeHtml(item.url)}">打开页面</button>` : ''}
        </div>
      </div>`).join('')
    : '<p class="muted">没有未读通知。</p>';
  const rows = articles.map((item) => `<tr><td>${escapeHtml(item.title)}</td><td>${escapeHtml(item.time)}</td></tr>`).join('');
  return `<h2>首页通知</h2>
    <div class="bar"><button data-act="refresh">刷新</button><span class="muted">通知消息来自首页弹窗，公告来自首页“公告”表</span></div>
    <h3>通知消息</h3>${items}
    <h3>公告</h3><table><thead><tr><th>标题</th><th>时间</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export async function cmdNotifications(deps: CommandDeps): Promise<void> {
  const key = KEY.notice;
  try {
    const client = await clientOf(deps);
    const info = await client.homeInfo();
    InteractivePanel.open(deps.context, key, '7FA4 通知', {
      body: noticeBody(info.notices, info.articles),
      script: `document.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-act]');
        if (!button) return;
        vscode.postMessage({ type: button.dataset.act, id: button.dataset.id, url: button.dataset.url });
      });`,
    }, async (message: PanelMessage, post: PanelPost) => {
      try {
        if (message.type === 'refresh') {
          await cmdNotifications(deps);
        } else if (message.type === 'read' && message.id) {
          await client.markNoticeRead(String(message.id));
          await cmdNotifications(deps);
        } else if (message.type === 'open' && message.url) {
          await vscode.env.openExternal(vscode.Uri.parse(String(message.url)));
        }
      } catch (error) {
        fail(post, error);
      }
    });
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

// ---------------------------------------------------------------- 计划

function planDate(text: string): number {
  const value = (text || '').trim();
  let offset = 0;
  if (/^(today|今天|今晚)$/i.test(value)) {
    offset = 0;
  } else if (/^(tomorrow|明天|明早)$/i.test(value)) {
    offset = 1;
  } else if (value === '后天') {
    offset = 2;
  } else if (value === '大后天') {
    offset = 3;
  } else if (/^(yesterday|昨天)$/i.test(value)) {
    offset = -1;
  } else if (/^[+-]\d+$/.test(value)) {
    offset = Number(value);
  } else {
    const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value) || /^(\d{1,2})-(\d{1,2})$/.exec(value);
    if (!match) {
      throw new Error('日期格式：today / 明天 / 后天 / +3 / 2026-11-26');
    }
    const now = new Date();
    const year = match.length === 4 ? Number(match[1]) : now.getFullYear();
    const month = Number(match[match.length - 2]);
    const day = Number(match[match.length - 1]);
    const target = new Date(year, month - 1, day);
    target.setHours(0, 0, 0, 0);
    return Math.floor(target.getTime() / 1000);
  }
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return Math.floor(date.getTime() / 1000);
}

export async function cmdPlanWeb(deps: CommandDeps): Promise<void> {
  const key = KEY.plan;
  try {
    const client = await clientOf(deps);
    const userId = await client.currentUserId();
    InteractivePanel.open(deps.context, key, '7FA4 计划', {
      body: `<h2>计划</h2>
        <div class="bar"><input id="date" value="today" style="width:150px"><button data-act="load">加载</button><span class="muted" id="status"></span></div>
        <div id="form"><p class="muted">输入日期后加载，可直接修改并保存。</p></div>`,
      style: '#form label { display:block; margin-top:8px; }',
      script: `function render(data) {
        const box = document.getElementById('form');
        if (!data.plan) { box.innerHTML = '<p class="muted">这天还没有计划。</p>'; return; }
        const p = data.plan;
        box.innerHTML =
          '<div class="row"><label>题号（| 分隔） <input id="pids" value="' + esc(p.problem_ids || '') + '" style="width:70%"></label></div>' +
          '<label>计划内容 <textarea id="plan">' + esc(p.plan || '') + '</textarea></label>' +
          '<label>完成结果 <textarea id="result">' + esc(p.result || '') + '</textarea></label>' +
          '<label>调整 <textarea id="tweak">' + esc(p.tweak || '') + '</textarea></label>' +
          '<div class="row"><button data-act="save">保存</button><span class="muted" id="saved"></span></div>' +
          '<div class="card"><b>题目</b><br>' + (data.titles || []).join('<br>') + '</div>';
      }
      function esc(v) { return String(v || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
      window.addEventListener('message', (e) => {
        const d = e.data || {};
        if (d.type === 'data') render(d);
        if (d.type === 'error') document.getElementById('status').textContent = d.message;
        if (d.type === 'saved') document.getElementById('saved').textContent = '已保存 #' + d.id;
      });
      document.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-act]');
        if (!button) return;
        if (button.dataset.act === 'load') {
          vscode.postMessage({ type: 'load', date: document.getElementById('date').value });
        } else if (button.dataset.act === 'save') {
          vscode.postMessage({
            type: 'save',
            payload: {
              ids: (document.getElementById('pids').value || '').split(/[\\s,，、|]+/).filter(Boolean),
              plan: document.getElementById('plan').value,
              result: document.getElementById('result').value,
              tweak: document.getElementById('tweak').value,
            },
          });
        }
      });`,
    }, async (message: PanelMessage, post: PanelPost) => {
      try {
        const date = message.type === 'load' ? planDate(String(message.date || 'today')) : lastDate;
        if (message.type === 'load') {
          lastDate = date;
          const plan = await client.userPlan(date, userId);
          const ids = String(plan?.problem_ids || '').split('|').filter(Boolean);
          const titles = ids.length ? await client.problemTitles(ids) : {};
          void post({
            type: 'data',
            plan,
            titles: ids.map((id) => `${id} ${titles[id] || ''}`.trim()),
          });
        } else if (message.type === 'save' && message.payload) {
          const input = message.payload as { ids: string[]; plan: string; result: string; tweak: string };
          const id = await client.saveUserPlan({
            id: lastPlanId || 0,
            type: 'day',
            date: lastDate || planDate('today'),
            user_id: userId,
            problem_ids: input.ids.join('|'),
            plan: input.plan,
            result: input.result,
            tweak: input.tweak,
          });
          if (id) {
            lastPlanId = id;
          }
          void post({ type: 'saved', id: id || '' });
          vscode.window.showInformationMessage('计划已保存');
        }
      } catch (error) {
        fail(post, error);
      }
    });
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

let lastDate = 0;
let lastPlanId = 0;

// ---------------------------------------------------------------- 聊天

interface ChatTarget {
  type: 'user' | 'group';
  id: string;
  label: string;
}

export async function cmdChatWeb(deps: CommandDeps): Promise<void> {
  const key = KEY.chat;
  try {
    const client = await clientOf(deps);
    const info = await client.chatInfo();
    const friends: any[] = Array.isArray(info.friends) ? info.friends : [];
    const groups: any[] = Array.isArray(info.groups) ? info.groups : [];
    const targets: ChatTarget[] = [
      ...friends.map((item) => ({
        type: 'user' as const,
        id: String(item.id),
        label: String(item.nickname || item.real_name || item.username || item.id),
      })),
      ...groups.map((item) => ({ type: 'group' as const, id: String(item.id), label: String(item.title || item.id) })),
    ];
    InteractivePanel.open(deps.context, key, '7FA4 聊天', {
      body: `<h2>聊天</h2>
        <div class="row"><select id="target" style="min-width:220px"><option value="">选择会话…</option>${targets
          .map((item, index) => `<option value="${index}">${escapeHtml(item.label)}（${item.type === 'group' ? '群' : '好友'}）</option>`)
          .join('')}</select><button data-act="load">读取消息</button><button data-act="refresh">刷新会话</button></div>
        <div id="messages"><p class="muted">${targets.length ? '选择会话后读取消息。' : '没有好友或群。'}</p></div>
        <div class="bar" style="margin-top:12px"><textarea id="text" placeholder="输入消息"></textarea></div>
        <div class="row"><button data-act="send">发送</button><button data-act="ask">发求助</button><button data-act="accept">同意求助</button></div>`,
      script: `function esc(v) { return String(v || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
      window.addEventListener('message', (e) => {
        const d = e.data || {};
        if (d.type === 'messages') {
          document.getElementById('messages').innerHTML = (d.items || []).map((m) =>
            '<div class="msg' + (String(m.sender_id) === String(d.me) ? ' me' : '') + '">' +
            '<span class="muted">' + esc(m.send_time || '') + ' </span>' + esc(m.content || '') + '</div>').join('') || '<p class="muted">暂无消息</p>';
        }
        if (d.type === 'error') document.getElementById('messages').innerHTML = '<p class="error">' + esc(d.message) + '</p>';
        if (d.type === 'sent') { document.getElementById('text').value = ''; document.getElementById('messages').insertAdjacentHTML('beforeend', '<p class="muted">已发送</p>'); }
      });
      function selected() { const i = Number(document.getElementById('target').value); return isNaN(i) ? null : i; }
      document.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-act]');
        if (!button) return;
        const act = button.dataset.act;
        if (act === 'refresh') { vscode.postMessage({ type: 'refresh' }); return; }
        const index = selected();
        if (act !== 'send' && act !== 'ask' && act !== 'accept' && (index === null || index < 0)) return;
        vscode.postMessage({ type: act, index, text: document.getElementById('text').value });
      });`,
    }, async (message: PanelMessage, post: PanelPost) => {
      try {
        if (message.type === 'refresh') {
          await cmdChatWeb(deps);
          return;
        }
        const target = targets[Number(message.index)];
        if (!target) {
          return;
        }
        if (message.type === 'load') {
          const items = await client.chatMessages(target.type, target.id, 30);
          const me = info.user?.id;
          void post({ type: 'messages', items, me });
        } else {
          const base = String(message.text || '').trim();
          const content = message.type === 'ask'
            ? `【求助】${base}`
            : message.type === 'accept'
              ? `【同意求助】${base ? `\n${base}` : ''}`
              : base;
          if (!content) {
            return;
          }
          await client.sendChat(target.type, target.id, content);
          void post({ type: 'sent' });
        }
      } catch (error) {
        fail(post, error);
      }
    });
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

// ---------------------------------------------------------------- 复盘

export async function cmdReviewWeb(deps: CommandDeps): Promise<void> {
  const key = KEY.review;
  try {
    const client = await clientOf(deps);
    const userId = await client.currentUserId();
    InteractivePanel.open(deps.context, key, '7FA4 复盘表', {
      body: `<h2>复盘表</h2>
        <div class="row"><input id="tag" placeholder="tag_id 或复盘链接" style="width:320px"><button data-act="load">加载</button><span class="muted" id="status"></span></div>
        <div id="view"><p class="muted">输入 tag_id 后加载。可编辑下方 JSON 并保存。</p></div>`,
      script: `function esc(v) { return String(v || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
      window.addEventListener('message', (e) => {
        const d = e.data || {};
        if (d.type === 'data') {
          const p = d.data;
          document.getElementById('view').innerHTML =
            '<h3>时间线</h3><table><thead><tr><th>时间</th><th>计划</th><th>达成</th></tr></thead><tbody>' +
            (p.tag_review || []).map((r) => '<tr><td>' + esc(r.time) + '</td><td>' + esc(r.plan) + '</td><td>' + esc(r.achieve) + '</td></tr>').join('') +
            '</tbody></table><h3>题目复盘（可编辑）</h3><textarea id="json" style="min-height:260px">' + esc(JSON.stringify(d.payload, null, 2)) + '</textarea>' +
            '<div class="row"><button data-act="save">保存</button><span id="saved" class="muted"></span></div>';
        }
        if (d.type === 'error') document.getElementById('status').textContent = d.message;
        if (d.type === 'saved') document.getElementById('saved').textContent = '已保存';
      });
      document.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-act]');
        if (!button) return;
        if (button.dataset.act === 'load') vscode.postMessage({ type: 'load', tag: document.getElementById('tag').value });
        if (button.dataset.act === 'save') {
          try { vscode.postMessage({ type: 'save', payload: JSON.parse(document.getElementById('json').value) }); }
          catch (err) { document.getElementById('saved').textContent = 'JSON 格式错误'; }
        }
      });`,
    }, async (message: PanelMessage, post: PanelPost) => {
      try {
        if (message.type === 'load') {
          const text = String(message.tag || '').trim();
          const match = /tag_id=(\d+)/.exec(text);
          const tagId = match ? match[1] : (text.split('/').pop() || '').replace(/\D/g, '');
          if (!tagId) {
            throw new Error('请填 tag_id 或复盘链接');
          }
          const data = await client.reviewTag(userId, tagId);
          const problemReview: Record<string, unknown> = {};
          for (const problem of Array.isArray(data.problems) ? data.problems : []) {
            problemReview[String(problem.id)] = { ...(problem.review || {}) };
          }
          void post({
            type: 'data',
            data,
            payload: {
              user_id: userId,
              tag_id: Number(tagId),
              tag_review: data.tag_review || [],
              problem_review: problemReview,
            },
          });
        } else if (message.type === 'save' && message.payload) {
          await client.saveReview(message.payload as Record<string, unknown>);
          void post({ type: 'saved' });
          vscode.window.showInformationMessage('复盘已保存');
        }
      } catch (error) {
        fail(post, error);
      }
    });
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}
