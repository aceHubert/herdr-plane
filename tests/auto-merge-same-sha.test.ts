import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

test("reconcileAutoMergeReview：打回返修未改变 head SHA 时仍按下一轮重新独立复审", () => {
  withTempDir("herdr-auto-same-sha-", (root) => {
    const mockHc = writeExecutableScript(
      root,
      "mock-hc",
      `#!/bin/sh
if [ "$1" = "run" ]; then echo '{"address":"t200","first_message":{"sent":true}}'; exit 0; fi
echo '{"terminals":[]}'
exit 0
`,
    );
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import {
        bindingArtifactDir, ensureAutoReviewReady, initLoopState,
        readLoopState, recordAutoReviewDispatch, recordAutoReviewVerdict,
      } from "./src/review_protocol.ts";

      initDb();
      const ins = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, mr_url, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi-1", "p1", "same-1", "demo", "/r", process.env.TMPDIR, "feat/same-1",
        "plane-same-1", "plane-worker", 7, 12, "https://gl/mr/12", "mr_open", 1
      );
      const id = Number(ins.lastInsertRowid);
      const dir = bindingArtifactDir(id);
      initLoopState(dir, {
        bindingId: id, ident: "same-1", trunk: "main", branch: "feat/same-1",
        worktreePath: process.env.TMPDIR, reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
      });
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 100 });
      recordAutoReviewDispatch(dir, { sha: "abc1234", round: 1, reviewerTerminalId: "t1", now: 110 });
      recordAutoReviewVerdict(dir, {
        sha: "abc1234", verdict: "changes_requested", summary: "需补充说明",
        feedback: "请补充测试说明", now: 120,
      });
      // 返修完成回到 mr_open，但 head SHA 未变化。
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 2000, reset: true });
      const progressed = await reconcileAutoMergeReview({
        terminals: [], now: 2100, autoMergeEnabled: true, autoMergeDelaySec: 0,
        autoMergeMaxRounds: 2,
        syncMergeTargetFn: async () => ({ status: "ready" }),
        getMergeRequestReviewStateFn: async () => ({
          ok: true,
          mr: {
            iid: 12, projectId: 7, state: "opened", sha: "abc1234", draft: false,
            workInProgress: false, hasConflicts: false, sourceBranch: "feat/same-1",
            detailedMergeStatus: "mergeable",
            targetBranch: "main", webUrl: "https://gl/mr/12", headPipeline: { status: "success" },
          },
        }),
        getMergeRequestHumanActivityFn: async () => ({
          ok: true, hasHumanNote: false, hasUnresolvedDiscussion: false,
          humanNotes: [], unresolvedDiscussionCount: 0,
        }),
      });
      console.log(JSON.stringify({ progressed, ar: readLoopState(dir)?.auto_review }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.progressed, true);
    assert.equal(d.ar.status, "running");
    assert.equal(d.ar.round, 2);
    assert.equal(d.ar.reviewer_terminal_id, "t200");
  });
});
