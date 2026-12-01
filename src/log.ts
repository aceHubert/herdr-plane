/** 日志：带本地时间戳前缀输出到 stdout（LaunchAgent 重定向到 ~/Library/Logs/herdr-mac-daemon.log）。 */
export function log(msg: string): void {
  const ts = new Date().toLocaleString("sv").replace(" ", " ").slice(0, 19);
  console.log(`[${ts.slice(5)}] ${msg}`);
}
