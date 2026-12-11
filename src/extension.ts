import * as vscode from 'vscode';
import {
  CommandDeps, cmdCheckUpdate, cmdClearSubmissionFilter, cmdDoctor, cmdEditTemplate,
  cmdHelp, cmdListProblems, cmdLoadMoreSubmissions, cmdLoginWithCookie,
  cmdDeleteLocalProblem, cmdLeaveSeat, cmdLogout, cmdOpenProblem, cmdOpenSettings, cmdOpenSubmission, cmdOpenUserPage,
  cmdFeedback,
  cmdHttpRequest,
  cmdSetCompileArgs,
  cmdPracticeTimer, cmdProblemHelp, cmdOpenLesson, cmdPull, cmdRefreshProblems, cmdRefreshSubmissions, cmdEditSample, cmdRunOneSample, cmdRunSamples,
  cmdSampleAction,
  cmdSetVjudgeCookie, cmdSetXydCookie, cmdSkipProblem, cmdStatement, cmdStress, cmdSubmit, cmdTemplatePractice, cmdUnskipProblems, cmdXydLogin, cmdXydPull,
  cmdUpload, cmdWhoami, stopPracticeTimer,
} from './commands';
import { cmdLivePreview } from './livePreview';
import { cmdChatWeb, cmdNotifications, cmdPlanWeb, cmdReviewWeb } from './panels';
import { cmdSendToCph } from './cph';
import { cmdOpenConsole } from './consolePanel';
import { cmdOpenHub, cmdRevealSubmissions } from './hubPanel';
import { MirrorOutputChannel } from './logbus';
import { FallbackSecrets, SessionStore, settings } from './config';
import { checkForUpdate } from './update';
import { ProblemWorkspace } from './local';
import { SessionManager } from './session';
import { registerSftpMirror } from './sftpMirror';
import { registerSftpMount } from './sftpMount';
import { registerSftpVirtualFileSystem } from './sftpVirtual';
import { LessonsProvider, ProblemsProvider, SubmissionFilter, SubmissionsProvider } from './views';
import { RanklistProvider } from './ranklist';
import { rememberActiveEditor } from './ui';

let session: SessionManager | undefined;

/** 自动更新复查周期：窗口开着时每 30 秒看一次 version.json。 */
const AUTO_UPDATE_PERIOD_MS = 30_000;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // 输出既进「输出」频道，也镜像到界面控制台（sevenfa4.console）
  const output = new MirrorOutputChannel(vscode.window.createOutputChannel('7FA4'));
  context.subscriptions.push(output);
  try {
    await activateInner(context, output);
  } catch (error) {
    // 以前这里的异常只会让「面板」等命令静默失效，这里至少留下痕迹并提示用户
    const detail = error instanceof Error ? (error.stack || error.message) : String(error);
    output.appendLine(`[致命] 插件初始化失败：${detail}`);
    void vscode.window.showErrorMessage('7FA4 插件初始化失败，详见「输出 → 7FA4」。');
    throw error;
  }
}

