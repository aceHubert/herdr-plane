/** 目录信任预置：把路径写进各 Agent CLI 的信任存储，避免 hc run 的首条任务被
 * 「Trust this folder?」对话框吞掉。codex / qoder 认父级目录（父级信任后子目录生效），
 * codebuddy 的 trustedDirectories 支持 glob（父级 /** 一次覆盖全部子目录），
 * agy / claude / kiro 均为精确路径匹配，新 worktree 每次都要预置。
 * opencode（本机版本无目录信任对话框，门槛是其 permission 配置）暂不纳入。全部幂等；单个 CLI 失败只记日志。 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { log } from "./log";

const HOME = process.env.HOME ?? "";

function tomlQuote(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
}

function writeJson(file: string, data: any): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

/** codex：~/.codex/config.toml 追加 [projects."<path>"] trust_level = "trusted"。 */
function trustCodex(dir: string): void {
  const file = path.join(HOME, ".codex", "config.toml");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const section = `[projects.${tomlQuote(dir)}]`;
  if (text.includes(section)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text.trimEnd() + `\n\n${section}\ntrust_level = "trusted"\n`);
}

/** agy：~/.gemini/antigravity-cli/settings.json 的 trustedWorkspaces 数组追加。 */
function trustAgy(dir: string): void {
  const file = path.join(HOME, ".gemini", "antigravity-cli", "settings.json");
  const data = readJson(file);
  const list: string[] = Array.isArray(data.trustedWorkspaces) ? data.trustedWorkspaces : [];
  if (list.includes(dir)) return;
  data.trustedWorkspaces = [...list, dir];
  writeJson(file, data);
}

/** claude：~/.claude.json 的 projects["<path>"].hasTrustDialogAccepted 置 true（保留其余字段）。 */
function trustClaude(dir: string): void {
  const file = path.join(HOME, ".claude.json");
  const data = readJson(file);
  data.projects ??= {};
  const proj = data.projects[dir] ?? {};
  if (proj.hasTrustDialogAccepted) return;
  data.projects[dir] = { ...proj, hasTrustDialogAccepted: true };
  writeJson(file, data);
}

/** kiro：~/.kiro/workspace-roots/<sha256(path) 前 16 位>/permissions.yaml 写 workspaceTrusted。 */
function trustKiro(dir: string): void {
  const hash = crypto.createHash("sha256").update(dir).digest("hex").slice(0, 16);
  const file = path.join(HOME, ".kiro", "workspace-roots", hash, "permissions.yaml");
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("workspaceTrusted: true")) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "rules: []\nworkspaceTrusted: true\n");
}

/** qoder：~/.qoder 与 ~/.qoder-cn 的 settings.json 追加 permissions.trustDirectories（cn/intl 两套安装）。 */
function trustQoder(dir: string): void {
  for (const rel of [".qoder", ".qoder-cn"]) {
    const file = path.join(HOME, rel, "settings.json");
    if (!fs.existsSync(file)) continue;
    const data = readJson(file);
    data.permissions ??= {};
    const list: string[] = Array.isArray(data.permissions.trustDirectories) ? data.permissions.trustDirectories : [];
    if (list.includes(dir)) continue;
    data.permissions.trustDirectories = [...list, dir];
    writeJson(file, data);
  }
}

/** codebuddy：~/.codebuddy/settings.json 追加 trustedDirectories（minimatch glob，可用 父级/** 一次覆盖全部子目录）。 */
function trustCodebuddy(dir: string): void {
  const file = path.join(HOME, ".codebuddy", "settings.json");
  const data = readJson(file);
  const list: string[] = Array.isArray(data.trustedDirectories) ? data.trustedDirectories : [];
  if (list.includes(dir)) return;
  data.trustedDirectories = [...list, dir];
  writeJson(file, data);
}

const REGISTRY: Array<[string, (dir: string) => void]> = [
  ["codex", trustCodex],
  ["agy", trustAgy],
  ["claude", trustClaude],
  ["kiro", trustKiro],
  ["qoder", trustQoder],
  ["codebuddy", trustCodebuddy],
];

export function trustDirForAgents(dir: string): void {
  if (!HOME || !path.isAbsolute(dir)) return;
  const abs = path.resolve(dir);
  for (const [name, fn] of REGISTRY) {
    try {
      fn(abs);
    } catch (e) {
      log(`[trust] ${name} 预置 ${abs} 失败: ${e instanceof Error ? e.message : e}`);
    }
  }
}
