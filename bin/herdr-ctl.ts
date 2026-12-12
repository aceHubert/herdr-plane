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
 *
 * GitLab MR 写出口（供开发 Agent 与 merge-reviewer 调用）:
 *   herdr-ctl mr create|comment ...              开发角色：创建 MR、返修完成后在 MR 下回复
 *   herdr-ctl mr merge|request-changes|escalate  合并审核角色，写前复核 DB/GitLab/人类活动
 *   herdr-ctl mr resume --binding <id>          人工处理后恢复原 MR 独立审核
 */
import { Database } from "bun:sqlite";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { cleanupBindingTerminals, cleanupTempSimulators, cleanupTmpArtifacts, hasUnclaimedWorkspace } from "../src/cleanup";
import { ARTIFACTS_ROOT, HC } from "../src/config";
import { createTables } from "../src/db";
import { resumeAutoReview } from "../src/auto-review-resume";
import { hcLsAll } from "../src/hc";
import {
  createMergeRequest,
  createMergeRequestReply,
  createMergeReviewNote,
  evaluateMergeReviewCiGate,
  getMergeRequestHumanActivity,
  getMergeRequestReviewState,
  mergeMergeRequest,
  mergeReadiness,
  resolveGitlabProjectId,
} from "../src/gitlab";
import {
  bindingArtifactDir,
  cleanupReviewerSubtree,
  evaluateBatchReviewScope,
  failMrFixBatch,
  finishMrFixBatch,
  inspectRecovery,
  listBindingArtifacts,
  markAutoReviewAborted,
  prepareDelivery,
  readLoopState,
  recordAutoReviewVerdict,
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

/** 打开队列库并补建表结构（守护进程首次启动前库是空的，不建表会让 ls 等命令报 no such table）。 */
export function openDb(): Database {
  const db = new Database(DB_PATH, { create: true });
  db.query("SELECT 1").get();
  createTables(db);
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
  if (hasUnclaimedWorkspace(row)) return;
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

const MERGE_REVIEW_PREFIX = "[Agent][Merge-Review]";

export type MrCommandResult = {
  exitCode: number;
  payload: Record<string, unknown>;
};

function mergeReviewBody(text: string): string {
  const body = text.trim();
  return body.startsWith(MERGE_REVIEW_PREFIX) ? body : `${MERGE_REVIEW_PREFIX} ${body}`;
}

type MrPreflight =
  | {
      ok: true;
      row: any;
      dir: string;
      sha: string;
      mr: { iid: number; projectId: number; state: string; sha: string; webUrl: string };
    }
  | { ok: false; result: MrCommandResult };

/** CLI 立即停止当前审核。守护进程按该裁决回收终端、标记绑定并发送一次人工介入通知。 */
function stopMerge(dir: string, sha: string, reason: string, summary: string, extra: Record<string, unknown> = {}): MrCommandResult {
  const review = readLoopState(dir)?.auto_review;
  if (review?.status === "running" && review.head_sha === sha) {
    recordAutoReviewVerdict(dir, { sha, verdict: "needs_human", summary });
  }
  return { exitCode: 1, payload: { ok: false, needsHuman: true, reason, error: summary, ...extra } };
}

/** 所有 mr 写命令共用：DB 状态、待处理评论、GitLab 实时状态/SHA、人类评论与未解决讨论。 */
async function preflightMrWrite(db: Database, bindingId: number, sha: string, sub: string): Promise<MrPreflight> {
  const row = getBinding(db, bindingId);
  if (!row) {
    return { ok: false, result: { exitCode: 1, payload: { ok: false, error: `未找到绑定 ID: ${bindingId}` } } };
  }
  const dir = bindingArtifactDir(bindingId, ARTIFACTS_ROOT);
  if (row.status !== "mr_open" || Number(row.needs_human ?? 0) !== 0) {
    return {
      ok: false,
      result: {
        exitCode: 0,
        payload: { ok: false, skipped: true, reason: "binding_not_mr_open", status: row.status, needsHuman: row.needs_human ?? 0 },
      },
    };
  }
  const pending = db.query(
    "SELECT COUNT(*) AS c FROM review_notes WHERE binding_id = ? AND handled = 0",
  ).get(bindingId) as any;
  if (Number(pending?.c ?? 0) > 0) {
    return {
      ok: false,
      result: { exitCode: 0, payload: { ok: false, skipped: true, reason: "pending_review_notes" } },
    };
  }
  const projectId = Number(row.gitlab_project_id ?? 0);
  const mrIid = Number(row.mr_iid ?? 0);
  if (!projectId || !mrIid) {
    return {
      ok: false,
      result: { exitCode: 1, payload: { ok: false, error: "绑定缺少 gitlab_project_id 或 mr_iid" } },
    };
  }

  const live = await getMergeRequestReviewState({ projectId, mrIid });
  if (!live.ok) {
    return {
      ok: false,
      result: { exitCode: 1, payload: { ok: false, error: `GitLab MR 查询失败: ${live.error}`, status: live.status } },
    };
  }
  if (live.mr.state !== "opened") {
    markAutoReviewAborted(dir, { reason: `mr_${live.mr.state || "closed"}` });
    return {
      ok: false,
      result: {
        exitCode: 0,
        payload: { ok: false, skipped: true, reason: `mr_${live.mr.state || "closed"}`, state: live.mr.state },
      },
    };
  }
  if (!sha.trim() || live.mr.sha.trim() !== sha.trim()) {
    return {
      ok: false,
      result: {
        exitCode: 0,
        payload: {
          ok: false,
          skipped: true,
          reason: "sha_mismatch",
          expected: sha.trim(),
          actual: live.mr.sha,
        },
      },
    };
  }

  const state = readLoopState(dir);
  if (state?.auto_review?.status === "needs_human") {
    return {
      ok: false,
      result: { exitCode: 0, payload: { ok: false, skipped: true, reason: "auto_review_needs_human", needsHuman: true } },
    };
  }
  const review = state?.auto_review;
  const caller = process.env.HC_TERMINAL_ID?.trim();
  if (review?.status !== "running" || review.head_sha !== sha.trim()
    || (caller && caller !== review.reviewer_terminal_id)) {
    return {
      ok: false,
      result: { exitCode: 0, payload: { ok: false, skipped: true, reason: "stale_reviewer" } },
    };
  }
  if (sub === "merge") {
    if (live.mr.draft || live.mr.workInProgress) {
      return {
        ok: false,
        result: { exitCode: 0, payload: { ok: false, skipped: true, reason: "mr_draft" } },
      };
    }
    const readiness = mergeReadiness(live.mr);
    if (readiness === "conflict") {
      return {
        ok: false,
        result: stopMerge(dir, sha.trim(), "mr_conflict", "合并前复核发现 MR 冲突，需人工介入"),
      };
    }
    if (readiness === "wait") {
      return {
        ok: false,
        result: { exitCode: 0, payload: { ok: false, skipped: true, reason: "merge_status_pending" } },
      };
    }
    if (live.mr.headPipeline) {
      const ciGate = evaluateMergeReviewCiGate(live.mr);
      if (ciGate === "fail") {
        const ciStatus = live.mr.headPipeline.status;
        return {
          ok: false,
          result: stopMerge(dir, sha.trim(), "ci_not_success", `合并前 CI 未通过（${ciStatus}），需人工介入`, { ciStatus }),
        };
      }
      if (ciGate === "wait") {
        return {
          ok: false,
          result: {
            exitCode: 0,
            payload: {
              ok: false,
              skipped: true,
              reason: "ci_not_success",
              ciStatus: live.mr.headPipeline.status,
            },
          },
        };
      }
    }
    if (readiness === "blocked") {
      const status = live.mr.detailedMergeStatus || live.mr.mergeStatus;
      return {
        ok: false,
        result: stopMerge(dir, sha.trim(), "mr_blocked", `GitLab 阻止合并（${status}），需人工介入`),
      };
    }
  }

  const since = state?.auto_review?.ready_at ?? 0;
  const human = await getMergeRequestHumanActivity({ projectId, mrIid, since });
  const latest = readLoopState(dir)?.auto_review;
  if (latest?.status !== "running" || latest.reviewer_terminal_id !== review.reviewer_terminal_id
    || latest.started_at !== review.started_at || latest.head_sha !== review.head_sha) {
    return {
      ok: false,
      result: { exitCode: 0, payload: { ok: false, skipped: true, reason: "stale_reviewer" } },
    };
  }
  if (!human.ok) {
    return {
      ok: false,
      result: { exitCode: 1, payload: { ok: false, error: `GitLab 人类活动查询失败: ${human.error}` } },
    };
  }
  if (human.hasHumanNote || human.hasUnresolvedDiscussion) {
    markAutoReviewAborted(dir, { reason: human.hasUnresolvedDiscussion ? "human_discussion" : "human_activity" });
    return {
      ok: false,
      result: {
        exitCode: 0,
        payload: {
          ok: false,
          skipped: true,
          reason: human.hasUnresolvedDiscussion ? "human_discussion" : "human_activity",
          humanNotes: human.humanNotes.length,
          unresolvedDiscussions: human.unresolvedDiscussionCount,
        },
      },
    };
  }

  return {
    ok: true,
    row,
    dir,
    sha: sha.trim(),
    mr: {
      iid: mrIid,
      projectId,
      state: live.mr.state,
      sha: live.mr.sha,
      webUrl: live.mr.webUrl,
    },
  };
}

/** 创建交付 MR 的 CLI 实现，项目 ID 优先读取绑定，缺失时根据仓库 remote 查询。 */
async function executeMrCreateCommand(
  flags: Record<string, string | boolean>,
): Promise<MrCommandResult> {
  const bindingId = requireInt(flags, "binding");
  const title = requireStr(flags, "title");
  const descriptionFile = requireStr(flags, "description-file");
  let description: string;
  try {
    description = fs.readFileSync(descriptionFile, "utf8").trim();
  } catch (e) {
    return {
      exitCode: 1,
      payload: {
        ok: false,
        error: `读取 --description-file 失败: ${e instanceof Error ? e.message : String(e)}`,
      },
    };
  }
  if (!description) {
    return { exitCode: 2, payload: { ok: false, error: "--description-file 内容为空" } };
  }

  const db = openDb();
  try {
    const row = getBinding(db, bindingId);
    if (!row) {
      return { exitCode: 1, payload: { ok: false, error: `未找到绑定 ID: ${bindingId}` } };
    }
    if (row.mr_iid) {
      return {
        exitCode: 0,
        payload: {
          ok: true,
          action: "already_recorded",
          binding: bindingId,
          iid: Number(row.mr_iid),
          mr: Number(row.mr_iid),
          mrUrl: String(row.mr_url ?? ""),
          projectId: Number(row.gitlab_project_id ?? 0),
        },
      };
    }

    const repoDir = String(row.repo_dir ?? "").trim();
    const repoName = String(row.repo_name ?? "").trim();
    const sourceBranch = String(row.branch ?? "").trim();
    const targetBranch = String(row.trunk ?? "").trim();
    if (!repoName || !sourceBranch || !targetBranch) {
      return {
        exitCode: 1,
        payload: { ok: false, error: "绑定缺少 repo_name、branch 或 trunk" },
      };
    }

    const projectId = Number(row.gitlab_project_id ?? 0)
      || await resolveGitlabProjectId(repoDir, repoName);
    if (!projectId) {
      return {
        exitCode: 1,
        payload: { ok: false, error: `无法解析 GitLab 项目 ID: ${repoName}` },
      };
    }
    const created = await createMergeRequest({
      projectId,
      sourceBranch,
      targetBranch,
      title,
      description,
    });
    if (!created.ok) {
      return {
        exitCode: 1,
        payload: { ok: false, error: `创建 GitLab MR 失败: ${created.error}`, status: created.status },
      };
    }
    return {
      exitCode: 0,
      payload: {
        ok: true,
        action: "created",
        binding: bindingId,
        iid: created.iid,
        mr: created.iid,
        mrUrl: created.webUrl,
        projectId: created.projectId,
      },
    };
  } finally {
    db.close();
  }
}

/** 开发 Agent 的 MR 回复出口：按绑定定位已创建的 MR，用开发角色 Token 发表以 [Agent] 开头的评论
 * （MR 评论返修完成后向 MR 说明本批修改与验收结果）。不要求绑定处于 mr_open，也不消耗待处理评论。 */
async function executeMrCommentCommand(
  flags: Record<string, string | boolean>,
): Promise<MrCommandResult> {
  const bindingId = requireInt(flags, "binding");
  const bodyFile = optStr(flags, "body-file");
  let body: string;
  if (bodyFile) {
    try {
      body = fs.readFileSync(bodyFile, "utf8").trim();
    } catch (e) {
      return {
        exitCode: 1,
        payload: { ok: false, error: `读取 --body-file 失败: ${e instanceof Error ? e.message : String(e)}` },
      };
    }
  } else {
    const inline = optStr(flags, "body");
    if (inline === undefined) {
      return { exitCode: 2, payload: { ok: false, error: "缺少参数 --body-file 或 --body" } };
    }
    body = inline;
  }
  if (!body) {
    return { exitCode: 2, payload: { ok: false, error: "--body-file 或 --body 内容为空" } };
  }

  const db = openDb();
  try {
    const row = getBinding(db, bindingId);
    if (!row) {
      return { exitCode: 1, payload: { ok: false, error: `未找到绑定 ID: ${bindingId}` } };
    }
    const projectId = Number(row.gitlab_project_id ?? 0);
    const mrIid = Number(row.mr_iid ?? 0);
    if (!projectId || !mrIid) {
      return { exitCode: 1, payload: { ok: false, error: "绑定缺少 gitlab_project_id 或 mr_iid（MR 尚未创建）" } };
    }
    const posted = await createMergeRequestReply({ projectId, mrIid, body });
    if (!posted.ok) {
      return { exitCode: 1, payload: { ok: false, error: `评论发表失败: ${posted.error}`, status: posted.status } };
    }
    return {
      exitCode: 0,
      payload: {
        ok: true,
        action: "commented",
        binding: bindingId,
        iid: mrIid,
        mr: mrIid,
        mrUrl: String(row.mr_url ?? ""),
        projectId,
        noteId: posted.noteId,
      },
    };
  } finally {
    db.close();
  }
}

/** herdr-ctl mr 子命令的可测试实现。 */
export async function executeMrCommand(args: string[]): Promise<MrCommandResult> {
  const [sub, ...rest] = args;
  const f = parseFlags(rest);
  if (!sub || sub === "-h" || sub === "--help") {
    return {
      exitCode: 0,
      payload: {
        ok: true,
        usage: [
          "herdr-ctl mr create --binding <id> --title <text> --description-file <path>",
          "herdr-ctl mr resume --binding <id>   （人工处理后恢复原 MR 独立审核）",
          "herdr-ctl mr comment --binding <id> --body-file <path>   （或 --body <text>；正文自动以 [Agent] 开头）",
          "herdr-ctl mr merge --binding <id> --sha <sha> --summary <text>",
          "herdr-ctl mr request-changes --binding <id> --sha <sha> --comment-file <path>",
          "herdr-ctl mr escalate --binding <id> --sha <sha> --reason <text>",
        ],
      },
    };
  }
  if (sub === "create") return executeMrCreateCommand(f);
  if (sub === "comment") return executeMrCommentCommand(f);
  if (sub === "resume") {
    const bindingId = requireInt(f, "binding");
    const db = openDb();
    try {
      const payload = await resumeAutoReview(db, bindingId);
      return { exitCode: payload.ok ? 0 : 1, payload };
    } finally {
      db.close();
    }
  }
  if (!["merge", "request-changes", "escalate"].includes(sub)) {
    return { exitCode: 2, payload: { ok: false, error: `未知 mr 子命令: ${sub}` } };
  }

  const bindingId = requireInt(f, "binding");
  const sha = requireStr(f, "sha");
  const db = openDb();
  try {
    const pre = await preflightMrWrite(db, bindingId, sha, sub);
    if (!pre.ok) return pre.result;

    const state = readLoopState(pre.dir);
    const reviewerId = (process.env.HC_TERMINAL_ID ?? state?.auto_review?.reviewer_terminal_id ?? "").trim();
    if (sub === "merge") {
      const summary = requireStr(f, "summary");
      const merged = await mergeMergeRequest({
        projectId: pre.mr.projectId,
        mrIid: pre.mr.iid,
        sha: pre.sha,
      });
      if (!merged.ok) {
        return stopMerge(pre.dir, pre.sha, "merge_failed",
          `GitLab 合并 MR 失败（HTTP ${merged.status}）：${merged.error}`, { status: merged.status });
      }
      if (!merged.merged) {
        return stopMerge(pre.dir, pre.sha, "merge_unconfirmed",
          `GitLab 未确认 MR 合并（状态 ${merged.state || "未知"}），请人工核实`);
      }

      const body = mergeReviewBody(summary);
      const note = await createMergeReviewNote({ projectId: pre.mr.projectId, mrIid: pre.mr.iid, body });
      const noteError = note.ok ? "" : `HTTP ${note.status}: ${note.error}`;
      recordAutoReviewVerdict(pre.dir, {
        sha: pre.sha,
        verdict: "merged",
        summary,
        feedback: noteError ? `${summary}\n通过评论发表失败: ${noteError}` : summary,
        reviewerTerminalId: reviewerId,
      });
      return {
        exitCode: 0,
        payload: {
          ok: true,
          action: "merged",
          binding: bindingId,
          mr: pre.mr.iid,
          sha: pre.sha,
          mergeCommitSha: merged.mergeCommitSha,
          ...(noteError ? { noteError } : {}),
        },
      };
    }

    if (sub === "request-changes") {
      const file = requireStr(f, "comment-file");
      let comment = "";
      try {
        comment = fs.readFileSync(file, "utf8").trim();
      } catch (e) {
        return {
          exitCode: 1,
          payload: { ok: false, error: `读取 --comment-file 失败: ${e instanceof Error ? e.message : String(e)}` },
        };
      }
      if (!comment) {
        return { exitCode: 2, payload: { ok: false, error: "--comment-file 内容为空" } };
      }
      const body = mergeReviewBody(comment);
      const note = await createMergeReviewNote({ projectId: pre.mr.projectId, mrIid: pre.mr.iid, body });
      if (!note.ok) {
        const failureSummary = `发表打回评论失败: ${note.error}`;
        try {
          recordAutoReviewVerdict(pre.dir, {
            sha: pre.sha,
            verdict: "needs_human",
            summary: failureSummary,
            feedback: `GitLab 评论 API 失败 (HTTP ${note.status}): ${note.error}`,
            reviewerTerminalId: reviewerId,
          });
        } catch { /* 状态写入失败不掩盖原始评论错误 */ }
        return {
          exitCode: 1,
          payload: { ok: false, error: failureSummary, status: note.status, needsHuman: true },
        };
      }
      recordAutoReviewVerdict(pre.dir, {
        sha: pre.sha,
        verdict: "changes_requested",
        summary: comment.split("\n").find(Boolean)?.slice(0, 300) ?? "changes requested",
        feedback: comment,
        reviewerTerminalId: reviewerId,
      });
      return {
        exitCode: 0,
        payload: { ok: true, action: "changes_requested", binding: bindingId, mr: pre.mr.iid, sha: pre.sha },
      };
    }

    const reason = requireStr(f, "reason");
    const body = mergeReviewBody(reason);
    const note = await createMergeReviewNote({ projectId: pre.mr.projectId, mrIid: pre.mr.iid, body });
    if (!note.ok) {
      const failureSummary = `发表升级评论失败: ${note.error}`;
      try {
        recordAutoReviewVerdict(pre.dir, {
          sha: pre.sha,
          verdict: "needs_human",
          summary: failureSummary,
          feedback: `GitLab 评论 API 失败 (HTTP ${note.status}): ${note.error}`,
          reviewerTerminalId: reviewerId,
        });
      } catch { /* 状态写入失败不掩盖原始评论错误 */ }
      return {
        exitCode: 1,
        payload: { ok: false, error: failureSummary, status: note.status, needsHuman: true },
      };
    }
    recordAutoReviewVerdict(pre.dir, {
      sha: pre.sha,
      verdict: "needs_human",
      summary: reason,
      feedback: reason,
      reviewerTerminalId: reviewerId,
    });
    return {
      exitCode: 0,
      payload: { ok: true, action: "needs_human", binding: bindingId, mr: pre.mr.iid, sha: pre.sha },
    };
  } finally {
    db.close();
  }
}

async function cmdMr(args: string[]): Promise<void> {
  const result = await executeMrCommand(args);
  console.log(JSON.stringify(result.payload));
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}

function cmdLs(): void {
  const db = openDb();
  const rows = db.query(
    "SELECT id, ident, repo_name, status, mr_iid, is_app, plane_workspace AS ws, "
    + "COALESCE(needs_human, 0) AS needs_human, COALESCE(fail_reason, '') AS fail_reason "
    + "FROM work_bindings ORDER BY id DESC LIMIT 20").all() as any[];
  console.log(
    `${"ID".padEnd(5)} ${"IDENT".padEnd(24)} ${"REPO".padEnd(20)} ${"STATUS".padEnd(10)} ${"PHASE".padEnd(16)} ${"AUTO".padEnd(16)} ${"MR".padEnd(7)} ${"APP".padEnd(4)} ${"WS".padEnd(10)} REASON`);
  console.log("-".repeat(136));
  for (const r of rows) {
    const st = readLoopState(bindingArtifactDir(r.id, ARTIFACTS_ROOT));
    const phase = st
      ? (st.mr_fix && (st.mr_fix.status === "in_progress" || st.mr_fix.status === "prepared" || st.mr_fix.status === "needs_human")
        ? `mr_fix(R${st.mr_fix.round || 1})`
        : `${st.phase}${st.round ? `(R${st.round})` : ""}`)
      : "-";
    const auto = st?.auto_review
      ? `${st.auto_review.status}(R${st.auto_review.round})`
      : "-";
    const mr = r.mr_iid ? `!${r.mr_iid}` : "-";
    const app = r.is_app === 1 ? "1" : (r.is_app === 0 ? "0" : "?");
    const reason = r.fail_reason || (r.needs_human ? "needs_human" : "");
    console.log(
      `${String(r.id).padEnd(5)} ${String(r.ident).padEnd(24)} ${String(r.repo_name).padEnd(20)} `
      + `${String(r.status).padEnd(10)} ${phase.padEnd(16)} ${auto.padEnd(16)} ${mr.padEnd(7)} ${app.padEnd(4)} ${String(r.ws ?? "").padEnd(10)} ${reason}`);
  }
}

function formatVerdictBadge(verdict: string): string {
  switch (verdict.toLowerCase()) {
    case "pass": return "✅ 通过";
    case "fail": return "❌ 未通过";
    case "merged": return "✅ 已合并";
    case "changes_requested": return "🔁 打回返修";
    case "needs_human": return "⚠️ 需人工";
    case "aborted": return "⏹️ 已中止";
    default: return verdict;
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
    if (st.delivery) {
      console.log(`交付结论: ${formatVerdictBadge(st.delivery.verdict)} (R${st.delivery.round}, sha=${st.delivery.sha || "-"})`);
    }
    if (st.auto_review) {
      const ar = st.auto_review;
      console.log(
        `独立审核: status=${formatVerdictBadge(ar.status)} round=${ar.round} ready_at=${new Date(ar.ready_at * 1000).toISOString()} `
        + `sha=${ar.head_sha || "-"} reviewer=${ar.reviewer_terminal_id || "-"} reviewed=${ar.reviewed_shas.join(",") || "-"}`,
      );
      if (ar.feedback) console.log(`独立审核意见: ${ar.feedback}`);
      if (ar.history.length) {
        console.log(`独立审核历史 (${ar.history.length}):`);
        for (const h of ar.history) {
          console.log(`- R${h.round} ${formatVerdictBadge(h.verdict)} sha=${h.sha || "-"} reviewer=${h.reviewer_terminal_id || "-"} ${h.summary}`);
        }
      }
    }
    if (st.last_passed_sha) {
      console.log(`最近有效 ✅ 通过: ${st.last_passed_sha} (${st.last_passed_report_path || "-"})`);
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
  const cleanup = hasUnclaimedWorkspace(row) ? "已跳过未接管的工作区" : "已归档并清理旧现场";
  console.log(`[retry] 绑定 ${bindingId}（${row.ident}）${cleanup}，重新入队。`);
}

function cmdClean(bindingId: number): void {
  const db = openDb();
  const row = getBinding(db, bindingId);
  if (!row) { console.error(`未找到绑定 ID: ${bindingId}`); process.exit(1); }
  cleanupResources(row, false);
  db.query("UPDATE work_bindings SET status = 'closed' WHERE id = ?").run(bindingId);
  db.query("UPDATE review_notes SET handled = 1 WHERE binding_id = ?").run(bindingId);
  const cleanup = hasUnclaimedWorkspace(row) ? "已跳过未接管的工作区" : "已归档日志并清理 worktree/会话树";
  console.log(`[clean] 绑定 ${bindingId}（${row.ident}）${cleanup}，标为 closed。`);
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
  if (cmd === "mr") {
    cmdMr(args.slice(1)).catch(e => { console.error("[mr-error]", e); process.exit(1); });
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
  console.error("参数错误。用法: herdr-ctl <ls | sync | reports <id> | log <id> | retry <id> | clean <id> | review ... | mr ...>");
  process.exit(1);
}

function readmeText(): string {
  return `用法: herdr-ctl <ls | sync | reports <id> | log <id> | retry <id> | clean <id> | review ... | mr ...>
  ls              最近 20 条绑定、状态与协议阶段
  sync            MR 状态对账：mr_open 绑定与 GitLab 实际状态不符的补收尾
  reports <id>    查看工单目录中的验收状态、报告与归档日志（rounds 为兼容别名）
  log <id>        读取该绑定对应 hc 会话的最后 120 行日志
  retry <id>      归档日志并清理旧现场（会话树/worktree/分支/模拟器）后重新入队
  clean <id>      放弃该任务：归档日志并清理后标为 closed
  review <subcmd> 验收协议 CLI（零 SQLite 读写，供 plane-worker 调用）
  mr <subcmd>     GitLab MR 操作：create / comment / resume / merge / request-changes / escalate
  mr resume --binding <id>  人工处理后恢复原 MR 独立审核`;
}

if (import.meta.main) main();
