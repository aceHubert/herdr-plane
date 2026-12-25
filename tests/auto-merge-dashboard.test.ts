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
        "wi-1", "p1", "demo-1", "demo", "/r", "/w", "feat/demo-1", "plane-demo-1", "plane-orchestrator", 7, 12, "mr_open", 1
      );
      const id = Number(ins.lastInsertRowid);
      const dir = bindingArtifactDir(id);
      initLoopState(dir, {
        bindingId: id, ident: "demo-1", trunk: "main", branch: "feat/demo-1",
        worktreePath: "/w",
      });
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 100 });
      recordAutoReviewDispatch(dir, { sha: "abc1234", round: 1, reviewerTerminalId: "t9", now: 110 });
      archiveTerminalLog(dir, "plane-demo-1", "MAIN ARCHIVE");

      const terminals = [
        { address: "t1", name: "plane-demo-1", parent: null, state: "live", status: "idle", template: "plane-orchestrator" },
        { address: "t9", name: "mrv-demo-1", parent: null, state: "live", status: "blocked", template: "plane-merge-reviewer" },
      ];
      const snap = statusSnapshot({}, terminals);
      const binding = snap.bindings.find(b => b.id === id);
      dbRun("UPDATE work_bindings SET hc_session = 'plane-main-abcdef' WHERE id = ?", id);
      const renamed = statusSnapshot({}, [
        { ...terminals[1], address: "t11", name: "mrv-abcdef", labels: { plane_binding: "99" } },
        { ...terminals[1], address: "t10", name: "mrv-374fde", labels: { plane_binding: String(id) } },
      ]);
      dbRun("UPDATE work_bindings SET hc_session = 'plane-demo-1' WHERE id = ?", id);
      dbRun("UPDATE work_bindings SET needs_human = 1 WHERE id = ?", id);
      const manual = statusSnapshot({}, terminals);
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
        fallbackAddress: renamed.bindings[0].auto_review_tree?.address,
        fallbackUsed: renamed.pools.mergeReview.used,
        manualUsed: manual.pools.mergeReview.used,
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
    assert.equal(d.fallbackAddress, "t10");
    assert.equal(d.fallbackUsed, 1);
    assert.equal(d.manualUsed, 0);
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

