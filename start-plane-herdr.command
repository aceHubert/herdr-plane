#!/usr/bin/env bash
# macOS 前台登录会话启动 plane-herdr（双击或加入系统「登录项」运行）。
# 在当前桌面 Aqua 会话拉起 herdr-core，并将守护进程托管到名为 herdr-daemon 的持久终端。
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$REPO_DIR/.env"
DAEMON_NAME="herdr-daemon"
LOGIN_SHELL="${SHELL:-/bin/zsh}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "此脚本仅用于 macOS 前台登录会话启动。" >&2
  exit 1
fi

if [ ! -f "$ENV_FILE" ]; then
  echo "未找到 $ENV_FILE，请先执行 cp .env.example .env 并填写配置。" >&2
  exit 1
fi

# 检查是否仍在运行后台 LaunchAgent，避免双实例冲突
if launchctl print "gui/$(id -u)/com.herdr.mac-daemon" >/dev/null 2>&1; then
  echo "检测到后台 LaunchAgent (com.herdr.mac-daemon) 正在运行，请先停用：" >&2
  echo "  cd \"$REPO_DIR\" && bun run stop" >&2
  echo "  rm -f ~/Library/LaunchAgents/com.herdr.mac-daemon.plist" >&2
  exit 1
fi

# 兜底补齐登录 Shell 的 PATH，确保能找到 hc 与 bun
if ! command -v hc >/dev/null 2>&1 || ! command -v bun >/dev/null 2>&1; then
  export PATH="$("$LOGIN_SHELL" -lc 'printf %s "$PATH"')"
fi

command -v hc >/dev/null 2>&1 || { echo "未找到 hc（herdr-core），请确认已安装并加入 PATH。" >&2; exit 1; }
command -v bun >/dev/null 2>&1 || { echo "未找到 bun，请确认已安装并加入 PATH。" >&2; exit 1; }

# 1. 确保 herdr-core 在当前前台 Aqua 会话运行（已在运行则无副作用）
hc server start

# 2. 检查 herdr-daemon 持久终端状态：存活则跳过，已退出则清理后重建
DAEMON_STATE="$(hc get --json "$DAEMON_NAME" 2>/dev/null | bun -e '
  const raw = await Bun.stdin.text();
  try { console.log(JSON.parse(raw)?.state ?? ""); } catch { console.log(""); }
' || true)"

if [ "$DAEMON_STATE" = "live" ]; then
  echo "[$DAEMON_NAME] 已在运行中（可用 hc read $DAEMON_NAME 查看日志）。"
else
  if [ -n "$DAEMON_STATE" ]; then
    hc rm "$DAEMON_NAME" >/dev/null 2>&1 || true
  fi
  hc run --bg --keep --name "$DAEMON_NAME" --cwd "$REPO_DIR" -- \
    "$LOGIN_SHELL" -lc "export HERDR_ENV_FILE=\"$ENV_FILE\"; exec bun \"$REPO_DIR/src/main.ts\""
fi

# 3. 读取端口（默认 8901）并等待健康检查就绪
PORT="$(bun -e '
  const text = await Bun.file(process.argv[1]).text();
  const m = text.match(/^\s*PORT\s*=\s*["'\'']?(\d+)["'\'']?/m);
  console.log(m ? m[1] : "8901");
' "$ENV_FILE" 2>/dev/null || echo 8901)"

for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
    echo "plane-herdr 已在前台会话就绪（http://127.0.0.1:${PORT}/，终端：${DAEMON_NAME}）。"
    echo "本窗口现在可以安全关闭；查看日志可执行：hc read ${DAEMON_NAME} --lines 100"
    exit 0
  fi
  sleep 0.5
done

echo "警告：未在 5 秒内通过 http://127.0.0.1:${PORT}/healthz 检查，请查看终端输出：" >&2
hc read "${DAEMON_NAME}" --lines 40 >&2 || true
exit 1
