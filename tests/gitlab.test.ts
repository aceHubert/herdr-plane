import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ensureSafeProcessEnv, gitSync, runIsolated, withTempDir } from "./_helpers.ts";

ensureSafeProcessEnv();
const { detectTrunk, parseGitlabPathFromRemote } = await import("../src/gitlab.ts");

test("parseGitlabPathFromRemote：解析 HTTPS/HTTP/SSH/SCP remote URL 及异常输入", () => {
  assert.equal(parseGitlabPathFromRemote("https://gitlab.example.invalid/group/repo.git"), "group/repo");
  assert.equal(parseGitlabPathFromRemote("https://user:token@gitlab.example.invalid:8443/group/sub/repo.git/"), "group/sub/repo");
  assert.equal(parseGitlabPathFromRemote("http://gitlab.example.invalid/a/b"), "a/b");
  assert.equal(parseGitlabPathFromRemote("ssh://git@gitlab.example.invalid:2222/team/sub/app.git"), "team/sub/app");
  assert.equal(parseGitlabPathFromRemote("git@gitlab.example.invalid:team/sub/app.git"), "team/sub/app");
  assert.equal(parseGitlabPathFromRemote("git@gitlab.example.invalid:/leading/slash.git"), "leading/slash");
  assert.equal(parseGitlabPathFromRemote("  "), null);
  assert.equal(parseGitlabPathFromRemote("https://gitlab.example.invalid/"), null);
  assert.equal(parseGitlabPathFromRemote("not-a-remote-url"), null);
});

test("detectTrunk：按 origin/HEAD -> ls-remote master/main -> @{u} -> log decoration -> null 依次探测", () => {
  withTempDir("herdr-trunk-", (root) => {
    // 1. origin/HEAD 指向 develop
    const bare1 = path.join(root, "bare1.git");
    const clone1 = path.join(root, "clone1");
    fs.mkdirSync(bare1, { recursive: true });
    gitSync(["init", "--bare", "-b", "develop"], bare1);
    gitSync(["clone", bare1, clone1], root);
    fs.writeFileSync(path.join(clone1, "a.txt"), "1\n", "utf8");
    gitSync(["add", "a.txt"], clone1);
    gitSync(["commit", "-m", "init"], clone1);
    gitSync(["push", "-u", "origin", "develop"], clone1);
    gitSync(["remote", "set-head", "origin", "develop"], clone1);
    assert.equal(detectTrunk(clone1), "develop");

    // 2. 删除 origin/HEAD，且无 master/main，回退到 @{u}
    gitSync(["remote", "set-head", "origin", "-d"], clone1);
    assert.equal(detectTrunk(clone1), "develop");

    // 3. 切到无 upstream 的本地分支，回退到 git log decoration
    gitSync(["checkout", "-b", "local-only"], clone1);
    assert.equal(detectTrunk(clone1), "develop");

    // 4. 远端有 main 时，ls-remote 命中 main（优先于 @{u}）
    gitSync(["checkout", "-b", "main"], clone1);
    gitSync(["push", "origin", "main"], clone1);
    gitSync(["checkout", "local-only"], clone1);
    assert.equal(detectTrunk(clone1), "main");

    // 5. 远端同时有 master 时，master 优先于 main
    gitSync(["checkout", "-b", "master"], clone1);
    gitSync(["push", "origin", "master"], clone1);
    gitSync(["checkout", "local-only"], clone1);
    assert.equal(detectTrunk(clone1), "master");

    // 6. 无远端且无 origin 分支的空仓库返回 null
    const emptyRepo = path.join(root, "empty");
    fs.mkdirSync(emptyRepo, { recursive: true });
    gitSync(["init", "-b", "foo"], emptyRepo);
    assert.equal(detectTrunk(emptyRepo), null);
  });
});

