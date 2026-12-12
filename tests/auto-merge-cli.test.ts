import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir } from "./_helpers.ts";

test("herdr-ctl mr：merge/request-changes/escalate 写前复核、评论留痕与 state.json 裁决", () => {
  withTempDir("herdr-auto-cli-", (root) => {
    const dbPath = path.join(root, "jobs.db");
    const artifacts = path.join(root, "artifacts");
    const commentFile = path.join(root, "changes.md");
    fs.writeFileSync(commentFile, "请补充边界测试\n\nsrc/a.ts:1 missing branch", "utf8");

    const res = runIsolated(
      `
      import fs from "node:fs";
      import { initDb, dbRun } from "./src/db.ts";
      import { executeMrCommand } from "./bin/herdr-ctl.ts";
      import {
        bindingArtifactDir,
        ensureAutoReviewReady,
        initLoopState,
        readLoopState,
        recordAutoReviewDispatch,
      } from "./src/review_protocol.ts";

      initDb();
      const shas = { 12: "aaaa111", 13: "bbbb222", 14: "cccc333", 15: "dddd444", 16: "eeee555", 17: "ffff666", 18: "gggg777", 19: "hhhh888", 20: "iiii999", 21: "jjjj000", 22: "kkkk111", 23: "llll222", 24: "mmmm333", 25: "nnnn444", 26: "oooo555", 27: "pppp666", 28: "qqqq777" };
      Object.assign(shas, { 29: "aaaa999", 30: "bbbb000", 31: "cccc111", 32: "dddd222" });
      const ids = {};
      for (const [iid, sha] of Object.entries(shas)) {
        const ins = dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, mr_url, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          "wi-" + iid, "p1", "demo-" + iid, "demo", "/r", "/w", "feat/demo-" + iid,
          "plane-demo-" + iid, "plane-worker", 7, Number(iid),
          "https://gl/mr/" + iid, "mr_open", 1
        );
        const id = Number(ins.lastInsertRowid);
        ids[iid] = id;
        const dir = bindingArtifactDir(id);
        initLoopState(dir, {
          bindingId: id, ident: "demo-" + iid, trunk: "main", branch: "feat/demo-" + iid,
          worktreePath: "/w", reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
        });
        ensureAutoReviewReady(dir, { sha, now: 100 });
        recordAutoReviewDispatch(dir, { sha, round: 1, reviewerTerminalId: "t" + iid, now: 110 });
      }

      const calls = [];
      dbRun("UPDATE work_bindings SET status = 'working' WHERE id = ?", ids[17]);
      dbRun("INSERT INTO review_notes (binding_id, author, note, created_at) VALUES (?,?,?,?)", ids[18], "alice", "@plane 先别合", 120);
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method ?? "GET";
        calls.push({ url: u, method, body: init?.body ? JSON.parse(init.body) : null });
        const m = u.match(/\\/merge_requests\\/(\\d+)(?:\\/|$)/);
        const iid = m ? Number(m[1]) : 0;
        if (method === "GET" && u.endsWith("/merge_requests/" + iid)) {
          return Response.json({
            iid, project_id: 7,
            state: iid === 16 ? "merged" : "opened",
            sha: shas[iid],
            draft: iid === 20,
            work_in_progress: false,
            has_conflicts: iid === 21,
            source_branch: "feat/demo-" + iid, target_branch: "main",
            web_url: "https://gl/mr/" + iid,
            merge_status: iid === 24 ? "cannot_be_merged" : "can_be_merged",
            detailed_merge_status: ({ 24: "ci_must_pass", 30: "conflict", 31: "checking", 32: "need_rebase" })[iid] ?? "mergeable",
            head_pipeline: iid === 22 ? { status: "running" } : (iid === 23 || iid === 24) ? { status: "skipped" } : { status: "success" },
          });
        }
        if (method === "GET" && u.includes("/notes?")) {
          if (iid === 15) {
            return Response.json([{ id: 1, system: false, body: "人工接管", author: { username: "alice" }, created_at: "2026-12-02T10:00:00Z" }]);
          }
          return Response.json([]);
        }
        if (method === "GET" && u.includes("/discussions?")) {
          if (iid === 19) {
            return Response.json([{ id: "d1", notes: [{ system: false, resolvable: true, resolved: false, body: "未解决", author: { username: "bob" } }] }]);
          }
          return Response.json([]);
        }
        if (method === "POST" && u.endsWith("/notes")) {
          const noteFailures = { 26: 403, 27: 401, 28: 403 };
          if (noteFailures[iid]) return new Response("note failed", { status: noteFailures[iid] });
          return Response.json({ id: 100 + iid }, { status: 201 });
        }
        if (method === "PUT" && u.endsWith("/merge")) {
          if (iid === 25) return new Response("Unauthorized", { status: 401 });
          if (iid === 29) return Response.json({ state: "opened", merge_when_pipeline_succeeds: true }, { status: 202 });
          return Response.json({ state: "merged", merge_commit_sha: "merge-" + iid, merged_at: "2026-12-02T10:00:00Z" });
        }
        return new Response("not found", { status: 404 });
      };

      const merged = await executeMrCommand(["merge", "--binding", String(ids[12]), "--sha", "aaaa111", "--summary", "独立审核通过"]);
      const changes = await executeMrCommand(["request-changes", "--binding", String(ids[13]), "--sha", "bbbb222", "--comment-file", ${JSON.stringify(commentFile)}]);
      const escalated = await executeMrCommand(["escalate", "--binding", String(ids[14]), "--sha", "cccc333", "--reason", "需求存在歧义"]);
      const human = await executeMrCommand(["merge", "--binding", String(ids[15]), "--sha", "dddd444", "--summary", "不应出现"]);
      const already = await executeMrCommand(["merge", "--binding", String(ids[16]), "--sha", "eeee555", "--summary", "不应出现"]);
      const wrongStatus = await executeMrCommand(["merge", "--binding", String(ids[17]), "--sha", "ffff666", "--summary", "不应出现"]);
      const pending = await executeMrCommand(["merge", "--binding", String(ids[18]), "--sha", "gggg777", "--summary", "不应出现"]);
      const unresolved = await executeMrCommand(["merge", "--binding", String(ids[19]), "--sha", "hhhh888", "--summary", "不应出现"]);
      const draft = await executeMrCommand(["merge", "--binding", String(ids[20]), "--sha", "iiii999", "--summary", "不应出现"]);
      const conflict = await executeMrCommand(["merge", "--binding", String(ids[21]), "--sha", "jjjj000", "--summary", "不应出现"]);
      const ciPending = await executeMrCommand(["merge", "--binding", String(ids[22]), "--sha", "kkkk111", "--summary", "不应出现"]);
      const skippedOk = await executeMrCommand(["merge", "--binding", String(ids[23]), "--sha", "llll222", "--summary", "skipped 但可合并"]);
      const skippedFail = await executeMrCommand(["merge", "--binding", String(ids[24]), "--sha", "mmmm333", "--summary", "不应出现"]);
      const mergeUnauthorized = await executeMrCommand(["merge", "--binding", String(ids[25]), "--sha", "nnnn444", "--summary", "不应留下通过评论"]);
      const mergeNoteFailed = await executeMrCommand(["merge", "--binding", String(ids[26]), "--sha", "oooo555", "--summary", "合并成功但评论失败"]);
      const requestNoteFailed = await executeMrCommand(["request-changes", "--binding", String(ids[27]), "--sha", "pppp666", "--comment-file", ${JSON.stringify(commentFile)}]);
      const escalateNoteFailed = await executeMrCommand(["escalate", "--binding", String(ids[28]), "--sha", "qqqq777", "--reason", "升级评论失败"]);
      const mergeAgain = (iid, sha = shas[iid]) =>
        executeMrCommand(["merge", "--binding", String(ids[iid]), "--sha", sha, "--summary", "不应留下通过评论"]);
      const unconfirmed = await mergeAgain(29);
      const retry = await mergeAgain(29);
      const stale = await mergeAgain(30, "old-sha");
      const staleState = readLoopState(bindingArtifactDir(ids[30])).auto_review.status;
      const detailedConflict = await mergeAgain(30);
      const checking = await mergeAgain(31);
      const blocked = await mergeAgain(32);

      const states = {};
      for (const [iid, id] of Object.entries(ids)) states[iid] = readLoopState(bindingArtifactDir(id))?.auto_review;
      console.log(JSON.stringify({ merged, changes, escalated, human, already, wrongStatus, pending, unresolved, draft, conflict, ciPending, skippedOk, skippedFail, mergeUnauthorized, mergeNoteFailed, requestNoteFailed, escalateNoteFailed, unconfirmed, retry, stale, staleState, detailedConflict, checking, blocked, states, calls }));
      `,
      {
        QUEUE_DB: dbPath,
        ARTIFACTS_ROOT: artifacts,
        GITLAB_URL: "https://gitlab.example.invalid",
        GITLAB_TOKEN: "glpat-base",
        GITLAB_MERGE_TOKEN: "glpat-merge",
        AUTO_MERGE_DELETE_SOURCE_BRANCH: "0",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.merged.exitCode, 0, JSON.stringify(d.merged));
    assert.equal(d.merged.payload.action, "merged");
    assert.equal(d.merged.payload.mergeCommitSha, "merge-12");
    assert.equal(d.states[12].status, "merged");
    assert.deepEqual(d.states[12].reviewed_shas, ["aaaa111"]);

    assert.equal(d.changes.exitCode, 0, JSON.stringify(d.changes));
    assert.equal(d.changes.payload.action, "changes_requested");
    assert.equal(d.states[13].status, "changes_requested");
    assert.match(d.states[13].feedback, /请补充边界测试/);

    assert.equal(d.escalated.exitCode, 0, JSON.stringify(d.escalated));
    assert.equal(d.escalated.payload.action, "needs_human");
    assert.equal(d.states[14].status, "needs_human");

    assert.equal(d.human.exitCode, 0);
    assert.equal(d.human.payload.reason, "human_activity");
    assert.equal(d.states[15].status, "aborted");

    assert.equal(d.already.exitCode, 0);
    assert.equal(d.already.payload.reason, "mr_merged");
    assert.equal(d.wrongStatus.exitCode, 0);
    assert.equal(d.wrongStatus.payload.reason, "binding_not_mr_open");
    assert.equal(d.pending.exitCode, 0);
    assert.equal(d.pending.payload.reason, "pending_review_notes");
    assert.equal(d.unresolved.exitCode, 0);
    assert.equal(d.unresolved.payload.reason, "human_discussion");
    assert.equal(d.states[19].status, "aborted");
    assert.equal(d.draft.exitCode, 0);
    assert.equal(d.draft.payload.reason, "mr_draft");
    assert.equal(d.conflict.payload.reason, "mr_conflict");
    assert.equal(d.conflict.payload.needsHuman, true);
    assert.equal(d.states[21].status, "needs_human");
    assert.equal(d.ciPending.payload.reason, "ci_not_success");
    assert.equal(d.ciPending.payload.ciStatus, "running");
    assert.equal(d.skippedOk.exitCode, 0);
    assert.equal(d.skippedOk.payload.action, "merged");
    assert.equal(d.skippedFail.payload.reason, "ci_not_success");
    assert.equal(d.skippedFail.payload.ciStatus, "skipped");

    const posts = d.calls.filter((c: any) => c.method === "POST");
    assert.equal(posts.length, 7, "成功写出口及评论失败场景均按预期发起请求");
    assert.ok(posts.every((c: any) => String(c.body.body).startsWith("[Agent][Merge-Review]")));
    const mergeCall = d.calls.find((c: any) => c.method === "PUT");
    assert.deepEqual(mergeCall.body, { sha: "aaaa111", should_remove_source_branch: false });

    // 先合并成功，再发通过评论；合并失败不发通过评论，并落 needs_human。
    const methodsFor = (iid: number) => d.calls
      .filter((c: any) => c.url.includes(`/merge_requests/${iid}/`) && (c.method === "PUT" || c.method === "POST"))
      .map((c: any) => c.method);
    assert.deepEqual(methodsFor(12), ["PUT", "POST"]);
    assert.deepEqual(methodsFor(26), ["PUT", "POST"]);
    assert.deepEqual(methodsFor(25), ["PUT"]);
    assert.deepEqual(methodsFor(29), ["PUT"]);
    for (const iid of [21, 30, 31, 32]) assert.deepEqual(methodsFor(iid), []);

    assert.equal(d.unconfirmed.exitCode, 1);
    assert.equal(d.unconfirmed.payload.reason, "merge_unconfirmed");
    assert.equal(d.states[29].status, "needs_human");
    assert.equal(d.retry.payload.reason, "auto_review_needs_human");
    assert.equal(d.stale.payload.reason, "sha_mismatch");
    assert.equal(d.staleState, "running");
    assert.equal(d.detailedConflict.payload.reason, "mr_conflict");
    assert.equal(d.states[30].status, "needs_human");
    assert.equal(d.checking.payload.reason, "merge_status_pending");
    assert.equal(d.states[31].status, "running");
    assert.equal(d.blocked.payload.reason, "mr_blocked");
    assert.equal(d.states[32].status, "needs_human");

    assert.equal(d.mergeUnauthorized.exitCode, 1);
    assert.equal(d.mergeUnauthorized.payload.needsHuman, true);
    assert.equal(d.states[25].status, "needs_human");
    assert.match(d.states[25].feedback, /401/);

    assert.equal(d.mergeNoteFailed.exitCode, 0);
    assert.equal(d.mergeNoteFailed.payload.action, "merged");
    assert.match(d.mergeNoteFailed.payload.noteError, /403/);
    assert.equal(d.states[26].status, "merged");

    assert.equal(d.requestNoteFailed.exitCode, 1);
    assert.equal(d.requestNoteFailed.payload.needsHuman, true);
    assert.equal(d.states[27].status, "needs_human");
    assert.match(d.states[27].feedback, /401/);

    assert.equal(d.escalateNoteFailed.exitCode, 1);
    assert.equal(d.escalateNoteFailed.payload.needsHuman, true);
    assert.equal(d.states[28].status, "needs_human");
    assert.match(d.states[28].feedback, /403/);
  });
});
