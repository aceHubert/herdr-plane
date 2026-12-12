/** 工单验收协议与排障材料存储（纯文件原子读写，严禁导入 db.ts，确保不读写 SQLite 逐轮状态）。 */
import fs from "node:fs";
import path from "node:path";
import { ARTIFACTS_ROOT, HC } from "./config";
import {
  buildSubtreeById,
  flattenSessionTree,
  hcLsAll,
  hcReadLog,
  isStrictDescendant,
  removeSubtreePostOrder,
  type HcTerminal,
} from "./hc";
import { sh } from "./sh";

export type LoopPhase =
  | "developing"
  | "awaiting_review"
  | "fixing"
  | "ready_to_publish"
  | "delivered"
  | "needs_human";

export type PendingReviewRequest = {
  batch_id?: string;
  round: number;
  attempt: number;
  sha: string;
  reviewer_id?: string;
  diff_base?: string;
  report_path: string;
  requested_at: number;
  deadline_at: number;
  timer_pid?: number | null;
  replaced_at?: number;
  replace_reason?: string;
};

export type FixState = {
  round: number;
  from_sha: string;
  new_sha?: string;
  report_path: string;
  started_at: number;
};

export type DeliveryState = {
  sha: string;
  verdict: "pass" | "fail";
  needs_human: boolean;
  round: number;
  report_path: string;
  mr_iid?: number;
  mr_url?: string;
  prepared_at: number;
};

export type ReviewHistoryEntry = {
  round: number;
  attempt: number;
  sha: string;
  verdict: "pass" | "fail";
  summary: string;
  report_path: string;
  handled_at: number;
};

export type AutoReviewVerdict = "merged" | "changes_requested" | "needs_human";
export type AutoReviewStatus = "waiting" | "running" | AutoReviewVerdict | "aborted";

export type AutoReviewHistoryEntry = {
  round: number;
  sha: string;
  verdict: AutoReviewVerdict | "aborted";
  summary: string;
  reviewer_terminal_id: string;
  started_at?: number | null;
  finished_at: number;
};

/** 独立合并审核状态：只落在工单目录 state.json，不写 SQLite。 */
export type AutoReviewState = {
  status: AutoReviewStatus;
  ready_at: number;
  head_sha: string;
  round: number;
  reviewer_terminal_id: string;
  reviewed_shas: string[];
  started_at?: number | null;
  finished_at?: number | null;
  feedback?: string;
  abort_reason?: string;
  repair_injected_at?: number | null;
  /** 人工授权开启的新审核周期。原有裁决仍保留在 history 中。 */
  resumed_at?: number;
  history: AutoReviewHistoryEntry[];
};

export type IdleWindowState = {
  started_at: number;
  deadline_at: number;
  timeout_sec: number;
  worker_terminal_id: string;
  recycled_at?: number | null;
  recycle_reason?: string;
};

export type MrFixBatchState = {
  batch_id: string;
  note_ids: number[];
  mode: "reuse" | "respawn";
  status: "prepared" | "in_progress" | "completed" | "needs_human" | "aborted";
  mr_iid?: number | null;
  mr_url?: string;
  branch?: string;
  trunk?: string;
  worktree_path?: string;
  review_template: string;
  max_rounds: number;
  max_errors: number;
  review_timeout_sec: number;
  baseline_sha: string;
  baseline_report_path: string;
  worker_terminal_id: string;
  reviewer_terminal_id: string;
  round: number;
  attempt: number;
  error_count: number;
  pending_request: PendingReviewRequest | null;
  replaced_requests: PendingReviewRequest[];
  processed: string[];
  fix_state: FixState | null;
  history: ReviewHistoryEntry[];
  dispatched_at: number;
  completed_at?: number | null;
  commit_sha?: string;
  passed_report_path?: string;
  summary?: string;
  last_error?: string;
};

export type BatchSummaryEntry = {
  batch_id: string;
  status: MrFixBatchState["status"];
  round: number;
  commit_sha?: string;
  passed_report_path?: string;
  completed_at: number;
};

export type ResumeContext = {
  binding_id: number;
  ident: string;
  mr_iid: number | null;
  mr_url: string;
  branch: string;
  trunk: string;
  worktree_path: string;
  last_commit_sha: string;
  needs_human: boolean;
  report_paths: string[];
  archived_log_paths: string[];
  last_summary: string;
  updated_at: number;
  recycled_at?: number | null;
  recycle_reason?: string;
};

export type ReviewLoopState = {
  version: 2;
  binding_id: number;
  ident: string;
  trunk: string;
  branch: string;
  worktree_path: string;
  review_template: string;
  max_rounds: number;
  max_errors: number;
  review_timeout_sec: number;
  worker_terminal_id: string;
  reviewer_terminal_id: string;
  phase: LoopPhase;
  round: number;
  attempt: number;
  error_count: number;
  pending_request: PendingReviewRequest | null;
  processed: string[];
  fix_state: FixState | null;
  delivery: DeliveryState | null;
  last_passed_sha?: string;
  last_passed_report_path?: string;
  idle_window?: IdleWindowState | null;
  /** 会话可能提前释放，工作树回收成功后单独记账。 */
  worktree_recycled_at?: number;
  mr_fix?: MrFixBatchState | null;
  auto_review?: AutoReviewState | null;
  batch_history?: BatchSummaryEntry[];
  resume_context?: ResumeContext | null;
  last_error: string;
  history: ReviewHistoryEntry[];
  updated_at: number;
};

export type ParsedStage2Report =
  | {
      ok: true;
      bindingId?: number;
      batchId?: string;
      workItem?: string;
      round: number;
      attempt: number;
      commit: string;
      reviewer: string;
      verdict: "pass" | "fail";
      summary: string;
      issues: string;
    }
  | { ok: false; error: string };

const BLACKLIST_PATTERNS: RegExp[] = [
  /(^|\/)dist\//,
  /(^|\/)node_modules\//,
  /(^|\/)build\/DerivedData\//,
  /\.log$/i,
  /\.tmp$/i,
  /(^|\/)\.env($|\.(?!example$|sample$|template$)[^/]+$)/i,
];

export function bindingArtifactDir(bindingId: number, root = ARTIFACTS_ROOT): string {
  return path.join(root, `binding-${bindingId}`);
}

export function stateFilePath(dir: string): string {
  return path.join(dir, "state.json");
}

function safeKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

export function defaultReportPath(dir: string, round: number, attempt: number, batchId?: string): string {
  return batchId
    ? path.join(dir, `report-b${safeKey(batchId)}-r${round}-a${attempt}.md`)
    : path.join(dir, `report-r${round}-a${attempt}.md`);
}

export function requestFilePath(dir: string, round: number, attempt: number, batchId?: string): string {
  return batchId
    ? path.join(dir, `request-b${safeKey(batchId)}-r${round}-a${attempt}.json`)
    : path.join(dir, `request-r${round}-a${attempt}.json`);
}

export function batchFilePath(dir: string, batchId: string): string {
  return path.join(dir, `batch-${safeKey(batchId)}.json`);
}

