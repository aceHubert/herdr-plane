import fs from "node:fs";
import path from "node:path";
import { sh } from "./sh";

export interface WorktreeSpec {
  repoDir: string;
  worktreePath: string;
  branch: string;
  trunk: string;
}

/** 错误会进入通知和队列，只保留阶段，避免把含凭据的远端地址写入日志。 */
export class WorktreeError extends Error {
  constructor(stage: "invalid" | "conflict" | "fetch" | "resolve" | "add" | "verify") {
    super(`worktree_prepare_failed:${stage}`);
  }
}

/** 拉取和检出可能耗时，等待 Git 时仍允许守护进程响应 Webhook。 */
export async function runGit(repoDir: string, ...args: string[]): Promise<number> {
  const proc = Bun.spawn(["git", "-C", repoDir, ...args], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 120_000,
  });
  return proc.exited;
}

export function gitValue(dir: string, ...args: string[]): string {
  const result = sh(["git", "-C", dir, ...args], 10_000);
  if (result.code !== 0) throw new WorktreeError("verify");
  return result.stdout.trim();
}

function commonDir(dir: string): string {
  const common = gitValue(dir, "rev-parse", "--git-common-dir");
  if (!common) throw new WorktreeError("verify");
  return fs.realpathSync(path.resolve(dir, common));
}

/** 派发、合入目标分支前共用相同的仓库、工作树和工单分支检查。 */
export function matchesWorktree({ repoDir, worktreePath, branch }: WorktreeSpec, sha: string): boolean {
  const root = fs.realpathSync(worktreePath);
  return root !== fs.realpathSync(repoDir)
    && fs.lstatSync(path.join(root, ".git")).isFile()
    && root === fs.realpathSync(gitValue(root, "rev-parse", "--show-toplevel"))
    && commonDir(root) === commonDir(repoDir)
    && gitValue(root, "symbolic-ref", "HEAD") === `refs/heads/${branch}`
    && gitValue(root, "rev-parse", "HEAD") === sha;
}

export function validateWorktreeSpec({ repoDir, worktreePath, branch, trunk }: WorktreeSpec): void {
  if (!path.isAbsolute(worktreePath) || branch === trunk || branch === "main" || branch === "master") {
    throw new WorktreeError("invalid");
  }
  for (const ref of [trunk, branch]) {
    const checked = sh(["git", "-C", repoDir, "check-ref-format", "--branch", ref]);
    if (checked.code !== 0 || checked.stdout.trim() !== ref) throw new WorktreeError("invalid");
  }
}

/** 必须从本次明确拉取的远程分支创建，禁止复用旧引用、已有分支或已有目录。 */
export async function prepareWorktree(spec: WorktreeSpec): Promise<string> {
  const { repoDir, worktreePath, branch, trunk } = spec;
  validateWorktreeSpec(spec);
  if (fs.lstatSync(worktreePath, { throwIfNoEntry: false })
    || sh(["git", "-C", repoDir, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).code === 0) {
    throw new WorktreeError("conflict");
  }

  const remoteRef = `refs/remotes/origin/${trunk}`;
  const fetchCode = await runGit(repoDir, "fetch", "--no-tags", "--no-recurse-submodules", "origin",
    `+refs/heads/${trunk}:${remoteRef}`);
  if (fetchCode !== 0) throw new WorktreeError("fetch");
  const result = sh(["git", "-C", repoDir, "rev-parse", "--verify", `${remoteRef}^{commit}`]);
  const base = result.stdout.trim();
  if (result.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new WorktreeError("resolve");

  // 固定起点，避免检出过程中另一次 fetch 改变分支引用。-b 遇到已有分支会失败。
  const addCode = await runGit(repoDir, "worktree", "add", "-b", branch, worktreePath, base);
  if (addCode !== 0) throw new WorktreeError("add");
  if (!matchesWorktree(spec, base)) throw new WorktreeError("verify");
  return base;
}
