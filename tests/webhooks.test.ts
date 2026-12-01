import test from "node:test";
import assert from "node:assert/strict";
import { runIsolated } from "./_helpers.ts";

test("handlePlane：HMAC-SHA256 验签（全局遍历、slug/UUID 路径精确匹配及各类非法签名拒绝）", () => {
  const res = runIsolated(
    `
    import { createHmac } from "node:crypto";
    import { initDb, dbAll } from "./src/db.ts";
    import { handlePlane } from "./src/webhooks.ts";

    initDb();
    const sign = (secret, body) => createHmac("sha256", secret).update(body).digest("hex");
    const mkReq = (body, sig) => new Request("http://127.0.0.1/webhooks/plane", {
      method: "POST",
      headers: sig === undefined ? {} : { "x-plane-signature": sig },
      body,
    });

    const noopPayload = JSON.stringify({ event: "project.created", data: {} });
    const sigA = sign("secret-a", noopPayload);
    const sigB = sign("secret-b", noopPayload);

    // 1. 无签名 / 错误签名 / 空签名 / 错误路径 -> 401
    const rNoSig = await handlePlane(mkReq(noopPayload, undefined), null);
    const rEmptySig = await handlePlane(mkReq(noopPayload, ""), null);
    const rBadSig = await handlePlane(mkReq(noopPayload, "0".repeat(64)), null);
    const rWrongWs = await handlePlane(mkReq(noopPayload, sigB), "team-a");
    const rUnknownWs = await handlePlane(mkReq(noopPayload, sigA), "team-unknown");

    // 2. 全局遍历命中、slug 精确命中、UUID id 精确命中 -> 200
    const rGlobal = await handlePlane(mkReq(noopPayload, sigB), null);
    const rBySlug = await handlePlane(mkReq(noopPayload, sigA), "team-a");
    const rById = await handlePlane(mkReq(noopPayload, sigA), "uuid-team-a");

    // 3. 合法 workitem.created（含 agent-ready 与 repo: 标签）在微任务中触发入队
    const enqueuePayload = JSON.stringify({
      event: "workitem.created",
      data: {
        id: "wi-100",
        sequence_id: 12,
        project: "proj-1",
        name: "新增测试",
        state: { group: "unstarted" },
        labels: [{ name: "agent-ready" }, { name: "repo:grp/demo-app" }],
      },
    });
    const rEnqueue = await handlePlane(mkReq(enqueuePayload, sign("secret-a", enqueuePayload)), "team-a");

    // 4. completed 工单不入队
    const donePayload = JSON.stringify({
      event: "workitem.updated",
      data: {
        id: "wi-done",
        sequence_id: 13,
        project: "proj-1",
        name: "已完成",
        state: { group: "completed" },
        labels: [{ name: "agent-ready" }, { name: "repo:demo-app" }],
      },
    });
    const rDone = await handlePlane(mkReq(donePayload, sign("secret-a", donePayload)), "team-a");

    // 等待微任务执行完毕
    await new Promise(r => setTimeout(r, 30));
    const rows = dbAll("SELECT work_item_id, ident, repo_name, plane_workspace, status FROM work_bindings ORDER BY id ASC");

    console.log(JSON.stringify({
      statuses: {
        noSig: rNoSig.status,
        emptySig: rEmptySig.status,
        badSig: rBadSig.status,
        wrongWs: rWrongWs.status,
        unknownWs: rUnknownWs.status,
        global: rGlobal.status,
        bySlug: rBySlug.status,
        byId: rById.status,
        enqueue: rEnqueue.status,
        done: rDone.status,
      },
      rows,
    }));
    `,
    {
      QUEUE_DB: ":memory:",
      LOG_RAW_PAYLOAD: "0",
      PLANE_WORKSPACES: JSON.stringify({
        "team-a": { secret: "secret-a", api_key: "key-a", id: "uuid-team-a" },
        "team-b": { secret: "secret-b", api_key: "key-b" },
      }),
    },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.deepEqual(d.statuses, {
    noSig: 401,
    emptySig: 401,
    badSig: 401,
    wrongWs: 401,
    unknownWs: 401,
    global: 200,
    bySlug: 200,
    byId: 200,
    enqueue: 200,
    done: 200,
  });
  assert.deepEqual(d.rows, [
    {
      work_item_id: "wi-100",
      ident: "demo-app-12",
      repo_name: "demo-app",
      plane_workspace: "team-a",
      status: "queued",
    },
  ]);
});

test("handleGitlab：x-gitlab-token 常数时间验签（正确、错误、缺失与未配置拒绝）", () => {
  const mkScript = `
    import { handleGitlab } from "./src/webhooks.ts";
    const mkReq = (token) => new Request("http://127.0.0.1/webhooks/gitlab", {
      method: "POST",
      headers: token === undefined ? {} : { "x-gitlab-token": token, "x-gitlab-event": "Unknown Hook" },
      body: "{}",
    });
    console.log(JSON.stringify({
      ok: (await handleGitlab(mkReq("gl-secret-123"))).status,
      wrong: (await handleGitlab(mkReq("gl-secret-999"))).status,
      diffLen: (await handleGitlab(mkReq("short"))).status,
      empty: (await handleGitlab(mkReq(""))).status,
      missing: (await handleGitlab(mkReq(undefined))).status,
    }));
  `;

  const configured = runIsolated(mkScript, {
    QUEUE_DB: ":memory:",
    LOG_RAW_PAYLOAD: "0",
    GITLAB_WEBHOOK_TOKEN: "gl-secret-123",
  });
  assert.equal(configured.exitCode, 0, configured.stderr);
  assert.deepEqual(configured.json(), {
    ok: 200,
    wrong: 401,
    diffLen: 401,
    empty: 401,
    missing: 401,
  });

  // 未配置 GITLAB_WEBHOOK_TOKEN 时全部拒绝（包括空 token）
  const unconfigured = runIsolated(mkScript, {
    QUEUE_DB: ":memory:",
    LOG_RAW_PAYLOAD: "0",
  });
  assert.equal(unconfigured.exitCode, 0, unconfigured.stderr);
  assert.deepEqual(unconfigured.json(), {
    ok: 401,
    wrong: 401,
    diffLen: 401,
    empty: 401,
    missing: 401,
  });
});
