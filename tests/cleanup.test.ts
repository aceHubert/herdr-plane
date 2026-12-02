import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ensureSafeProcessEnv, runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

ensureSafeProcessEnv();
const { cleanupTmpArtifacts } = await import("../src/cleanup.ts");

test("cleanupTmpArtifacts：仅删除匹配当前 ident 的临时产物，不影响其他文件", () => {
  const unique = `ut-${process.pid}-${Date.now()}`;
  const targets = [
    `/tmp/round-${unique}-1.done`,
    `/tmp/blocked-${unique}.md`,
    `/tmp/acceptance-${unique}-1.md`,
  ];
  const keep = `/tmp/keep-${unique}.md`;
  try {
    for (const f of [...targets, keep]) fs.writeFileSync(f, "tmp", "utf8");
    cleanupTmpArtifacts("");
    assert.ok(fs.existsSync(targets[0]));

    cleanupTmpArtifacts(unique);
    for (const f of targets) assert.equal(fs.existsSync(f), false, `${f} 应被删除`);
    assert.equal(fs.existsSync(keep), true, "无关文件不得被删除");
  } finally {
    for (const f of [...targets, keep]) {
      try { fs.unlinkSync(f); } catch { /* 忽略 */ }
    }
  }
});

test("cleanupBindingTerminals、archiveBindingSessionLogs 与 saveBindingResumeSnapshot（隔离环境 + mock hc）", () => {
  withTempDir("herdr-cleanup-", (root) => {
    const callsLog = path.join(root, "hc.log");
    const mockHc = writeExecutableScript(
      root,
      "mock-hc",
      `#!/bin/sh
echo "$@" >> "${callsLog}"
case "$1" in
  read) echo "log-of-$2"; exit 0 ;;
  kill|rm) exit 0 ;;
  ls) exit 1 ;;
esac
exit 0
`,
    );

    const res = runIsolated(
      `
      import {
        archiveBindingSessionLogs,
        cleanupBindingTerminals,
        saveBindingResumeSnapshot,
      } from "./src/cleanup.ts";
      import {
        bindingArtifactDir,
        initLoopState,
        readArchivedLog,
        readResumeContext,
        writeLoopState,
      } from "./src/review_protocol.ts";

      const row = {
        id: 33,
        ident: "demo-33",
        hc_session: "plane-demo-33",
        branch: "feat/demo-33",
        trunk: "main",
        worktree_path: "/nonexistent/wt",
        mr_iid: 5,
        mr_url: "https://gl/mr/5",
        needs_human: 0,
      };
      const dir = bindingArtifactDir(row.id);
      const st = initLoopState(dir, {
        bindingId: 33, ident: "demo-33", trunk: "main", branch: "feat/demo-33",
        worktreePath: "", reviewTemplate: "review-worker", maxRounds: 3, maxErrors: 2, reviewTimeoutSec: 300,
      });
      st.worker_terminal_id = "t1";
      st.reviewer_terminal_id = "t_detached";
      st.auto_review = {
        status: "running", ready_at: 100, head_sha: "abc1234", round: 1,
        reviewer_terminal_id: "t_mrv", reviewed_shas: [], history: [],
      };
      writeLoopState(dir, st);

      // 1. terminals=null 时失败且不强删
      const lsFail = cleanupBindingTerminals(row, null);

      // 2. 构造主树(t1->t2)、脱离但无他父的 reviewer(t_detached)、以及归属其他活父节点(t_other)的干扰节点
      const terminals = [
        { address: "t1", name: "plane-demo-33", parent: null, state: "live", status: "idle" },
        { address: "t2", name: "child-1", parent: "t1", state: "finished", status: null },
        { address: "t_detached", name: "acc-demo-33", parent: "dead-parent", state: "finished", status: null },
        { address: "t_mrv", name: "mrv-demo-33", parent: null, state: "live", status: "working" },
        { address: "t_other", name: "other-worker", parent: null, state: "live", status: "working" },
        { address: "t_keep", name: "keep-child", parent: "t1", state: "live", status: "idle" },
      ];

      const archived = archiveBindingSessionLogs(row, terminals);
      const rmRes = cleanupBindingTerminals(row, terminals, { excludeIds: new Set(["t_keep"]) });
      const snap = saveBindingResumeSnapshot(row, { reason: "mr_merged", recycledAt: 2000, terminals });
      const readBack = readResumeContext(dir);

      console.log(JSON.stringify({
        lsFail,
        archivedCount: archived.length,
        hasT1Log: Boolean(readArchivedLog(dir, "t1")),
        rmRes,
        snapMrIid: snap.mr_iid,
        readBackReason: readBack?.recycle_reason,
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.lsFail.ok, false);
    assert.equal(d.lsFail.failed[0].step, "ls");
    assert.ok(d.archivedCount >= 3);
    assert.equal(d.hasT1Log, true);
    assert.equal(d.rmRes.ok, true);
    assert.ok(d.rmRes.removed.includes("t2"));
    assert.ok(d.rmRes.removed.includes("t1"));
    assert.ok(d.rmRes.removed.includes("t_detached"));
    assert.ok(d.rmRes.removed.includes("t_mrv"));
    assert.equal(d.rmRes.removed.includes("t_keep"), false);
    assert.equal(d.rmRes.removed.includes("t_other"), false);
    assert.equal(d.snapMrIid, 5);
    assert.equal(d.readBackReason, "mr_merged");
  });
});
