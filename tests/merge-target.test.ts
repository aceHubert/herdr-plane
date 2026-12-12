import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { syncMergeTarget } from "../src/merge-target.ts";
import { gitSync, withTempDir, writeExecutableScript } from "./_helpers.ts";

/** 所有分支和推送均局限在临时目录里的两个本地 Git 仓库。 */
function setup(root: string, conflict = false) {
  const origin = path.join(root, "origin");
  const repoDir = path.join(root, "repo");
  const worktreePath = path.join(root, "task");
  const trunk = "main", branch = "feat/task";
  gitSync(["init", "-b", trunk, origin], root);
  fs.writeFileSync(path.join(origin, "base.txt"), "base\n");
  gitSync(["add", "base.txt"], origin);
  gitSync(["commit", "-m", "base"], origin);
  gitSync(["clone", origin, repoDir], root);
  gitSync(["config", "user.name", "Test"], repoDir);
  gitSync(["config", "user.email", "test@example.invalid"], repoDir);
  gitSync(["worktree", "add", "-b", branch, worktreePath], repoDir);
  fs.writeFileSync(path.join(worktreePath, "task.txt"), "task\n");
  gitSync(["add", "task.txt"], worktreePath);
  gitSync(["commit", "-m", "task"], worktreePath);
  gitSync(["push", "origin", branch], worktreePath);
  const sha = gitSync(["rev-parse", "HEAD"], worktreePath);
  const file = conflict ? "task.txt" : "target.txt";
  fs.writeFileSync(path.join(origin, file), "target\n");
  gitSync(["add", file], origin);
  gitSync(["commit", "-m", "target"], origin);
  const target = gitSync(["rev-parse", "HEAD"], origin);
  return { origin, target, spec: { repoDir, worktreePath, branch, trunk, sha } };
}

test("审核前将最新目标提交合入工单，推送后本地快进，重跑不再产生合并提交", async () => {
  await withTempDir("merge-target-", async root => {
    const { spec, origin, target } = setup(root);
    const main = gitSync(["rev-parse", "HEAD"], spec.repoDir);
    let checks = 0;
    const result = await syncMergeTarget(spec, async () => { checks++; return true; });
    assert.equal(result.status, "pushed", JSON.stringify(result));
    assert.equal(checks, 1);
    assert.equal(gitSync(["rev-parse", spec.branch], origin), result.sha);
    assert.equal(gitSync(["rev-parse", "HEAD"], spec.worktreePath), result.sha);
    assert.equal(gitSync(["show", "-s", "--format=%P", result.sha], origin), `${spec.sha} ${target}`);
    assert.equal(gitSync(["rev-parse", spec.trunk], origin), target);
    assert.equal(gitSync(["rev-parse", "HEAD"], spec.repoDir), main);
    assert.equal(fs.readFileSync(path.join(spec.worktreePath, "target.txt"), "utf8"), "target\n");
    assert.equal(gitSync(["worktree", "list"], spec.repoDir).split("\n").length, 2);
    const second = await syncMergeTarget({ ...spec, sha: result.sha }, async () => { checks++; return true; });
    assert.deepEqual(second, { status: "ready" });
    assert.equal(checks, 1);
  });
});

for (const scenario of ["冲突", "人工抢占", "拒绝推送"]) {
  test(`审核前自动合入遇到${scenario}时，保留源提交并清理临时树`, async () => {
    await withTempDir("merge-stop-", async root => {
      const { spec, origin } = setup(root, scenario === "冲突");
      if (scenario === "拒绝推送") {
        writeExecutableScript(path.join(origin, ".git", "hooks"), "pre-receive", "#!/bin/sh\nexit 1\n");
      }
      const result = await syncMergeTarget(spec, async () => scenario !== "人工抢占");
      if (scenario === "人工抢占") assert.equal(result.status, "cancelled");
      else {
        assert.equal(result.status, "failed");
        assert.equal(result.reason, scenario === "冲突" ? "mr_conflict" : "auto_review_sync_push");
      }
      assert.equal(gitSync(["rev-parse", spec.branch], origin), spec.sha);
      assert.equal(gitSync(["rev-parse", "HEAD"], spec.worktreePath), spec.sha);
      assert.equal(gitSync(["status", "--porcelain"], spec.worktreePath), "");
      assert.equal(gitSync(["worktree", "list"], spec.repoDir).split("\n").length, 2);
    });
  });
}

test("审核前拒绝主仓、错误分支、脏工单和已被改写的远程源分支", async () => {
  await withTempDir("merge-guard-", async root => {
    const { spec, origin, target } = setup(root);
    let checks = 0;
    const check = async () => { checks++; return true; };
    assert.equal((await syncMergeTarget({ ...spec, worktreePath: spec.repoDir }, check)).status, "failed");
    assert.equal((await syncMergeTarget({ ...spec, branch: spec.trunk }, check)).status, "failed");
    const draft = path.join(spec.worktreePath, "task.txt");
    fs.writeFileSync(draft, "draft\n");
    assert.equal((await syncMergeTarget(spec, check)).status, "failed");
    assert.equal(fs.readFileSync(draft, "utf8"), "draft\n");
    fs.writeFileSync(draft, "task\n");
    gitSync(["update-ref", `refs/heads/${spec.branch}`, target], origin);
    assert.equal((await syncMergeTarget(spec, check)).status, "failed");
    assert.equal(checks, 0);
    assert.equal(gitSync(["rev-parse", spec.branch], origin), target);
    assert.equal(gitSync(["rev-parse", "HEAD"], spec.worktreePath), spec.sha);
  });
});
