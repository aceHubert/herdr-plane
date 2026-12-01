import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

test("reconcileWorkingBindings：MR 返修完成恢复 mr_open 并开空闲窗口；主会话退出标 needs_human", () => {
  withTempDir("herdr-orch-work-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", "#!/bin/sh\nexit 0\n");
    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { reconcileWorkingBindings } from "./src/orchestrator.ts";
      import { bindingArtifactDir, initLoopState, startMrFixBatch, recordReviewRequest, writeReportAtomic, defaultReportPath, verifyAndRecordReport, finishMrFixBatch, readLoopState } from "./src/review_protocol.ts";

      initDb();
      const ins = (ident, startedAt) => {
        const r = dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, is_app, gitlab_project_id, mr_iid, status, started_at, working_started_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          "wi-" + ident, "p1", ident, "demo", "/r", "/w", "feat/" + ident, "plane-" + ident, "plane-worker", 0, 1, 10, "working", startedAt, startedAt, startedAt
        );
        return Number(r.lastInsertRowid);
      };

      // 1. 返修批次已完成且主终端仍 live
      const idDone = ins("fix-done", 1000);
      const dirDone = bindingArtifactDir(idDone);
      initLoopState(dirDone, {
        bindingId: idDone, ident: "fix-done", trunk: "main", branch: "feat/fix-done",
        worktreePath: "", reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
      });
      startMrFixBatch(dirDone, { batchId: "b-done", noteIds: [1], mode: "reuse", workerTerminalId: "t1", now: 1000 });
      recordReviewRequest(dirDone, { batchId: "b-done", round: 1, attempt: 1, sha: "aaaaaaa", reviewerId: "t2" });
      writeReportAtomic(defaultReportPath(dirDone, 1, 1, "b-done"), {
        bindingId: idDone, batchId: "b-done", workItem: "fix-done", round: 1, attempt: 1,
        commit: "aaaaaaa", reviewer: "t2", verdict: "PASS", summary: "ok", issues: "",
      });
      verifyAndRecordReport(dirDone, { batchId: "b-done", fromReviewerId: "t2" });
      finishMrFixBatch(dirDone, { batchId: "b-done", commitSha: "aaaaaaa", now: 1050 });

      // 2. 返修中主终端中途退出（已过 BOOT_GRACE_SEC）
      const idDead = ins("fix-dead", 1000);
      const dirDead = bindingArtifactDir(idDead);
      initLoopState(dirDead, {
        bindingId: idDead, ident: "fix-dead", trunk: "main", branch: "feat/fix-dead",
        worktreePath: "", reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
      });
      startMrFixBatch(dirDead, { batchId: "b-dead", noteIds: [2], mode: "reuse", workerTerminalId: "t9", now: 1000 });

      const progressed = await reconcileWorkingBindings({
        terminals: [{ address: "t1", name: "plane-fix-done", parent: null, state: "live", status: "idle" }],
        idleTimeoutSec: 600,
        now: 1100,
      });

      console.log(JSON.stringify({
        progressed,
        doneRow: dbGet("SELECT status, needs_human, fail_reason FROM work_bindings WHERE id = ?", idDone),
        doneIdleDeadline: readLoopState(dirDone)?.idle_window?.deadline_at ?? null,
        deadRow: dbGet("SELECT status, needs_human, fail_reason FROM work_bindings WHERE id = ?", idDead),
        deadBatchStatus: readLoopState(dirDead)?.mr_fix?.status ?? null,
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        BOOT_GRACE_SEC: "30",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.progressed, true);
    assert.deepEqual(d.doneRow, { status: "mr_open", needs_human: 0, fail_reason: "" });
    assert.equal(d.doneIdleDeadline, 1700);
    assert.deepEqual(d.deadRow, { status: "mr_open", needs_human: 1, fail_reason: "mr_fix_needs_human:worker_exited" });
    assert.equal(d.deadBatchStatus, "needs_human");
  });
});

