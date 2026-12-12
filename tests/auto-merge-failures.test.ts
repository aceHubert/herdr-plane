import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

const MOCK_HC = `#!/bin/sh
if [ "$1" = "ls" ]; then echo '{"terminals":[]}'; fi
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
  `;
}

test("reconcileAutoMergeReview：CI failed/canceled 与 MR 冲突转 needs_human；审核异常退出转人工", () => {
  withTempDir("herdr-auto-fail-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", MOCK_HC);
    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import {
        bindingArtifactDir, initLoopState, ensureAutoReviewReady,
        readLoopState, recordAutoReviewDispatch,
      } from "./src/review_protocol.ts";

      initDb();
      ${setup("ci-1", 12)}
      const idCi = id;
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 1000 });
      ${setup("conflict-2", 13)}
      const idConflict = id;
      ensureAutoReviewReady(bindingArtifactDir(idConflict), { sha: "def5678", now: 1000 });
      ${setup("exit-3", 14)}
      const idExit = id;
      const dirExit = bindingArtifactDir(idExit);
      ensureAutoReviewReady(dirExit, { sha: "ghi9012", now: 1000 });
      recordAutoReviewDispatch(dirExit, { sha: "ghi9012", round: 1, reviewerTerminalId: "t3", now: 1900 });

      const sent = [];
      const notifyDeps = {
        env: { FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test" },
        events: new Set(["auto_merge_needs_human"]),
        kit: {
          async pushMessage(factory, { channels }) {
            for (const ch of channels) sent.push(await factory(ch));
            return channels.map(ch => ({ channel: ch, status: "accepted" }));
          },
        },
      };
      const getMr = async ({ mrIid }) => ({
        ok: true,
        mr: {
          iid: mrIid, projectId: 7, state: "opened",
          sha: mrIid === 12 ? "abc1234" : mrIid === 13 ? "def5678" : "ghi9012",
          draft: false, workInProgress: false,
          hasConflicts: mrIid === 13,
          sourceBranch: { 12: "feat/ci-1", 13: "feat/conflict-2", 14: "feat/exit-3" }[mrIid],
          targetBranch: "main", webUrl: "", detailedMergeStatus: mrIid === 13 ? "" : "mergeable",
          headPipeline: mrIid === 12 ? { status: "failed" } : { status: "success" },
        },
      });
      const progressed = await reconcileAutoMergeReview({
        terminals: [], now: 2000, autoMergeEnabled: true, autoMergeDelaySec: 0,
        autoMergeReviewTimeoutSec: 900, notifyDeps,
        getMergeRequestReviewStateFn: getMr,
        getMergeRequestHumanActivityFn: async () => ({
          ok: true, hasHumanNote: false, hasUnresolvedDiscussion: false,
          humanNotes: [], unresolvedDiscussionCount: 0,
        }),
      });
      await Bun.sleep(20);
      console.log(JSON.stringify({
        progressed,
        ci: dbGet("SELECT needs_human, fail_reason FROM work_bindings WHERE id = ?", idCi),
        conflict: dbGet("SELECT needs_human, fail_reason FROM work_bindings WHERE id = ?", idConflict),
        exited: dbGet("SELECT needs_human, fail_reason FROM work_bindings WHERE id = ?", idExit),
        ciAr: readLoopState(bindingArtifactDir(idCi))?.auto_review,
        conflictAr: readLoopState(bindingArtifactDir(idConflict))?.auto_review,
        exitAr: readLoopState(dirExit)?.auto_review,
        sent: sent.map(s => s.title),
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
    assert.deepEqual(d.ci, { needs_human: 1, fail_reason: "ci_failed" });
    assert.deepEqual(d.conflict, { needs_human: 1, fail_reason: "mr_conflict" });
    assert.deepEqual(d.exited, { needs_human: 1, fail_reason: "auto_review_exited" });
    assert.equal(d.ciAr.status, "needs_human");
    assert.equal(d.conflictAr.status, "needs_human");
    assert.equal(d.exitAr.status, "needs_human");
    assert.equal(d.sent.length, 3);
  });
});
