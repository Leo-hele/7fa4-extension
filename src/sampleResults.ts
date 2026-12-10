import * as vscode from 'vscode';

export type SampleVerdict = 'AC' | 'WA' | 'TLE' | 'RE' | 'NO_EXPECT';

export interface SampleCaseResult {
  name: string;
  verdict: SampleVerdict;
  elapsed: number;
  /** 这一组的输入数据（面板按 CPH 的样子显示「输入」框） */
  input?: string;
  expected?: string;
  actual?: string;
  diffLine?: number;
  message?: string;
  /** 程序自己的 stderr（调试输出 / 运行时错误），面板里单独显示 */
  stderr?: string;
}

export interface SampleRun {
  total: number;
  passed: number;
  cases: SampleCaseResult[];
  compileLog?: string;
  error?: string;
}

/** 最近一次跑样例的结果：面板据此画表格，用户不用翻输出。 */
let latest: SampleRun | undefined;
const emitter = new vscode.EventEmitter<SampleRun | undefined>();
export const onSampleRun = emitter.event;

export function setSampleRun(run: SampleRun): void {
  latest = run;
  emitter.fire(run);
}

export function getSampleRun(): SampleRun | undefined {
  return latest;
}

export function clearSampleRun(): void {
  latest = undefined;
  emitter.fire(undefined);
}
