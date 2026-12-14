import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { gitSync, REPO_ROOT, runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

function dispatch(root: string) {
  const calls = path.join(root, "run.args");
  const mockHc = writeExecutableScript(root, "mock-hc", `#!/bin/sh
case "$1" in
  ls) echo '{"terminals":[]}' ;;
  run)
    printf '%s\\0' "$@" >> "$RUN_ARGS"
    while [ "$#" -gt 0 ] && [ "$1" != "--cwd" ]; do shift; done
    git -C "$2" symbolic-ref --short HEAD > "$RUN_ARGS.branch"
    git -C "$2" rev-parse HEAD > "$RUN_ARGS.sha"
    ;;
esac
`);
  const env = {
    QUEUE_DB: path.join(root, "jobs.db"), WORKSPACE_ROOT: root, HC_BIN: mockHc, RUN_ARGS: calls,
    PLANE_WORKSPACES: JSON.stringify({ test: { secret: "test-signature" } }),
  };
  const result = runIsolated(`
    import { createHmac } from "node:crypto";
    import { initDb, dbGet } from "./src/db.ts";
    import { handlePlane } from "./src/webhooks.ts";
    import { dispatchWorking } from "./src/orchestrator.ts";
    initDb();
    const body = JSON.stringify({
      event: "workitem.updated", previous_attributes: { labels: [] },
      data: { project: "p1", id: "wi1", sequence_id: 7, labels: [{ name: "agent-ready" }, { name: "repo:demo" }] },
    });
    const signature = createHmac("sha256", "test-signature").update(body).digest("hex");
    const res = await handlePlane(new Request("http://localhost/webhooks/plane", {
      method: "POST", body, headers: { "x-plane-signature": signature },
    }), "test");
    if (!res.ok) throw new Error(await res.text());
    await new Promise(resolve => setImmediate(resolve));
    await dispatchWorking();
    console.log(JSON.stringify(dbGet("SELECT * FROM work_bindings WHERE ident = 'demo-7'")));
  `, env);
  assert.equal(result.exitCode, 0, result.stderr + result.stdout);
  return { row: result.json(), calls, env };
}

/** 向隔离队列投递同一条 MR 事件，核对正常交付与未派发的同名分支。 */
function openMr(env: Record<string, string>) {
  const result = runIsolated(`
    import { initDb, dbGet } from "./src/db.ts";
    import { handleGitlabMrEvent } from "./src/gitlab.ts";
    initDb();
    await handleGitlabMrEvent({
      project: { id: 42, path: "demo" },
      object_attributes: { action: "open", iid: 8, source_branch: "feat/demo-7", url: "https://git.example/demo/8" },
    });
    console.log(JSON.stringify(dbGet("SELECT status, mr_iid FROM work_bindings WHERE ident = 'demo-7'")));
  `, env);
  assert.equal(result.exitCode, 0, result.stderr);
  return result.json();
}

function cloneProject(root: string) {
  const origin = path.join(root, "origin");
  const repo = path.join(root, "demo");
  gitSync(["init", "-b", "master", origin], root);
  gitSync(["commit", "--allow-empty", "-m", "initial"], origin);
  gitSync(["clone", origin, repo], root);
  gitSync(["commit", "--allow-empty", "-m", "remote update"], origin);
  return { origin, repo };
}

test("dispatchWorking：从最新远程提交建工单分支后，在 worktree 内启动开发会话", () => {
  withTempDir("dispatch-worktree-", root => {
    const { origin, repo } = cloneProject(root);
    const { row, calls, env } = dispatch(root);
    assert.equal(row.status, "working", row.fail_reason);
    assert.equal(row.trunk, "master");
    const args = fs.readFileSync(calls, "utf8").split("\0");
    const prompt = args.at(-2)!;
    const remoteSha = gitSync(["rev-parse", "HEAD"], origin);
    assert.equal(args[args.indexOf("--cwd") + 1], row.worktree_path);
    assert.equal(fs.readFileSync(calls + ".branch", "utf8").trim(), "feat/demo-7");
    assert.equal(fs.readFileSync(calls + ".sha", "utf8").trim(), remoteSha);
    assert.equal(gitSync(["branch", "--show-current"], repo), "master");
    assert.ok(prompt.includes(remoteSha));
    assert.match(prompt, /逐条复核.*\[BLOCKING\].*start-fix/);
    assert.match(prompt, /prepare-delivery.*--verdict fail --needs-human.*mr create/);
    assert.doesNotMatch(prompt, /git worktree add/);
    assert.deepEqual(openMr(env), { status: "mr_open", mr_iid: 8 });
  });
});

test("首次验收受阻：沿用首轮 SHA 和失败报告建 MR，Webhook 绑定后保留人工标记", () => {
  withTempDir("dispatch-human-", root => {
    cloneProject(root);
    const { row, env } = dispatch(root);
    const wt = row.worktree_path;
    fs.writeFileSync(path.join(wt, "feature.txt"), "feature\n");
    gitSync(["add", "feature.txt"], wt);
    gitSync(["commit", "-m", "feat: demo"], wt);
    const sha = gitSync(["rev-parse", "HEAD"], wt);
    const result = runIsolated(`
      import assert from "node:assert/strict";
      import { initDb, dbGet } from "./src/db.ts";
      import { handleGitlabMrEvent } from "./src/gitlab.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import * as rp from "./src/review_protocol.ts";
      initDb();
      const row = dbGet("SELECT * FROM work_bindings WHERE ident = 'demo-7'");
      const dir = rp.bindingArtifactDir(row.id);
      const sha = process.env.TEST_SHA;
      const reportPath = rp.defaultReportPath(dir, 1, 1);
      rp.recordReviewRequest(dir, { round: 1, attempt: 1, sha, reviewerId: "t2" });
      rp.writeReportAtomic(reportPath, {
        bindingId: row.id, workItem: row.ident, round: 1, attempt: 1, commit: sha,
        reviewer: "t2", verdict: "FAIL", summary: "无法完成真机验收", issues: "- [BLOCKING] 无在线真机",
      });
      const report = rp.verifyAndRecordReport(dir, { reportPath, fromReviewerId: "t2" });
      assert.equal(report.status, "accepted");
      assert.equal(report.next_action, "fix");
      // 模拟主会话确认无法通过仓库修改解决，直接准备人工交付。
      assert.equal(rp.prepareDelivery(dir, {
        sha: report.sha, verdict: report.verdict, round: report.round, reportPath: report.report_path, needsHuman: true,
      }).ok, true);
      const url = "https://git.example/demo/8";
      await handleGitlabMrEvent({
        project: { id: 42, path: "demo" },
        object_attributes: { action: "open", iid: 8, source_branch: row.branch, url,
          description: "Plane-Binding: " + row.id, last_commit: { id: sha } },
      });
      const state = rp.recordDeliveredMr(dir, { mrIid: 8, mrUrl: url });
      assert.equal(state.delivery.needs_human, true);
      assert.equal(state.delivery.report_path, reportPath);
      assert.equal(state.delivery.verdict, "fail");
      assert.equal(state.delivery.sha, sha);
      assert.equal(state.history.length, 1);
      assert.equal(state.pending_request, null);
      assert.ok(!state.last_passed_sha);
      await reconcileAutoMergeReview({
        terminals: [], autoMergeDelaySec: 0,
        getMergeRequestReviewStateFn: async () => assert.fail("人工交付不应触发自动审核轮询"),
      });
      assert.equal(rp.readLoopState(dir).auto_review.abort_reason, "binding_needs_human");
      console.log(JSON.stringify(dbGet("SELECT status, mr_iid, needs_human FROM work_bindings WHERE id = ?", row.id)));
    `, { ...env, TEST_SHA: sha, AUTO_MERGE_ENABLED: "1" });
    assert.equal(result.exitCode, 0, result.stderr + result.stdout);
    assert.deepEqual(result.json(), { status: "mr_open", mr_iid: 8, needs_human: 1 });
  });
});

test("dispatchWorking：源仓库不可达时拒绝使用旧 origin/master，不在主仓启动会话", () => {
  withTempDir("dispatch-fetch-failed-", root => {
    const { repo } = cloneProject(root);
    gitSync(["remote", "set-url", "origin", path.join(root, "offline")], repo);
    assert.equal(gitSync(["rev-parse", "origin/master"], repo), gitSync(["rev-parse", "HEAD"], repo));
    const { row, calls } = dispatch(root);
    assert.equal(row.status, "failed");
    assert.equal(row.needs_human, 1);
    assert.match(row.fail_reason, /^worktree_prepare_failed:fetch/);
    assert.equal(fs.existsSync(calls), false);
    assert.equal(fs.existsSync(row.worktree_path), false);
    assert.equal(gitSync(["branch", "--list", row.branch], repo), "");
  });
});

test("herdr-ctl retry：准备冲突后重新入队，保留预先存在的同名 worktree、分支和未提交文件", () => {
  withTempDir("dispatch-retry-", root => {
    const { repo } = cloneProject(root);
    const worktree = path.join(root, ".worktrees", "demo", "demo-7");
    gitSync(["worktree", "add", "-b", "feat/demo-7", worktree, "master"], repo);
    const marker = path.join(worktree, "draft.txt");
    fs.writeFileSync(marker, "人工修改");
    const { row, calls, env } = dispatch(root);
    assert.equal(row.status, "failed");
    assert.equal(row.fail_reason, "worktree_prepare_failed:conflict");
    assert.equal(fs.existsSync(calls), false);
    assert.deepEqual(openMr(env), { status: "failed", mr_iid: null });

    const retry = Bun.spawnSync([process.execPath, "--no-env-file", "bin/herdr-ctl.ts", "retry", String(row.id)], {
      cwd: REPO_ROOT,
      env: { ...env, PATH: process.env.PATH, HOME: root },
    });
    assert.equal(retry.exitCode, 0, retry.stderr.toString());
    const check = runIsolated(`
      import { openDb } from "./bin/herdr-ctl.ts";
      console.log(JSON.stringify(openDb().query("SELECT status FROM work_bindings WHERE ident = 'demo-7'").get()));
    `, env);
    assert.equal(check.exitCode, 0, check.stderr);
    assert.equal(check.json().status, "queued");
    assert.equal(fs.readFileSync(marker, "utf8"), "人工修改");
    assert.equal(gitSync(["symbolic-ref", "--short", "HEAD"], worktree), "feat/demo-7");
    assert.equal(gitSync(["rev-parse", "feat/demo-7"], repo), gitSync(["rev-parse", "master"], repo));
  });
});
