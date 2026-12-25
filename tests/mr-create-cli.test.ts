import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir } from "./_helpers.ts";

test("herdr-ctl mr create：从 binding 读取分支，并用开发角色 GITLAB_TOKEN 创建 GitLab MR", () => {
  withTempDir("herdr-mr-create-", (root) => {
    const dbPath = path.join(root, "jobs.db");
    const artifacts = path.join(root, "artifacts");
    const descriptionFile = path.join(root, "description.md");
    fs.writeFileSync(descriptionFile, "## 变更摘要\n\nRefs DEMO-1\nPlane-Binding: 1\n", "utf8");

    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { executeMrCommand } from "./bin/herdr-ctl.ts";

      initDb();
      const inserted = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, status, created_at, trunk) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi-1", "p1", "DEMO-1", "demo", "/repo", "/worktree", "feat/demo-1",
        "plane-demo-1", "plane-orchestrator", 77, "working", 1, "main",
      );
      const calls = [];
      globalThis.fetch = async (url, init) => {
        calls.push({
          url: String(url),
          method: init?.method ?? "GET",
          token: String(new Headers(init?.headers).get("PRIVATE-TOKEN") ?? ""),
          body: init?.body ? JSON.parse(init.body) : null,
        });
        return Response.json({ iid: 12, web_url: "https://gitlab.example.invalid/team/demo/-/merge_requests/12", project_id: 77 }, { status: 201 });
      };
      const command = [
        "create", "--binding", String(inserted.lastInsertRowid),
        "--title", "feat(DEMO-1): demo", "--description-file", ${JSON.stringify(descriptionFile)},
      ];
      dbRun("UPDATE work_bindings SET status = 'blocked' WHERE id = ?", inserted.lastInsertRowid);
      const blocked = await executeMrCommand(command);
      dbRun("UPDATE work_bindings SET status = 'working' WHERE id = ?", inserted.lastInsertRowid);
      const result = await executeMrCommand(command);
      console.log(JSON.stringify({ result, blocked, calls }));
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
    assert.equal(data.blocked.exitCode, 1);
    assert.match(data.blocked.payload.error, /交付受阻/);
    assert.equal(data.result.exitCode, 0, JSON.stringify(data.result));
    assert.equal(data.result.payload.action, "created");
    assert.equal(data.result.payload.iid, 12);
    assert.equal(data.calls[0].token, "glpat-write", "开发角色创建 MR 不得使用审核 Token");
    assert.equal(data.result.payload.projectId, 77);
    assert.equal(data.calls.length, 1);
    assert.equal(data.calls[0].method, "POST");
    assert.deepEqual(data.calls[0].body, {
      source_branch: "feat/demo-1",
      target_branch: "main",
      title: "feat(DEMO-1): demo",
      description: "## 变更摘要\n\nRefs DEMO-1\nPlane-Binding: 1",
    });
  });
});

test("herdr-ctl mr create：409 时复用已有 opened MR", () => {
  withTempDir("herdr-mr-create-conflict-", (root) => {
    const dbPath = path.join(root, "jobs.db");
    const artifacts = path.join(root, "artifacts");
    const descriptionFile = path.join(root, "description.md");
    fs.writeFileSync(descriptionFile, "Plane-Binding: 2", "utf8");

    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { executeMrCommand } from "./bin/herdr-ctl.ts";

      initDb();
      const inserted = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, status, created_at, trunk) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi-2", "p1", "DEMO-2", "demo", "/repo", "/worktree", "feat/demo-2",
        "plane-demo-2", "plane-orchestrator", 88, "working", 1, "main",
      );
      const calls = [];
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), method: init?.method ?? "GET" });
        if (init?.method === "POST") return new Response("already exists", { status: 409 });
        return Response.json([{ iid: 13, web_url: "https://gitlab.example.invalid/team/demo/-/merge_requests/13", project_id: 88 }]);
      };
      const result = await executeMrCommand([
        "create", "--binding", String(inserted.lastInsertRowid),
        "--title", "feat(DEMO-2): demo", "--description-file", ${JSON.stringify(descriptionFile)},
      ]);
      console.log(JSON.stringify({ result, calls }));
      `,
      {
        QUEUE_DB: dbPath,
        ARTIFACTS_ROOT: artifacts,
        GITLAB_URL: "https://gitlab.example.invalid",
        GITLAB_TOKEN: "glpat-write",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const data = res.json();
    assert.equal(data.result.exitCode, 0, JSON.stringify(data.result));
    assert.equal(data.result.payload.action, "created");
    assert.equal(data.result.payload.iid, 13);
    assert.equal(data.calls.length, 2);
  });
});
