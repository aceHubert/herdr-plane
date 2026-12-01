/** 仓库准备：本地目录搜索（身份以 .git remote 末段为准，目录名可不同，遇 .git 即停不再下钻；
 * WORKSPACE_ROOT 平铺 → SEARCH_ROOTS BFS）→ GitLab clone → 平台检测（App/普通）。
 * 仓库名解析（标签 > 项目 description > 项目名）也在此，供入队与巡检共用。 */
import fs from "node:fs";
import path from "node:path";
import {
  APP_TEMPLATE, DEFAULT_TEMPLATE, SAFE_REPO_RE, SEARCH_MAX_DEPTH, SEARCH_ROOTS, WORKSPACE_ROOT,
} from "./config";
import { dbRun } from "./db";
import { findGitlabCloneUrl } from "./gitlab";
import { log } from "./log";
import { getPlaneProjectInfo } from "./plane";
import { sh } from "./sh";

// ---------------- 本地仓库搜索 ----------------
const REPO_PATH_CACHE = new Map<string, string>();   // repo_name -> 本地主仓目录（正值缓存）
const SKIP_DIRS = new Set([
  "node_modules", "build", "dist", "vendor", "target", "coverage",
  "Pods", "DerivedData", ".worktrees", ".next", ".turbo", ".gradle",
]);

function isGitRepo(dir: string): boolean {
  try { fs.statSync(path.join(dir, ".git")); return true; } catch { return false; }
}

/** 读 .git/config 的 remote URL：优先 origin，否则第一个 remote；读不到返回 null。 */
function readRemoteUrl(gitDir: string): string | null {
  let raw: string;
  try { raw = fs.readFileSync(path.join(gitDir, "config"), "utf8"); } catch { return null; }
  let first: string | null = null;
  let remote: string | null = null;
  for (const line of raw.split("\n")) {
    const t = line.trim();
    const head = t.match(/^\[\s*remote\s+"([^"]+)"\s*]/);
    if (head) { remote = head[1]; continue; }
    if (t.startsWith("[")) { remote = null; continue; }
    const m = remote ? t.match(/^url\s*=\s*(\S+)/i) : null;
    if (!m) continue;
    if (remote === "origin") return m[1];
    first ??= m[1];
  }
  return first;
}

/** remote URL → 仓库末段名：https（可带凭据/端口/尾斜杠）与 ssh（git@host:group/repo.git、ssh://host:port/…）
 * 两种形式都归一到最后一段并去 .git 后缀——同一仓库两种协议的末段相同，比对与协议无关。 */
function remoteRepoName(url: string): string {
  return (url.trim().replace(/\/+$/, "").split(/[\/:]/).pop() ?? "").replace(/\.git$/, "");
}

/** 目录归类：match=目标仓库；repo=是仓库根但不匹配（不再下钻）；dir=普通目录（继续下钻）。
 * 匹配优先比对 .git/config remote URL 的末段（本地目录名可不同）；remote 读不到
 * （worktree 的 .git 文件、未配 remote）退回目录名精确比对，保持旧语义。 */
function classifyDir(dir: string, baseName: string, repoName: string): "match" | "repo" | "dir" {
  const gitPath = path.join(dir, ".git");
  let url: string | null = null;
  try {
    if (fs.statSync(gitPath).isDirectory()) url = readRemoteUrl(gitPath);
  } catch {
    return "dir";  // 无 .git
  }
  const hit = url ? remoteRepoName(url) === repoName : baseName === repoName;
  return hit ? "match" : "repo";
}

/**
 * 解析仓库名到本地主仓目录：
 * ① WORKSPACE_ROOT/<name> 平铺命中；② SEARCH_ROOTS 逐层 BFS（按 remote 末段比对，遇 .git 即边界——
 * 仓库内嵌套的是 submodule/vendor 嵌入仓，不是主仓；命中取最浅并打日志）；
 * ③ 均未命中返回 null（交给 clone 流程）。
 * 只缓存命中结果；未命中保持每次现查，用户手动 clone 后无需重启即可被发现。
 */
