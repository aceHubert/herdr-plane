import test from "node:test";
import assert from "node:assert/strict";
import { ensureSafeProcessEnv, runIsolated } from "./_helpers.ts";

ensureSafeProcessEnv();
const { makeHcName } = await import("../src/enqueue.ts");

test("makeHcName：转小写、清洗非法字符与超 32 字符回退", () => {
  assert.equal(makeHcName("App-12", 5), "plane-app-12");
  assert.equal(makeHcName("A/B  C!!", 5), "plane-a-b-c");
  assert.equal(makeHcName("x".repeat(35), 42), "plane-b42");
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
    // 2. 同工单同仓库仍处于 queued -> 防重跳过
    await enqueueWorkBinding({
      workspace: "ws",
      project_id: "p1",
      work_item_id: "12345678-abcd",
      seq_id: 7,
      name: "重复",
      labels: new Set(["agent-ready", "repo:org/DemoApp"]),
    });
    // 3. 置为 merged 后允许再次入队，且测试无 seq_id 时回退 work_item_id 前 8 位
    dbRun("UPDATE work_bindings SET status = 'merged' WHERE id = 1");
    await enqueueWorkBinding({
      workspace: "ws",
      project_id: "p1",
      work_item_id: "12345678-abcd",
      name: "二次入队",
      labels: new Set(["agent-ready", "repo:DemoApp"]),
    });
    // 4. 无法确定合法仓库名 -> 跳过
    await enqueueWorkBinding({
      workspace: "ws",
      project_id: "",
      work_item_id: "wi-norepo",
      seq_id: 9,
      name: "无仓",
      labels: new Set(["agent-ready"]),
    });

    const rows = dbAll("SELECT id, ident, repo_name, branch, hc_session, status, prompt_title FROM work_bindings ORDER BY id ASC");
    console.log(JSON.stringify({ rows }));
    `,
    {
      QUEUE_DB: ":memory:",
      WORKSPACE_ROOT: "/tmp/ws-test",
    },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const { rows } = res.json();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    id: 1,
    ident: "demoapp-7",
    repo_name: "DemoApp",
    branch: "feat/demoapp-7",
    hc_session: "plane-demoapp-7",
    status: "merged",
    prompt_title: "实现功能",
  });
  assert.deepEqual(rows[1], {
    id: 2,
    ident: "12345678",
    repo_name: "DemoApp",
    branch: "feat/12345678",
    hc_session: "plane-12345678",
    status: "queued",
    prompt_title: "二次入队",
  });
});
