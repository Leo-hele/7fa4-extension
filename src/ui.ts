import * as vscode from 'vscode';

/** 记住最后一个「文件」编辑器：面板/终端拿到焦点时 activeTextEditor 会变空。 */
let lastFileEditor: vscode.TextEditor | undefined;

export function rememberActiveEditor(editor: vscode.TextEditor | undefined): void {
  if (editor && editor.document.uri.scheme === 'file' && !editor.document.isClosed) {
    lastFileEditor = editor;
  }
}

/** 当前（或最近一次）打开的本地文件；webview 抢走焦点时也不会返回 undefined。 */
export function activeFileUri(): vscode.Uri | undefined {
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.uri.scheme === 'file') {
    rememberActiveEditor(editor);
    return editor.document.uri;
  }
  if (lastFileEditor && !lastFileEditor.document.isClosed) {
    return lastFileEditor.document.uri;
  }
  const visible = vscode.window.visibleTextEditors.filter((item) => item.document.uri.scheme === 'file');
  return visible.length ? visible[visible.length - 1].document.uri : undefined;
}

/** 各 webview 共用的基础排版（SYZOJ 原生页的布局语言，配色跟 VS Code 主题）。 */

export const BASE_CSS = `
* { box-sizing: border-box; }
.muted { color: var(--vscode-descriptionForeground); }
.small { font-size: 12px; }
.section-title { font-size: 13px; font-weight: 600; color: var(--vscode-descriptionForeground); margin: 0 0 8px; }

.card { background: var(--vscode-editorWidget-background, transparent); border: 1px solid var(--vscode-panel-border); border-radius: 8px; }
.card-pad { padding: 14px 16px; }

.topbar { display: flex; align-items: center; gap: 10px; padding: 8px 14px; background: var(--vscode-sideBar-background); border: 1px solid var(--vscode-panel-border); border-radius: 8px; }
.topbar .brand { font-weight: 700; letter-spacing: .5px; }
.topbar .spacer { flex: 1; }

.tabs { display: flex; gap: 2px; margin: 14px 0 12px; border-bottom: 1px solid var(--vscode-panel-border); flex-wrap: wrap; }
.tab { background: transparent; border: none; border-bottom: 2px solid transparent; border-radius: 0; padding: 8px 14px; color: var(--vscode-descriptionForeground); cursor: pointer; font: inherit; }
.tab:hover { background: transparent; color: var(--vscode-foreground); }
.tab.active { color: var(--vscode-foreground); border-bottom-color: var(--vscode-textLink-foreground); font-weight: 600; }
.panel { display: none; }
.panel.active { display: block; }

/* 登录一类的居中小卡片：标签在输入框上方、整宽主按钮、底部次要操作 */
.form { max-width: 380px; margin: 24px auto 0; background: var(--vscode-editorWidget-background, transparent); border: 1px solid var(--vscode-panel-border); border-radius: 10px; padding: 22px; }
.form h2 { margin: 0 0 6px; font-size: 17px; }
.form .hint { margin: 0 0 18px; font-size: 12px; line-height: 1.6; color: var(--vscode-descriptionForeground); }
.field { margin-bottom: 14px; }
.field > label { display: block; font-size: 12px; color: var(--vscode-descriptionForeground); margin-bottom: 5px; }
.field > input, .field > select, .field > textarea { width: 100%; padding: 7px 10px; border-radius: 6px; }
.btn-block { display: block; width: 100%; padding: 8px 12px; border-radius: 6px; }
.btn-secondary { background: transparent; color: var(--vscode-foreground); border: 1px solid var(--vscode-panel-border); }
.btn-secondary:hover { background: var(--vscode-list-hoverBackground); }
.divider { display: flex; align-items: center; gap: 10px; margin: 16px 0; font-size: 12px; color: var(--vscode-descriptionForeground); }
.divider::before, .divider::after { content: ''; flex: 1; height: 1px; background: var(--vscode-panel-border); }

.pill { display: inline-flex; align-items: center; gap: 4px; padding: 1px 9px; border-radius: 999px; font-size: 12px; font-weight: 700; border: 1px solid transparent; }
.pill-ghost { border-color: var(--vscode-panel-border); color: var(--vscode-descriptionForeground); font-weight: 500; }
.pill-ok { background: #2ea043; color: #fff; }
.pill-bad { background: #da3633; color: #fff; }
.pill-warn { background: #9e6a03; color: #fff; }

.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
`;
