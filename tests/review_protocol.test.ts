import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ensureSafeProcessEnv, gitSync, withTempDir, writeExecutableScript } from "./_helpers.ts";

ensureSafeProcessEnv();
const rp = await import("../src/review_protocol.ts");

function initState(dir: string, overrides: Record<string, any> = {}) {
  return rp.initLoopState(dir, {
    bindingId: 101,
    ident: "demo-1",
    trunk: "main",
    branch: "feat/demo-1",
    worktreePath: path.join(dir, "wt"),
    reviewTemplate: "review-worker",
    maxRounds: 2,
    maxErrors: 2,
    reviewTimeoutSec: 300,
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

test("路径构造与黑名单路径过滤", () => {
  assert.equal(rp.bindingArtifactDir(7, "/tmp/root"), "/tmp/root/binding-7");
  assert.equal(rp.stateFilePath("/tmp/d"), "/tmp/d/state.json");
  assert.equal(rp.defaultReportPath("/tmp/d", 1, 2), "/tmp/d/report-r1-a2.md");
  assert.equal(rp.defaultReportPath("/tmp/d", 1, 2, "b/1:x"), "/tmp/d/report-bb_1_x-r1-a2.md");
  assert.equal(rp.requestFilePath("/tmp/d", 2, 1), "/tmp/d/request-r2-a1.json");
  assert.equal(rp.requestFilePath("/tmp/d", 2, 1, "m 1"), "/tmp/d/request-bm_1-r2-a1.json");
  assert.equal(rp.batchFilePath("/tmp/d", "m/1"), "/tmp/d/batch-m_1.json");
  assert.equal(rp.resumeContextFilePath("/tmp/d"), "/tmp/d/resume-context.json");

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
      attempt: 1,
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
      assert.equal(parsed.attempt, 1);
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
      "* Attempt: 3",
      "- Commit: 1234567",
      "- Reviewer: acc-demo",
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
      assert.equal(parsed2.attempt, 3);
      assert.equal(parsed2.issues, "1. 缺测试");
    }

    assert.equal(rp.parseStage2Report("## META\nAttempt: 1\nCommit: 1234567\n## VERDICT\nPASS").ok, false);
    assert.equal(rp.parseStage2Report("## META\nRound: 1\nCommit: 1234567\n## VERDICT\nPASS").ok, false);
    assert.equal(rp.parseStage2Report("## META\nRound: 1\nAttempt: 1\nCommit: short\n## VERDICT\nPASS").ok, false);
    assert.equal(rp.parseStage2Report("## META\nRound: 1\nAttempt: 1\nCommit: 1234567\n## VERDICT\nMAYBE").ok, false);
    assert.equal(rp.parseStage2Report("## META\nRound: 1\nAttempt: 1\nCommit: 1234567").ok, false);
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
    assert.equal(recycled?.reviewer_terminal_id, "");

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
      { round: 1, attempt: 1, sha: "1111111", verdict: "pass", summary: "ok", report_path: "/r1.md", handled_at: 1 },
      { round: 2, attempt: 1, sha: "2222222", verdict: "fail", summary: "no", report_path: "/r2.md", handled_at: 2 },
    );
    assert.deepEqual(rp.resolveTrustedBaseline(st), { sha: "1111111", reportPath: "/r1.md" });

    st.delivery = { sha: "3333333", verdict: "pass", needs_human: false, round: 2, report_path: "/d.md", prepared_at: 3 };
    assert.deepEqual(rp.resolveTrustedBaseline(st), { sha: "3333333", reportPath: "/d.md" });

    st.delivery.needs_human = true;
    assert.deepEqual(rp.resolveTrustedBaseline(st), { sha: "1111111", reportPath: "/r1.md" });

    st.last_passed_sha = "4444444";
    st.last_passed_report_path = "/lp.md";
    assert.deepEqual(rp.resolveTrustedBaseline(st), { sha: "4444444", reportPath: "/lp.md" });
  });
});

