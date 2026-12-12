import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

test("patrolOnce：只扫描通过 PLANE_WEBHOOK_FILTER 的项目，未通过的不拉工单也不入队", () => {
  withTempDir("herdr-patrol-filter-", (root) => {
    const mockHc = writeExecutableScript(
      root,
      "mock-hc",
      "#!/bin/sh\nif [ \"$1\" = ls ]; then echo '{\"terminals\":[]}'; fi\nexit 0\n",
    );

    const res = runIsolated(
      `
      import { initDb, dbAll } from "./src/db.ts";
      import { patrolOnce } from "./src/patrol.ts";

      initDb();
      // 按 URL 路由 /projects/、/projects/<id>/states/、/issues/、/labels/
      const requests = [];
      globalThis.fetch = async (url) => {
        const u = String(url);
        requests.push(u);
        const json = (body) => new Response(JSON.stringify(body), { status: 200 });
        const parts = u.split("/");
        const i = parts.indexOf("projects");
        const pid = parts[i + 1], kind = parts[i + 2];
        if (pid.startsWith("?")) {
          return json({ results: [{ id: "proj-in" }, { id: "proj-out" }], next_page_results: false });
        }
        if (kind === "states") return json([{ id: "s1", group: "started" }]);
        if (kind === "labels") return json({ results: [] });
        return json({
          results: [{
            id: "wi-" + pid,
            sequence_id: pid === "proj-in" ? 31 : 32,
            state: "s1",
            name: "巡检筛选",
            labels: [{ name: "agent-ready" }, { name: "repo:grp/demo-app" }],
          }],
          next_page_results: false,
        });
      };

      await patrolOnce();
      const rows = dbAll("SELECT work_item_id FROM work_bindings ORDER BY id ASC");
      const touched = requests.filter(u => u.includes("proj-out"));
      console.log(JSON.stringify({ rows, touched }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        LOG_RAW_PAYLOAD: "0",
        HC_BIN: mockHc,
        PLANE_URL: "http://plane.test",
        PLANE_WEBHOOK_FILTER: '{"projects":["proj-in"]}',
        PLANE_WORKSPACES: JSON.stringify({ "team-a": { secret: "secret-a", api_key: "key-a" } }),
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    // proj-in 的工单补入队；proj-out 除了项目列表外没有任何请求（未拉状态、工单、标签）
    assert.deepEqual(res.json(), { rows: [{ work_item_id: "wi-proj-in" }], touched: [] });
  });
});

test("reapOrphanTerminals：保护活跃/排障/活父后代终端与非前缀终端，仅清理无主 finished 孤儿", () => {
  withTempDir("herdr-patrol-orphan-", (root) => {
    const callsLog = path.join(root, "hc.log");
    const mockHc = writeExecutableScript(
      root,
      "mock-hc",
      `#!/bin/sh
echo "$@" >> "${callsLog}"
exit 0
`,
    );

    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { reapOrphanTerminals } from "./src/patrol.ts";

      initDb();
      const ins = (ident, status, needsHuman = 0) => {
        dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, needs_human, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
          "wi-" + ident, "p1", ident, "demo", "/r", "/w", "feat/" + ident, "plane-" + ident, "plane-worker", status, needsHuman, 1
        );
      };
      ins("active-1", "working", 0);
      ins("human-2", "failed", 1);

      const terminals = [
        { address: "t_live_parent", name: "plane-active-1", parent: null, state: "live" },
        { address: "t_live_child", name: "acc-active-1", parent: "t_live_parent", state: "finished" },
        { address: "t_human", name: "plane-human-2", parent: null, state: "finished" },
        { address: "t_other_prefix", name: "shell-misc", parent: null, state: "finished" },
        { address: "t_orphan", name: "plane-orphan-9", parent: null, state: "finished" },
        { address: "t_orphan_acc", name: "acc-orphan-9", parent: null, state: "finished" },
        { address: "t_orphan_mrv", name: "mrv-orphan-9", parent: null, state: "finished" },
      ];
      const removed = reapOrphanTerminals(terminals);
      console.log(JSON.stringify({ removed }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.json().removed, 3);
    const logContent = fs.readFileSync(callsLog, "utf8");
    assert.match(logContent, /rm t_orphan/);
    assert.match(logContent, /rm t_orphan_acc/);
    assert.match(logContent, /rm t_orphan_mrv/);
    assert.doesNotMatch(logContent, /t_live_parent|t_live_child|t_human|t_other_prefix/);
  });
});

test("reapUnrecycledTerminalBindings：补回收已 merged/closed 未标记 recycled 的残留终端", () => {
  withTempDir("herdr-patrol-recycle-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", "#!/bin/sh\nexit 0\n");
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { reapUnrecycledTerminalBindings } from "./src/patrol.ts";
      import { bindingArtifactDir, readLoopState } from "./src/review_protocol.ts";

      initDb();
      const r = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        "wi-1", "p1", "m-1", "demo", "/r", "/w", "feat/m-1", "plane-m-1", "plane-worker", "merged", 1
      );
      const id = Number(r.lastInsertRowid);
      const terminals = [
        { address: "t1", name: "plane-m-1", parent: null, state: "finished" },
      ];
      const first = reapUnrecycledTerminalBindings(terminals, { now: 5000 });
      const second = reapUnrecycledTerminalBindings(terminals, { now: 5010 });
      const state = readLoopState(bindingArtifactDir(id));
      console.log(JSON.stringify({ first, second, recycledAt: state?.idle_window?.recycled_at ?? null }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.first, 1);
    assert.equal(d.second, 0);
    assert.equal(d.recycledAt, 5000);
  });
});

test("reapTimeoutBindings：只为人工评论且验收提交一致的返修解除人工标记，自动打回保留原轮次", () => {
  withTempDir("herdr-patrol-resume-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", "#!/bin/sh\nexit 0\n");
    const res = runIsolated(`
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { reapTimeoutBindings } from "./src/patrol.ts";
      import {
        bindingArtifactDir, ensureLoopStateForBinding, readLoopState, writeLoopState, startMrFixBatch,
        recordReviewRequest, defaultReportPath, writeReportAtomic, verifyAndRecordReport, finishMrFixBatch,
        ensureAutoReviewReady, recordAutoReviewDispatch, recordAutoReviewVerdict,
      } from "./src/review_protocol.ts";
      initDb();
      const setup = (ident, author, needsHuman) => {
        const id = Number(dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, mr_iid, status, needs_human, working_started_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          ident, "p", ident, "demo", "/r", "/w", "feat/" + ident, "plane-" + ident, "plane-worker", 20, "working", needsHuman, 1000, 1000
        ).lastInsertRowid);
        const noteId = Number(dbRun(
          "INSERT INTO review_notes (binding_id, author, note, created_at, handled) VALUES (?,?,?,?,1)",
          id, author, author === "alice" ? "@plane 请修复" : "[Agent][Merge-Review] 独立审核打回返修", 990
        ).lastInsertRowid);
        const dir = bindingArtifactDir(id);
        const state = ensureLoopStateForBinding(dir, dbGet("SELECT * FROM work_bindings WHERE id = ?", id));
        state.delivery = {
          sha: "bbbbbbb", round: 2, verdict: needsHuman ? "fail" : "pass", needs_human: Boolean(needsHuman),
          prepared_at: 800, report_path: "initial.md", mr_iid: 20,
        };
        writeLoopState(dir, state);
        ensureAutoReviewReady(dir, { sha: "bbbbbbb", now: 800 });
        recordAutoReviewDispatch(dir, { sha: "bbbbbbb", reviewerTerminalId: "t9", round: 1, now: 900 });
        recordAutoReviewVerdict(dir, {
          sha: "bbbbbbb", verdict: needsHuman ? "needs_human" : "changes_requested", summary: "补测", now: 950,
        });
        const batchId = "b-" + ident;
        startMrFixBatch(dir, { batchId, noteIds: [noteId], mode: "reuse", workerTerminalId: "t1", now: 1000 });
        recordReviewRequest(dir, { batchId, round: 1, attempt: 1, sha: "aaaaaaa", reviewerId: "t2" });
        writeReportAtomic(defaultReportPath(dir, 1, 1, batchId), {
          bindingId: id, batchId, workItem: ident, round: 1, attempt: 1,
          commit: "aaaaaaa", reviewer: "t2", verdict: "PASS", summary: "ok", issues: "",
        });
        verifyAndRecordReport(dir, { batchId, fromReviewerId: "t2" });
        const result = finishMrFixBatch(dir, { batchId, commitSha: "aaaaaaa", now: 1100 });
        if (!result.ok) throw new Error(result.error);
        return id;
      };
      const human = setup("fix-1", "alice", 1);
      const mismatched = setup("fix-2", "alice", 1);
      const bot = setup("fix-3", "merge-reviewer", 1);
      const automatic = setup("fix-4", "merge-reviewer", 0);
      const dir = bindingArtifactDir(mismatched);
      const stale = readLoopState(dir);
      stale.mr_fix.commit_sha = "ccccccc";
      writeLoopState(dir, stale);
      await reapTimeoutBindings([], { now: 1800 });
      const snapshot = id => {
        const row = dbGet("SELECT status, needs_human FROM work_bindings WHERE id = ?", id);
        const state = readLoopState(bindingArtifactDir(id));
        return { ...row, review: state.auto_review, delivery: state.delivery };
      };
      console.log(JSON.stringify([human, mismatched, bot, automatic].map(snapshot)));
    `, {
      QUEUE_DB: ":memory:", ARTIFACTS_ROOT: path.join(root, "artifacts"), HC_BIN: mockHc,
      MAX_WORKING_SECONDS: "600", AUTO_MERGE_ENABLED: "1",
    });
    assert.equal(res.exitCode, 0, res.stderr + res.stdout);
    const [human, mismatched, bot, automatic] = res.json();
    assert.equal(human.status, "mr_open");
    assert.equal(human.needs_human, 0);
    assert.equal(human.review.status, "waiting");
    assert.equal(human.review.head_sha, "aaaaaaa");
    assert.equal(human.review.ready_at, 1800);
    assert.equal(human.delivery.verdict, "fail");
    assert.equal(human.review.round, 0);
    assert.deepEqual(human.review.reviewed_shas, []);
    assert.equal(human.review.resumed_at, 1800);
    assert.equal(human.review.history.length, 1);
    assert.equal(human.review.history[0].verdict, "needs_human");
    for (const blocked of [mismatched, bot]) {
      assert.equal(blocked.status, "mr_open");
      assert.equal(blocked.needs_human, 1);
    }
    assert.equal(automatic.needs_human, 0);
    assert.equal(automatic.review.round, 1);
    assert.deepEqual(automatic.review.reviewed_shas, ["bbbbbbb"]);
    assert.equal(automatic.review.status, "waiting");
  });
});

test("reapTimeoutBindings：执行时限扣除停摆时长，停摆超限按 stall_timeout 收口", () => {
  withTempDir("herdr-patrol-timeout-", (root) => {
    const callsLog = path.join(root, "hc.log");
    const mockHc = writeExecutableScript(
      root,
      "mock-hc",
      `#!/bin/sh
echo "$@" >> "${callsLog}"
exit 0
`,
    );

    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { reapTimeoutBindings } from "./src/patrol.ts";
      import { bindingArtifactDir, initLoopState, readLoopState, startMrFixBatch } from "./src/review_protocol.ts";

      initDb();
      const ins = (ident, extra = {}) => {
        const r = dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, is_app, gitlab_project_id, mr_iid, status, started_at, working_started_at, created_at, stalled_seconds, stall_since) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          "wi-" + ident, "p1", ident, "demo", "/r", "/w", "feat/" + ident, "plane-" + ident, "plane-worker", 0, 1, 20, "working", 1000, 1000, 1000, extra.stalledSeconds ?? 0, extra.stallSince ?? null
        );
        const id = Number(r.lastInsertRowid);
        const dir = bindingArtifactDir(id);
        initLoopState(dir, {
          bindingId: id, ident, trunk: "main", branch: "feat/" + ident,
          worktreePath: "", reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
        });
        startMrFixBatch(dir, { batchId: "b-" + ident, noteIds: [1], mode: "reuse", workerTerminalId: "t-" + ident, now: 1000 });
        return id;
      };
      // run-1：墙钟里停摆过 400s；stall-2：从 t=1000 起一直停摆
      const idRun = ins("run-1", { stalledSeconds: 400 });
      const idStall = ins("stall-2", { stallSince: 1000 });
      const terminals = [
        { address: "t-run-1", name: "plane-run-1", parent: null, state: "live", status: "working" },
        { address: "t-stall-2", name: "plane-stall-2", parent: null, state: "live", status: "blocked" },
      ];

      // MAX_WORKING_SECONDS=600，STALL_MAX_SECONDS=2000
      const at1700 = await reapTimeoutBindings(terminals, { now: 1700 });
      const at2005 = await reapTimeoutBindings(terminals, { now: 2005 });
      const at2999 = await reapTimeoutBindings(terminals, { now: 2999 });
      const at3005 = await reapTimeoutBindings(terminals, { now: 3005 });
      console.log(JSON.stringify({
        at1700, at2005, at2999, at3005,
        runRow: dbGet("SELECT status, needs_human, fail_reason FROM work_bindings WHERE id = ?", idRun),
        stallRow: dbGet("SELECT status, needs_human, fail_reason FROM work_bindings WHERE id = ?", idStall),
        runBatch: readLoopState(bindingArtifactDir(idRun))?.mr_fix?.status ?? null,
        stallBatch: readLoopState(bindingArtifactDir(idStall))?.mr_fix?.status ?? null,
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        MAX_WORKING_SECONDS: "600",
        STALL_MAX_SECONDS: "2000",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr + res.stdout);
    const d = res.json();
    // 墙钟 700s 但有效时长只有 300s；stall-2 停摆 700s
    assert.equal(d.at1700, 0);
    // run-1 有效时长 605s -> fix_timeout；stall-2 停摆 1005s 仍未超限
    assert.equal(d.at2005, 1);
    // stall-2 停摆 1999s 未超、2005s 超 -> stall_timeout
    assert.equal(d.at2999, 0);
    assert.equal(d.at3005, 1);
    assert.deepEqual(d.runRow, { status: "mr_open", needs_human: 1, fail_reason: "mr_fix_needs_human:fix_timeout" });
    assert.deepEqual(d.stallRow, { status: "mr_open", needs_human: 1, fail_reason: "mr_fix_needs_human:stall_timeout" });
    assert.equal(d.runBatch, "needs_human");
    assert.equal(d.stallBatch, "needs_human");
    const hcCalls = fs.readFileSync(callsLog, "utf8");
    assert.match(hcCalls, /kill t-run-1/);
    assert.match(hcCalls, /kill t-stall-2/);
  });
});
