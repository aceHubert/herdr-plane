import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir } from "./_helpers.ts";

/** 返修回复出口：开发 Agent 按绑定定位 MR，用开发角色 Token 发表以 [Agent] 开头的评论。 */
test("herdr-ctl mr comment：用开发角色 GITLAB_TOKEN 发表评论，正文自动补 [Agent] 前缀", () => {
  withTempDir("herdr-mr-comment-", (root) => {
    const dbPath = path.join(root, "jobs.db");
    const artifacts = path.join(root, "artifacts");
    const bodyFile = path.join(root, "reply.md");
    fs.writeFileSync(bodyFile, "已按评论追加一行，独立验收 PASS。\n", "utf8");

    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { executeMrCommand } from "./bin/herdr-ctl.ts";

      initDb();
      const inserted = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, mr_url, status, created_at, trunk) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi-1", "p1", "DEMO-1", "demo", "/repo", "/worktree", "feat/demo-1",
        "plane-demo-1", "plane-orchestrator", 77, 41, "https://gitlab.example.invalid/team/demo/-/merge_requests/41", "working", 1, "main",
      );
      const calls = [];
      globalThis.fetch = async (url, init) => {
        calls.push({
          url: String(url),
          method: init?.method ?? "GET",
          token: String(new Headers(init?.headers).get("PRIVATE-TOKEN") ?? ""),
          body: init?.body ? JSON.parse(init.body) : null,
        });
        return Response.json({ id: 100579 }, { status: 201 });
      };
      const result = await executeMrCommand([
        "comment", "--binding", String(inserted.lastInsertRowid), "--body-file", ${JSON.stringify(bodyFile)},
      ]);
      console.log(JSON.stringify({ result, calls }));
      `,
      {
        QUEUE_DB: dbPath,
        ARTIFACTS_ROOT: artifacts,
        GITLAB_URL: "https://gitlab.example.invalid",
        GITLAB_TOKEN: "glpat-write",
        GITLAB_MERGE_TOKEN: "glpat-review",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const data = res.json();
    assert.equal(data.result.exitCode, 0, JSON.stringify(data.result));
    assert.equal(data.result.payload.action, "commented");
    assert.equal(data.result.payload.iid, 41);
    assert.equal(data.result.payload.noteId, 100579);
    assert.equal(data.calls.length, 1);
    assert.equal(data.calls[0].method, "POST");
    assert.equal(
      data.calls[0].url,
      "https://gitlab.example.invalid/api/v4/projects/77/merge_requests/41/notes",
    );
    assert.equal(data.calls[0].token, "glpat-write", "开发角色回复 MR 不得使用审核 Token");
    assert.deepEqual(data.calls[0].body, { body: "[Agent] 已按评论追加一行，独立验收 PASS。" });
  });
});

test("herdr-ctl mr comment：--body 已带 [Agent] 时不重复加前缀", () => {
  withTempDir("herdr-mr-comment-prefixed-", (root) => {
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { executeMrCommand } from "./bin/herdr-ctl.ts";

      initDb();
      const inserted = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, status, created_at, trunk) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi-2", "p1", "DEMO-2", "demo", "/repo", "/worktree", "feat/demo-2",
        "plane-demo-2", "plane-orchestrator", 88, 42, "mr_open", 1, "main",
      );
      const bodies = [];
      globalThis.fetch = async (_url, init) => {
        bodies.push(JSON.parse(init.body).body);
        return Response.json({ id: 7 }, { status: 201 });
      };
      const result = await executeMrCommand([
        "comment", "--binding", String(inserted.lastInsertRowid), "--body", "[Agent] 已处理",
      ]);
      console.log(JSON.stringify({ result, bodies }));
      `,
      {
        QUEUE_DB: path.join(root, "jobs.db"),
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        GITLAB_URL: "https://gitlab.example.invalid",
        GITLAB_TOKEN: "glpat-write",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const data = res.json();
    assert.equal(data.result.exitCode, 0, JSON.stringify(data.result));
    assert.deepEqual(data.bodies, ["[Agent] 已处理"]);
  });
});

test("herdr-ctl mr comment：MR 尚未创建、正文为空、文件不可读时分别报错且不发请求", () => {
  withTempDir("herdr-mr-comment-errors-", (root) => {
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { executeMrCommand } from "./bin/herdr-ctl.ts";

      initDb();
      const noMr = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, status, created_at, trunk) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi-3", "p1", "DEMO-3", "demo", "/repo", "/worktree", "feat/demo-3",
        "plane-demo-3", "plane-orchestrator", 99, "working", 1, "main",
      );
      const withMr = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, status, created_at, trunk) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi-4", "p1", "DEMO-4", "demo", "/repo", "/worktree", "feat/demo-4",
        "plane-demo-4", "plane-orchestrator", 99, 43, "mr_open", 1, "main",
      );
      let requests = 0;
      globalThis.fetch = async () => { requests++; return Response.json({ id: 1 }, { status: 201 }); };
      const a = await executeMrCommand(["comment", "--binding", String(noMr.lastInsertRowid), "--body", "x"]);
      const b = await executeMrCommand(["comment", "--binding", String(withMr.lastInsertRowid), "--body-file", ${JSON.stringify(path.join(root, "missing.md"))}]);
      const c = await executeMrCommand(["comment", "--binding", String(withMr.lastInsertRowid), "--body", "   "]);
      const usage = await executeMrCommand(["--help"]);
      console.log(JSON.stringify({ a, b, c, requests, usage: usage.payload.usage }));
      `,
      {
        QUEUE_DB: path.join(root, "jobs.db"),
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        GITLAB_URL: "https://gitlab.example.invalid",
        GITLAB_TOKEN: "glpat-write",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const data = res.json();
    assert.equal(data.a.exitCode, 1);
    assert.match(data.a.payload.error, /mr_iid/);
    assert.equal(data.b.exitCode, 1);
    assert.match(data.b.payload.error, /--body-file/);
    assert.equal(data.c.exitCode, 2);
    assert.equal(data.requests, 0, "校验失败时不得发起 GitLab 请求");
    assert.ok(data.usage.some((line: string) => line.startsWith("herdr-ctl mr comment")));
  });
});
