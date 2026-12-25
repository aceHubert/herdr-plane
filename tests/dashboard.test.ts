import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { ensureSafeProcessEnv, runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

ensureSafeProcessEnv();
const { dashboardPage, parseStatusQuery } = await import("../src/web/dashboard.ts");

test("dashboardPage：返回 HTML 响应与 UTF-8 Content-Type", async () => {
  const res = dashboardPage();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  const html = await res.text();
  assert.match(html, /<!doctype html>|<html/i);
});

test("parseStatusQuery：解析正整数分页参数与已知状态键，忽略非法值", () => {
  assert.deepEqual(
    parseStatusQuery(new Request("http://127.0.0.1/api/status?page=2&pageSize=25&status=working")),
    { page: 2, pageSize: 25, status: "working" },
  );
  assert.deepEqual(
    parseStatusQuery(new Request("http://127.0.0.1/api/status?page=0&pageSize=-5&status=unknown")),
    { page: undefined, pageSize: undefined, status: "" },
  );
  assert.deepEqual(
    parseStatusQuery(new Request("http://127.0.0.1/api/status?page=1.5&pageSize=abc")),
    { page: undefined, pageSize: undefined, status: "" },
  );
  assert.equal(
    parseStatusQuery(new Request("http://127.0.0.1/api/status?status=active")).status,
    "active",
  );
  assert.equal(parseStatusQuery(new Request("http://127.0.0.1/api/status?status=blocked")).status, "blocked");
});

test("statusSnapshot、apiLogHandler 与 apiReportsHandler：分页、过滤、并发池、归档日志回退与 404", () => {
  withTempDir("herdr-dash-", (root) => {
    const mockHcFail = writeExecutableScript(root, "mock-hc", "#!/bin/sh\necho 'no terminal' >&2\nexit 1\n");

    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { archiveTerminalLog, bindingArtifactDir, initLoopState, writeLoopState, writeReportAtomic, defaultReportPath } from "./src/review_protocol.ts";
      import { statusSnapshot, apiLogHandler, apiReportsHandler } from "./src/web/dashboard.ts";

      initDb();
      const ins = (ident, status, platform) => {
        const r = dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, plane_workspace, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, platform_hint, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          "wi-" + ident, "p1", "ws", ident, "demo", "/r", "/w", "feat/" + ident, "plane-" + ident, "plane-orchestrator", platform, status, 100
        );
        return Number(r.lastInsertRowid);
      };
      const id1 = ins("app-1", "working", "iOS/Android");
      ins("gen-2", "working", "General");
      const id3 = ins("done-3", "merged", "General");
      ins("waiting-4", "blocked", "iOS");

      const dir3 = bindingArtifactDir(id3);
      const done = initLoopState(dir3, {
        bindingId: id3, ident: "done-3", trunk: "main", branch: "feat/done-3", worktreePath: "/w",
      });
      writeLoopState(dir3, { ...done, worktree_recycled_at: 123 });
      const dir1 = bindingArtifactDir(id1);
      initLoopState(dir1, {
        bindingId: id1, ident: "app-1", trunk: "main", branch: "feat/app-1",
        worktreePath: "/w",
      });
      archiveTerminalLog(dir1, "plane-app-1", "archived output line");
      writeReportAtomic(defaultReportPath(dir1, 1), {
        bindingId: id1, workItem: "app-1", round: 1,
        commit: "1234567", reviewer: "t9", verdict: "PASS", summary: "ok", issues: "",
      });
      dbRun("INSERT INTO review_notes (binding_id, author, note, created_at) VALUES (?,?,?,?)", id1, "bob", "@plane check", 101);

      const terminals = [
        { address: "t1", name: "plane-app-1", parent: null, state: "live", status: "blocked" },
        { address: "t2", name: "plane-gen-2", parent: null, state: "live", status: "working" },
        { address: "t3", name: "w-app-1-1", parent: "t1", state: "live", status: "working", template: "plane-app-worker",
          labels: { plane_binding: String(id1), orch: "w-app-1-1", orch_access: "write" } },
        { address: "t4", name: "plane-waiting-4", parent: null, state: "live", status: "idle" },
      ];

      // 越界页码回落到最后一页，且 status="active" 过滤掉 merged
      const activeSnap = statusSnapshot({ page: 99, pageSize: 1, status: "active" }, terminals);
      const blockedSnap = statusSnapshot({ status: "blocked" }, terminals);
      const allSnap = statusSnapshot({ page: 1, pageSize: 10 }, terminals);

      // apiLogHandler：404 与回退归档日志
      const log404 = apiLogHandler(Object.assign(new Request("http://127.0.0.1/api/log/999"), { params: { id: "999" } }));
      const logArchived = apiLogHandler(Object.assign(new Request("http://127.0.0.1/api/log/" + id1), { params: { id: String(id1) } }));

      // apiReportsHandler：404 与正常返回
      const rep404 = apiReportsHandler(Object.assign(new Request("http://127.0.0.1/api/reports/999"), { params: { id: "999" } }));
      const repOk = apiReportsHandler(Object.assign(new Request("http://127.0.0.1/api/reports/" + id1), { params: { id: String(id1) } }));

      console.log(JSON.stringify({
        activeTotal: activeSnap.total,
        activePage: activeSnap.page,
        blocked: blockedSnap.bindings.map(b => [b.ident, b.blocked]),
        pools: allSnap.pools,
        filteredPool: blockedSnap.pools.working,
        unavailable: statusSnapshot().pools,
        recycled: allSnap.bindings.find(b => b.id === id3).loop_state.worktree_recycled_at,
        counts: allSnap.counts,
        appBinding: allSnap.bindings.find(b => b.id === id1),
        log404Status: log404.status,
        logArchivedBody: await logArchived.json(),
        rep404Status: rep404.status,
        repOkBody: await repOk.json(),
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHcFail,
        MAX_CONCURRENT: "4",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.activeTotal, 3);
    assert.equal(d.activePage, 3);
    assert.deepEqual(d.pools, { working: { used: 2, max: 4 }, mergeReview: { used: 0, max: 1 } });
    assert.deepEqual(d.filteredPool, d.pools.working);
    assert.deepEqual(d.unavailable, { working: { used: null, max: 4 }, mergeReview: { used: null, max: 1 } });
    assert.equal(d.recycled, 123);
    assert.equal(d.appBinding.worktree_path, "/w");
    assert.equal(d.appBinding.loop_state.worktree_recycled_at, null);
    assert.deepEqual(d.counts, { working: 2, merged: 1, blocked: 1 });
    assert.deepEqual(d.blocked, [["waiting-4", false]]);
    assert.equal(d.appBinding.platform_hint, "iOS/Android");
    const child = d.appBinding.session_tree.children[0];
    assert.equal(child.job, "w-app-1-1");
    assert.equal(child.template, "plane-app-worker");
    assert.equal(child.access, "write");
    assert.equal(d.appBinding.blocked, true);
    assert.deepEqual(d.appBinding.blocked_terminals, ["t1"]);
    assert.equal(d.appBinding.report_count, 1);
    assert.equal(d.appBinding.archived_log_count, 1);
    assert.equal(d.appBinding.pending_notes, 1);
    assert.equal(d.log404Status, 404);
    assert.equal(d.logArchivedBody.source, "archived");
    assert.match(d.logArchivedBody.text, /archived output line/);
    assert.equal(d.rep404Status, 404);
    assert.equal(d.repOkBody.reports.length, 1);
    assert.equal(d.repOkBody.reports[0].name, "accept-r1.md");
    assert.equal(d.repOkBody.reviewNotes.length, 1);
  });
});

test("statusSnapshot：停摆满 STALL_RELEASE_SEC 的 working 绑定不计入并发池，并带出停摆计时字段", async () => {
  // 网页的时长单元格带上停摆字段，前端据此扣除
  assert.match(await dashboardPage().text(), /data-paused="\$\{r\.stalled_seconds \|\| 0\}"/);

  withTempDir("herdr-dash-stall-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc",
      `#!/bin/sh\necho '{"terminals":[{"address":"t2","name":"plane-running-2","state":"live"}]}'\n`);
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { statusSnapshot } from "./src/web/dashboard.ts";

      initDb();
      const now = Date.now() / 1000;
      const ins = (ident, stallSince, stalledSeconds) => {
        const r = dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, plane_workspace, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at, working_started_at, stalled_seconds, stall_since) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          "wi-" + ident, "p1", "ws", ident, "demo", "/r", "/w", "feat/" + ident, "plane-" + ident, "plane-orchestrator", "working", 1000, now - 1000, stalledSeconds, stallSince
        );
        return Number(r.lastInsertRowid);
      };
      // stalled-1 已停摆 301s；running-2 一直在干活；short-3 只停摆了 10s
      const idStalled = ins("stalled-1", now - 301, 120);
      ins("running-2", null, 0);
      ins("short-3", now - 10, 0);
      const terminals = [
        { address: "t1", name: "plane-stalled-1", parent: null, state: "live", status: "blocked" },
        { address: "t2", name: "plane-running-2", parent: null, state: "live", status: "working" },
        { address: "t3", name: "plane-short-3", parent: null, state: "live", status: "blocked" },
      ];
      const snap = statusSnapshot({}, terminals);
      const stalled = snap.bindings.find(b => b.id === idStalled);
      console.log(JSON.stringify({
        first: statusSnapshot().pools.working,
        empty: statusSnapshot({}, []).pools.working,
        pools: snap.pools,
        stalled: { stalled_seconds: stalled.stalled_seconds, stall_since: stalled.stall_since },
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        MAX_CONCURRENT: "4",
        STALL_RELEASE_SEC: "300",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr + res.stdout);
    const d = res.json();
    // running-2 和停摆未满 300s 的 short-3 仍各占一个槽位。
    // 调度器尚未缓存快照时，首次 hc 查询只找到 running-2。
    assert.deepEqual(d.first, { used: 1, max: 4 });
    assert.deepEqual(d.empty, { used: 0, max: 4 });
    assert.deepEqual(d.pools, { working: { used: 2, max: 4 }, mergeReview: { used: 0, max: 1 } });
    assert.equal(d.stalled.stalled_seconds, 120);
    assert.ok(Math.abs(d.stalled.stall_since - (Date.now() / 1000 - 301)) < 5, String(d.stalled.stall_since));
  });
});

