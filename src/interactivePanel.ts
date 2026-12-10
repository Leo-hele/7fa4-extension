import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import { BASE_CSS } from './ui';

export interface PanelMessage {
  type?: string;
  [key: string]: unknown;
}

export type PanelPost = (data: unknown) => Thenable<boolean>;
export type PanelHandler = (message: PanelMessage, post: PanelPost) => void | Promise<void>;

export interface PanelContent {
  body: string;
  script: string;
  style?: string;
  /** 额外放开 iframe 的源（内置浏览器用），例如 `https: http:` */
  frameSources?: string;
  /** 覆盖默认的 style-src（例如要加载站点的远程样式表：`'unsafe-inline' https:`） */
  styleSources?: string;
  /** 重载窗口后用来还原面板的标识（一般传 open 的 key） */
  persistKey?: string;
  /** 追加到 CSP 末尾的规则，例如 `img-src https: data:; font-src https: data:` */
  cspExtra?: string;
  /** 面板销毁时的清理回调（例如停掉教程视频的本地代理） */
  onDisposed?: () => void;
}

/** 按 key 复用面板的通用 Webview 骨架：统一 CSP、acquireVsCodeApi 与消息分发。 */
export class InteractivePanel {
  private static all = new Map<string, InteractivePanel>();
  private readonly panel: vscode.WebviewPanel;
  private handler: PanelHandler = () => undefined;
  private onDisposed?: () => void;

  private constructor(key: string, panel: vscode.WebviewPanel) {
    this.panel = panel;
    panel.onDidDispose(() => {
      if (InteractivePanel.all.get(key) === this) {
        InteractivePanel.all.delete(key);
      }
      this.onDisposed?.();
    });
    panel.webview.onDidReceiveMessage((message: PanelMessage) => {
      void this.handler(message, (data) => panel.webview.postMessage(data));
    });
  }

  static open(
    context: vscode.ExtensionContext,
    key: string,
    title: string,
    content: PanelContent,
    handler: PanelHandler,
  ): InteractivePanel {
    let instance = InteractivePanel.all.get(key);
    if (!instance) {
      const panel = vscode.window.createWebviewPanel(
        'sevenfa4.interactive',
        title,
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true, retainContextWhenHidden: true },
      );
      instance = new InteractivePanel(key, panel);
      InteractivePanel.all.set(key, instance);
    }
    instance.panel.title = title;
    instance.handler = handler;
    instance.onDisposed = content.onDisposed;
    instance.panel.webview.html = InteractivePanel.document({ ...content, persistKey: content.persistKey || key });
    instance.panel.reveal(vscode.ViewColumn.Beside, true);
    return instance;
  }

  static isOpen(key: string): boolean {
    return InteractivePanel.all.has(key);
  }

  /** 面板已经开着的时候直接发消息（不重画 HTML，保留页面里的状态）。 */
  static post(key: string, data: unknown, reveal = true): boolean {
    const instance = InteractivePanel.all.get(key);
    if (!instance) {
      return false;
    }
    void instance.panel.webview.postMessage(data);
    if (reveal) {
      instance.panel.reveal(vscode.ViewColumn.Beside, true);
    }
    return true;
  }

  private static document(content: PanelContent): string {
    const nonce = randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, '');
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${content.styleSources || "'unsafe-inline'"}; script-src 'nonce-${nonce}';${content.frameSources ? ` frame-src ${content.frameSources};` : ''}${content.cspExtra ? ` ${content.cspExtra}` : ''}">
<style>
  :root { color-scheme: dark; }
  body { font-family: var(--vscode-font-family); font-size: 13px; line-height: 1.6; color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 14px 18px 40px; margin: 0; }
  h2 { font-size: 17px; margin: 0 0 12px; }
  h3 { font-size: 14px; margin: 18px 0 8px; }
  .bar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
  input, textarea, select, button { font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 4px; padding: 5px 8px; }
  textarea { width: 100%; min-height: 90px; resize: vertical; box-sizing: border-box; }
  button { cursor: pointer; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: transparent; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  .muted { color: var(--vscode-descriptionForeground); }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 5px; padding: 10px 12px; margin: 8px 0; }
  table { border-collapse: collapse; width: 100%; margin: 8px 0; }
  th, td { border: 1px solid var(--vscode-panel-border); padding: 5px 8px; text-align: left; vertical-align: top; }
  th { color: var(--vscode-descriptionForeground); }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .msg { padding: 6px 10px; border-radius: 6px; margin: 5px 0; background: var(--vscode-textCodeBlock-background); }
  .msg.me { background: var(--vscode-inputValidation-infoBackground, var(--vscode-textCodeBlock-background)); }
  .error { color: var(--vscode-errorForeground); }
  ${BASE_CSS}
  ${content.style || ''}
</style>
</head>
<body>
${content.body}
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
// 记下面板种类：重载窗口后靠它把面板重新画出来，否则会变成一块黑/空白
try { vscode.setState({ sevenfa4Panel: ${JSON.stringify(content.persistKey || '')} }); } catch (e) {}
${content.script}
</script>
</body>
</html>`;
  }
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
