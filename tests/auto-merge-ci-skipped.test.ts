import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

const MOCK_HC = `#!/bin/sh
if [ "$1" = "run" ]; then echo '{"address":"t100","first_message":{"sent":true}}'; exit 0; fi
if [ "$1" = "ls" ]; then echo '{"terminals":[]}'; exit 0; fi
if [ "$1" = "read" ]; then echo log; exit 0; fi
exit 0
`;

function setup(ident: string, mrIid: number) {
  return `
    var ins = dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, mr_url, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "wi-${ident}", "p1", "${ident}", "repo-${ident}", "/r", process.env.TMPDIR, "feat/${ident}",
      "plane-${ident}", "plane-worker", 7, ${mrIid}, "https://gl/mr/${mrIid}", "mr_open", 1
    );
    var id = Number(ins.lastInsertRowid);
    var dir = bindingArtifactDir(id);
    initLoopState(dir, {
      bindingId: id, ident: "${ident}", trunk: "main", branch: "feat/${ident}",
      worktreePath: process.env.TMPDIR, reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
    });
    ensureAutoReviewReady(dir, { sha: "sha-${ident}", now: 1000 });
  `;
}

test("reconcileAutoMergeReview：skipped/manual + mergeable 放行，ci_must_pass 转人工", () => {
  withTempDir("herdr-auto-ci-skipped-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", MOCK_HC);
    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import {
        bindingArtifactDir, ensureAutoReviewReady, initLoopState, readLoopState,
      } from "./src/review_protocol.ts";
      initDb();
      ${setup("skip-ok", 12)}
      const idOk = id;
      ${setup("skip-fail", 13)}
      const idFail = id;
      ${setup("manual-ok", 14)}
      const idManual = id;
      ${setup("skip-unknown", 15)}
      const idUnknown = id;

      const progressed = await reconcileAutoMergeReview({
        terminals: [], now: 2000, autoMergeEnabled: true, autoMergeDelaySec: 0,
        autoMergeCiGraceSec: 15, maxMergeReviewConcurrent: 3,
        syncMergeTargetFn: async () => ({ status: "ready" }),
        getMergeRequestReviewStateFn: async ({ mrIid }) => {
          const configs = {
            12: { status: "skipped", mergeStatus: "can_be_merged", detailedMergeStatus: "mergeable", sha: "sha-skip-ok" },
            13: { status: "skipped", mergeStatus: "cannot_be_merged", detailedMergeStatus: "ci_must_pass", sha: "sha-skip-fail" },
            14: { status: "manual", mergeStatus: "can_be_merged", detailedMergeStatus: "", sha: "sha-manual-ok" },
            15: { status: "skipped", mergeStatus: "", detailedMergeStatus: "", sha: "sha-skip-unknown" },
          };
          const c = configs[mrIid];
          return {
            ok: true,
            mr: {
              iid: mrIid, projectId: 7, state: "opened", sha: c.sha,
              draft: false, workInProgress: false, hasConflicts: false,
              sourceBranch: c.sha.replace(/^sha-/, "feat/"), targetBranch: "main", webUrl: "",
              mergeStatus: c.mergeStatus, detailedMergeStatus: c.detailedMergeStatus,
              headPipeline: { status: c.status },
            },
          };
        },
        getMergeRequestHumanActivityFn: async () => ({
          ok: true, hasHumanNote: false, hasUnresolvedDiscussion: false,
          humanNotes: [], unresolvedDiscussionCount: 0,
        }),
      });
      console.log(JSON.stringify({
        progressed,
        ok: readLoopState(bindingArtifactDir(idOk))?.auto_review,
        fail: readLoopState(bindingArtifactDir(idFail))?.auto_review,
        manual: readLoopState(bindingArtifactDir(idManual))?.auto_review,
        unknown: readLoopState(bindingArtifactDir(idUnknown))?.auto_review,
        failRow: dbGet("SELECT needs_human, fail_reason FROM work_bindings WHERE id = ?", idFail),
        unknownRow: dbGet("SELECT needs_human, fail_reason FROM work_bindings WHERE id = ?", idUnknown),
      }));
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
    assert.equal(d.ok.status, "running");
    assert.equal(d.manual.status, "running");
    assert.equal(d.fail.status, "needs_human");
    assert.equal(d.unknown.status, "needs_human");
    assert.deepEqual(d.failRow, { needs_human: 1, fail_reason: "ci_failed" });
    assert.deepEqual(d.unknownRow, { needs_human: 1, fail_reason: "ci_failed" });
  });
});
