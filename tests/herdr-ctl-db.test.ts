import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { REPO_ROOT, runIsolated, withTempDir } from "./_helpers.ts";

test("herdr-ctl ls：守护进程首次启动前（空库）正常输出表头，不报 no such table", () => {
  withTempDir("herdr-ctl-ls-empty-", (root) => {
    const dbPath = path.join(root, "jobs.db");
    const res = runIsolated(
      `
      import { Database } from "bun:sqlite";
      const { openDb } = await import("./bin/herdr-ctl.ts");
      const db = openDb();
      const rows = db.query(
        "SELECT id, ident, repo_name, status, mr_iid, platform_hint, plane_workspace AS ws, "
        + "COALESCE(needs_human, 0) AS needs_human, COALESCE(fail_reason, '') AS fail_reason "
        + "FROM work_bindings ORDER BY id DESC LIMIT 20").all();
      console.log(JSON.stringify({ rows }));
      `,
      { QUEUE_DB: dbPath, ARTIFACTS_ROOT: path.join(root, "artifacts") },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    assert.doesNotMatch(res.stderr, /no such table/);
    assert.deepEqual(res.json().rows, []);
    // 守护进程随后首次启动时能在这个库上正常建表与迁移
    const init = runIsolated(
      `
      import { initDb, dbAll } from "./src/db.ts";
      initDb();
      console.log(JSON.stringify({ rows: dbAll("SELECT id FROM work_bindings"), ver: 2 }));
      `,
      { QUEUE_DB: dbPath, ARTIFACTS_ROOT: path.join(root, "artifacts") },
    );
    assert.equal(init.exitCode, 0, init.stderr);
    assert.deepEqual(init.json().rows, []);
  });
});

test("herdr-ctl openDb 与 retry：旧绑定沿用无后缀的原始分支和工作树", () => {
  withTempDir("herdr-ctl-ls-existing-", (root) => {
    const dbPath = path.join(root, "jobs.db");
    const seed = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      initDb();
      const r = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at, fail_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        "wi-1", "p-1", "demo-1", "demo", "/r", "/w/demo-1", "feat/demo-1", "plane-demo-1", "plane-orchestrator", "failed", 100, "repo_not_found",
      );
      console.log(JSON.stringify({ id: Number(r.lastInsertRowid) }));
      `,
      { QUEUE_DB: dbPath, ARTIFACTS_ROOT: path.join(root, "artifacts") },
    );
    assert.equal(seed.exitCode, 0, seed.stderr);

    const inspect = () => runIsolated(
      `
      const { openDb } = await import("./bin/herdr-ctl.ts");
      const db = openDb();
      const rows = db.query("SELECT id, ident, status, branch, worktree_path, hc_session FROM work_bindings ORDER BY id").all();
      const ver = db.query("PRAGMA user_version").get();
      console.log(JSON.stringify({ rows, ver }));
      `,
      { QUEUE_DB: dbPath, ARTIFACTS_ROOT: path.join(root, "artifacts") },
    );
    const res = inspect();
    assert.equal(res.exitCode, 0, res.stderr);
    const data = res.json();
    assert.deepEqual(data.rows, [{
      id: seed.json().id, ident: "demo-1", status: "failed", branch: "feat/demo-1", worktree_path: "/w/demo-1", hc_session: "plane-demo-1",
    }]);
    // 建表是幂等的：已有的 user_version 迁移结果不被 herdr-ctl 回退
    assert.equal(data.ver.user_version, 3);
    const retry = Bun.spawnSync([process.execPath, "--no-env-file", "bin/herdr-ctl.ts", "retry", String(seed.json().id)], {
      cwd: REPO_ROOT,
      env: { HOME: root, PATH: process.env.PATH, QUEUE_DB: dbPath, HC_BIN: path.join(root, "unused-hc") },
    });
    assert.equal(retry.exitCode, 0, retry.stderr.toString());
    const after = inspect();
    assert.equal(after.exitCode, 0, after.stderr);
    assert.deepEqual(after.json().rows, [{ ...data.rows[0], status: "queued" }]);
  });
});
