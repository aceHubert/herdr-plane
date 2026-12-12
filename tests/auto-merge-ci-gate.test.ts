import test from "node:test";
import assert from "node:assert/strict";
import { ensureSafeProcessEnv } from "./_helpers.ts";

ensureSafeProcessEnv();
const { evaluateMergeReviewCiGate } = await import("../src/gitlab.ts");

test("evaluateMergeReviewCiGate：success/运行态/失败/无 CI/skipped/manual 统一判定", () => {
  const mr = (status: string | null, mergeStatus = "", detailedMergeStatus = "") => ({
    headPipeline: status === null ? null : { status },
    mergeStatus,
    detailedMergeStatus,
  });
  assert.equal(evaluateMergeReviewCiGate(mr(null)), "none");
  assert.equal(evaluateMergeReviewCiGate(mr("success")), "pass");
  for (const status of ["created", "waiting_for_resource", "preparing", "pending", "running", "scheduled"]) {
    assert.equal(evaluateMergeReviewCiGate(mr(status)), "wait", status);
  }
  assert.equal(evaluateMergeReviewCiGate(mr("failed")), "fail");
  assert.equal(evaluateMergeReviewCiGate(mr("canceled")), "fail");
  assert.equal(evaluateMergeReviewCiGate(mr("skipped", "can_be_merged", "mergeable")), "pass");
  assert.equal(evaluateMergeReviewCiGate(mr("manual", "can_be_merged", "mergeable")), "pass");
  assert.equal(evaluateMergeReviewCiGate(mr("skipped", "can_be_merged", "")), "pass");
  assert.equal(evaluateMergeReviewCiGate(mr("skipped", "checking", "checking")), "wait");
  assert.equal(evaluateMergeReviewCiGate(mr("manual", "unchecked")), "wait");
  assert.equal(evaluateMergeReviewCiGate(mr("skipped", "cannot_be_merged", "ci_must_pass")), "fail");
  assert.equal(evaluateMergeReviewCiGate(mr("manual", "cannot_be_merged", "ci_must_pass")), "fail");
  assert.equal(evaluateMergeReviewCiGate(mr("skipped", "", "")), "fail", "缺少合并状态字段时保守拦截");
});