export function atomicWriteFile(filePath: string, content: string): void {
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = path.join(parent, `.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`);
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

export function readLoopState(dir: string): ReviewLoopState | null {
  try {
    const raw = fs.readFileSync(stateFilePath(dir), "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return null;
    return data as ReviewLoopState;
  } catch {
    return null;
  }
}

export function writeLoopState(dir: string, state: ReviewLoopState): void {
  state.updated_at = Date.now() / 1000;
  atomicWriteFile(stateFilePath(dir), JSON.stringify(state, null, 2) + "\n");
}

export function initLoopState(
  dir: string,
  opts: {
    bindingId: number;
    ident: string;
    trunk: string;
    branch: string;
    worktreePath: string;
    reviewTemplate: string;
    maxRounds: number;
    maxErrors: number;
    reviewTimeoutSec: number;
  },
): ReviewLoopState {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  const state: ReviewLoopState = {
    version: 2,
    binding_id: opts.bindingId,
    ident: opts.ident,
    trunk: opts.trunk,
    branch: opts.branch,
    worktree_path: opts.worktreePath,
    review_template: opts.reviewTemplate,
    max_rounds: opts.maxRounds,
    max_errors: opts.maxErrors,
    review_timeout_sec: opts.reviewTimeoutSec,
    worker_terminal_id: "",
    reviewer_terminal_id: "",
    phase: "developing",
    round: 0,
    attempt: 0,
    error_count: 0,
    pending_request: null,
    processed: [],
    fix_state: null,
    delivery: null,
    last_passed_sha: "",
    last_passed_report_path: "",
    idle_window: null,
    mr_fix: null,
    auto_review: null,
    batch_history: [],
    resume_context: null,
    last_error: "",
    history: [],
    updated_at: Date.now() / 1000,
  };
  writeLoopState(dir, state);
  return state;
}

export function resumeContextFilePath(dir: string): string {
  return path.join(dir, "resume-context.json");
}

/** 若工单目录尚未建立 state.json（如历史绑定），补全最小协议状态避免空指针。 */
export function ensureLoopStateForBinding(
  dir: string,
  row: {
    id: number;
    ident: string;
    trunk?: string;
    branch: string;
    worktree_path: string;
    hc_session?: string;
    mr_iid?: number | null;
  },
  defaults?: { reviewTemplate?: string; maxRounds?: number; maxErrors?: number; reviewTimeoutSec?: number },
): ReviewLoopState {
  const existing = readLoopState(dir);
  if (existing) return existing;
  const st = initLoopState(dir, {
    bindingId: row.id,
    ident: row.ident,
    trunk: row.trunk || "",
    branch: row.branch || "",
    worktreePath: row.worktree_path || "",
    reviewTemplate: defaults?.reviewTemplate ?? "review-worker",
    maxRounds: defaults?.maxRounds ?? 3,
    maxErrors: defaults?.maxErrors ?? 2,
    reviewTimeoutSec: defaults?.reviewTimeoutSec ?? 900,
  });
  if (row.mr_iid) st.phase = "delivered";
  if (row.hc_session) st.worker_terminal_id = row.hc_session;
  writeLoopState(dir, st);
  return st;
}

/**
 * 确保 auto_review 处于等待态：同一 mr_open  episode / SHA 只保留首次 ready_at，
 * 守护进程重启或重复 Webhook 不会重置统一延时；新 SHA 或终态后的新一轮返修才重新计时。
 */
export function ensureAutoReviewReady(
  dir: string,
  params: { sha?: string | null; now?: number; reset?: boolean; resume?: boolean },
): AutoReviewState {
  const state = requireState(dir);
  const now = params.now ?? (Date.now() / 1000);
  const sha = (params.sha ?? "").trim();
  const prev = state.auto_review ?? null;
  const terminal = prev?.status === "merged" || prev?.status === "changes_requested"
    || prev?.status === "needs_human" || prev?.status === "aborted";
  const shaChanged = Boolean(prev && sha && prev.head_sha && prev.head_sha !== sha);
  const startNew = !prev || shaChanged || params.resume || Boolean(params.reset && terminal);

  if (!startNew && prev) {
    if (sha && !prev.head_sha) {
      prev.head_sha = sha;
      writeLoopState(dir, state);
    }
    return prev;
  }

  const next: AutoReviewState = {
    status: "waiting",
    ready_at: now,
    head_sha: sha || prev?.head_sha || "",
    round: params.resume ? 0 : prev?.round ?? 0,
    reviewer_terminal_id: "",
    reviewed_shas: params.resume ? [] : [...(prev?.reviewed_shas ?? [])],
    resumed_at: params.resume ? now : prev?.resumed_at,
    started_at: null,
    finished_at: null,
    feedback: "",
    abort_reason: "",
    repair_injected_at: null,
    history: [...(prev?.history ?? [])],
  };
  state.auto_review = next;
  writeLoopState(dir, state);
  return next;
}

/** 登记独立审核派发：轮次 +1、持久化终端 ID，重启后可继续监督。 */
export function recordAutoReviewDispatch(
  dir: string,
  params: { sha: string; round: number; reviewerTerminalId: string; now?: number },
): AutoReviewState {
  const state = requireState(dir);
  const now = params.now ?? (Date.now() / 1000);
  const prev = state.auto_review ?? ensureAutoReviewReady(dir, { sha: params.sha, now });
  const next: AutoReviewState = {
    ...prev,
    status: "running",
    head_sha: params.sha.trim() || prev.head_sha,
    round: Math.max(prev.round, params.round),
    reviewer_terminal_id: params.reviewerTerminalId.trim(),
    started_at: now,
    finished_at: null,
    feedback: "",
    abort_reason: "",
    repair_injected_at: null,
  };
  state.auto_review = next;
  writeLoopState(dir, state);
  return next;
}

/** 写入独立审核裁决并追加历史；保留 reviewer_terminal_id 供后续清理重试。 */
export function recordAutoReviewVerdict(
  dir: string,
  params: {
    sha: string;
    verdict: AutoReviewVerdict;
    summary: string;
    feedback?: string;
    reviewerTerminalId?: string;
    now?: number;
  },
): AutoReviewState {
  const state = requireState(dir);
  const now = params.now ?? (Date.now() / 1000);
  const prev = state.auto_review ?? ensureAutoReviewReady(dir, { sha: params.sha, now });
  const sha = params.sha.trim() || prev.head_sha;
  const entry: AutoReviewHistoryEntry = {
    round: prev.round,
    sha,
    verdict: params.verdict,
    summary: params.summary.trim(),
    reviewer_terminal_id: (params.reviewerTerminalId ?? prev.reviewer_terminal_id).trim(),
    started_at: prev.started_at ?? null,
    finished_at: now,
  };
  const next: AutoReviewState = {
    ...prev,
    status: params.verdict,
    head_sha: sha,
    reviewer_terminal_id: entry.reviewer_terminal_id,
    reviewed_shas: sha && !prev.reviewed_shas.includes(sha)
      ? [...prev.reviewed_shas, sha]
      : [...prev.reviewed_shas],
    finished_at: now,
    feedback: (params.feedback ?? params.summary).trim(),
    history: [...prev.history, entry],
  };
  state.auto_review = next;
  writeLoopState(dir, state);
  return next;
}

/** 人工 merged/closed 或人类评论抢占时中止自动审核；已成功 merged 的裁决不被覆盖。 */
export function markAutoReviewAborted(
  dir: string,
  params: { reason: string; now?: number },
): AutoReviewState | null {
  const state = readLoopState(dir);
  const prev = state?.auto_review;
  if (!state || !prev) return prev ?? null;
  if (prev.status === "merged" || prev.status === "aborted") return prev;
  const now = params.now ?? (Date.now() / 1000);
  const wasRunning = prev.status === "running";
  const next: AutoReviewState = {
    ...prev,
    status: "aborted",
    abort_reason: params.reason.trim() || "aborted",
    finished_at: now,
    history: wasRunning
      ? [...prev.history, {
          round: prev.round,
          sha: prev.head_sha,
          verdict: "aborted",
          summary: params.reason.trim() || "aborted",
          reviewer_terminal_id: prev.reviewer_terminal_id,
          started_at: prev.started_at ?? null,
          finished_at: now,
        }]
      : [...prev.history],
  };
  state.auto_review = next;
  writeLoopState(dir, state);
  return next;
}

/** 打回意见已注入 review_notes，避免调度循环重复插入。 */
export function markAutoReviewRepairInjected(
  dir: string,
  params: { now?: number },
): AutoReviewState | null {
  const state = readLoopState(dir);
  if (!state?.auto_review) return null;
  state.auto_review.repair_injected_at = params.now ?? (Date.now() / 1000);
  writeLoopState(dir, state);
  return state.auto_review;
}

/** 开启或延续主会话空闲窗口（preserveExisting=true 时保留已有未回收的 deadline_at）。 */
export function openIdleWindow(
  dir: string,
  params: {
    timeoutSec: number;
    workerTerminalId: string;
    now?: number;
    preserveExisting?: boolean;
  },
): ReviewLoopState {
  const state = requireState(dir);
  const now = params.now ?? (Date.now() / 1000);
  if (
    params.preserveExisting &&
    state.idle_window &&
    !state.idle_window.recycled_at &&
    Number.isFinite(state.idle_window.deadline_at)
  ) {
    if (params.workerTerminalId && state.idle_window.worker_terminal_id !== params.workerTerminalId) {
      state.idle_window.worker_terminal_id = params.workerTerminalId;
      state.worker_terminal_id = params.workerTerminalId;
      writeLoopState(dir, state);
    }
    return state;
  }

  const timeoutSec = Math.max(0, params.timeoutSec);
  state.phase = "delivered";
  state.worker_terminal_id = params.workerTerminalId || state.worker_terminal_id;
  state.idle_window = {
    started_at: now,
    deadline_at: now + timeoutSec,
    timeout_sec: timeoutSec,
    worker_terminal_id: state.worker_terminal_id,
    recycled_at: null,
  };
  writeLoopState(dir, state);
  return state;
}

/** 标记主会话已被回收并清空当前存活终端 ID（保留 resume_context）。 */
export function markIdleRecycled(
  dir: string,
  params: { reason: string; now?: number },
): ReviewLoopState | null {
  const state = readLoopState(dir);
  if (!state) return null;
  const now = params.now ?? (Date.now() / 1000);
  if (state.idle_window) {
    state.idle_window.recycled_at = now;
    state.idle_window.recycle_reason = params.reason;
  } else {
    state.idle_window = {
      started_at: now,
      deadline_at: now,
      timeout_sec: 0,
      worker_terminal_id: "",
      recycled_at: now,
      recycle_reason: params.reason,
    };
  }
  state.worker_terminal_id = "";
  state.reviewer_terminal_id = "";
  writeLoopState(dir, state);
  return state;
}

function syncBatchFile(dir: string, batch: MrFixBatchState): void {
  atomicWriteFile(batchFilePath(dir, batch.batch_id), JSON.stringify(batch, null, 2) + "\n");
}

export function readBatchFile(dir: string, batchId: string): MrFixBatchState | null {
  try {
    const raw = fs.readFileSync(batchFilePath(dir, batchId), "utf8");
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? (data as MrFixBatchState) : null;
  } catch {
    return null;
  }
}

/** 从 state 提取当前可信 PASS 基线（首次交付或历史批次中最新通过的 SHA）。 */
export function resolveTrustedBaseline(state: ReviewLoopState): { sha: string; reportPath: string } {
  if (state.last_passed_sha) {
    return { sha: state.last_passed_sha, reportPath: state.last_passed_report_path || "" };
  }
  if (state.delivery?.verdict === "pass" && !state.delivery.needs_human && state.delivery.sha) {
    return { sha: state.delivery.sha, reportPath: state.delivery.report_path || "" };
  }
  const passHist = [...(state.history ?? [])].reverse().find(h => h.verdict === "pass" && h.sha);
  if (passHist) {
    return { sha: passHist.sha, reportPath: passHist.report_path || "" };
  }
  return { sha: "", reportPath: "" };
}

/** 派发前落盘独立批次上下文，锁定本批验收配置与可信基线，轮次与尝试从 0 起算。 */
export function prepareMrFixBatch(
  dir: string,
  params: {
    batchId: string;
    noteIds: number[];
    mode: "reuse" | "respawn";
    workerTerminalId?: string;
    mrIid?: number | null;
    mrUrl?: string;
    branch?: string;
    trunk?: string;
    worktreePath?: string;
    reviewTemplate: string;
    maxRounds: number;
    maxErrors: number;
    reviewTimeoutSec: number;
    baselineSha?: string;
    baselineReportPath?: string;
    now?: number;
  },
): MrFixBatchState {
  const state = requireState(dir);
  const now = params.now ?? (Date.now() / 1000);
  const trusted = resolveTrustedBaseline(state);
  const baselineSha = params.baselineSha !== undefined ? params.baselineSha.trim() : trusted.sha;
  const baselineReport = params.baselineReportPath !== undefined
    ? params.baselineReportPath
    : (baselineSha === trusted.sha ? trusted.reportPath : "");

  const prevBatchReviewer =
    state.mr_fix?.reviewer_terminal_id?.trim()
    || state.mr_fix?.pending_request?.reviewer_id?.trim()
    || "";
  const preferredReviewer = prevBatchReviewer || state.reviewer_terminal_id || "";

  const batch: MrFixBatchState = {
    batch_id: params.batchId,
    note_ids: params.noteIds,
    mode: params.mode,
    status: "prepared",
    mr_iid: params.mrIid ?? state.delivery?.mr_iid ?? state.resume_context?.mr_iid ?? null,
    mr_url: params.mrUrl ?? state.delivery?.mr_url ?? state.resume_context?.mr_url ?? "",
    branch: params.branch ?? state.branch,
    trunk: params.trunk ?? state.trunk,
    worktree_path: params.worktreePath ?? state.worktree_path,
    review_template: params.reviewTemplate,
    max_rounds: params.maxRounds,
    max_errors: params.maxErrors,
    review_timeout_sec: params.reviewTimeoutSec,
    baseline_sha: baselineSha,
    baseline_report_path: baselineReport,
    worker_terminal_id: params.workerTerminalId ?? state.worker_terminal_id ?? "",
    reviewer_terminal_id: preferredReviewer,
    round: 0,
    attempt: 0,
    error_count: 0,
    pending_request: null,
    replaced_requests: [],
    processed: [],
    fix_state: null,
    history: [],
    dispatched_at: now,
    completed_at: null,
  };
  syncBatchFile(dir, batch);
  state.mr_fix = batch;
  writeLoopState(dir, state);
  return batch;
}

/** 派发确认后激活批次为 in_progress 并清空空闲窗口（不覆盖 Agent 已先写入的更新进度）。 */
export function activateMrFixBatch(
  dir: string,
  params: { batchId: string; workerTerminalId: string; now?: number },
): ReviewLoopState {
  const state = requireState(dir);
  const now = params.now ?? (Date.now() / 1000);
  const current = state.mr_fix?.batch_id === params.batchId ? state.mr_fix : null;
  if (current) {
    if (current.status === "prepared") {
      current.status = "in_progress";
      current.dispatched_at = now;
    }
    if (!current.worker_terminal_id && params.workerTerminalId) {
      current.worker_terminal_id = params.workerTerminalId;
    }
    if (params.workerTerminalId && (!state.worker_terminal_id || current.status === "in_progress")) {
      state.worker_terminal_id = params.workerTerminalId;
    }
    if (current.status === "in_progress") {
      state.idle_window = null;
    }
    syncBatchFile(dir, current);
    writeLoopState(dir, state);
    return state;
  }

  const prepared = readBatchFile(dir, params.batchId);
  const batch: MrFixBatchState = prepared ?? {
    batch_id: params.batchId,
    note_ids: [],
    mode: "reuse",
    status: "in_progress",
    branch: state.branch,
    trunk: state.trunk,
    worktree_path: state.worktree_path,
    review_template: state.review_template,
    max_rounds: state.max_rounds,
    max_errors: state.max_errors,
    review_timeout_sec: state.review_timeout_sec,
    baseline_sha: resolveTrustedBaseline(state).sha,
    baseline_report_path: resolveTrustedBaseline(state).reportPath,
    worker_terminal_id: params.workerTerminalId,
    reviewer_terminal_id: state.mr_fix?.reviewer_terminal_id || state.reviewer_terminal_id || "",
    round: 0,
    attempt: 0,
    error_count: 0,
    pending_request: null,
    replaced_requests: [],
    processed: [],
    fix_state: null,
    history: [],
    dispatched_at: now,
    completed_at: null,
  };
  if (batch.status === "prepared") {
    batch.status = "in_progress";
    batch.dispatched_at = now;
  }
  batch.worker_terminal_id = params.workerTerminalId;

  state.worker_terminal_id = params.workerTerminalId;
  state.idle_window = null;
  state.mr_fix = batch;
  syncBatchFile(dir, batch);
  writeLoopState(dir, state);
  return state;
}

export function abortPreparedMrFixBatch(
  dir: string,
  batchId: string,
  rollback?: { prevMrFix?: MrFixBatchState | null; prevIdleWindow?: IdleWindowState | null },
): void {
  const batch = readBatchFile(dir, batchId);
  if (batch && batch.status === "prepared") {
    batch.status = "aborted";
    batch.completed_at = Date.now() / 1000;
    syncBatchFile(dir, batch);
  }
  const state = readLoopState(dir);
  if (state && state.mr_fix?.batch_id === batchId && state.mr_fix.status === "prepared") {
    state.mr_fix = rollback?.prevMrFix ?? null;
    if (rollback && "prevIdleWindow" in rollback) {
      state.idle_window = rollback.prevIdleWindow ?? null;
    }
    writeLoopState(dir, state);
  }
}

/** 兼容简化入口：直接初始化并激活批次（已有 prepared 文件则激活）。 */
export function startMrFixBatch(
  dir: string,
  params: {
    batchId: string;
    noteIds: number[];
    mode: "reuse" | "respawn";
    workerTerminalId: string;
    now?: number;
  },
): ReviewLoopState {
  const state = requireState(dir);
  if (!readBatchFile(dir, params.batchId)) {
    prepareMrFixBatch(dir, {
      batchId: params.batchId,
      noteIds: params.noteIds,
      mode: params.mode,
      workerTerminalId: params.workerTerminalId,
      reviewTemplate: state.review_template,
      maxRounds: state.max_rounds,
      maxErrors: state.max_errors,
      reviewTimeoutSec: state.review_timeout_sec,
      now: params.now,
    });
  }
  return activateMrFixBatch(dir, {
    batchId: params.batchId,
    workerTerminalId: params.workerTerminalId,
    now: params.now,
  });
}

export type BatchScopeResult =
  | {
      mode: "reuse_pass";
      sha: string;
      baseline_sha: string;
      baseline_report_path: string;
      reason: string;
    }
  | {
      mode: "incremental";
      sha: string;
      diff_base: string;
      diff_range: string;
      baseline_report_path: string;
      reason: string;
    }
  | {
      mode: "full_mr";
      sha: string;
      diff_base: string;
      diff_range: string;
      baseline_report_path: string;
      reason: string;
    };

/** 判定本批验收范围：同 SHA 沿用 PASS、可信基线增量验收、或无可信基线走 MR 完整差异。 */
export function evaluateBatchReviewScope(
  dir: string,
  params: { batchId?: string; worktreePath?: string; currentSha?: string },
): BatchScopeResult {
  const state = requireState(dir);
  const batch = params.batchId
    ? (state.mr_fix?.batch_id === params.batchId ? state.mr_fix : readBatchFile(dir, params.batchId))
    : state.mr_fix;
  const wt = params.worktreePath || batch?.worktree_path || state.worktree_path;
  const trunk = batch?.trunk || state.trunk || "master";

  let sha = (params.currentSha ?? "").trim();
  if (!sha && wt && fs.existsSync(wt)) {
    const h = sh(["git", "-C", wt, "rev-parse", "HEAD"], 10000);
    if (h.code === 0) sha = h.stdout.trim();
  }

  const trusted = resolveTrustedBaseline(state);
  const baseSha = batch ? batch.baseline_sha : trusted.sha;
  const baseReport = batch ? batch.baseline_report_path : trusted.reportPath;

  if (baseSha && sha && shaMatches(baseSha, sha)) {
    return {
      mode: "reuse_pass",
      sha,
      baseline_sha: baseSha,
      baseline_report_path: baseReport,
      reason: "代码未修改且当前提交已有有效 PASS",
    };
  }

  if (baseSha && sha && wt && fs.existsSync(wt)) {
    const hasBase = sh(["git", "-C", wt, "cat-file", "-e", `${baseSha}^{commit}`], 10000);
    const rev = hasBase.code === 0
      ? sh(["git", "-C", wt, "rev-list", "--count", `${baseSha}..${sha}`], 10000)
      : { code: 1, stdout: "", stderr: "" };
    if (hasBase.code === 0 && rev.code === 0) {
      return {
        mode: "incremental",
        sha,
        diff_base: baseSha,
        diff_range: `${baseSha}..${sha}`,
        baseline_report_path: baseReport,
        reason: `基于已验收基线 ${baseSha.slice(0, 8)} 执行增量验收`,
      };
    }
  }

  return {
    mode: "full_mr",
    sha,
    diff_base: `origin/${trunk}`,
    diff_range: sha ? `origin/${trunk}..${sha}` : `origin/${trunk}..HEAD`,
    baseline_report_path: "",
    reason: baseSha ? "基线提交在本地不可验证，回退完整 MR 差异验收" : "无有效 PASS 基线，执行完整 MR 差异验收",
  };
}

export type HcTerminalCandidate = {
  address: string;
  name?: string | null;
  parent?: string | null;
  state: string;
  status?: string | { app?: string; state?: string } | null;
  template?: string | null;
};

export type ReviewerSelection =
  | { action: "reuse"; reviewer_id: string; reviewer_name: string | null; reason: string }
  | { action: "spawn_new"; suggested_name: string; busy_or_blocked_ids: string[]; reason: string };

function extractCandidateStatus(raw: HcTerminalCandidate["status"]): string | null {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && typeof raw.state === "string") return raw.state;
  return null;
}

function makeUniqueAccName(existingNames: Set<string>, ident: string, bindingId: number): string {
  const base = `acc-${ident}`.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
  const tryOrder: string[] = [];
  if (base && base.length <= 32 && !/^t\d+$/.test(base)) tryOrder.push(base);
  for (let n = 2; n <= 99; n++) {
    const suffix = `-${n}`;
    if (base && base.length + suffix.length <= 32) tryOrder.push(`${base}${suffix}`);
    tryOrder.push(`acc-b${bindingId}-${n}`);
  }
  for (const cand of tryOrder) {
    if (!existingNames.has(cand)) return cand;
  }
  return `acc-b${bindingId}-${Date.now().toString(36).slice(-4)}`;
}

/** 在当前主会话下查找可用 reviewer 子终端；空闲可复用，忙/阻塞/缺失则返回另起不同名称建议。 */
export function selectReviewerCandidate(
  terminals: HcTerminalCandidate[],
  params: {
    workerId: string;
    preferredReviewerId?: string;
    ident: string;
    bindingId: number;
    reviewTemplate?: string;
  },
): ReviewerSelection {
  const existingNames = new Set<string>(terminals.map(t => t.name || "").filter(Boolean));
  const workerTerm = terminals.find(t => t.address === params.workerId || t.name === params.workerId);
  const workerIds = new Set<string>(
    [params.workerId, workerTerm?.address, workerTerm?.name].filter((x): x is string => Boolean(x)),
  );
  const children = terminals.filter(
    t => Boolean(t.parent) && workerIds.has(t.parent!) && !workerIds.has(t.address) && t.state === "live",
  );

  const sorted = [...children].sort((a, b) => {
    const aPref = params.preferredReviewerId && (a.address === params.preferredReviewerId || a.name === params.preferredReviewerId) ? 0 : 1;
    const bPref = params.preferredReviewerId && (b.address === params.preferredReviewerId || b.name === params.preferredReviewerId) ? 0 : 1;
    if (aPref !== bPref) return aPref - bPref;
    const aAcc = (a.name?.startsWith("acc-") || (params.reviewTemplate && a.template === params.reviewTemplate)) ? 0 : 1;
    const bAcc = (b.name?.startsWith("acc-") || (params.reviewTemplate && b.template === params.reviewTemplate)) ? 0 : 1;
    return aAcc - bAcc;
  });

  const reviewLike = sorted.filter(t =>
    (params.preferredReviewerId && (t.address === params.preferredReviewerId || t.name === params.preferredReviewerId)) ||
    Boolean(t.name?.startsWith("acc-")) ||
    Boolean(params.reviewTemplate && t.template === params.reviewTemplate),
  );

  const busyOrBlocked: string[] = [];
  for (const cand of reviewLike) {
    const st = extractCandidateStatus(cand.status);
    if (st === "idle" || st === "done") {
      return {
        action: "reuse",
        reviewer_id: cand.address,
        reviewer_name: cand.name ?? null,
        reason: `主会话下子终端 ${cand.address} (${cand.name ?? "-"}) 空闲 (${st})，可复用`,
      };
    }
    busyOrBlocked.push(`${cand.address}:${st ?? "unknown"}`);
  }

  return {
    action: "spawn_new",
    suggested_name: makeUniqueAccName(existingNames, params.ident, params.bindingId),
    busy_or_blocked_ids: busyOrBlocked,
    reason: busyOrBlocked.length
      ? `原 reviewer 子终端不可用 (${busyOrBlocked.join(", ")})，需另起新名称子终端`
      : "当前主会话下无存活可用 reviewer 子终端，需启动新子终端",
  };
}

export function finishMrFixBatch(
  dir: string,
  params: {
    batchId?: string;
    commitSha?: string;
    reportPath?: string;
    reusedPass?: boolean;
    summary?: string;
    now?: number;
  },
): { ok: true; state: ReviewLoopState } | { ok: false; error: string } {
  const state = requireState(dir);
  if (!state.mr_fix) {
    return { ok: false, error: "当前没有进行中的 MR 返修批次" };
  }
  const batch = state.mr_fix;
  if (params.batchId && batch.batch_id !== params.batchId) {
    return {
      ok: false,
      error: `批次 ID 不匹配: expected ${batch.batch_id}, got ${params.batchId}`,
    };
  }
  if (batch.status === "completed" || batch.status === "aborted" || batch.status === "needs_human") {
    return {
      ok: false,
      error: `批次 ${batch.batch_id} 已处于终态 (${batch.status})，禁止重复收尾`,
    };
  }

  const sha = (params.commitSha ?? "").trim();
  const passEntry = sha
    ? [...batch.history].reverse().find(h => h.verdict === "pass" && shaMatches(h.sha, sha))
    : [...batch.history].reverse().find(h => h.verdict === "pass");
  const canReusePass = Boolean(
    params.reusedPass &&
    batch.baseline_sha &&
    sha &&
    shaMatches(batch.baseline_sha, sha),
  );

  if (!passEntry && !canReusePass) {
    return {
      ok: false,
      error: sha
        ? `批次 ${batch.batch_id} 中没有提交 ${sha} 的有效 PASS，禁止更新原 MR`
        : `批次 ${batch.batch_id} 尚未取得有效 PASS`,
    };
  }

  const now = params.now ?? (Date.now() / 1000);
  const finalSha = sha || passEntry?.sha || batch.baseline_sha;
  const finalReport = params.reportPath || passEntry?.report_path || batch.baseline_report_path || "";

  batch.status = "completed";
  batch.completed_at = now;
  batch.commit_sha = finalSha;
  batch.passed_report_path = finalReport;
  batch.pending_request = null;
  if (params.summary) batch.summary = params.summary.trim();

  if (finalSha) state.last_passed_sha = finalSha;
  if (finalReport) state.last_passed_report_path = finalReport;
  if (batch.reviewer_terminal_id) state.reviewer_terminal_id = batch.reviewer_terminal_id;
  state.batch_history ??= [];
  state.batch_history.push({
    batch_id: batch.batch_id,
    status: "completed",
    round: batch.round,
    commit_sha: finalSha,
    passed_report_path: finalReport,
    completed_at: now,
  });

  if (state.resume_context) {
    if (finalSha) state.resume_context.last_commit_sha = finalSha;
    if (params.summary) state.resume_context.last_summary = params.summary.trim();
    if (finalReport && !state.resume_context.report_paths.includes(finalReport)) {
      state.resume_context.report_paths.push(finalReport);
    }
    state.resume_context.updated_at = now;
    atomicWriteFile(resumeContextFilePath(dir), JSON.stringify(state.resume_context, null, 2) + "\n");
  }
  syncBatchFile(dir, batch);
  writeLoopState(dir, state);
  return { ok: true, state };
}

export function failMrFixBatch(
  dir: string,
  params: { batchId?: string; reason: string; summary?: string; now?: number; preservePending?: boolean },
): { ok: true; state: ReviewLoopState } | { ok: false; error: string } {
  const state = requireState(dir);
  if (!state.mr_fix) {
    return { ok: false, error: "当前没有进行中的 MR 返修批次" };
  }
  const batch = state.mr_fix;
  if (params.batchId && batch.batch_id !== params.batchId) {
    return { ok: false, error: `批次 ID 不匹配: expected ${batch.batch_id}, got ${params.batchId}` };
  }
  if (batch.status === "completed" || batch.status === "aborted") {
    return { ok: false, error: `批次 ${batch.batch_id} 已处于终态 (${batch.status})` };
  }
  if (batch.status === "needs_human") {
    return { ok: true, state };
  }
  const now = params.now ?? (Date.now() / 1000);
  stopTimerPid(batch.pending_request?.timer_pid);
  batch.status = "needs_human";
  batch.completed_at = now;
  if (params.preservePending && batch.pending_request) {
    batch.pending_request.timer_pid = null;
  } else {
    batch.pending_request = null;
  }
  batch.last_error = params.reason.trim() || "mr_fix_needs_human";
  if (params.summary) batch.summary = params.summary.trim();

  state.batch_history ??= [];
  state.batch_history.push({
    batch_id: batch.batch_id,
    status: "needs_human",
    round: batch.round,
    completed_at: now,
  });
  syncBatchFile(dir, batch);
  writeLoopState(dir, state);
  return { ok: true, state };
}

export function saveResumeContext(dir: string, ctx: ResumeContext): ResumeContext {
  fs.mkdirSync(dir, { recursive: true });
  atomicWriteFile(resumeContextFilePath(dir), JSON.stringify(ctx, null, 2) + "\n");
  const state = readLoopState(dir);
  if (state) {
    state.resume_context = ctx;
    writeLoopState(dir, state);
  }
  return ctx;
}

export function readResumeContext(dir: string): ResumeContext | null {
  try {
    const raw = fs.readFileSync(resumeContextFilePath(dir), "utf8");
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? (data as ResumeContext) : null;
  } catch {
    return readLoopState(dir)?.resume_context ?? null;
  }
}

/** 从 ## META 解析键值行（如 `Round: 1` 或 `- Round: 1`）。 */
function parseMetaMap(lines: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of lines) {
    const trimmed = line.trim().replace(/^[-*]\s+/, "");
    const m = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (m) map.set(m[1].toLowerCase(), m[2].trim());
  }
  return map;
}