test("selectReviewerCandidate：复用空闲子终端、优先 preferred、忙或缺失时生成唯一新名称", () => {
  const terminals = [
    { address: "t1", name: "plane-demo-1", parent: null, state: "live", status: "working" },
    { address: "t2", name: "acc-demo-1", parent: "t1", state: "live", status: { state: "working" }, template: "review-worker" },
    { address: "t3", name: "acc-demo-1-2", parent: "t1", state: "live", status: "idle", template: "review-worker" },
    { address: "t4", name: "acc-other", parent: "t99", state: "live", status: "idle", template: "review-worker" },
  ];

  // t2 忙但 t3 空闲 -> 复用 t3
  const pick = rp.selectReviewerCandidate(terminals, {
    workerId: "t1",
    preferredReviewerId: "t2",
    ident: "demo-1",
    bindingId: 101,
    reviewTemplate: "review-worker",
  });
  assert.equal(pick.action, "reuse");
  if (pick.action === "reuse") {
    assert.equal(pick.reviewer_id, "t3");
  }

  // 所有子 reviewer 都忙 -> spawn_new 且避开已有名称 acc-demo-1 / acc-demo-1-2
  const allBusy = terminals.map(t => t.address === "t3" ? { ...t, status: "blocked" } : t);
  const spawn = rp.selectReviewerCandidate(allBusy, {
    workerId: "plane-demo-1",
    ident: "demo-1",
    bindingId: 101,
    reviewTemplate: "review-worker",
  });
  assert.equal(spawn.action, "spawn_new");
  if (spawn.action === "spawn_new") {
    assert.equal(spawn.suggested_name, "acc-b101-2");
    assert.deepEqual(spawn.busy_or_blocked_ids, ["t2:working", "t3:blocked"]);
  }
});

test("主验收闭环：request -> verify(fail/fix/pass/duplicate/stale/invalid) -> error 与 replaceAttempt", () => {
  withTempDir("herdr-loop-", (dir) => {
    initState(dir, { maxRounds: 2, maxErrors: 1 });

    // 第 1 轮发起请求
    const s1 = rp.recordReviewRequest(dir, {
      round: 1,
      attempt: 1,
      sha: "aaaaaaa111",
      workerId: "t1",
      reviewerId: "t2",
    });
    assert.equal(s1.phase, "awaiting_review");
    assert.ok(fs.existsSync(rp.requestFilePath(dir, 1, 1)));

    // 报告不存在 -> invalid
    assert.equal(rp.verifyAndRecordReport(dir, {}).status, "invalid");

    // 写错 SHA -> stale
    const r1Path = rp.defaultReportPath(dir, 1, 1);
    rp.writeReportAtomic(r1Path, {
      bindingId: 101, workItem: "demo-1", round: 1, attempt: 1,
      commit: "bbbbbbb222", reviewer: "t2", verdict: "FAIL", summary: "bad", issues: "x",
    });
    assert.equal(rp.verifyAndRecordReport(dir, { reportPath: r1Path }).status, "stale");

    // 写错 reviewer -> stale
    rp.writeReportAtomic(r1Path, {
      bindingId: 101, workItem: "demo-1", round: 1, attempt: 1,
      commit: "aaaaaaa", reviewer: "t999", verdict: "FAIL", summary: "bad", issues: "x",
    });
    assert.equal(rp.verifyAndRecordReport(dir, { reportPath: r1Path }).status, "stale");

    // 正确 FAIL -> accepted, next_action = fix
    rp.writeReportAtomic(r1Path, {
      bindingId: 101, workItem: "demo-1", round: 1, attempt: 1,
      commit: "aaaaaaa", reviewer: "t2", verdict: "FAIL", summary: "需修复", issues: "问题1",
    });
    const v1 = rp.verifyAndRecordReport(dir, { reportPath: r1Path, fromReviewerId: "t2" });
    assert.equal(v1.status, "accepted");
    if (v1.status === "accepted") {
      assert.equal(v1.verdict, "fail");
      assert.equal(v1.next_action, "fix");
    }

    // 重复提交 -> duplicate，且禁止重开已处理请求
    assert.equal(rp.verifyAndRecordReport(dir, { reportPath: r1Path }).status, "duplicate");
    assert.throws(() => rp.recordReviewRequest(dir, { round: 1, attempt: 1, sha: "aaaaaaa111" }));

    // 记录修复与提交，然后第 2 轮测试 error + replaceAttempt
    rp.recordFixStart(dir, { round: 1, fromSha: "aaaaaaa111", reportPath: r1Path });
    const afterFix = rp.recordCommitAfterFix(dir, "ccccccc333");
    assert.equal(afterFix.phase, "fixing");
    assert.equal(afterFix.fix_state?.new_sha, "ccccccc333");

    rp.recordReviewRequest(dir, { round: 2, attempt: 1, sha: "ccccccc333", reviewerId: "t2" });

    // 不匹配的 error 返回 ignored
    const ignored = rp.recordReviewError(dir, { round: 2, attempt: 9, reason: "timeout" });
    assert.equal(ignored.ignored, true);

    // 合法 error（第 1 次 <= maxErrors=1）允许重试
    const err1 = rp.recordReviewError(dir, { round: 2, attempt: 1, reviewerId: "t2", sha: "ccccccc", reason: "timeout" });
    assert.equal(err1.retry_allowed, true);
    assert.equal(err1.next_attempt, 2);

    // 再次 replaceReviewAttempt 超出 maxErrors=1 -> needs_human
    const rep = rp.replaceReviewAttempt(dir, { reason: "reviewer_dead", newReviewerId: "t3" });
    assert.equal(rep.retry_allowed, false);
    assert.equal(rp.readLoopState(dir)?.phase, "needs_human");
  });
});

