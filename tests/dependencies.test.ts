import test from "node:test";
import assert from "node:assert/strict";
import { runIsolated } from "./_helpers.ts";

test("unfinishedUpstream：仅拦截未完结的上游前置关系，放行已完结/已取消与下游关系并缓存结果", () => {
  const res = runIsolated(
    `
    import { unfinishedUpstream } from "./src/dependencies.ts";

    const calls = [];
    const relations = {
      "wi-pass": {
        blocked_by: [{ project_id: "p1", issue_id: "up-done-1111" }],
        start_after: [{ project_id: "p1", issue_id: "up-cancel-22" }],
        finish_after: [{ project_id: "p1", issue_id: "up-missing-3" }],
        blocking: [{ project_id: "p1", issue_id: "down-open-44" }],
        start_before: [{ project_id: "p1", issue_id: "down-open-44" }],
        finish_before: [{ project_id: "p1", issue_id: "down-open-44" }],
        duplicate: [{ project_id: "p1", issue_id: "down-open-44" }],
        relates_to: [{ project_id: "p1", issue_id: "down-open-44" }],
      },
      "wi-wait-blocked": {
        blocked_by: [{ project_id: "p1", issue_id: "up-open-5555" }],
      },
      "wi-wait-start": {
        start_after: [{ project_id: "p1", issue_id: "up-started-6" }],
      },
      "wi-wait-finish": {
        finish_after: [{ project_id: "p1", issue_id: "up-backlog-7" }],
      },
    };
    const issueStates = {
      "up-done-1111": "st-done",
      "up-cancel-22": "st-cancel",
      "up-open-5555": "st-unstarted",
      "up-started-6": "st-started",
      "up-backlog-7": "st-backlog",
      "down-open-44": "st-started",
    };

    globalThis.fetch = async (url) => {
      const u = String(url);
      calls.push(u);
      const relMatch = u.match(/work-items\\/([^/]+)\\/relations\\//);
      if (relMatch) {
        const data = relations[relMatch[1]];
        if (!data) return new Response("err", { status: 500 });
        return new Response(JSON.stringify(data), { status: 200 });
      }
      if (u.endsWith("/states/")) {
        return new Response(JSON.stringify([
          { id: "st-done", group: "completed" },
          { id: "st-cancel", group: "cancelled" },
          { id: "st-unstarted", group: "unstarted" },
          { id: "st-started", group: "started" },
          { id: "st-backlog", group: "backlog" },
        ]), { status: 200 });
      }
      const issMatch = u.match(/issues\\/([^/]+)\\//);
      if (issMatch) {
        const st = issueStates[issMatch[1]];
        if (!st) return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({ id: issMatch[1], state: st }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const pass1 = await unfinishedUpstream("ws", "p1", "wi-pass");
    const callsAfterPass1 = calls.length;
    const pass2 = await unfinishedUpstream("ws", "p1", "wi-pass");
    const callsAfterPass2 = calls.length;

    const waitBlocked = await unfinishedUpstream("ws", "p1", "wi-wait-blocked");
    const waitStart = await unfinishedUpstream("ws", "p1", "wi-wait-start");
    const waitFinish = await unfinishedUpstream("ws", "p1", "wi-wait-finish");

    let apiErr = "";
    try {
      await unfinishedUpstream("ws", "p1", "wi-500");
    } catch (e) {
      apiErr = e instanceof Error ? e.message : String(e);
    }

    let missingCfgErr = "";
    try {
      await unfinishedUpstream("unknown-ws", "p1", "wi-nocfg");
    } catch (e) {
      missingCfgErr = e instanceof Error ? e.message : String(e);
    }

    console.log(JSON.stringify({
      pass1,
      pass2,
      cachedHit: callsAfterPass2 === callsAfterPass1,
      waitBlocked,
      waitStart,
      waitFinish,
      apiErr,
      missingCfgErr,
    }));
    `,
    {
      QUEUE_DB: ":memory:",
      PLANE_URL: "https://plane.example.invalid",
      PLANE_WORKSPACE: "ws",
      PLANE_API_KEY: "api-key",
    },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.equal(d.pass1, null);
  assert.equal(d.pass2, null);
  assert.equal(d.cachedHit, true);
  assert.equal(d.waitBlocked, "上游工单 up-open-（state=unstarted）未完结");
  assert.equal(d.waitStart, "上游工单 up-start（state=started）未完结");
  assert.equal(d.waitFinish, "上游工单 up-backl（state=backlog）未完结");
  assert.match(d.apiErr, /HTTP 500/);
  assert.match(d.missingCfgErr, /无 workspace API 配置/);
});
