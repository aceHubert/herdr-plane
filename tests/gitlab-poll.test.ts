import test from "node:test";
import assert from "node:assert/strict";
import { runIsolated } from "./_helpers.ts";

test("config：GITLAB_POLL_INTERVAL_SEC 默认为 0（关闭），支持正整数，负值钳位为 0", () => {
  const rDefault = runIsolated(
    `
    import { GITLAB_POLL_INTERVAL_SEC } from "./src/config.ts";
    console.log(JSON.stringify({ v: GITLAB_POLL_INTERVAL_SEC }));
    `,
    { QUEUE_DB: ":memory:" },
  );
  assert.equal(rDefault.exitCode, 0, rDefault.stderr);
  assert.equal(rDefault.json().v, 0);

  const rCustom = runIsolated(
    `
    import { GITLAB_POLL_INTERVAL_SEC } from "./src/config.ts";
    console.log(JSON.stringify({ v: GITLAB_POLL_INTERVAL_SEC }));
    `,
    { QUEUE_DB: ":memory:", GITLAB_POLL_INTERVAL_SEC: "45" },
  );
  assert.equal(rCustom.exitCode, 0, rCustom.stderr);
  assert.equal(rCustom.json().v, 45);

  const rNeg = runIsolated(
    `
    import { GITLAB_POLL_INTERVAL_SEC } from "./src/config.ts";
    console.log(JSON.stringify({ v: GITLAB_POLL_INTERVAL_SEC }));
    `,
    { QUEUE_DB: ":memory:", GITLAB_POLL_INTERVAL_SEC: "-10" },
  );
  assert.equal(rNeg.exitCode, 0, rNeg.stderr);
  assert.equal(rNeg.json().v, 0);
});

