import test from "node:test";
import assert from "node:assert/strict";
import { ensureSafeProcessEnv, runIsolated } from "./_helpers.ts";

ensureSafeProcessEnv();
const { makeHcName } = await import("../src/enqueue.ts");

test("makeHcName：主控名只用六位后缀，超长工单编号也无需截断", () => {
  assert.equal(makeHcName("abc123"), "plane-main-abc123");
  const result = runIsolated(`
    import { initDb, dbGet } from "./src/db.ts";
    import { enqueueWorkBinding } from "./src/enqueue.ts";
    initDb();
    const draw = ["aaaaaa", "aaaaaa", "547e75"];
    await enqueueWorkBinding({ workspace: "test", project_id: "p", work_item_id: "wi1",
      seq_id: 7, labels: new Set(["repo:" + "a".repeat(50)]) }, () => draw.shift());
    console.log(JSON.stringify(dbGet("SELECT branch, hc_session FROM work_bindings")));
  `, { QUEUE_DB: ":memory:" });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(result.json(), { branch: "feat/" + "a".repeat(50) + "-7-aaaaaa", hc_session: "plane-main-547e75" });
});

test("enqueueWorkBinding：正常入队、活跃状态防重、终态可重新入队及无合法仓库名跳过", () => {
  const res = runIsolated(
    `
    import { initDb, dbAll, dbRun } from "./src/db.ts";
    import { enqueueWorkBinding } from "./src/enqueue.ts";

    initDb();
    // 1. 正常入队（带 seq_id）
    await enqueueWorkBinding({
      workspace: "ws",
      project_id: "p1",
      work_item_id: "12345678-abcd",
      seq_id: 7,
      name: "实现功能",
      labels: new Set(["agent-ready", "repo:org/DemoApp"]),
    });
    // 2. 排队或交付受阻时，重新打标签不能占用原工单的 worktree
    for (const status of ["queued", "blocked"]) {
      dbRun("UPDATE work_bindings SET status = ? WHERE id = 1", status);
      await enqueueWorkBinding({
        workspace: "ws",
        project_id: "p1",
        work_item_id: "12345678-abcd",
        seq_id: 7,
        name: "重复",
        labels: new Set(["agent-ready", "repo:org/DemoApp"]),
      });
    }
    // 3. 置为 merged 后同一编号允许再次入队，分支和工作树应与上次隔离
    dbRun("UPDATE work_bindings SET status = 'merged' WHERE id = 1");
    await enqueueWorkBinding({
      workspace: "ws",
      project_id: "p1",
      work_item_id: "12345678-abcd",
      seq_id: 7,
      name: "二次入队",
      labels: new Set(["agent-ready", "repo:DemoApp"]),
    });
    // 4. 无 seq_id 时回退 work_item_id 前 8 位
    dbRun("UPDATE work_bindings SET status = 'closed' WHERE id = 2");
    await enqueueWorkBinding({
      workspace: "ws",
      project_id: "p1",
      work_item_id: "12345678-abcd",
      name: "无编号",
      labels: new Set(["agent-ready", "repo:DemoApp"]),
    });
    // 5. 无法确定合法仓库名 -> 跳过
    await enqueueWorkBinding({
      workspace: "ws",
      project_id: "",
      work_item_id: "wi-norepo",
      seq_id: 9,
      name: "无仓",
      labels: new Set(["agent-ready"]),
    });

    const rows = dbAll("SELECT id, ident, repo_name, branch, worktree_path, hc_session, template, status, prompt_title FROM work_bindings ORDER BY id ASC");
    console.log(JSON.stringify({ rows }));
    `,
    {
      QUEUE_DB: ":memory:",
      WORKSPACE_ROOT: "/tmp/ws-test",
      ORCHESTRATOR_TEMPLATE: "custom-orchestrator",
    },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const { rows } = res.json();
  assert.equal(rows.length, 3);
  const used = new Set<string>();
  for (const row of rows) {
    assert.match(row.branch, /-[a-f0-9]{6}$/);
    assert.match(row.hc_session, /^plane-main-[a-f0-9]{6}$/);
    used.add(row.branch.slice(-6));
    used.add(row.hc_session.slice(-6));
  }
  assert.equal(used.size, 6);
  assert.deepEqual(rows[0], {
    id: 1,
    ident: "demoapp-7",
    repo_name: "DemoApp",
    branch: "feat/demoapp-7-" + rows[0].branch.slice(-6),
    worktree_path: "/tmp/ws-test/.worktrees/DemoApp/" + rows[0].branch.slice(5),
    hc_session: rows[0].hc_session,
    template: "plane-orchestrator",
    status: "merged",
    prompt_title: "实现功能",
  });
  assert.deepEqual(rows[1], {
    ...rows[0],
    id: 2,
    branch: "feat/demoapp-7-" + rows[1].branch.slice(-6),
    worktree_path: "/tmp/ws-test/.worktrees/DemoApp/" + rows[1].branch.slice(5),
    hc_session: rows[1].hc_session,
    status: "closed",
    prompt_title: "二次入队",
  });
  assert.deepEqual(rows[2], {
    id: 3,
    ident: "12345678",
    repo_name: "DemoApp",
    branch: "feat/12345678-" + rows[2].branch.slice(-6),
    worktree_path: "/tmp/ws-test/.worktrees/DemoApp/" + rows[2].branch.slice(5),
    hc_session: rows[2].hc_session,
    template: "plane-orchestrator",
    status: "queued",
    prompt_title: "无编号",
  });
});
