import test from "node:test";
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { ensureSafeProcessEnv, gitSync, REPO_ROOT, withTempDir, writeExecutableScript } from "./_helpers.ts";

ensureSafeProcessEnv();
const { createTables } = await import("../src/db.ts");
const rp = await import("../src/review_protocol.ts");

const reason = "误触发重派";
const batchId = "mrfix-1";
const mockHc = `#!/bin/sh
echo "$1 $2" >> "$HOME/calls"
if { [ "$MODE" = race ] && [ "$1" = ls ]; } || { [ "$MODE" = late ] && [ "$1 $2" = "rm t1" ]; }; then
  "$BUN_BIN" --no-env-file -e 'import {Database} from "bun:sqlite"; new Database(process.env.QUEUE_DB).query("UPDATE work_bindings SET status = ? WHERE id = 1").run("closed")' || exit 1
fi
case "$1" in
  ls)
    if [ -f "$HOME/removed" ]; then echo '{"terminals":[]}'; else echo "$TERMINALS"; fi ;;
  read) echo "记录 $2" ;;
  kill) if [ "$MODE" = fail ] && [ "$2" = t2 ]; then exit 1; fi ;;
  rm) if [ "$2" = t1 ]; then touch "$HOME/removed"; fi ;;
  run) echo '{"address":"t8","first_message":{"sent":true}}' ;;
esac
`;

function fixture(root: string, status: string, batch = false) {
  const queue = path.join(root, "queue.db");
  const db = new Database(queue);
  createTables(db);
  const wt = path.join(root, "wt");
  const dir = rp.bindingArtifactDir(1, path.join(root, "artifacts"));
  const hc = writeExecutableScript(root, "hc", mockHc);
  const mr = batch || status === "mr_open";
  db.query(`INSERT INTO work_bindings
    (id, work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch,
     trunk, hc_session, template, status, created_at, mr_iid, needs_human, fail_reason)
    VALUES (1, 'wi', 'p1', 'demo', 'repo', '/repo', ?, 'feat/demo',
      'main', 'plane-demo', 'plane-orchestrator', ?, 10, ?, ?, ?)`)
    .run(wt, status, mr ? 7 : null, status === "blocked" ? 1 : 0, status === "blocked" ? "原阻塞" : "");
  let sha = "";
  if (status !== "queued") {
    gitSync(["init", "-b", "feat/demo", wt], root);
    gitSync(["commit", "--allow-empty", "-m", "本地提交"], wt);
    sha = gitSync(["rev-parse", "HEAD"], wt);
    const state = rp.initLoopState(dir, { bindingId: 1, ident: "demo", branch: "feat/demo", trunk: "main", worktreePath: wt });
    if (status === "blocked") rp.writeLoopState(dir, { ...state, phase: "blocked", reason: "原阻塞", sha });
    if (batch) {
      db.query("INSERT INTO review_notes (binding_id,author,note,created_at,handled) VALUES (1,'alice','修正',10,1)").run();
      rp.startMrFixBatch(dir, { batchId, noteIds: [1], mode: "reuse", workerTerminalId: "t1" });
    }
  }
  const cli = (args: string[], mode = "") => {
    const terminals = [
      { address: "t1", name: "plane-demo", state: "live", status: "idle" },
      { address: "t2", name: "w-demo-1", parent: "t1", state: "live", status: mode === "busy" ? "working" : "idle", labels: { plane_binding: "1" } },
      { address: "t3", name: "plane-other", state: "live", status: "working" },
    ];
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "bin/herdr-ctl.ts", ...args], {
      cwd: REPO_ROOT, timeout: 5000, stdout: "pipe", stderr: "pipe",
      env: {
        HOME: root, PATH: process.env.PATH, HC_BIN: hc, QUEUE_DB: queue, BUN_BIN: process.execPath,
        HERDR_ENV_FILE: path.join(root, "unused.env"), MODE: mode, TERMINALS: JSON.stringify({ terminals }),
      },
    });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  const stop = (mode = "") => cli(["stop", "1", "--reason", reason], mode);
  const row = () => db.query("SELECT * FROM work_bindings WHERE id=1").get() as any;
  const calls = () => fs.readFileSync(path.join(root, "calls"), "utf8");
  return { db, wt, dir, sha, cli, stop, row, calls };
}

