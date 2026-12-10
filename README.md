# 7FA4 OJ（VS Code 插件）

把 `7fa4_terminal.py`（命令行客户端）的主要功能搬进 VS Code：登录、看题、拉题面、本地跑样例、对拍、提交并跟进评测。
所有网络请求都在扩展内直接用 Node 的 `https` 完成，不依赖 Python，也不需要 `requests`。

仓库：<https://github.com/Leo-hele/7fa4-extension> · 问题反馈：<https://github.com/Leo-hele/7fa4-extension/issues>

从源码构建：

```bash
npm install
npm run compile
node tools/make-vsix.js      # 产出 7fa4-extensions.vsix
```

也可以在 VS Code 里「扩展 → … → 从 VSIX 安装」，或 `code --install-extension 7fa4-extensions.vsix`。

## 功能对照

| CLI 命令 | 插件里的入口 |
| --- | --- |
| `login` / `login --cookie` | 命令「7FA4: 登录」/「7FA4: 用浏览器 Cookie 登录」；也点状态栏 |
| `logout` / `whoami` | 命令「7FA4: 退出登录」/「7FA4: 查看登录状态」 |
| `list [章节]` | 侧边栏「7FA4 → 题目」（按章节分组，刷新按钮加载 `/problems/exercises`）+ 命令「7FA4: 列出题目」：支持 `6.1.1` 这种章节号和 `/problems/tag/…` 任意列表页 |
| —（新增） | 题目树/列表显示站点状态：题号（`TR.12.9.1`）、评价（S / A+ / 已跳过 …）、评测状态（AC / WA …）、截止时间 |
| —（新增） | 「跳过此题」= 站点真实动作 `GET /problem/<id>/skip`；另有本地隐藏（不影响站点）可单独管理 |
| —（新增） | 启动时自动检查更新（5308 上的 `version.json`），命令「7FA4: 检查更新」可手动触发 |
| —（新增） | 命令「7FA4: 使用说明」在题面面板里打开本 README（带公式渲染，显示加载进度） |
| —（新增） | 命令「7FA4: 题解 / 帮助」读取题目页里的「题解 / 题解视频」等站点提示，确认后在面板里渲染（站点会记录查看时间） |
| 题号/关键字搜题 | 命令「7FA4: 按题号/关键字搜题」或视图标题栏的搜索按钮；关键词返回全部匹配项的 QuickPick（可继续输入过滤），再选题面/拉取 |
| `pull <题>` | 题目节点右键/内联按钮，或命令「7FA4: 拉取题目」 |
| `statement <题>` | 命令「7FA4: 查看题面」，或在题目上点一下（本地有代码时直接打开代码） |
| `submit <题>` | 命令「7FA4: 提交当前代码」、编辑器标题栏/右键菜单 |
| `run <题>` | 命令「7FA4: 编译并跑样例」、编辑器右键菜单 |
| `stress <题>` | 命令「7FA4: 对拍（正解 vs 暴力）」、编辑器右键菜单 |
| `submissions` / `submission` | 侧边栏「提交记录」；点条目可看代码、在浏览器打开、作废、删除 |
| `template` | 命令「7FA4: 打开/设置代码模板」 |
| `help` 之类的环境问题 | 命令「7FA4: 环境自检」 |
| `config` | 命令「7FA4: 打开设置」，或设置里搜索 `sevenfa4` |
| 外站题题面 | 拉题时若 `vj_cookie` 有效，题面自动从 vjudge 取 |
| 外站题提交 | 走 7FA4 代理（`sevenfa4.vjudgeSubmitVia = 7fa4`），需要时会弹出验证码图片 |
| `sftp put` / `upload.py` 的 SFTP 部分 | 命令「7FA4: 上传文件到 5308（SFTPGo）」：把当前文件/任选文件传到 `/share/...`，上传后可一键打开网页端 |
| `submissions --problem/--submitter/--status/--language/--min-score/--max-score` | 提交记录视图标题栏的「筛选」「只看我的」「清除筛选」 |

原 CLI 里偏终端交互的功能没有做原生界面：`sftp` 的 ls/get/cd 等（上传已支持）、`plan`、`review`、`friends`/`chat`、`contest`、`progress`、`article`、`prints`、`paper`、`export`（题面 PNG）、`update` 自更新、`task`/`tasks`、直连 vjudge 提交并在 AC 后同步（`push`）。

