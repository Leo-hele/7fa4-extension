#!/usr/bin/env node
// 一键发布：编译 → 打包 VSIX → 上传到 5308（SFTPGo Web）→ 回读校验
//
// 用法：
//   node tools/publish.js                  # 默认传到 /share/7fa4-extensions.vsix
//   npm run deploy                         # 同上
//   node tools/publish.js --dry-run        # 只编译+打包，不上传
//   node tools/publish.js --no-build       # 直接用现有 out/ 打包
//   node tools/publish.js --remote=/share/x.vsix
//   node tools/publish.js --backup         # 上传前把旧文件存成 <remote>.bak
//   node tools/publish.js --install        # 上传后顺便 code --install-extension
//
// 凭据优先级：命令行 > 环境变量（SFTPGO_* / SFTP_*）> 原 CLI 的 config.json（sftp_*）> 交互输入。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { buildVsix } = require('./make-vsix');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const DEFAULTS = {
  host: 'jx.7fa4.cn',
  port: 5308,
  remote: '/share/7fa4-extensions.vsix',
  file: path.join(ROOT, '7fa4-extensions.vsix'),
};

function usage() {
  console.log(`用法: node tools/publish.js [选项]

  --host <host>        SFTPGo 主机（默认跟随 config.json 的 sftp_host 或 jx.7fa4.cn）
  --port <port>        SFTPGo Web 端口（默认 5308）
  --user <user>        用户名（默认 config.json 的 sftp_user）
  --password <pass>    密码（默认 config.json 的 sftp_password，或用环境变量 SFTPGO_PASSWORD）
  --remote <path>      远程路径（默认 ${DEFAULTS.remote}）
  --file <path>        要上传的本地文件（默认打包出来的 vsix）
  --config <path>      CLI 配置文件（默认 %APPDATA%\\\\7fa4_terminal\\\\config.json）
  --no-build           跳过 tsc 编译
  --dry-run            只编译+打包，不上传
  --backup             上传前把旧文件备份成 <remote>.bak
  --product <name>     version.json 里的产品名（默认 7fa4-extensions，可与其他产品共用一份字典）
  --no-version         不更新同目录的 version.json（插件自动更新用）
  --install            上传成功后执行 code --install-extension
  --help               显示帮助`);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const key = (eq >= 0 ? token.slice(2, eq) : token.slice(2)).replace(/-/g, '_');
    if (eq >= 0) {
      args[key] = token.slice(eq + 1);
    } else if (['no_build', 'dry_run', 'backup', 'install', 'help', 'no_version'].includes(key)) {
      args[key] = true;
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}

function cliConfigPath(args) {
  if (args.config) {
    return path.resolve(args.config);
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || process.env.LOCALAPPDATA || '', '7fa4_terminal', 'config.json');
  }
  if (process.platform === 'darwin') {
    return path.join(process.env.HOME || '', 'Library', 'Application Support', '7fa4_terminal', 'config.json');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), '7fa4_terminal', 'config.json');
}

function readConfig(args) {
  const file = cliConfigPath(args);
  try {
    return { file, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    return { file, data: {} };
  }
}

function askPassword(prompt) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('非交互环境，请用 --password 或环境变量 SFTPGO_PASSWORD 提供密码'));
      return;
    }
    const stdin = process.stdin;
    let value = '';
    process.stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function step(index, total, message) {
  console.log(`[${index}/${total}] ${message}`);
}

