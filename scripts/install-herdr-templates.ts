#!/usr/bin/env bun
/**
 * 渲染并安装 Herdr 角色模板到 ~/.config/herdr-core/templates/（由 install.sh 或 `bun run templates` 调用）。
 * 用法：bun scripts/install-herdr-templates.ts [--env <.env 路径>] [--src <模板源目录>] [--out <安装目录>] [--force]
 * 环境变量优先级与 daemon 一致：已有进程环境变量 > 同目录 .env.local > .env。
 * 四个内置角色模板对应的 *_TEMPLATE_COMMAND 为必填项，缺失时直接报错退出，不写入占位模板。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { envFileChain } from "../src/env-file";
import { renderHerdrTemplate, resolveRequiredTemplateCommand } from "../src/herdr-templates";

const ROOT = path.resolve(import.meta.dir, "..");
const HOME = os.homedir();

function arg(name: string, dft: string): string {
  const i = Bun.argv.indexOf(`--${name}`);
  return i >= 0 && Bun.argv[i + 1] ? path.resolve(Bun.argv[i + 1]) : dft;
}

function hasFlag(name: string): boolean {
  return Bun.argv.includes(`--${name}`);
}

function timestampSuffix(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 按 已有环境变量 > .env.local > .env 合并配置映射。 */
function loadMergedEnv(envFile: string): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(Bun.env)) {
    if (v !== undefined) merged[k] = v;
  }
  if (fs.existsSync(envFile)) {
    for (const f of envFileChain(envFile)) {
      for (const [k, v] of Object.entries(dotenv.parse(fs.readFileSync(f, "utf8")))) {
        if (merged[k] === undefined) merged[k] = v;
      }
    }
  }
  return merged;
}

const envFile = arg("env", path.join(ROOT, ".env"));
const srcDir = arg("src", path.join(ROOT, "templates", "herdr"));
const outDir = arg("out", path.join(HOME, ".config", "herdr-core", "templates"));
const force = hasFlag("force") || Bun.env.FORCE === "1";

if (!fs.existsSync(srcDir)) {
  console.error(`未找到模板源目录: ${srcDir}`);
  process.exit(1);
}

const vars = loadMergedEnv(envFile);
const files = fs.readdirSync(srcDir).filter(f => f.endsWith(".md")).sort();

// 先全量校验与渲染，任意一项缺失/非法时一次性报错中止，不产生半成品安装。
const errors: string[] = [];
const plan: Array<{ file: string; dstPath: string; envKey: string; content: string; command: string }> = [];

for (const file of files) {
  const templateName = path.basename(file, ".md");
  const srcPath = path.join(srcDir, file);
  const dstPath = path.join(outDir, file);
  const raw = fs.readFileSync(srcPath, "utf8");
  const resolved = resolveRequiredTemplateCommand(templateName, vars);
  if (!resolved) {
    // 非内置角色映射的额外模板直接原样校验（不允许含未渲染的 {{...}} 占位符）
    const fmCmd = raw.match(/^---\r?\n[\s\S]*?^command:[ \t]*(.*)$/m)?.[1]?.trim() ?? "";
    if (!fmCmd || /^{{[^}]+}}$/.test(fmCmd)) {
      errors.push(`模板 ${file} 缺少有效 command`);
      continue;
    }
    plan.push({ file, dstPath, envKey: "模板内置", content: raw, command: fmCmd });
    continue;
  }
  if (!resolved.ok) {
    errors.push(resolved.error);
    continue;
  }
  try {
    const rendered = renderHerdrTemplate(raw, resolved.command);
    plan.push({ file, dstPath, envKey: resolved.envKey, content: rendered.content, command: rendered.command });
  } catch (e) {
    errors.push(`渲染 ${file} 失败: ${e instanceof Error ? e.message : String(e)}`);
  }
}

if (errors.length) {
  console.error("安装 Herdr 模板失败，缺少或存在无效的启动命令配置：");
  for (const err of errors) console.error(`  - ${err}`);
  console.error(`请在 ${envFile}（或同目录 .env.local）中补齐对应 *_TEMPLATE_COMMAND（示例见 .env.example）。`);
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
for (const item of plan) {
  const existed = fs.existsSync(item.dstPath);
  const changed = !existed || fs.readFileSync(item.dstPath, "utf8") !== item.content;
  if (existed && changed && !force) {
    const bakPath = `${item.dstPath}.bak.${timestampSuffix()}`;
    fs.copyFileSync(item.dstPath, bakPath);
    console.log(`已备份旧文件: ${bakPath}`);
  }
  const tmp = `${item.dstPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, item.content, { mode: 0o644 });
  fs.renameSync(tmp, item.dstPath);
  console.log(`已安装: ${item.dstPath}（${item.envKey}: ${item.command}）`);
}
