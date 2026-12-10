import * as path from 'path';
import * as vscode from 'vscode';
import { CommandDeps } from './commands';
import { InteractivePanel, PanelPost } from './interactivePanel';
import { renderMarkdown } from './statementPanel';

/** Markdown 实时预览：文档一改就往面板推 HTML，不重载整个 webview。 */
export function cmdLivePreview(deps: CommandDeps, uriArg?: vscode.Uri): void {
  const uri = uriArg?.scheme === 'file' ? uriArg : vscode.window.activeTextEditor?.document.uri;
  if (!uri || uri.scheme !== 'file') {
    void vscode.window.showErrorMessage('请先打开一个 Markdown 文件');
    return;
  }
  void vscode.workspace.openTextDocument(uri).then((document) => {
    let send: PanelPost | undefined;
    const render = () => {
      if (send) {
        void send({ type: 'render', html: renderMarkdown(document.getText()) });
      }
    };
    InteractivePanel.open(deps.context, `preview:${uri.toString()}`, `实时预览 · ${path.basename(uri.fsPath)}`, {
      body: '<div id="content"><p class="muted">正在渲染…</p></div>',
      script: `window.addEventListener('message', (e) => {
        if (e.data && e.data.type === 'render') {
          document.getElementById('content').innerHTML = e.data.html;
        }
      });`,
    }, (_message, post) => {
      send = post;
      render();
    });
    deps.context.subscriptions.push(vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.toString() === uri.toString()) {
        render();
      }
    }));
    deps.context.subscriptions.push(vscode.workspace.onDidSaveTextDocument((document2) => {
      if (document2.uri.toString() === uri.toString()) {
        render();
      }
    }));
  });
}