export function parseStage2Report(content: string): ParsedStage2Report {
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  for (const rawLine of content.replace(/\r\n?/g, "\n").split("\n")) {
    const heading = rawLine.trim().match(/^##\s+(META|VERDICT|SUMMARY|ISSUES)\s*$/i);
    if (heading) {
      current = heading[1].toUpperCase();
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    if (current) sections.get(current)!.push(rawLine);
  }

  const meta = parseMetaMap(sections.get("META") ?? []);
  const round = Number(meta.get("round") ?? "");
  const attempt = Number(meta.get("attempt") ?? "");
  const commit = (meta.get("commit") ?? "").trim();
  const reviewer = (meta.get("reviewer") ?? "").trim();
  const bindingRaw = meta.get("binding");
  const bindingId = bindingRaw && /^\d+$/.test(bindingRaw) ? Number(bindingRaw) : undefined;
  const batchId = (meta.get("batch") ?? "").trim() || undefined;
  const workItem = (meta.get("workitem") ?? "").trim() || undefined;

  if (!Number.isInteger(round) || round < 1) {
    return { ok: false, error: "META 缺少有效的 Round" };
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    return { ok: false, error: "META 缺少有效的 Attempt" };
  }
  if (!/^[0-9a-f]{7,40}$/i.test(commit)) {
    return { ok: false, error: "META 缺少有效的 Commit SHA" };
  }

  const verdictLines = (sections.get("VERDICT") ?? []).map(l => l.trim()).filter(Boolean);
  if (!verdictLines.length) return { ok: false, error: "缺少 VERDICT 区块" };
  const rawVerdict = verdictLines[0].toUpperCase();
  if (rawVerdict !== "PASS" && rawVerdict !== "FAIL") {
    return { ok: false, error: `VERDICT 非法: ${verdictLines[0]}` };
  }

  const summary = (sections.get("SUMMARY") ?? []).join("\n").trim();
  const issues = (sections.get("ISSUES") ?? []).join("\n").trim();
  return {
    ok: true,
    bindingId,
    batchId,
    workItem,
    round,
    attempt,
    commit,
    reviewer,
    verdict: rawVerdict === "PASS" ? "pass" : "fail",
    summary,
    issues,
  };
}

export function writeReportAtomic(
  reportPath: string,
  data: {
    bindingId: number;
    batchId?: string;
    workItem: string;
    round: number;
    attempt: number;
    commit: string;
    reviewer: string;
    verdict: "PASS" | "FAIL";
    summary: string;
    issues: string;
  },
): void {
  const metaLines = [
    "## META",
    `Binding: ${data.bindingId}`,
    ...(data.batchId ? [`Batch: ${data.batchId}`] : []),
    `WorkItem: ${data.workItem}`,
    `Round: ${data.round}`,
    `Attempt: ${data.attempt}`,
    `Commit: ${data.commit}`,
    `Reviewer: ${data.reviewer}`,
  ];
  const body = [
    ...metaLines,
    "",
    "## VERDICT",
    data.verdict,
    "",
    "## SUMMARY",
    data.summary.trim() || "无摘要",
    "",
    "## ISSUES",
    data.issues.trim() || "无",
    "",
  ].join("\n");
  atomicWriteFile(reportPath, body);
}

function stopTimerPid(pid?: number | null): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try { process.kill(pid, "SIGTERM"); } catch { /* 已退出或无权限 */ }
}

function shaMatches(expected: string, actual: string): boolean {
  const a = expected.trim().toLowerCase();
  const b = actual.trim().toLowerCase();
  if (!a || !b) return false;
  return a === b || (a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a)));
}