function checkStop(f: ReturnType<typeof fixture>, status: string) {
  const before = f.row().status;
  const result = f.stop();
  assert.equal(result.code, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual([data.binding, data.previous_status, data.status], [1, before, status]);
  assert.equal(f.row().status, status);
  assert.match(result.stderr, /\[manual-stop\]/);
  return data;
}

test("stop queued：直接关闭并保留原因，不接触同名终端", () => {
  withTempDir("stop-queued-", root => {
    const f = fixture(root, "queued");
    try {
      assert.deepEqual(checkStop(f, "closed").terminals, []);
      assert.ok(f.row().fail_reason.includes(reason));
      assert.equal(fs.existsSync(path.join(root, "calls")), false);
    } finally { f.db.close(); }
  });
});

test("stop working：先归档再回收，保留提交、暂存区及未提交改动，可续接", () => {
  withTempDir("stop-working-", root => {
    const f = fixture(root, "working");
    try {
      const file = path.join(f.wt, "pending");
      fs.writeFileSync(file, "已暂存");
      gitSync(["add", "pending"], f.wt);
      fs.writeFileSync(file, "未暂存");
      const lock = path.join(root, "device-locks", "test-device");
      fs.mkdirSync(lock, { recursive: true });
      fs.writeFileSync(path.join(lock, "owner"), "binding=1\nterminal=t2\nstarted_by_me=0\n");
      const data = checkStop(f, "blocked");
      assert.equal(fs.existsSync(lock), false);
      assert.deepEqual(data.terminals.sort(), ["t1", "t2"]);
      assert.deepEqual([data.worktree, data.head], [f.wt, f.sha]);
      assert.deepEqual([f.row().needs_human, f.row().fail_reason], [1, "manual_stop: " + reason]);
      const state = rp.readLoopState(f.dir);
      assert.deepEqual([state?.phase, state?.sha], ["blocked", f.sha]);
      assert.equal(gitSync(["rev-parse", "HEAD"], f.wt), f.sha);
      assert.equal(gitSync(["show", ":pending"], f.wt), "已暂存");
      assert.equal(fs.readFileSync(file, "utf8"), "未暂存");
      for (const id of ["t1", "t2"]) {
        assert.ok(rp.readArchivedLog(f.dir, id)?.includes("记录 " + id));
        assert.ok(f.calls().indexOf("read " + id) < f.calls().indexOf("kill t2"));
      }
      assert.match(f.calls(), /rm t2[\s\S]*kill t1/);
      assert.doesNotMatch(f.calls(), /(kill|rm) t3/);
      assert.equal(f.cli(["resume", "1"]).code, 0);
      assert.equal(f.row().status, "working");
    } finally { f.db.close(); }
  });
});

for (const status of ["working", "mr_open"]) {
  test("stop " + status + "：进行中的评论批次转人工，续接恢复原批次", () => {
    withTempDir("stop-mr-", root => {
      const f = fixture(root, status, true);
      try {
        checkStop(f, "blocked");
        assert.equal(f.row().mr_iid, 7);
        assert.equal(rp.readLoopState(f.dir)?.mr_fix?.status, "needs_human");
        assert.equal(rp.readBatchFile(f.dir, batchId)?.status, "needs_human");
        assert.equal(f.cli(["resume", "1"]).code, 0);
        assert.equal(rp.readBatchFile(f.dir, batchId)?.status, "in_progress");
      } finally { f.db.close(); }
    });
  });
}

test("stop mr_open：无活动批次但 Worker 仍在执行时保留可恢复批次", () => {
  withTempDir("stop-busy-", root => {
    const f = fixture(root, "mr_open");
    try {
      const result = f.cli(["stop", "1"], "busy");
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).status, "blocked");
      assert.equal(f.row().needs_human, 1);
      const batch = rp.readLoopState(f.dir)?.mr_fix;
      assert.equal(batch?.status, "needs_human");
      assert.equal(f.cli(["resume", "1"]).code, 0);
      assert.equal(rp.readBatchFile(f.dir, batch!.batch_id)?.status, "in_progress");
    } finally { f.db.close(); }
  });
});

test("stop blocked 与空闲 mr_open：仅回收会话，保留原状态和原因", () => {
  for (const status of ["blocked", "mr_open"]) {
    withTempDir("stop-idle-", root => {
      const f = fixture(root, status);
      try {
        const before = f.row();
        assert.deepEqual(checkStop(f, status).terminals.sort(), ["t1", "t2"]);
        assert.equal(f.row().fail_reason, before.fail_reason);
        assert.equal(f.row().needs_human, before.needs_human);
      } finally { f.db.close(); }
    });
  }
});

test("stop 拒绝终态，不改绑定或回收会话", () => {
  withTempDir("stop-terminal-", root => {
    const f = fixture(root, "closed");
    try {
      for (const status of ["merged", "closed", "failed", "timeout"]) {
        f.db.query("UPDATE work_bindings SET status=? WHERE id=1").run(status);
        const before = f.row();
        assert.equal(f.cli(["stop", "1"]).code, 1);
        assert.deepEqual(f.row(), before);
      }
      assert.equal(fs.existsSync(path.join(root, "calls")), false);
    } finally { f.db.close(); }
  });
});

test("stop 回收失败或并发关单时不覆写绑定与验收阶段", () => {
  for (const mode of ["fail", "race", "late"]) {
    withTempDir("stop-guard-", root => {
      const f = fixture(root, "working");
      try {
        assert.equal(f.stop(mode).code, 1);
        assert.equal(f.row().status, mode === "fail" ? "working" : "closed");
        assert.equal(f.row().fail_reason, "");
        assert.equal(rp.readLoopState(f.dir)?.phase, "developing");
        if (mode === "fail") assert.doesNotMatch(f.calls(), /kill t1/);
        if (mode === "race") assert.doesNotMatch(f.calls(), /(kill|rm) t/);
        if (mode === "late") assert.match(f.calls(), /rm t1/);
      } finally { f.db.close(); }
    });
  }
});
