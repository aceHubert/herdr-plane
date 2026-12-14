import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

test("reconcileWorkingBindings：人工评论返修验收通过后恢复独立审核；主会话退出标 needs_human", () => {
  withTempDir("herdr-orch-work-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", "#!/bin/sh\nexit 0\n");
    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { reconcileWorkingBindings, reconcileAndDispatchMrOpen, reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import { recordReviewNote } from "./src/gitlab.ts";
      import {
        bindingArtifactDir, initLoopState, startMrFixBatch, recordReviewRequest, writeReportAtomic,
        defaultReportPath, verifyAndRecordReport, finishMrFixBatch, readLoopState, prepareDelivery,
        recordDeliveredMr, ensureAutoReviewReady,
      } from "./src/review_protocol.ts";

      initDb();
      const ins = (ident, startedAt) => {
        const r = dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, is_app, gitlab_project_id, mr_iid, status, started_at, working_started_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          "wi-" + ident, "p1", ident, "demo", "/r", "/w", "feat/" + ident, "plane-" + ident, "plane-worker", 0, 1, 10, "working", startedAt, startedAt, startedAt
        );
        return Number(r.lastInsertRowid);
      };

      // 1. 首次验收失败仍交付 MR。普通人工评论唤醒原会话，验收通过后才解除人工标记。
      const idDone = ins("fix-done", 1000);
      const dirDone = bindingArtifactDir(idDone);
      initLoopState(dirDone, {
        bindingId: idDone, ident: "fix-done", trunk: "main", branch: "feat/fix-done",
        worktreePath: "", reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
      });
      prepareDelivery(dirDone, { sha: "bbbbbbb", verdict: "fail", needsHuman: true, round: 2, reportPath: "failed.md" });
      const delivery = recordDeliveredMr(dirDone, { mrIid: 10, mrUrl: "https://gl/mr/10" }).delivery;
      dbRun("UPDATE work_bindings SET status = 'mr_open', needs_human = 1 WHERE id = ?", idDone);
      ensureAutoReviewReady(dirDone, { sha: "bbbbbbb", now: 900 });
      const terminals = [{ address: "t1", name: "plane-fix-done", parent: null, state: "live", status: "idle" }];
      const opts = { terminals, autoMergeEnabled: true, autoMergeDelaySec: 300, autoReviewPollIntervalSec: 3600 };
      await reconcileAutoMergeReview({ ...opts, now: 950 });
      const stopped = readLoopState(dirDone).auto_review.status;
      recordReviewNote({
        bindingId: idDone, author: "alice", noteText: "@plane 请修复边界条件",
        fileLoc: "", noteUrl: "", gitlabNoteId: 100, createdAt: 970,
      });
      await reconcileAndDispatchMrOpen({ ...opts, now: 1000 });
      const repairing = dbGet("SELECT status, needs_human FROM work_bindings WHERE id = ?", idDone);
      const batchId = readLoopState(dirDone).mr_fix.batch_id;
      recordReviewRequest(dirDone, { batchId, round: 1, attempt: 1, sha: "aaaaaaa", reviewerId: "t2" });
      writeReportAtomic(defaultReportPath(dirDone, 1, 1, batchId), {
        bindingId: idDone, batchId, workItem: "fix-done", round: 1, attempt: 1,
        commit: "aaaaaaa", reviewer: "t2", verdict: "PASS", summary: "ok", issues: "",
      });
      verifyAndRecordReport(dirDone, { batchId, fromReviewerId: "t2" });
      finishMrFixBatch(dirDone, { batchId, commitSha: "aaaaaaa", now: 1050 });

      // 2. 返修中主终端中途退出（已过 BOOT_GRACE_SEC）
      const idDead = ins("fix-dead", 1000);
      const dirDead = bindingArtifactDir(idDead);
      initLoopState(dirDead, {
        bindingId: idDead, ident: "fix-dead", trunk: "main", branch: "feat/fix-dead",
        worktreePath: "", reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
      });
      startMrFixBatch(dirDead, { batchId: "b-dead", noteIds: [2], mode: "reuse", workerTerminalId: "t9", now: 1000 });

      const progressed = await reconcileWorkingBindings({ ...opts, idleTimeoutSec: 600, now: 1100 });
      await reconcileAutoMergeReview({ ...opts, now: 1101 });
      const resumed = readLoopState(dirDone);

      console.log(JSON.stringify({
        progressed, stopped, repairing, delivery, original: resumed.delivery, review: resumed.auto_review,
        doneRow: dbGet("SELECT status, needs_human, fail_reason, mr_iid, worktree_path FROM work_bindings WHERE id = ?", idDone),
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
        AUTO_MERGE_ENABLED: "1",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.progressed, true);
    assert.equal(d.stopped, "aborted");
    assert.deepEqual(d.repairing, { status: "working", needs_human: 1 });
    assert.deepEqual(d.doneRow, { status: "mr_open", needs_human: 0, fail_reason: "", mr_iid: 10, worktree_path: "/w" });
    assert.equal(d.review.status, "waiting");
    assert.equal(d.review.head_sha, "aaaaaaa");
    assert.equal(d.review.ready_at, 1100);
    assert.equal(d.original.verdict, "fail");
    assert.deepEqual(d.original, d.delivery);
    assert.equal(d.doneIdleDeadline, 1700);
    assert.deepEqual(d.deadRow, { status: "mr_open", needs_human: 1, fail_reason: "mr_fix_needs_human:worker_exited" });
    assert.equal(d.deadBatchStatus, "needs_human");
  });
});

