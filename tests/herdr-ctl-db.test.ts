import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runIsolated, withTempDir } from "./_helpers.ts";

test("herdr-ctl ls：守护进程首次启动前（空库）正常输出表头，不报 no such table", () => {
  withTempDir("herdr-ctl-ls-empty-", (root) => {
    const dbPath = path.join(root, "jobs.db");
    const res = runIsolated(
      `
      import { Database } from "bun:sqlite";
      const { openDb } = await import("./bin/herdr-ctl.ts");
      const db = openDb();
      const rows = db.query(
        "SELECT id, ident, repo_name, status, mr_iid, is_app, plane_workspace AS ws, "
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

test("herdr-ctl openDb：不改动已有库里的数据", () => {
  withTempDir("herdr-ctl-ls-existing-", (root) => {
    const dbPath = path.join(root, "jobs.db");
    const seed = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      initDb();
      const r = dbRun(
        "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        "wi-1", "p-1", "demo-1", "demo", "/r", "/w", "feat/demo-1", "plane-demo-1", "plane-worker", "queued", 100,
      );
      console.log(JSON.stringify({ id: Number(r.lastInsertRowid) }));
      `,
      { QUEUE_DB: dbPath, ARTIFACTS_ROOT: path.join(root, "artifacts") },
    );
    assert.equal(seed.exitCode, 0, seed.stderr);

    const res = runIsolated(
      `
      const { openDb } = await import("./bin/herdr-ctl.ts");
      const db = openDb();
      const rows = db.query("SELECT id, ident, status FROM work_bindings ORDER BY id").all();
      const ver = db.query("PRAGMA user_version").get();
      console.log(JSON.stringify({ rows, ver }));
      `,
      { QUEUE_DB: dbPath, ARTIFACTS_ROOT: path.join(root, "artifacts") },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const data = res.json();
    assert.deepEqual(data.rows, [{ id: seed.json().id, ident: "demo-1", status: "queued" }]);
    // 建表是幂等的：已有的 user_version 迁移结果不被 herdr-ctl 回退
    assert.equal(data.ver.user_version, 2);
  });
});
