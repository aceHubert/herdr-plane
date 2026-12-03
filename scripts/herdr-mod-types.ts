#!/usr/bin/env bun
/**
 * 为 src/mod（Herdr 面板）准备 TypeScript 需要的类型定义。两个文件都跟 Herdr 版本走，不进仓库：
 *   - gpui-kit.d.ts：`herdr-app types src/mod` 生成，覆盖 gpui-kit、gpui-base、net 等模块。
 *   - herdr.d.ts：从 Herdr 的配置目录复制，覆盖 herdr 模块。
 * 没装 Herdr 时返回 false 并说明原因，由调用方决定是跳过还是报错。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dir, "..");
export const MOD_DIR = path.join(ROOT, "src", "mod");
export const TSC = path.join(ROOT, "node_modules", ".bin", "tsc");

/** Herdr 的配置目录：$HERDR_APP_HOME，未设置时是 ~/.config/herdr-app。 */
export function herdrAppHome(): string {
  return Bun.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
}

/** 运行 tsc，输出直接透传。返回退出码。 */
export function runTsc(config: string): number {
  const result = Bun.spawnSync([TSC, "-p", config], { stdout: "inherit", stderr: "inherit" });
  return result.exitCode;
}

export function ensureModTypes(): boolean {
  const bin = Bun.which("herdr-app");
  const herdrDts = path.join(herdrAppHome(), "herdr.d.ts");
  if (!bin || !fs.existsSync(herdrDts)) {
    console.log(`跳过 Herdr 面板的类型检查：本机没有安装 Herdr（找不到 herdr-app 命令或 ${herdrDts}）。`);
    return false;
  }
  const generated = Bun.spawnSync([bin, "types", MOD_DIR], { stdout: "inherit", stderr: "inherit" });
  if (generated.exitCode !== 0) {
    console.error(`herdr-app types ${MOD_DIR} 失败（退出码 ${generated.exitCode}）。`);
    process.exit(1);
  }
  fs.copyFileSync(herdrDts, path.join(MOD_DIR, "herdr.d.ts"));
  return true;
}