function requireState(dir: string): ReviewLoopState {
  const st = readLoopState(dir);
  if (!st) throw new Error(`未找到工单状态文件: ${stateFilePath(dir)}`);
  return st;
}

type ReviewScope = {
  isBatch: boolean;
  batchId?: string;
  maxRounds: number;
  maxErrors: number;
  reviewTimeoutSec: number;
  getReviewerId: () => string;
  setReviewerId: (id: string) => void;
  getRound: () => number;
  setRound: (r: number) => void;
  getAttempt: () => number;
  setAttempt: (a: number) => void;
  getErrorCount: () => number;
  setErrorCount: (c: number) => void;
  getPending: () => PendingReviewRequest | null;
  setPending: (req: PendingReviewRequest | null) => void;
  getProcessed: () => string[];
  getHistory: () => ReviewHistoryEntry[];
  getFixState: () => FixState | null;
  setFixState: (fsState: FixState | null) => void;
  setPhaseOnRequest: () => void;
  setPhaseOnFix: () => void;
  setPhaseNeedsHuman: (reason: string) => void;
  setLastError: (err: string) => void;
  appendReplaced: (req: PendingReviewRequest) => void;
  isReplacedKey: (round: number, attempt: number, reviewerId?: string) => boolean;
  commit: () => void;
};

function isActiveBatchStatus(status?: MrFixBatchState["status"] | null): boolean {
  return status === "prepared" || status === "in_progress";
}