test("MR 返修批次闭环：prepare/abort/activate/replaceAttempt/verify/finish/fail", () => {
  withTempDir("herdr-batch-", (dir) => {
    const st = initState(dir, { maxRounds: 2, maxErrors: 2 });
    st.phase = "delivered";
    st.last_passed_sha = "1111111aaa";
    st.last_passed_report_path = path.join(dir, "report-r1-a1.md");
    rp.writeLoopState(dir, st);

    // prepare 后 abort 回滚
    rp.prepareMrFixBatch(dir, {
      batchId: "b-abort",
      noteIds: [1],
      mode: "reuse",
      workerTerminalId: "t1",
      reviewTemplate: "review-worker",
      maxRounds: 2,
      maxErrors: 2,
      reviewTimeoutSec: 300,
    });
    rp.abortPreparedMrFixBatch(dir, "b-abort", { prevMrFix: null, prevIdleWindow: null });
    assert.equal(rp.readBatchFile(dir, "b-abort")?.status, "aborted");
    assert.equal(rp.readLoopState(dir)?.mr_fix, null);

    // 正常批次：startMrFixBatch + 替换 reviewer + PASS 收尾
    rp.startMrFixBatch(dir, {
      batchId: "b1",
      noteIds: [10, 11],
      mode: "reuse",
      workerTerminalId: "t1",
    });
    rp.recordReviewRequest(dir, { batchId: "b1", round: 1, attempt: 1, sha: "2222222bbb", reviewerId: "t2" });

    const rep = rp.replaceReviewAttempt(dir, {
      batchId: "b1",
      reason: "busy",
      newReviewerId: "t3",
      expectedRound: 1,
      expectedAttempt: 1,
      expectedSha: "2222222",
    });
    assert.equal(rep.retry_allowed, true);

    // 被替换的旧尝试提交报告返回 stale
    const oldRepPath = rp.defaultReportPath(dir, 1, 1, "b1");
    rp.writeReportAtomic(oldRepPath, {
      bindingId: 101, batchId: "b1", workItem: "demo-1", round: 1, attempt: 1,
      commit: "2222222bbb", reviewer: "t2", verdict: "PASS", summary: "late", issues: "",
    });
    assert.equal(rp.verifyAndRecordReport(dir, { batchId: "b1", reportPath: oldRepPath }).status, "stale");

    // 缺少 Batch 字段返回 invalid
    const newRepPath = rp.defaultReportPath(dir, 1, 2, "b1");
    rp.writeReportAtomic(newRepPath, {
      bindingId: 101, workItem: "demo-1", round: 1, attempt: 2,
      commit: "2222222bbb", reviewer: "t3", verdict: "PASS", summary: "missing batch", issues: "",
    });
    assert.equal(rp.verifyAndRecordReport(dir, { batchId: "b1", reportPath: newRepPath }).status, "invalid");

    // 正确报告通过
    rp.writeReportAtomic(newRepPath, {
      bindingId: 101, batchId: "b1", workItem: "demo-1", round: 1, attempt: 2,
      commit: "2222222bbb", reviewer: "t3", verdict: "PASS", summary: "修复完成", issues: "",
    });
    const v = rp.verifyAndRecordReport(dir, { batchId: "b1", reportPath: newRepPath, fromReviewerId: "t3" });
    assert.equal(v.status, "accepted");
    if (v.status === "accepted") {
      assert.equal(v.next_action, "push_and_finish_mr_fix");
    }

    // 传错 SHA 拒绝 finish
    assert.equal(rp.finishMrFixBatch(dir, { batchId: "b1", commitSha: "9999999" }).ok, false);
    // 正确 finish 并更新 last_passed_sha 与 batch_history
    const fin = rp.finishMrFixBatch(dir, { batchId: "b1", commitSha: "2222222bbb", summary: "done" });
    assert.equal(fin.ok, true);
    assert.equal(rp.readLoopState(dir)?.last_passed_sha, "2222222bbb");
    assert.equal(rp.readLoopState(dir)?.batch_history?.length, 1);
    // 终态禁止重复收尾
    assert.equal(rp.finishMrFixBatch(dir, { batchId: "b1", commitSha: "2222222bbb" }).ok, false);

    // 新批次：支持 reusedPass 沿用基线，以及 failMrFixBatch 幂等
    rp.startMrFixBatch(dir, { batchId: "b2", noteIds: [12], mode: "reuse", workerTerminalId: "t1" });
    const reuseFin = rp.finishMrFixBatch(dir, { batchId: "b2", commitSha: "2222222bbb", reusedPass: true });
    assert.equal(reuseFin.ok, true);

    rp.startMrFixBatch(dir, { batchId: "b3", noteIds: [13], mode: "reuse", workerTerminalId: "t1" });
    rp.recordReviewRequest(dir, { batchId: "b3", round: 1, attempt: 1, sha: "3333333ccc", reviewerId: "t3" });
    const failed = rp.failMrFixBatch(dir, { batchId: "b3", reason: "exhausted", preservePending: true });
    assert.equal(failed.ok, true);
    assert.equal(rp.readLoopState(dir)?.mr_fix?.pending_request?.round, 1);
    assert.equal(rp.failMrFixBatch(dir, { batchId: "b3", reason: "again" }).ok, true);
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

    // prepareDelivery + recordDeliveredMr
    const prep = rp.prepareDelivery(dir, {
      sha: sha1,
      verdict: "pass",
      needsHuman: false,
      round: 1,
      reportPath: path.join(dir, "report-r1-a1.md"),
    });
    assert.equal(prep.ok, true);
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
      reviewTemplate: "review-worker",
      maxRounds: 2,
      maxErrors: 2,
      reviewTimeoutSec: 300,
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
    assert.ok(rp.prepareDelivery(dir, {
      sha: initial, verdict: "pass", needsHuman: false, round: 1, reportPath: "/first.md",
    }).ok);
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
    rp.recordReviewRequest(dir, { batchId, round: 1, attempt: 1, sha, reviewerId: "t2" });
    rp.writeReportAtomic(rp.defaultReportPath(dir, 1, 1, batchId), {
      bindingId: 101, batchId, workItem: "demo-1", round: 1, attempt: 1,
      commit: sha, reviewer: "t2", verdict: "PASS", summary: "返修通过", issues: "",
    });
    assert.equal(rp.verifyAndRecordReport(dir, { batchId, fromReviewerId: "t2" }).status, "accepted");
    assert.equal(rp.finishMrFixBatch(dir, { batchId, commitSha: merged }).ok, false);
    gitSync(["push", "origin", branch], wt);
    assert.equal(rp.finishMrFixBatch(dir, { batchId, commitSha: sha }).ok, true);
    assert.equal(gitSync(["rev-parse", branch], origin), sha);
    assert.equal(rp.readLoopState(dir)?.last_passed_sha, sha);
  });
});

