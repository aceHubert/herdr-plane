import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ensureSafeProcessEnv, gitSync, withTempDir, writeExecutableScript } from "./_helpers.ts";

ensureSafeProcessEnv();
const { prepareWorktree } = await import("../src/worktree.ts");

/** 让两个真实仓库通过本地路径通信，所有 Git 操作都在临时目录内完成。 */
function makeRepos(root: string) {
  const origin = path.join(root, "origin");
  const repoDir = path.join(root, "repo");
  const worktreePath = path.join(root, "worktrees", "demo-1");
  gitSync(["init", "-b", "master", origin], root);
  fs.writeFileSync(path.join(origin, "demo.txt"), "base\n");
  gitSync(["add", "demo.txt"], origin);
  gitSync(["commit", "-m", "base"], origin);
  gitSync(["clone", origin, repoDir], root);
  return { origin, task: { repoDir, worktreePath, branch: "feat/demo-1", trunk: "master" } };
}

test("prepareWorktree：以远端最新提交创建工单分支，保留本地主分支、暂存区和未提交内容", async () => {
  await withTempDir("herdr-base-", async root => {
    const { origin, task } = makeRepos(root);
    const { repoDir, worktreePath, branch } = task;
    fs.writeFileSync(path.join(origin, "demo.txt"), "remote\n");
    gitSync(["commit", "-am", "remote"], origin);
    const remoteHead = gitSync(["rev-parse", "HEAD"], origin);

    const file = path.join(repoDir, "demo.txt");
    fs.writeFileSync(file, "local\n");
    gitSync(["commit", "-am", "local"], repoDir);
    const localHead = gitSync(["rev-parse", "HEAD"], repoDir);
    fs.writeFileSync(file, "staged\n");
    gitSync(["add", "demo.txt"], repoDir);
    fs.writeFileSync(file, "dirty\n");
    assert.notEqual(gitSync(["rev-parse", "origin/master"], repoDir), remoteHead);

    const base = await prepareWorktree(task);

    assert.equal(base, remoteHead);
    assert.equal(gitSync(["branch", "--show-current"], worktreePath), branch);
    assert.equal(gitSync(["rev-parse", "HEAD"], worktreePath), remoteHead);
    assert.equal(gitSync(["rev-parse", "origin/master"], worktreePath), remoteHead);
    assert.equal(fs.readFileSync(path.join(worktreePath, "demo.txt"), "utf8"), "remote\n");
    assert.equal(gitSync(["branch", "--show-current"], repoDir), "master");
    assert.equal(gitSync(["rev-parse", "HEAD"], repoDir), localHead);
    assert.equal(gitSync(["show", ":demo.txt"], repoDir), "staged");
    assert.equal(fs.readFileSync(file, "utf8"), "dirty\n");
  });
});

for (const failure of ["远端不可达", "远端主分支已删除"]) {
  test(`prepareWorktree：${failure}时拒绝使用本地缓存的 origin/master`, async () => {
    await withTempDir("herdr-fetch-", async root => {
      const { origin, task } = makeRepos(root);
      if (failure === "远端不可达") {
        gitSync(["remote", "set-url", "origin", path.join(root, "missing")], task.repoDir);
      } else {
        // 普通 fetch 可以成功，但如果没有明确拉取 master，本地会留下旧引用。
        gitSync(["branch", "-m", "main"], origin);
      }
      assert.ok(gitSync(["rev-parse", "--verify", "origin/master"], task.repoDir));
      await assert.rejects(prepareWorktree(task), /worktree_prepare_failed:fetch/);
      assert.equal(fs.existsSync(task.worktreePath), false);
      assert.equal(gitSync(["branch", "--list", task.branch], task.repoDir), "");
      assert.equal(gitSync(["branch", "--show-current"], task.repoDir), "master");
    });
  });
}

test("prepareWorktree：已有工单分支拒绝重置，已有目录拒绝覆盖", async () => {
  await withTempDir("herdr-conflict-", async root => {
    const { origin, task } = makeRepos(root);
    gitSync(["branch", task.branch], task.repoDir);
    const oldHead = gitSync(["rev-parse", task.branch], task.repoDir);
    gitSync(["commit", "--allow-empty", "-m", "new remote head"], origin);
    await assert.rejects(prepareWorktree(task), /worktree_prepare_failed:conflict/);
    assert.equal(gitSync(["rev-parse", task.branch], task.repoDir), oldHead);
    assert.equal(fs.existsSync(task.worktreePath), false);

    fs.mkdirSync(task.worktreePath, { recursive: true });
    const existing = path.join(task.worktreePath, "existing.txt");
    fs.writeFileSync(existing, "keep");
    const other = { ...task, branch: "feat/demo-2" };
    await assert.rejects(prepareWorktree(other), /worktree_prepare_failed:conflict/);
    assert.equal(fs.readFileSync(existing, "utf8"), "keep");
    assert.equal(gitSync(["branch", "--list", other.branch], task.repoDir), "");
  });
});

test("prepareWorktree：拒绝非法分支名和把主分支当作工单分支", async () => {
  await withTempDir("herdr-ref-", async root => {
    const { task } = makeRepos(root);
    for (const invalid of [
      { branch: "-f" }, { branch: "feat/../x" }, { branch: task.trunk },
      { trunk: "master:refs/heads/unexpected" },
    ]) {
      await assert.rejects(prepareWorktree({ ...task, ...invalid }), /worktree_prepare_failed:invalid/);
      assert.equal(fs.existsSync(task.worktreePath), false);
    }
    assert.equal(gitSync(["branch", "--list"], task.repoDir), "* master");
  });
});

test("prepareWorktree：检出钩子改变工单分支的提交后拒绝派发", async () => {
  await withTempDir("herdr-checkout-", async root => {
    const { origin, task } = makeRepos(root);
    const before = gitSync(["rev-parse", "HEAD"], task.repoDir);
    gitSync(["commit", "--allow-empty", "-m", "next"], origin);
    const hooks = path.join(root, "hooks");
    gitSync(["config", "core.hooksPath", hooks], task.repoDir);
    // 保留工单分支名，让钩子成功返回，但把新 worktree 的 HEAD 移到上一个提交。
    writeExecutableScript(hooks, "post-checkout", "#!/bin/sh\ngit update-ref HEAD HEAD^\n");
    await assert.rejects(prepareWorktree(task), /worktree_prepare_failed:verify/);
    assert.equal(gitSync(["rev-parse", "HEAD"], task.repoDir), before);
    assert.equal(gitSync(["branch", "--show-current"], task.repoDir), "master");
  });
});
