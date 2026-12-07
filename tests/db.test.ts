import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { Database } from "bun:sqlite";
import { runIsolated, withTempDir } from "./_helpers.ts";

test("db：initDb 建表及 dbRun/dbGet/dbAll 基本读写", () => {
  const res = runIsolated(
    `
    import { initDb, dbRun, dbGet, dbAll, ACTIVE_STATUSES } from "./src/db.ts";
    initDb();
    const r = dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      "wi-1", "p-1", "demo-1", "demo", "/r", "/w", "feat/demo-1", "plane-demo-1", "plane-worker", 100
    );
    const id = Number(r.lastInsertRowid);
    const row = dbGet("SELECT id, ident, status, needs_human FROM work_bindings WHERE id = ?", id);
    const missing = dbGet("SELECT * FROM work_bindings WHERE id = ?", 99999);
    dbRun("INSERT INTO review_notes (binding_id, author, note, created_at) VALUES (?,?,?,?)", id, "alice", "@plane fix", 101);
    const notes = dbAll("SELECT author, note, handled FROM review_notes WHERE binding_id = ?", id);
    console.log(JSON.stringify({ ACTIVE_STATUSES, row, missing, notes }));
    `,
    { QUEUE_DB: ":memory:" },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.deepEqual(d.ACTIVE_STATUSES, ["queued", "working", "publishing", "mr_open"]);
  assert.deepEqual(d.row, { id: 1, ident: "demo-1", status: "queued", needs_human: 0 });
  assert.equal(d.missing, null);
  assert.deepEqual(d.notes, [{ author: "alice", note: "@plane fix", handled: 0 }]);
});

test("db：从旧版表结构（user_version=0 且 status='running'）迁移到 user_version=2", () => {
  withTempDir("herdr-db-mig-", (dir) => {
    const dbPath = path.join(dir, "legacy.db");
    const legacy = new Database(dbPath, { create: true });
    legacy.exec(`
      CREATE TABLE work_bindings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        work_item_id TEXT NOT NULL,
        plane_project_id TEXT NOT NULL,
        ident TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        repo_dir TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        branch TEXT NOT NULL,
        hc_session TEXT NOT NULL,
        template TEXT NOT NULL,
        is_app INTEGER,
        prompt_title TEXT NOT NULL DEFAULT '',
        gitlab_project_id INTEGER,
        mr_iid INTEGER,
        status TEXT NOT NULL DEFAULT 'queued',
        created_at REAL NOT NULL
      );
      INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at)
      VALUES ('wi-old', 'p1', 'old-1', 'old', '/r', '/w', 'feat/old-1', 'plane-old-1', 'plane-worker', 'running', 500);
    `);
    legacy.close();

    const res = runIsolated(
      `
      import { initDb, dbGet } from "./src/db.ts";
      initDb();
      const ver = dbGet("PRAGMA user_version").user_version;
      const row = dbGet("SELECT status, working_started_at, platform_hint, trunk, needs_human FROM work_bindings WHERE work_item_id = 'wi-old'");
      const noteCols = dbGet("SELECT COUNT(*) AS c FROM pragma_table_info('review_notes') WHERE name = 'gitlab_note_id'").c;
      console.log(JSON.stringify({ ver, row, noteCols }));
      `,
      { QUEUE_DB: dbPath },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.ver, 2);
    assert.equal(d.noteCols, 1);
    assert.deepEqual(d.row, {
      status: "working",
      working_started_at: 500,
      platform_hint: "General",
      trunk: "",
      needs_human: 0,
    });
  });
});
