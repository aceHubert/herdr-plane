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

test("blocked 跳过工作区清理，整树回收仅删除同绑定设备锁", () => {
  withTempDir("herdr-device-locks-", root => {
    const locks = path.join(root, "device-locks");
    const lock = (name: string, owner?: string) => {
      const dir = path.join(locks, name);
      fs.mkdirSync(dir, { recursive: true });
      if (owner) fs.writeFileSync(path.join(dir, "owner"), owner);
    };
    lock("ios-a", "binding=3\nterminal=t2\nstarted_by_me=0\n");
    lock("android-b", "terminal=t2\r\nbinding=3\r\nstarted_by_me=1\r\n");
    lock("ios-other", "binding=30\nterminal=t3\nstarted_by_me=0\n");
    lock("incomplete");
    lock("ambiguous", "binding=3\nbinding=30\n");
    lock("symlink-owner");
    fs.symlinkSync(path.join(locks, "ios-a", "owner"), path.join(locks, "symlink-owner", "owner"));
    const res = runIsolated(`
      import fs from "node:fs";
      import { cleanupBindingWorkspace, cleanupBindingTerminals } from "./src/cleanup.ts";
      const row = { id: 3, ident: "demo-3", hc_session: "plane-demo-3", status: "blocked" };
      const cleaned = cleanupBindingWorkspace(row);
      const before = fs.readdirSync(process.env.LOCK_DIR).length;
      const result = cleanupBindingTerminals(row, []);
      console.log(JSON.stringify({ cleaned, before, ok: result.ok }));
    `, { QUEUE_DB: path.join(root, "jobs.db"), LOCK_DIR: locks });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.deepEqual(res.json(), { cleaned: false, before: 6, ok: true });
    assert.deepEqual(fs.readdirSync(locks).sort(), ["ambiguous", "incomplete", "ios-other", "symlink-owner"]);
  });
});

test("独立审核回收识别新旧前缀，跳过 Worker、无标签和其他绑定的终端", () => {
  withTempDir("herdr-review-prefix-", root => {
    const hc = writeExecutableScript(root, "hc", "#!/bin/sh\nexit 0\n");
    const res = runIsolated(`
      import { cleanupAutoReviewTerminals } from "./src/cleanup.ts";
      const labels = { plane_binding: "33" };
      const result = cleanupAutoReviewTerminals({ id: 33 }, [
        { address: "t1", name: "mr-verify-111111", state: "live", labels },
        { address: "t2", name: "mrv-222222", state: "finished", labels },
        { address: "t3", name: "w-verify-333333", state: "live", labels },
        { address: "t4", name: "mr-verify-444444", state: "live", labels: { plane_binding: "34" } },
        { address: "t5", name: "mrv-555555", state: "finished" },
        { address: "t6", name: "w-mr-verify-666666", state: "live", labels },
      ]);
      console.log(JSON.stringify(result));
    `, { HC_BIN: hc, QUEUE_DB: ":memory:" });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.json().ok, true);
    assert.deepEqual(res.json().removed.sort(), ["t1", "t2"]);
  });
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
        worktreePath: "",
      });
      st.worker_terminal_id = "t1";
      st.phase = "blocked";
      st.sha = "abcdef1";
      st.reason = "device_busy";
      row.status = "blocked";
      await Bun.write(dir + "/accept-r1.md", "未通过");
      st.auto_review = {
        status: "running", ready_at: 100, head_sha: "abc1234", round: 1,
        reviewer_terminal_id: "t_mrv", reviewed_shas: [], history: [],
      };
      writeLoopState(dir, st);

      // 1. terminals=null 时失败且不强删
      const lsFail = cleanupBindingTerminals(row, null);

      // 2. 构造主树、已脱离的 Worker、归属其他绑定的干扰节点
      const terminals = [
        { address: "t1", name: "plane-demo-33", parent: null, state: "live", status: "idle" },
        { address: "t2", name: "child-1", parent: "t1", state: "finished", status: null },
        { address: "t_detached", name: "w-demo-33-1", parent: "dead-parent", state: "finished", labels: { plane_binding: "33" } },
        { address: "t_mrv", name: "mrv-demo-33", parent: null, state: "live", status: "working", labels: { plane_binding: "33" } },
        { address: "t_other", name: "w-write-3fa9c1", parent: "t1", state: "live", status: "working", labels: { plane_binding: "330" } },
        { address: "t_keep", name: "keep-child", parent: "t1", state: "live", status: "idle" },
      ];

      const archived = archiveBindingSessionLogs(row, terminals);
      const mainOnly = cleanupBindingTerminals(row, terminals, { includeAutoReview: false });
      const rmRes = cleanupBindingTerminals(row, terminals, { excludeIds: new Set(["t_keep"]) });
      const snap = saveBindingResumeSnapshot(row, { reason: "mr_merged", recycledAt: 2000, terminals });
      const readBack = readResumeContext(dir);

      console.log(JSON.stringify({
        lsFail,
        archivedCount: archived.length,
        mainOnly,
        hasT1Log: Boolean(readArchivedLog(dir, "t1")),
        rmRes,
        snapMrIid: snap.mr_iid,
        readBackReason: readBack?.recycle_reason,
        blocked: readBack?.blocked_reason,
        localSha: readBack?.last_commit_sha,
        reports: readBack?.report_paths,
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
    assert.ok(d.mainOnly.removed.includes("t_detached"));
    assert.equal(d.mainOnly.removed.includes("t_mrv"), false);
    assert.equal(d.mainOnly.removed.includes("t_other"), false);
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
    assert.equal(d.blocked, "device_busy");
    assert.equal(d.localSha, "abcdef1");
    assert.match(d.reports[0], /accept-r1\.md$/);
  });
});
