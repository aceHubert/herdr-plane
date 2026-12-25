import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ensureSafeProcessEnv, gitSync, withTempDir } from "./_helpers.ts";

ensureSafeProcessEnv();
const rp = await import("../src/review_protocol.ts");

function initState(dir: string, overrides: Record<string, any> = {}) {
  return rp.initLoopState(dir, {
    bindingId: 101,
    ident: "demo-1",
    trunk: "main",
    branch: "feat/demo-1",
    worktreePath: path.join(dir, "wt"),
    ...overrides,
  });
}

function setupTempGitPair(root: string, branch = "feat/demo-1") {
  const origin = path.join(root, "origin.git");
  const wt = path.join(root, "wt");
  fs.mkdirSync(origin, { recursive: true });
  gitSync(["init", "--bare", "-b", "main"], origin);
  gitSync(["clone", origin, wt], root);
  fs.writeFileSync(path.join(wt, "README.md"), "init\n", "utf8");
  gitSync(["add", "README.md"], wt);
  gitSync(["commit", "-m", "init"], wt);
  gitSync(["push", "-u", "origin", "main"], wt);
  gitSync(["checkout", "-b", branch], wt);
  return { origin, wt };
}

function writeAcceptance(dir: string, sha: string, round = 1, verdict: "PASS" | "FAIL" = "PASS", batchId?: string) {
  const reportPath = rp.defaultReportPath(dir, round, batchId);
  rp.writeReportAtomic(reportPath, {
    bindingId: 101, workItem: "demo-1", round, batchId, commit: sha, reviewer: "t1",
    verdict, summary: "测试结论", issues: verdict === "PASS" ? "无" : "设备不可用",
  });
  return { sha, round, reportPath, batchId };
}

test("路径构造与黑名单路径过滤", () => {
  assert.equal(rp.bindingArtifactDir(7, "/tmp/root"), "/tmp/root/binding-7");
  assert.equal(rp.stateFilePath("/tmp/d"), "/tmp/d/state.json");
  assert.equal(rp.defaultReportPath("/tmp/d", 1), "/tmp/d/accept-r1.md");
  assert.equal(rp.defaultReportPath("/tmp/d", 1, "b/1:x"), "/tmp/d/accept-b_1_x-r1.md");
  assert.equal(rp.batchFilePath("/tmp/d", "m/1"), "/tmp/d/batch-m_1.json");
  assert.equal(rp.resumeContextFilePath("/tmp/d"), "/tmp/d/resume.json");

  const blacklisted = rp.findBlacklistedPaths([
    "src/app.ts",
    "dist/bundle.js",
    "sub/node_modules/a/index.js",
    "ios/build/DerivedData/foo",
    "debug.LOG",
    "scratch.tmp",
    ".env",
    ".env.local",
    "app/.env.production",
    ".env.example",
    ".env.sample",
    ".env.template",
    "   ",
  ]);
  assert.deepEqual(blacklisted, [
    "dist/bundle.js",
    "sub/node_modules/a/index.js",
    "ios/build/DerivedData/foo",
    "debug.LOG",
    "scratch.tmp",
    ".env",
    ".env.local",
    "app/.env.production",
  ]);
});

test("parseStage2Report 与 writeReportAtomic：正常往返、列表格式与各类缺失错误", () => {
  withTempDir("herdr-report-", (dir) => {
    const file = path.join(dir, "report.md");
    rp.writeReportAtomic(file, {
      bindingId: 42,
      batchId: "mrfix-42-1",
      workItem: "DEMO-42",
      round: 2,
      commit: "abcdef123456",
      reviewer: "t9",
      verdict: "PASS",
      summary: "所有检查通过",
      issues: "",
    });
    const parsed = rp.parseStage2Report(fs.readFileSync(file, "utf8"));
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.bindingId, 42);
      assert.equal(parsed.batchId, "mrfix-42-1");
      assert.equal(parsed.workItem, "DEMO-42");
      assert.equal(parsed.round, 2);
      assert.equal("attempt" in parsed, false);
      assert.equal(parsed.commit, "abcdef123456");
      assert.equal(parsed.reviewer, "t9");
      assert.equal(parsed.verdict, "pass");
      assert.equal(parsed.summary, "所有检查通过");
      assert.equal(parsed.issues, "无");
    }

    // 兼容列表前缀、大小写不敏感标题与 CRLF
    const bullet = [
      "## meta",
      "- Round: 1",
      "- Binding: 42",
      "- WorkItem: DEMO-42",
      "- Commit: 1234567",
      "- Reviewer: t4",
      "## verdict",
      "fail",
      "## summary",
      "有问题",
      "## issues",
      "1. 缺测试",
    ].join("\r\n");
    const parsed2 = rp.parseStage2Report(bullet);
    assert.equal(parsed2.ok, true);
    if (parsed2.ok) {
      assert.equal(parsed2.verdict, "fail");
      assert.equal(parsed2.round, 1);
      assert.equal(parsed2.issues, "1. 缺测试");
    }

    for (const field of ["Binding", "WorkItem", "Round", "Commit", "Reviewer"]) {
      const incomplete = bullet.split("\r\n").filter(line => !line.includes(field)).join("\r\n");
      assert.equal(rp.parseStage2Report(incomplete).ok, false, field);
    }
    assert.equal(rp.parseStage2Report(bullet.replace("1234567", "short")).ok, false);
    assert.equal(rp.parseStage2Report(bullet.replace("fail", "未知")).ok, false);
    assert.equal(rp.parseStage2Report(bullet.replace("fail", "PASS\nFAIL")).ok, false);
  });
});

