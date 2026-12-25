/** LaunchAgent plist 渲染：由 scripts/gen-launchd.ts 生成，业务配置只引用 .env 路径。 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LAUNCHD_LABEL = "com.herdr.mac-daemon";
export const LAUNCH_AGENT_PATH = path.join(os.homedir(), "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);
/** plist 注入的 .env 绝对路径，daemon 与 herdr-ctl 据此加载配置。 */
export const ENV_FILE_KEY = "HERDR_ENV_FILE";

/** 随 Node / 包管理器升级而失效的版本目录。 */
const VOLATILE_BUN_PATH = /(?:^|\/)(?:\.nvm\/versions|\.fnm\/node-versions|\.volta\/tools|\.asdf\/installs|\.mise\/installs|Cellar\/bun)\//;

function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

function bunVersion(bin: string): string {
  const r = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "ignore" });
  return r.success ? r.stdout.toString().trim() : "";
}

/**
 * 为 LaunchAgent 选择跨升级稳定的 bun 绝对路径。launchd 不加载 shell 配置，
 * 当前 bun 来自 nvm 等带版本号的目录时，换成版本相同的稳定入口；找不到则保留当前路径并标记 volatile。
 */
export function resolveStableBunPath(execPath = process.execPath, home = os.homedir()): { path: string; volatile: boolean } {
  if (!VOLATILE_BUN_PATH.test(execPath)) return { path: execPath, volatile: false };
  for (const candidate of [path.join(home, ".bun/bin/bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"]) {
    if (isExecutableFile(candidate) && bunVersion(candidate) === Bun.version) return { path: candidate, volatile: false };
  }
  return { path: execPath, volatile: true };
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;");
}

export interface LaunchAgentOptions {
  bunPath: string;
  daemonPath: string;
  envFile: string;
  xdgConfigHome?: string;
  pathEnv: string;
  home: string;
  stdoutPath: string;
  stderrPath: string;
}

export function renderLaunchAgent(o: LaunchAgentOptions): string {
  const env: [string, string][] = [["PATH", o.pathEnv], ["HOME", o.home], [ENV_FILE_KEY, o.envFile]];
  if (o.xdgConfigHome) env.push(["XDG_CONFIG_HOME", o.xdgConfigHome]);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- 由 scripts/gen-launchd.ts 生成，请勿手改。业务配置见 ${xmlEscape(o.envFile).replace(/-(?=-)/g, "- ")} -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <!-- 必须 Aqua 图形会话：后台进程才能访问 Keychain / WindowServer / simctl -->
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(o.bunPath)}</string>
    <string>--no-env-file</string>
    <string>${xmlEscape(o.daemonPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${k}</key>\n    <string>${xmlEscape(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(o.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(o.stderrPath)}</string>
</dict>
</plist>
`;
}
