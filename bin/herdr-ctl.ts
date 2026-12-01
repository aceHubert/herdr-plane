#!/usr/bin/env bun
/**
 * herdr-ctl — plane-herdr 调度系统日常管理 & 验收协议命令行入口（Bun 版）。
 *
 * 管理命令:
 *   herdr-ctl ls            最近 20 条绑定、状态、交付与验收阶段
 *   herdr-ctl reports <id>  查看工单目录内的 state.json、验收报告与归档日志（rounds 为别名）
 *   herdr-ctl log <id>      读取该绑定对应 hc 会话的最后 120 行日志
 *   herdr-ctl retry <id>    归档并清理旧现场（会话树/worktree/分支/模拟器）后重新入队
 *   herdr-ctl clean <id>    放弃该任务：归档日志并清理 worktree/会话树后标为 closed
 *   herdr-ctl sync          MR 状态对账：mr_open 绑定与 GitLab 实际状态不符的补收尾
 *
 * 验收协议命令（零 SQLite 读写，供 plane-worker 推进本地闭环与恢复）:
 *   herdr-ctl review batch-scope|select-reviewer|request|start-timer|timer-worker|verify|start-fix|record-commit|record-error|replace-attempt|cleanup-reviewer|prepare-delivery|record-delivered|finish-mr-fix|fail-mr-fix|inspect ...
 */
import { Database } from "bun:sqlite";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { cleanupBindingTerminals, cleanupTempSimulators, cleanupTmpArtifacts } from "../src/cleanup";
import { ARTIFACTS_ROOT, HC } from "../src/config";
import { hcLsAll } from "../src/hc";
import {
  bindingArtifactDir,
  cleanupReviewerSubtree,
  evaluateBatchReviewScope,
  failMrFixBatch,
  finishMrFixBatch,
  inspectRecovery,
  listBindingArtifacts,
  prepareDelivery,
  readLoopState,
  recordCommitAfterFix,
  recordDeliveredMr,
  recordFixStart,
  recordReviewError,
  recordReviewRequest,
  replaceReviewAttempt,
  runDeadlineTimerWorker,
  selectReviewerCandidate,
  spawnDeadlineTimer,
  verifyAndRecordReport,
  type HcTerminalCandidate,
} from "../src/review_protocol";

const env = Bun.env;
const DB_PATH = (env.QUEUE_DB ?? "~/.local/share/herdr-queue/jobs.db")
  .replace(/^~(?=\/|$)/, os.homedir());

function openDb(): Database {
  const db = new Database(DB_PATH, { create: true });
  db.query("SELECT 1").get();
  return db;
}

