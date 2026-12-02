import test from "node:test";
import assert from "node:assert/strict";
import { ensureSafeProcessEnv, withTempDir } from "./_helpers.ts";

ensureSafeProcessEnv();
const rp = await import("../src/review_protocol.ts");

function initState(dir: string) {
  return rp.initLoopState(dir, {
    bindingId: 42,
    ident: "demo-42",
    trunk: "main",
    branch: "feat/demo-42",
    worktreePath: "/tmp/wt",
    reviewTemplate: "review-worker",
    maxRounds: 2,
    maxErrors: 2,
    reviewTimeoutSec: 300,
  });
}

test("auto_review：ready_at 跨重启保留、新 SHA 重置、派发/裁决/中止原子写入", () => {
  withTempDir("herdr-auto-state-", (dir) => {
    const initial = initState(dir);
    assert.equal(initial.auto_review, null);

    const ready = rp.ensureAutoReviewReady(dir, { sha: "aaaa111", now: 100 });
    assert.equal(ready.status, "waiting");
    assert.equal(ready.ready_at, 100);
    assert.equal(ready.round, 0);

    const kept = rp.ensureAutoReviewReady(dir, { sha: "aaaa111", now: 250 });
    assert.equal(kept.ready_at, 100, "同一 SHA 不重置统一延时");

    const newSha = rp.ensureAutoReviewReady(dir, { sha: "bbbb222", now: 260 });
    assert.equal(newSha.ready_at, 260);
    assert.equal(newSha.head_sha, "bbbb222");
    assert.deepEqual(newSha.reviewed_shas, []);

    const running = rp.recordAutoReviewDispatch(dir, {
      sha: "bbbb222",
      round: 1,
      reviewerTerminalId: "t9",
      now: 270,
    });
    assert.equal(running.status, "running");
    assert.equal(running.round, 1);
    assert.equal(running.reviewer_terminal_id, "t9");

    const changed = rp.recordAutoReviewVerdict(dir, {
      sha: "bbbb222",
      verdict: "changes_requested",
      summary: "需要补测试",
      feedback: "完整打回意见",
      now: 280,
    });
    assert.equal(changed.status, "changes_requested");
    assert.deepEqual(changed.reviewed_shas, ["bbbb222"]);
    assert.equal(changed.feedback, "完整打回意见");
    assert.equal(changed.history.length, 1);
    assert.equal(changed.history[0].verdict, "changes_requested");

    const injected = rp.markAutoReviewRepairInjected(dir, { now: 290 });
    assert.equal(injected?.repair_injected_at, 290);

    const restarted = rp.ensureAutoReviewReady(dir, { sha: "bbbb222", now: 300, reset: true });
    assert.equal(restarted.status, "waiting");
    assert.equal(restarted.ready_at, 300, "打回返修回到 mr_open 后重新计时");
    assert.equal(restarted.round, 1, "保留轮次");
    assert.deepEqual(restarted.reviewed_shas, ["bbbb222"], "保留已审 SHA");

    const running2 = rp.recordAutoReviewDispatch(dir, {
      sha: "cccc333",
      round: 2,
      reviewerTerminalId: "t10",
      now: 400,
    });
    assert.equal(running2.round, 2);
    const merged = rp.recordAutoReviewVerdict(dir, {
      sha: "cccc333",
      verdict: "merged",
      summary: "独立审核通过",
      now: 410,
    });
    assert.equal(merged.status, "merged");
    const afterWebhook = rp.markAutoReviewAborted(dir, { reason: "mr_merged", now: 420 });
    assert.equal(afterWebhook?.status, "merged", "自身合并成功后的 webhook 不覆盖 merged 裁决");
  });
});

test("auto_review：运行中人工 merged/closed 中止，保留 reviewer 终端关联", () => {
  withTempDir("herdr-auto-abort-", (dir) => {
    initState(dir);
    rp.ensureAutoReviewReady(dir, { sha: "abc1234", now: 10 });
    rp.recordAutoReviewDispatch(dir, { sha: "abc1234", round: 1, reviewerTerminalId: "t7", now: 20 });
    const aborted = rp.markAutoReviewAborted(dir, { reason: "mr_closed", now: 30 });
    assert.equal(aborted?.status, "aborted");
    assert.equal(aborted?.abort_reason, "mr_closed");
    assert.equal(aborted?.reviewer_terminal_id, "t7");
    assert.equal(aborted?.history.at(-1)?.verdict, "aborted");
    const again = rp.markAutoReviewAborted(dir, { reason: "mr_merged", now: 40 });
    assert.equal(again?.history.length, aborted?.history.length, "幂等不重复追加历史");
  });
});
