#!/usr/bin/env bun
/**
 * 把 Herdr 面板（src/mod/，TypeScript）编译成 JS 并安装到 ~/.config/herdr-app/mods/<mod 名>/。
 * 用法：bun scripts/install-herdr-mods.ts [--out <Herdr 的 mods 目录>] [--force]
 * mods 目录默认取 $HERDR_APP_HOME/mods（Herdr 的配置目录），未设置时为 ~/.config/herdr-app/mods。
 * mod 名固定为 MOD_NAME：Herdr 用目录名当 mod 名，面板里 openOverlay 也按这个名字打开自己。
 *
 * 步骤：
 *   1. 准备类型定义（见 herdr-mod-types.ts），没装 Herdr 时直接报错退出，不安装任何文件。
 *   2. tsc 按 src/mod/tsconfig.build.json 编译到 dist/herdr-mod/，连同 mod.json 一起作为安装内容。
 *   3. 安装：
 *      - 首次安装：新 mod 先在 mods 目录下的隐藏目录里拼装完整，再整体改名到位。
 *        Herdr 一发现新目录就会决定把不把它停靠进当前布局，读不到 mod.json 时按默认的「停靠到右侧」处理；
 *        文件逐个落盘会让它在 main.js 和 mod.json 之间扫到半成品，把面板擅自加进用户的布局。
 *        （Herdr 不扫描点开头的目录。）
 *      - 更新已有安装：逐个替换文件，内容有变化才替换；替换前把旧文件备份为 <文件>.bak.<时间戳>
 *        （--force 跳过备份）。安装目录里有、这次编译没有的文件会被删掉（备份文件除外）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MOD_DIR, ROOT, ensureModTypes, herdrAppHome, runTsc } from "./herdr-mod-types";

const MOD_NAME = "plane-herdr";
const BUILD_DIR = path.join(ROOT, "dist", "herdr-mod");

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

/** 目录下的文件（相对路径），含子目录，按名字排序；跳过隐藏文件和临时文件。 */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || entry.name.includes(".tmp-")) continue;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name)));
    else if (entry.isFile()) out.push(path.relative(dir, path.join(dir, entry.name)));
  }
  return out;
}

/** 先写临时文件再改名，Herdr 的文件监听不会读到写了一半的内容。 */
function write(dst: string, content: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode: 0o644 });
  fs.renameSync(tmp, dst);
}

const outDir = path.join(arg("out", path.join(herdrAppHome(), "mods")), MOD_NAME);
const force = hasFlag("force") || Bun.env.FORCE === "1";

// 1. 类型定义
if (!ensureModTypes()) {
  console.error("安装 Herdr 面板需要本机装有 Herdr：类型定义由它生成，安装目录也是它的配置目录。");
  process.exit(1);
}

// 2. 编译。编译失败时不安装任何文件。
fs.rmSync(BUILD_DIR, { recursive: true, force: true });
if (runTsc(path.join(MOD_DIR, "tsconfig.build.json")) !== 0) {
  console.error("编译 src/mod 失败，没有安装任何文件。");
  process.exit(1);
}
fs.copyFileSync(path.join(MOD_DIR, "mod.json"), path.join(BUILD_DIR, "mod.json"));
const files = listFiles(BUILD_DIR).map((rel) => ({ rel, content: fs.readFileSync(path.join(BUILD_DIR, rel), "utf8") }));

// 3. 安装
if (!fs.existsSync(outDir)) {
  const staging = path.join(path.dirname(outDir), `.${MOD_NAME}.tmp-${process.pid}`);
  fs.rmSync(staging, { recursive: true, force: true });
  for (const file of files) write(path.join(staging, file.rel), file.content);
  fs.renameSync(staging, outDir);
  console.log(`已安装新 mod: ${outDir}（${files.length} 个文件）`);
} else {
  let installed = 0;
  for (const file of files) {
    const dst = path.join(outDir, file.rel);
    const existed = fs.existsSync(dst);
    if (existed && fs.readFileSync(dst, "utf8") === file.content) {
      console.log(`未变化: ${dst}`);
      continue;
    }
    if (existed && !force) {
      const bakPath = `${dst}.bak.${timestampSuffix()}`;
      fs.copyFileSync(dst, bakPath);
      console.log(`已备份旧文件: ${bakPath}`);
    }
    write(dst, file.content);
    console.log(`已安装: ${dst}`);
    installed += 1;
  }
  // 源码里已经没有的文件不能留在安装目录里：Herdr 只认 main.js 和它引入的模块，留着也不会被加载，但会误导人。
  // Herdr 自己会在 mod 目录里生成 gpui-kit.d.ts 和 jsconfig.json（给编辑器用），这些不动。
  const wanted = new Set(files.map((file) => file.rel));
  const generated = (rel: string) => rel.endsWith(".d.ts") || rel === "jsconfig.json" || rel === "tsconfig.json";
  for (const rel of listFiles(outDir)) {
    if (wanted.has(rel) || rel.includes(".bak.") || generated(rel)) continue;
    fs.rmSync(path.join(outDir, rel));
    console.log(`已删除（源码里已不存在）: ${path.join(outDir, rel)}`);
    installed += 1;
  }
  console.log(installed ? `已更新 ${installed} 个文件: ${outDir}` : `${outDir} 已是最新`);
}