test("Dashboard 会话树：每个终端占一行，标题不重复显示模式，折叠仅影响当前绑定的根会话", () => {
  const html = fs.readFileSync(DASHBOARD_HTML, "utf8");
  const { renderSessionTree, toggleSessionTree } = new Function(
    "snap",
    `${html.slice(html.indexOf("const NODE_STATUS_ZH ="), html.indexOf("let snap ="))}
     ${html.slice(html.indexOf("const esc ="), html.indexOf("const nowS ="))}
     ${extractFunction(html, "renderNodeStatus")}
     ${extractFunction(html, "renderSessionTree")}
     ${extractFunction(html, "toggleSessionTree")}
     return { renderSessionTree, toggleSessionTree };`,
  )({ hcBin: "/bin/hc" });
  const worker = {
    address: "t9y", state: "live", status: "done", template: "plane-default-worker",
    job: "w-write-3fa9c1", name: "w-write-3fa9c1", access: "write", rev: "2",
  };
  const root = {
    address: "t9x", name: "plane-test-pr-1", template: "plane-orchestrator", state: "live", status: "idle",
    children: [worker, {
      ...worker, address: "t9z", job: "w-read-3fa9c1", name: "别名", access: "read",
      state: "finished", reason: '<断开>"', exit_code: 0,
    }],
  };
  const tree = renderSessionTree(17, root, "主控");
  const text = tree.replace(/<[^>]+>/g, "");
  assert.equal(tree.match(/class="session-row"/g)?.length, 3);
  assert.equal(tree.match(/class="session-branch"/g)?.length, 2);
  assert.match(tree, /data-tree="17:t9x" aria-expanded="true"/);
  assert.match(text, /▾t9xplane-test-pr-1 \(2\)/);
  assert.match(text, /w-write-3fa9c1本轮完成/);
  assert.match(text, /w-read-3fa9c1已退出/);
  assert.doesNotMatch(text, /· (read|write|verify)/);
  assert.doesNotMatch(text, /plane-orchestrator|plane-default-worker|rev=|断开|别名/);
  assert.match(tree, /title="plane-orchestrator"/);
  assert.equal(tree.match(/title="plane-default-worker"/g)?.length, 2);
  assert.match(tree, /title="已退出 \(&lt;断开&gt;&quot; code=0\)"/);
  assert.match(tree, /data-log="17" data-terminal="t9z"/);
  assert.match(tree, /data-copy="\/bin\/hc attach t9y"/);
  assert.doesNotMatch(tree, /attach t9z/);

  const arrow = { textContent: "" };
  const children = { hidden: false };
  const button = {
    dataset: { tree: "17:t9x" },
    setAttribute: (name: string, value: string) => assert.deepEqual([name, value], ["aria-expanded", String(children.hidden)]),
    querySelector: () => arrow,
    closest: () => ({ querySelector: () => children }),
  };
  toggleSessionTree(button);
  assert.equal(children.hidden, true);
  assert.equal(arrow.textContent, "▸");
  assert.match(renderSessionTree(17, { ...root }, "主控"), /class="session-children" hidden/);
  assert.match(renderSessionTree(18, root, "主控"), /aria-expanded="true"/);
  assert.match(renderSessionTree(17, { ...root, address: "t10" }, "合并审核"), /aria-expanded="true"/);
  toggleSessionTree(button);
  assert.equal(children.hidden, false);
  assert.equal(arrow.textContent, "▾");
  assert.equal(renderSessionTree(17, root, "主控"), tree);

  const custom = renderSessionTree(17, {
    ...root, name: null, children: [{
      ...worker, template: 'custom"<&', job: "<任务>", access: "verify", children: [{ address: "t5", state: "live" }],
    }],
  }, "合并审核");
  assert.match(custom, />合并审核<\/span>/);
  assert.match(custom, />Worker<\/span>/);
  assert.match(custom, /title="custom&quot;&lt;&amp;"/);
  assert.match(custom, /class="session-name"><span class="mono session-id">t5</);
  assert.doesNotMatch(custom, /<任务>|custom"</);
  assert.doesNotMatch(renderSessionTree(17, { ...root, children: [] }, "主控"), /data-tree|session-count/);
});

test("Dashboard 页面：方案 A 上下分区、开关隐藏、审核池/审核中状态/耗时进度/日志刷新", () => {
  const html = fs.readFileSync(DASHBOARD_HTML, "utf8");
  const makeSnap = (enabled: boolean) => ({
    autoMergeEnabled: enabled,
    autoMergeMaxRounds: 2,
    autoMergeReviewTimeoutSec: 900,
    pools: { working: { used: 0, max: 3 }, mergeReview: { used: 1, max: 2 } },
    hcAt: 0,
  });
  const baseBinding = {
    id: 1, ident: "demo-1", repo_name: "demo", ws: "ws", platform_hint: "General",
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
    "snap",
    `${html.slice(html.indexOf("const STATUS ="), html.indexOf("let snap ="))}
     ${html.slice(html.indexOf("const esc ="), html.indexOf("const nowS ="))}
     ${extractFunction(html, "renderNodeStatus")}
     ${extractFunction(html, "renderSessionTree")}
     ${extractFunction(html, "hasAiReviewExecuted")}
     ${extractFunction(html, "autoReviewBadge")}
     ${extractFunction(html, "autoReviewSectionHtml")}
     ${extractFunction(html, "sessionTreeCellHtml")}
     ${extractFunction(html, "rowHtml")}
     return { hasAiReviewExecuted, autoReviewBadge, autoReviewSectionHtml, sessionTreeCellHtml, rowHtml };`,
  )(snap);

  // 顶栏：开启才显示审核池；关闭完全不渲染（不出现「自动审核: 关」）。
  const renderPools = (snap: any) => {
    let out = "";
    const $ = () => ({ set innerHTML(v: string) { out = v; }, get innerHTML() { return out; } });
    new Function("snap", "$", `${extractFunction(html, "renderPools")}; renderPools();`)(snap, $);
    return out;
  };
  const poolsOn = renderPools(makeSnap(true));
  assert.doesNotMatch(poolsOn, /App 池|普通池/);
  assert.match(poolsOn, /审核池/);
  assert.match(poolsOn, /<b>1<\/b>\/2/);
  const poolsOff = renderPools(makeSnap(false));
  assert.match(poolsOff, /工单池 <b>0<\/b>\/3/);
  assert.doesNotMatch(poolsOff, /审核池/);
  assert.doesNotMatch(poolsOff, /自动审核:\s*关/);
  const disabled = renderPools({ pools: { working: { used: 0, max: 0 } } });
  assert.match(disabled, /工单池 <b>0<\/b>\/0/);
  for (const pool of [undefined, { used: null, max: 3 }, { used: -1, max: 3 }, { used: 1, max: "3" },
    { used: 1.5, max: 2 }, { used: 0, max: Infinity }]) {
    const missing = renderPools({ autoMergeEnabled: true, pools: pool && { working: pool, mergeReview: pool } });
    assert.match(missing, /工单池 —/);
    assert.match(missing, /审核池 —/);
    assert.doesNotMatch(missing, /full|<b>/);
  }

  // 路径独立于会话和验收材料，排队时标为计划，回收后仍保留原始记录。
  const onFns = loadFns(makeSnap(true));
  assert.match(html, /仓库平台/);
  assert.match(onFns.rowHtml(baseBinding), />通用<\/span>/);
  assert.match(onFns.rowHtml({ ...baseBinding, platform_hint: "iOS/Android" }), />iOS\/Android<\/span>/);
  assert.doesNotMatch(onFns.rowHtml({ ...baseBinding, status: "queued" }), /识别中|通用/);
  const rawPath = "/tmp/工作 树/\"<a>&\" ";
  const escapedPath = "/tmp/工作 树/&quot;&lt;a&gt;&amp;&quot; ";
  for (const status of ["working", "publishing", "mr_open", "failed", "timeout", "merged", "closed"]) {
    const cell = onFns.sessionTreeCellHtml({ ...baseBinding, status, worktree_path: rawPath });
    assert.ok(cell.includes(`worktree: ${escapedPath}</span>`), status);
    assert.ok(cell.includes(`data-copy="${escapedPath}">复制路径</button>`), status);
    assert.ok(!cell.includes(rawPath), status);
    if (status === "working" || status === "publishing") {
      assert.match(cell, /暂无会话信息/);
      assert.doesNotMatch(cell, /主控已回收/);
    }
    if (status === "mr_open") assert.match(cell, /主控已回收/);
  }
  const queued = onFns.sessionTreeCellHtml({ ...baseBinding, status: "queued", worktree_path: "/tmp/demo" });
  assert.match(queued, /尚未启动/);
  assert.match(queued, /worktree（计划）: \/tmp\/demo/);
  assert.match(queued, /data-copy="\/tmp\/demo"/);
  const cleaned = onFns.sessionTreeCellHtml({
    ...baseBinding, status: "merged", worktree_path: "/tmp/demo", loop_state: { worktree_recycled_at: 100 },
  });
  assert.match(cleaned, /worktree（已回收）: \/tmp\/demo/);
  assert.match(cleaned, /data-copy="\/tmp\/demo"/);
  for (const path of [null, "", "  "]) {
    const cell = onFns.sessionTreeCellHtml({ ...baseBinding, status: "blocked", worktree_path: path });
    assert.doesNotMatch(cell, /worktree|复制路径/);
  }

  // 交付受阻：保留与回收后的工单都应能复制恢复命令。
  const blockedRow = onFns.rowHtml({
    ...baseBinding, status: "blocked", fail_reason: "device_busy <iOS>", worktree_path: "/tmp/<w>",
    session_tree: {
      address: "t1", state: "live", template: "plane-orchestrator",
      children: [{ address: "t2", state: "live", template: "custom", job: "w-demo-1-1", access: "verify" }],
    },
    loop_state: { phase: "blocked", last_acceptance: { round: 2, verdict: "fail" }, idle_window: { deadline_at: 900 } },
  });
  assert.match(blockedRow, /交付受阻/);
  assert.match(blockedRow, /验收 R2 FAIL/);
  assert.match(blockedRow, /device_busy &lt;iOS&gt;/);
  assert.match(blockedRow, /worktree: \/tmp\/&lt;w&gt;/);
  assert.match(blockedRow, /data-copy="\/tmp\/&lt;w&gt;"/);
  assert.match(blockedRow, /data-copy="herdr-ctl resume 1"/);
  assert.match(blockedRow, /data-idle-deadline="900"/);
  assert.match(blockedRow, /title="custom"/);
  assert.match(blockedRow, /class="tree-progress"><span[^>]*>交付受阻 · 验收 R2 FAIL<\/span><span[^>]*data-idle-deadline/);
  assert.match(blockedRow, />主控<\/span>/);
  assert.doesNotMatch(blockedRow, /data-elapsed=/);
  const recycled = onFns.rowHtml({ ...baseBinding, status: "blocked", worktree_path: "/tmp/demo" });
  assert.match(recycled, /主控已回收/);
  assert.match(recycled, /data-copy="herdr-ctl resume 1"/);

  // waiting 与未实际派发过 merge-reviewer（round=0 且无 history）的 aborted/needs_human 不显示 AI 审核标签或 [合并审核]。
  const waitingCell = onFns.sessionTreeCellHtml({
    ...baseBinding,
    loop_state: { phase: "delivered", round: 1, auto_review: arWaiting },
  });
  assert.doesNotMatch(waitingCell, /\[合并审核\]/);
  for (const status of ["needs_human", "aborted"]) {
    const neverRan = { ...arWaiting, status };
    const cell = onFns.sessionTreeCellHtml({
      ...baseBinding,
      loop_state: { phase: "delivered", round: 1, auto_review: neverRan },
    });
    const row = onFns.rowHtml({
      ...baseBinding,
      loop_state: { phase: "delivered", round: 1, auto_review: neverRan },
    });
    assert.doesNotMatch(cell, /\[合并审核\]/, status);
    assert.doesNotMatch(row, /AI 审核|AI 打回/, status);
  }

  const liveMrv = { address: "t9", name: "mrv-demo-1", state: "live", status: "working", template: "plane-merge-reviewer", children: [] };
  const runningCell = onFns.sessionTreeCellHtml({
    ...baseBinding,
    auto_review_tree: liveMrv,
    loop_state: { phase: "delivered", round: 1, auto_review: arRunning },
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
      loop_state: { phase: "delivered", round: 1, auto_review: { ...arRunning, status } },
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
    loop_state: { phase: "delivered", round: 1, auto_review: arRunning },
  });
  assert.match(disabledLiveCell, /\[合并审核\]/);
  assert.match(disabledLiveCell, /t9/);
  const disabledNoLiveCell = offFns.sessionTreeCellHtml({
    ...baseBinding,
    auto_review_tree: { ...liveMrv, state: "finished" },
    loop_state: { phase: "delivered", round: 1, auto_review: arRunning },
  });
  assert.doesNotMatch(disabledNoLiveCell, /\[合并审核\]/);

  // 状态列与时间列联动：仅开启且 running 时显示 MR 审核中与审核耗时进度条。
  const runningRow = onFns.rowHtml({
    ...baseBinding,
    auto_review_tree: liveMrv,
    loop_state: { phase: "delivered", round: 1, auto_review: arRunning },
  });
  assert.match(runningRow, /MR 审核中/);
  assert.match(runningRow, /active-pulse/);
  assert.match(runningRow, /data-review-elapsed="1100"/);
  assert.match(runningRow, /data-review-timeout="900"/);
  const disabledRow = offFns.rowHtml({
    ...baseBinding,
    auto_review_tree: liveMrv,
    loop_state: { phase: "delivered", round: 1, auto_review: arRunning },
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
