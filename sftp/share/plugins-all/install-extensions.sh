#!/usr/bin/env sh
# VS Code 扩展一键安装（Linux / macOS）
# 用法：把本脚本和要装的 .vsix 放在同一目录，然后
#   sh install-extensions.sh          （或在文件管理器里勾选「允许作为程序执行」后双击）
# 需要先装好 VS Code 并能找到 code 命令；找不到时可用 CODE=/path/to/code sh install-extensions.sh

set -e
cd "$(dirname "$0")"
CODE="${CODE:-code}"

if ! command -v "$CODE" >/dev/null 2>&1; then
  echo "[错误] 找不到 $CODE 命令。"
  echo "       先安装 VS Code，或指定路径：CODE=/usr/share/code/bin/code sh install-extensions.sh"
  echo "       也可以手动装：VS Code → 扩展 → ... → 从 VSIX 安装"
  exit 1
fi

found=0
for file in *.vsix; do
  [ -e "$file" ] || continue
  found=1
  echo "安装 $file ..."
  "$CODE" --install-extension "$file" --force || echo "  [跳过] $file 安装失败"
done

if [ "$found" = "0" ]; then
  echo "当前目录没有 .vsix 文件。"
  exit 1
fi

echo "==== 完成，重开 VS Code 生效。===="
echo "浏览器扩展（Asterveil-*.zip）解压后在 chrome://extensions 里「加载已解压的扩展程序」。"
