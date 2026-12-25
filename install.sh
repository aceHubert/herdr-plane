#!/usr/bin/env bash
# 部署 plane-herdr 调度系统到本机（只复制文件 + 语法校验，不启动服务）。
# 依赖：bun（如未装见 README「前置条件」：curl -fsSL https://bun.sh/install | bash）。
# 用法：./install.sh          正常安装（已存在的同名模板内容变化时备份为 *.bak.*）
#       FORCE=1 ./install.sh  直接覆盖，不备份
# 各角色 Agent 启动命令通过 .env / .env.local 中的 ORCHESTRATOR_COMMAND / WORKER_COMMAND / MERGE_REVIEWER_COMMAND 配置
# （模板 frontmatter 的 command 用 {{变量名}} 引用，见 .env.example）。
# 各机器的工具调用说明用 TOOLS_USE_PROMPT 配置（模板正文独占一行的 {{TOOLS_USE_PROMPT}} 在安装时替换，默认为空）。
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
FORCE="${FORCE:-0}"

command -v bun >/dev/null 2>&1 || { echo "未找到 bun，请先安装：curl -fsSL https://bun.sh/install | bash"; exit 1; }
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/plane-herdr"
ENV_FILE="$CONFIG_DIR/.env"
if [ -f "$SRC/.env" ]; then
  if [ -e "$ENV_FILE" ] || [ -L "$ENV_FILE" ]; then
    echo "[warn] 仓库和固定目录均有配置，不覆盖，以 $ENV_FILE 为准。" >&2
  else
    mkdir -p -m 700 "$CONFIG_DIR"
    chmod 700 "$CONFIG_DIR"
    for file in .env .env.local; do
      [ -f "$SRC/$file" ] || continue
      if [ -e "$CONFIG_DIR/$file" ] || [ -L "$CONFIG_DIR/$file" ]; then
        echo "[warn] 不覆盖已有 $CONFIG_DIR/$file，保留 $SRC/$file。" >&2
        continue
      fi
      mv -n "$SRC/$file" "$CONFIG_DIR/$file"
      chmod 600 "$CONFIG_DIR/$file"
      echo "已迁移 $SRC/$file -> $CONFIG_DIR/$file（0600）"
    done
  fi
fi
if [ ! -f "$ENV_FILE" ]; then
  echo "未找到 $ENV_FILE，请创建目录后执行 cp .env.example \"$ENV_FILE\"，设为 0600 并填写真实配置。" >&2
  exit 1
fi
# 调度与 Agent 依赖 git worktree add/remove，git 2.17 以下不支持 worktree remove（如 CentOS 7 自带的 1.8.3）
read -r GIT_MAJOR GIT_MINOR <<EOF
$(git --version | sed -E 's/[^0-9]*([0-9]+)\.([0-9]+).*/\1 \2/')
EOF
if [ "$GIT_MAJOR" -lt 2 ] || { [ "$GIT_MAJOR" -eq 2 ] && [ "$GIT_MINOR" -lt 17 ]; }; then
  echo "[warn] 当前 $(git --version) 不支持 git worktree remove，worktree 无法创建或回收，请升级到 2.17 以上"
fi

OS="$(uname -s)"
mkdir -p "$HOME/bin" "$HOME/.local/bin" "$HOME/.config/herdr-core/templates" "$HOME/.local/share/herdr-queue"

# 以下每一步失败都必须中止：写在 && 链里时 set -e 不会因左侧命令失败而退出，
# 脚本会带着缺失的产物继续往下走并打印「安装完成」（如旧版 bun 读不了 bun.lock 时）。
if (cd "$SRC" && bun install --frozen-lockfile >/dev/null); then
  echo "依赖已就绪"
else
  echo "依赖安装失败（bun install --frozen-lockfile）。请检查 bun 版本能否解析 bun.lock（当前 $(bun --version)）" >&2
  exit 1
fi

# daemon 实现在 src/ 多模块（入口 src/main.ts），安装时打包成单文件 bundle（顺带完成语法校验）
REPO_DEFINE="__PLANE_HERDR_REPO__:$(bun --no-env-file -e 'console.log(JSON.stringify(process.argv[1]))' "$SRC")"
if bun build --target=bun "$SRC/src/main.ts" --define "$REPO_DEFINE" --outfile "$HOME/bin/herdr_mac_daemon.js" >/dev/null; then
  echo "已安装(bundle): $HOME/bin/herdr_mac_daemon.js"
