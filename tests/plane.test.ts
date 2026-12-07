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

test("plane：工单负责人查询（expand 展开、404 回退、UUID 成员缓存与未命中刷新、异常降级）", () => {
  const res = runIsolated(
    `
    import { formatPlaneMemberName, getPlaneWorkItemAssignees } from "./src/plane.ts";

    const requests = [];
    let memberRound = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      requests.push(u);

      // 1. 直接展开 assignees 对象
      if (u.endsWith("/work-items/wi-expanded/?expand=assignees")) {
        return new Response(JSON.stringify({
          id: "wi-expanded",
          assignees: [
            { id: "11111111-1111-1111-1111-111111111111", display_name: "hubert", first_name: "Hubert", last_name: "Xiang", email: "h@x.com" },
            { id: "22222222-2222-2222-2222-222222222222", display_name: "", first_name: "Alice", last_name: "Wu", email: "a@x.com" },
            { id: "33333333-3333-3333-3333-333333333333", display_name: "", first_name: "", last_name: "", email: "bob@x.com" },
          ],
        }), { status: 200 });
      }
      // 2. work-items 404 回退 issues，返回 UUID 数组
      if (u.includes("/work-items/wi-uuid/")) {
        return new Response("not found", { status: 404 });
      }
      if (u.endsWith("/issues/wi-uuid/?expand=assignees")) {
        return new Response(JSON.stringify({
          id: "wi-uuid",
          assignees: [
            "11111111-1111-1111-1111-111111111111",
            "44444444-4444-4444-4444-444444444444",
          ],
        }), { status: 200 });
      }
      if (u.endsWith("/issues/wi-new-member/?expand=assignees") || u.endsWith("/work-items/wi-new-member/?expand=assignees")) {
        return new Response(JSON.stringify({
          id: "wi-new-member",
          assignees: ["55555555-5555-5555-5555-555555555555"],
        }), { status: 200 });
      }
      if (u.endsWith("/members/")) {
        memberRound++;
        const base = [
          { id: "11111111-1111-1111-1111-111111111111", display_name: "hubert" },
          { member: { id: "44444444-4444-4444-4444-444444444444", first_name: "Carol", last_name: "" } },
        ];
        if (memberRound >= 2) {
          base.push({ id: "55555555-5555-5555-5555-555555555555", display_name: "dave" });
        }
        return new Response(JSON.stringify({ results: base }), { status: 200 });
      }
      if (u.includes("/wi-empty/")) {
        return new Response(JSON.stringify({ id: "wi-empty", assignees: [] }), { status: 200 });
      }
      return new Response("server error", { status: 500 });
    };

    const expanded = await getPlaneWorkItemAssignees("ws", "p1", "wi-expanded");
    const memberCallsAfterExpanded = requests.filter(r => r.endsWith("/members/")).length;
    const byUuid = await getPlaneWorkItemAssignees("ws", "p1", "wi-uuid");
    const byUuidAgain = await getPlaneWorkItemAssignees("ws", "p1", "wi-uuid");
    const memberCallsCached = requests.filter(r => r.endsWith("/members/")).length;
    const refreshed = await getPlaneWorkItemAssignees("ws", "p1", "wi-new-member");
    const empty = await getPlaneWorkItemAssignees("ws", "p1", "wi-empty");
    const errored = await getPlaneWorkItemAssignees("ws", "p1", "wi-boom");

    console.log(JSON.stringify({
      formatted: [
        formatPlaneMemberName({ display_name: "hubert", first_name: "H", email: "a@b.c" }),
        formatPlaneMemberName({ member: { first_name: "Ada", last_name: "Lovelace" } }),
        formatPlaneMemberName({ email: "only@mail.com" }),
        formatPlaneMemberName(null),
      ],
      expanded,
      memberCallsAfterExpanded,
      byUuid,
      byUuidAgain,
      memberCallsCached,
      refreshed,
      empty,
      errored,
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
  assert.deepEqual(d.formatted, ["hubert", "Ada Lovelace", "only@mail.com", ""]);
  assert.deepEqual(d.expanded, ["hubert", "Alice Wu", "bob@x.com"]);
  assert.equal(d.memberCallsAfterExpanded, 0);
  assert.deepEqual(d.byUuid, ["hubert", "Carol"]);
  assert.deepEqual(d.byUuidAgain, ["hubert", "Carol"]);
  assert.equal(d.memberCallsCached, 1);
  assert.deepEqual(d.refreshed, ["dave"]);
  assert.deepEqual(d.empty, []);
  assert.deepEqual(d.errored, []);
});
