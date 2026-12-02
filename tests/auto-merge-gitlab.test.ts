import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

test("GitLab 独立审核 API：Merge Token 优先/回退、MR/CI 详情、人类活动过滤、评论与原子合并", () => {
  withTempDir("herdr-auto-gl-", (root) => {
    const res = runIsolated(
      `
      import {
        resolveMergeGitlabToken,
        getMergeRequestReviewState,
        getMergeRequestHumanActivity,
        createMergeReviewNote,
        mergeMergeRequest,
      } from "./src/gitlab.ts";

      const calls = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const headers = init?.headers ?? {};
        calls.push({ url: u, method: init?.method ?? "GET", headers, body: init?.body ? JSON.parse(init.body) : null });
        if (u.endsWith("/merge_requests/12")) {
          return Response.json({
            iid: 12, project_id: 7, state: "opened", sha: "abcdef123456",
            draft: false, work_in_progress: false, has_conflicts: false,
            source_branch: "feat/x", target_branch: "main", web_url: "https://gl/mr/12",
            merge_status: "can_be_merged", detailed_merge_status: "mergeable",
            head_pipeline: null,
          });
        }
        if (u.includes("/notes?")) {
          return Response.json([
            { id: 1, system: true, body: "system", created_at: "2026-12-02T10:00:00Z" },
            { id: 2, system: false, body: "[Agent][Merge-Review] bot", created_at: "2026-12-02T10:00:01Z" },
            { id: 3, system: false, body: "人类意见", author: { username: "alice" }, created_at: "2026-12-02T10:00:02Z" },
          ]);
        }
        if (u.includes("/discussions?")) {
          return Response.json([
            { id: "d1", notes: [{ system: false, resolvable: true, resolved: false, body: "请修复", author: { username: "bob" } }] },
            { id: "d2", notes: [{ system: false, resolvable: true, resolved: true, body: "已解决" }] },
          ]);
        }
        if (u.endsWith("/notes") && init?.method === "POST") {
          return Response.json({ id: 99 }, { status: 201 });
        }
        if (u.endsWith("/merge") && init?.method === "PUT") {
          return Response.json({ state: "merged", merge_commit_sha: "m123", merged_at: "2026-12-02T10:01:00Z" });
        }
        return new Response("not found", { status: 404 });
      };

      const token = resolveMergeGitlabToken();
      const mr = await getMergeRequestReviewState({ projectId: 7, mrIid: 12 });
      const human = await getMergeRequestHumanActivity({ projectId: 7, mrIid: 12, since: 0 });
      const note = await createMergeReviewNote({ projectId: 7, mrIid: 12, body: "[Agent][Merge-Review] ok" });
      const merged = await mergeMergeRequest({ projectId: 7, mrIid: 12, sha: "abcdef123456", shouldRemoveSourceBranch: false });
      console.log(JSON.stringify({ token, mr, human, note, merged, calls }));
      `,
      {
        QUEUE_DB: ":memory:",
        GITLAB_URL: "https://gitlab.example.invalid",
        GITLAB_TOKEN: "glpat-base",
        GITLAB_MERGE_TOKEN: "glpat-merge",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.token, "glpat-merge");
    assert.deepEqual(d.mr.mr, {
      iid: 12,
      projectId: 7,
      state: "opened",
      sha: "abcdef123456",
      draft: false,
      workInProgress: false,
      hasConflicts: false,
      sourceBranch: "feat/x",
      targetBranch: "main",
      webUrl: "https://gl/mr/12",
      mergeStatus: "can_be_merged",
      detailedMergeStatus: "mergeable",
      headPipeline: null,
    });
    assert.equal(d.human.hasHumanNote, true);
    assert.equal(d.human.humanNotes.length, 1);
    assert.equal(d.human.humanNotes[0].author, "alice");
    assert.equal(d.human.hasUnresolvedDiscussion, true);
    assert.equal(d.human.unresolvedDiscussionCount, 1);
    assert.deepEqual(d.note, { ok: true, noteId: 99 });
    assert.deepEqual(d.merged, { ok: true, state: "merged", merged: true, mergeCommitSha: "m123" });

    const noteCall = d.calls.find((c: any) => c.method === "POST");
    assert.equal(noteCall.headers["PRIVATE-TOKEN"], "glpat-merge");
    assert.deepEqual(noteCall.body, { body: "[Agent][Merge-Review] ok" });
    const mergeCall = d.calls.find((c: any) => c.method === "PUT");
    assert.equal(mergeCall.headers["PRIVATE-TOKEN"], "glpat-merge");
    assert.deepEqual(mergeCall.body, { sha: "abcdef123456", should_remove_source_branch: false });
  });
});

test("GitLab 独立审核 API：GITLAB_MERGE_TOKEN 为空时回退 GITLAB_TOKEN", () => {
  const res = runIsolated(
    `
    import { resolveMergeGitlabToken } from "./src/gitlab.ts";
    console.log(JSON.stringify({ token: resolveMergeGitlabToken() }));
    `,
    {
      QUEUE_DB: ":memory:",
      GITLAB_URL: "https://gitlab.example.invalid",
      GITLAB_TOKEN: "glpat-base",
      GITLAB_MERGE_TOKEN: "",
    },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  assert.equal(res.json().token, "glpat-base");
});

test("handleGitlabMrEvent close：联动 auto_review 中止并保留 reviewer 关联供清理", () => {
  withTempDir("herdr-auto-gl-close-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", "#!/bin/sh\necho '{\"terminals\":[]}'\nexit 0\n");
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { handleGitlabMrEvent } from "./src/gitlab.ts";
      import {
        bindingArtifactDir,
        ensureAutoReviewReady,
        initLoopState,
        readLoopState,
        recordAutoReviewDispatch,
      } from "./src/review_protocol.ts";

      initDb();
      const ins = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi-1", "p1", "demo-1", "demo", "/nonexistent/repo", "/nonexistent/wt", "feat/demo-1", "plane-demo-1", "plane-worker", 7, 12, "mr_open", 1
      );
      const id = Number(ins.lastInsertRowid);
      const dir = bindingArtifactDir(id);
      initLoopState(dir, {
        bindingId: id, ident: "demo-1", trunk: "main", branch: "feat/demo-1",
        worktreePath: "/nonexistent/wt", reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
      });
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 100 });
      recordAutoReviewDispatch(dir, { sha: "abc1234", round: 1, reviewerTerminalId: "t9", now: 110 });

      await handleGitlabMrEvent({
        project: { id: 7, path: "demo" },
        object_attributes: { action: "close", iid: 12, source_branch: "feat/demo-1", url: "https://gl/mr/12" },
      });
      const ar = readLoopState(dir)?.auto_review;
      console.log(JSON.stringify({ status: ar?.status, reason: ar?.abort_reason, reviewer: ar?.reviewer_terminal_id }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    assert.deepEqual(res.json(), { status: "aborted", reason: "mr_closed", reviewer: "t9" });
  });
});
