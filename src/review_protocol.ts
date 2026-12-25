/** 工单验收协议与排障材料存储（纯文件原子读写，严禁导入 db.ts，确保不读写 SQLite 逐轮状态）。 */
import fs from "node:fs";
import path from "node:path";
import { ARTIFACTS_ROOT } from "./config";
import { extractHcStatus, type HcTerminal } from "./hc";
import { sh } from "./sh";

export type LoopPhase = "developing" | "ready_to_publish" | "delivered" | "blocked";

export type DeliveryState = {
  sha: string;
  verdict: "pass";
  round: number;
  report_path: string;
  mr_iid?: number;
  mr_url?: string;
  prepared_at: number;
};

export type ReviewHistoryEntry = {
  round: number;
  reviewer: string;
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
  baseline_sha: string;
  baseline_report_path: string;
  worker_terminal_id: string;
  round: number;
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
  blocked_reason?: string;
  note?: string;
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
  worker_terminal_id: string;
  phase: LoopPhase;
  /** 首次交付受阻时保留本地现场，恢复或人工建 MR 后清空。 */
  sha?: string;
  report?: string;
  reason?: string;
  round: number;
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
      bindingId: number;
      batchId?: string;
      workItem: string;
      round: number;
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

export function defaultReportPath(dir: string, round: number, batchId?: string): string {
  const prefix = batchId ? `${safeKey(batchId)}-` : "";
  return path.join(dir, `accept-${prefix}r${round}.md`);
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
    worker_terminal_id: "",
    phase: "developing",
    round: 0,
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
  return path.join(dir, "resume.json");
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
): ReviewLoopState {
  const existing = readLoopState(dir);
  if (existing) return existing;
  const st = initLoopState(dir, {
    bindingId: row.id,
    ident: row.ident,
    trunk: row.trunk || "",
    branch: row.branch || "",
    worktreePath: row.worktree_path || "",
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

function clearBlock(state: ReviewLoopState, phase: LoopPhase): void {
  state.phase = phase;
  delete state.sha;
  delete state.report;
  delete state.reason;
  state.last_error = "";
}

/** 人工续接时保留原验收轮次和可信基线，批次沿用原 ID，以便继续收尾。 */
export function resumeBlocked(dir: string, workerTerminalId: string): ReviewLoopState {
  const state = requireState(dir);
  const batch = state.mr_fix;
  if (batch?.status === "needs_human") {
    batch.status = "in_progress";
    batch.completed_at = null;
    delete batch.last_error;
    clearBlock(state, "delivered");
  } else if (state.phase === "blocked") {
    clearBlock(state, "developing");
  } else {
    throw new Error("当前没有受阻的交付或返修批次");
  }
  state.idle_window = null;
  saveResumedState(dir, state, workerTerminalId);
  return state;
}

/** 开启或延续主会话空闲窗口（preserveExisting=true 时保留已有未回收的 deadline_at）。 */
export function openIdleWindow(
  dir: string,
  params: {
    timeoutSec: number;
    workerTerminalId: string;
    now?: number;
    preserveExisting?: boolean;
    delivered?: boolean;
  },
): ReviewLoopState {
  const state = requireState(dir);
  const now = params.now ?? (Date.now() / 1000);
  if (
    params.preserveExisting &&
    !(params.delivered && state.phase === "blocked") &&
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
  if (params.delivered || state.phase !== "blocked") clearBlock(state, "delivered");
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
  params: { reason: string; now?: number; delivered?: boolean },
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
  if (params.delivered) clearBlock(state, "delivered");
  writeLoopState(dir, state);
  return state;
}

function syncBatchFile(dir: string, batch: MrFixBatchState): void {
  atomicWriteFile(batchFilePath(dir, batch.batch_id), JSON.stringify(batch, null, 2) + "\n");
}

/** 续接确认与失败回滚都要同步当前返修批次的独立文件。 */
export function saveResumedState(dir: string, state: ReviewLoopState, address?: string): void {
  if (address) {
    state.worker_terminal_id = address;
    if (state.mr_fix) state.mr_fix.worker_terminal_id = address;
  }
  if (state.mr_fix) syncBatchFile(dir, state.mr_fix);
  writeLoopState(dir, state);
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
  if (state.delivery?.verdict === "pass" && state.delivery.sha) {
    return { sha: state.delivery.sha, reportPath: state.delivery.report_path || "" };
  }
  const passHist = [...(state.history ?? [])].reverse().find(h => h.verdict === "pass" && h.sha);
  if (passHist) {
    return { sha: passHist.sha, reportPath: passHist.report_path || "" };
  }
  return { sha: "", reportPath: "" };
}

/** 派发前落盘独立批次上下文，锁定本批可信基线。 */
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
    baseline_sha: baselineSha,
    baseline_report_path: baselineReport,
    worker_terminal_id: params.workerTerminalId ?? state.worker_terminal_id ?? "",
    round: 0,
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
      clearBlock(state, "delivered");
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
    baseline_sha: resolveTrustedBaseline(state).sha,
    baseline_report_path: resolveTrustedBaseline(state).reportPath,
    worker_terminal_id: params.workerTerminalId,
    round: 0,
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
  clearBlock(state, "delivered");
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

/** 直接初始化并激活批次（已有 prepared 文件则激活）。 */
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
  if (!readBatchFile(dir, params.batchId)) {
    prepareMrFixBatch(dir, {
      batchId: params.batchId,
      noteIds: params.noteIds,
      mode: params.mode,
      workerTerminalId: params.workerTerminalId,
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

  const sha = params.currentSha?.trim() || readHead(wt);

  const trusted = resolveTrustedBaseline(state);
  const baseSha = batch ? batch.baseline_sha : trusted.sha;
  const baseReport = batch ? batch.baseline_report_path : trusted.reportPath;

  if (baseSha && baseSha === sha && !batch?.history.length) {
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
  const latest = batch.history.at(-1);
  const passEntry = latest?.verdict === "pass" && (!sha || latest.sha === sha) ? latest : null;
  const canReusePass = Boolean(
    params.reusedPass &&
    !latest &&
    sha &&
    batch.baseline_sha === sha,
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
  const finalReport = passEntry?.report_path || batch.baseline_report_path || "";
  if (params.reportPath && path.resolve(params.reportPath) !== path.resolve(finalReport)) {
    return { ok: false, error: "报告路径与已登记的 PASS 不一致" };
  }

  batch.status = "completed";
  batch.completed_at = now;
  batch.commit_sha = finalSha;
  batch.passed_report_path = finalReport;
  if (params.summary) batch.summary = params.summary.trim();

  if (finalSha) state.last_passed_sha = finalSha;
  if (finalReport) state.last_passed_report_path = finalReport;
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
  params: { batchId?: string; reason: string; summary?: string; now?: number },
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
  batch.status = "needs_human";
  batch.completed_at = now;
  batch.commit_sha = batch.history.at(-1)?.sha;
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
  const commit = (meta.get("commit") ?? "").trim();
  const reviewer = (meta.get("reviewer") ?? "").trim();
  const bindingRaw = meta.get("binding");
  const bindingId = bindingRaw && /^\d+$/.test(bindingRaw) ? Number(bindingRaw) : undefined;
  const batchId = (meta.get("batch") ?? "").trim() || undefined;
  const workItem = (meta.get("workitem") ?? "").trim() || undefined;

  if (!Number.isSafeInteger(round) || round < 1) {
    return { ok: false, error: "META 缺少有效的 Round" };
  }
  if (!bindingId || !Number.isSafeInteger(bindingId)) return { ok: false, error: "META 缺少有效的 Binding" };
  if (!workItem) return { ok: false, error: "META 缺少 WorkItem" };
  if (!reviewer) return { ok: false, error: "META 缺少 Reviewer" };
  if (meta.has("batch") && !batchId) return { ok: false, error: "META 缺少有效的 Batch" };
  if (!/^[0-9a-f]{7,64}$/i.test(commit)) {
    return { ok: false, error: "META 缺少有效的 Commit SHA" };
  }

  const verdictLines = (sections.get("VERDICT") ?? []).map(l => l.trim()).filter(Boolean);
  if (verdictLines.length !== 1) return { ok: false, error: "VERDICT 必须恰有一行结论" };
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

function requireState(dir: string): ReviewLoopState {
  const st = readLoopState(dir);
  if (!st) throw new Error(`未找到工单状态文件: ${stateFilePath(dir)}`);
  return st;
}

function readHead(worktree: string): string {
  if (!worktree || !fs.existsSync(worktree)) return "";
  const result = sh(["git", "-C", worktree, "rev-parse", "HEAD"], 10000);
  return result.code === 0 ? result.stdout.trim() : "";
}

function requireHead(worktree: string, sha: string): void {
  const head = readHead(worktree);
  if (!head || head !== sha) throw new Error(`worktree HEAD (${head || "不可读"}) 与 SHA (${sha}) 不一致`);
}

/** 报告只归属一个绑定与一个验收范围。拒绝过期轮次和不同 SHA，避免旧 PASS 覆盖新结论。 */
export function recordAcceptance(
  dir: string,
  params: { round: number; sha: string; reportPath: string; batchId?: string },
): ReviewLoopState {
  const state = requireState(dir);
  const batch = state.mr_fix;
  if (params.batchId) {
    if (!batch || batch.batch_id !== params.batchId || !["prepared", "in_progress"].includes(batch.status)) {
      throw new Error(`批次 ${params.batchId} 不是当前活动批次`);
    }
  } else if (batch || state.phase !== "developing") {
    throw new Error("当前不能登记首次交付验收，请核对工单状态与 --batch");
  }
  const reportPath = path.resolve(params.reportPath);
  if (reportPath !== path.resolve(defaultReportPath(dir, params.round, params.batchId))) {
    throw new Error("报告路径与验收轮次或批次不一致");
  }
  const report = parseStage2Report(fs.readFileSync(reportPath, "utf8"));
  if (!report.ok) throw new Error(report.error);
  if (report.bindingId !== state.binding_id) throw new Error("报告 Binding 与工单绑定不一致");
  if (report.workItem !== state.ident) throw new Error("报告 WorkItem 与工单标识不一致");
  if (report.batchId !== params.batchId) throw new Error("报告 Batch 与当前批次不一致");
  if (report.round !== params.round) throw new Error("报告 Round 与 --round 不一致");
  if (report.commit !== params.sha) throw new Error("报告 Commit 与 --sha 不一致");
  requireHead(batch?.worktree_path || state.worktree_path, params.sha);

  const scope = batch ?? state;
  const latest = scope.history.at(-1);
  if (params.round <= scope.round) {
    if (latest?.round === params.round && latest.sha === params.sha && latest.verdict === report.verdict
      && latest.report_path === reportPath && latest.reviewer === report.reviewer && latest.summary === report.summary) {
      return state;
    }
    throw new Error("该验收轮次已登记或已过期");
  }
  scope.round = params.round;
  scope.history.push({
    round: params.round,
    sha: params.sha,
    reviewer: report.reviewer,
    verdict: report.verdict,
    summary: report.summary,
    report_path: reportPath,
    handled_at: Date.now() / 1000,
  });
  if (report.verdict === "pass") {
    state.last_passed_sha = params.sha;
    state.last_passed_report_path = reportPath;
  }
  if (batch) syncBatchFile(dir, batch);
  writeLoopState(dir, state);
  return state;
}

/** 受阻时只保存本地提交与报告，不准备发布。 */
export function blockDelivery(
  dir: string,
  params: { sha: string; reportPath: string; reason: string },
): ReviewLoopState {
  const state = requireState(dir);
  if (state.mr_fix || state.phase === "delivered") throw new Error("已有 MR，返修受阻请使用 fail-mr-fix");
  requireHead(state.worktree_path, params.sha);
  const status = sh(["git", "-C", state.worktree_path, "status", "--porcelain"], 15000);
  if (status.code !== 0) throw new Error(`git status 失败: ${status.stderr.trim()}`);
  if (status.stdout.trim()) throw new Error("工作区不干净，请先在本地提交");
  if (!params.reason.trim()) throw new Error("缺少阻塞原因");
  if (!fs.statSync(params.reportPath).isFile()) throw new Error("缺少阻塞报告");
  state.phase = "blocked";
  state.sha = params.sha;
  state.report = path.resolve(params.reportPath);
  state.reason = params.reason.trim();
  state.last_error = state.reason;
  state.delivery = null;
  writeLoopState(dir, state);
  return state;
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
  const sha = readHead(worktreePath);
  if (!sha) {
    reasons.push("无法读取 HEAD SHA");
  } else if (expectedSha && expectedSha !== sha) {
    reasons.push(`HEAD SHA (${sha}) 与验收通过的 SHA (${expectedSha}) 不一致`);
  }
  return reasons.length ? { ok: false, reasons } : { ok: true, sha };
}

export function prepareDelivery(
  dir: string,
  params: { sha: string; round: number; reportPath: string; worktreePath?: string; trunk?: string },
): { ok: true; state: ReviewLoopState } | { ok: false; reasons: string[] } {
  const state = requireState(dir);
  const latest = state.history.at(-1);
  if (state.mr_fix || !["developing", "ready_to_publish"].includes(state.phase)
    || latest?.verdict !== "pass" || latest.round !== params.round
    || latest.sha !== params.sha || latest.report_path !== path.resolve(params.reportPath)) {
    return { ok: false, reasons: ["首次交付需要已登记的同一轮次、SHA 与报告的 PASS"] };
  }
  if ((params.worktreePath && path.resolve(params.worktreePath) !== path.resolve(state.worktree_path))
    || (params.trunk && params.trunk !== state.trunk)) {
    return { ok: false, reasons: ["worktree 或 trunk 与工单不一致"] };
  }
  const check = validateWorktreeCommit(state.worktree_path, state.trunk, params.sha);
  if (!check.ok) return check;
  state.phase = "ready_to_publish";
  state.delivery = {
    sha: latest.sha,
    verdict: "pass",
    round: latest.round,
    report_path: latest.report_path,
    prepared_at: Date.now() / 1000,
  };
  writeLoopState(dir, state);
  return { ok: true, state };
}

export function recordDeliveredMr(
  dir: string,
  params: { mrIid: number; mrUrl: string },
): ReviewLoopState {
  const state = requireState(dir);
  if (!state.delivery || state.phase === "blocked") {
    throw new Error("请先完成 prepare-delivery，再登记 MR");
  }
  clearBlock(state, "delivered");
  state.delivery.mr_iid = params.mrIid;
  state.delivery.mr_url = params.mrUrl;
  writeLoopState(dir, state);
  return state;
}

/** 续派通过 hc send 完成。标签只能证明初次派发或显式标记的轮次，仍需主控核实最新回报。 */
export function inspectRecovery(dir: string, worktreePath?: string, terminals: HcTerminal[] = []) {
  const state = readLoopState(dir);
  if (!state) return { action: "develop" };
  const workers = terminals.flatMap(t => {
    const labels = t.labels;
    if (labels?.plane_binding !== String(state.binding_id) || !labels.orch) return [];
    const rev = Number(labels.orch_rev);
    const labeled = Number.isSafeInteger(rev) && rev > 0;
    return [{
      address: t.address,
      job: labels.orch,
      access: labels.orch_access,
      rev: labeled ? rev : 1,
      rev_source: labeled ? "label" : "initial",
      state: t.state,
      status: extractHcStatus(t.status),
    }];
  });
  const batch = state.mr_fix;
  const latest = (batch ?? state).history.at(-1) ?? null;
  const head = readHead(worktreePath || state.worktree_path);
  const data = {
    workers,
    batch_id: batch?.batch_id,
    head_sha: head,
    last_acceptance: latest,
    next_round: (batch ?? state).round + 1,
  };
  if (state.phase === "blocked" || batch?.status === "needs_human") {
    return { ...data, action: "blocked", reason: state.reason || batch?.last_error };
  }
  if (state.phase === "delivered" && (!batch || !["prepared", "in_progress"].includes(batch.status))) {
    return { ...data, action: "done", delivery: state.delivery };
  }
  if (state.phase === "ready_to_publish" && state.delivery?.sha === head) {
    return { ...data, action: "publish_or_verify_mr", delivery: state.delivery };
  }
  if (workers.some(w => w.state === "live" && w.status === "working")) {
    return { ...data, action: "check_workers" };
  }
  if (latest && latest.sha === head) {
    if (latest.verdict === "fail") return { ...data, action: "continue_fix" };
    return { ...data, action: batch ? "push_and_finish_mr_fix" : "prepare_delivery" };
  }
  return { ...data, action: batch ? "batch_scope" : latest || workers.length ? "verify" : "develop" };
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
  archivedLogs: Array<{ name: string; key: string; path: string; size: number; content: string }>;
};

export function listBindingArtifacts(dir: string): BindingArtifacts {
  const state = readLoopState(dir);
  const resumeContext = readResumeContext(dir);
  const batches: MrFixBatchState[] = [];
  const reports: BindingArtifacts["reports"] = [];
  const archivedLogs: BindingArtifacts["archivedLogs"] = [];

  if (!fs.existsSync(dir)) return { state, resumeContext, batches, reports, archivedLogs };

  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (name.startsWith("accept-") && name.endsWith(".md")) {
      try {
        const content = fs.readFileSync(full, "utf8");
        reports.push({ name, path: full, content, parsed: parseStage2Report(content) });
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
  return { state, resumeContext, batches, reports, archivedLogs };
}