function parseFlags(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function optStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function requireStr(flags: Record<string, string | boolean>, key: string): string {
  const v = optStr(flags, key);
  if (!v) {
    console.error(`缺少参数 --${key}`);
    process.exit(2);
  }
  return v;
}

function requireInt(flags: Record<string, string | boolean>, key: string): number {
  const n = Number(requireStr(flags, key));
  if (!Number.isInteger(n) || n < 0) {
    console.error(`参数 --${key} 必须为非负整数`);
    process.exit(2);
  }
  return n;
}

function selfReviewCmd(): string[] {
  // 打包后的单文件二进制 argv[1] 为 "/$bunfs/..."，需通过 process.execPath 直接执行
  if (Bun.argv[1] && !Bun.argv[1].startsWith("/$bunfs/")) {
    return [process.execPath, Bun.argv[1]];
  }
  return [process.execPath];
}

async function cmdReview(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const f = parseFlags(rest);
  if (!sub || sub === "-h" || sub === "--help") {
    console.log("用法: herdr-ctl review <batch-scope|select-reviewer|request|start-timer|timer-worker|verify|start-fix|record-commit|record-error|replace-attempt|cleanup-reviewer|prepare-delivery|record-delivered|finish-mr-fix|fail-mr-fix|inspect> [options]");
    return;
  }

  switch (sub) {
    case "batch-scope": {
      const res = evaluateBatchReviewScope(requireStr(f, "dir"), {
        batchId: optStr(f, "batch"),
        worktreePath: optStr(f, "worktree"),
        currentSha: optStr(f, "sha"),
      });
      console.log(JSON.stringify({ ok: true, ...res }));
      return;
    }
    case "select-reviewer": {
      const hcBin = optStr(f, "hc-bin");
      let terminals: HcTerminalCandidate[] | null = null;
      if (hcBin) {
        const r = Bun.spawnSync([hcBin, "ls", "--all", "--json"], { stdout: "pipe", stderr: "pipe", timeout: 15000 });
        if (r.exitCode === 0) {
          try {
            const parsed = JSON.parse(r.stdout.toString());
            terminals = Array.isArray(parsed.terminals) ? parsed.terminals : [];
          } catch {
            terminals = null;
          }
        }
      } else {
        terminals = hcLsAll();
      }
      if (!terminals) {
        console.error("无法读取 hc 终端列表");
        process.exit(1);
      }
      const res = selectReviewerCandidate(terminals, {
        workerId: requireStr(f, "worker"),
        preferredReviewerId: optStr(f, "preferred"),
        ident: requireStr(f, "ident"),
        bindingId: requireInt(f, "binding"),
        reviewTemplate: optStr(f, "template"),
      });
      console.log(JSON.stringify(res));
      return;
    }
    case "request": {
      const st = recordReviewRequest(requireStr(f, "dir"), {
        batchId: optStr(f, "batch"),
        round: requireInt(f, "round"),
        attempt: requireInt(f, "attempt"),
        sha: requireStr(f, "sha"),
        diffBase: optStr(f, "diff-base"),
        workerId: optStr(f, "worker"),
        reviewerId: optStr(f, "reviewer"),
        reportPath: optStr(f, "report"),
      });
      console.log(JSON.stringify({ ok: true, phase: st.phase, pending_request: st.pending_request, mr_fix: st.mr_fix ?? null }));
      return;
    }
    case "start-timer": {
      const pid = spawnDeadlineTimer({
        dir: requireStr(f, "dir"),
        workerId: requireStr(f, "worker"),
        batchId: optStr(f, "batch"),
        reviewerId: optStr(f, "reviewer"),
        sha: optStr(f, "sha"),
        round: requireInt(f, "round"),
        attempt: requireInt(f, "attempt"),
        timeoutSec: requireInt(f, "timeout"),
        selfCmd: selfReviewCmd(),
        hcBin: optStr(f, "hc-bin"),
      });
      console.log(JSON.stringify({ ok: pid !== null, ...(pid === null ? { ignored: true } : {}), timer_pid: pid }));
      return;
    }
    case "timer-worker": {
      const res = await runDeadlineTimerWorker({
        dir: requireStr(f, "dir"),
        workerId: requireStr(f, "worker"),
        batchId: optStr(f, "batch"),
        reviewerId: optStr(f, "reviewer"),
        sha: optStr(f, "sha"),
        round: requireInt(f, "round"),
        attempt: requireInt(f, "attempt"),
        timeoutSec: Number(requireStr(f, "timeout")),
        hcBin: optStr(f, "hc-bin"),
      });
      console.log(JSON.stringify(res));
      return;
    }
    case "verify": {
      const res = verifyAndRecordReport(requireStr(f, "dir"), {
        batchId: optStr(f, "batch"),
        reportPath: optStr(f, "report"),
        fromReviewerId: optStr(f, "from"),
      });
      console.log(JSON.stringify(res));
      if (res.status === "invalid") process.exit(1);
      return;
    }
    case "start-fix": {
      const st = recordFixStart(requireStr(f, "dir"), {
        batchId: optStr(f, "batch"),
        round: requireInt(f, "round"),
        fromSha: requireStr(f, "from-sha"),
        reportPath: requireStr(f, "report"),
      });
      console.log(JSON.stringify({ ok: true, phase: st.phase, fix_state: st.fix_state, mr_fix: st.mr_fix ?? null }));
      return;
    }
    case "record-commit": {
      const st = recordCommitAfterFix(requireStr(f, "dir"), requireStr(f, "sha"), optStr(f, "batch"));
      console.log(JSON.stringify({ ok: true, fix_state: st.fix_state, mr_fix: st.mr_fix ?? null }));
      return;
    }
    case "record-error": {
      const res = recordReviewError(requireStr(f, "dir"), {
        batchId: optStr(f, "batch"),
        round: requireInt(f, "round"),
        attempt: requireInt(f, "attempt"),
        reviewerId: optStr(f, "reviewer"),
        sha: optStr(f, "sha"),
        reason: requireStr(f, "reason"),
      });
      console.log(JSON.stringify(res));
      return;
    }
    case "replace-attempt": {
      const res = replaceReviewAttempt(requireStr(f, "dir"), {
        batchId: optStr(f, "batch"),
        reason: requireStr(f, "reason"),
        newReviewerId: requireStr(f, "new-reviewer"),
        newReportPath: optStr(f, "report"),
        expectedRound: optStr(f, "round") !== undefined ? requireInt(f, "round") : undefined,
        expectedAttempt: optStr(f, "attempt") !== undefined ? requireInt(f, "attempt") : undefined,
        expectedSha: optStr(f, "sha"),
        expectedReviewerId: optStr(f, "old-reviewer"),
      });
      console.log(JSON.stringify(res));
      return;
    }
    case "prepare-delivery": {
      const verdictRaw = requireStr(f, "verdict").toLowerCase();
      if (verdictRaw !== "pass" && verdictRaw !== "fail") {
        console.error("--verdict 必须为 pass 或 fail");
        process.exit(2);
      }
      const res = prepareDelivery(requireStr(f, "dir"), {
        sha: requireStr(f, "sha"),
        verdict: verdictRaw,
        needsHuman: Boolean(f["needs-human"]),
        round: requireInt(f, "round"),
        reportPath: requireStr(f, "report"),
        worktreePath: typeof f.worktree === "string" ? f.worktree : undefined,
        trunk: typeof f.trunk === "string" ? f.trunk : undefined,
      });
      console.log(JSON.stringify(res));
      if (!res.ok) process.exit(1);
      return;
    }
    case "record-delivered": {
      const st = recordDeliveredMr(requireStr(f, "dir"), {
        mrIid: requireInt(f, "mr-iid"),
        mrUrl: typeof f["mr-url"] === "string" ? f["mr-url"] : "",
      });
      console.log(JSON.stringify({ ok: true, phase: st.phase, delivery: st.delivery }));
      return;
    }
    case "finish-mr-fix": {
      const res = finishMrFixBatch(requireStr(f, "dir"), {
        batchId: optStr(f, "batch"),
        commitSha: optStr(f, "sha"),
        reportPath: optStr(f, "report"),
        reusedPass: f["reused-pass"] === true,
        summary: optStr(f, "summary"),
      });
      console.log(JSON.stringify(res));
      if (!res.ok) process.exit(1);
      return;
    }
    case "fail-mr-fix": {
      const res = failMrFixBatch(requireStr(f, "dir"), {
        batchId: optStr(f, "batch"),
        reason: requireStr(f, "reason"),
        summary: optStr(f, "summary"),
      });
      console.log(JSON.stringify(res));
      if (!res.ok) process.exit(1);
      return;
    }
    case "cleanup-reviewer": {
      const res = cleanupReviewerSubtree({
        dir: requireStr(f, "dir"),
        reviewerId: requireStr(f, "reviewer"),
        workerId: optStr(f, "worker"),
        hcBin: optStr(f, "hc-bin"),
      });
      console.log(JSON.stringify(res));
      if (!res.ok) process.exit(1);
      return;
    }
    case "inspect": {
      const res = inspectRecovery(
        requireStr(f, "dir"),
        typeof f.worktree === "string" ? f.worktree : undefined,
      );
      console.log(JSON.stringify(res));
      return;
    }
    default:
      console.error(`未知 review 子命令: ${sub}`);
      process.exit(2);
  }
}

function cleanupResources(row: any, clearArtifactsState = false): void {
  const dir = bindingArtifactDir(row.id, ARTIFACTS_ROOT);
  const rmRes = cleanupBindingTerminals(row, hcLsAll());
  if (!rmRes.ok) {
    console.error(`[warn] 会话树未完全清理，已保留失败子节点及其祖先以供重试: failed=${JSON.stringify(rmRes.failed)}`);
  }
  cleanupTmpArtifacts(row.ident);

  if (clearArtifactsState && fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir)) {
      if (
        entry === "state.json"
        || entry === "resume-context.json"
        || entry.startsWith("report-")
        || entry.startsWith("request-")
        || entry.startsWith("batch-")
      ) {
        try { fs.unlinkSync(path.join(dir, entry)); } catch { /* 忽略 */ }
      }
    }
  }

  if (fs.existsSync(row.repo_dir)) {
    Bun.spawnSync(["git", "-C", row.repo_dir, "worktree", "remove", "--force", row.worktree_path], { stdout: "pipe", stderr: "pipe", timeout: 30000 });
    Bun.spawnSync(["git", "-C", row.repo_dir, "worktree", "prune"], { stdout: "pipe", stderr: "pipe", timeout: 30000 });
    Bun.spawnSync(["git", "-C", row.repo_dir, "branch", "-D", row.branch], { stdout: "pipe", stderr: "pipe", timeout: 30000 });
  }
  if (row.is_app) cleanupTempSimulators(row.ident);
}