function compile() {
  let tsc;
  try {
    tsc = require.resolve('typescript/bin/tsc', { paths: [ROOT] });
  } catch {
    throw new Error('找不到 typescript，请先 npm install');
  }
  const result = spawnSync(process.execPath, [tsc, '-p', ROOT], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) {
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
    throw new Error(`tsc 编译失败：\n${output}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return 0;
  }

  const cfg = readConfig(args);
  const host = String(args.host || process.env.SFTPGO_HOST || process.env.SFTP_HOST || cfg.data.sftp_host || DEFAULTS.host);
  const port = Number(args.port || process.env.SFTPGO_PORT || 5308);
  const user = String(args.user || process.env.SFTPGO_USER || process.env.SFTP_USER || cfg.data.sftp_user || '');
  const remote = String(args.remote || process.env.SFTPGO_REMOTE || DEFAULTS.remote);
  const dryRun = Boolean(args.dry_run);
  const total = dryRun ? 2 : 4;

  if (!dryRun) {
    step(1, total, `编译 TypeScript（${path.relative(process.cwd(), ROOT) || '.'}）…`);
    compile();
  }

  step(dryRun ? 1 : 2, total, '打包 VSIX…');
  const vsix = buildVsix({ root: ROOT, out: DEFAULTS.file });
  console.log(`      ${path.basename(vsix.file)}  ${(vsix.size / 1024).toFixed(1)} KB  ${vsix.entries.length} 个文件`);

  const local = args.file ? path.resolve(args.file) : vsix.file;
  if (!fs.existsSync(local)) {
    throw new Error(`本地文件不存在：${local}`);
  }
  const data = fs.readFileSync(local);
  const digest = crypto.createHash('sha256').update(data).digest('hex');

  if (dryRun) {
    console.log(`[完成] dry-run：未上传（sha256 ${digest.slice(0, 12)}…）`);
    return 0;
  }

  let SftpGoClient;
  try {
    SftpGoClient = require(path.join(ROOT, 'out', 'sftpgo.js')).SftpGoClient;
  } catch {
    throw new Error('out/sftpgo.js 不存在，先跑 npm run compile');
  }
  if (!user) {
    throw new Error('缺少用户名：用 --user，或在 config.json 里配 sftp_user');
  }
  let password = String(args.password || process.env.SFTPGO_PASSWORD || process.env.SFTP_PASSWORD || cfg.data.sftp_password || '');
  if (!password) {
    password = await askPassword(`${user}@${host}:${port} 的密码: `);
  }
  if (!password) {
    throw new Error('缺少密码');
  }

  step(3, total, `登录 ${host}:${port}…`);
  const client = new SftpGoClient(host, port);
  try {
    await client.login(user, password);

    if (args.backup) {
      try {
        const old = await client.download(remote);
        await client.upload(`${remote}.bak`, old);
        console.log(`      [backup] ${remote} -> ${remote}.bak（${old.length} B）`);
      } catch {
        console.log('      [backup] 远端还没有旧文件，跳过');
      }
    }

    step(4, total, `上传 ${(data.length / 1024).toFixed(1)} KB -> ${remote}`);
    const result = await client.upload(remote, data);
    console.log(`      ${result.status} ${result.message}`);

    const back = await client.download(remote);
    const remoteDigest = crypto.createHash('sha256').update(back).digest('hex');
    if (remoteDigest !== digest) {
      throw new Error(`校验失败：远端 ${back.length}B / 本地 ${data.length}B`);
    }
    console.log(`[校验] sha256 一致 ${digest.slice(0, 16)}…（${back.length} B）`);

    if (!args.no_version) {
      // version.json 是「产品名 → 构建信息」的字典，多个产品共用一个文件
      const product = String(args.product || '7fa4-extensions');
      const versionRemote = `${path.posix.dirname(remote)}/version.json`;
      let registry = {};
      try {
        const existing = JSON.parse((await client.download(versionRemote)).toString('utf8'));
        if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
          // 兼容旧的扁平格式：直接把整个对象迁移到当前产品名下
          registry = existing.version && !existing[product] ? { [product]: { ...existing } } : existing;
        }
      } catch {
        registry = {};
      }
      let intro = {};
      try {
        intro = JSON.parse(fs.readFileSync(path.join(ROOT, 'product.json'), 'utf8'));
      } catch {
        // 没有 product.json 时只写构建信息，产品页仍可用（只是没介绍）
      }
      registry[product] = {
        ...intro,
        version: pkg.version,
        builtAt: new Date().toISOString(),
        file: path.posix.basename(remote),
        size: data.length,
        sha256: digest,
      };
      await client.upload(versionRemote, Buffer.from(JSON.stringify(registry, null, 2) + '\n', 'utf8'));
      console.log(`[版本] ${versionRemote} -> ${product} ${pkg.version}（共 ${Object.keys(registry).length} 个产品）`);
    }
    console.log(`[完成] ${client.webUrl(remote)}`);
  } finally {
    client.dispose();
  }

  if (args.install) {
    console.log('[安装] code --install-extension …');
    const installed = spawnSync('code', ['--install-extension', local, '--force'], { encoding: 'utf8', shell: process.platform === 'win32' });
    const output = `${installed.stdout || ''}${installed.stderr || ''}`.trim();
    console.log(`      ${output.split('\n').filter((line) => /install|Error/i.test(line)).join(' ') || output.slice(0, 200)}`);
    if (installed.status !== 0) {
      console.log('[安装] 失败：code CLI 不在 PATH 上？');
    }
  }
  return 0;
}

main()
  .then((code) => process.exit(code || 0))
  .catch((error) => {
    console.error(`[错误] ${error.message}`);
    process.exit(1);
  });