test("状态初始化、空闲窗口、归档日志与续接快照", () => {
  withTempDir("herdr-state-", (dir) => {
    assert.equal(rp.readLoopState(dir), null);

    const ensured = rp.ensureLoopStateForBinding(dir, {
      id: 8,
      ident: "proj-8",
      trunk: "main",
      branch: "feat/proj-8",
      worktree_path: "/tmp/wt",
      hc_session: "plane-proj-8",
      mr_iid: 12,
    });
    assert.equal(ensured.phase, "delivered");
    assert.equal(ensured.worker_terminal_id, "plane-proj-8");
    // 再次 ensure 返回已存在状态不覆盖
    assert.equal(rp.ensureLoopStateForBinding(dir, {
      id: 99, ident: "other", branch: "x", worktree_path: "/x",
    }).binding_id, 8);

    // openIdleWindow preserveExisting=true 保留 deadline_at
    rp.openIdleWindow(dir, { timeoutSec: 600, workerTerminalId: "t1", now: 1000, preserveExisting: false });
    const kept = rp.openIdleWindow(dir, { timeoutSec: 120, workerTerminalId: "t2", now: 1200, preserveExisting: true });
    assert.equal(kept.idle_window?.deadline_at, 1600);
    assert.equal(kept.idle_window?.worker_terminal_id, "t2");
    assert.equal(kept.worker_terminal_id, "t2");

    // markIdleRecycled 清空存活终端 ID
    const recycled = rp.markIdleRecycled(dir, { reason: "idle_timeout", now: 1700 });
    assert.equal(recycled?.idle_window?.recycled_at, 1700);
    assert.equal(recycled?.worker_terminal_id, "");

    // resumeContext 读写及独立文件缺失时回退 state.json
    const ctx = {
      binding_id: 8,
      ident: "proj-8",
      mr_iid: 12,
      mr_url: "https://gl/mr/12",
      branch: "feat/proj-8",
      trunk: "main",
      worktree_path: "/tmp/wt",
      last_commit_sha: "aaaa111",
      needs_human: false,
      report_paths: [],
      archived_log_paths: [],
      last_summary: "ok",
      updated_at: 1700,
    };
    rp.saveResumeContext(dir, ctx);
    assert.deepEqual(rp.readResumeContext(dir)?.last_commit_sha, "aaaa111");
    fs.unlinkSync(rp.resumeContextFilePath(dir));
    assert.deepEqual(rp.readResumeContext(dir)?.last_commit_sha, "aaaa111");

    // 归档日志与 listBindingArtifacts
    const logPath = rp.archiveTerminalLog(dir, "t1/sub", "line1\nline2", { address: "t1", state: "finished" });
    assert.ok(fs.existsSync(logPath));
    const logText = rp.readArchivedLog(dir, "t1/sub");
    assert.match(logText ?? "", /line1\nline2/);
    assert.equal(rp.readArchivedLog(dir, "nonexistent"), null);

    const artifacts = rp.listBindingArtifacts(dir);
    assert.equal(artifacts.state?.binding_id, 8);
    assert.equal(artifacts.archivedLogs.length, 1);
    assert.equal(artifacts.archivedLogs[0].key, "t1_sub");
  });
});