function getBinding(db: Database, id: number): any | null {
  return db.query("SELECT * FROM work_bindings WHERE id = ?").get(id) ?? null;
}

function cmdLs(): void {
  const db = openDb();
  const rows = db.query(
    "SELECT id, ident, repo_name, status, mr_iid, is_app, plane_workspace AS ws, "
    + "COALESCE(needs_human, 0) AS needs_human, COALESCE(fail_reason, '') AS fail_reason "
    + "FROM work_bindings ORDER BY id DESC LIMIT 20").all() as any[];
  console.log(
    `${"ID".padEnd(5)} ${"IDENT".padEnd(24)} ${"REPO".padEnd(20)} ${"STATUS".padEnd(10)} ${"PHASE".padEnd(16)} ${"MR".padEnd(7)} ${"APP".padEnd(4)} ${"WS".padEnd(10)} REASON`);
  console.log("-".repeat(118));
  for (const r of rows) {
    const st = readLoopState(bindingArtifactDir(r.id, ARTIFACTS_ROOT));
    const phase = st
      ? (st.mr_fix && (st.mr_fix.status === "in_progress" || st.mr_fix.status === "prepared" || st.mr_fix.status === "needs_human")
        ? `mr_fix(R${st.mr_fix.round || 1})`
        : `${st.phase}${st.round ? `(R${st.round})` : ""}`)
      : "-";
    const mr = r.mr_iid ? `!${r.mr_iid}` : "-";
    const app = r.is_app === 1 ? "1" : (r.is_app === 0 ? "0" : "?");
    const reason = r.fail_reason || (r.needs_human ? "needs_human" : "");
    console.log(
      `${String(r.id).padEnd(5)} ${String(r.ident).padEnd(24)} ${String(r.repo_name).padEnd(20)} `
      + `${String(r.status).padEnd(10)} ${phase.padEnd(16)} ${mr.padEnd(7)} ${app.padEnd(4)} ${String(r.ws ?? "").padEnd(10)} ${reason}`);
  }
}

