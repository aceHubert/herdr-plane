import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

/** 隔离队列和工单目录，用 hc 实际收到的命令核对审核次数和待审提交。 */
function runGate(scenario: string) {
  return withTempDir("herdr-target-gate-", root => {
    const log = path.join(root, "hc.log");
    const hc = writeExecutableScript(root, "mock-hc", `#!/bin/sh
if [ "$1" = "run" ]; then
  echo "$@" >> "$HC_LOG"
  echo '{"address":"t90","first_message":{"sent":true}}'
fi
`);
    const result = runIsolated(`
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import { bindingArtifactDir, ensureAutoReviewReady, initLoopState, readLoopState, writeLoopState } from "./src/review_protocol.ts";
      initDb();
      const id = Number(dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, trunk, hc_session, template, gitlab_project_id, mr_iid, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi", "p1", "demo-1", "demo", "/repo", process.env.TMPDIR, "feat/demo-1", "main", "plane-demo-1", "plane-worker", 7, 12, "mr_open", 1,
      ).lastInsertRowid);
      const dir = bindingArtifactDir(id);
      const state = initLoopState(dir, {
        bindingId: id, ident: "demo-1", trunk: "main", branch: "feat/demo-1", worktreePath: process.env.TMPDIR,
        reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
      });
      const oldSha = "a".repeat(40), newSha = "b".repeat(40);
      state.phase = "delivered";
      state.delivery = { sha: oldSha, verdict: "pass", needs_human: false, round: 1, report_path: "", prepared_at: 1000 };
      writeLoopState(dir, state);
      ensureAutoReviewReady(dir, { sha: oldSha, now: 1000 });
      const mr = {
        iid: 12, projectId: 7, state: "opened", sha: oldSha, draft: false, workInProgress: false,
        sourceBranch: "feat/demo-1", targetBranch: "main", webUrl: "", hasConflicts: false,
        detailedMergeStatus: "mergeable", headPipeline: { status: "success", sha: oldSha },
      };
      let human = false;
      const syncs = [];
      const opts = {
        terminals: [], autoMergeEnabled: true, autoMergeDelaySec: 10, autoReviewPollIntervalSec: 0,
        getMergeRequestReviewStateFn: async () => ({ ok: true, mr: structuredClone(mr) }),
        getMergeRequestHumanActivityFn: async () => ({
          ok: true, hasHumanNote: human, hasUnresolvedDiscussion: false, humanNotes: [], unresolvedDiscussionCount: 0,
        }),
        syncMergeTargetFn: async spec => { syncs.push(spec.sha); return { status: "ready" }; },
      };
      const tick = async now => {
        await reconcileAutoMergeReview({ ...opts, now });
        return readLoopState(dir).auto_review;
      };
      const binding = () => dbGet("SELECT needs_human, fail_reason FROM work_bindings WHERE id = ?", id);
      ${scenario}
    `, { QUEUE_DB: ":memory:", ARTIFACTS_ROOT: path.join(root, "artifacts"), HC_BIN: hc, HC_LOG: log });
    assert.equal(result.exitCode, 0, result.stderr + result.stdout);
    return { ...result.json(), log: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
  });
}

test("可合并状态计算中暂缓，详细状态报告冲突时直接转人工", () => {
  const d = runGate(`
    mr.detailedMergeStatus = "checking";
    const waiting = await tick(1020);
    mr.detailedMergeStatus = "conflict";
    const failed = await tick(1030);
    console.log(JSON.stringify({ waiting, failed, syncs, binding: binding() }));
  `);
  assert.equal(d.waiting.status, "waiting");
  assert.equal(d.failed.status, "needs_human");
  assert.deepEqual(d.binding, { needs_human: 1, fail_reason: "mr_conflict" });
  assert.deepEqual(d.syncs, []);
  assert.equal(d.log, "");
});

test("合入目标分支后只审新 SHA，旧交付记录与旧流水线均不能绕过新 CI", () => {
  const d = runGate(`
    mr.detailedMergeStatus = "need_rebase";
    opts.syncMergeTargetFn = async (spec, beforePush) => {
      syncs.push(spec.sha);
      if (spec.sha === newSha) return { status: "ready" };
      if (!await beforePush()) throw new Error("合法同步被拒绝");
      return { status: "pushed", sha: newSha };
    };
    const pushed = await tick(1020);
    mr.sha = newSha;
    mr.detailedMergeStatus = "mergeable";
    const oldCi = await tick(1040);
    mr.headPipeline = { status: "running", sha: newSha };
    const runningCi = await tick(1050);
    mr.headPipeline.status = "success";
    const dispatched = await tick(1060);
    console.log(JSON.stringify({ pushed, oldCi, runningCi, dispatched, syncs, oldSha, newSha }));
  `);
  for (const state of [d.pushed, d.oldCi, d.runningCi]) {
    assert.equal(state.status, "waiting");
    assert.equal(state.head_sha, d.newSha);
    assert.equal(state.ready_at, d.pushed.ready_at);
    assert.equal(state.round, 0);
  }
  assert.equal(d.dispatched.status, "running");
  assert.equal(d.dispatched.head_sha, d.newSha);
  assert.equal(d.dispatched.round, 1);
  assert.equal(d.syncs.filter((sha: string) => sha === d.oldSha).length, 1);
  assert.equal(d.log.match(/run --bg/g)?.length, 1);
  assert.ok(d.log.includes(d.newSha));
  assert.ok(!d.log.includes(d.oldSha));
});

test("目标分支同步失败当轮转人工，后续巡检不再发起同步或审核", () => {
  const d = runGate(`
    opts.syncMergeTargetFn = async spec => {
      syncs.push(spec.sha);
      return { status: "failed", reason: "target_push_failed", summary: "推送工单分支失败" };
    };
    const failed = await tick(1020);
    const row = binding();
    await tick(1050);
    console.log(JSON.stringify({ failed, row, syncs }));
  `);
  assert.equal(d.failed.status, "needs_human");
  assert.deepEqual(d.row, { needs_human: 1, fail_reason: "target_push_failed" });
  assert.equal(d.syncs.length, 1);
  assert.equal(d.log, "");
});

test("合并失败裁决落盘后，即使审核终端仍存活也在当轮转人工并仅通知一次", () => {
  const d = runGate(`
    const { recordAutoReviewVerdict } = await import("./src/review_protocol.ts");
    await tick(1020);
    opts.terminals = [{ name: "mrv-demo-1", address: "t90", state: "live", status: "working" }];
    const sent = [];
    opts.notifyDeps = {
      env: { FEISHU_WEBHOOK: "https://example.invalid/test" }, events: new Set(["auto_merge_needs_human"]),
      kit: { async pushMessage(factory) {
        sent.push(factory("feishu").title);
        return [{ channel: "feishu", status: "accepted" }];
      } },
    };
    recordAutoReviewVerdict(dir, { sha: oldSha, verdict: "needs_human", summary: "GitLab 合并失败" });
    await tick(1021);
    const first = binding();
    await tick(1022);
    console.log(JSON.stringify({ first, sent }));
  `);
  assert.equal(d.first.needs_human, 1);
  assert.equal(d.sent.length, 1);
  assert.equal(d.log.match(/run --bg/g)?.length, 1);
});

test("来自其他项目的同名源分支不能触发本地同步或审核", () => {
  const d = runGate(`
    mr.sourceProjectId = 99;
    const review = await tick(1020);
    console.log(JSON.stringify({ review, syncs, binding: binding() }));
  `);
  assert.equal(d.review.status, "needs_human");
  assert.deepEqual(d.binding, { needs_human: 1, fail_reason: "auto_review_sync_mismatch" });
  assert.deepEqual(d.syncs, []);
  assert.equal(d.log, "");
});

for (const change of ["人工评论", "外部推送"]) {
  test(`同步期间出现${change}，写前复核取消推送且不启动审核`, () => {
    const d = runGate(`
      let allowed;
      opts.syncMergeTargetFn = async (spec, beforePush) => {
        ${change === "人工评论" ? "human = true;" : "mr.sha = newSha;"}
        allowed = await beforePush();
        return { status: "cancelled" };
      };
      const review = await tick(1020);
      console.log(JSON.stringify({ allowed, review, binding: binding() }));
    `);
    assert.equal(d.allowed, false);
    assert.equal(d.binding.needs_human, 0);
    assert.equal(d.review.round, 0);
    assert.equal(d.log, "");
  });
}
