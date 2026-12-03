#!/usr/bin/env bun
/**
 * 对 src/mod（Herdr 面板）做 TypeScript 类型检查，不产出文件。由 `bun run check` 调用。
 * 没装 Herdr 的机器上拿不到类型定义，会跳过并打印原因，不让整体检查失败。
 */
import path from "node:path";
import { MOD_DIR, ensureModTypes, runTsc } from "./herdr-mod-types";

if (ensureModTypes()) {
  process.exit(runTsc(path.join(MOD_DIR, "tsconfig.json")));
}
