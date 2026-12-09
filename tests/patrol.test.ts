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