test("inspectRecovery：覆盖无状态、已交付、待发布、报告已落盘、修复续跑与批次恢复", () => {
  withTempDir("herdr-rec-", (root) => {
    const dir = path.join(root, "artifacts");
    const { wt } = setupTempGitPair(root);
    assert.equal(rp.inspectRecovery(dir).action, "develop");

    initState(dir, { worktreePath: wt, trunk: "main" });
    assert.equal(rp.inspectRecovery(dir).action, "develop");

    // pending_request 无报告 -> check_or_retry_review；报告落盘 -> process_report
    rp.recordReviewRequest(dir, { round: 1, attempt: 1, sha: "aaaa111", reviewerId: "t2" });
    assert.equal(rp.inspectRecovery(dir).action, "check_or_retry_review");
    rp.writeReportAtomic(rp.defaultReportPath(dir, 1, 1), {
      bindingId: 101, workItem: "demo-1", round: 1, attempt: 1,
      commit: "aaaa111", reviewer: "t2", verdict: "FAIL", summary: "s", issues: "i",
    });
    assert.equal(rp.inspectRecovery(dir).action, "process_report");

    // fixing 状态：先核销请求，构造脏与干净新提交
    rp.verifyAndRecordReport(dir, {});
    const oldSha = gitSync(["rev-parse", "HEAD"], wt);
    rp.recordFixStart(dir, { round: 1, fromSha: oldSha, reportPath: rp.defaultReportPath(dir, 1, 1) });
    assert.equal(rp.inspectRecovery(dir, wt).action, "continue_fix");

    fs.writeFileSync(path.join(wt, "a.txt"), "1\n", "utf8");
    gitSync(["add", "a.txt"], wt);
    gitSync(["commit", "-m", "fix1"], wt);
    const rev = rp.inspectRecovery(dir, wt);
    assert.equal(rev.action, "dispatch_reverify");
    if (rev.action === "dispatch_reverify") {
      assert.equal(rev.next_round, 2);
    }

    // ready_to_publish 与 delivered
    const curSha = gitSync(["rev-parse", "HEAD"], wt);
    rp.prepareDelivery(dir, { sha: curSha, verdict: "pass", needsHuman: false, round: 2, reportPath: "/r.md" });
    assert.equal(rp.inspectRecovery(dir).action, "publish_or_verify_mr");
    rp.recordDeliveredMr(dir, { mrIid: 1, mrUrl: "https://gl/mr/1" });
    assert.equal(rp.inspectRecovery(dir).action, "done");
  });
});

