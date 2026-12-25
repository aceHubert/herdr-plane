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

test("handlePlane：PLANE_WEBHOOK_FILTER——未通过筛选的工单不入队且不查询标签，通过的跨 workspace 正常入队", () => {
  const res = runIsolated(
    `
    import { createHmac } from "node:crypto";
    import { initDb, dbAll } from "./src/db.ts";
    import { handlePlane } from "./src/webhooks.ts";

    initDb();
    const requests = [];
    globalThis.fetch = async (url) => {
      requests.push(String(url));
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    };
    const sign = (secret, body) => createHmac("sha256", secret).update(body).digest("hex");
    const send = async (secret, key, project, id, seq) => {
      const body = JSON.stringify({
        event: "workitem.created",
        data: {
          id,
          sequence_id: seq,
          project,
          name: "筛选测试",
          state: { group: "unstarted" },
          labels: [{ name: "agent-ready" }, { name: "repo:grp/demo-app" }],
        },
      });
      const req = new Request("http://127.0.0.1/webhooks/plane", {
        method: "POST",
        headers: { "x-plane-signature": sign(secret, body) },
        body,
      });
      return (await handlePlane(req, key)).status;
    };

    const statuses = {
      inList: await send("secret-a", "team-a", "proj-1", "wi-a", 21),
      outList: await send("secret-a", "team-a", "proj-2", "wi-out", 22),
      noProject: await send("secret-a", "team-a", "", "wi-none", 23),
      otherWsInList: await send("secret-b", "team-b", "proj-1", "wi-b", 24),
    };

    // 等待微任务执行完毕
    await new Promise(r => setTimeout(r, 30));
    const rows = dbAll("SELECT work_item_id, plane_workspace FROM work_bindings ORDER BY id ASC");
    const labelQueries = requests
      .filter(u => u.includes("/labels/"))
      .map(u => u.slice(u.indexOf("/projects/") + "/projects/".length, u.indexOf("/labels/")));
    console.log(JSON.stringify({ statuses, rows, labelQueries: [...new Set(labelQueries)] }));
    `,
    {
      QUEUE_DB: ":memory:",
      LOG_RAW_PAYLOAD: "0",
      PLANE_URL: "http://plane.test",
      PLANE_WEBHOOK_FILTER: '{"projects":["proj-1"]}',
      PLANE_WORKSPACES: JSON.stringify({
        "team-a": { secret: "secret-a", api_key: "key-a" },
        "team-b": { secret: "secret-b", api_key: "key-b" },
      }),
    },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.deepEqual(d.statuses, { inList: 200, outList: 200, noProject: 200, otherWsInList: 200 });
  // 筛选对所有 workspace 生效：两个 workspace 的 proj-1 工单都入队，proj-2 与无 project 的被丢弃
  assert.deepEqual(d.rows, [
    { work_item_id: "wi-a", plane_workspace: "team-a" },
    { work_item_id: "wi-b", plane_workspace: "team-b" },
  ]);
  // 未通过筛选的工单没有触发标签查询
  assert.deepEqual(d.labelQueries, ["proj-1"]);
});

test("handlePlane：仅派发未开始分组，状态 ID 回查项目状态，缺失或解析失败不入队", () => {
  const res = runIsolated(`
    import { createHmac } from "node:crypto";
    import { initDb, dbAll } from "./src/db.ts";
    import { handlePlane } from "./src/webhooks.ts";
    initDb();
    const queries = [];
    globalThis.fetch = async url => {
      if (url.endsWith("/labels/")) return Response.json([]);
      queries.push(url);
      if (url.endsWith("/projects/broken/states/")) return new Response("", { status: 503 });
      return Response.json({ results: [
        { id: "s1", name: "待处理", group: "unstarted" },
        { id: "s2", name: "已取消", group: "cancelled" },
      ] });
    };
    const send = async (id, state, project = "p") => {
      const body = JSON.stringify({ event: "workitem.updated",
        data: { id, project, state, labels: ["agent-ready", "repo:demo"] } });
      const signature = createHmac("sha256", "test").update(body).digest("hex");
      await handlePlane(new Request("http://localhost/webhooks/plane", {
        method: "POST", body, headers: { "x-plane-signature": signature },
      }), "ws");
      await Bun.sleep(0);
    };
    for (const group of ["backlog", "unstarted", "triage", "started", "completed", "cancelled", "other"]) {
      await send(group, { id: "s1", name: "状态-" + group, group });
    }
    await send("by-id", "s1");
    await send("by-object", { id: "s1" });
    await send("cancel-id", "s2");
    await send("missing-id", "missing");
    await send("missing-state", undefined);
    await send("failed", "s1", "broken");
    console.log(JSON.stringify({ queries, ids: dbAll("SELECT work_item_id FROM work_bindings ORDER BY id").map(r => r.work_item_id) }));
  `, {
    QUEUE_DB: ":memory:", LOG_RAW_PAYLOAD: "0", PLANE_URL: "http://plane.test",
    PLANE_WORKSPACES: JSON.stringify({ ws: { secret: "test", api_key: "test" } }),
  });
  assert.equal(res.exitCode, 0, res.stderr);
  assert.deepEqual(res.json().ids, ["backlog", "unstarted", "triage", "by-id", "by-object"]);
  assert.deepEqual(res.json().queries, [
    "http://plane.test/api/v1/workspaces/ws/projects/p/states/",
    "http://plane.test/api/v1/workspaces/ws/projects/broken/states/",
  ]);
  assert.match(res.stdout, /\[plane-skip\].*state=状态-started group=started/);
  assert.match(res.stdout, /\[plane-skip\].*state=已取消 group=cancelled/);
  assert.match(res.stdout, /\[plane-skip\].*project=broken.*group=unknown/);
  assert.doesNotMatch(res.stdout, /\[plane-error\]/);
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
