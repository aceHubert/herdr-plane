#!/usr/bin/env bash
# 卸载 plane-herdr 守护进程与本机安装产物（默认保留数据与 Herdr 模板）。
# 用法：./uninstall.sh          停服并删除服务配置、bundle、CLI 链接与 Herdr 面板
#       ./uninstall.sh --purge  同时删除本地队列数据库、验收记录与守护进程日志
set -euo pipefail

PURGE=0
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    -h|--help)
      echo "用法: ./uninstall.sh [--purge]"
      echo "  默认：停服并移除系统服务、~/bin 产物、herdr-ctl 链接及 Herdr 面板（保留队列数据与 ~/.config/herdr-core/templates/）"
      echo "  --purge：额外删除 ~/.local/share/herdr-queue 与 ~/Library/Logs/herdr-mac-daemon*.log"
      exit 0
      ;;
    *)
      echo "未知参数: $arg（用法: ./uninstall.sh [--purge]）" >&2
      exit 2
      ;;
  esac
done

OS="$(uname -s)"
LABEL="com.herdr.mac-daemon"

remove_path() {
  local p="$1"
  if [ -e "$p" ] || [ -L "$p" ]; then
    rm -rf "$p"
    echo "已删除: $p"
  fi
}

# 1. 停止并移除系统服务
if [ "$OS" = "Darwin" ]; then
  TARGET="gui/$(id -u)/$LABEL"
  if launchctl print "$TARGET" >/dev/null 2>&1; then
    launchctl bootout "$TARGET" || true
    echo "已停止并卸载 LaunchAgent: $TARGET"
  fi
  remove_path "$HOME/Library/LaunchAgents/${LABEL}.plist"
else
  AS_ROOT=()
  if [ "$(id -u)" -ne 0 ]; then
    AS_ROOT=(sudo)
  fi
  if command -v systemctl >/dev/null 2>&1; then
    "${AS_ROOT[@]}" systemctl disable --now plane-herdr >/dev/null 2>&1 || true
    echo "已停止并禁用 systemd 服务: plane-herdr"
  fi
  if [ -e "/etc/systemd/system/plane-herdr.service" ] || [ -L "/etc/systemd/system/plane-herdr.service" ]; then
    "${AS_ROOT[@]}" rm -f /etc/systemd/system/plane-herdr.service
    echo "已删除: /etc/systemd/system/plane-herdr.service"
  fi
  remove_path "$HOME/.config/plane-herdr/plane-herdr.service"
  if command -v systemctl >/dev/null 2>&1; then
    "${AS_ROOT[@]}" systemctl daemon-reload >/dev/null 2>&1 || true
  fi
fi

# 2. 清理安装产物（保留 ~/.config/herdr-core/templates/）
remove_path "$HOME/bin/herdr_mac_daemon.js"
remove_path "$HOME/bin/herdr_mac_daemon.ts"
remove_path "$HOME/bin/herdr-ctl"
remove_path "$HOME/bin/herdr-ctl.js"
remove_path "$HOME/.local/bin/herdr-ctl"
remove_path "$HOME/.config/herdr-app/mods/plane-herdr"

# 3. 可选清理运行数据与日志
if [ "$PURGE" -eq 1 ]; then
  remove_path "$HOME/.local/share/herdr-queue"
  if [ "$OS" = "Darwin" ]; then
    remove_path "$HOME/Library/Logs/herdr-mac-daemon.log"
    remove_path "$HOME/Library/Logs/herdr-mac-daemon.err.log"
  fi
fi

echo ""
echo "卸载完成。以下内容已保留："
echo "  - 仓库源码与用户配置目录：${XDG_CONFIG_HOME:-$HOME/.config}/plane-herdr/（含 .env、.env.local 和通知模板）"
echo "  - Herdr 角色模板：$HOME/.config/herdr-core/templates/"
if [ "$PURGE" -eq 0 ]; then
  echo "  - 队列数据库与验收记录：$HOME/.local/share/herdr-queue/（如需一并删除，请运行 ./uninstall.sh --purge）"
  if [ "$OS" = "Darwin" ]; then
    echo "  - 守护进程日志：$HOME/Library/Logs/herdr-mac-daemon*.log"
  fi
fi
