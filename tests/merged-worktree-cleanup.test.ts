import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { gitSync, runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

/** 真实 Git 工作树，队列和 hc 都隔离在测试目录。 */
function fixture(root: string, name = "demo-7") {
  const repo = path.join(root, "demo");
  const wt = path.join(root, ".worktrees", "demo", name);
  gitSync(["init", "-b", "main", repo], root);
  fs.writeFileSync(path.join(repo, "source"), "提交内容");
  fs.writeFileSync(path.join(repo, ".gitignore"), "build/\n");
  gitSync(["add", "."], repo);
  gitSync(["commit", "-m", "base"], repo);
  gitSync(["worktree", "add", "-b", "feat/" + name, wt], repo);
  const env = {
    QUEUE_DB: path.join(root, "jobs.db"), ARTIFACTS_ROOT: path.join(root, "artifacts"),
    WORKSPACE_ROOT: root, REPO: repo, WT: wt,
    HC_BIN: writeExecutableScript(root, "mock-hc", "#!/bin/sh\necho '{\"terminals\":[]}'\n"),
  };
  const run = (script: string) => {
    const res = runIsolated(`
      import { dbGet, dbRun, initDb } from "./src/db.ts";
      import { handleGitlabMrEvent } from "./src/gitlab.ts";
      import { reapUnrecycledTerminalBindings } from "./src/patrol.ts";
      import { bindingArtifactDir, ensureLoopStateForBinding, markIdleRecycled, readLoopState } from "./src/review_protocol.ts";
      initDb();
      const insert = status => dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at, started_at, gitlab_project_id, mr_iid) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi7", "p", "demo-7", "demo", process.env.REPO, process.env.WT, "feat/${name}", "plane-${name}", "plane-orchestrator", status, 1, 2, 42, 7
      );
      const get = () => dbGet("SELECT * FROM work_bindings WHERE id = 1");
      if (!get()) insert("mr_open");
      const dir = bindingArtifactDir(1);
      ensureLoopStateForBinding(dir, get());
      const merge = (id = 42, iid = 7) => handleGitlabMrEvent({
        project: { id, path: "demo" },
        object_attributes: { action: "merge", iid, source_branch: "feat/${name}" },
      });
      ${script}
      const state = readLoopState(dir);
      console.log(JSON.stringify({
        status: get().status,
        terminal: Boolean(state.idle_window?.recycled_at),
        recycled: Boolean(state.worktree_recycled_at),
      }));
    `, env);
    assert.equal(res.exitCode, 0, res.stderr + res.stdout);
    return res.json();
  };
  return { repo, wt, run };
}

test("MR 合并后回收工作树和构建产物，重复通知与巡检不删除后来复用同一路径的工作树", () => {
  withTempDir("merge-clean-", root => {
    const { repo, wt, run } = fixture(root);
    fs.mkdirSync(path.join(wt, "build"));
    fs.writeFileSync(path.join(wt, "build", "out"), "cache");
    assert.equal(run("await merge(43); await merge(42, 8);").status, "mr_open");
    assert.ok(fs.existsSync(wt));
    assert.deepEqual(run("await merge();"), { status: "merged", terminal: true, recycled: true });
    assert.equal(fs.existsSync(wt), false);
    assert.equal(gitSync(["branch", "--list", "feat/demo-7"], repo), "");
    assert.equal(fs.readFileSync(path.join(repo, "source"), "utf8"), "提交内容");
    gitSync(["worktree", "add", "-b", "feat/demo-7", wt], repo);
    run("await merge(); reapUnrecycledTerminalBindings([]);");
    assert.ok(fs.existsSync(wt));
  });
});

test("回收精确核对绑定后缀，保留同编号但后缀不符的工作树", () => {
  for (const suffix of ["e35ca4", "1f4932"]) {
    withTempDir("merge-suffix-", root => {
      const { wt, run } = fixture(root, "demo-7-" + suffix);
      const expected = suffix === "e35ca4";
      const setup = expected ? "" : "dbRun(\"UPDATE work_bindings SET branch = 'feat/demo-7-e35ca4'\");";
      assert.equal(run(setup + "await merge(); reapUnrecycledTerminalBindings([]);").recycled, expected);
      assert.equal(fs.existsSync(wt), !expected);
    });
  }
});

test("受阻返修在 MR 合并时保留未推送工作树，确认已推送后巡检可回收", () => {
  withTempDir("merge-blocked-", root => {
    const { repo, wt, run } = fixture(root);
    const result = run(`
      import { startMrFixBatch, failMrFixBatch } from "./src/review_protocol.ts";
      import { cleanupBindingWorkspace } from "./src/cleanup.ts";
      startMrFixBatch(dir, { batchId: "b7", noteIds: [1], mode: "reuse", workerTerminalId: "t7" });
      failMrFixBatch(dir, { batchId: "b7", reason: "device_busy" });
      dbRun("UPDATE work_bindings SET status = 'blocked', needs_human = 1");
      cleanupBindingWorkspace(get());
      reapUnrecycledTerminalBindings([]);
    `);
    assert.deepEqual(result, { status: "blocked", terminal: false, recycled: false });
    gitSync(["update-ref", "refs/remotes/origin/feat/demo-7", "HEAD"], repo);
    fs.writeFileSync(path.join(wt, "source"), "本地返修");
    gitSync(["commit", "-am", "本地返修"], wt);
    assert.deepEqual(run("await merge(); reapUnrecycledTerminalBindings([]);"), {
      status: "merged", terminal: true, recycled: false,
    });
    assert.equal(fs.readFileSync(path.join(wt, "source"), "utf8"), "本地返修");
    gitSync(["update-ref", "refs/remotes/origin/feat/demo-7", "HEAD"], wt);
    assert.equal(run("reapUnrecycledTerminalBindings([]);").recycled, true);
    assert.equal(fs.existsSync(wt), false);
  });
});

test("Git 回收失败保留未提交与未跟踪文件，终端已回收且 hc 暂不可用时仍可重试", () => {
  withTempDir("merge-dirty-", root => {
    const { wt, run } = fixture(root);
    const source = path.join(wt, "source");
    fs.writeFileSync(source, "本地改动");
    assert.deepEqual(run("await merge();"), { status: "merged", terminal: true, recycled: false });
    assert.equal(fs.readFileSync(source, "utf8"), "本地改动");
    fs.writeFileSync(source, "提交内容");
    const draft = path.join(wt, "draft");
    fs.writeFileSync(draft, "草稿");
    assert.equal(run("reapUnrecycledTerminalBindings([]);").recycled, false);
    assert.equal(fs.readFileSync(draft, "utf8"), "草稿");
    fs.renameSync(draft, path.join(root, "draft"));
    assert.equal(run("reapUnrecycledTerminalBindings(null);").recycled, true);
    assert.equal(fs.existsSync(wt), false);
  });
});

test("历史已合并的工单主仓记录失效时，根据 Git 工作树关联找回主仓", () => {
  withTempDir("merge-moved-", root => {
    const { wt, run } = fixture(root);
    const result = run(`
      markIdleRecycled(dir, { reason: "idle_timeout" });
      dbRun("UPDATE work_bindings SET status = 'merged', repo_dir = ?", process.env.REPO + "-old");
      reapUnrecycledTerminalBindings([]);
    `);
    assert.equal(result.recycled, true);
    assert.equal(fs.existsSync(wt), false);
  });
});

test("巡检保护后续绑定占用的工作树、错误分支和主仓路径", () => {
  withTempDir("merge-protect-", root => {
    const { repo, wt, run } = fixture(root);
    const result = run(`
      dbRun("UPDATE work_bindings SET status = 'merged'");
      insert("working");
      reapUnrecycledTerminalBindings([]);
    `);
    assert.equal(result.recycled, false);
    assert.ok(fs.existsSync(wt));
    gitSync(["checkout", "-b", "other"], wt);
    assert.equal(run(`
      dbRun("UPDATE work_bindings SET worktree_path = 'elsewhere' WHERE id = 2");
      reapUnrecycledTerminalBindings([]);
    `).recycled, false);
    assert.ok(fs.existsSync(wt));
    assert.equal(run(`
      dbRun("UPDATE work_bindings SET worktree_path = repo_dir WHERE id = 1");
      reapUnrecycledTerminalBindings([]);
    `).recycled, false);
    assert.ok(fs.existsSync(path.join(repo, "source")));
  });
});
