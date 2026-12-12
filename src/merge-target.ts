import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sh } from "./sh";
import { gitValue, matchesWorktree, runGit, validateWorktreeSpec, type WorktreeSpec } from "./worktree";

type MergeTarget = WorktreeSpec & { sha: string };

type SyncResult =
  | { status: "ready" }
  | { status: "pushed"; sha: string }
  | { status: "cancelled" }
  | { status: "failed"; reason: string; summary: string };

function failed(reason: string, summary: string): SyncResult {
  return { status: "failed", reason, summary };
}

function cleanWorktree(spec: MergeTarget, expected: string): boolean {
  return matchesWorktree(spec, expected)
    && gitValue(spec.worktreePath, "status", "--porcelain", "--untracked-files=normal") === "";
}

/** 在独立的临时工作树合入最新目标分支，只在远程正常接受推送后快进工单分支。 */
export async function syncMergeTarget(spec: MergeTarget, beforePush: () => Promise<boolean>): Promise<SyncResult> {
  const { repoDir, worktreePath, branch, trunk, sha } = spec;
  const mismatch = failed("auto_review_sync_worktree", "工单工作树的仓库、分支、提交或工作区状态与待审 MR 不符");
  try {
    validateWorktreeSpec(spec);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return mismatch;

    const refs = [branch, trunk].map(ref => `+refs/heads/${ref}:refs/remotes/origin/${ref}`);
    if (await runGit(repoDir, "fetch", "--no-tags", "--no-recurse-submodules", "origin", ...refs) !== 0) {
      return failed("auto_review_sync_fetch", "无法拉取 MR 源分支和目标分支，请检查远端分支和访问权限");
    }
    const remoteHead = (ref: string) => gitValue(repoDir, "rev-parse", "--verify", `refs/remotes/origin/${ref}^{commit}`);
    if (remoteHead(branch) !== sha || !cleanWorktree(spec, sha)) return mismatch;
    const target = remoteHead(trunk);
    const ancestry = sh(["git", "-C", repoDir, "merge-base", "--is-ancestor", target, sha]);
    if (ancestry.code === 0) return { status: "ready" };
    if (ancestry.code !== 1) return failed("auto_review_sync_base", "无法核对源分支和目标分支的提交关系");

    // 临时工作树使用游离 HEAD。冲突、人工抢占或拒绝推送时，工单工作树保留原提交。
    const temp = path.join(os.tmpdir(), `herdr-merge-${randomUUID()}`);
    try {
      if (await runGit(repoDir, "worktree", "add", "--detach", temp, sha) !== 0) {
        return failed("auto_review_sync_temp", "无法创建审核前合并用的临时工作树");
      }
      const code = await runGit(temp, "merge", "--no-ff", "-m", `Merge origin/${trunk} into ${branch}`, target);
      if (code !== 0) {
        if (gitValue(temp, "ls-files", "--unmerged")) return failed("mr_conflict", "目标分支与 MR 源分支存在合并冲突");
        return failed("auto_review_sync_merge", "自动合入目标分支失败，请检查 Git 配置和合并钩子");
      }
      const [merged, ...parents] = gitValue(temp, "rev-list", "--parents", "-1", "HEAD").split(" ");
      if (parents.length !== 2 || parents[0] !== sha || parents[1] !== target) {
        return failed("auto_review_sync_verify", "合并提交的父提交与待审分支不符");
      }
      if (!await beforePush()) return { status: "cancelled" };
      if (!cleanWorktree(spec, sha) || remoteHead(branch) !== sha || remoteHead(trunk) !== target) return mismatch;
      if (await runGit(repoDir, "push", "--no-follow-tags", "origin", `${merged}:refs/heads/${branch}`) !== 0) {
        return failed("auto_review_sync_push", "合并提交推送到 MR 源分支失败，请核对远程提交和推送权限");
      }
      if (!cleanWorktree(spec, sha) || await runGit(worktreePath, "merge", "--ff-only", "--no-overwrite-ignore", merged) !== 0
        || !cleanWorktree(spec, merged)) {
        return failed("auto_review_sync_checkout", "已推送合并提交，但工单工作树未能安全快进到新提交");
      }
      return { status: "pushed", sha: merged };
    } finally {
      // 只回收本轮创建的临时树，冲突时其中可能仍有未合并的索引。
      if (fs.existsSync(path.join(temp, ".git")) && await runGit(repoDir, "worktree", "remove", "--force", temp) !== 0) {
        throw new Error("临时树回收失败");
      }
    }
  } catch {
    return failed("auto_review_sync_failed", "审核前同步目标分支异常，请核对仓库、工作树及 Git 状态");
  }
}
