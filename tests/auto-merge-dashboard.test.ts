import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

const DASHBOARD_HTML = path.resolve(import.meta.dir, "../src/web/dashboard.html");

/** 提取内联脚本中的函数声明，供无 DOM 环境下验证渲染逻辑。 */
function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `未找到函数 ${name}`);
  const brace = source.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${name} 未闭合`);
}

function browserStubs() {
  const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
  const renderTreeNode = (_id: number, node: any) =>
    `<div class="tree-node">${esc(node.address)} ${esc(node.template || node.name || "")} ${esc(node.state)}</div>`;
  return { esc, renderTreeNode };
}

test("Dashboard：statusSnapshot 透出自动审核配置/审核池/阻塞，独立终端日志不串读", () => {
  withTempDir("herdr-auto-dash-", (root) => {
    const mockHc = writeExecutableScript(
      root,
      "mock-hc",
      `#!/bin/sh
if [ "$1" = "read" ]; then echo "offline" >&2; exit 1; fi
echo '{"terminals":[]}'
exit 0
`,
    );
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import {
        archiveTerminalLog, bindingArtifactDir, ensureAutoReviewReady, initLoopState,
        recordAutoReviewDispatch,
      } from "./src/review_protocol.ts";
      import { statusSnapshot, apiLogHandler, apiReportsHandler } from "./src/web/dashboard.ts";

      initDb();
      const ins = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi-1", "p1", "demo-1", "demo", "/r", "/w", "feat/demo-1", "plane-demo-1", "plane-worker", 7, 12, "mr_open", 1
      );
      const id = Number(ins.lastInsertRowid);
      const dir = bindingArtifactDir(id);
      initLoopState(dir, {
        bindingId: id, ident: "demo-1", trunk: "main", branch: "feat/demo-1",
        worktreePath: "/w", reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
      });
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 100 });
      recordAutoReviewDispatch(dir, { sha: "abc1234", round: 1, reviewerTerminalId: "t9", now: 110 });
      archiveTerminalLog(dir, "plane-demo-1", "MAIN ARCHIVE");

      const terminals = [
        { address: "t1", name: "plane-demo-1", parent: null, state: "live", status: "idle", template: "plane-worker" },
        { address: "t9", name: "mrv-demo-1", parent: null, state: "live", status: "blocked", template: "merge-reviewer" },
      ];
      const snap = statusSnapshot({}, terminals);
      const binding = snap.bindings.find(b => b.id === id);
      const explicit = await apiLogHandler(Object.assign(new Request("http://127.0.0.1/api/log/" + id + "?terminal=t9"), { params: { id: String(id) } })).json();
      const autoBefore = await apiLogHandler(Object.assign(new Request("http://127.0.0.1/api/log/" + id + "?target=auto"), { params: { id: String(id) } })).json();
      const mainDefault = await apiLogHandler(Object.assign(new Request("http://127.0.0.1/api/log/" + id), { params: { id: String(id) } })).json();
      archiveTerminalLog(dir, "t9", "MRV ARCHIVE");
      const autoAfter = await apiLogHandler(Object.assign(new Request("http://127.0.0.1/api/log/" + id + "?target=auto"), { params: { id: String(id) } })).json();
      const reports = await apiReportsHandler(Object.assign(new Request("http://127.0.0.1/api/reports/" + id), { params: { id: String(id) } })).json();

      console.log(JSON.stringify({
        autoMergeEnabled: snap.autoMergeEnabled,
        autoMergeMaxRounds: snap.autoMergeMaxRounds,
        autoMergeReviewTimeoutSec: snap.autoMergeReviewTimeoutSec,
        pools: snap.pools,
        auto: binding.loop_state?.auto_review,
        tree: binding.auto_review_tree,
        blocked: binding.blocked,
        blockedTerminals: binding.blocked_terminals,
        explicit, autoBefore, mainDefault, autoAfter,
        reportState: reports.state?.auto_review,
        archivedLogs: reports.archivedLogs,
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        AUTO_MERGE_ENABLED: "1",
        AUTO_MERGE_DELAY_SEC: "300",
        AUTO_MERGE_MAX_ROUNDS: "2",
        AUTO_MERGE_REVIEW_TIMEOUT_SEC: "900",
        MAX_MERGE_REVIEW_CONCURRENT: "2",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.autoMergeEnabled, true);
    assert.equal(d.autoMergeMaxRounds, 2);
    assert.equal(d.autoMergeReviewTimeoutSec, 900);
    assert.deepEqual(d.pools.mergeReview, { used: 1, max: 2 });
    assert.equal(d.auto.status, "running");
    assert.equal(d.tree.address, "t9");
    assert.equal(d.blocked, true);
    assert.deepEqual(d.blockedTerminals, ["t9"]);
    assert.equal(d.explicit.source, "none");
    assert.doesNotMatch(d.explicit.text, /MAIN ARCHIVE/);
    assert.equal(d.autoBefore.source, "none");
    assert.doesNotMatch(d.autoBefore.text, /MAIN ARCHIVE/);
    assert.equal(d.mainDefault.source, "archived");
    assert.match(d.mainDefault.text, /MAIN ARCHIVE/);
    assert.equal(d.autoAfter.source, "archived");
    assert.match(d.autoAfter.text, /MRV ARCHIVE/);
    assert.equal(d.reportState.status, "running");
    assert.ok(d.archivedLogs.some((log: any) => log.key === "t9" && /MRV ARCHIVE/.test(log.content)));
  });
});

test("Dashboard 页面：方案 A 上下分区、开关隐藏、审核池/审核中状态/耗时进度/日志刷新", () => {
  const html = fs.readFileSync(DASHBOARD_HTML, "utf8");
  const { esc, renderTreeNode } = browserStubs();
  const STATUS = {
    mr_open: { label: "MR 待审", color: "var(--mr)" },
    working: { label: "处理中", color: "var(--working)" },
    merged: { label: "已合并", color: "var(--merged)" },
    failed: { label: "失败", color: "var(--failed)" },
    timeout: { label: "超时", color: "var(--timeout)" },
    closed: { label: "已关闭", color: "var(--closed)" },
    queued: { label: "排队中", color: "var(--queued)" },
    publishing: { label: "发布中", color: "var(--publishing)" },
  };
  const makeSnap = (enabled: boolean) => ({
    autoMergeEnabled: enabled,
    autoMergeMaxRounds: 2,
    autoMergeReviewTimeoutSec: 900,
    pools: { app: { used: 0, max: 1 }, general: { used: 0, max: 3 }, mergeReview: { used: 1, max: 2 } },
    hcAt: 0,
  });
  const baseBinding = {
    id: 1, ident: "demo-1", repo_name: "demo", ws: "ws", is_app: 0, platform_hint: "General",
    prompt_title: "需求", status: "mr_open", mr_iid: 12, mr_url: "https://gl/mr/12",
    needs_human: 0, fail_reason: "", pending_notes: 0, created_at: 1, report_count: 0,
    archived_log_count: 0, live: true, blocked: false, session_tree: null, auto_review_tree: null,
    loop_state: null,
  };
  const arWaiting = {
    status: "waiting", ready_at: 1000, head_sha: "abc1234", round: 0,
    reviewer_terminal_id: "", reviewed_shas: [], history: [],
  };
  const arRunning = {
    status: "running", ready_at: 1000, started_at: 1100, head_sha: "abc1234", round: 1,
    reviewer_terminal_id: "t9", reviewed_shas: [], history: [],
  };

  const loadFns = (snap: any) => new Function(
    "snap", "esc", "renderTreeNode", "STATUS",
    `${extractFunction(html, "hasAiReviewExecuted")}
     ${extractFunction(html, "autoReviewBadge")}
     ${extractFunction(html, "autoReviewSectionHtml")}
     ${extractFunction(html, "sessionTreeCellHtml")}
     ${extractFunction(html, "rowHtml")}
     return { hasAiReviewExecuted, autoReviewBadge, autoReviewSectionHtml, sessionTreeCellHtml, rowHtml };`,
  )(snap, esc, renderTreeNode, STATUS);

  // 顶栏：开启才显示审核池；关闭完全不渲染（不出现「自动审核: 关」）。
  const renderPools = (snap: any) => {
    let out = "";
    const $ = () => ({ set innerHTML(v: string) { out = v; }, get innerHTML() { return out; } });
    new Function("snap", "$", `${extractFunction(html, "renderPools")}; renderPools();`)(snap, $);
    return out;
  };
  const poolsOn = renderPools(makeSnap(true));
  assert.match(poolsOn, /审核池/);
  assert.match(poolsOn, /<b>1<\/b>\/2/);
  const poolsOff = renderPools(makeSnap(false));
  assert.doesNotMatch(poolsOff, /审核池/);
  assert.doesNotMatch(poolsOff, /自动审核:\s*关/);

  // waiting 与未实际派发过 merge-reviewer（round=0 且无 history）的 aborted/needs_human 不显示 AI 审核标签或 [合并审核]。
  const onFns = loadFns(makeSnap(true));
  const waitingCell = onFns.sessionTreeCellHtml({
    ...baseBinding,
    loop_state: { phase: "delivered", round: 1, max_rounds: 3, auto_review: arWaiting },
  });
  assert.doesNotMatch(waitingCell, /\[合并审核\]/);
  for (const status of ["needs_human", "aborted"]) {
    const neverRan = { ...arWaiting, status };
    const cell = onFns.sessionTreeCellHtml({
      ...baseBinding,
      loop_state: { phase: "delivered", round: 1, max_rounds: 3, auto_review: neverRan },
    });
    const row = onFns.rowHtml({
      ...baseBinding,
      loop_state: { phase: "delivered", round: 1, max_rounds: 3, auto_review: neverRan },
    });
    assert.doesNotMatch(cell, /\[合并审核\]/, status);
    assert.doesNotMatch(row, /AI 审核|AI 打回/, status);
  }

  const liveMrv = { address: "t9", name: "mrv-demo-1", state: "live", status: "working", template: "merge-reviewer", children: [] };
  const runningCell = onFns.sessionTreeCellHtml({
    ...baseBinding,
    auto_review_tree: liveMrv,
    loop_state: { phase: "delivered", round: 1, max_rounds: 3, auto_review: arRunning },
  });
  assert.match(runningCell, /tree-section/);
  assert.match(runningCell, /\[合并审核\]/);
  assert.match(runningCell, /审核中 · R1\/2/);
  assert.match(runningCell, /abc1234/);
  assert.match(runningCell, /t9/);

  // 已实际调用过 merge-reviewer 并结束的工单，保留 [合并审核] 结果摘要并在附注展示 AI 审核标签（与人工合并区分）。
  const expectedDone: Record<string, { summary: RegExp; badge: RegExp }> = {
    merged: { summary: /✅ AI 已合并 · R1 · abc1234/, badge: /p-ai">✅ AI 审核合并/ },
    changes_requested: { summary: /🔁 AI 打回返修 · R1 · abc1234/, badge: /🔁 AI 打回返修/ },
    needs_human: { summary: /⚠️ AI 转人工 · R1 · abc1234/, badge: /⚠️ AI 审核转人工/ },
    aborted: { summary: /⏹️ 已中止 · R1 · abc1234/, badge: /⏹️ AI 审核中止/ },
  };
  for (const [status, exp] of Object.entries(expectedDone)) {
    const finishedBinding = {
      ...baseBinding,
      status: status === "merged" ? "merged" : "mr_open",
      loop_state: { phase: "delivered", round: 1, max_rounds: 3, auto_review: { ...arRunning, status } },
    };
    const cell = onFns.sessionTreeCellHtml(finishedBinding);
    const row = onFns.rowHtml(finishedBinding);
    assert.match(cell, /\[合并审核\]/, status);
    assert.match(cell, exp.summary, status);
    assert.match(row, exp.badge, status);
  }

  const offFns = loadFns(makeSnap(false));
  const disabledLiveCell = offFns.sessionTreeCellHtml({
    ...baseBinding,
    auto_review_tree: liveMrv,
    loop_state: { phase: "delivered", round: 1, max_rounds: 3, auto_review: arRunning },
  });
  assert.match(disabledLiveCell, /\[合并审核\]/);
  assert.match(disabledLiveCell, /t9/);
  const disabledNoLiveCell = offFns.sessionTreeCellHtml({
    ...baseBinding,
    auto_review_tree: { ...liveMrv, state: "finished" },
    loop_state: { phase: "delivered", round: 1, max_rounds: 3, auto_review: arRunning },
  });
  assert.doesNotMatch(disabledNoLiveCell, /\[合并审核\]/);

  // 状态列与时间列联动：仅开启且 running 时显示 MR 审核中与审核耗时进度条。
  const runningRow = onFns.rowHtml({
    ...baseBinding,
    auto_review_tree: liveMrv,
    loop_state: { phase: "delivered", round: 1, max_rounds: 3, auto_review: arRunning },
  });
  assert.match(runningRow, /MR 审核中/);
  assert.match(runningRow, /active-pulse/);
  assert.match(runningRow, /data-review-elapsed="1100"/);
  assert.match(runningRow, /data-review-timeout="900"/);
  const disabledRow = offFns.rowHtml({
    ...baseBinding,
    auto_review_tree: liveMrv,
    loop_state: { phase: "delivered", round: 1, max_rounds: 3, auto_review: arRunning },
  });
  assert.doesNotMatch(disabledRow, /MR 审核中/);
  assert.doesNotMatch(disabledRow, /data-review-elapsed/);
  assert.match(disabledRow, /MR 待审/);

  // 每秒刷新：审核耗时与超时进度条。
  const updateTimes = new Function(
    "snap", "nowS", "fmtDur", "fmtRel", "document", "$", "lastMsgAt",
    `${extractFunction(html, "updateTimes")}; return updateTimes;`,
  );
  const fmtDur = (sec: number) => {
    const s = Math.max(0, Math.floor(sec));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  const bar = { style: { width: "" }, classList: { toggle: () => {} } };
  const elapsedEl = {
    dataset: { reviewElapsed: "100", reviewTimeout: "900" },
    textContent: "",
    closest: () => ({ querySelector: () => bar }),
  };
  const elements: Record<string, any[]> = {
    "[data-elapsed]": [],
    "[data-rel]": [],
    "[data-idle-deadline]": [],
    "[data-review-elapsed]": [elapsedEl],
  };
  const documentStub = { querySelectorAll: (sel: string) => elements[sel] || [] };
  const $ = () => ({ innerHTML: "" });
  const runUpdate = updateTimes(makeSnap(true), () => 550, fmtDur, () => "", documentStub, $, 0);
  runUpdate();
  assert.equal(elapsedEl.textContent, "7:30");
  assert.equal(bar.style.width, "50.0%");
});
