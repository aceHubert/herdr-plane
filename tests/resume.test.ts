import test from "node:test";
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { ensureSafeProcessEnv, gitSync, REPO_ROOT, withTempDir, writeExecutableScript } from "./_helpers.ts";

ensureSafeProcessEnv();
const { createTables } = await import("../src/db.ts");
const rp = await import("../src/review_protocol.ts");

function fixture(root: string, mr = false) {
  const queue = path.join(root, "queue.db");
  const db = new Database(queue);
  createTables(db);
  const wt = path.join(root, mr ? "demo-112233" : "wt");
  const branch = mr ? "feat/demo-112233" : "feat/demo";
  const session = mr ? "plane-main-445566" : "plane-demo";
  gitSync(["init", "-b", branch, wt], root);
  gitSync(["commit", "--allow-empty", "-m", "修改"], wt);
  const sha = gitSync(["rev-parse", "HEAD"], wt);
  db.query(`INSERT INTO work_bindings
    (id, work_item_id, plane_project_id, plane_workspace, ident, repo_name, repo_dir, worktree_path, branch,
     trunk, hc_session, template, status, created_at, working_started_at, stalled_seconds, stall_since, mr_iid, needs_human, fail_reason)
    VALUES (1, 'wi', 'pr', 'team-resume', 'demo', 'repo', '/repo', ?, ?, 'main', ?, 'legacy-main',
      'blocked', 10, 20, 6, 25, ?, 1, 'device_busy')`).run(wt, branch, session, mr ? 7 : null);
  const dir = rp.bindingArtifactDir(1, path.join(root, "artifacts"));
  rp.initLoopState(dir, { bindingId: 1, ident: "demo", branch, trunk: "main", worktreePath: wt });
  const batchId = mr ? "mrfix-1" : undefined;
  if (batchId) {
    db.query("INSERT INTO review_notes (binding_id,author,note,created_at,handled) VALUES (1,'alice','修改配色',10,1)").run();
    rp.startMrFixBatch(dir, { batchId, noteIds: [1], mode: "reuse", workerTerminalId: "t1" });
  }
  const reportPath = rp.defaultReportPath(dir, 1, batchId);
  rp.writeReportAtomic(reportPath, {
    bindingId: 1, workItem: "demo", round: 1, commit: sha, reviewer: "t1",
    batchId, verdict: "FAIL", summary: "设备占用", issues: "device_busy",
  });
  rp.recordAcceptance(dir, { round: 1, sha, reportPath, batchId });
  if (batchId) rp.failMrFixBatch(dir, { batchId, reason: "device_busy" });
  else rp.blockDelivery(dir, { sha, reportPath, reason: "device_busy" });
  rp.openIdleWindow(dir, { timeoutSec: 60, workerTerminalId: "t1" });
  const hc = writeExecutableScript(root, "hc", `#!/bin/sh
case "$1" in
  ls) printf '%s\\n' "$TERMINALS" ;;
  send|run)
    printf '%s\\n' "$@" > "$HOME/prompt"
    [ "$FAIL" = "1" ] && exit 1
    echo '{"address":"t5","first_message":{"sent":true}}' ;;
  *) exit 0 ;;
esac
`);
  const run = (live: boolean, fail = false) => Bun.spawnSync(
    [process.execPath, "--no-env-file", "bin/herdr-ctl.ts", "resume", "1", "--note", "可以使用设备"],
    {
      cwd: REPO_ROOT, timeout: 5000, stdout: "pipe", stderr: "pipe",
      env: {
        HOME: root, PATH: process.env.PATH, HC_BIN: hc, QUEUE_DB: queue, ORCHESTRATOR_TEMPLATE: "custom-main",
        TERMINALS: JSON.stringify({ terminals: live ? [{ name: session, address: "t1", state: "live", status: "idle" }] : [] }),
        FAIL: fail ? "1" : "0",
      },
    },
  );
  return { db, run, dir, reportPath, sha, row: () => db.query("SELECT * FROM work_bindings").get() as any };
}

test("resume 仅允许 blocked，续派空闲主控并重置计时，发送失败时保留阻塞记录", () => {
  withTempDir("resume-live-", root => {
    const { db, run, dir, reportPath, sha, row } = fixture(root);
    try {
      assert.equal(run(true, true).exitCode, 1);
      assert.equal(row().status, "blocked");
      assert.equal(row().working_started_at, 20);
      assert.equal(rp.readLoopState(dir)?.phase, "blocked");
      const result = run(true);
      assert.equal(result.exitCode, 0, result.stderr.toString());
      assert.equal(row().status, "working");
      assert.ok(row().working_started_at > 20);
      assert.deepEqual([row().needs_human, row().stall_since, row().stalled_seconds, row().fail_reason], [0, null, 0, ""]);
      const prompt = fs.readFileSync(path.join(root, "prompt"), "utf8");
      assert.match(prompt, /^send\nt1\n/);
      assert.match(prompt, /Plane 工作区: team-resume\b/);
      for (const v of [sha, "device_busy", "可以使用设备", reportPath, "resume.json"]) assert.ok(prompt.includes(v), v);
      assert.equal(rp.readLoopState(dir)?.phase, "developing");
      assert.equal(rp.readLoopState(dir)?.idle_window, null);
      assert.equal(rp.readResumeContext(dir)?.note, "可以使用设备");
      assert.equal(run(true).exitCode, 1);
    } finally { db.close(); }
  });
});

test("resume 使用固定模板重启已回收主控，重开原批次并带上评论和验收记录", () => {
  withTempDir("resume-mr-", root => {
    const { db, run, dir, row } = fixture(root, true);
    try {
      assert.equal(run(false, true).exitCode, 1);
      assert.equal(row().template, "legacy-main");
      assert.equal(rp.readBatchFile(dir, "mrfix-1")?.status, "needs_human");
      const result = run(false);
      assert.equal(result.exitCode, 0, result.stderr.toString());
      const prompt = fs.readFileSync(path.join(root, "prompt"), "utf8");
      assert.match(prompt, /^run\n--bg\n--json\n--name\nplane-main-445566\n--cwd\n.*demo-112233\n--label\nplane_binding=1\nplane-orchestrator\n/);
      assert.equal(row().hc_session, "plane-main-445566");
      assert.equal(row().branch, "feat/demo-112233");
      assert.equal(row().worktree_path, path.join(root, "demo-112233"));
      assert.match(prompt, /Plane 工作区: team-resume\b/);
      assert.match(prompt, /Batch ID: mrfix-1.*修改配色/);
      assert.match(prompt, /accept-mrfix-1-r1\.md/);
      assert.equal(row().status, "working");
      assert.equal(row().template, "plane-orchestrator");
      const batch = rp.readLoopState(dir)?.mr_fix;
      assert.equal(batch?.status, "in_progress");
      assert.equal(batch?.worker_terminal_id, "t5");
      assert.equal(rp.readBatchFile(dir, "mrfix-1")?.worker_terminal_id, "t5");
      assert.equal(batch?.history.length, 1);
      assert.equal(batch?.batch_id, "mrfix-1");
    } finally { db.close(); }
  });
});