function resolveBatchScopeOrNull(dir: string, state: ReviewLoopState, batchId?: string): { scope: ReviewScope | null; staleReason?: string } {
  if (batchId) {
    if (!state.mr_fix || state.mr_fix.batch_id !== batchId) {
      return { scope: null, staleReason: `批次 ${batchId} 不是当前活动批次` };
    }
    if (!isActiveBatchStatus(state.mr_fix.status)) {
      return { scope: null, staleReason: `批次 ${batchId} 已结束 (${state.mr_fix.status})` };
    }
    return { scope: buildBatchScope(dir, state, state.mr_fix) };
  }
  if (state.mr_fix && isActiveBatchStatus(state.mr_fix.status)) {
    return { scope: buildBatchScope(dir, state, state.mr_fix) };
  }
  if (state.phase === "delivered" || state.phase === "needs_human") {
    return { scope: null, staleReason: `工单处于 ${state.phase} 状态` };
  }
  return { scope: buildPrimaryScope(dir, state) };
}

function buildBatchScope(dir: string, state: ReviewLoopState, targetBatch: MrFixBatchState): ReviewScope {
  return {
    isBatch: true,
    batchId: targetBatch.batch_id,
    maxRounds: targetBatch.max_rounds,
    maxErrors: targetBatch.max_errors,
    reviewTimeoutSec: targetBatch.review_timeout_sec,
    getReviewerId: () => targetBatch.reviewer_terminal_id,
    setReviewerId: (id) => { targetBatch.reviewer_terminal_id = id; },
    getRound: () => targetBatch.round,
    setRound: (r) => { targetBatch.round = r; },
    getAttempt: () => targetBatch.attempt,
    setAttempt: (a) => { targetBatch.attempt = a; },
    getErrorCount: () => targetBatch.error_count,
    setErrorCount: (c) => { targetBatch.error_count = c; },
    getPending: () => targetBatch.pending_request,
    setPending: (req) => { targetBatch.pending_request = req; },
    getProcessed: () => targetBatch.processed,
    getHistory: () => targetBatch.history,
    getFixState: () => targetBatch.fix_state,
    setFixState: (f) => { targetBatch.fix_state = f; },
    setPhaseOnRequest: () => { targetBatch.status = "in_progress"; state.idle_window = null; },
    setPhaseOnFix: () => { targetBatch.status = "in_progress"; state.idle_window = null; },
    setPhaseNeedsHuman: (reason) => { targetBatch.status = "needs_human"; targetBatch.last_error = reason; },
    setLastError: (err) => { targetBatch.last_error = err; },
    appendReplaced: (req) => { targetBatch.replaced_requests.push(req); },
    isReplacedKey: (round, attempt, reviewerId) =>
      targetBatch.replaced_requests.some(r =>
        r.round === round && r.attempt === attempt && (!reviewerId || !r.reviewer_id || r.reviewer_id === reviewerId),
      ),
    commit: () => {
      syncBatchFile(dir, targetBatch);
      writeLoopState(dir, state);
    },
  };
}

function buildPrimaryScope(dir: string, state: ReviewLoopState): ReviewScope {
  return {
    isBatch: false,
    maxRounds: state.max_rounds,
    maxErrors: state.max_errors,
    reviewTimeoutSec: state.review_timeout_sec,
    getReviewerId: () => state.reviewer_terminal_id,
    setReviewerId: (id) => { state.reviewer_terminal_id = id; },
    getRound: () => state.round,
    setRound: (r) => { state.round = r; },
    getAttempt: () => state.attempt,
    setAttempt: (a) => { state.attempt = a; },
    getErrorCount: () => state.error_count,
    setErrorCount: (c) => { state.error_count = c; },
    getPending: () => state.pending_request,
    setPending: (req) => { state.pending_request = req; },
    getProcessed: () => state.processed,
    getHistory: () => state.history,
    getFixState: () => state.fix_state,
    setFixState: (f) => { state.fix_state = f; },
    setPhaseOnRequest: () => { state.phase = "awaiting_review"; },
    setPhaseOnFix: () => { state.phase = "fixing"; },
    setPhaseNeedsHuman: (reason) => { state.phase = "needs_human"; state.last_error = reason; },
    setLastError: (err) => { state.last_error = err; },
    appendReplaced: () => {},
    isReplacedKey: () => false,
    commit: () => { writeLoopState(dir, state); },
  };
}

function makeReviewScope(dir: string, state: ReviewLoopState, batchId?: string): ReviewScope {
  const { scope, staleReason } = resolveBatchScopeOrNull(dir, state, batchId);
  if (!scope) {
    throw new Error(staleReason || `批次 ${batchId || "-"} 不是当前活跃批次`);
  }
  return scope;
}

function processedKey(round: number, attempt: number, batchId?: string): string {
  return batchId ? `${batchId}:r${round}-a${attempt}` : `r${round}-a${attempt}`;
}

export function recordReviewRequest(
  dir: string,
  params: {
    batchId?: string;
    round: number;
    attempt: number;
    sha: string;
    diffBase?: string;
    workerId?: string;
    reviewerId?: string;
    reportPath?: string;
  },
): ReviewLoopState {
  const state = requireState(dir);
  const scope = makeReviewScope(dir, state, params.batchId);
  const key = processedKey(params.round, params.attempt, scope.batchId);
  if (scope.getProcessed().includes(key)) {
    throw new Error(`请求 ${key} 已完成处理，禁止重复发起或重开`);
  }
  const reviewerId = params.reviewerId ? params.reviewerId.trim() : scope.getReviewerId();
  if (scope.isReplacedKey(params.round, params.attempt, reviewerId)) {
    throw new Error(`请求 r${params.round}-a${params.attempt} 已被替换失效，禁止重复使用`);
  }
  stopTimerPid(scope.getPending()?.timer_pid);

  const now = Date.now() / 1000;
  const reportPath = params.reportPath || defaultReportPath(dir, params.round, params.attempt, scope.batchId);
  if (params.workerId) state.worker_terminal_id = params.workerId.trim();
  if (params.reviewerId) scope.setReviewerId(reviewerId);

  const req: PendingReviewRequest = {
    ...(scope.batchId ? { batch_id: scope.batchId } : {}),
    round: params.round,
    attempt: params.attempt,
    sha: params.sha.trim(),
    ...(reviewerId ? { reviewer_id: reviewerId } : {}),
    ...(params.diffBase ? { diff_base: params.diffBase.trim() } : {}),
    report_path: reportPath,
    requested_at: now,
    deadline_at: now + scope.reviewTimeoutSec,
    timer_pid: null,
  };

  scope.setPhaseOnRequest();
  scope.setRound(params.round);
  scope.setAttempt(params.attempt);
  scope.setPending(req);
  scope.setFixState(null);

  atomicWriteFile(
    requestFilePath(dir, params.round, params.attempt, scope.batchId),
    JSON.stringify({
      binding_id: state.binding_id,
      ...(scope.batchId ? { batch_id: scope.batchId } : {}),
      ident: state.ident,
      trunk: state.trunk,
      round: req.round,
      attempt: req.attempt,
      sha: req.sha,
      diff_base: req.diff_base ?? "",
      report_path: req.report_path,
      worker_terminal_id: state.worker_terminal_id,
      reviewer_terminal_id: reviewerId,
      requested_at: req.requested_at,
      deadline_at: req.deadline_at,
    }, null, 2) + "\n",
  );
  scope.commit();
  return state;
}

export type VerifyReportResult =
  | { status: "invalid"; error: string }
  | { status: "duplicate"; key: string }
  | { status: "stale"; reason: string }
  | {
      status: "accepted";
      verdict: "pass" | "fail";
      summary: string;
      issues: string;
      round: number;
      attempt: number;
      sha: string;
      report_path: string;
      batch_id?: string;
      next_action: "publish_pass" | "fix" | "publish_needs_human" | "push_and_finish_mr_fix" | "needs_human_stop";
    };

export function verifyAndRecordReport(
  dir: string,
  params: { batchId?: string; reportPath?: string; fromReviewerId?: string },
): VerifyReportResult {
  const state = requireState(dir);
  const { scope, staleReason } = resolveBatchScopeOrNull(dir, state, params.batchId);

  let reportPath = params.reportPath || scope?.getPending()?.report_path || "";
  if (!reportPath && params.batchId) {
    const bat = readBatchFile(dir, params.batchId);
    reportPath = bat?.pending_request?.report_path || "";
  }
  if (!reportPath || !fs.existsSync(reportPath)) {
    if (!scope) {
      return { status: "stale", reason: staleReason || "当前没有活跃验收请求" };
    }
    return { status: "invalid", error: `报告文件不存在: ${reportPath}` };
  }

  let content = "";
  try {
    content = fs.readFileSync(reportPath, "utf8");
  } catch (e) {
    return { status: "invalid", error: `读取报告失败: ${e instanceof Error ? e.message : String(e)}` };
  }

  const parsed = parseStage2Report(content);
  if (!parsed.ok) {
    if (!scope) return { status: "stale", reason: staleReason || parsed.error };
    return { status: "invalid", error: parsed.error };
  }

  if (!scope) {
    const bat = params.batchId ? readBatchFile(dir, params.batchId) : null;
    if (bat) {
      const key = processedKey(parsed.round, parsed.attempt, bat.batch_id);
      if (bat.processed.includes(key)) return { status: "duplicate", key };
    } else if (!params.batchId) {
      const key = processedKey(parsed.round, parsed.attempt);
      if (state.processed.includes(key)) return { status: "duplicate", key };
    }
    return { status: "stale", reason: staleReason || "当前没有活跃验收作用域" };
  }

  const pending = scope.getPending();

  if (scope.batchId) {
    if (!parsed.batchId) {
      return { status: "invalid", error: "批次验收报告缺少 META.Batch 字段" };
    }
    if (parsed.batchId !== scope.batchId) {
      return { status: "stale", reason: `批次不匹配: expected ${scope.batchId}, got ${parsed.batchId}` };
    }
    if (!parsed.reviewer) {
      return { status: "invalid", error: "批次验收报告缺少 META.Reviewer 字段" };
    }
  } else if (parsed.batchId) {
    return { status: "stale", reason: `非批次流程收到批次报告 (${parsed.batchId})` };
  }

  const expectedReviewer = pending?.reviewer_id || scope.getReviewerId();
  if (!parsed.reviewer && expectedReviewer) {
    return { status: "invalid", error: "验收报告缺少 META.Reviewer 字段" };
  }

  const key = processedKey(parsed.round, parsed.attempt, scope.batchId);
  if (scope.getProcessed().includes(key)) {
    return { status: "duplicate", key };
  }

  if (scope.isReplacedKey(parsed.round, parsed.attempt, parsed.reviewer || params.fromReviewerId)) {
    return { status: "stale", reason: `该尝试 (r${parsed.round}-a${parsed.attempt}) 已被替换失效` };
  }

  if (!pending) {
    return { status: "stale", reason: "当前没有待处理的验收请求" };
  }
  if (parsed.round !== pending.round || parsed.attempt !== pending.attempt) {
    return {
      status: "stale",
      reason: `轮次/尝试编号不匹配: expected r${pending.round}-a${pending.attempt}, got r${parsed.round}-a${parsed.attempt}`,
    };
  }
  if (!shaMatches(pending.sha, parsed.commit)) {
    return {
      status: "stale",
      reason: `Commit SHA 不匹配: expected ${pending.sha}, got ${parsed.commit}`,
    };
  }
  if (parsed.bindingId !== undefined && parsed.bindingId !== state.binding_id) {
    return {
      status: "stale",
      reason: `Binding ID 不匹配: expected ${state.binding_id}, got ${parsed.bindingId}`,
    };
  }
  const fromId = (params.fromReviewerId ?? "").trim();
  if (fromId && expectedReviewer && fromId !== expectedReviewer) {
    return {
      status: "stale",
      reason: `来源 reviewer 不匹配: expected ${expectedReviewer}, got ${fromId}`,
    };
  }
  if (parsed.reviewer && expectedReviewer && parsed.reviewer !== expectedReviewer) {
    return {
      status: "stale",
      reason: `报告 Reviewer 不匹配: expected ${expectedReviewer}, got ${parsed.reviewer}`,
    };
  }

  stopTimerPid(pending.timer_pid);
  scope.getProcessed().push(key);
  scope.setPending(null);
  scope.setLastError("");
  scope.getHistory().push({
    round: parsed.round,
    attempt: parsed.attempt,
    sha: pending.sha,
    verdict: parsed.verdict,
    summary: parsed.summary,
    report_path: reportPath,
    handled_at: Date.now() / 1000,
  });

  if (parsed.verdict === "pass") {
    state.last_passed_sha = pending.sha;
    state.last_passed_report_path = reportPath;
  }

  let nextAction: "publish_pass" | "fix" | "publish_needs_human" | "push_and_finish_mr_fix" | "needs_human_stop";
  if (parsed.verdict === "pass") {
    nextAction = scope.isBatch ? "push_and_finish_mr_fix" : "publish_pass";
  } else if (parsed.round < scope.maxRounds) {
    nextAction = "fix";
  } else {
    nextAction = scope.isBatch ? "needs_human_stop" : "publish_needs_human";
  }

  scope.commit();
  return {
    status: "accepted",
    verdict: parsed.verdict,
    summary: parsed.summary,
    issues: parsed.issues,
    round: parsed.round,
    attempt: parsed.attempt,
    sha: pending.sha,
    report_path: reportPath,
    ...(scope.batchId ? { batch_id: scope.batchId } : {}),
    next_action: nextAction,
  };
}