test("同一 MR 的连续评论批次可分别在首轮和复验轮提前转人工，保留原交付和本批报告", () => {
  withTempDir("herdr-mr-early-stop-", root => {
    const prompts = path.join(root, "prompts");
    const mockHc = writeExecutableScript(root, "mock-hc", `#!/bin/sh
if [ "$1" = send ]; then printf '%s\\0' "$3" >> "$PROMPTS"; fi
exit 0
`);
    const res = runIsolated(`
      import assert from "node:assert/strict";
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { recordReviewNote } from "./src/gitlab.ts";
      import { buildContext } from "./src/mr-notify.ts";
      import { reconcileAndDispatchMrOpen, reconcileWorkingBindings } from "./src/orchestrator.ts";
      import * as rp from "./src/review_protocol.ts";
      initDb();
      const id = Number(dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, is_app, gitlab_project_id, mr_iid, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi", "p1", "demo-1", "demo", "/r", "/w", "feat/demo-1", "plane-demo-1", "plane-worker", 0, 1, 10, "mr_open", 100
      ).lastInsertRowid);
      const row = () => dbGet("SELECT * FROM work_bindings WHERE id = ?", id);
      const dir = rp.bindingArtifactDir(id);
      rp.ensureLoopStateForBinding(dir, row());
      const original = rp.recordDeliveredMr(dir, { mrIid: 10, mrUrl: "https://gl/mr/10" }).delivery;
      const opts = {
        terminals: [{ address: "t1", name: "plane-demo-1", parent: null, state: "live", status: "idle" }],
        maxReviewRounds: 3, idleTimeoutSec: 600,
      };
      for (const stopAt of [1, 2]) {
        const now = 1000 * stopAt;
        recordReviewNote({ bindingId: id, author: "alice", noteText: "@plane 修改 " + stopAt,
          fileLoc: "", noteUrl: "", gitlabNoteId: stopAt, createdAt: now - 30 });
        await reconcileAndDispatchMrOpen({ ...opts, now });
        assert.equal(row().status, "working");
        const batchId = rp.readLoopState(dir).mr_fix.batch_id;
        const reason = stopAt === 1 ? "缺少签名证书" : "真机未接入";
        for (let round = 1; round <= stopAt; round++) {
          const sha = round === 1 ? "aaaaaaa" : "bbbbbbb";
          const reportPath = rp.defaultReportPath(dir, round, 1, batchId);
          rp.recordReviewRequest(dir, { batchId, round, attempt: 1, sha, reviewerId: "t2" });
          rp.writeReportAtomic(reportPath, {
            bindingId: id, batchId, workItem: "demo-1", round, attempt: 1, commit: sha, reviewer: "t2",
            verdict: "FAIL", summary: "未通过", issues: "- [BLOCKING] " + (round === stopAt ? reason : "遗漏边界判断"),
          });
          const report = rp.verifyAndRecordReport(dir, { batchId, fromReviewerId: "t2" });
          assert.equal(report.next_action, "fix");
          if (round < stopAt) {
            rp.recordFixStart(dir, { batchId, round, fromSha: sha, reportPath });
            rp.recordCommitAfterFix(dir, "bbbbbbb", batchId);
          }
        }
        assert.ok(rp.failMrFixBatch(dir, { batchId, reason, now: now + 1 }).ok);
        await reconcileWorkingBindings({ ...opts, now: now + 2 });
        const state = rp.readLoopState(dir);
        assert.deepEqual(state.delivery, original);
        assert.equal(state.mr_fix.status, "needs_human");
        assert.equal(state.mr_fix.pending_request, null);
        assert.equal(state.mr_fix.history.length, stopAt);
        assert.equal(state.batch_history.length, stopAt);
        const fresh = row();
        assert.deepEqual([fresh.status, fresh.mr_iid, fresh.needs_human], ["mr_open", 10, 1]);
        const ctx = buildContext(fresh, "fix_needs_human", { key: batchId });
        assert.equal(ctx.raw["review.issues"], "- [BLOCKING] " + reason);
      }
    `, { QUEUE_DB: ":memory:", HC_BIN: mockHc, PROMPTS: prompts, ARTIFACTS_ROOT: path.join(root, "artifacts") });
    assert.equal(res.exitCode, 0, res.stderr + res.stdout);
    const messages = fs.readFileSync(prompts, "utf8").split("\0").filter(Boolean);
    assert.equal(messages.length, 2);
    for (const prompt of messages) {
      assert.match(prompt, /每轮.*逐条复核.*\[BLOCKING\].*当轮结束验收/);
      assert.match(prompt, /严禁推送覆盖原 MR[\s\S]*fail-mr-fix .*--batch mrfix-/);
    }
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

test("reconcileWorkingBindings：全会话树无 working 且 MR 未建时防抖发一次 blocked 提醒且不重复；MR 已建则直接交付收口", () => {
  withTempDir("herdr-orch-stall-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", "#!/bin/sh\nexit 0\n");
    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet, dbAll } from "./src/db.ts";
      import { reconcileWorkingBindings } from "./src/orchestrator.ts";
      import { bindingArtifactDir, initLoopState, readLoopState, writeLoopState } from "./src/review_protocol.ts";

      initDb();
      const ins = (ident, extra = {}) => {
        const row = {
          work_item_id: "wi-" + ident, plane_project_id: "p1", plane_workspace: "ws", ident,
          repo_name: "demo", repo_dir: "/r", worktree_path: "/w", branch: "feat/" + ident,
          hc_session: "plane-" + ident, template: "plane-worker", prompt_title: "需求 " + ident,
          is_app: 0, gitlab_project_id: 1, mr_iid: null, mr_url: "", status: "working",
          started_at: 1000, working_started_at: 1000, created_at: 1000, ...extra,
        };
        const keys = Object.keys(row);
        const r = dbRun(\`INSERT INTO work_bindings (\${keys.join(",")}) VALUES (\${keys.map(() => "?").join(",")})\`, ...keys.map(k => row[k]));
        return Number(r.lastInsertRowid);
      };

      const idStall = ins("stall-1");
      const idHasMr = ins("hasmr-2");
      const idPhase = ins("phase-3");
      const idFixErr = ins("fixerr-4", { mr_iid: 20, mr_url: "https://git.example.com/g/demo/-/merge_requests/20" });

      // idPhase 处于 state.phase = needs_human，无需等防抖立即核对并提醒
      const dirPhase = bindingArtifactDir(idPhase);
      initLoopState(dirPhase, {
        bindingId: idPhase, ident: "phase-3", trunk: "main", branch: "feat/phase-3",
        worktreePath: "", reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
      });
      const stPhase = readLoopState(dirPhase);
      stPhase.phase = "needs_human";
      stPhase.last_error = "review_error_exhausted";
      writeLoopState(dirPhase, stPhase);

      const sent = [];
      const mrChecks = [];
      const notifyDeps = {
        env: { FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test" },
        events: new Set(["delivered", "blocked"]),
        fetchAssignees: async () => [],
        kit: {
          async pushMessage(factory, { channels }) {
            for (const ch of channels) sent.push({ ch, msg: await factory(ch) });
            return channels.map(ch => ({ channel: ch, status: "accepted" }));
          },
        },
      };
      const findDeliveredMrFn = async (params) => {
        mrChecks.push(params.bindingId);
        if (params.bindingId === idHasMr) {
          return { status: "confirmed", mr: { projectId: 1, iid: 99, webUrl: "https://git.example.com/g/demo/-/merge_requests/99", sha: "deadbeef1234" } };
        }
        return { status: "not_found" };
      };

      // t=1050：idStall 子终端仍在 working；idHasMr 刚开始停摆；idPhase 立即提醒；idFixErr 子终端刚 error
      await reconcileWorkingBindings({
        terminals: [
          { address: "t1", name: "plane-stall-1", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t1c", name: "acc-stall-1", parent: "t1", state: "live", status: "working", turn: 1 },
          { address: "t2", name: "plane-hasmr-2", parent: null, state: "live", status: "done", turn: 1 },
          { address: "t3", name: "plane-phase-3", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t4", name: "plane-fixerr-4", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t4c", name: "acc-fixerr-4", parent: "t4", state: "live", status: "error", turn: 1 },
        ],
        stallDelaySec: 30,
        now: 1050,
        findDeliveredMrFn,
        notifyDeps,
      });
      await Bun.sleep(10);
      const after1050 = { sent: sent.length, mrChecks: [...mrChecks] };

      // t=1060：idStall 刚全停（未满 30s）；idHasMr / idFixErr 仅停 10s（未满 30s）
      await reconcileWorkingBindings({
        terminals: [
          { address: "t1", name: "plane-stall-1", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t1c", name: "acc-stall-1", parent: "t1", state: "live", status: "done", turn: 1 },
          { address: "t2", name: "plane-hasmr-2", parent: null, state: "live", status: "done", turn: 1 },
          { address: "t3", name: "plane-phase-3", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t4", name: "plane-fixerr-4", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t4c", name: "acc-fixerr-4", parent: "t4", state: "live", status: "error", turn: 1 },
        ],
        stallDelaySec: 30,
        now: 1060,
        findDeliveredMrFn,
        notifyDeps,
      });
      await Bun.sleep(10);
      const after1060 = { sent: sent.length, mrChecks: [...mrChecks] };

      // t=1095：idStall 停满 35s -> 查 MR 未建发 1 次 blocked；idHasMr 停满 45s -> 查 MR 已建直接转 mr_open 发 delivered；idFixErr 停满 45s -> 发 1 次 blocked
      await reconcileWorkingBindings({
        terminals: [
          { address: "t1", name: "plane-stall-1", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t1c", name: "acc-stall-1", parent: "t1", state: "live", status: "done", turn: 1 },
          { address: "t2", name: "plane-hasmr-2", parent: null, state: "live", status: "done", turn: 1 },
          { address: "t3", name: "plane-phase-3", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t4", name: "plane-fixerr-4", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t4c", name: "acc-fixerr-4", parent: "t4", state: "live", status: "error", turn: 1 },
        ],
        stallDelaySec: 30,
        now: 1095,
        findDeliveredMrFn,
        notifyDeps,
      });
      await Bun.sleep(10);
      const after1095 = { sent: sent.length, mrChecks: [...mrChecks] };

      // t=1110：再次轮询，状态与 turn 未变 -> 绝不重复发通知，也不再重复查 GitLab
      await reconcileWorkingBindings({
        terminals: [
          { address: "t1", name: "plane-stall-1", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t1c", name: "acc-stall-1", parent: "t1", state: "live", status: "done", turn: 1 },
          { address: "t3", name: "plane-phase-3", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t4", name: "plane-fixerr-4", parent: null, state: "live", status: "idle", turn: 1 },
          { address: "t4c", name: "acc-fixerr-4", parent: "t4", state: "live", status: "error", turn: 1 },
        ],
        stallDelaySec: 30,
        now: 1110,
        findDeliveredMrFn,
        notifyDeps,
      });
      await Bun.sleep(10);
      const after1110 = { sent: sent.length, mrChecks: [...mrChecks] };

      // t=1120 -> 1130 -> 1165：人工介入后 idStall 恢复 working 再进入 turn=2 且子终端 blocked -> 允许再次提醒 1 次并指向 t1c
      await reconcileWorkingBindings({
        terminals: [
          { address: "t1", name: "plane-stall-1", parent: null, state: "live", status: "idle", turn: 2 },
          { address: "t1c", name: "acc-stall-1", parent: "t1", state: "live", status: "working", turn: 2 },
        ],
        stallDelaySec: 30,
        now: 1120,
        findDeliveredMrFn,
        notifyDeps,
      });
      await reconcileWorkingBindings({
        terminals: [
          { address: "t1", name: "plane-stall-1", parent: null, state: "live", status: "idle", turn: 2 },
          { address: "t1c", name: "acc-stall-1", parent: "t1", state: "live", status: "blocked", turn: 2 },
        ],
        stallDelaySec: 30,
        now: 1130,
        findDeliveredMrFn,
        notifyDeps,
      });
      await reconcileWorkingBindings({
        terminals: [
          { address: "t1", name: "plane-stall-1", parent: null, state: "live", status: "idle", turn: 2 },
          { address: "t1c", name: "acc-stall-1", parent: "t1", state: "live", status: "blocked", turn: 2 },
        ],
        stallDelaySec: 30,
        now: 1165,
        findDeliveredMrFn,
        notifyDeps,
      });
      await Bun.sleep(10);

      console.log(JSON.stringify({
        after1050, after1060, after1095, after1110,
        finalSentCount: sent.length,
        sentMsgs: sent.map(s => ({ title: s.msg.title, content: s.msg.content })),
        hasMrRow: dbGet("SELECT status, mr_iid FROM work_bindings WHERE id = ?", idHasMr),
        hasMrAutoReview: readLoopState(bindingArtifactDir(idHasMr))?.auto_review ?? null,
        notifRows: dbAll("SELECT binding_id, event, dedup_key, status FROM notifications ORDER BY id"),
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        BOOT_GRACE_SEC: "30",
        PLANE_URL: "https://plane.example.com",
        PLANE_WORKSPACES: JSON.stringify({ ws: { slug: "team", secret: "s", api_key: "k" } }),
      },
    );
    assert.equal(res.exitCode, 0, res.stderr + res.stdout);
    const d = res.json();
    // t=1050 只有 phase=needs_human 立即核对并提醒
    assert.equal(d.after1050.sent, 1);
    assert.deepEqual(d.after1050.mrChecks, [3]);
    // t=1060 未满防抖，无新增通知也无重复核对
    assert.equal(d.after1060.sent, 1);
    assert.deepEqual(d.after1060.mrChecks, [3]);
    // t=1095 满防抖：idStall(blocked) + idHasMr(delivered) + idFixErr(blocked) 新增 3 条
    assert.equal(d.after1095.sent, 4);
    assert.deepEqual(d.after1095.mrChecks, [3, 1, 2]);
    // t=1110 再次轮询，绝对不重复发通知、也不重复查 GitLab
    assert.equal(d.after1110.sent, 4);
    assert.deepEqual(d.after1110.mrChecks, [3, 1, 2]);
    // idHasMr 已自动按正常交付转 mr_open，并回填 mr.sha 初始化 auto_review 等待态
    assert.deepEqual(d.hasMrRow, { status: "mr_open", mr_iid: 99 });
    assert.equal(d.hasMrAutoReview?.status, "waiting");
    assert.equal(d.hasMrAutoReview?.head_sha, "deadbeef1234");
    assert.equal(d.hasMrAutoReview?.ready_at, 1095);
    // turn=2 再次阻塞后补发 1 条，指向子终端 t1c
    assert.equal(d.finalSentCount, 5);
    assert.ok(d.sentMsgs[4].content.includes("hc attach t1c"), d.sentMsgs[4].content);
    assert.ok(d.sentMsgs[4].content.includes("blocked"), d.sentMsgs[4].content);
    // idFixErr 提醒指向报错子终端 t4c 且带 MR 链接
    const fixMsg = d.sentMsgs.find((m: any) => m.title.includes("fixerr-4"));
    assert.ok(fixMsg && fixMsg.content.includes("hc attach t4c") && fixMsg.content.includes("!20"), JSON.stringify(fixMsg));
  });
});

test("reconcileAndDispatchMrOpen：空闲主会话 blocked 且有待发评论时防抖提醒一次且不重复", () => {
  withTempDir("herdr-orch-mropen-blk-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", "#!/bin/sh\nexit 0\n");
    const res = runIsolated(
      `
      import { initDb, dbRun, dbAll } from "./src/db.ts";
      import { reconcileAndDispatchMrOpen } from "./src/orchestrator.ts";

      initDb();
      const ins = (ident) => {
        const r = dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, plane_workspace, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, prompt_title, is_app, gitlab_project_id, mr_iid, mr_url, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          "wi-" + ident, "p1", "ws", ident, "demo", "/r", "/w", "feat/" + ident, "plane-" + ident, "plane-worker", "标题 " + ident, 0, 1, 15, "https://git.example.com/g/demo/-/merge_requests/15", "mr_open", 100
        );
        return Number(r.lastInsertRowid);
      };

      const idWithNote = ins("note-blk");
      const idNoNote = ins("idle-blk");
      dbRun("INSERT INTO review_notes (binding_id, author, note, created_at) VALUES (?,?,?,?)", idWithNote, "alice", "@plane fix", 1000);

      const sent = [];
      const notifyDeps = {
        env: { FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test" },
        events: new Set(["blocked"]),
        fetchAssignees: async () => [],
        kit: {
          async pushMessage(factory, { channels }) {
            for (const ch of channels) sent.push(await factory(ch));
            return channels.map(ch => ({ channel: ch, status: "accepted" }));
          },
        },
      };
      const terminals = [
        { address: "t1", name: "plane-note-blk", parent: null, state: "live", status: "blocked", turn: 3 },
        { address: "t2", name: "plane-idle-blk", parent: null, state: "live", status: "blocked", turn: 1 },
      ];

      await reconcileAndDispatchMrOpen({ terminals, stallDelaySec: 30, now: 1050, notifyDeps });
      await reconcileAndDispatchMrOpen({ terminals, stallDelaySec: 30, now: 1085, notifyDeps });
      await reconcileAndDispatchMrOpen({ terminals, stallDelaySec: 30, now: 1100, notifyDeps });
      await Bun.sleep(10);

      console.log(JSON.stringify({
        sent,
        notifs: dbAll("SELECT binding_id, event, dedup_key FROM notifications"),
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        REVIEW_DEBOUNCE_SEC: "15",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr + res.stdout);
    const d = res.json();
    assert.equal(d.sent.length, 1);
    assert.equal(d.sent[0].title, "⏸️ 任务需人工介入｜note-blk");
    assert.ok(d.sent[0].content.includes("hc attach t1"), d.sent[0].content);
    assert.equal(d.notifs.length, 1);
    assert.equal(d.notifs[0].dedup_key, "blocked:1:mr_open:t1:blocked:3");
  });
});

test("reconcileWorkingBindings：停摆暂停执行时限，停摆满 STALL_RELEASE_SEC 释放并发槽，停摆超限按 stall_timeout 收口", () => {
  withTempDir("herdr-orch-stall-slot-", (root) => {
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
      import { reconcileWorkingBindings, reconcileAndDispatchMrOpen } from "./src/orchestrator.ts";
      import { activeElapsedSec, slotReleased } from "./src/stall.ts";

      initDb();
      const ins = (ident, status, extra = {}) => {
        const row = {
          work_item_id: "wi-" + ident, plane_project_id: "p1", plane_workspace: "ws", ident,
          repo_name: "demo", repo_dir: "/r", worktree_path: "/w", branch: "feat/" + ident,
          hc_session: "plane-" + ident, template: "plane-worker", prompt_title: "需求 " + ident,
          is_app: 0, gitlab_project_id: 1, mr_iid: null, mr_url: "", status,
          started_at: 1000, working_started_at: 1000, created_at: 1000, ...extra,
        };
        const keys = Object.keys(row);
        const r = dbRun(\`INSERT INTO work_bindings (\${keys.join(",")}) VALUES (\${keys.map(() => "?").join(",")})\`, ...keys.map(k => row[k]));
        return Number(r.lastInsertRowid);
      };
      const snap = (id) => dbGet("SELECT status, fail_reason, needs_human, stalled_seconds, stall_since FROM work_bindings WHERE id = ?", id);
      const active = (id, now) => activeElapsedSec(dbGet("SELECT working_started_at, started_at, created_at, stalled_seconds, stall_since FROM work_bindings WHERE id = ?", id), now);

      // quota-1：t=1010 起因额度限制 blocked，1320 恢复，1330 再次 blocked 直到停摆超限
      // pause-1：1100 到 1200 停摆 100s，其余时间在干活
      // active-1：一直在干活
      // fix-1：mr_open，评论已就绪，等并发池有空位
      const idQuota = ins("quota-1", "working");
      const idPause = ins("pause-1", "working");
      const idActive = ins("active-1", "working");
      const idFix = ins("fix-1", "mr_open", { mr_iid: 30, mr_url: "https://git.example.com/g/demo/-/merge_requests/30", working_started_at: null });
      dbRun("INSERT INTO review_notes (binding_id, author, note, created_at) VALUES (?,?,?,?)", idFix, "alice", "@plane fix", 900);

      // 四个主终端的状态，传 undefined 表示该终端已不在
      const term = (address, name, status) => status
        ? [{ address, name: "plane-" + name, parent: null, state: "live", status, turn: 1 }]
        : [];
      const T = (quota, pause, active, fix = "idle") => [
        ...term("t1", "quota-1", quota), ...term("t2", "pause-1", pause),
        ...term("t3", "active-1", active), ...term("t4", "fix-1", fix),
      ];
      const reconcile = (terminals, now) => reconcileWorkingBindings({ terminals, now, findDeliveredMrFn: async () => ({ status: "not_found" }) });
      const mrOpen = (terminals, now) => reconcileAndDispatchMrOpen({ terminals, now, stallDelaySec: 30 });
      const blockedRest = () => T("blocked", "working", "working");
      const out = {};

      // t=1010：quota-1 显式 blocked，立即记停摆起点；并发池 3/3 被占，fix-1 不派发
      let terminals = blockedRest();
      await reconcile(terminals, 1010);
      await mrOpen(terminals, 1010);
      out.t1010 = { quota: snap(idQuota), fixStatus: snap(idFix).status };

      // t=1100 -> 1200：pause-1 停摆 100s 后恢复，累计 100s
      await reconcile(T("blocked", "blocked", "working"), 1100);
      out.t1100Pause = snap(idPause);
      await reconcile(blockedRest(), 1200);
      out.t1200Pause = snap(idPause);

      // t=1309：停摆 299s，槽位未释放
      terminals = blockedRest();
      await reconcile(terminals, 1309);
      await mrOpen(terminals, 1309);
      out.t1309 = {
        quotaActive: active(idQuota, 1309),
        quotaReleased: slotReleased(snap(idQuota), 1309),
        fixStatus: snap(idFix).status,
      };

      // t=1310：停摆满 300s，释放并发槽，fix-1 被派发并带着干净的停摆字段进入 working
      await mrOpen(terminals, 1310);
      out.t1310 = { quotaReleased: slotReleased(snap(idQuota), 1310), fix: snap(idFix) };

      // t=1320：quota-1 恢复工作，停摆 310s 入账，重新占用并发槽（fix-1 此后不再参与，已派发的返修照常进行）
      await reconcile(T("working", "working", "working"), 1320);
      out.t1320 = {
        quota: snap(idQuota),
        quotaReleased: slotReleased(snap(idQuota), 1320),
        quotaActive: active(idQuota, 1320),
      };

      // t=1330：quota-1 再次 blocked；t=1600 active-1 有效时长 600s 未超
      await reconcile(T("blocked", "working", "working"), 1330);
      out.t1330Quota = snap(idQuota);
      await reconcile(T("blocked", "working", "working"), 1600);
      out.t1600Active = snap(idActive).status;

      // t=1605：active-1 有效时长 601s -> working_timeout
      await reconcile(T("blocked", "working", "working"), 1605);
      out.t1605Active = snap(idActive);

      // t=1695 -> 1705：pause-1 墙钟已 695s/705s，扣除 100s 停摆后分别在时限内、外
      await reconcile(T("blocked", "working"), 1695);
      out.t1695Pause = snap(idPause).status;
      await reconcile(T("blocked", "working"), 1705);
      out.t1705Pause = snap(idPause);

      // t=3329 -> 3335：quota-1 第二次停摆 1999s/2005s，超过 STALL_MAX_SECONDS=2000 -> stall_timeout
      await reconcile(T("blocked"), 3329);
      out.t3329Quota = snap(idQuota).status;
      await reconcile(T("blocked"), 3335);
      out.t3335Quota = snap(idQuota);

      console.log(JSON.stringify(out));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        BOOT_GRACE_SEC: "30",
        MAX_WORKING_SECONDS: "600",
        STALL_RELEASE_SEC: "300",
        STALL_MAX_SECONDS: "2000",
        REVIEW_DEBOUNCE_SEC: "15",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr + res.stdout);
    const d = res.json();

    // 显式 blocked 立即记停摆起点，此时并发池 3/3 被占，评论不派发
    assert.deepEqual(d.t1010, {
      quota: { status: "working", fail_reason: "", needs_human: 0, stalled_seconds: 0, stall_since: 1010 },
      fixStatus: "mr_open",
    });
    // 短暂停摆：记起点，恢复后累计时长、清空起点
    assert.deepEqual(d.t1100Pause, { status: "working", fail_reason: "", needs_human: 0, stalled_seconds: 0, stall_since: 1100 });
    assert.deepEqual(d.t1200Pause, { status: "working", fail_reason: "", needs_human: 0, stalled_seconds: 100, stall_since: null });
    // 停摆 299s：墙钟 309s 里有效时长只有 10s，槽位还没释放
    assert.deepEqual(d.t1309, { quotaActive: 10, quotaReleased: false, fixStatus: "mr_open" });
    // 停摆满 300s：槽位释放，等待中的评论被派发
    assert.equal(d.t1310.quotaReleased, true);
    assert.deepEqual(d.t1310.fix, { status: "working", fail_reason: "", needs_human: 0, stalled_seconds: 0, stall_since: null });
    // 恢复工作：停摆 310s 入账并重新占槽
    assert.deepEqual(d.t1320.quota, { status: "working", fail_reason: "", needs_human: 0, stalled_seconds: 310, stall_since: null });
    assert.equal(d.t1320.quotaReleased, false);
    assert.equal(d.t1320.quotaActive, 10);
    assert.equal(d.t1330Quota.stall_since, 1330);
    // 有效时长 600s 未超、601s 超：working_timeout
    assert.equal(d.t1600Active, "working");
    assert.deepEqual(d.t1605Active, { status: "timeout", fail_reason: "working_timeout:developing", needs_human: 1, stalled_seconds: 0, stall_since: null });
    // 墙钟 705s 但有效时长 605s 才超时：停摆的 100s 不计入
    assert.equal(d.t1695Pause, "working");
    assert.deepEqual(d.t1705Pause, { status: "timeout", fail_reason: "working_timeout:developing", needs_human: 1, stalled_seconds: 100, stall_since: null });
    // 第二次停摆 1999s 未超、2005s 超：stall_timeout
    assert.equal(d.t3329Quota, "working");
    assert.deepEqual(d.t3335Quota, { status: "timeout", fail_reason: "stall_timeout:developing", needs_human: 1, stalled_seconds: 310, stall_since: 1330 });

    const hcCalls = fs.readFileSync(callsLog, "utf8");
    assert.match(hcCalls, /send t4/);
    for (const t of ["t1", "t2", "t3"]) assert.match(hcCalls, new RegExp(`kill ${t}\\n`));
  });
});