test("resolveTrustedBaseline：按 last_passed_sha > delivery > history 优先级提取基线", () => {
  withTempDir("herdr-base-", (dir) => {
    const st = initState(dir);
    assert.deepEqual(rp.resolveTrustedBaseline(st), { sha: "", reportPath: "" });

    st.history.push(
      { round: 1, reviewer: "t1", sha: "1111111", verdict: "pass", summary: "ok", report_path: "/r1.md", handled_at: 1 },
      { round: 2, reviewer: "t1", sha: "2222222", verdict: "fail", summary: "no", report_path: "/r2.md", handled_at: 2 },
    );
    assert.deepEqual(rp.resolveTrustedBaseline(st), { sha: "1111111", reportPath: "/r1.md" });

    st.delivery = { sha: "3333333", verdict: "pass", round: 2, report_path: "/d.md", prepared_at: 3 };
    assert.deepEqual(rp.resolveTrustedBaseline(st), { sha: "3333333", reportPath: "/d.md" });

    st.last_passed_sha = "4444444";
    st.last_passed_report_path = "/lp.md";
    assert.deepEqual(rp.resolveTrustedBaseline(st), { sha: "4444444", reportPath: "/lp.md" });
  });
});

test("record-acceptance 校验工单、批次、轮次、提交和真实 HEAD，报告入档可查", () => {
  withTempDir("herdr-accept-", root => {
    const dir = path.join(root, "artifacts");
    const { wt } = setupTempGitPair(root);
    const sha = gitSync(["rev-parse", "HEAD"], wt);
    initState(dir, { worktreePath: wt });
    const args = writeAcceptance(dir, sha);
    const original = fs.readFileSync(args.reportPath, "utf8");
    const invalid = [
      ["Binding: 101", "Binding: 102", /Binding/],
      ["WorkItem: demo-1", "WorkItem: other", /WorkItem/],
      ["Round: 1", "Round: 3", /Round/],
      ["Round: 1", "Batch: test\nRound: 1", /Batch/],
      [sha, "a".repeat(40), /Commit/],
      ["Reviewer: t1", "Reviewer:", /Reviewer/],
    ] as const;
    for (const [from, to, expected] of invalid) {
      fs.writeFileSync(args.reportPath, original.replace(from, to));
      assert.throws(() => rp.recordAcceptance(dir, args), expected);
    }
    const wrong = writeAcceptance(dir, "a".repeat(40));
    assert.throws(() => rp.recordAcceptance(dir, wrong), /HEAD/);
    assert.equal(rp.readLoopState(dir)?.history.length, 0);

    const fail = writeAcceptance(dir, sha, 1, "FAIL");
    assert.equal(rp.recordAcceptance(dir, fail).last_passed_sha, "");
    assert.equal(rp.recordAcceptance(dir, fail).history.length, 1);
    const pass = writeAcceptance(dir, sha, 2);
    const st = rp.recordAcceptance(dir, pass);
    assert.equal(st.round, 2);
    assert.equal(st.history.at(-1)?.reviewer, "t1");
    assert.equal(st.last_passed_sha, sha);
    assert.equal(st.last_passed_report_path, pass.reportPath);
    assert.throws(() => rp.recordAcceptance(dir, fail), /过期/);
    const artifacts = rp.listBindingArtifacts(dir);
    assert.deepEqual(artifacts.reports.map(r => r.name), ["accept-r1.md", "accept-r2.md"]);
    assert.equal(artifacts.reports[1].parsed.ok, true);
    assert.equal(rp.inspectRecovery(dir).action, "prepare_delivery");
  });
});