export type ReplaceAttemptResult =
  | { retry_allowed: true; pending_request: PendingReviewRequest; error_count: number; max_errors: number }
  | { retry_allowed: false; error_count: number; max_errors: number; reason: string };

/** 同一轮切换 reviewer 或替换失效尝试：旧请求失效并递增 attempt 与 error_count。 */
export function replaceReviewAttempt(
  dir: string,
  params: {
    batchId?: string;
    reason: string;
    newReviewerId: string;
    newReportPath?: string;
    expectedRound?: number;
    expectedAttempt?: number;
    expectedSha?: string;
    expectedReviewerId?: string;
  },
): ReplaceAttemptResult {
  const state = requireState(dir);
  const { scope, staleReason } = resolveBatchScopeOrNull(dir, state, params.batchId);
  if (!scope) {
    return {
      retry_allowed: false,
      error_count: state.mr_fix?.error_count ?? state.error_count,
      max_errors: state.mr_fix?.max_errors ?? state.max_errors,
      reason: staleReason || "stale_scope",
    };
  }
  const old = scope.getPending();
  if (!old) {
    return {
      retry_allowed: false,
      error_count: scope.getErrorCount(),
      max_errors: scope.maxErrors,
      reason: "no_pending_request",
    };
  }
  if (
    (params.expectedRound !== undefined && old.round !== params.expectedRound) ||
    (params.expectedAttempt !== undefined && old.attempt !== params.expectedAttempt) ||
    (params.expectedSha && !shaMatches(old.sha, params.expectedSha)) ||
    (params.expectedReviewerId && old.reviewer_id && params.expectedReviewerId.trim() !== old.reviewer_id)
  ) {
    return {
      retry_allowed: false,
      error_count: scope.getErrorCount(),
      max_errors: scope.maxErrors,
      reason: "stale_attempt",
    };
  }

  stopTimerPid(old.timer_pid);
  const now = Date.now() / 1000;
  old.timer_pid = null;
  old.replaced_at = now;
  old.replace_reason = params.reason.trim() || "replaced";
  scope.appendReplaced(old);

  const nextErr = scope.getErrorCount() + 1;
  scope.setErrorCount(nextErr);
  if (nextErr > scope.maxErrors) {
    scope.setPending(null);
    scope.setPhaseNeedsHuman(old.replace_reason);
    scope.commit();
    return {
      retry_allowed: false,
      error_count: nextErr,
      max_errors: scope.maxErrors,
      reason: old.replace_reason,
    };
  }

  const nextAttempt = old.attempt + 1;
  const newReviewerId = params.newReviewerId.trim();
  const reportPath = params.newReportPath || defaultReportPath(dir, old.round, nextAttempt, scope.batchId);
  const nextReq: PendingReviewRequest = {
    ...(scope.batchId ? { batch_id: scope.batchId } : {}),
    round: old.round,
    attempt: nextAttempt,
    sha: old.sha,
    reviewer_id: newReviewerId,
    ...(old.diff_base ? { diff_base: old.diff_base } : {}),
    report_path: reportPath,
    requested_at: now,
    deadline_at: now + scope.reviewTimeoutSec,
    timer_pid: null,
  };

  scope.setReviewerId(newReviewerId);
  scope.setAttempt(nextAttempt);
  scope.setPending(nextReq);
  scope.setLastError(old.replace_reason);

  atomicWriteFile(
    requestFilePath(dir, old.round, nextAttempt, scope.batchId),
    JSON.stringify({
      binding_id: state.binding_id,
      ...(scope.batchId ? { batch_id: scope.batchId } : {}),
      ident: state.ident,
      trunk: state.trunk,
      round: nextReq.round,
      attempt: nextReq.attempt,
      sha: nextReq.sha,
      diff_base: nextReq.diff_base ?? "",
      report_path: nextReq.report_path,
      worker_terminal_id: state.worker_terminal_id,
      reviewer_terminal_id: newReviewerId,
      replaced_from_attempt: old.attempt,
      requested_at: nextReq.requested_at,
      deadline_at: nextReq.deadline_at,
    }, null, 2) + "\n",
  );
  scope.commit();
  return {
    retry_allowed: true,
    pending_request: nextReq,
    error_count: nextErr,
    max_errors: scope.maxErrors,
  };
}

export function recordFixStart(
  dir: string,
  params: { batchId?: string; round: number; fromSha: string; reportPath: string },
): ReviewLoopState {
  const state = requireState(dir);
  const scope = makeReviewScope(dir, state, params.batchId);
  scope.setPhaseOnFix();
  scope.setFixState({
    round: params.round,
    from_sha: params.fromSha.trim(),
    report_path: params.reportPath,
    started_at: Date.now() / 1000,
  });
  scope.commit();
  return state;
}

export function recordCommitAfterFix(dir: string, sha: string, batchId?: string): ReviewLoopState {
  const state = requireState(dir);
  const scope = makeReviewScope(dir, state, batchId);
  let fsState = scope.getFixState();
  if (!fsState) {
    fsState = {
      round: scope.getRound(),
      from_sha: "",
      report_path: "",
      started_at: Date.now() / 1000,
    };
  }
  fsState.new_sha = sha.trim();
  scope.setFixState(fsState);
  scope.commit();
  return state;
}

export type RecordErrorResult = {
  retry_allowed: boolean;
  next_attempt: number;
  error_count: number;
  max_errors: number;
  phase: string;
  ignored?: boolean;
  stale_reason?: string;
};

export function recordReviewError(
  dir: string,
  params: { batchId?: string; round: number; attempt: number; reviewerId?: string; sha?: string; reason: string },
): RecordErrorResult {
  const state = requireState(dir);
  const { scope, staleReason } = resolveBatchScopeOrNull(dir, state, params.batchId);
  if (!scope) {
    return {
      retry_allowed: false,
      next_attempt: params.attempt,
      error_count: state.mr_fix?.error_count ?? state.error_count,
      max_errors: state.mr_fix?.max_errors ?? state.max_errors,
      phase: state.mr_fix?.status ?? state.phase,
      ignored: true,
      stale_reason: staleReason || "stale_scope",
    };
  }
  const old = scope.getPending();
  const key = processedKey(params.round, params.attempt, scope.batchId);
  let mismatch: string | null = null;
  if (scope.getProcessed().includes(key)) {
    mismatch = `请求 ${key} 已处理`;
  } else if (scope.isReplacedKey(params.round, params.attempt, params.reviewerId)) {
    mismatch = `请求 r${params.round}-a${params.attempt} 已被替换失效`;
  } else if (!old) {
    mismatch = "当前没有待处理的验收请求";
  } else if (old.round !== params.round || old.attempt !== params.attempt) {
    mismatch = `轮次/尝试不匹配: expected r${old.round}-a${old.attempt}, got r${params.round}-a${params.attempt}`;
  } else if (params.reviewerId && old.reviewer_id && params.reviewerId.trim() !== old.reviewer_id) {
    mismatch = `reviewer 不匹配: expected ${old.reviewer_id}, got ${params.reviewerId.trim()}`;
  } else if (params.sha && !shaMatches(old.sha, params.sha)) {
    mismatch = `SHA 不匹配: expected ${old.sha}, got ${params.sha}`;
  }
  if (mismatch) {
    return {
      retry_allowed: false,
      next_attempt: params.attempt,
      error_count: scope.getErrorCount(),
      max_errors: scope.maxErrors,
      phase: scope.isBatch ? state.mr_fix!.status : state.phase,
      ignored: true,
      stale_reason: mismatch,
    };
  }

  stopTimerPid(old?.timer_pid);
  const nextErr = scope.getErrorCount() + 1;
  const reason = params.reason.trim() || "review_error";
  scope.setErrorCount(nextErr);
  scope.setLastError(reason);
  if (old) {
    old.timer_pid = null;
  }

  if (nextErr <= scope.maxErrors) {
    scope.commit();
    return {
      retry_allowed: true,
      next_attempt: params.attempt + 1,
      error_count: nextErr,
      max_errors: scope.maxErrors,
      phase: scope.isBatch ? state.mr_fix!.status : state.phase,
    };
  }

  scope.setPhaseNeedsHuman(reason);
  scope.setPending(null);
  scope.commit();
  return {
    retry_allowed: false,
    next_attempt: params.attempt,
    error_count: nextErr,
    max_errors: scope.maxErrors,
    phase: scope.isBatch ? state.mr_fix!.status : state.phase,
  };
}

export function findBlacklistedPaths(files: string[]): string[] {
  return files.filter(f => {
    const norm = f.trim();
    return norm && BLACKLIST_PATTERNS.some(re => re.test(norm));
  });
}

export type ValidationResult = { ok: true; sha: string } | { ok: false; reasons: string[] };

