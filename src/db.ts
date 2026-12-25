/** SQLite 队列（bun:sqlite，单进程事件循环内无需加锁）：work_bindings、review_notes 与 notifications。 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { DB_PATH } from "./config";

export const ACTIVE_STATUSES = ["queued", "working", "publishing", "mr_open", "blocked"];

if (DB_PATH !== ":memory:") {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
}

let db: Database;

/**
 * 建表（幂等）：守护进程 initDb() 与 herdr-ctl 的 openDb() 共用，避免两处 schema 漂移。
 * 只建首版结构；旧库补列与 user_version 迁移仍只由 initDb() 执行。
 */
export function createTables(target: Database): void {
  target.exec(`
    CREATE TABLE IF NOT EXISTS work_bindings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_item_id TEXT NOT NULL,
      plane_project_id TEXT NOT NULL,
      plane_workspace TEXT NOT NULL DEFAULT '',
      ident TEXT NOT NULL,
      repo_name TEXT NOT NULL,
      repo_dir TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      branch TEXT NOT NULL,
      hc_session TEXT NOT NULL,
      template TEXT NOT NULL,
      is_app INTEGER,
      platform_hint TEXT NOT NULL DEFAULT 'General',
      prompt_title TEXT NOT NULL DEFAULT '',
      gitlab_project_id INTEGER,
      mr_iid INTEGER,
      status TEXT NOT NULL DEFAULT 'queued',
      started_at REAL,
      created_at REAL NOT NULL,
      trunk TEXT NOT NULL DEFAULT '',
      review_round INTEGER NOT NULL DEFAULT 0,
      review_error_count INTEGER NOT NULL DEFAULT 0,
      verdict_path TEXT NOT NULL DEFAULT '',
      fail_reason TEXT NOT NULL DEFAULT '',
      needs_human INTEGER NOT NULL DEFAULT 0,
      mr_url TEXT NOT NULL DEFAULT '',
      pushed_at REAL,
      working_started_at REAL,
      stalled_seconds REAL NOT NULL DEFAULT 0,
      stall_since REAL
    )`);
  target.exec(`
    CREATE TABLE IF NOT EXISTS review_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      binding_id INTEGER NOT NULL,
      author TEXT NOT NULL,
      file_loc TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL,
      note_url TEXT NOT NULL DEFAULT '',
      created_at REAL NOT NULL,
      handled INTEGER NOT NULL DEFAULT 0,
      gitlab_note_id INTEGER
    )`);

  // 通知去重与结果（src/mr-notify.ts）：同一去重键在同一渠道只领取一次。
  target.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      binding_id INTEGER NOT NULL,
      event TEXT NOT NULL,
      dedup_key TEXT NOT NULL,
      channel TEXT NOT NULL,
      status TEXT NOT NULL,
      code TEXT NOT NULL DEFAULT '',
      created_at REAL NOT NULL,
      finished_at REAL,
      UNIQUE (dedup_key, channel)
    )`);
}

export function initDb(): void {
  db = new Database(DB_PATH, { create: true });
  db.exec("PRAGMA journal_mode=WAL");
  createTables(db);

  const ver = (db.query("PRAGMA user_version").get() as any)?.user_version ?? 0;
  if (ver < 1) {
    // 旧版本迁移：已存在则忽略报错
    for (const alter of [
      "ALTER TABLE work_bindings ADD COLUMN started_at REAL",
      "ALTER TABLE work_bindings ADD COLUMN platform_hint TEXT NOT NULL DEFAULT 'General'",
      "ALTER TABLE work_bindings ADD COLUMN plane_workspace TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE work_bindings ADD COLUMN trunk TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE work_bindings ADD COLUMN review_round INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE work_bindings ADD COLUMN review_error_count INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE work_bindings ADD COLUMN verdict_path TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE work_bindings ADD COLUMN fail_reason TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE work_bindings ADD COLUMN needs_human INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE work_bindings ADD COLUMN mr_url TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE work_bindings ADD COLUMN pushed_at REAL",
      "ALTER TABLE work_bindings ADD COLUMN working_started_at REAL",
    ]) {
      try { db.exec(alter); } catch { /* 列已存在 */ }
    }
    db.exec(`
      UPDATE work_bindings
      SET status = 'working',
          working_started_at = COALESCE(working_started_at, started_at, created_at)
      WHERE status = 'running'
    `);
    db.exec("PRAGMA user_version = 1");
  }
  if (ver < 2) {
    try { db.exec("ALTER TABLE review_notes ADD COLUMN gitlab_note_id INTEGER"); } catch { /* 列已存在 */ }
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_review_notes_gitlab_note_id "
      + "ON review_notes(gitlab_note_id) WHERE gitlab_note_id IS NOT NULL",
    );
    db.exec("PRAGMA user_version = 2");
  }
  if (ver < 3) {
    try {
      db.exec("ALTER TABLE work_bindings ADD COLUMN stalled_seconds REAL NOT NULL DEFAULT 0");
      db.exec("ALTER TABLE work_bindings ADD COLUMN stall_since REAL");
    } catch { /* 列已存在 */ }
    db.exec("PRAGMA user_version = 3");
  }
}

/** 需要跨表事务时，复用调度器当前连接，包含测试的内存队列。 */
export function queueDb(): Database {
  return db;
}

export function dbGet(sql: string, ...args: unknown[]): any | null {
  return db.query(sql).get(...(args as any)) ?? null;
}
export function dbAll(sql: string, ...args: unknown[]): any[] {
  return (db.query(sql).all(...(args as any)) ?? []) as any[];
}
export function dbRun(sql: string, ...args: unknown[]): any {
  return db.query(sql).run(...(args as any));
}
