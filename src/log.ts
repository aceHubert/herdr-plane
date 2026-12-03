/** 日志：带本地时间戳前缀输出到 stdout（macOS 由 LaunchAgent 重定向到 ~/Library/Logs/herdr-mac-daemon.log，Linux 进 journald）。 */
export function log(msg: string): void {
  const ts = new Date().toLocaleString("sv").replace(" ", " ").slice(0, 19);
  console.log(`[${ts.slice(5)}] ${msg}`);
}
