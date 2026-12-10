import * as vscode from 'vscode';
import { SecretLike } from './config';
import { connectSftpGo, SftpGoClient, sftpgoHosts } from './sftpgo';
import { resolveSftpGoAuth } from './uploadAuth';

const SCHEME = '7fa4sftp';

/**
 * 没有 rclone / WinFsp 时的退路：把 5308 上的 SFTPGo 挂成 `7fa4sftp:/`
 * 这种虚拟工作区文件夹（VS Code 原生文件系统 Provider，不依赖任何外部程序）。
 */
class SftpVirtualFileSystemProvider implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;
  private client?: Promise<SftpGoClient>;

  constructor(private readonly secrets: SecretLike) {}

  private async connect(): Promise<SftpGoClient> {
    if (!this.client) {
      this.client = (async () => {
        const auth = await resolveSftpGoAuth(this.secrets, undefined, {
          interactive: true,
          promptTitle: 'SFTP 虚拟文件系统',
        });
        const { client } = await connectSftpGo(sftpgoHosts(auth.host), auth.port, auth.user, auth.password);
        return client;
      })();
      this.client.catch(() => { this.client = undefined; });
    }
    return this.client;
  }

  private remotePath(uri: vscode.Uri): string {
    return uri.path || '/';
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const remote = this.remotePath(uri);
    if (remote === '/') {
      return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
    }
    const slash = remote.lastIndexOf('/');
    const parent = slash <= 0 ? '/' : remote.slice(0, slash);
    const name = remote.slice(slash + 1);
    const entries = await (await this.connect()).list(parent);
    const hit = entries.find((item) => item.name === name);
    if (!hit) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return {
      type: hit.isDirectory ? vscode.FileType.Directory : vscode.FileType.File,
      ctime: 0,
      mtime: hit.mtime,
      size: hit.size,
    };
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const entries = await (await this.connect()).list(this.remotePath(uri));
    return entries.map((item) => [item.name, item.isDirectory ? vscode.FileType.Directory : vscode.FileType.File]);
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return (await (await this.connect()).download(this.remotePath(uri)));
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    const remote = this.remotePath(uri);
    if (!options.create && !options.overwrite) {
      throw vscode.FileSystemError.NoPermissions(uri);
    }
    await (await this.connect()).upload(remote, Buffer.from(content));
    this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    await (await this.connect()).createDirectory(this.remotePath(uri));
    this.emitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    await (await this.connect()).remove(this.remotePath(uri));
    this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    await (await this.connect()).rename(this.remotePath(oldUri), this.remotePath(newUri));
    this.emitter.fire([
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
    ]);
  }

  watch(_uri: vscode.Uri, _options: { recursive: boolean; excludes: string[] }): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }
}

/** 注册虚拟文件系统 Provider（只注册、不挂载，资源管理器里不会多出东西）。 */
export function registerSftpVirtualFileSystem(context: vscode.ExtensionContext, secrets: SecretLike): void {
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(SCHEME, new SftpVirtualFileSystemProvider(secrets), {
      isCaseSensitive: true,
      isReadonly: false,
    }),
  );
}

/** 把远端路径挂成一个工作区文件夹（重复挂载会跳过）。 */
export async function mountVirtualFolder(
  log: (line: string) => void,
  remotePath: string,
): Promise<boolean> {
  const mountPath = remotePath.startsWith('/') ? remotePath : `/${remotePath || ''}`;
  const uri = vscode.Uri.parse(`${SCHEME}:${mountPath || '/'}`);
  const folders = vscode.workspace.workspaceFolders || [];
  if (folders.some((folder) => folder.uri.toString() === uri.toString())) {
    log(`[SFTP] 虚拟文件夹已挂载：${mountPath}`);
    return true;
  }
  const ok = vscode.workspace.updateWorkspaceFolders(folders.length, 0, {
    uri,
    name: '7FA4 SFTP',
  });
  if (!ok) {
    log('[SFTP] 无法添加工作区文件夹（可能没有写权限或当前是只读工作区）');
    return false;
  }
  log(`[SFTP] 已用内置虚拟文件系统挂载 ${mountPath}（不依赖 rclone）`);
  return true;
}