async function activateInner(context: vscode.ExtensionContext, output: MirrorOutputChannel): Promise<void> {
  // 重载窗口后 VS Code 会把 Webview 面板还原成一块空白（黑），这里按面板记下的标识重新画；
  // 认不出来的就直接关掉，别留个黑框在那。
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('sevenfa4.interactive', {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
        panel.dispose();
        const key = String((state as { sevenfa4Panel?: string } | undefined)?.sevenfa4Panel || '');
        try {
          if (key.startsWith('user:')) {
            await vscode.commands.executeCommand('sevenfa4.openUserPage', key.slice('user:'.length));
          } else if (key.startsWith('submission:')) {
            await vscode.commands.executeCommand('sevenfa4.openSubmission', key.slice('submission:'.length));
          } else if (key.startsWith('hub')) {
            await vscode.commands.executeCommand('sevenfa4.hub');
          } else if (key) {
            output.appendLine(`[面板] 重载后无法还原 ${key}，已关闭`);
          }
        } catch (error) {
          output.appendLine(`[面板] 重载还原失败：${error instanceof Error ? error.message : String(error)}`);
        }
      },
    }),
    vscode.window.registerWebviewPanelSerializer('sevenfa4.statement', {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
        panel.dispose();
        const key = String((state as { sevenfa4Statement?: string } | undefined)?.sevenfa4Statement || '');
        const pid = key.startsWith('statement:') ? key.slice('statement:'.length) : '';
        if (!/^\d+$/.test(pid)) {
          return;
        }
        try {
          await vscode.commands.executeCommand('sevenfa4.statement', { pid, token: pid, label: '' });
        } catch (error) {
          output.appendLine(`[题面] 重载还原失败：${error instanceof Error ? error.message : String(error)}`);
        }
      },
    }),
  );

  // 面板/终端抢焦点时 activeTextEditor 会变空，记住最近打开的代码文件，
  // 否则「跑样例 / 提交」会误报「请打开一个代码文件」。
  rememberActiveEditor(vscode.window.activeTextEditor);
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(rememberActiveEditor));

  const secrets = new FallbackSecrets(context, (reason) => {
    output.appendLine(`[提示] SecretStorage 不可用（${reason}），会话/密码改存 globalState（明文）。`);
  });
  // SFTP：默认启动即用 rclone 挂到 <工作区>/sftp；没有 rclone/WinFsp 时把远端同步成真实文件（资源管理器可用）
  registerSftpVirtualFileSystem(context, secrets);
  registerSftpMirror(context, secrets, (line) => output.appendLine(line));
  registerSftpMount(context, secrets, (line) => output.appendLine(line));
  const store = new SessionStore(secrets);
  const sessionManager = new SessionManager(store);
  session = sessionManager;
  const workspace = new ProblemWorkspace(context);

  const getClient = async () => {
    try {
      return await sessionManager.connect();
    } catch (error) {
      output.appendLine(`[错误] ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  const problems = new ProblemsProvider(workspace, getClient);
  problems.setIgnored(context.workspaceState.get<string[]>('sevenfa4.ignored') || []);
  problems.setHideDone(Boolean(vscode.workspace.getConfiguration('sevenfa4').get('hideDoneProblems')));
  const submissions = new SubmissionsProvider(getClient);
  submissions.filter = context.workspaceState.get<SubmissionFilter>('sevenfa4.submissionFilter') || {};
  const ranklist = new RanklistProvider(getClient);
  const rankView = vscode.window.createTreeView('sevenfa4.ranklist', { treeDataProvider: ranklist });
  rankView.onDidChangeVisibility(() => {
    if (rankView.visible) {
      ranklist.refresh();
    }
  });
  // 教程视图：L 开头的讲义/视频课不进题目树，在这里单独列出（只列有视频的）
  const lessons = new LessonsProvider(getClient);
  problems.onLessonsChanged = (list) => {
    lessons.setLessons(list);
    void lessons.detect();
  };
  context.subscriptions.push(
    vscode.window.createTreeView('sevenfa4.problems', { treeDataProvider: problems }),
    vscode.window.createTreeView('sevenfa4.lessons', { treeDataProvider: lessons }),
    rankView,
  );

  const deps: CommandDeps = { context, session: sessionManager, workspace, problems, submissions, output, secrets };

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  // 点状态栏直接开面板，少记命令
  status.command = 'sevenfa4.hub';
  context.subscriptions.push(status);
  status.show();

  const seatStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 89);
  seatStatus.command = 'sevenfa4.leaveSeat';
  seatStatus.text = '$(hourglass) 离座';
  seatStatus.tooltip = '点击离座或返回座位（7FA4 站点的真实动作）';
  context.subscriptions.push(seatStatus);
  seatStatus.show();

  const updateStatus = async (): Promise<void> => {
    const client = sessionManager.current;
    if (client?.username) {
      status.text = `$(account) 7FA4 ${client.username}`;
      status.tooltip = `已登录 ${client.base}（点击查看状态）`;
      return;
    }
    const keys = await store.keys();
    let username: string | undefined;
    for (const key of keys) {
      const entry = await store.get(key);
      if (entry?.username) {
        username = entry.username;
        break;
      }
    }
    if (username) {
      status.text = `$(account) 7FA4 ${username}`;
      status.tooltip = '已保存的 7FA4 会话（点击校验）';
    } else if (keys.length) {
      status.text = '$(account) 7FA4 已保存会话';
      status.tooltip = '已导入 Cookie 会话（点击校验）';
    } else {
      status.text = '$(account) 7FA4 未登录';
      status.tooltip = '点击登录 7FA4';
    }
  };

  sessionManager.onChange(() => {
    void updateStatus();
    problems.refresh();
    submissions.refresh();
  });
  void updateStatus();

  const register = <A extends unknown[]>(id: string, handler: (...args: A) => unknown): void => {
    context.subscriptions.push(
      vscode.commands.registerCommand(id, (...args: unknown[]) => handler(...(args as A))),
    );
  };

  register('sevenfa4.login', () => cmdOpenHub(deps, output, 'login'));
  register('sevenfa4.loginWithCookie', () => cmdLoginWithCookie(deps));
  register('sevenfa4.logout', () => cmdLogout(deps));
  register('sevenfa4.whoami', () => cmdWhoami(deps));
  register('sevenfa4.statusClick', () => cmdOpenHub(deps, output));
  register('sevenfa4.searchProblem', () => cmdOpenHub(deps, output, 'search'));
  register('sevenfa4.openProblem', (ref?: unknown) => cmdOpenProblem(deps, ref));
  register('sevenfa4.pull', (ref?: unknown) => cmdPull(deps, ref));
  register('sevenfa4.statement', (ref?: unknown) => cmdStatement(deps, ref));
  register('sevenfa4.sendToCph', (ref?: unknown) => cmdSendToCph(deps, ref));
  register('sevenfa4.submit', (uri?: vscode.Uri) => cmdSubmit(deps, uri));
  register('sevenfa4.runSamples', (uri?: vscode.Uri) => cmdRunSamples(deps, uri));
  register('sevenfa4.runOneSample', (uri?: vscode.Uri, index?: unknown) => cmdRunOneSample(deps, uri, index));
  register('sevenfa4.sampleAction', (uri?: vscode.Uri, act?: unknown, index?: unknown) => cmdSampleAction(deps, uri, act, index));
  register('sevenfa4.editSample', (uri?: vscode.Uri, index?: unknown) => cmdEditSample(deps, uri, index));
  register('sevenfa4.stress', (uri?: vscode.Uri) => cmdStress(deps, uri));
  register('sevenfa4.refreshProblems', () => cmdRefreshProblems(deps));
  register('sevenfa4.refreshSubmissions', () => cmdRefreshSubmissions(deps));
  register('sevenfa4.refreshRanklist', () => ranklist.refresh());
  register('sevenfa4.switchRanklist', () => ranklist.toggleMode());
  register('sevenfa4.openUserPage', (uid?: unknown) => cmdOpenUserPage(deps, uid));
  register('sevenfa4.deleteProblem', (ref?: unknown) => cmdDeleteLocalProblem(deps, ref));
  register('sevenfa4.toggleHideDone', async () => {
    const config = vscode.workspace.getConfiguration('sevenfa4');
    const next = !problems.hidingDone;
    await config.update('hideDoneProblems', next, vscode.ConfigurationTarget.Global);
    problems.setHideDone(next);
    vscode.window.showInformationMessage(next ? '已隐藏「已通过 / 已跳过」的题目' : '已显示全部题目');
  });
  register('sevenfa4.console', () => cmdOpenConsole(deps, output));
  register('sevenfa4.actions', () => cmdOpenHub(deps, output));
  register('sevenfa4.hub', () => cmdOpenHub(deps, output));
  register('sevenfa4.loadMoreSubmissions', () => cmdLoadMoreSubmissions(deps));
  register('sevenfa4.openSubmission', (sid?: unknown) => cmdOpenSubmission(deps, sid));
  register('sevenfa4.openLesson', (meta?: unknown) => cmdOpenLesson(deps, meta));
  register('sevenfa4.editTemplate', () => cmdEditTemplate(deps));
  register('sevenfa4.openSettings', () => cmdOpenSettings());
  register('sevenfa4.help', () => cmdHelp(deps));
  register('sevenfa4.problemHelp', (ref?: unknown) => cmdProblemHelp(deps, ref));
  register('sevenfa4.notifications', () => cmdNotifications(deps));
  register('sevenfa4.http', () => cmdHttpRequest(deps));
  register('sevenfa4.compileArgs', () => cmdSetCompileArgs(deps));
  register('sevenfa4.feedback', () => cmdFeedback(deps));
  // 每个页面单独开成 VS Code 标签页
  register('sevenfa4.hubProblem', () => cmdOpenHub(deps, output, undefined, 'problem'));
  register('sevenfa4.hubSubmissions', () => cmdOpenHub(deps, output, 'filter', 'filter'));
  register('sevenfa4.hubSearch', () => cmdOpenHub(deps, output, 'search', 'search'));
  register('sevenfa4.hubAccount', () => cmdOpenHub(deps, output, undefined, 'account'));
  register('sevenfa4.hubCommands', () => cmdOpenHub(deps, output, undefined, 'more'));
  register('sevenfa4.planWeb', () => cmdPlanWeb(deps));
  register('sevenfa4.chatWeb', () => cmdChatWeb(deps));
  register('sevenfa4.reviewWeb', () => cmdReviewWeb(deps));
  register('sevenfa4.upload', (uri?: unknown) => cmdUpload(deps, uri));
  register('sevenfa4.filterSubmissions', () => cmdOpenHub(deps, output, 'filter'));
  register('sevenfa4.revealSubmissions', () => cmdRevealSubmissions(deps, output));
  register('sevenfa4.clearSubmissionFilter', () => cmdClearSubmissionFilter(deps));
  register('sevenfa4.onlyMySubmissions', () => cmdOpenHub(deps, output, 'filter'));
  register('sevenfa4.doctor', () => cmdDoctor(deps));
  register('sevenfa4.listProblems', () => cmdListProblems(deps));
  register('sevenfa4.templatePractice', () => cmdTemplatePractice(deps));
  register('sevenfa4.practiceTimer', () => cmdPracticeTimer());
  register('sevenfa4.previewMarkdown', (uri?: unknown) => cmdLivePreview(deps, uri as vscode.Uri | undefined));
  register('sevenfa4.leaveSeat', () => cmdLeaveSeat(deps));
  register('sevenfa4.skipProblem', (ref?: unknown) => cmdSkipProblem(deps, ref));
  register('sevenfa4.unskipProblems', () => cmdUnskipProblems(deps));
  register('sevenfa4.checkUpdate', () => cmdCheckUpdate(deps));
  register('sevenfa4.setXydCookie', () => cmdSetXydCookie(deps));
  register('sevenfa4.xydLogin', () => cmdXydLogin(deps));
  register('sevenfa4.xydPull', (url?: unknown) => cmdXydPull(deps, url));
  register('sevenfa4.setVjudgeCookie', () => cmdSetVjudgeCookie(deps));

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('sevenfa4')) {
        return;
      }
      output.appendLine('[配置] 已更新，重建会话');
      problems.setHideDone(Boolean(vscode.workspace.getConfiguration('sevenfa4').get('hideDoneProblems')));
      void sessionManager.persist()
        .catch(() => undefined)
        .then(() => {
          sessionManager.reset();
          problems.refresh();
          submissions.refresh();
        });
    }),
  );

  // 有保存的会话就顺手把练习列表拉下来（失败只写日志，不打扰）
  const keys = await store.keys();
  if (keys.length) {
    void problems.loadOnline();
    void submissions.reload();
  } else {
    output.appendLine(`[提示] 未登录。站点端口 ${settings().port}，可点状态栏或运行「7FA4: 登录」。`);
  }

  // 自动更新：窗口开着就每 30 秒复查一次 version.json（不管启动那一次是否被间隔设置跳过）；
  // sevenfa4.updateIntervalHours 只影响「启动 5 秒后要不要立刻查」，不影响 30 秒轮询。
  const updateMode = String(vscode.workspace.getConfiguration('sevenfa4').get('autoUpdate') || 'check');
  if (updateMode !== 'off') {
    const configured = vscode.workspace.getConfiguration('sevenfa4').get<number>('updateIntervalHours');
    const intervalHours = Math.max(0, Number(configured ?? 0));
    const lastChecked = Number(context.globalState.get<number>('sevenfa4.updateCheckedAt') || 0);
    const due = intervalHours === 0 || Date.now() - lastChecked >= intervalHours * 3600_000;
    const runCheck = (): void => {
      void checkForUpdate(
        { context, log: (line) => output.appendLine(line) },
        { silent: true, autoInstall: updateMode === 'install' },
      ).finally(() => {
        void context.globalState.update('sevenfa4.updateCheckedAt', Date.now());
      });
    };
    const disposables: vscode.Disposable[] = [];
    if (due) {
      output.appendLine(`[更新] 启动 5 秒后检查，之后每 30 秒复查一次（间隔设置 ${intervalHours} 小时只影响这次启动检查）`);
      const timer = setTimeout(runCheck, 5000);
      disposables.push({ dispose: () => clearTimeout(timer) });
    } else {
      const waitHours = ((intervalHours * 3600_000 - (Date.now() - lastChecked)) / 3600_000).toFixed(1);
      output.appendLine(`[更新] 启动检查按间隔跳过（还差 ${waitHours} 小时），但窗口开着仍每 30 秒复查`);
    }
    // 窗口一直开着时也要能收到新版本：每 30 秒静默复查（checkForUpdate 内部有并发保护）
    const periodic = setInterval(runCheck, AUTO_UPDATE_PERIOD_MS);
    disposables.push({ dispose: () => clearInterval(periodic) });
    context.subscriptions.push(...disposables);
  }
}

export async function deactivate(): Promise<void> {
  stopPracticeTimer();
  await session?.persist().catch(() => undefined);
  session = undefined;
}