这些可以在插件里用命令「7FA4: 运行 CLI 命令」直接调用原脚本（在终端里执行 `python 7fa4_terminal.py <参数>`），
第一次会要求选择 `7fa4_terminal.py` 的位置（记在 `sevenfa4.cliPath`）。

## 安装

需要 Node.js 18+、**VS Code 1.57+**（学校机房那种老版本也能装），本地评测还需要 `g++`（Windows 装 MinGW-w64，Linux 装 `build-essential`）。

```bash
npm install        # 只装 TypeScript 类型依赖，运行时零依赖
npm run compile    # 生成 out/
```

两种安装方式：

1. **调试运行**：用 VS Code 打开本目录，按 `F5`（已带 `.vscode/launch.json`）。
2. **打包安装**：

```bash
npm run compile
npm run vsix          # 内置打包脚本，离线可用，生成 7fa4-extensions.vsix
code --install-extension 7fa4-extensions.vsix
```

`npm run vsix` 走 `tools/make-vsix.js`（手写 OPC/zip，不依赖 vsce）。能联网时也可以用官方的
`npx @vscode/vsce package --no-dependencies`。

3. **一键打包 + 上传**（编译 → 打包 → 传到 5308 → sha256 回读校验）：

```bash
npm run deploy                     # → /share/7fa4-extensions.vsix
npm run deploy -- --backup         # 先把旧文件存成 /share/7fa4-extensions.vsix.bak
npm run deploy -- --install        # 上传后顺便 code --install-extension
npm run deploy -- --dry-run        # 只编译+打包，不上传
npm run deploy -- --remote=/share/x.vsix --no-build
```

凭据优先级：命令行 `--user/--password` > 环境变量 `SFTPGO_USER/SFTPGO_PASSWORD`（也认 `SFTP_*`）>
原 CLI 的 `config.json`（`sftp_user/sftp_password`）> 交互输入。脚本退出码非 0 表示失败，可用于 CI。

## 使用

1. 用 VS Code 打开一个**文件夹**（题目会落在该文件夹的 `problems/` 下；没开文件夹时落到扩展的全局存储目录）。
2. 点状态栏「7FA4 未登录」→ 输入学号密码。站点会在 `jx.7fa4.cn`（公网）与 `in.7fa4.cn`（校内）之间自动探测。
   如果站点有验证码/风控，用「用浏览器 Cookie 登录」：浏览器 F12 复制 `login=...; connect.sid=...`，或站点右上角「下载当前凭证」的 YAML。
3. 侧边栏 `7FA4` → 题目 → 刷新；也可直接搜题号（`6.4.6.1`、`Q6.4.6.1`）或标题关键字。
4. 在题目上点拉取：生成

```
problems/72874_题目名/
├── statement.md      # 题面（默认取渲染后的 HTML，图片下载到 images/）
├── samples/          # sample1.in / sample1.out（含站点压缩包里的样例）
├── 72874_题目名.cpp  # 由模板生成（文件 IO 题会自动填 freopen）
├── images/
└── meta.json         # 题目元信息、语言列表、IO 方式
```

5. 写代码 → 右键「编译并跑样例」→「提交当前代码」。提交后会跟进评测并在通知里给出结果，同时刷新提交记录。
6. 对拍：题目目录里放 `brute.cpp`（或 `baoli`/`bf`/`暴力`）和 `gen.cpp`（或 `maker`/`rand`，读 `argv[1]` 当种子、数据打到 stdout），执行「对拍」。不一致时用例存到 `stress/failN/`（`1.in`/`sol.out`/`brute.out`/`note.txt`）。

## 兼容 1.57（学校机房）

`engines.vscode` 是 `^1.57.0`，代码只用了 1.57 就有的 API：

- 会话用 `context.secrets`（1.53+）、目录用 `context.globalStorageUri`（1.48+）、`Uri.joinPath`（1.45+）、`ThemeIcon`（1.37+）
- 1.57 没有「声明命令自动激活」，所以 `activationEvents` 里逐个写了 `onCommand:sevenfa4.*`
- 编译目标降到 `ES2020`（1.57 的 Electron 12 / Node 14 只到 ES2020），Webview 里也没用 `color-mix` 之类的新 CSS