test("block 拒绝脏工作区与错误 SHA，空闲回收后仍可续接或人工绑定 MR", () => {
  withTempDir("herdr-block-", root => {
    const dir = path.join(root, "artifacts");
    const { wt } = setupTempGitPair(root);
    initState(dir, { worktreePath: wt });
    assert.deepEqual(rp.inspectRecovery(path.join(root, "empty")), { action: "develop" });
    const inspection = rp.inspectRecovery(dir, wt, [
      { address: "t1", state: "live", labels: { plane_binding: "102", orch: "other" } },
      { address: "t2", state: "live", status: "working",
        labels: { plane_binding: "101", orch: "w-demo-1-1", orch_access: "write" } },
    ]);
    assert.equal(inspection.action, "check_workers");
    assert.ok("workers" in inspection);
    assert.deepEqual(inspection.workers, [
      { address: "t2", job: "w-demo-1-1", access: "write", rev: 1, rev_source: "initial", state: "live", status: "working" },
    ]);

    const sha = gitSync(["rev-parse", "HEAD"], wt);
    const args = { ...writeAcceptance(dir, sha, 1, "FAIL"), reason: "device_busy" };
    rp.recordAcceptance(dir, args);
    assert.equal(rp.inspectRecovery(dir).action, "continue_fix");
    assert.throws(() => rp.blockDelivery(dir, { ...args, sha: "a".repeat(40) }), /HEAD/);
    fs.writeFileSync(path.join(wt, "README.md"), "dirty");
    assert.throws(() => rp.blockDelivery(dir, args), /不干净/);
    gitSync(["restore", "README.md"], wt);
    const blocked = rp.blockDelivery(dir, args);
    assert.equal(blocked.phase, "blocked");
    assert.equal(blocked.reason, args.reason);
    assert.equal(blocked.sha, sha);
    assert.equal(blocked.report, args.reportPath);
    assert.equal(rp.inspectRecovery(dir).action, "blocked");
    assert.equal(rp.openIdleWindow(dir, { timeoutSec: 30, workerTerminalId: "t1" }).phase, "blocked");
    assert.equal(rp.markIdleRecycled(dir, { reason: "idle" })?.phase, "blocked");
    const resumed = rp.resumeBlocked(dir, "t4");
    assert.equal(resumed.phase, "developing");
    assert.equal(resumed.worker_terminal_id, "t4");
    assert.equal(resumed.idle_window, null);
    assert.equal(resumed.reason, undefined);
    assert.equal(resumed.history.length, 1);
    assert.throws(() => rp.resumeBlocked(dir, "t4"), /没有受阻/);
    rp.blockDelivery(dir, args);
    const manual = rp.openIdleWindow(dir, { timeoutSec: 60, workerTerminalId: "t4", delivered: true });
    assert.equal(manual.phase, "delivered");
    assert.equal(manual.reason, undefined);
  });
});

test("批次独立登记，拒绝错批次，失败后保留可信基线并重开原批次", () => {
  withTempDir("herdr-batch-", root => {
    const dir = path.join(root, "artifacts");
    const { wt } = setupTempGitPair(root);
    gitSync(["commit", "--allow-empty", "-m", "首次交付"], wt);
    const first = gitSync(["rev-parse", "HEAD"], wt);
    initState(dir, { worktreePath: wt });
    const acceptance = writeAcceptance(dir, first);
    rp.recordAcceptance(dir, acceptance);
    assert.throws(() => rp.recordDeliveredMr(dir, { mrIid: 55, mrUrl: "https://gl/mr/55" }), /prepare-delivery/);
    assert.ok(rp.prepareDelivery(dir, acceptance).ok);
    rp.recordDeliveredMr(dir, { mrIid: 55, mrUrl: "https://gl/mr/55" });
    const params = { batchId: "ok", noteIds: [7], mode: "reuse" as const, workerTerminalId: "t1" };
    rp.prepareMrFixBatch(dir, { ...params, batchId: "abort" });
    rp.abortPreparedMrFixBatch(dir, "abort");
    assert.equal(rp.readBatchFile(dir, "abort")?.status, "aborted");
    assert.equal(rp.readLoopState(dir)?.mr_fix, null);
    rp.startMrFixBatch(dir, params);
    assert.equal(rp.finishMrFixBatch(dir, { commitSha: first }).ok, false);
    assert.equal(rp.finishMrFixBatch(dir, { commitSha: first, reusedPass: true }).ok, true);

    gitSync(["commit", "--allow-empty", "-m", "返修"], wt);
    const sha = gitSync(["rev-parse", "HEAD"], wt);
    const batchId = "fix";
    rp.startMrFixBatch(dir, { ...params, batchId });
    const wrong = writeAcceptance(dir, sha, 1, "FAIL", "other");
    assert.throws(() => rp.recordAcceptance(dir, wrong), /活动批次/);
    const args = writeAcceptance(dir, sha, 1, "FAIL", batchId);
    assert.throws(() => rp.recordAcceptance(dir, { ...args, batchId: undefined }), /--batch/);
    const failure = rp.recordAcceptance(dir, args);
    assert.equal(failure.history.length, 1);
    assert.equal(failure.mr_fix?.history[0].verdict, "fail");
    assert.equal(failure.last_passed_sha, first);
    assert.equal(rp.finishMrFixBatch(dir, { batchId, commitSha: sha }).ok, false);
    assert.equal(rp.failMrFixBatch(dir, { batchId, reason: "设备不可用" }).ok, true);
    assert.equal(rp.inspectRecovery(dir).action, "blocked");
    const resumed = rp.resumeBlocked(dir, "t3");
    assert.equal(resumed.mr_fix?.status, "in_progress");
    assert.equal(resumed.mr_fix?.baseline_sha, first);
    assert.equal(resumed.mr_fix?.round, 1);
    assert.equal(rp.readBatchFile(dir, batchId)?.worker_terminal_id, "t3");
    const pass = writeAcceptance(dir, sha, 2, "PASS", batchId);
    assert.equal(rp.recordAcceptance(dir, pass).last_passed_sha, sha);
    assert.equal(rp.inspectRecovery(dir).action, "push_and_finish_mr_fix");
    assert.equal(rp.finishMrFixBatch(dir, { batchId, commitSha: sha }).ok, true);
    assert.equal(rp.finishMrFixBatch(dir, { batchId, commitSha: sha }).ok, false);
    assert.equal(rp.readBatchFile(dir, batchId)?.status, "completed");
    assert.equal(rp.inspectRecovery(dir).action, "done");
  });
});

