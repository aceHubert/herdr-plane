/**
 * 运行时按显式路径、用户配置目录、服务配置依次定位，不从工作目录加载。
 * 键的优先级为已有环境变量 > 同目录 .env.local > .env。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { ENV_FILE_KEY, LAUNCH_AGENT_PATH } from "./launchd";
import { parseSystemdEnv, SYSTEMD_UNIT_PATH } from "./systemd";

export const CONFIG_DIR = path.join(Bun.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "plane-herdr");
export const DEFAULT_ENV_FILE = path.join(CONFIG_DIR, ".env");

/** 安装脚本知道仓库根目录，可直接选取开发配置。运行时通过服务文件定位。 */
export function installEnvFile(root: string): string {
  return fs.statSync(DEFAULT_ENV_FILE, { throwIfNoEntry: false })?.isFile()
    ? DEFAULT_ENV_FILE : path.join(root, ".env");
}

// 安装后的 bundle 不在源码目录。构建时保留仓库路径仅用于提示两处配置并存。
declare const __PLANE_HERDR_REPO__: string;
const repoDir = typeof __PLANE_HERDR_REPO__ === "string" ? __PLANE_HERDR_REPO__ : path.resolve(import.meta.dir, "..");
let checkedConfig = false;

function checkConfigOnce(): void {
  if (checkedConfig) return;
  checkedConfig = true;
  const repoEnv = path.join(repoDir, ".env");
  if (repoEnv !== DEFAULT_ENV_FILE && fs.existsSync(repoEnv)) {
    console.warn(`[config] 仓库和固定目录均有配置，默认以 ${DEFAULT_ENV_FILE} 为准。`);
  }
  for (const file of envFileChain(DEFAULT_ENV_FILE)) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && (stat.mode & 0o7777) !== 0o600) {
      console.warn(`[config] ${file} 权限应为 0600，请执行 chmod 600 "${file}"`);
    }
  }
}

function xmlUnescape(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/** 从已安装的 LaunchAgent plist 读取 HERDR_ENV_FILE，供终端里运行的 herdr-ctl 定位同一份 .env。 */
function envFileFromLaunchAgent(): string {
  try {
    const plist = fs.readFileSync(LAUNCH_AGENT_PATH, "utf8");
    const m = plist.match(new RegExp(`<key>${ENV_FILE_KEY}</key>\\s*<string>([^<]*)</string>`));
    return m ? xmlUnescape(m[1]) : "";
  } catch { return ""; }
}

/** 从 scripts/gen-service.ts 生成的 systemd unit 读取 HERDR_ENV_FILE（Linux）。 */
function envFileFromSystemdUnit(): string {
  try {
    return parseSystemdEnv(fs.readFileSync(SYSTEMD_UNIT_PATH, "utf8"), ENV_FILE_KEY);
  } catch { return ""; }
}

/** 按优先级返回存在的配置文件：同目录 .env.local 在前，基础 .env 在后。基础文件缺失时返回空数组。 */
export function envFileChain(file: string): string[] {
  if (!file || !fs.existsSync(file)) return [];
  const local = path.join(path.dirname(file), ".env.local");
  return fs.existsSync(local) && path.resolve(local) !== path.resolve(file) ? [local, file] : [file];
}

/** 定位并加载 .env 与 .env.local。返回实际加载的文件路径（高优先级在前）。 */
export function loadEnvFile(): string[] {
  const fixed = fs.existsSync(DEFAULT_ENV_FILE);
  if (fixed) checkConfigOnce();
  // 开发机可将 .env 留在仓库，由安装时生成的 plist / unit 提供绝对路径。
  const file = Bun.env[ENV_FILE_KEY] || (fixed ? DEFAULT_ENV_FILE : envFileFromLaunchAgent() || envFileFromSystemdUnit());
  const files = envFileChain(file);
  if (!files.length) return [];
  // dotenv 多文件时先出现的值生效，且不覆盖已有环境变量。
  const { error } = dotenv.config({ path: files, quiet: true });
  if (error) throw error;
  return files;
}