function cmdReports(bindingId: number): void {
  const db = openDb();
  const row = getBinding(db, bindingId);
  if (!row) { console.error(`未找到绑定 ID: ${bindingId}`); process.exit(1); }
  const dir = bindingArtifactDir(bindingId, ARTIFACTS_ROOT);
  const artifacts = listBindingArtifacts(dir);
  const st = artifacts.state;

  console.log(`Binding #${row.id} (${row.ident}) status=${row.status} trunk=${row.trunk || "-"} `
    + `needs_human=${row.needs_human ?? 0} fail_reason=${row.fail_reason || "-"}`);
  if (st) {
    console.log(`协议状态: phase=${st.phase} round=${st.round}/${st.max_rounds} attempt=${st.attempt} `
      + `errors=${st.error_count}/${st.max_errors} worker=${st.worker_terminal_id || "-"} reviewer=${st.reviewer_terminal_id || "-"}`);
    if (st.idle_window) {
      const iw = st.idle_window;
      console.log(`空闲窗口: timeout=${iw.timeout_sec}s deadline=${new Date(iw.deadline_at * 1000).toISOString()} `
        + `recycled=${iw.recycled_at ? `${iw.recycle_reason || "yes"}` : "active"}`);
    }
    if (st.mr_fix) {
      const mf = st.mr_fix;
      console.log(
        `MR 返修批次: ${mf.batch_id} mode=${mf.mode} status=${mf.status} round=${mf.round || 0}/${mf.max_rounds || "-"} `
        + `attempt=${mf.attempt || 0} base=${mf.baseline_sha || "-"} sha=${mf.commit_sha || "-"}`,
      );
    }
    if (st.last_passed_sha) {
      console.log(`最近有效 PASS: ${st.last_passed_sha} (${st.last_passed_report_path || "-"})`);
    }
  } else {
    console.log("协议状态: （无 state.json，可能为历史工单）");
  }
  if (artifacts.batches.length) {
    console.log(`\nMR 批次文件 (${artifacts.batches.length}):`);
    for (const bat of artifacts.batches) {
      console.log(`- ${bat.batch_id} mode=${bat.mode} status=${bat.status} round=${bat.round || 0}/${bat.max_rounds || "-"}`);
    }
  }
  if (artifacts.resumeContext) {
    const rc = artifacts.resumeContext;
    console.log(`续接记录: mr=!${rc.mr_iid ?? "-"} branch=${rc.branch} sha=${rc.last_commit_sha || "-"} worktree=${rc.worktree_path}`);
  }
  const notes = db.query(
    "SELECT id, author, file_loc, note, handled, created_at FROM review_notes WHERE binding_id = ? ORDER BY id ASC",
  ).all(bindingId) as any[];
  if (notes.length) {
    console.log(`\nMR 评论 (${notes.length}):`);
    for (const n of notes) {
      console.log(`- #${n.id} [${n.handled ? "已处理" : "待处理"}] @${n.author}${n.file_loc ? ` (${n.file_loc})` : ""}: ${n.note}`);
    }
  }
  if (!artifacts.reports.length) {
    console.log("（暂无验收报告文件）");
  } else {
    for (const rep of artifacts.reports) {
      console.log(`\n--- ${rep.name} ---`);
      console.log(rep.content.trim());
    }
  }
  if (artifacts.archivedLogs.length) {
    console.log(`\n归档日志 (${artifacts.archivedLogs.length}): ${artifacts.archivedLogs.map(l => l.name).join(", ")}`);
  }
}