想复查兼容性，可以拿 1.57 的类型定义强制编译一遍：

```bash
mkdir -p .tmp-types/vscode
curl -sL https://registry.npmmirror.com/@types/vscode/-/vscode-1.57.1.tgz | tar -xz -C .tmp-types
npm run check:1.57        # tsc -p tsconfig.check.json，把 vscode 模块指向 1.57 的 index.d.ts
```

在 1.57 上安装：扩展视图右上角 `…` → **Install from VSIX**，或 `code --install-extension 7fa4-extensions.vsix`（1.57 的 CLI 同样支持 `--install-extension`）。

### Linux 机房补充

| 事项 | 说明 |
| --- | --- |
| 本地评测 | 需要 `g++`：Debian/Ubuntu `sudo apt install build-essential`，Fedora `sudo dnf install gcc-c++` |
| 密钥存储 | 1.57 的 SecretStorage 依赖 keytar + libsecret。没有 keyring 时会报错，扩展**自动降级到 `globalState`（明文）**并在输出面板提示；想恢复加密装 `libsecret-1-0` + `gnome-keyring` 即可 |
| CLI 配置路径 | 读 `$XDG_CONFIG_HOME/7fa4_terminal/config.json`（默认 `~/.config/7fa4_terminal/config.json`），和 `upload.py` 一致 |
| 原 CLI 桥 | 「运行 CLI 命令」用 `python3`（Windows 用 `python`） |
| 上传 5308 | 纯 HTTPS，不需要 ssh/paramiko/libsecret |
| 排查 | 先跑命令「7FA4: 环境自检」，一次打印 编译器 / Python / 站点 / 密钥存储 / 上传服务 五项状态 |

## 自动更新设计

更新源是本机静态服务 `http://localhost:9080`（它把 5308 的 `/share` 直接代理出来，所以 `npm run deploy` 传完就能被读到；换地址改 `sevenfa4.updateUrl`）。

发布端（`npm run deploy`）在 vsix 同目录写一份 `version.json`。它是**「产品名 → 构建信息」的字典**，多个产品可以共用同一个文件，各自只改自己那一段：

```json
{
  "7fa4-extensions": {
    "version": "1.3.1",
    "builtAt": "2026-11-20T05:30:00.000Z",
    "file": "7fa4-extensions.vsix",
    "size": 462057,
    "sha256": "1f78e165…"
  },
  "7fa4-terminal": {
    "version": "2.4.0",
    "builtAt": "2026-11-19T12:00:00.000Z",
    "file": "7fa4_terminal.py",
    "size": 225340,
    "sha256": "…"
  }
}
```

`npm run deploy` 会先下载远端这份字典、只覆盖 `7fa4-extensions` 这一项再传回去（没有字典就新建，遇到旧的扁平格式会自动迁移）；别的产品可以用 `--product <名字>` 写自己的条目。插件读取时按 `PRODUCT_ID = 7fa4-extensions` 取，取不到会退回到旧的扁平格式。

流程：

1. 启动 5 秒后（`sevenfa4.autoUpdate = check|install`）或手动执行「7FA4: 检查更新」
2. `GET ${updateUrl}/version.json`（默认 `http://localhost:9080/version.json`，纯 HTTP，不需要凭据）
3. 与 `context.extension.packageJSON.version` 做语义化比较（`1.2.0` > `1.2.0-beta`）
4. 有新版本：`check` 模式弹通知「安装更新 / 稍后」；`install` 模式不问直接装
5. `GET ${updateUrl}/<file>` 下载 vsix → `sha256` 校验 → 写入临时目录
6. 安装：先试 `workbench.extensions.installExtension`，失败退回 `code --install-extension <file> --force`
7. 完成后提示「重新加载窗口」

边界处理：

- 9080 没开 / 没有 `version.json` / 返回不是 JSON：只写输出面板日志，不弹错误（静默模式）
- 校验不一致：中止安装，弹错
- 回滚：`npm run deploy -- --backup` 会保留 `<vsix>.bak`，装回旧文件即可；或改小 `version.json` 里的版本号再发一次