test("pollGitlabActiveMrs：无带 mr_iid 的活跃绑定时不发任何 GitLab 请求", () => {
  const res = runIsolated(
    `
    import { initDb, dbRun } from "./src/db.ts";
    import { pollGitlabActiveMrs } from "./src/gitlab.ts";

    initDb();
    // queued/无 mr_iid、已 merged、已 closed 都不应被轮询
    dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      "wi-q", "p1", "demo-1", "demo", "/r", "/w", "feat/demo-1", "plane-demo-1", "plane-orchestrator", "working", 1000
    );
    dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "wi-m", "p1", "demo-2", "demo", "/r", "/w", "feat/demo-2", "plane-demo-2", "plane-orchestrator", 77, 10, "merged", 1000
    );

    let mrCalls = 0;
    let noteCalls = 0;
    const summary = await pollGitlabActiveMrs({
      token: "t",
      getMrFn: async () => { mrCalls++; return { ok: false, status: 500, error: "boom" }; },
      listNotesFn: async () => { noteCalls++; return { ok: true, notes: [] }; },
    });
    console.log(JSON.stringify({ summary, mrCalls, noteCalls }));
    `,
    { QUEUE_DB: ":memory:", GITLAB_URL: "https://git.example.com", GITLAB_TOKEN: "t" },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.deepEqual(d.summary, { checked: 0, terminal: 0, newNotes: 0 });
  assert.equal(d.mrCalls, 0);
  assert.equal(d.noteCalls, 0);
});

test("blocked：仅已绑定 MR 的评论可入队，恢复审核指令只记一次并说明原因", () => {
  const res = runIsolated(`
    import { initDb, dbRun, dbAll } from "./src/db.ts";
    import { handleGitlabNoteEvent, pollGitlabActiveMrs, RESUME_COMMENT } from "./src/gitlab.ts";
    initDb();
    for (const iid of [null, 21]) {
      const ident = "demo-" + iid;
      dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, status, needs_human, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ident, "p1", ident, "demo", "/r", "/w/" + ident, "feat/" + ident, "plane-" + ident, "plane-orchestrator", 77, iid, "blocked", 1, 1
      );
    }
    const author = { username: "alice" };
    const created_at = "2026-12-04T10:01:00.000Z";
    const notes = [
      { id: 51, body: RESUME_COMMENT, author, created_at },
      { id: 52, body: "@plane 请补测试", author, created_at },
      { id: 53, body: "@plane 请修复边界", author, created_at },
    ];
    for (const note of notes.slice(0, 2)) {
      await handleGitlabNoteEvent({
        project: { id: 77 }, merge_request: { iid: 21 }, user: author,
        object_attributes: { noteable_type: "MergeRequest", id: note.id, note: note.body, created_at },
      });
    }
    const poll = await pollGitlabActiveMrs({
      getMrFn: async () => ({ ok: true, mr: { state: "opened" } }),
      listNotesFn: async () => ({ ok: true, notes }),
    });
    const rows = dbAll("SELECT binding_id, gitlab_note_id, handled FROM review_notes ORDER BY id");
    console.log(JSON.stringify({ poll, rows }));
  `, { QUEUE_DB: ":memory:", REVIEW_TRIGGER_KEYWORD: "@plane" });
  assert.equal(res.exitCode, 0, res.stderr);
  assert.equal(res.stdout.match(/\[auto-review-resume\] binding=2/g)?.length, 1);
  const d = res.json();
  assert.deepEqual(d.poll, { checked: 1, terminal: 0, newNotes: 1 });
  assert.deepEqual(d.rows, [
    { binding_id: 2, gitlab_note_id: 51, handled: 1 },
    { binding_id: 2, gitlab_note_id: 52, handled: 0 },
    { binding_id: 2, gitlab_note_id: 53, handled: 0 },
  ]);
});

test("pollGitlabActiveMrs：发现 merged / closed（含 AUTO_MERGE=0、needs_human=1 与 working 返修中）触发收口", () => {
  const res = runIsolated(
    `
    import { initDb, dbRun } from "./src/db.ts";
    import { pollGitlabActiveMrs } from "./src/gitlab.ts";

    initDb();
    // 1. mr_open + needs_human=1 → merged
    const id1 = Number(dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, mr_url, needs_human, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "wi-1", "p1", "demo-1", "demo", "/r", "/w1", "feat/demo-1", "plane-demo-1", "plane-orchestrator", 77, 11, "https://git.example.com/g/demo/-/merge_requests/11", 1, "mr_open", 1000
    ).lastInsertRowid);
    // 2. working 返修中（带 mr_iid）→ closed
    const id2 = Number(dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, mr_url, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "wi-2", "p1", "demo-2", "demo", "/r", "/w2", "feat/demo-2", "plane-demo-2", "plane-orchestrator", 77, 12, "https://git.example.com/g/demo/-/merge_requests/12", "working", 1000
    ).lastInsertRowid);
    // 3. GitLab 临时不可达 → 跳过不报错
    dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "wi-3", "p1", "demo-3", "demo", "/r", "/w3", "feat/demo-3", "plane-demo-3", "plane-orchestrator", 77, 13, "mr_open", 1000
    );

    const events: any[] = [];
    const summary = await pollGitlabActiveMrs({
      token: "t",
      getMrFn: async ({ mrIid }) => {
        if (mrIid === 11) {
          return {
            ok: true,
            mr: {
              iid: 11, projectId: 77, state: "merged", sha: "aaa",
              draft: false, workInProgress: false, hasConflicts: false,
              sourceBranch: "feat/demo-1", targetBranch: "main",
              webUrl: "https://git.example.com/g/demo/-/merge_requests/11",
              mergeStatus: "can_be_merged", detailedMergeStatus: "mergeable", headPipeline: null,
            },
          };
        }
        if (mrIid === 12) {
          return {
            ok: true,
            mr: {
              iid: 12, projectId: 77, state: "closed", sha: "bbb",
              draft: false, workInProgress: false, hasConflicts: false,
              sourceBranch: "feat/demo-2", targetBranch: "main",
              webUrl: "https://git.example.com/g/demo/-/merge_requests/12",
              mergeStatus: "can_be_merged", detailedMergeStatus: "mergeable", headPipeline: null,
            },
          };
        }
        return { ok: false, status: 503, error: "service unavailable" };
      },
      listNotesFn: async () => ({ ok: true, notes: [] }),
      handleMrEventFn: async (ev) => { events.push(ev); },
    });
    console.log(JSON.stringify({ id1, id2, summary, events }));
    `,
    { QUEUE_DB: ":memory:", AUTO_MERGE_ENABLED: "0", GITLAB_URL: "https://git.example.com", GITLAB_TOKEN: "t" },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.deepEqual(d.summary, { checked: 3, terminal: 2, newNotes: 0 });
  assert.equal(d.events.length, 2);
  assert.equal(d.events[0].object_attributes.action, "merge");
  assert.equal(d.events[0].object_attributes.iid, 11);
  assert.equal(d.events[0].object_attributes.description, `Plane-Binding: ${d.id1}`);
  assert.equal(d.events[1].object_attributes.action, "close");
  assert.equal(d.events[1].object_attributes.iid, 12);
  assert.equal(d.events[1].object_attributes.description, `Plane-Binding: ${d.id2}`);
});

test("pollGitlabActiveMrs + handleGitlabNoteEvent：拉取评论过滤、Webhook/轮询幂等去重与历史记录回填兼容", () => {
  const res = runIsolated(
    `
    import { initDb, dbRun, dbAll } from "./src/db.ts";
    import { handleGitlabNoteEvent, pollGitlabActiveMrs } from "./src/gitlab.ts";

    initDb();
    const bindingCreated = Date.parse("2026-12-04T10:00:00.000Z") / 1000;
    const id = Number(dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, mr_url, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "wi-1", "p1", "demo-1", "demo", "/r", "/w", "feat/demo-1", "plane-demo-1", "plane-orchestrator",
      88, 21, "https://git.example.com/g/demo/-/merge_requests/21", "mr_open", bindingCreated
    ).lastInsertRowid);

    // 模拟升级前旧 Webhook 已写入且无 gitlab_note_id 的历史记录（已处理）
    dbRun(
      "INSERT INTO review_notes (binding_id, author, file_loc, note, note_url, created_at, handled) VALUES (?,?,?,?,?,?,1)",
      id, "legacy_user", "a.ts:1", "@plane 旧版本已处理评论", "https://git.example.com/g/demo/-/merge_requests/21#note_500", bindingCreated + 10
    );

    // 模拟 Webhook 先收到一条带 id=501 的评论
    await handleGitlabNoteEvent({
      project: { id: 88 },
      merge_request: { iid: 21 },
      user: { username: "alice" },
      object_attributes: {
        id: 501,
        noteable_type: "MergeRequest",
        system: false,
        note: "@plane Webhook先到评论",
        url: "https://git.example.com/g/demo/-/merge_requests/21#note_501",
        position: { new_path: "src/a.ts", new_line: 12 },
      },
    });

    const mockNotes = [
      // 早于绑定创建时间超过 60s 的历史评论 → 跳过
      { id: 499, system: false, author: { username: "old" }, body: "@plane 太早的旧评论", created_at: "2026-12-04T09:50:00.000Z" },
      // system 评论 → 跳过
      { id: 502, system: true, author: { username: "bob" }, body: "@plane system", created_at: "2026-12-04T10:01:00.000Z" },
      // [Agent] 评论 → 跳过
      { id: 503, system: false, author: { username: "bot" }, body: "[Agent] @plane 自动回复", created_at: "2026-12-04T10:01:00.000Z" },
      // 不含 @plane → 跳过
      { id: 504, system: false, author: { username: "bob" }, body: "LGTM", created_at: "2026-12-04T10:01:00.000Z" },
      // 匹配历史无 gitlab_note_id 记录 → 回填 id=500，不重复插入
      { id: 500, system: false, author: { username: "legacy_user" }, body: "@plane 旧版本已处理评论", created_at: "2026-12-04T10:00:10.000Z" },
      // 已被 Webhook 写入的 id=501 → 幂等去重
      { id: 501, system: false, author: { username: "alice" }, body: "@plane Webhook先到评论", created_at: "2026-12-04T10:00:20.000Z" },
      // 全新有效评论 id=505 → 应入库
      {
        id: 505,
        system: false,
        author: { username: "carol" },
        body: "@plane 请补单测",
        created_at: "2026-12-04T10:02:00.000Z",
        position: { new_path: "src/b.ts", new_line: 30 },
      },
    ];

    const openMr = {
      ok: true as const,
      mr: {
        iid: 21, projectId: 88, state: "opened", sha: "ccc",
        draft: false, workInProgress: false, hasConflicts: false,
        sourceBranch: "feat/demo-1", targetBranch: "main",
        webUrl: "https://git.example.com/g/demo/-/merge_requests/21",
        mergeStatus: "can_be_merged", detailedMergeStatus: "mergeable", headPipeline: null,
      },
    };

    const round1 = await pollGitlabActiveMrs({
      token: "t",
      getMrFn: async () => openMr,
      listNotesFn: async () => ({ ok: true, notes: mockNotes }),
    });
    // 第二轮相同数据再拉一次 → 新增 0 条
    const round2 = await pollGitlabActiveMrs({
      token: "t",
      getMrFn: async () => openMr,
      listNotesFn: async () => ({ ok: true, notes: mockNotes }),
    });
    // 轮询后再来一条同 id=505 的 Webhook → 仍幂等去重
    await handleGitlabNoteEvent({
      project: { id: 88 },
      merge_request: { iid: 21 },
      user: { username: "carol" },
      object_attributes: {
        id: 505,
        noteable_type: "MergeRequest",
        system: false,
        note: "@plane 请补单测",
        url: "https://git.example.com/g/demo/-/merge_requests/21#note_505",
        position: { new_path: "src/b.ts", new_line: 30 },
      },
    });

    const notes = dbAll(
      "SELECT author, file_loc, note, note_url, handled, gitlab_note_id FROM review_notes WHERE binding_id = ? ORDER BY id ASC",
      id,
    );
    console.log(JSON.stringify({ round1, round2, notes }));
    `,
    {
      QUEUE_DB: ":memory:",
      GITLAB_URL: "https://git.example.com",
      GITLAB_TOKEN: "t",
      REVIEW_TRIGGER_KEYWORD: "@plane",
    },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.deepEqual(d.round1, { checked: 1, terminal: 0, newNotes: 1 });
  assert.deepEqual(d.round2, { checked: 1, terminal: 0, newNotes: 0 });
  assert.deepEqual(d.notes, [
    {
      author: "legacy_user",
      file_loc: "a.ts:1",
      note: "@plane 旧版本已处理评论",
      note_url: "https://git.example.com/g/demo/-/merge_requests/21#note_500",
      handled: 1,
      gitlab_note_id: 500,
    },
    {
      author: "alice",
      file_loc: "src/a.ts:12",
      note: "@plane Webhook先到评论",
      note_url: "https://git.example.com/g/demo/-/merge_requests/21#note_501",
      handled: 0,
      gitlab_note_id: 501,
    },
    {
      author: "carol",
      file_loc: "src/b.ts:30",
      note: "@plane 请补单测",
      note_url: "https://git.example.com/g/demo/-/merge_requests/21#note_505",
      handled: 0,
      gitlab_note_id: 505,
    },
  ]);
});
