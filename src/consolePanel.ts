import * as vscode from 'vscode';
import { CommandDeps } from './commands';
import { InteractivePanel } from './interactivePanel';
import { MirrorOutputChannel } from './logbus';

const KEY_LOG = 'console:log';

let logBinding: vscode.Disposable | undefined;

/** 输出界面化：把 OutputChannel 的日志实时镜像到 webview。 */
export async function cmdOpenConsole(deps: CommandDeps, channel: MirrorOutputChannel): Promise<void> {
  InteractivePanel.open(
    deps.context,
    KEY_LOG,
    '7FA4 控制台',
    {
      body: `<div class="topbar">
        <span class="brand">7FA4 控制台</span>
        <span class="pill pill-ghost" id="user">未登录</span>
        <span class="spacer"></span>
        <button class="btn-secondary" data-act="clear" style="padding:3px 12px;font-size:12px">清空</button>
      </div>
      <div class="card"><pre id="log"></pre></div>
      <p class="muted small" style="margin-top:8px">命令输出实时显示在这里，和「输出 → 7FA4」是同一份。</p>`,
      style: '#log { margin:12px 0 0; padding:10px 12px; border:none; border-radius:8px; background:var(--vscode-textCodeBlock-background); white-space:pre-wrap; word-break:break-word; font-family:var(--vscode-editor-font-family); font-size:12px; height:calc(100vh - 150px); overflow:auto; }',
      script: `const logEl = document.getElementById('log');
        function fill(text) {
          logEl.textContent = text;
          logEl.scrollTop = logEl.scrollHeight;
        }
        window.addEventListener('message', (e) => {
          const data = e.data || {};
          if (data.type === 'history') fill(String(data.text || ''));
          if (data.type === 'user') {
            const el = document.getElementById('user');
            el.textContent = data.name ? ('● ' + data.name) : '未登录';
            el.classList.toggle('pill-ok', Boolean(data.name));
            el.classList.toggle('pill-ghost', !data.name);
          }
          if (data.type === 'log') {
            logEl.textContent += String(data.text || '');
            if (logEl.textContent.length > 200000) logEl.textContent = logEl.textContent.slice(-100000);
            logEl.scrollTop = logEl.scrollHeight;
          }
        });
        document.addEventListener('click', (e) => {
          const btn = e.target.closest('button[data-act]');
          if (btn && btn.dataset.act === 'clear') { logEl.textContent = ''; vscode.postMessage({ type: 'clear' }); }
        });
        vscode.postMessage({ type: 'ready' });`,
    },
    (message, post) => {
      if (message.type === 'ready') {
        logBinding?.dispose();
        logBinding = channel.onDidWrite((text) => {
          void post({ type: 'log', text });
        });
        void post({ type: 'history', text: channel.history() });
        void post({ type: 'user', name: deps.session.current?.username || '' });
      } else if (message.type === 'clear') {
        channel.clear();
      }
    },
  );
}