export function validateWorktreeCommit(worktreePath: string, trunk: string, expectedSha?: string): ValidationResult {
  const reasons: string[] = [];
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return { ok: false, reasons: [`worktree 目录不存在: ${worktreePath}`] };
  }
  if (!trunk) {
    return { ok: false, reasons: ["缺少 trunk 主分支基线"] };
  }
  const rev = sh(["git", "-C", worktreePath, "rev-list", "--count", `origin/${trunk}..HEAD`], 15000);
  if (rev.code !== 0) {
    reasons.push(`无法统计 origin/${trunk}..HEAD commit 数: ${rev.stderr.trim()}`);
  } else {
    const count = Number(rev.stdout.trim());
    if (count !== 1) {
      reasons.push(`origin/${trunk}..HEAD 必须恰有 1 个 commit，当前为 ${count}`);
    }
  }
  const st = sh(["git", "-C", worktreePath, "status", "--porcelain"], 15000);
  if (st.code !== 0) {
    reasons.push(`git status 失败: ${st.stderr.trim()}`);
  } else if (st.stdout.trim()) {
    reasons.push(`工作区不干净：\n${st.stdout.trim().split("\n").slice(0, 10).join("\n")}`);
  }
  const diff = sh(["git", "-C", worktreePath, "diff", "--name-only", `origin/${trunk}..HEAD`], 15000);
  if (diff.code === 0) {
    const bad = findBlacklistedPaths(diff.stdout.split("\n"));
    if (bad.length) {
      reasons.push(`包含禁止入库路径: ${bad.slice(0, 10).join(", ")}`);
    }
  }
  const head = sh(["git", "-C", worktreePath, "rev-parse", "HEAD"], 10000);
  const sha = head.code === 0 ? head.stdout.trim() : "";
  if (!sha) {
    reasons.push("无法读取 HEAD SHA");
  } else if (expectedSha && !shaMatches(expectedSha, sha)) {
    reasons.push(`HEAD SHA (${sha}) 与验收通过的 SHA (${expectedSha}) 不一致`);
  }
  return reasons.length ? { ok: false, reasons } : { ok: true, sha };
}

export function prepareDelivery(
  dir: string,
  params: {
    sha: string;
    verdict: "pass" | "fail";
    needsHuman: boolean;
    round: number;
    reportPath: string;
    worktreePath?: string;
    trunk?: string;
  },
): { ok: true; state: ReviewLoopState } | { ok: false; reasons: string[] } {
  const state = requireState(dir);
  const wt = params.worktreePath || state.worktree_path;
  const trunk = params.trunk || state.trunk;
  if (wt && trunk) {
    const check = validateWorktreeCommit(wt, trunk, params.sha);
    if (!check.ok) return check;
  }
  stopTimerPid(state.pending_request?.timer_pid);
  state.pending_request = null;
  state.phase = "ready_to_publish";
  state.delivery = {
    sha: params.sha.trim(),
    verdict: params.verdict,
    needs_human: params.needsHuman,
    round: params.round,
    report_path: params.reportPath,
    prepared_at: Date.now() / 1000,
  };
  if (params.verdict === "pass" && !params.needsHuman) {
    state.last_passed_sha = params.sha.trim();
    state.last_passed_report_path = params.reportPath;
  }
  writeLoopState(dir, state);
  return { ok: true, state };
}

export function recordDeliveredMr(
  dir: string,
  params: { mrIid: number; mrUrl: string },
): ReviewLoopState {
  const state = requireState(dir);
  state.phase = "delivered";
  if (state.delivery) {
    state.delivery.mr_iid = params.mrIid;
    state.delivery.mr_url = params.mrUrl;
  } else {
    state.delivery = {
      sha: "",
      verdict: "pass",
      needs_human: false,
      round: state.round,
      report_path: "",
      mr_iid: params.mrIid,
      mr_url: params.mrUrl,
      prepared_at: Date.now() / 1000,
    };
  }
  writeLoopState(dir, state);
  return state;
}

export type RecoveryInspection =
  | { action: "process_report"; report_path: string; round: number; attempt: number; sha: string }
  | { action: "continue_fix"; fix_state: FixState; head_sha: string; dirty: boolean }
  | { action: "dispatch_reverify"; sha: string; next_round: number; reviewer_terminal_id: string }
  | { action: "check_or_retry_review"; pending_request: PendingReviewRequest; reviewer_terminal_id: string }
  | { action: "publish_or_verify_mr"; delivery: DeliveryState }
  | { action: "needs_human"; last_error: string }
  | { action: "done"; delivery: DeliveryState | null }
  | { action: "develop" };

export function inspectRecovery(dir: string, worktreePath?: string): RecoveryInspection {
  const state = readLoopState(dir);
  if (!state) return { action: "develop" };
  const wt = worktreePath || state.worktree_path;

  if (state.mr_fix && (isActiveBatchStatus(state.mr_fix.status) || state.mr_fix.status === "needs_human")) {
    const b = state.mr_fix;
    if (b.pending_request) {
      const rp = b.pending_request.report_path;
      const key = processedKey(b.pending_request.round, b.pending_request.attempt, b.batch_id);
      if (rp && fs.existsSync(rp) && !b.processed.includes(key)) {
        const parsed = parseStage2Report(fs.readFileSync(rp, "utf8"));
        if (
          parsed.ok &&
          parsed.batchId === b.batch_id &&
          parsed.round === b.pending_request.round &&
          parsed.attempt === b.pending_request.attempt &&
          shaMatches(b.pending_request.sha, parsed.commit) &&
          (!b.pending_request.reviewer_id || parsed.reviewer === b.pending_request.reviewer_id)
        ) {
          return {
            action: "process_report",
            report_path: rp,
            round: parsed.round,
            attempt: parsed.attempt,
            sha: b.pending_request.sha,
          };
        }
      }
      if (b.status === "needs_human") {
        return { action: "needs_human", last_error: b.last_error || "mr_fix_needs_human" };
      }
      return {
        action: "check_or_retry_review",
        pending_request: b.pending_request,
        reviewer_terminal_id: b.reviewer_terminal_id,
      };
    }
    if (b.status === "needs_human") {
      return { action: "needs_human", last_error: b.last_error || "mr_fix_needs_human" };
    }
    if (b.fix_state) {
      let headSha = "";
      let dirty = false;
      if (wt && fs.existsSync(wt)) {
        const h = sh(["git", "-C", wt, "rev-parse", "HEAD"], 10000);
        if (h.code === 0) headSha = h.stdout.trim();
        const s = sh(["git", "-C", wt, "status", "--porcelain"], 10000);
        dirty = s.code === 0 && Boolean(s.stdout.trim());
      }
      if (!dirty && headSha && b.fix_state.from_sha && !shaMatches(b.fix_state.from_sha, headSha)) {
        return {
          action: "dispatch_reverify",
          sha: headSha,
          next_round: b.fix_state.round + 1,
          reviewer_terminal_id: b.reviewer_terminal_id,
        };
      }
      return { action: "continue_fix", fix_state: b.fix_state, head_sha: headSha, dirty };
    }
    return { action: "develop" };
  }

  if (state.phase === "delivered") return { action: "done", delivery: state.delivery };
  if (state.phase === "needs_human") return { action: "needs_human", last_error: state.last_error };
  if (state.phase === "ready_to_publish" && state.delivery) {
    return { action: "publish_or_verify_mr", delivery: state.delivery };
  }

  // 先检查待处理请求对应的报告是否已经落盘（覆盖「报告已写但通知丢失」）
  if (state.pending_request) {
    const rp = state.pending_request.report_path;
    const key = `r${state.pending_request.round}-a${state.pending_request.attempt}`;
    if (rp && fs.existsSync(rp) && !state.processed.includes(key)) {
      const parsed = parseStage2Report(fs.readFileSync(rp, "utf8"));
      if (
        parsed.ok &&
        !parsed.batchId &&
        parsed.round === state.pending_request.round &&
        parsed.attempt === state.pending_request.attempt &&
        shaMatches(state.pending_request.sha, parsed.commit) &&
        (!state.pending_request.reviewer_id || parsed.reviewer === state.pending_request.reviewer_id)
      ) {
        return {
          action: "process_report",
          report_path: rp,
          round: parsed.round,
          attempt: parsed.attempt,
          sha: state.pending_request.sha,
        };
      }
    }
    return {
      action: "check_or_retry_review",
      pending_request: state.pending_request,
      reviewer_terminal_id: state.reviewer_terminal_id,
    };
  }

  if (state.phase === "fixing" && state.fix_state) {
    let headSha = "";
    let dirty = false;
    if (wt && fs.existsSync(wt)) {
      const h = sh(["git", "-C", wt, "rev-parse", "HEAD"], 10000);
      if (h.code === 0) headSha = h.stdout.trim();
      const s = sh(["git", "-C", wt, "status", "--porcelain"], 10000);
      dirty = s.code === 0 && Boolean(s.stdout.trim());
    }
    if (!dirty && headSha && state.fix_state.from_sha && !shaMatches(state.fix_state.from_sha, headSha)) {
      return {
        action: "dispatch_reverify",
        sha: headSha,
        next_round: state.fix_state.round + 1,
        reviewer_terminal_id: state.reviewer_terminal_id,
      };
    }
    return { action: "continue_fix", fix_state: state.fix_state, head_sha: headSha, dirty };
  }

  return { action: "develop" };
}

