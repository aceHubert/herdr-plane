import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { gitSync, REPO_ROOT, runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

function dispatch(root: string, busy = false, conflict = false) {
  const calls = path.join(root, "run.args");
  const mockHc = writeExecutableScript(root, "mock-hc", `#!/bin/sh
case "$1" in
  ls) echo '{"terminals":[{"address":"t9","name":"plane-other","state":"live","status":"working"}]}' ;;
  rm) echo "$2" >> "$RUN_ARGS.removed" ;;
  run)
    printf '%s\\0' "$@" >> "$RUN_ARGS"
    while [ "$#" -gt 0 ] && [ "$1" != "--cwd" ]; do shift; done
    git -C "$2" symbolic-ref --short HEAD > "$RUN_ARGS.branch"
    git -C "$2" rev-parse HEAD > "$RUN_ARGS.sha"
    echo '{"address":"t2","first_message":{"sent":true}}'
    ;;
esac
`);
  const env = {
    QUEUE_DB: path.join(root, "jobs.db"), WORKSPACE_ROOT: root, HC_BIN: mockHc, RUN_ARGS: calls,
    MAX_CONCURRENT: "1", MAX_FIX_ROUNDS: "4", BUSY: busy ? "1" : "0",
    PLANE_WORKSPACES: JSON.stringify({
      default: { secret: "other-signature" },
      test: { slug: "team-dispatch", secret: "test-signature" },
    }),
  };
  const result = runIsolated(`
    import { createHmac } from "node:crypto";
    import { initDb, dbGet, dbRun } from "./src/db.ts";
    import { handlePlane } from "./src/webhooks.ts";
    import { dispatchWorking } from "./src/orchestrator.ts";
    initDb();
    const body = JSON.stringify({
      event: "workitem.updated", previous_attributes: { labels: [] },
      data: { project: "p1", id: "wi1", sequence_id: 7, state: { group: "unstarted" },
        labels: [{ name: "agent-ready" }, { name: "repo:demo" }] },
    });
    const signature = createHmac("sha256", "test-signature").update(body).digest("hex");
    const res = await handlePlane(new Request("http://localhost/webhooks/plane", {
      method: "POST", body, headers: { "x-plane-signature": signature },
    }), "test");
    if (!res.ok) throw new Error(await res.text());
    await new Promise(resolve => setImmediate(resolve));
    if (${conflict}) {
      const { gitSync } = await import("./tests/_helpers.ts");
      const row = dbGet("SELECT * FROM work_bindings WHERE ident = 'demo-7'");
      gitSync(["worktree", "add", "-b", row.branch, row.worktree_path, "master"], row.repo_dir);
      await Bun.write(row.worktree_path + "/draft.txt", "人工修改");
    }
    if (process.env.BUSY === "1") {
      dbRun("INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at) " +
        "VALUES ('other','p1','other','other','/r','/w','feat/other','plane-other','plane-orchestrator','working',1000)");
    }
    await dispatchWorking();
    console.log(JSON.stringify(dbGet("SELECT * FROM work_bindings WHERE ident = 'demo-7'")));
  `, env);
  assert.equal(result.exitCode, 0, result.stderr + result.stdout);
  return { row: result.json(), calls, env };
}

/** 向隔离队列投递同一条 MR 事件，核对正常交付与未派发的同名分支。 */
function openMr(env: Record<string, string>, branch: string) {
  const result = runIsolated(`
    import { initDb, dbGet } from "./src/db.ts";
    import { handleGitlabMrEvent } from "./src/gitlab.ts";
    initDb();
    await handleGitlabMrEvent({
      project: { id: 42, path: "demo" },
      object_attributes: { action: "open", iid: 8, source_branch: ${JSON.stringify(branch)}, url: "https://git.example/demo/8" },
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

test("dispatchWorking：从最新远程提交建工单分支后，在 worktree 内启动主控", () => {
  withTempDir("dispatch-worktree-", root => {
    const { origin, repo } = cloneProject(root);
    const legacy = path.join(root, ".worktrees", "demo", "demo-7");
    gitSync(["worktree", "add", "-b", "feat/demo-7", legacy, "master"], repo);
    const legacySha = gitSync(["rev-parse", "HEAD"], legacy);
    const { row, calls, env } = dispatch(root);
    assert.equal(row.status, "working", row.fail_reason);
    assert.equal(row.trunk, "master");
    assert.equal(row.template, "plane-orchestrator");
    assert.match(row.hc_session, /^plane-main-[a-f0-9]{6}$/);
    assert.match(row.branch, /^feat\/demo-7-[a-f0-9]{6}$/);
    assert.notEqual(row.hc_session.slice(-6), row.branch.slice(-6));
    assert.equal(row.worktree_path, path.join(root, ".worktrees", "demo", row.branch.slice(5)));
    const args = fs.readFileSync(calls, "utf8").split("\0");
    const prompt = args.at(-2)!;
    const remoteSha = gitSync(["rev-parse", "HEAD"], origin);
    assert.equal(args[args.indexOf("--cwd") + 1], row.worktree_path);
    assert.equal(args[args.indexOf("--name") + 1], row.hc_session);
    assert.equal(args.at(-3), row.template);
    assert.equal(args[args.indexOf("--label") + 1], `plane_binding=${row.id}`);
    assert.equal(fs.readFileSync(calls + ".branch", "utf8").trim(), row.branch);
    assert.equal(fs.readFileSync(calls + ".sha", "utf8").trim(), remoteSha);
    assert.equal(gitSync(["branch", "--show-current"], repo), "master");
    assert.ok(prompt.includes(remoteSha));
    assert.equal(row.plane_workspace, "test");
    assert.match(prompt, /Plane 工作区: team-dispatch\b/);
    assert.match(prompt, /仓库检测到的端.*General/);
    assert.match(prompt, /MAX_FIX_ROUNDS.*4/);
    for (const field of [row.ident, row.work_item_id, row.plane_project_id, row.worktree_path, row.branch,
      row.trunk, path.join(root, "artifacts", "binding-" + row.id)]) assert.ok(prompt.includes(field), field);
    assert.match(prompt, /record-acceptance/);
    assert.match(prompt, /review block/);
    assert.doesNotMatch(prompt, /git worktree add/);
    assert.equal(gitSync(["rev-parse", "HEAD"], legacy), legacySha);
    assert.deepEqual(openMr(env, "feat/demo-7"), { status: "working", mr_iid: null });
    assert.deepEqual(openMr(env, row.branch), { status: "mr_open", mr_iid: 8 });
  });
});

test("dispatchWorking：跨端共享一个槽，blocked 保留在线主控也不占槽", () => {
  withTempDir("dispatch-pool-", root => {
    const { repo } = cloneProject(root);
    fs.mkdirSync(path.join(repo, "ios"));
    const { row, calls, env } = dispatch(root, true);
    assert.equal(row.status, "queued");
    assert.equal(fs.existsSync(calls), false);
    const result = runIsolated(`
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { dispatchWorking } from "./src/orchestrator.ts";
      initDb();
      dbRun("UPDATE work_bindings SET status = 'blocked' WHERE ident = 'other'");
      await dispatchWorking();
      console.log(JSON.stringify(dbGet("SELECT status, platform_hint, template FROM work_bindings WHERE ident = 'demo-7'")));
    `, env);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(result.json(), { status: "working", platform_hint: "iOS", template: "plane-orchestrator" });
    assert.match(fs.readFileSync(calls, "utf8"), /仓库检测到的端.*iOS/);
  });
});

test("首次验收受阻：仅保留本地提交，空闲后回收主控和 Worker，人工建 MR 仍能绑定", () => {
  withTempDir("dispatch-human-", root => {
    const { origin } = cloneProject(root);
    const { row, env, calls } = dispatch(root);
    const wt = row.worktree_path;
    fs.writeFileSync(path.join(wt, "feature.txt"), "feature\n");
    gitSync(["add", "feature.txt"], wt);
    gitSync(["commit", "-m", "feat: demo"], wt);
    const sha = gitSync(["rev-parse", "HEAD"], wt);
    const result = runIsolated(`
      import assert from "node:assert/strict";
      import { initDb, dbGet } from "./src/db.ts";
      import { handleGitlabMrEvent } from "./src/gitlab.ts";
      import { reconcileWorkingBindings, reconcileAndDispatchMrOpen, reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import * as rp from "./src/review_protocol.ts";
      initDb();
      const row = dbGet("SELECT * FROM work_bindings WHERE ident = 'demo-7'");
      const dir = rp.bindingArtifactDir(row.id);
      const sha = process.env.TEST_SHA;
      const reportPath = rp.defaultReportPath(dir, 1);
      rp.writeReportAtomic(reportPath, {
        bindingId: row.id, workItem: row.ident, round: 1, commit: sha,
        reviewer: "t2", verdict: "FAIL", summary: "无法完成真机验收", issues: "- [BLOCKING] 无在线真机",
      });
      rp.recordAcceptance(dir, { round: 1, sha, reportPath });
      const reason = "device_unavailable";
      rp.blockDelivery(dir, { sha, reportPath, reason });
      const now = row.working_started_at + 10;
      const opts = {
        terminals: [
          { address: "t2", name: row.hc_session, state: "live", status: "idle" },
          { address: "t3", parent: "t2", name: "w-demo-7-1", labels: { plane_binding: String(row.id) }, state: "live", status: "done" },
        ],
        idleTimeoutSec: 60,
        findDeliveredMrFn: async () => assert.fail("已登记受阻，不应再查询交付"),
        getMergeRequestReviewStateFn: async () => assert.fail("受阻不应触发自动审核"),
      };
      await reconcileWorkingBindings({ ...opts, now });
      const blocked = () => dbGet("SELECT status, needs_human, fail_reason, mr_iid FROM work_bindings WHERE id = ?", row.id);
      assert.deepEqual(blocked(), { status: "blocked", needs_human: 1, fail_reason: reason, mr_iid: null });
      await reconcileAutoMergeReview({ ...opts, now });
      await reconcileAndDispatchMrOpen({ ...opts, now: now + 59 });
      assert.equal(rp.readLoopState(dir).idle_window.deadline_at, now + 60);
      // 终端本身等待输入也不能让已受阻工单无限保留会话。
      opts.terminals[0].status = "blocked";
      await reconcileAndDispatchMrOpen({ ...opts, now: now + 61 });
      assert.equal(rp.readLoopState(dir).idle_window.recycle_reason, "idle_timeout");
      const ctx = rp.readResumeContext(dir);
      assert.equal(ctx.blocked_reason, reason);
      assert.equal(ctx.last_commit_sha, sha);
      assert.ok(ctx.report_paths.includes(reportPath));
      await reconcileWorkingBindings({ ...opts, terminals: [], now: now + 86400 });
      assert.equal(blocked().status, "blocked");
      const url = "https://git.example/demo/8";
      await handleGitlabMrEvent({
        project: { id: 42, path: "demo" },
        object_attributes: { action: "open", iid: 8, source_branch: row.branch, url,
          description: "Plane-Binding: " + row.id, last_commit: { id: sha } },
      });
      console.log(JSON.stringify(dbGet("SELECT status, mr_iid, needs_human FROM work_bindings WHERE id = ?", row.id)));
    `, { ...env, TEST_SHA: sha, AUTO_MERGE_ENABLED: "1" });
    assert.equal(result.exitCode, 0, result.stderr + result.stdout);
    assert.deepEqual(result.json(), { status: "mr_open", mr_iid: 8, needs_human: 1 });
    assert.match(fs.readFileSync(calls + ".removed", "utf8"), /t3\nt2\n/);
    assert.equal(gitSync(["rev-parse", "HEAD"], wt), sha);
    assert.equal(gitSync(["branch", "--list", row.branch], origin), "");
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
    const { row, calls, env } = dispatch(root, false, true);
    const { worktree_path: worktree, branch: bindingBranch } = row;
    const marker = path.join(worktree, "draft.txt");
    assert.equal(row.status, "failed");
    assert.equal(row.fail_reason, "worktree_prepare_failed:conflict");
    assert.equal(fs.existsSync(calls), false);
    assert.deepEqual(openMr(env, row.branch), { status: "failed", mr_iid: null });

    const retry = Bun.spawnSync([process.execPath, "--no-env-file", "bin/herdr-ctl.ts", "retry", String(row.id)], {
      cwd: REPO_ROOT,
      env: { ...env, PATH: process.env.PATH, HOME: root },
    });
    assert.equal(retry.exitCode, 0, retry.stderr.toString());
    const check = runIsolated(`
      import { openDb } from "./bin/herdr-ctl.ts";
      console.log(JSON.stringify(openDb().query("SELECT id, status, branch, worktree_path, hc_session FROM work_bindings WHERE ident = 'demo-7'").get()));
    `, env);
    assert.equal(check.exitCode, 0, check.stderr);
    assert.deepEqual(check.json(), {
      id: row.id, status: "queued", branch: bindingBranch, worktree_path: worktree, hc_session: row.hc_session,
    });
    assert.equal(fs.readFileSync(marker, "utf8"), "人工修改");
    assert.equal(gitSync(["symbolic-ref", "--short", "HEAD"], worktree), bindingBranch);
    assert.equal(gitSync(["rev-parse", bindingBranch], repo), gitSync(["rev-parse", "master"], repo));
  });
});
