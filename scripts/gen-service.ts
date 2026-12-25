#!/usr/bin/env bun
/**
 * 生成守护进程的服务配置（install.sh 调用，不启动服务）：
 *   macOS：~/Library/LaunchAgents/com.herdr.mac-daemon.plist
 *   Linux：~/.config/plane-herdr/plane-herdr.service（再用 systemctl link 链接到 /etc/systemd/system/）
 * 用法：bun --no-env-file scripts/gen-service.ts [--env <.env 路径>] [--out <输出路径>] [--daemon <bundle 路径>]
 * 注入 PATH、HOME、HERDR_ENV_FILE 和可选的 XDG_CONFIG_HOME，业务配置由 daemon 启动时读取。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { envFileChain, installEnvFile } from "../src/env-file";
import { ENV_FILE_KEY, LAUNCH_AGENT_PATH, renderLaunchAgent, resolveStableBunPath } from "../src/launchd";
import { renderSystemdUnit, SYSTEMD_UNIT_PATH } from "../src/systemd";

const ROOT = path.resolve(import.meta.dir, "..");
const HOME = os.homedir();
const IS_MAC = process.platform === "darwin";

function arg(name: string, dft: string): string {
  const i = Bun.argv.indexOf(`--${name}`);
  return i >= 0 && Bun.argv[i + 1] ? path.resolve(Bun.argv[i + 1]) : dft;
}

const envFile = arg("env", installEnvFile(ROOT));
const out = arg("out", IS_MAC ? LAUNCH_AGENT_PATH : SYSTEMD_UNIT_PATH);
const daemonPath = arg("daemon", path.join(HOME, "bin/herdr_mac_daemon.js"));

if (!fs.existsSync(envFile)) {
  console.error(`未找到 ${envFile}。先执行：cp ${path.join(ROOT, ".env.example")} ${envFile}，再填写真实配置。`);
  process.exit(1);
}
// 与 daemon 相同的优先级：.env.local 先出现的键生效
const vars: Record<string, string> = {};
for (const f of envFileChain(envFile)) {
  for (const [k, v] of Object.entries(dotenv.parse(fs.readFileSync(f, "utf8")))) vars[k] ??= v;
}
const placeholders = Object.entries(vars).filter(([, v]) => v.includes("CHANGEME")).map(([k]) => k);
if (placeholders.length) console.warn(`[warn] ${envFile} 仍有占位值：${placeholders.join(", ")}`);

const bun = resolveStableBunPath();
if (bun.volatile) console.warn(`[warn] bun ${Bun.version} 位于版本目录 ${bun.path}，且未找到同版本的稳定入口。Node/nvm 升级后需重跑 ./install.sh`);

const expand = (p: string) => p.replace(/^~(?=\/|$)/, HOME);
/** launchd / systemd 都不加载 shell 配置：PATH 需包含 bun、hc 与 Agent CLI 所在目录。 */
const pathDirs = [
  ...(vars.EXTRA_PATH ?? "").split(":").map(s => s.trim()).filter(Boolean).map(expand),
  path.join(HOME, "bin"),
  path.dirname(Bun.which(vars.HC_BIN || "hc") ?? path.join(HOME, ".local/bin/hc")),
  path.dirname(bun.path),
  path.dirname(Bun.which("bun") ?? process.execPath),
  path.join(HOME, ".bun/bin"),
  path.join(HOME, ".local/bin"),
  ...(IS_MAC ? ["/opt/homebrew/bin"] : []),
  "/usr/local/bin", "/usr/bin", "/bin",
  ...(IS_MAC ? [] : ["/usr/local/sbin"]),
  "/usr/sbin", "/sbin",
];
const pathEnv = [...new Set(pathDirs)].join(":");

const content = IS_MAC
  ? renderLaunchAgent({
    bunPath: bun.path,
    daemonPath,
    envFile,
    pathEnv,
    home: HOME,
    xdgConfigHome: Bun.env.XDG_CONFIG_HOME,
    stdoutPath: path.join(HOME, "Library/Logs/herdr-mac-daemon.log"),
    stderrPath: path.join(HOME, "Library/Logs/herdr-mac-daemon.err.log"),
  })
  : renderSystemdUnit({
    bunPath: bun.path,
    daemonPath,
    envFile,
    pathEnv,
    home: HOME,
    xdgConfigHome: Bun.env.XDG_CONFIG_HOME,
    user: os.userInfo().username,
  }, ENV_FILE_KEY);

fs.mkdirSync(path.dirname(out), { recursive: true });
const tmp = `${out}.tmp-${process.pid}`;
fs.writeFileSync(tmp, content, { mode: 0o644 });
fs.renameSync(tmp, out);
console.log(`已生成: ${out}（配置文件 ${envFile}）`);