test("statusSnapshot：为工单拼接 work_url，缺失 project/work_item 时返回 null", async () => {
  const html = await dashboardPage().text();
  assert.ok(html.includes('href="${esc(r.work_url)}"'), "dashboard.html 应将 #id 渲染为 work_url 链接");

  withTempDir("herdr-dash-workurl-", (root) => {
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { statusSnapshot } from "./src/web/dashboard.ts";
      initDb();
      dbRun(\`INSERT INTO work_bindings (work_item_id, plane_project_id, plane_workspace, ident, repo_name, repo_dir, worktree_path, trunk, branch, template, hc_session, status, created_at)
        VALUES ('wi-100', 'proj-1', 'team-a', 'demo-100', 'demo', '/tmp/r', '/tmp/w', 'main', 'feat/100', 'plane-orchestrator', 'plane-demo-100', 'queued', 1700000000)\`);
      dbRun(\`INSERT INTO work_bindings (work_item_id, plane_project_id, plane_workspace, ident, repo_name, repo_dir, worktree_path, trunk, branch, template, hc_session, status, created_at)
        VALUES ('', '', 'team-a', 'demo-101', 'demo', '/tmp/r', '/tmp/w2', 'main', 'feat/101', 'plane-orchestrator', 'plane-demo-101', 'queued', 1700000001)\`);
      const snap = statusSnapshot({ status: "all" });
      console.log(JSON.stringify(snap.bindings.map((b) => ({ ident: b.ident, work_url: b.work_url }))));
      `,
      {
        QUEUE_DB: path.join(root, "jobs.db"),
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        PLANE_URL: "https://plane.example.com",
        PLANE_WORKSPACE: "team-a",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr + res.stdout);
    const list = res.json();
    assert.deepEqual(list, [
      { ident: "demo-101", work_url: null },
      { ident: "demo-100", work_url: "https://plane.example.com/team-a/projects/proj-1/issues/wi-100/" },
    ]);
  });
});