## 设置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `sevenfa4.host` | `auto` | `auto` / `jx` / `in` |
| `sevenfa4.port` | `8888` | 站点端口 |
| `sevenfa4.language` | `cpp17` | 默认提交语言 |
| `sevenfa4.template` | 空 | 模板路径（相对工作区），留空用内置模板 |
| `sevenfa4.problemDir` | `problems` | 题目根目录 |
| `sevenfa4.compiler` | `g++` | 编译器命令 |
| `sevenfa4.std` | `c++17` | 编译 `-std` |
| `sevenfa4.timeLimit` | `5` | 本地单次运行限时（秒） |
| `sevenfa4.stressTimes` | `200` | 对拍默认轮数 |
| `sevenfa4.vjudgeCookie` | 空 | 拉外站题题面用的 vjudge `JSESSIONID` |
| `sevenfa4.vjudgeSubmitVia` | `7fa4` | 外站题提交方式：`7fa4` 代理，或 `none` 只给链接 |
| `sevenfa4.autoRefreshSubmissions` | `true` | 提交后跟进评测 |
| `sevenfa4.cliPath` | 空 | 原 `7fa4_terminal.py` 路径，供「运行 CLI 命令」使用 |
| `sevenfa4.sftpgoHost` | 空 | 5308 上传服务主机，留空跟随当前站点 |
| `sevenfa4.sftpgoPort` | `5308` | SFTPGo Web 端口（SFTP 是 `5307`，扩展不用它） |
| `sevenfa4.sftpgoUser` | 空 | SFTPGo 用户名，留空读原 CLI `config.json` 的 `sftp_user` |
| `sevenfa4.uploadDir` | `/share` | 上传默认目录 |
| `sevenfa4.sftpAutoMount` | `true` | 窗口打开时自动挂载 SFTP（后台 rclone mount，装不上就退回内置虚拟文件夹） |
| `sevenfa4.sftpMountMode` | `auto` | `auto` 有 rclone 用 rclone、没有就同步成真实文件；也可强制 `rclone` / `mirror` / `virtual` |
| `sevenfa4.sftpMirrorMaxFileMB` | `8` | 同步真实文件时单文件大小上限 |
| `sevenfa4.sftpMirrorMaxTotalMB` | `128` | 同步真实文件时的总量上限 |
| `sevenfa4.sftpMirrorIntervalMinutes` | `30` | 自动同步的最小间隔（分钟），手动同步不受限制 |
| `sevenfa4.sftpMountDir` | `sftp` | 挂载点：相对路径按第一个工作区解析，绝对路径原样用 |
| `sevenfa4.sftpMountPath` | `/` | 挂载的远端路径，`/` = SFTP 用户根目录，`/share` = 网站文档根 |
| `sevenfa4.rclonePath` | 空 | rclone 可执行文件，留空用 PATH 里的；Windows 还需装 WinFsp |
| `sevenfa4.autoUpdate` | `check` | `off` 不检查；`check` 发现新版本询问；`install` 直接安装 |
| `sevenfa4.updateUrl` | `http://localhost:9080` | 更新源（要能取到 `version.json` 和 vsix） |

模板占位符：`{{id}} {{no}} {{title}} {{short}} {{url}} {{time}} {{memory}} {{type}} {{judge}} {{date}} {{infile}} {{outfile}} {{io_mode}} {{freopen}}`。

内置模板会生成带题号/时限的文件头：

```cpp
// Q6.4.6.1. 超级钢琴
// 时间限制 1s · 内存限制 256MB
// https://jx.7fa4.cn:8888/problem/71354
```

只给题目 ID 拉题时，扩展会用站内搜索反查出题号；时限/内存取自题目页，同时写进 `meta.json`，树视图的悬浮提示和描述里也能看到。

## 实现说明