function cmdLog(bindingId: number): void {
  const db = openDb();
  const row = getBinding(db, bindingId);
  if (!row) { console.error(`未找到绑定 ID: ${bindingId}`); process.exit(1); }
  const p = Bun.spawnSync([HC, "read", row.hc_session, "--lines", "120"],
    { stdout: "inherit", stderr: "inherit" } as any);
  process.exit(p.exitCode ?? 0);
}

function cmdRetry(bindingId: number): void {
  const db = openDb();
  const row = getBinding(db, bindingId);
  if (!row) { console.error(`未找到绑定 ID: ${bindingId}`); process.exit(1); }
  if (row.status === "working" || row.status === "publishing") {
    console.error(`绑定 ${bindingId} 正在 ${row.status}，如需终止请先 hc kill ${row.hc_session}`);
    process.exit(1);
  }
  cleanupResources(row, true);
  db.query("UPDATE work_bindings SET status = 'queued', started_at = NULL, working_started_at = NULL, "
    + "gitlab_project_id = NULL, mr_iid = NULL, mr_url = '', fail_reason = '', needs_human = 0 "
    + "WHERE id = ?").run(bindingId);
  db.query("UPDATE review_notes SET handled = 1 WHERE binding_id = ?").run(bindingId);
  // 重跑视为新一轮：清除该绑定的通知去重记录，再次交付或失败时重新提醒。旧库可能尚无此表。
  try { db.query("DELETE FROM notifications WHERE binding_id = ?").run(bindingId); } catch { /* 表不存在 */ }
  console.log(`[retry] 绑定 ${bindingId}（${row.ident}）已归档并清理旧现场，重新入队。`);
}

