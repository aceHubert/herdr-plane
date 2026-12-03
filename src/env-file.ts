/**
 * .env 加载：LaunchAgent（macOS）或 systemd unit（Linux）只注入 HERDR_ENV_FILE，其余配置由 dotenv 读取。
 * 优先级：已有环境变量 > 同目录 .env.local > HERDR_ENV_FILE 指向的 .env。
 */
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { ENV_FILE_KEY, LAUNCH_AGENT_PATH } from "./launchd";
import { parseSystemdEnv, SYSTEMD_UNIT_PATH } from "./systemd";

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
  const files = envFileChain(Bun.env[ENV_FILE_KEY] || envFileFromLaunchAgent() || envFileFromSystemdUnit());
  if (!files.length) return [];
  // dotenv 多文件时先出现的值生效，且不覆盖已有环境变量。
  const { error } = dotenv.config({ path: files, quiet: true });
  if (error) throw error;
  return files;
}
