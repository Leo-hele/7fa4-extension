import * as vscode from 'vscode';
import { readCliConfig, SecretLike, settings } from './config';

export interface SftpGoAuth {
  host: string;
  port: number;
  user: string;
  password: string;
}

export const sftpgoSecretKey = (host: string, port: number, user: string): string =>
  `sevenfa4.sftpgo:${host}:${port}:${user}`;

/**
 * 5308 的账号密码：settings > 原 CLI config.json（sftp_*）> SecretStorage > 输入框。
 * `interactive: false` 时缺凭据就抛错（自动更新用，不弹窗打扰）。
 */
export async function resolveSftpGoAuth(
  secrets: SecretLike,
  sessionHost: string | undefined,
  options: { interactive: boolean; promptTitle?: string } = { interactive: true },
): Promise<SftpGoAuth> {
  const cfg = settings();
  const cli = readCliConfig();
  const host = cfg.sftpgoHost || sessionHost || cli.sftp_host || 'jx.7fa4.cn';
  const port = cfg.sftpgoPort || 5308;
  const title = options.promptTitle || `${host}:${port}`;

  let user = cfg.sftpgoUser || cli.sftp_user || '';
  if (!user && options.interactive) {
    user = (await vscode.window.showInputBox({
      prompt: `SFTPGo（${title}）用户名`,
      ignoreFocusOut: true,
    })) || '';
    if (user) {
      // 记下来，下次挂载 / 上传不要再问一遍
      await vscode.workspace.getConfiguration('sevenfa4')
        .update('sftpgoUser', user, vscode.ConfigurationTarget.Global);
    }
  }
  if (!user) {
    throw new Error('没有 SFTPGo 用户名（可在设置里填 sevenfa4.sftpgoUser，或原 CLI 的 config.json 里配 sftp_user）');
  }

  let password = await secrets.get(sftpgoSecretKey(host, port, user));
  if (!password && cli.sftp_password && (cli.sftp_user || '') === user) {
    password = cli.sftp_password;
  }
  if (!password && options.interactive) {
    password = await vscode.window.showInputBox({
      prompt: `${user}@${title} 的密码`,
      password: true,
      ignoreFocusOut: true,
    });
    if (password) {
      // 密码存 SecretStorage（Linux 无 keyring 时自动降级），避免每次挂载都重新输入
      await secrets.store(sftpgoSecretKey(host, port, user), password);
    }
  }
  if (!password) {
    throw new Error('没有 SFTPGo 密码');
  }
  return { host, port, user, password };
}