test("validateWorktreeCommit、prepareDelivery、recordDeliveredMr 与 evaluateBatchReviewScope（本地临时 git）", () => {
  withTempDir("herdr-git-rp-", (root) => {
    const dir = path.join(root, "artifacts");
    const { wt } = setupTempGitPair(root);
    initState(dir, { worktreePath: wt, trunk: "main" });

    // 0 个 commit 校验失败
    assert.equal(rp.validateWorktreeCommit(wt, "main").ok, false);

    // 1 个干净 commit 校验通过
    fs.writeFileSync(path.join(wt, "feature.txt"), "hello\n", "utf8");
    gitSync(["add", "feature.txt"], wt);
    gitSync(["commit", "-m", "feat: add feature"], wt);
    const sha1 = gitSync(["rev-parse", "HEAD"], wt);

    const okRes = rp.validateWorktreeCommit(wt, "main", sha1);
    assert.deepEqual(okRes, { ok: true, sha: sha1 });
    assert.equal(rp.validateWorktreeCommit(wt, "main", "0000000").ok, false);

    // 首次发布必须匹配已登记的同一轮次、SHA、报告和实际 worktree。
    const fail = writeAcceptance(dir, sha1, 1, "FAIL");
    assert.equal(rp.prepareDelivery(dir, fail).ok, false);
    rp.recordAcceptance(dir, fail);
    assert.equal(rp.prepareDelivery(dir, fail).ok, false);
    const pass = writeAcceptance(dir, sha1, 2);
    rp.recordAcceptance(dir, pass);
    assert.equal(rp.prepareDelivery(dir, { ...pass, round: 1 }).ok, false);
    assert.equal(rp.prepareDelivery(dir, { ...pass, reportPath: fail.reportPath }).ok, false);
    assert.equal(rp.prepareDelivery(dir, { ...pass, sha: "0".repeat(40) }).ok, false);
    assert.equal(rp.prepareDelivery(dir, { ...pass, trunk: "other" }).ok, false);
    assert.equal(rp.prepareDelivery(dir, { ...pass, worktreePath: root }).ok, false);
    assert.equal(rp.prepareDelivery(dir, pass).ok, true);
    assert.equal(rp.inspectRecovery(dir).action, "publish_or_verify_mr");
    assert.equal(rp.readLoopState(dir)?.phase, "ready_to_publish");
    rp.recordDeliveredMr(dir, { mrIid: 55, mrUrl: "https://gl/mr/55" });
    assert.equal(rp.readLoopState(dir)?.phase, "delivered");

    // evaluateBatchReviewScope：同 SHA -> reuse_pass
    rp.startMrFixBatch(dir, { batchId: "b-scope", noteIds: [1], mode: "reuse", workerTerminalId: "t1" });
    const sReuse = rp.evaluateBatchReviewScope(dir, { batchId: "b-scope", worktreePath: wt });
    assert.equal(sReuse.mode, "reuse_pass");

    // 新增第 2 个 commit -> incremental，同时 validateWorktreeCommit 因 2 个 commit 失败
    fs.writeFileSync(path.join(wt, "fix.txt"), "fix\n", "utf8");
    gitSync(["add", "fix.txt"], wt);
    gitSync(["commit", "-m", "fix"], wt);
    const sInc = rp.evaluateBatchReviewScope(dir, { batchId: "b-scope", worktreePath: wt });
    assert.equal(sInc.mode, "incremental");
    assert.equal(rp.validateWorktreeCommit(wt, "main").ok, false);

    // 脏工作区与黑名单文件校验失败
    gitSync(["reset", "--soft", "origin/main"], wt);
    fs.writeFileSync(path.join(wt, ".env.local"), "SECRET=1\n", "utf8");
    gitSync(["add", "-A"], wt);
    gitSync(["commit", "-m", "bad env"], wt);
    const badRes = rp.validateWorktreeCommit(wt, "main");
    assert.equal(badRes.ok, false);
    if (!badRes.ok) {
      assert.ok(badRes.reasons.some(r => r.includes("禁止入库路径")));
    }

    fs.writeFileSync(path.join(wt, "dirty.txt"), "untracked\n", "utf8");
    const dirtyRes = rp.validateWorktreeCommit(wt, "main");
    assert.equal(dirtyRes.ok, false);
    if (!dirtyRes.ok) {
      assert.ok(dirtyRes.reasons.some(r => r.includes("工作区不干净")));
    }

    // 无基线时 evaluateBatchReviewScope 走 full_mr
    rp.prepareMrFixBatch(dir, {
      batchId: "b-full",
      noteIds: [2],
      mode: "reuse",
      baselineSha: "",
    });
    const sFull = rp.evaluateBatchReviewScope(dir, { batchId: "b-full", worktreePath: wt });
    assert.equal(sFull.mode, "full_mr");
  });
});