function cmdClean(bindingId: number): void {
  const db = openDb();
  const row = getBinding(db, bindingId);
  if (!row) { console.error(`未找到绑定 ID: ${bindingId}`); process.exit(1); }
  cleanupResources(row, false);
  db.query("UPDATE work_bindings SET status = 'closed' WHERE id = ?").run(bindingId);
  db.query("UPDATE review_notes SET handled = 1 WHERE binding_id = ?").run(bindingId);
  console.log(`[clean] 绑定 ${bindingId}（${row.ident}）已归档日志并清理 worktree/会话树，标为 closed。`);
}

async function cmdSync(): Promise<void> {
  const { initDb } = await import("../src/db");
  const { GITLAB_URL, GITLAB_TOKEN } = await import("../src/config");
  const { syncMrStates } = await import("../src/sync");
  if (!GITLAB_URL || !GITLAB_TOKEN) {
    console.error("未取到 GITLAB_URL/GITLAB_TOKEN（环境变量、.env.local 或 HERDR_ENV_FILE 指向的 .env）");
    process.exit(1);
  }
  initDb();
  const fixed = await syncMrStates(GITLAB_URL, GITLAB_TOKEN);
  console.log(fixed < 0 ? "[sync] GitLab 未配置，跳过"
    : fixed === 0 ? "[sync] 所有 mr_open 绑定与 GitLab 状态一致，无需修正"
    : `[sync] 已对账修正 ${fixed} 条绑定`);
}

function main(): void {
  const args = Bun.argv.slice(2);
  const [cmd, idStr] = args;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(readmeText());
    return;
  }
  if (cmd === "review") {
    cmdReview(args.slice(1)).catch(e => { console.error("[review-error]", e); process.exit(1); });
    return;
  }
  const id = Number(idStr);
  if (cmd === "ls") { cmdLs(); return; }
  if (cmd === "sync") {
    cmdSync().catch(e => { console.error("[sync-error]", e); process.exit(1); });
    return;
  }
  if (["reports", "rounds", "log", "retry", "clean"].includes(cmd) && args.length === 2 && Number.isFinite(id)) {
    ({ reports: cmdReports, rounds: cmdReports, log: cmdLog, retry: cmdRetry, clean: cmdClean } as any)[cmd](id);
    return;
  }
  console.error("参数错误。用法: herdr-ctl <ls | sync | reports <id> | log <id> | retry <id> | clean <id> | review ...>");
  process.exit(1);
}

function readmeText(): string {
  return `用法: herdr-ctl <ls | sync | reports <id> | log <id> | retry <id> | clean <id> | review ...>
  ls              最近 20 条绑定、状态与协议阶段
  sync            MR 状态对账：mr_open 绑定与 GitLab 实际状态不符的补收尾
  reports <id>    查看工单目录中的验收状态、报告与归档日志（rounds 为兼容别名）
  log <id>        读取该绑定对应 hc 会话的最后 120 行日志
  retry <id>      归档日志并清理旧现场（会话树/worktree/分支/模拟器）后重新入队
  clean <id>      放弃该任务：归档日志并清理后标为 closed
  review <subcmd> 验收协议 CLI（零 SQLite 读写，供 plane-worker 调用）`;
}

main();
