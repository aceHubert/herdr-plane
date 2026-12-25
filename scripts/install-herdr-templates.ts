#!/usr/bin/env bun
/**
 * 渲染并安装 Herdr 角色模板到 ~/.config/herdr-core/templates/（由 install.sh 或 `bun run templates` 调用）。
 * 用法：bun --no-env-file scripts/install-herdr-templates.ts [--env <.env 路径>] [--src <模板源目录>] [--out <安装目录>] [--force]
 * 环境变量优先级与 daemon 一致：已有进程环境变量 > 同目录 .env.local > .env。
 * 模板 frontmatter 的 command 用 {{变量名}} 引用启动命令（ORCHESTRATOR_COMMAND / WORKER_COMMAND /
 * MERGE_REVIEWER_COMMAND，三个变量对每份模板都可用），所指变量缺失或非法时直接报错退出，不写入占位模板。
 * 正文里独占一行的 {{TOOLS_USE_PROMPT}} 换成同一份配置里的工具调用说明，未配置（默认为空）时剔除该行。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { envFileChain, installEnvFile } from "../src/env-file";
import { COMMAND_ENV_KEYS, renderHerdrTemplate, resolveTemplateCommand, resolveToolsUsePrompt } from "../src/herdr-templates";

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

const envFile = arg("env", installEnvFile(ROOT));
const srcDir = arg("src", path.join(ROOT, "templates", "herdr"));
const outDir = arg("out", path.join(HOME, ".config", "herdr-core", "templates"));
const force = hasFlag("force") || Bun.env.FORCE === "1";

if (!fs.existsSync(srcDir)) {
  console.error(`未找到模板源目录: ${srcDir}`);
  process.exit(1);
}

const vars = loadMergedEnv(envFile);
const toolsUsePrompt = resolveToolsUsePrompt(vars);

// 内置模板与可选的 local/ 模板平铺安装，不遍历其他目录。
const files = new Map<string, string>();
for (const dir of [srcDir, path.join(srcDir, "local")]) {
  if (!fs.existsSync(dir)) continue;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    if (files.has(entry.name)) {
      console.error(`自建模板 local/${entry.name} 与内置模板同名，请重命名后再安装`);
      process.exit(1);
    }
    files.set(entry.name, path.join(dir, entry.name));
  }
}

// 先全量校验与渲染，任意一项缺失/非法时一次性报错中止，不产生半成品安装。
const errors: string[] = [];
const plan: Array<{ file: string; dstPath: string; source: string; content: string; command: string }> = [];

for (const file of [...files.keys()].sort()) {
  const dstPath = path.join(outDir, file);
  const raw = fs.readFileSync(files.get(file)!, "utf8");
  const resolved = resolveTemplateCommand(raw, vars);
  if (!resolved.ok) {
    errors.push(`模板 ${file}：${resolved.error}`);
    continue;
  }
  try {
    const rendered = renderHerdrTemplate(raw, resolved.command, toolsUsePrompt);
    plan.push({
      file,
      dstPath,
      source: resolved.envKeys.join(" + ") || "模板内置",
      content: rendered.content,
      command: rendered.command,
    });
  } catch (e) {
    errors.push(`渲染 ${file} 失败: ${e instanceof Error ? e.message : String(e)}`);
  }
}

if (errors.length) {
  console.error("安装 Herdr 模板失败，缺少或存在无效的启动命令配置：");
  for (const err of errors) console.error(`  - ${err}`);
  console.error(`请在 ${envFile}（或同目录 .env.local）中补齐对应启动命令（${COMMAND_ENV_KEYS.join(" / ")}，示例见 .env.example）。`);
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
  console.log(`已安装: ${item.dstPath}（${item.source}: ${item.command}）`);
}