test("reconcileAndDispatchMrOpen：复用空闲会话派发评论、空闲到期回收与缺失 worktree 标 needs_human", () => {
  withTempDir("herdr-orch-mropen-", (root) => {
    const callsLog = path.join(root, "hc.log");
    const mockHc = writeExecutableScript(
      root,
      "mock-hc",
      `#!/bin/sh
echo "$1 $2" >> "${callsLog}"
exit 0
`,
    );

    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { reconcileAndDispatchMrOpen } from "./src/orchestrator.ts";
      import { bindingArtifactDir, ensureLoopStateForBinding, openIdleWindow, readLoopState } from "./src/review_protocol.ts";

      initDb();
      const ins = (ident, wt) => {
        const r = dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, is_app, gitlab_project_id, mr_iid, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          "wi-" + ident, "p1", ident, "demo", "/r", wt, "feat/" + ident, "plane-" + ident, "plane-worker", 0, 1, 10, "mr_open", 100
        );
        return Number(r.lastInsertRowid);
      };

      // 1. 存活空闲主会话 + 已过防抖评论 -> hc send 复用
      const idReuse = ins("reuse-1", "/w1");
      dbRun("INSERT INTO review_notes (binding_id, author, note, created_at) VALUES (?,?,?,?)", idReuse, "alice", "@plane fix", 1000);

      // 2. 存活空闲主会话 + 无评论 + 空闲窗口到期 -> 整树回收
      const idExpire = ins("expire-2", "/w2");
      ensureLoopStateForBinding(bindingArtifactDir(idExpire), {
        id: idExpire, ident: "expire-2", branch: "feat/expire-2", worktree_path: "/w2", hc_session: "plane-expire-2", mr_iid: 10,
      });
      openIdleWindow(bindingArtifactDir(idExpire), { timeoutSec: 60, workerTerminalId: "t2", now: 1000, preserveExisting: false });

      // 3. 已退出主会话 + 评论就绪 + 原 worktree 不存在 -> needs_human
      const idMissingWt = ins("miss-3", "/nonexistent/wt-3");
      dbRun("INSERT INTO review_notes (binding_id, author, note, created_at) VALUES (?,?,?,?)", idMissingWt, "bob", "@plane fix", 1000);

      const progressed = await reconcileAndDispatchMrOpen({
        terminals: [
          { address: "t1", name: "plane-reuse-1", parent: null, state: "live", status: "idle" },
          { address: "t2", name: "plane-expire-2", parent: null, state: "live", status: "idle" },
        ],
        idleTimeoutSec: 60,
        now: 1200,
      });

      console.log(JSON.stringify({
        progressed,
        reuseRow: dbGet("SELECT status FROM work_bindings WHERE id = ?", idReuse),
        reuseNoteHandled: dbGet("SELECT handled FROM review_notes WHERE binding_id = ?", idReuse).handled,
        expireRecycledReason: readLoopState(bindingArtifactDir(idExpire))?.idle_window?.recycle_reason ?? null,
        missingWtRow: dbGet("SELECT status, needs_human, fail_reason FROM work_bindings WHERE id = ?", idMissingWt),
        missingNoteHandled: dbGet("SELECT handled FROM review_notes WHERE binding_id = ?", idMissingWt).handled,
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        REVIEW_DEBOUNCE_SEC: "15",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.progressed, true);
    assert.equal(d.reuseRow.status, "working");
    assert.equal(d.reuseNoteHandled, 1);
    assert.equal(d.expireRecycledReason, "idle_timeout");
    assert.deepEqual(d.missingWtRow, {
      status: "mr_open",
      needs_human: 1,
      fail_reason: "mr_fix_worktree_missing",
    });
    assert.equal(d.missingNoteHandled, 0);
    const hcCalls = fs.readFileSync(callsLog, "utf8");
    assert.match(hcCalls, /send t1/);
    assert.match(hcCalls, /rm t2/);
  });
});
