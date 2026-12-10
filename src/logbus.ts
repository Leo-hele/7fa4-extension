import * as vscode from 'vscode';

/**
 * 包一层真实 OutputChannel：
 * 1. 照旧写到 VS Code 的「输出」频道，原有行为不变；
 * 2. 同时把每行广播出去，界面面板（七分四控制台）就能实时显示。
 * 另外留一份最近的日志，面板后开也能回填。
 */
export class MirrorOutputChannel implements vscode.OutputChannel {
  private readonly emitter = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.emitter.event;
  private buffer = '';
  private readonly maxLength = 200000;

  constructor(private readonly inner: vscode.OutputChannel) {}

  get name(): string {
    return this.inner.name;
  }

  append(value: string): void {
    this.inner.append(value);
    this.push(value);
  }

  appendLine(value: string): void {
    this.inner.appendLine(value);
    this.push(`${value}\n`);
  }

  replace(value: string): void {
    this.inner.replace(value);
  }

  clear(): void {
    this.inner.clear();
    this.buffer = '';
  }

  show(columnOrFocus?: vscode.ViewColumn | boolean, preserveFocus?: boolean): void {
    if (typeof columnOrFocus === 'boolean') {
      this.inner.show(columnOrFocus);
    } else {
      this.inner.show(columnOrFocus, preserveFocus);
    }
  }

  hide(): void {
    this.inner.hide();
  }

  dispose(): void {
    this.emitter.dispose();
    this.inner.dispose();
  }

  /** 面板新开时回填用：最近的全部日志。 */
  history(): string {
    return this.buffer;
  }

  private push(text: string): void {
    this.buffer += text;
    if (this.buffer.length > this.maxLength) {
      this.buffer = this.buffer.slice(-Math.floor(this.maxLength / 2));
    }
    this.emitter.fire(text);
  }
}