function searchRepoDir(repoName: string): string | null {
  const flat = path.join(WORKSPACE_ROOT, repoName);
  if (classifyDir(flat, repoName, repoName) === "match") return flat;
  if (REPO_PATH_CACHE.has(repoName)) return REPO_PATH_CACHE.get(repoName)!;

  const matches: string[] = [];
  for (const root of SEARCH_ROOTS) {
    let level: string[] = [root];
    for (let depth = 0; depth <= SEARCH_MAX_DEPTH && level.length; depth++) {
      const next: string[] = [];
      for (const dir of level) {
        let entries: fs.Dirent[] = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          if (!e.isDirectory() || e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
          const child = path.join(dir, e.name);
          const kind = classifyDir(child, e.name, repoName);
          if (kind === "match") matches.push(child);
          else if (kind === "dir") next.push(child);  // 仓库根不匹配也不下钻
        }
      }
      level = next;
      if (matches.length) break;  // 本层已有命中，浅层优先
    }
  }
  if (!matches.length) return null;
  const found = matches.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length)[0];
  if (matches.length > 1) {
    log(`[search] ${repoName} 命中多个目录，取最浅 ${found}（其余: ${matches.slice(1).join(", ")}）`);
  } else {
    log(`[search] ${repoName} -> ${found}`);
  }
  REPO_PATH_CACHE.set(repoName, found);
  return found;
}

function detectAppPlatforms(repoDir: string): string[] {
  const entries = new Set(fs.readdirSync(repoDir));
  const platforms: string[] = [];
  if ([...entries].some(e => e.endsWith(".xcodeproj") || e.endsWith(".xcworkspace"))
      || entries.has("Podfile") || fs.existsSync(path.join(repoDir, "ios"))) platforms.push("iOS");
  if (["gradlew", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"]
        .some(e => entries.has(e)) || fs.existsSync(path.join(repoDir, "android"))) platforms.push("Android");
  if (["build-profile.json5", "oh-package.json5", "hvigorfile.ts", "hvigorw", "AppScope"]
        .some(e => entries.has(e)) || fs.existsSync(path.join(repoDir, "ohos"))) platforms.push("HarmonyOS");
  if (!platforms.length && entries.has("pubspec.yaml")) platforms.push("Flutter-App");
  return platforms;
}

/** 解析仓库目录（先搜后 clone），并回填 repo_dir / is_app / template / platform_hint。失败返回 false。 */
export async function ensureBindingRepo(row: any): Promise<boolean> {
  let repoDir = isGitRepo(row.repo_dir) ? row.repo_dir : searchRepoDir(row.repo_name);
  if (!repoDir) {
    const cloneUrl = await findGitlabCloneUrl(row.repo_name);
    if (!cloneUrl) {
      log(`[skip] 本地未找到且 GitLab 未搜到仓库: ${row.repo_name}`);
      return false;
    }
    repoDir = path.join(WORKSPACE_ROOT, row.repo_name);
    fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });
    log(`[clone] ${cloneUrl} -> ${repoDir}`);
    const r = sh(["git", "clone", cloneUrl, repoDir], 600000);
    if (r.code !== 0) {
      log(`[warn] clone 失败 ${row.repo_name}: ${r.stderr.slice(0, 200)}`);
      return false;
    }
  }
  if (repoDir !== row.repo_dir) {
    dbRun("UPDATE work_bindings SET repo_dir = ? WHERE id = ?", repoDir, row.id);
    Object.assign(row, { repo_dir: repoDir });
  }
  const platforms = detectAppPlatforms(repoDir);
  const isApp = platforms.length ? 1 : 0;
  const template = isApp ? APP_TEMPLATE : DEFAULT_TEMPLATE;
  const platformHint = platforms.length ? platforms.join("/") : "General";
  dbRun("UPDATE work_bindings SET is_app = ?, template = ?, platform_hint = ? WHERE id = ?",
        isApp, template, platformHint, row.id);
  Object.assign(row, { is_app: isApp, template, platform_hint: platformHint });
  return true;
}

// ---------------- 仓库名解析 ----------------

/** 取 repo 声明的末段（repo:group/name → name），供本地 WORKSPACE_ROOT 定位。 */
export function repoCandidateFrom(raw: string): string {
  return raw.trim().split("/").pop() ?? "";
}

/** 优先 repo:xxx 标签；其次项目 description 中的 repo: 声明（项目级默认）；最后项目名（须与 GitLab Path 一致）。 */
export async function repoNameFromLabels(wsKey: string, labelNames: Set<string>, projectId: string): Promise<string | null> {
  for (const name of labelNames) {
    if (name.startsWith("repo:")) {
      const candidate = repoCandidateFrom(name.split(":", 2)[1] ?? "");  // repo:group/name → 取末段
      if (SAFE_REPO_RE.test(candidate)) return candidate;
    }
  }
  const info = await getPlaneProjectInfo(wsKey, projectId);
  if (!info) return null;
  const m = info.description.match(/repo[:：]\s*([A-Za-z0-9._\-/]+)/);
  if (m) {
    const candidate = repoCandidateFrom(m[1]);
    if (SAFE_REPO_RE.test(candidate)) return candidate;
    log(`[warn] 项目 description 的 repo 声明非法：${m[1]}`);
  }
  return SAFE_REPO_RE.test(info.name) ? info.name : null;
}
