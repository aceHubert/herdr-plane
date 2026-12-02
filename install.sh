#!/usr/bin/env bash
# 部署 plane-herdr 调度系统到本机（只复制文件 + 语法校验，不启动服务）。
# 依赖：bun（如未装见 README「前置条件」：curl -fsSL https://bun.sh/install | bash）。
# 用法：./install.sh          正常安装（已存在的同名文件备份为 *.bak）
#       FORCE=1 ./install.sh  直接覆盖，不备份
# 安装前可修改 templates/herdr/ 中各角色的 command。
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
FORCE="${FORCE:-0}"

command -v bun >/dev/null 2>&1 || { echo "未找到 bun，请先安装：curl -fsSL https://bun.sh/install | bash"; exit 1; }
[ -f "$SRC/.env" ] || { echo "未找到 $SRC/.env，请先执行 cp .env.example .env 并填写真实配置"; exit 1; }

backup_install() {  # backup_install <src> <dst> <mode>
  local src="$1" dst="$2" mode="$3"
  if [[ -f "$dst" && "$FORCE" != "1" ]]; then
    cp "$dst" "$dst.bak.$(date +%Y%m%d%H%M%S)"
    echo "已备份旧文件: $dst.bak.*"
  fi
  install -m "$mode" "$src" "$dst"
  echo "已安装: $dst"
}

mkdir -p "$HOME/bin" "$HOME/.local/bin" "$HOME/.config/herdr-core/templates" \
         "$HOME/Library/LaunchAgents" "$HOME/.local/share/herdr-queue"

# 安装依赖（dotenv 等），随后打包进 bundle
(cd "$SRC" && bun install --frozen-lockfile >/dev/null) && echo "依赖已就绪"

# daemon 实现在 src/ 多模块（入口 src/main.ts），安装时打包成单文件 bundle（顺带完成语法校验）
bun build --target=bun "$SRC/src/main.ts" --outfile "$HOME/bin/herdr_mac_daemon.js" >/dev/null \
  && echo "已安装(bundle): $HOME/bin/herdr_mac_daemon.js"
rm -f "$HOME/bin/herdr_mac_daemon.ts"   # 旧版单文件安装副本，由 bundle 取代
# herdr-ctl 引用 src/，同样打包安装（入口首行 shebang 会保留，输出仍可直接执行）
bun build --target=bun "$SRC/bin/herdr-ctl.ts" --outfile "$HOME/bin/herdr-ctl" >/dev/null \
  && chmod 755 "$HOME/bin/herdr-ctl" && echo "已安装(bundle): $HOME/bin/herdr-ctl"
ln -sf "$HOME/bin/herdr-ctl" "$HOME/.local/bin/herdr-ctl" \
  && echo "已链接到 PATH: $HOME/.local/bin/herdr-ctl -> $HOME/bin/herdr-ctl"
# Herdr 角色模板：templates/herdr/ 下的全部 .md 按原文件名安装
for tpl in "$SRC"/templates/herdr/*.md; do
  backup_install "$tpl" "$HOME/.config/herdr-core/templates/$(basename "$tpl")" 644
done

# LaunchAgent plist 由脚本生成，只注入 PATH、HOME 与 HERDR_ENV_FILE（指向本仓库 .env）
bun "$SRC/scripts/gen-launchd.ts" --env "$SRC/.env"

# 语法校验：bun build 做完整解析检查（daemon / herdr-ctl 已在上面打包时校验过）
plutil -lint "$HOME/Library/LaunchAgents/com.herdr.mac-daemon.plist"

cat <<'NEXT'

安装完成。剩余手动步骤（详见 README.md）：
  1. 确认仓库 .env 已无 CHANGEME（多 workspace 用 PLANE_WORKSPACES JSON；单 workspace 用 PLANE_WORKSPACE 三件套），
     之后改 .env 只需 bun run start 重启服务
  2. 确认服务和 Herdr 会话的 PATH 能找到 Bun、hc 与所选 Agent 命令（不足时在 .env 设置 EXTRA_PATH 后重跑本脚本）
  3. sudo pmset -c sleep 0                       # 插电不休眠（防止漏 Webhook、中断模拟器）
  4. launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.herdr.mac-daemon.plist
  5. 确认 Plane / GitLab 服务器能访问本机 daemon 的地址，并在 Plane、GitLab 后台绑定 Webhook（详见 README「一、安装」）
  6. 确认各 Agent 会话能完成所需的 Plane / GitLab 操作
NEXT