function safeLogKey(sessionKey: string): string {
  return sessionKey.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

export function archiveTerminalLog(
  dir: string,
  sessionKey: string,
  content: string,
  meta?: { address?: string; name?: string | null; state?: string; status?: string | null; reason?: string | null; exit_code?: number | null; signal?: number | null },
): string {
  const logsDir = path.join(dir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const header = [
    `# archived_at: ${new Date().toISOString()}`,
    meta ? `# meta: ${JSON.stringify(meta)}` : "",
    "",
  ].filter(Boolean).join("\n");
  const filePath = path.join(logsDir, `${safeLogKey(sessionKey)}.log`);
  atomicWriteFile(filePath, header + (content || "（无输出）") + "\n");
  return filePath;
}

export function readArchivedLog(dir: string, sessionKey: string): string | null {
  const filePath = path.join(dir, "logs", `${safeLogKey(sessionKey)}.log`);
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export type BindingArtifacts = {
  state: ReviewLoopState | null;
  resumeContext: ResumeContext | null;
  batches: MrFixBatchState[];
  reports: Array<{ name: string; path: string; content: string; parsed: ParsedStage2Report }>;
  requests: Array<{ name: string; path: string; data: any }>;
  archivedLogs: Array<{ name: string; key: string; path: string; size: number; content: string }>;
};

export function listBindingArtifacts(dir: string): BindingArtifacts {
  const state = readLoopState(dir);
  const resumeContext = readResumeContext(dir);
  const batches: MrFixBatchState[] = [];
  const reports: BindingArtifacts["reports"] = [];
  const requests: BindingArtifacts["requests"] = [];
  const archivedLogs: BindingArtifacts["archivedLogs"] = [];

  if (!fs.existsSync(dir)) return { state, resumeContext, batches, reports, requests, archivedLogs };

  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (name.startsWith("report-") && name.endsWith(".md")) {
      try {
        const content = fs.readFileSync(full, "utf8");
        reports.push({ name, path: full, content, parsed: parseStage2Report(content) });
      } catch { /* 忽略 */ }
    } else if (name.startsWith("request-") && name.endsWith(".json")) {
      try {
        requests.push({ name, path: full, data: JSON.parse(fs.readFileSync(full, "utf8")) });
      } catch { /* 忽略 */ }
    } else if (name.startsWith("batch-") && name.endsWith(".json")) {
      try {
        batches.push(JSON.parse(fs.readFileSync(full, "utf8")) as MrFixBatchState);
      } catch { /* 忽略 */ }
    }
  }

  const logsDir = path.join(dir, "logs");
  if (fs.existsSync(logsDir)) {
    for (const name of fs.readdirSync(logsDir).sort()) {
      if (!name.endsWith(".log")) continue;
      const full = path.join(logsDir, name);
      try {
        const st = fs.statSync(full);
        const content = fs.readFileSync(full, "utf8");
        archivedLogs.push({
          name,
          key: name.slice(0, -4),
          path: full,
          size: st.size,
          content,
        });
      } catch { /* 忽略 */ }
    }
  }
  return { state, resumeContext, batches, reports, requests, archivedLogs };
}

/** 启动脱离终端的后台单轮超时定时器（不创建 Herdr 终端，主对话轮次结束后仍可触发）。 */
export function spawnDeadlineTimer(params: {
  dir: string;
  workerId: string;
  batchId?: string;
  reviewerId?: string;
  sha?: string;
  round: number;
  attempt: number;
  timeoutSec: number;
  selfCmd: string[];
  hcBin?: string;
}): number | null {
  const state = requireState(params.dir);
  const { scope } = resolveBatchScopeOrNull(params.dir, state, params.batchId);
  if (!scope) return null;
  const pending = scope.getPending();
  if (
    !pending ||
    pending.round !== params.round ||
    pending.attempt !== params.attempt ||
    (params.reviewerId && pending.reviewer_id && params.reviewerId.trim() !== pending.reviewer_id) ||
    (params.sha && !shaMatches(pending.sha, params.sha))
  ) {
    return null;
  }
  stopTimerPid(pending.timer_pid);

  const reviewerId = params.reviewerId ?? pending.reviewer_id ?? scope.getReviewerId();
  const sha = params.sha?.trim() || pending.sha;
  const args = [
    ...params.selfCmd,
    "review",
    "timer-worker",
    "--dir", params.dir,
    "--worker", params.workerId,
    "--round", String(params.round),
    "--attempt", String(params.attempt),
    "--timeout", String(params.timeoutSec),
  ];
  if (scope.batchId) args.push("--batch", scope.batchId);
  if (reviewerId) args.push("--reviewer", reviewerId);
  if (sha) args.push("--sha", sha);
  if (params.hcBin) args.push("--hc-bin", params.hcBin);

  const child = Bun.spawn(args, {
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  child.unref();

  pending.timer_pid = child.pid;
  scope.commit();
  return child.pid;
}

/** 后台定时器进程体：sleep 到期后检查是否仍为当前未处理请求，若是则仅发一次 hc send 通知。 */
export async function runDeadlineTimerWorker(params: {
  dir: string;
  workerId: string;
  batchId?: string;
  reviewerId?: string;
  sha?: string;
  round: number;
  attempt: number;
  timeoutSec: number;
  hcBin?: string;
}): Promise<{ fired: boolean; reason: string }> {
  const delayMs = Math.max(0, Math.round(params.timeoutSec * 1000));
  if (delayMs > 0) await Bun.sleep(delayMs);

  const state = readLoopState(params.dir);
  if (!state) return { fired: false, reason: "no_state" };

  let pending: PendingReviewRequest | null = null;
  let processed: string[] = [];
  if (params.batchId) {
    const b = state.mr_fix;
    if (!b || b.batch_id !== params.batchId || b.status !== "in_progress") {
      return { fired: false, reason: "stale_batch" };
    }
    if (b.replaced_requests.some(r =>
      r.round === params.round &&
      r.attempt === params.attempt &&
      (!params.reviewerId || !r.reviewer_id || r.reviewer_id === params.reviewerId)
    )) {
      return { fired: false, reason: "replaced_attempt" };
    }
    pending = b.pending_request;
    processed = b.processed;
  } else {
    if (state.mr_fix && isActiveBatchStatus(state.mr_fix.status)) {
      return { fired: false, reason: "stale_primary_while_batch_active" };
    }
    if (state.phase !== "awaiting_review") return { fired: false, reason: `phase_${state.phase}` };
    pending = state.pending_request;
    processed = state.processed;
  }

  const key = processedKey(params.round, params.attempt, params.batchId);
  if (processed.includes(key)) return { fired: false, reason: "already_processed" };
  if (!pending || pending.round !== params.round || pending.attempt !== params.attempt) {
    return { fired: false, reason: "stale_request" };
  }
  if (params.reviewerId && pending.reviewer_id && params.reviewerId !== pending.reviewer_id) {
    return { fired: false, reason: "stale_reviewer" };
  }
  if (params.sha && !shaMatches(pending.sha, params.sha)) {
    return { fired: false, reason: "stale_sha" };
  }

  const hc = params.hcBin || HC;
  const batchPart = params.batchId ? ` batch=${params.batchId}` : "";
  const revPart = pending.reviewer_id ? ` reviewer=${pending.reviewer_id}` : "";
  const msg = `[REVIEW_TIMEOUT] binding=${state.binding_id}${batchPart} round=${params.round} attempt=${params.attempt} sha=${pending.sha}${revPart} report=${pending.report_path}`;
  const r = sh([hc, "send", params.workerId, msg], 15000);
  if (r.code !== 0) {
    return { fired: false, reason: `hc_send_failed:${r.stderr.trim()}` };
  }
  return { fired: true, reason: "notified" };
}

export type CleanupReviewerResult =
  | {
      ok: true;
      found: boolean;
      reviewer_id: string;
      archived: string[];
      removed: string[];
    }
  | {
      ok: false;
      retryable: boolean;
      error: string;
      reviewer_id: string;
      archived: string[];
      removed: string[];
      failed?: Array<{ address: string; step: "ls" | "kill" | "rm" }>;
      skipped_ancestors?: string[];
    };

/** 按确切 reviewer ID 校验主会话归属并在移除前先归档、严格后序清理（失败时保留祖先与状态关联以便重试）。 */
export function cleanupReviewerSubtree(params: {
  dir: string;
  reviewerId: string;
  workerId?: string;
  hcBin?: string;
  terminals?: HcTerminal[];
}): CleanupReviewerResult {
  const reviewerId = params.reviewerId.trim();
  const hcBin = params.hcBin || HC;
  if (!reviewerId) {
    return { ok: false, retryable: false, error: "缺少 reviewerId", reviewer_id: "", archived: [], removed: [] };
  }

  const state = readLoopState(params.dir);
  const effectiveWorkerId = (
    params.workerId?.trim() ||
    state?.mr_fix?.worker_terminal_id ||
    state?.worker_terminal_id ||
    ""
  ).trim();

  const terminals = params.terminals ?? hcLsAll(hcBin);
  if (!terminals) {
    return { ok: false, retryable: true, error: "无法读取 hc 终端列表", reviewer_id: reviewerId, archived: [], removed: [] };
  }

  const subtree = buildSubtreeById(terminals, reviewerId);
  if (!subtree) {
    return { ok: true, found: false, reviewer_id: reviewerId, archived: [], removed: [] };
  }

  const matchesReviewer = (id?: string | null) =>
    Boolean(id && (id === reviewerId || id === subtree.address || (subtree.name && id === subtree.name)));

  if (effectiveWorkerId) {
    if (subtree.address === effectiveWorkerId || subtree.name === effectiveWorkerId) {
      return {
        ok: false,
        retryable: false,
        error: `禁止清理主会话自身 (${effectiveWorkerId})`,
        reviewer_id: reviewerId,
        archived: [],
        removed: [],
      };
    }

    const workerTree = buildSubtreeById(terminals, effectiveWorkerId);
    if (workerTree) {
      if (!isStrictDescendant(workerTree, subtree.address)) {
        return {
          ok: false,
          retryable: false,
          error: `目标 reviewer ${reviewerId} (${subtree.address}) 不属于主终端 ${effectiveWorkerId} 的子树，拒绝清理`,
          reviewer_id: reviewerId,
          archived: [],
          removed: [],
        };
      }
    } else {
      const registeredInState = Boolean(
        state && (matchesReviewer(state.reviewer_terminal_id) || matchesReviewer(state.mr_fix?.reviewer_terminal_id)),
      );
      const belongsToOtherLiveParent = Boolean(
        subtree.parent &&
        subtree.parent !== effectiveWorkerId &&
        terminals.some(t => t.address === subtree.parent || t.name === subtree.parent),
      );
      if (belongsToOtherLiveParent || (!registeredInState && subtree.parent !== effectiveWorkerId)) {
        return {
          ok: false,
          retryable: false,
          error: `无法证明目标 reviewer ${reviewerId} (${subtree.address}) 归属于主终端 ${effectiveWorkerId}，拒绝清理`,
          reviewer_id: reviewerId,
          archived: [],
          removed: [],
        };
      }
    }
  }

  const postOrder = flattenSessionTree(subtree);
  const archived: string[] = [];
  for (const n of postOrder) {
    const r = hcReadLog(n.address, 400, hcBin);
    if (r.text || r.code === 0) {
      archiveTerminalLog(params.dir, n.address, r.text, {
        address: n.address,
        name: n.name,
        state: n.state,
        status: n.status,
        reason: n.reason,
        exit_code: n.exit_code,
        signal: n.signal,
      });
      archived.push(n.address);
    }
  }

  const rmRes = removeSubtreePostOrder(subtree, hcBin);
  if (!rmRes.ok) {
    return {
      ok: false,
      retryable: true,
      error: `reviewer 子树清理未全部完成，已保留祖先节点与状态关联以便重试`,
      reviewer_id: reviewerId,
      archived,
      removed: rmRes.removed,
      failed: rmRes.failed,
      skipped_ancestors: rmRes.skippedAncestors,
    };
  }

  if (state) {
    let changed = false;
    if (matchesReviewer(state.reviewer_terminal_id)) {
      state.reviewer_terminal_id = "";
      changed = true;
    }
    if (
      state.mr_fix &&
      matchesReviewer(state.mr_fix.reviewer_terminal_id) &&
      !matchesReviewer(state.mr_fix.pending_request?.reviewer_id)
    ) {
      state.mr_fix.reviewer_terminal_id = "";
      syncBatchFile(params.dir, state.mr_fix);
      changed = true;
    }
    if (changed) writeLoopState(params.dir, state);
  }

  return { ok: true, found: true, reviewer_id: reviewerId, archived, removed: rmRes.removed };
}