test("MR 已合入目标分支后，返修按新 SHA 验收和推送，首次交付仍限制为单提交", () => {
  withTempDir("herdr-merged-review-", root => {
    const { origin, wt } = setupTempGitPair(root);
    const dir = path.join(root, "artifacts");
    initState(dir, { worktreePath: wt });
    const branch = "feat/demo-1";
    gitSync(["commit", "--allow-empty", "-m", "工单初次提交"], wt);
    const initial = gitSync(["rev-parse", "HEAD"], wt);
    const acceptance = writeAcceptance(dir, initial);
    rp.recordAcceptance(dir, acceptance);
    assert.ok(rp.prepareDelivery(dir, acceptance).ok);
    gitSync(["push", "origin", branch], wt);
    rp.recordDeliveredMr(dir, { mrIid: 55, mrUrl: "https://gl/mr/55" });

    // 目标分支连续推进两次，工单分支各做一次普通合并。
    const target = path.join(root, "target");
    gitSync(["clone", origin, target], root);
    for (const version of ["1", "2"]) {
      fs.writeFileSync(path.join(target, "README.md"), version);
      gitSync(["commit", "-am", "更新目标分支"], target);
      gitSync(["push", "origin", "main"], target);
      gitSync(["fetch", "origin", "main"], wt);
      gitSync(["merge", "--no-ff", "--no-edit", "origin/main"], wt);
    }
    gitSync(["push", "origin", branch], wt);
    const merged = gitSync(["rev-parse", "HEAD"], wt);
    assert.equal(rp.validateWorktreeCommit(wt, "main").ok, false);
    const batchId = "after-merge";
    rp.startMrFixBatch(dir, { batchId, noteIds: [1], mode: "reuse", workerTerminalId: "t1" });
    assert.equal(rp.evaluateBatchReviewScope(dir, { batchId }).mode, "incremental");

    // 保留已推送的合并提交，amend 只作用于本批尚未推送的修复。
    gitSync(["commit", "--allow-empty", "-m", "本批返修"], wt);
    fs.writeFileSync(path.join(wt, "fix.txt"), "修复\n");
    gitSync(["add", "fix.txt"], wt);
    gitSync(["commit", "--amend", "--no-edit"], wt);
    const sha = gitSync(["rev-parse", "HEAD"], wt);
    rp.recordAcceptance(dir, writeAcceptance(dir, sha, 1, "PASS", batchId));
    assert.equal(rp.finishMrFixBatch(dir, { batchId, commitSha: merged }).ok, false);
    gitSync(["push", "origin", branch], wt);
    assert.equal(rp.finishMrFixBatch(dir, { batchId, commitSha: sha }).ok, true);
    assert.equal(gitSync(["rev-parse", branch], origin), sha);
    assert.equal(rp.readLoopState(dir)?.last_passed_sha, sha);
  });
});