test("GitLab API：resolveGitlabProjectId、findDeliveredMr、createMergeRequest 与 findGitlabCloneUrl", () => {
  withTempDir("herdr-gl-api-", (root) => {
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    gitSync(["init"], repo);
    gitSync(["remote", "add", "origin", "git@gitlab.example.invalid:team/demo.git"], repo);

    const res = runIsolated(
      `
      import {
        resolveGitlabProjectId,
        findDeliveredMr,
        createMergeRequest,
        findGitlabCloneUrl,
      } from "./src/gitlab.ts";

      let createConflict = false;
      const tokens = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        tokens.push({ url: u, token: String(new Headers(init?.headers).get("PRIVATE-TOKEN") ?? "") });
        if (u.includes("/api/v4/projects/team%2Fdemo")) {
          return new Response(JSON.stringify({ id: 77 }), { status: 200 });
        }
        if (u.includes("/api/v4/projects?search=fallback-repo")) {
          return new Response(JSON.stringify([{ id: 88, path: "fallback-repo", ssh_url_to_repo: "git@gl:g/fallback-repo.git" }]), { status: 200 });
        }
        if (u.includes("/api/v4/projects/77/merge_requests") && init?.method === "POST") {
          if (createConflict) return new Response("Already exists", { status: 409 });
          return new Response(JSON.stringify({ iid: 10, web_url: "https://gl/mr/10", project_id: 77 }), { status: 201 });
        }
        if (u.includes("/api/v4/projects/77/merge_requests?state=opened")) {
          return new Response(JSON.stringify([{ iid: 11, web_url: "https://gl/mr/11", project_id: 77 }]), { status: 200 });
        }
        if (u.includes("/api/v4/projects/77/merge_requests?source_branch=feat%2Fok")) {
          return new Response(JSON.stringify([
            { iid: 1, state: "closed", target_branch: "main", sha: "aaaaaaa1", description: "Plane-Binding: 5" },
            { iid: 2, state: "opened", target_branch: "main", sha: "aaaaaaa1", description: "Plane-Binding: 99" },
            { iid: 3, state: "opened", target_branch: "main", sha: "aaaaaaa1", description: "no binding" },
            { iid: 4, state: "opened", target_branch: "main", sha: "aaaaaaa1", description: "Refs D-5\\nPlane-Binding: 5", web_url: "https://gl/mr/4", project_id: 77 },
          ]), { status: 200 });
        }
        if (u.includes("/api/v4/projects/500/merge_requests")) {
          return new Response("err", { status: 503 });
        }
        return new Response("not found", { status: 404 });
      };

      const projId = await resolveGitlabProjectId(${JSON.stringify(repo)}, "demo");
      const fallbackId = await resolveGitlabProjectId("/nonexistent", "fallback-repo");
      const delivered = await findDeliveredMr({
        repoDir: ${JSON.stringify(repo)},
        repoName: "demo",
        sourceBranch: "feat/ok",
        targetBranch: "main",
        bindingId: 5,
        expectedSha: "aaaaaaa",
      });
      const unreachable = await findDeliveredMr({
        projectId: 500,
        repoDir: ${JSON.stringify(repo)},
        repoName: "demo",
        sourceBranch: "feat/ok",
        bindingId: 5,
      });
      const created = await createMergeRequest({
        projectId: 77, sourceBranch: "feat/a", targetBranch: "main", title: "t", description: "d",
      });
      createConflict = true;
      const idempotent = await createMergeRequest({
        projectId: 77, sourceBranch: "feat/a", targetBranch: "main", title: "t", description: "d",
      });
      const cloneUrl = await findGitlabCloneUrl("fallback-repo");
      console.log(JSON.stringify({ projId, fallbackId, delivered, unreachable, created, idempotent, cloneUrl, tokens }));
      `,
      {
        QUEUE_DB: ":memory:",
        GITLAB_URL: "https://gitlab.example.invalid",
        GITLAB_TOKEN: "glpat-test",
        GITLAB_MERGE_TOKEN: "glpat-merge",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.projId, 77);
    assert.equal(d.fallbackId, 88);
    assert.equal(d.delivered.status, "confirmed");
    assert.equal(d.delivered.mr.iid, 4);
    assert.equal(d.unreachable.status, "unreachable");
    assert.deepEqual(d.created, { ok: true, iid: 10, webUrl: "https://gl/mr/10", projectId: 77 });
    assert.deepEqual(d.idempotent, { ok: true, iid: 11, webUrl: "https://gl/mr/11", projectId: 77 });
    assert.equal(d.cloneUrl, "git@gl:g/fallback-repo.git");
    assert.ok(d.tokens.length > 0);
    assert.ok(d.tokens.every((x: any) => x.token === "glpat-test"), JSON.stringify(d.tokens));
  });
});

test("findGitlabCloneUrl：配置 GITLAB_GROUP 时直接拼接 SSH 地址不发网络请求", () => {
  const res = runIsolated(
    `
    import { findGitlabCloneUrl } from "./src/gitlab.ts";
    globalThis.fetch = () => { throw new Error("不应发起请求"); };
    console.log(JSON.stringify({ url: await findGitlabCloneUrl("service-a") }));
    `,
    {
      QUEUE_DB: ":memory:",
      GITLAB_URL: "https://git.corp.invalid",
      GITLAB_GROUP: "platform/core",
    },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  assert.equal(res.json().url, "git@git.corp.invalid:platform/core/service-a.git");
});

test("handleGitlabMrEvent 与 handleGitlabNoteEvent：MR 绑定、SHA 校验、返修保护与评论过滤", () => {
  withTempDir("herdr-gl-events-", (root) => {
    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet, dbAll } from "./src/db.ts";
      import { handleGitlabMrEvent, handleGitlabNoteEvent } from "./src/gitlab.ts";
      import { bindingArtifactDir, initLoopState, writeLoopState, startMrFixBatch } from "./src/review_protocol.ts";

      initDb();
      const ins = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        "wi-1", "p1", "demo-1", "demo", "/tmp/r", "/tmp/w", "feat/demo-1", "plane-demo-1", "plane-orchestrator", "working", 1
      );
      const id = Number(ins.lastInsertRowid);
      const dir = bindingArtifactDir(id);
      const state = initLoopState(dir, {
        bindingId: id, ident: "demo-1", trunk: "main", branch: "feat/demo-1", worktreePath: "",
      });
      state.delivery = { sha: "1234567abcdef", verdict: "pass", round: 1, report_path: "accept-r1.md", prepared_at: 1 };
      writeLoopState(dir, state);

      // 1. SHA 不一致时拒绑
      await handleGitlabMrEvent({
        project: { id: 9, path: "demo" },
        object_attributes: {
          action: "open", iid: 21, source_branch: "feat/demo-1",
          url: "https://gl/mr/21", description: "Plane-Binding: " + id,
          last_commit: { id: "9999999" },
        },
      });
      const afterMismatch = dbGet("SELECT status, mr_iid FROM work_bindings WHERE id = ?", id);

      // 2. SHA 一致 -> 绑定 mr_open
      await handleGitlabMrEvent({
        project: { id: 9, path: "demo" },
        object_attributes: {
          action: "open", iid: 21, source_branch: "feat/demo-1",
          url: "https://gl/mr/21", description: "Plane-Binding: " + id,
          last_commit: { id: "1234567abcdef" },
        },
      });
      const afterBind = dbGet("SELECT status, mr_iid, mr_url, gitlab_project_id FROM work_bindings WHERE id = ?", id);

      // 3. Note 事件过滤（system / [Agent] / 缺触发词忽略；合法评论入库）
      await handleGitlabNoteEvent({
        project: { id: 9 }, merge_request: { iid: 21 }, user: { username: "alice" },
        object_attributes: { noteable_type: "MergeRequest", system: true, note: "@plane sys" },
      });
      await handleGitlabNoteEvent({
        project: { id: 9 }, merge_request: { iid: 21 }, user: { username: "bot" },
        object_attributes: { noteable_type: "MergeRequest", system: false, note: "[Agent] @plane 已处理" },
      });
      await handleGitlabNoteEvent({
        project: { id: 9 }, merge_request: { iid: 21 }, user: { username: "alice" },
        object_attributes: { noteable_type: "MergeRequest", system: false, note: "随便聊聊" },
      });
      await handleGitlabNoteEvent({
        project: { id: 9 }, merge_request: { iid: 21 }, user: { username: "alice" },
        object_attributes: {
          noteable_type: "MergeRequest", system: false, note: "@plane 请修复边界条件",
          url: "https://gl/mr/21#note_1",
          position: { new_path: "src/a.ts", new_line: 42 },
        },
      });
      const notes = dbAll("SELECT author, file_loc, note, note_url FROM review_notes WHERE binding_id = ?", id);

      // 4. MR 返修中收到 update 不切回 mr_open
      dbRun("UPDATE work_bindings SET status = 'working' WHERE id = ?", id);
      startMrFixBatch(dir, { batchId: "b1", noteIds: [1], mode: "reuse", workerTerminalId: "t1" });
      await handleGitlabMrEvent({
        project: { id: 9, path: "demo" },
        object_attributes: {
          action: "update", iid: 21, source_branch: "feat/demo-1",
          url: "https://gl/mr/21", description: "Plane-Binding: " + id,
        },
      });
      const afterFixUpdate = dbGet("SELECT status FROM work_bindings WHERE id = ?", id);

      console.log(JSON.stringify({ afterMismatch, afterBind, notes, afterFixUpdate }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        WORKER_IDLE_TIMEOUT_SECONDS: "900",
        REVIEW_TRIGGER_KEYWORD: "@plane",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.afterMismatch.status, "working");
    assert.equal(d.afterMismatch.mr_iid, null);
    assert.equal(d.afterBind.status, "mr_open");
    assert.equal(d.afterBind.mr_iid, 21);
    assert.equal(d.afterBind.gitlab_project_id, 9);
    assert.equal(d.notes.length, 1);
    assert.deepEqual(d.notes[0], {
      author: "alice",
      file_loc: "src/a.ts:42",
      note: "@plane 请修复边界条件",
      note_url: "https://gl/mr/21#note_1",
    });
    assert.equal(d.afterFixUpdate.status, "working");
  });
});

test("首次受阻可由人工建 MR，已有 MR 受阻时重投只补元数据", () => {
  const res = runIsolated(`
    import { initDb, dbRun, dbGet } from "./src/db.ts";
    import { handleGitlabMrEvent } from "./src/gitlab.ts";
    import { bindingArtifactDir, ensureLoopStateForBinding, readLoopState, writeLoopState } from "./src/review_protocol.ts";
    initDb();
    dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at, needs_human, fail_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "wi", "p1", "demo-1", "demo", "/r", "/w", "feat/demo-1", "plane-demo-1", "plane-orchestrator", "blocked", 1, 1, "设备占用"
    );
    const row = () => dbGet("SELECT * FROM work_bindings WHERE id = 1");
    const dir = bindingArtifactDir(1);
    const state = ensureLoopStateForBinding(dir, row());
    state.phase = "blocked";
    writeLoopState(dir, state);
    const event = (action, iid) => handleGitlabMrEvent({
      project: { id: 9, path: "demo" },
      object_attributes: { action, iid, source_branch: "feat/demo-1", description: "Plane-Binding: 1", url: "https://gl/mr/" + iid },
    });
    await event("close", 17);
    const noMr = row();
    await event("open", 21);
    const manual = row();
    const phase = readLoopState(dir).phase;
    dbRun("UPDATE work_bindings SET status = 'blocked', fail_reason = '本地未推送', mr_url = '' WHERE id = 1");
    await event("update", 22);
    const other = row();
    await event("update", 21);
    console.log(JSON.stringify({ noMr, manual, phase, other, blocked: row() }));
  `, { QUEUE_DB: ":memory:", WORKER_IDLE_TIMEOUT_SECONDS: "900" });
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.equal(d.noMr.status, "blocked");
  assert.equal(d.noMr.mr_iid, null);
  assert.equal(d.manual.status, "mr_open");
  assert.equal(d.manual.mr_iid, 21);
  assert.equal(d.manual.needs_human, 1);
  assert.equal(d.phase, "delivered");
  assert.equal(d.other.mr_url, "");
  assert.equal(d.blocked.mr_url, "https://gl/mr/21");
  assert.equal(d.blocked.status, "blocked");
  assert.equal(d.blocked.needs_human, 1);
  assert.equal(d.blocked.fail_reason, "本地未推送");
});
