import test from "node:test";
import assert from "node:assert/strict";
import { runIsolated } from "./_helpers.ts";

test("plane：API 调用、标签归一化、状态查询缓存、关单/评论 404 回退与游标翻页", () => {
  const res = runIsolated(
    `
    import {
      HttpError,
      wsApiCfg,
      planeApi,
      getPlaneProjectInfo,
      normalizeLabelNames,
      getPlaneDoneStateId,
      planeIssueStateGroup,
      closePlaneWorkItem,
      commentPlaneWorkItem,
      planeListAll,
    } from "./src/plane.ts";

    const requests = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      requests.push(method + " " + u);

      if (u.endsWith("/projects/p1/")) {
        return new Response(JSON.stringify({ name: "Demo", description: "desc" }), { status: 200 });
      }
      if (u.endsWith("/projects/p1/labels/")) {
        return new Response(JSON.stringify({
          results: [
            { id: "11111111-1111-1111-1111-111111111111", name: "agent-ready" },
            { id: "22222222-2222-2222-2222-222222222222", name: "repo:demo" },
          ],
        }), { status: 200 });
      }
      if (u.endsWith("/projects/p1/states/")) {
        return new Response(JSON.stringify([
          { id: "s1", group: "started" },
          { id: "s2", group: "completed" },
        ]), { status: 200 });
      }
      if (u.endsWith("/projects/p1/issues/wi-1/") && method === "GET") {
        return new Response(JSON.stringify({ id: "wi-1", state: "s1" }), { status: 200 });
      }
      if (u.includes("/work-items/wi-1/") && (method === "PATCH" || method === "POST")) {
        return new Response("not found", { status: 404 });
      }
      if (u.endsWith("/issues/wi-1/") && method === "PATCH") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.endsWith("/issues/wi-1/comments/") && method === "POST") {
        return new Response(JSON.stringify({ id: "c1" }), { status: 201 });
      }
      if (u.includes("/paged?")) {
        if (!u.includes("cursor=")) {
          return new Response(JSON.stringify({ results: [1, 2], next_page_results: true, next_cursor: "c2" }), { status: 200 });
        }
        return new Response(JSON.stringify({ results: [3], next_page_results: false }), { status: 200 });
      }
      return new Response("boom", { status: 500 });
    };

    const cfg = wsApiCfg("ws");
    const missingCfg = wsApiCfg("other");

    // 404 / 500 抛 HttpError
    let errStatus = 0;
    try {
      await planeApi(cfg, "/fail");
    } catch (e) {
      if (e instanceof HttpError) errStatus = e.status;
    }

    // 项目信息缓存
    const info1 = await getPlaneProjectInfo("ws", "p1");
    const info2 = await getPlaneProjectInfo("ws", "p1");
    const infoReqCount = requests.filter(r => r.endsWith("/projects/p1/")).length;

    // 标签归一化：混合对象 name、对象 id、UUID 字符串、普通名称、未知 UUID
    const labels = [...await normalizeLabelNames("ws", "p1", [
      { name: "direct-obj" },
      { id: "11111111-1111-1111-1111-111111111111" },
      "22222222-2222-2222-2222-222222222222",
      "plain-label",
      "33333333-3333-3333-3333-333333333333",
    ])].sort();

    const doneId = await getPlaneDoneStateId("ws", "p1");
    const group = await planeIssueStateGroup("ws", "p1", "wi-1");

    // 关单与评论：work-items 404 自动回退 issues
    await closePlaneWorkItem("ws", "p1", "wi-1", "demo-1");
    const commented = await commentPlaneWorkItem("ws", "p1", "wi-1", "demo-1", "<p>hi</p>");

    // 游标翻页
    const all = await planeListAll(cfg, "/paged");

    console.log(JSON.stringify({
      hasCfg: Boolean(cfg),
      missingCfg,
      errStatus,
      info1,
      info2,
      infoReqCount,
      labels,
      doneId,
      group,
      commented,
      closedViaIssues: requests.some(r => r.startsWith("PATCH ") && r.endsWith("/issues/wi-1/")),
      all,
    }));
    `,
    {
      QUEUE_DB: ":memory:",
      PLANE_URL: "https://plane.example.invalid",
      PLANE_WORKSPACE: "ws",
      PLANE_API_KEY: "test-key",
    },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.equal(d.hasCfg, true);
  assert.equal(d.missingCfg, null);
  assert.equal(d.errStatus, 500);
  assert.deepEqual(d.info1, { name: "Demo", description: "desc" });
  assert.equal(d.infoReqCount, 1);
  assert.deepEqual(d.labels, ["agent-ready", "direct-obj", "plain-label", "repo:demo"]);
  assert.equal(d.doneId, "s2");
  assert.equal(d.group, "started");
  assert.equal(d.commented, true);
  assert.equal(d.closedViaIssues, true);
  assert.deepEqual(d.all, [1, 2, 3]);
});