else
  echo "daemon 打包失败（bun build src/main.ts），未安装任何 bundle" >&2
  exit 1
fi
rm -f "$HOME/bin/herdr_mac_daemon.ts"   # 旧版单文件安装副本，由 bundle 取代
# 旧版 Linux 的 env 不支持 -S，用启动脚本给 Bun 传参，避免自动加载调用目录的 .env。
if bun build --target=bun "$SRC/bin/herdr-ctl.ts" --define "$REPO_DEFINE" --outfile "$HOME/bin/herdr-ctl.js" >/dev/null; then
  cat > "$HOME/bin/herdr-ctl" <<'CLI'
#!/bin/sh
exec bun --no-env-file "$HOME/bin/herdr-ctl.js" "$@"
CLI
  chmod 755 "$HOME/bin/herdr-ctl"
  echo "已安装(bundle): $HOME/bin/herdr-ctl"
else
  echo "herdr-ctl 打包失败（bun build bin/herdr-ctl.ts），未安装 herdr-ctl，脚本中止" >&2
  exit 1
fi
ln -sf "$HOME/bin/herdr-ctl" "$HOME/.local/bin/herdr-ctl"
echo "已链接到 PATH: $HOME/.local/bin/herdr-ctl -> $HOME/bin/herdr-ctl"
# Herdr 角色模板：command 中的 {{变量名}} 按 .env / .env.local 里对应的启动命令替换后安装到 ~/.config/herdr-core/templates/
# （所指变量缺失或非法时直接报错中止）
FORCE="$FORCE" bun --no-env-file "$SRC/scripts/install-herdr-templates.ts" --env "$ENV_FILE"

# 服务配置只引用用户目录里的配置路径。
bun --no-env-file "$SRC/scripts/gen-service.ts" --env "$ENV_FILE"

if [ "$OS" != "Darwin" ]; then
  UNIT="$HOME/.config/plane-herdr/plane-herdr.service"
  # 语法校验：systemd-analyze 只报告问题，不修改系统
  if command -v systemd-analyze >/dev/null 2>&1; then systemd-analyze verify "$UNIT" || true; fi
  cat <<NEXT

安装完成。剩余手动步骤（详见 LINUX.md）：
  1. 确认 $ENV_FILE 已无 CHANGEME，修改启动命令后执行 bun run templates，修改服务配置后执行 bun run restart
  2. 确认服务和 Herdr 会话的 PATH 能找到 Bun、hc 与所选 Agent 命令（不足时在 .env 设置 EXTRA_PATH 后重跑本脚本）
  3. sudo loginctl enable-linger $(id -un)     # 保留 /run/user/$(id -u)，hc 的 socket 不随 SSH 退出被删除
  4. sudo systemctl link $UNIT && sudo systemctl enable --now plane-herdr
  5. 确认 Plane / GitLab 服务器能访问本机 daemon 的地址，并在 Plane、GitLab 后台绑定 Webhook（详见 README「一、安装」）
  6. 确认各 Agent 会话能完成所需的 Plane / GitLab 操作
NEXT
  exit 0
fi

# 语法校验：bun build 做完整解析检查（daemon / herdr-ctl 已在上面打包时校验过）
plutil -lint "$HOME/Library/LaunchAgents/com.herdr.mac-daemon.plist"

cat <<'NEXT'

安装完成。剩余手动步骤（详见 README.md）：
  1. 确认用户配置目录的 .env 已无 CHANGEME（多 workspace 用 PLANE_WORKSPACES JSON；单 workspace 用 PLANE_WORKSPACE 三件套），
     修改启动命令后执行 bun run templates，修改服务配置后执行 bun run restart
  2. 确认服务和 Herdr 会话的 PATH 能找到 Bun、hc 与所选 Agent 命令（不足时在 .env 设置 EXTRA_PATH 后重跑本脚本）
  3. sudo pmset -c sleep 0                       # 插电不休眠（防止漏 Webhook、中断模拟器）
  4. bun run stop && bun run start  # 重新加载 plist，迁移后必须更新服务中的配置路径
  5. 确认 Plane / GitLab 服务器能访问本机 daemon 的地址，并在 Plane、GitLab 后台绑定 Webhook（详见 README「一、安装」）
  6. 确认各 Agent 会话能完成所需的 Plane / GitLab 操作
NEXT