test("runDeadlineTimerWorker 与 cleanupReviewerSubtree：注入模拟 hcBin 零真实副作用", async () => {
  await withTempDir("herdr-hc-rp-", async (root) => {
    const dir = path.join(root, "artifacts");
    const logOut = path.join(root, "hc-calls.log");
    const mockHc = writeExecutableScript(
      root,
      "mock-hc",
      `#!/bin/sh
echo "$@" >> "${logOut}"
case "$1" in
  send) exit 0 ;;
  read) echo "mock log for $2"; exit 0 ;;
  kill) exit 0 ;;
  rm)
    if [ "$2" = "t_fail" ]; then exit 1; fi
    exit 0
    ;;
esac
exit 0
`,
    );

    initState(dir);
    rp.recordReviewRequest(dir, { round: 1, attempt: 1, sha: "1234567", workerId: "t1", reviewerId: "t2" });

    // 到期且匹配 -> 发送 [REVIEW_TIMEOUT]
    const fired = await rp.runDeadlineTimerWorker({
      dir, workerId: "t1", reviewerId: "t2", sha: "1234567", round: 1, attempt: 1, timeoutSec: 0, hcBin: mockHc,
    });
    assert.deepEqual(fired, { fired: true, reason: "notified" });
    assert.match(fs.readFileSync(logOut, "utf8"), /\[REVIEW_TIMEOUT\]/);

    // SHA 不匹配 -> stale_sha
    const stale = await rp.runDeadlineTimerWorker({
      dir, workerId: "t1", reviewerId: "t2", sha: "9999999", round: 1, attempt: 1, timeoutSec: 0, hcBin: mockHc,
    });
    assert.deepEqual(stale, { fired: false, reason: "stale_sha" });

    // cleanupReviewerSubtree：拒绝清理主会话自身、拒绝清理他树节点
    const terminals = [
      { address: "t1", name: "plane-demo-1", parent: null, state: "live", status: "idle" },
      { address: "t2", name: "acc-demo-1", parent: "t1", state: "live", status: "done" },
      { address: "t2c", name: "helper", parent: "t2", state: "finished", status: null },
      { address: "t9", name: "other-root", parent: null, state: "live", status: "idle" },
    ];
    const selfDeny = rp.cleanupReviewerSubtree({ dir, reviewerId: "t1", workerId: "t1", hcBin: mockHc, terminals });
    assert.equal(selfDeny.ok, false);
    const foreignDeny = rp.cleanupReviewerSubtree({ dir, reviewerId: "t9", workerId: "t1", hcBin: mockHc, terminals });
    assert.equal(foreignDeny.ok, false);

    // 正常清理 t2 子树：后序移除 t2c -> t2，归档日志并清空 state.reviewer_terminal_id
    const okClean = rp.cleanupReviewerSubtree({ dir, reviewerId: "t2", workerId: "t1", hcBin: mockHc, terminals });
    assert.equal(okClean.ok, true);
    if (okClean.ok) {
      assert.deepEqual(okClean.removed, ["t2c", "t2"]);
      assert.deepEqual(okClean.archived, ["t2c", "t2"]);
    }
    assert.equal(rp.readLoopState(dir)?.reviewer_terminal_id, "");

    // 子节点 rm 失败时保留祖先并返回 retryable=true
    const failClean = rp.cleanupReviewerSubtree({
      dir,
      reviewerId: "t2",
      workerId: "t1",
      hcBin: mockHc,
      terminals: [
        { address: "t1", name: "plane-demo-1", parent: null, state: "live" },
        { address: "t2", name: "acc-demo-1", parent: "t1", state: "finished" },
        { address: "t_fail", name: "child-fail", parent: "t2", state: "finished" },
      ],
    });
    assert.equal(failClean.ok, false);
    if (!failClean.ok) {
      assert.equal(failClean.retryable, true);
      assert.deepEqual(failClean.skipped_ancestors, ["t2"]);
    }
  });
});
