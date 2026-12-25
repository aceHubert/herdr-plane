import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { gitSync, runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

/** CLI 和调度器使用同一个临时队列，Git 指向本机临时远端，GitLab 和 hc 用模拟实现。 */
function runResume(scenario: string, remoteFix = false) {
  return withTempDir("herdr-resume-", root => {
    const origin = path.join(root, "origin");
    const repo = path.join(root, "demo");
    const wt = path.join(root, ".worktrees", "demo", "demo-1");
    gitSync(["init", "-b", "main", origin], root);
    gitSync(["commit", "--allow-empty", "-m", "base"], origin);
    gitSync(["clone", origin, repo], root);
    gitSync(["worktree", "add", "-b", "feat/demo-1", wt], repo);
    gitSync(["commit", "--allow-empty", "-m", "task"], wt);
    gitSync(["push", "origin", "feat/demo-1"], wt);
    const sha = gitSync(["rev-parse", "HEAD"], wt);
    if (remoteFix) {
      gitSync(["checkout", "feat/demo-1"], origin);
      gitSync(["commit", "--allow-empty", "-m", "human fix"], origin);
      gitSync(["checkout", "main"], origin);
    }
    const remoteSha = gitSync(["rev-parse", "feat/demo-1"], origin);
    const log = path.join(root, "hc.log");
    const hc = writeExecutableScript(root, "hc", `#!/bin/sh
case "$1" in
  run) echo "$@" >> "$HC_LOG"; echo '{"address":"t88","first_message":{"sent":true}}' ;;
  ls) echo '{"terminals":[]}' ;;
esac
`);
    const result = runIsolated(`
      import fs from "node:fs";
      import { dbGet, dbRun, initDb } from "./src/db.ts";
      import { executeMrCommand } from "./bin/herdr-ctl.ts";
      import { handleGitlabMrEvent, handleGitlabNoteEvent, pollGitlabActiveMrs, recordReviewNote } from "./src/gitlab.ts";
      import { reconcileAndDispatchMrOpen, reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import {
        bindingArtifactDir, ensureAutoReviewReady, ensureLoopStateForBinding,
        readLoopState, recordAutoReviewDispatch, recordAutoReviewVerdict, writeLoopState,
      } from "./src/review_protocol.ts";
      initDb();
      const { REPO, WT, SHA, REMOTE_SHA } = process.env;
      dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, trunk, hc_session, template, gitlab_project_id, mr_iid, status, created_at, needs_human, fail_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi", "p1", "demo-1", "demo", REPO, WT, "feat/demo-1", "main", "plane-demo-1", "plane-orchestrator", 7, 12, "mr_open", 100, 1, "auto_review_max_rounds",
      );
      const row = () => dbGet("SELECT * FROM work_bindings WHERE id = 1");
      const dir = bindingArtifactDir(1);
      const state = ensureLoopStateForBinding(dir, row());
      const stoppedAt = Date.now() / 1000 - 10;
      state.delivery = { sha: SHA, verdict: "pass", round: 3, report_path: "accept-r3.md", prepared_at: stoppedAt - 3 };
      writeLoopState(dir, state);
      ensureAutoReviewReady(dir, { sha: SHA, now: stoppedAt - 2 });
      recordAutoReviewDispatch(dir, { sha: SHA, round: 2, reviewerTerminalId: "t12", now: stoppedAt - 1 });
      recordAutoReviewVerdict(dir, { sha: SHA, verdict: "needs_human", summary: "历史审核意见", now: stoppedAt });
      const review = () => readLoopState(dir).auto_review;
      const history = review().history;
      let mr = {
        iid: 12, project_id: 7, source_project_id: 7, state: "opened", sha: REMOTE_SHA, source_branch: "feat/demo-1",
        target_branch: "main", detailed_merge_status: "mergeable", head_pipeline: { status: "success", sha: REMOTE_SHA },
      };
      const notes = [];
      const discussions = [];
      globalThis.fetch = async (url, init) => {
        const path = new URL(url).pathname;
        if (init?.method && init.method !== "GET") throw new Error("恢复操作不能写 GitLab");
        if (path.endsWith("/merge_requests/12")) return Response.json(mr);
        if (path.endsWith("/notes")) return Response.json(notes);
        if (path.endsWith("/discussions")) return Response.json(discussions);
        throw new Error("未预期的 GitLab 请求 " + path);
      };
      const resume = () => executeMrCommand(["resume", "--binding", "1"]);
      const tick = async (seconds = 1) => {
        const opts = { now: Date.now() / 1000 + seconds, terminals: [], autoReviewPollIntervalSec: 0 };
        await reconcileAutoMergeReview(opts);
        await reconcileAndDispatchMrOpen(opts);
      };
      ${scenario}
    `, {
      REPO: repo, WT: wt, SHA: sha, REMOTE_SHA: remoteSha, HC_BIN: hc, HC_LOG: log,
      QUEUE_DB: path.join(root, "jobs.db"), ARTIFACTS_ROOT: path.join(root, "artifacts"),
      GITLAB_URL: "https://git.example.invalid", GITLAB_TOKEN: "test", AUTO_MERGE_ENABLED: "1",
      AUTO_MERGE_DELAY_SEC: "10", AUTO_MERGE_MAX_ROUNDS: "2", REVIEW_DEBOUNCE_SEC: "0",
    });
    assert.equal(result.exitCode, 0, result.stderr + result.stdout);
    assert.equal(gitSync(["rev-parse", "HEAD"], wt), remoteSha);
    return { ...result.json(), sha, remoteSha, wt, log: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
  });
}

test("mr resume：原 MR 已达轮次上限，同一 SHA 可重新审核且重复操作不重置延时", () => {
  const d = runResume(`
    const first = await resume();
    const waiting = review();
    const oldMerge = () => executeMrCommand(["merge", "--binding", "1", "--sha", SHA, "--summary", "旧审核"]);
    const beforeDispatch = await oldMerge();
    const duplicate = await resume();
    await tick();
    const repeated = review();
    await tick(20);
    process.env.HC_TERMINAL_ID = "t12";
    const oldReviewer = await oldMerge();
    console.log(JSON.stringify({ first, duplicate, beforeDispatch, oldReviewer, waiting, repeated, row: row(), history, state: readLoopState(dir) }));
  `);
  assert.equal(d.first.exitCode, 0, JSON.stringify(d.first));
  assert.equal(d.first.payload.action, "resumed");
  assert.equal(d.first.payload.sha, d.sha);
  assert.equal(d.duplicate.payload.skipped, true);
  assert.equal(d.beforeDispatch.payload.reason, "stale_reviewer");
  assert.equal(d.oldReviewer.payload.reason, "stale_reviewer");
  assert.equal(d.row.status, "mr_open");
  assert.equal(d.row.needs_human, 0);
  assert.equal(d.row.fail_reason, "");
  assert.equal(d.row.mr_iid, 12);
  assert.equal(d.row.worktree_path, d.wt);
  assert.equal(d.waiting.status, "waiting");
  assert.equal(d.waiting.round, 0);
  assert.deepEqual(d.waiting.reviewed_shas, []);
  assert.equal(d.repeated.ready_at, d.waiting.ready_at);
  assert.equal(d.state.delivery.report_path, "accept-r3.md");
  assert.deepEqual(d.state.auto_review.history, d.history);
  assert.equal(d.state.auto_review.status, "running");
  assert.equal(d.state.auto_review.head_sha, d.sha);
  assert.equal(d.log.match(/run --bg/g)?.length, 1);
  assert.match(d.log, /--name mr-verify-[0-9a-f]{6} --cwd/);
});

test("@plane resume 快进到人工修复后的 SHA，Webhook 重投和轮询补收不会另起返修", () => {
  const d = runResume(`
    // 人工接手后已绑定 MR，独立审核仍被人工标记拦截。
    dbRun("UPDATE work_bindings SET fail_reason = '' WHERE id = 1");
    state.auto_review = null;
    writeLoopState(dir, state);
    ensureAutoReviewReady(dir, { sha: SHA, now: stoppedAt - 1 });
    // 评论早于本次调度，调度器先将等待中的审核标为人工暂停，再消费恢复指令。
    const created = new Date(Date.now() - 1000).toISOString();
    const note = { id: 78, body: "@plane resume", author: { username: "alice" }, created_at: created };
    notes.push(note);
    const event = {
      project: { id: 7 }, merge_request: { iid: 12 }, user: note.author,
      object_attributes: { noteable_type: "MergeRequest", note: note.body, id: note.id, created_at: created },
    };
    await handleGitlabNoteEvent(event);
    await tick();
    const first = review();
    await handleGitlabNoteEvent(event);
    await pollGitlabActiveMrs();
    await handleGitlabMrEvent({
      project: { id: 7, path: "demo" },
      object_attributes: { action: "open", iid: 12, description: "Plane-Binding: 1", source_branch: mr.source_branch, last_commit: { id: SHA } },
    });
    await tick(2);
    const repeated = review();
    await tick(20);
    console.log(JSON.stringify({ first, repeated, row: row(), state: readLoopState(dir) }));
  `, true);
  assert.notEqual(d.sha, d.remoteSha);
  assert.equal(d.first.status, "waiting");
  assert.equal(d.first.head_sha, d.remoteSha);
  assert.equal(d.repeated.ready_at, d.first.ready_at);
  assert.equal(d.row.needs_human, 0);
  assert.equal(d.state.auto_review.status, "running");
  assert.equal(d.state.delivery.verdict, "pass");
  assert.equal(d.state.delivery.sha, d.sha);
  assert.equal(d.state.mr_fix, null);
  assert.equal(d.log.match(/run --bg/g)?.length, 1);
  assert.match(d.log, /--name mr-verify-[0-9a-f]{6} --cwd/);
  assert.ok(d.log.includes(d.remoteSha));
});

test("轮询只接受转人工后新发的恢复指令，忽略旧评论、机器人和编辑事件", () => {
  const d = runResume(`
    const created = new Date(Date.now() - 2000).toISOString();
    const updated = new Date(Date.now() - 1000).toISOString();
    const note = { id: 80, body: "@plane resume", author: { username: "alice" }, created_at: created };
    dbRun("UPDATE work_bindings SET status = 'working' WHERE id = 1");
    await handleGitlabNoteEvent({
      project: { id: 7 }, merge_request: { iid: 12 }, user: note.author,
      object_attributes: { noteable_type: "MergeRequest", action: "create", note: note.body, id: 86, created_at: created },
    });
    dbRun("UPDATE work_bindings SET status = 'mr_open' WHERE id = 1");
    notes.push(
      { ...note, id: 81, created_at: new Date((stoppedAt - 1) * 1000).toISOString() },
      { ...note, id: 82, author: { username: "build-bot", bot: true } },
      { ...note, id: 83, updated_at: updated },
      { ...note, id: 84, system: true },
      { ...note, id: 86 },
    );
    await handleGitlabNoteEvent({
      project: { id: 7 }, merge_request: { iid: 12 }, user: note.author,
      object_attributes: { noteable_type: "MergeRequest", action: "update", note: note.body, id: 85, created_at: created },
    });
    await pollGitlabActiveMrs();
    await tick();
    const blocked = { row: row(), review: review() };
    notes.push(note);
    await pollGitlabActiveMrs();
    await tick(2);
    console.log(JSON.stringify({ blocked, row: row(), review: review() }));
  `);
  assert.equal(d.blocked.row.needs_human, 1);
  assert.equal(d.blocked.row.status, "mr_open");
  assert.equal(d.blocked.review.status, "needs_human");
  assert.equal(d.row.needs_human, 0);
  assert.equal(d.review.status, "waiting");
  assert.equal(d.log, "");
});

test("恢复查询期间收到新返修意见时保留人工状态，恢复指令不混入返修批次", () => {
  const d = runResume(`
    const get = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const response = await get(url, init);
      if (new URL(url).pathname.endsWith("/discussions")) {
        recordReviewNote({ bindingId: 1, author: "bob", fileLoc: "", noteText: "@plane 请补测试",
          noteUrl: "", gitlabNoteId: 98 });
      }
      return response;
    };
    recordReviewNote({ bindingId: 1, author: "alice", fileLoc: "", noteText: "@plane resume",
      noteUrl: "", gitlabNoteId: 97, createdAt: Date.now() / 1000 - 1 });
    await tick();
    const command = dbGet("SELECT handled FROM review_notes WHERE gitlab_note_id = 97");
    const fix = dbGet("SELECT handled FROM review_notes WHERE gitlab_note_id = 98");
    console.log(JSON.stringify({ row: row(), review: review(), command, fix }));
  `);
  assert.equal(d.row.needs_human, 1);
  assert.equal(d.review.status, "needs_human");
  assert.equal(d.command.handled, 1);
  assert.equal(d.fix.handled, 0);
  assert.equal(d.log, "");
});

test("mr resume：MR、讨论、待返修意见或工作树检查失败均保留人工标记和审核记录", () => {
  const d = runResume(`
    const denials = [];
    const check = async (expected, patch = {}) => {
      const original = mr;
      mr = { ...mr, ...patch };
      const { exitCode, payload } = await resume();
      denials.push({ expected, patch, exitCode, payload, needsHuman: row().needs_human, status: review().status });
      mr = original;
    };
    dbRun("UPDATE work_bindings SET status = 'blocked' WHERE id = 1");
    await check("binding_not_mr_open");
    dbRun("UPDATE work_bindings SET status = 'mr_open' WHERE id = 1");
    await check("mr_mismatch", { state: "closed" });
    await check("mr_mismatch", { draft: true });
    await check("mr_conflict", { has_conflicts: true });
    await check("ci_failed", { head_pipeline: { status: "failed", sha: SHA } });
    await check("mr_mismatch", { source_branch: "feat/another" });
    await check("mr_mismatch", { target_branch: "release" });
    await check("mr_mismatch", { source_project_id: 8 });
    discussions.push({ notes: [{ body: "待解决", author: { username: "alice" }, resolvable: true, resolved: false }] });
    await check("human_activity");
    discussions.pop();
    recordReviewNote({ bindingId: 1, author: "alice", fileLoc: "", noteText: "@plane resume 功能需要补测试", noteUrl: "", gitlabNoteId: 79 });
    await check("pending_review_notes");
    const note = dbGet("SELECT note, handled FROM review_notes WHERE gitlab_note_id = 79");
    dbRun("UPDATE review_notes SET handled = 1 WHERE gitlab_note_id = 79");
    fs.writeFileSync(WT + "/local-change", "未提交修改");
    await check("worktree_mismatch");
    console.log(JSON.stringify({ denials, review: review(), history, note, local: fs.readFileSync(WT + "/local-change", "utf8") }));
  `);
  for (const denial of d.denials) {
    assert.notEqual(denial.exitCode, 0, JSON.stringify(denial));
    assert.equal(denial.payload.ok, false);
    assert.equal(denial.payload.reason, denial.expected, JSON.stringify(denial));
    assert.equal(denial.needsHuman, 1);
    assert.equal(denial.status, "needs_human");
  }
  assert.equal(d.local, "未提交修改");
  assert.deepEqual(d.review.history, d.history);
  assert.deepEqual(d.note, { note: "@plane resume 功能需要补测试", handled: 0 });
  assert.equal(d.log, "");
});

test("关闭自动合并时，人工评论返修通过仍解除阻塞标记", () => {
  const result = runIsolated(`
    import { dbGet, dbRun, initDb } from "./src/db.ts";
    import { completeMrFix } from "./src/auto-review-resume.ts";
    import { bindingArtifactDir, ensureLoopStateForBinding } from "./src/review_protocol.ts";
    initDb();
    dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, status, created_at, needs_human, fail_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "wi", "p1", "demo-1", "demo", "/r", "/w", "feat/demo-1", "plane-demo-1", "plane-orchestrator", 7, 12, "working", 100, 1, "设备占用"
    );
    dbRun("INSERT INTO review_notes (binding_id, author, note, created_at, handled) VALUES (1, 'alice', '@plane 设备已空闲', 101, 1)");
    const row = dbGet("SELECT * FROM work_bindings WHERE id = 1");
    const state = ensureLoopStateForBinding(bindingArtifactDir(1), row);
    state.mr_fix = { status: "completed", note_ids: [1], commit_sha: "abc1234" };
    state.last_passed_sha = "abc1234";
    console.log(JSON.stringify(completeMrFix(row, state, 102)));
  `, { QUEUE_DB: ":memory:", AUTO_MERGE_ENABLED: "0" });
  assert.equal(result.exitCode, 0, result.stderr);
  const row = result.json();
  assert.equal(row.status, "mr_open");
  assert.equal(row.needs_human, 0);
  assert.equal(row.fail_reason, "");
});