- 会话（Cookie）存在 VS Code SecretStorage 里，按 `host:port` 分开；请求结束后自动回写。
- 密码按站点规则做 `md5(密码 + "syzoj2_xxx")` 后 POST `/api/login`，成功后把返回的 `session_id` 写进 `login` Cookie。
- 题面默认取渲染后的 HTML 再转 markdown（MathJax 只保留 `<title>` 里的 TeX），失败才退回 `/problem/<id>/markdown/html` 源码。
- 公式用**内置 KaTeX**（`resources/katex`，随插件打包，离线可用）在 Webview 里二次渲染，支持 `$...$`、`$$...$$`、`\(...\)`、`\[...\]`；代码块/行内代码里的 `$` 不会被误当成公式，`$5 和 $10` 这类价格也不会被吞。
- 输入输出方式从**题目页标签**（`输入文件：balance.in` / `输出文件：balance.out`）和题面文本里识别，外站题也会抓页面，`run`/`stress` 会自动在临时目录里用文件 IO 跑。
- 外站题只要在内站登记了语言列表和 `/problem/<id>/submit`，就直接走本站提交（如 `79539`），不再绕 vjudge 代理。
- `foreign` 不只有 `vjudge#…`，还有信友队 `xyd#…`、本站 `7fa4#…`；只有 vjudge 那类才拉 vjudge 题面/拼 vjudge 链接。信友队是独立站点，7FA4 上没有它的登录态，Cookie 通过「7FA4: 保存信友队 Cookie」单独存到 SecretStorage，不会误用本站登录态或 vjudge 代理；本站 `7fa4#…` 指针直接用本站数据，并写一份 `foreign.txt` 说明来源。
- 评测方式是 Special Judge 时写进 `meta.json` 的 `spj`：`run` 的逐行对比会标注“仅供参考”，`stress` 会优先用题目目录里的判定器（自动找 `checker` / `spj` / `judge` / `chk` 命名的 cpp，可在 `meta.json` 用 `checker` 指定），testlib 约定退出码 0 = 通过。
- 提交按 `/problem/<id>` 页面里的 `submit_action` 与语言列表走，302 的 `Location` 用来定位 `/submission/<id>`；拿不到时用 `/submissions?submitter=` 找最新一条。
- 评测状态取自 `/submissions/?id=<id>` 页面内嵌的 `itemList`；代码取自 `/submission/<id>` 里的 `unformattedCode`。
- 上传走 5308 的 SFTPGo Web 端：`GET /web/client/login` 取 `_form_token` 和 `jwt`，表单登录成功后从 `/web/client/files` 页面取 `X-CSRF-TOKEN`，再 `POST /web/client/file?path=...&mkdir_parents=true` 发原始字节。账号默认读原 CLI 的 `config.json`（`sftp_user` / `sftp_password`），密码存在 VS Code SecretStorage。
- 题解入口来自题面页的 `<h2>` 里的 `hint_id`，内容走 `GET /problem-hint/<id>`；查看前会弹确认，因为站点会记录并影响评级
- 产品页介绍写在 `product.json`，发布时合并进 `version.json` 的 `7fa4-extensions` 项，站点 `/products/7fa4-extensions/` 自动渲染
- 提交筛选直接映射 `/submissions` 的 `problem_id` / `submitter` / `status` / `language` / `min_score` / `max_score` 参数，并保存到工作区状态里。
- 题目状态来自练习列表整行：评价列图标按站点 `rankIcon/rankColor` 映射（紫咖啡 = 已跳过），状态列 `span.status.accepted` 映射成 AC；题号在独立的 `<b>` 单元格里，不在链接文字里。
- 「跳过此题」用站点原生的 `GET /problem/<id>/skip`（POST 会 404）；「离座」用 `POST /leave_seat/add` + `GET /leave_seat/end?id=&password=md5(密码+salt)`，结束要输密码是站点要求。

## 目录结构

```
src/extension.ts      激活、命令注册、状态栏、树视图
src/commands.ts       登录、拉题、提交、跑样例、对拍、提交详情
src/api.ts            7FA4 接口封装 + 外站题（vjudge）题面
src/http.ts           极简 HTTP 客户端（Cookie 罐、multipart、重定向）
src/statement.ts      题面 HTML→markdown、样例、文件 IO 识别、模板
src/local.ts          题目目录、meta.json、编译与运行
src/views.ts          题目树、提交记录树
src/statementPanel.ts 题面 Webview
src/sftpgo.ts         5308 上传服务（SFTPGo WebClient）
src/uploadAuth.ts     5308 账号解析（settings / CLI config / SecretStorage）
src/update.ts         自动更新（version.json + 下载安装）
tools/make-vsix.js    离线打包 VSIX（npm run vsix）
tools/publish.js      一键编译+打包+上传+校验（npm run deploy）
src/config.ts         设置、会话存储、Cookie 解析
src/zip.ts            样例压缩包解压（stored/deflate）
```
