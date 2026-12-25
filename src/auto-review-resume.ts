import type { Database } from "bun:sqlite";
import { AUTO_MERGE_ENABLED } from "./config";
import { queueDb } from "./db";
import {
  evaluateMergeReviewCiGate, getMergeRequestHumanActivity, getMergeRequestReviewState,
  mergeReadiness, RESUME_COMMENT,
} from "./gitlab";
import { bindingArtifactDir, ensureAutoReviewReady, readLoopState, type ReviewLoopState } from "./review_protocol";
import { gitValue, matchesWorktree, runGit, validateWorktreeSpec, type WorktreeSpec } from "./worktree";

/** 正常收口与巡检共用。自动打回的返修不能刷新独立审核轮次。 */
export function completeMrFix(row: any, state: ReviewLoopState, now: number, enabled = AUTO_MERGE_ENABLED) {
  const db = queueDb();
  const batch = state.mr_fix!;
  const sha = batch.commit_sha || "";
  const byHuman = db.query(
    "SELECT 1 FROM review_notes WHERE binding_id = ? AND handled = 1 AND author NOT IN ('', 'merge-reviewer') "
    + "AND note NOT LIKE '[Agent]%' AND note != ? AND id IN (SELECT value FROM json_each(?)) LIMIT 1",
  ).get(row.id, RESUME_COMMENT, JSON.stringify(batch.note_ids));
  // 人工评论返修已通过，解除阻塞不依赖是否启用自动合并。
  const resolved = Boolean(row.needs_human && byHuman && sha && sha === state.last_passed_sha);
  return db.transaction(() => {
    const fresh = db.query(
      "UPDATE work_bindings SET status = 'mr_open', needs_human = CASE WHEN ? THEN 0 ELSE needs_human END, "
      + "fail_reason = CASE WHEN needs_human = 0 OR ? THEN '' ELSE fail_reason END "
      + "WHERE id = ? AND status = 'working' RETURNING *",
    ).get(Number(resolved), Number(resolved), row.id) as any;
    if (fresh && !fresh.needs_human) {
      ensureAutoReviewReady(bindingArtifactDir(row.id), { sha: sha || state.delivery?.sha, now, reset: true, resume: enabled && resolved });
    }
    return fresh;
  }).immediate();
}

type Options = {
  now?: number;
  autoMergeEnabled?: boolean;
  getMergeRequestReviewStateFn?: typeof getMergeRequestReviewState;
  getMergeRequestHumanActivityFn?: typeof getMergeRequestHumanActivity;
  commentAt?: number;
};

function reject(reason: string, error: string) {
  return { ok: false as const, reason, error };
}

function clean(spec: WorktreeSpec, sha: string) {
  return matchesWorktree(spec, sha) && !gitValue(spec.worktreePath, "status", "--porcelain");
}

/** 人工可能在别处推送。只允许干净的原工作树快进到 GitLab 确认过的源分支。 */
async function alignSource(spec: WorktreeSpec, sha: string, current: () => boolean) {
  validateWorktreeSpec(spec);
  const { repoDir, worktreePath, branch } = spec;
  const head = gitValue(worktreePath, "rev-parse", "HEAD");
  if (!clean(spec, head)) return false;
  if (head === sha) return true;
  const ref = `refs/remotes/origin/${branch}`;
  if (await runGit(repoDir, "fetch", "--no-tags", "--no-recurse-submodules", "origin",
    `+refs/heads/${branch}:${ref}`) !== 0) return false;
  if (gitValue(repoDir, "rev-parse", "--verify", ref) !== sha || !current() || !clean(spec, head)) return false;
  return await runGit(worktreePath, "merge", "--ff-only", "--no-overwrite-ignore", sha) === 0 && clean(spec, sha);
}

/** 评论和 CLI 共用。只重新进入等待，后续目标分支同步、独立审核和合并门禁仍由调度器执行。 */
export async function resumeAutoReview(db: Database, binding: number, opts: Options = {}) {
  // 在首次远程查询前固定起点，避免漏过查询或快进期间新增的人工评论。
  const now = opts.now ?? Date.now() / 1000;
  if (!(opts.autoMergeEnabled ?? AUTO_MERGE_ENABLED)) return reject("disabled", "未启用 AUTO_MERGE_ENABLED");
  const dir = bindingArtifactDir(binding);
  const getRow = () => db.query("SELECT * FROM work_bindings WHERE id = ?").get(binding) as any;
  const row = getRow();
  if (row?.status !== "mr_open" || !row.gitlab_project_id || !row.mr_iid) {
    return reject("binding_not_mr_open", "需要已绑定原 MR 的 mr_open 工单");
  }
  const state = readLoopState(dir);
  const ar = state?.auto_review;
  const batch = state?.mr_fix;
  if (!state || state.binding_id !== binding || ar?.status === "running" || ar?.status === "merged"
    || batch?.status === "prepared" || batch?.status === "in_progress") {
    return reject("binding_busy", "请核对工单状态并等待返修或审核结束");
  }
  if (!row.needs_human && ar?.status !== "aborted" && ar?.status !== "needs_human") {
    return { ok: true as const, binding, skipped: true, reason: "already_active" };
  }
  // 人工接手后仍有人工标记，调度器可能晚于评论才将 waiting 改为 aborted。
  const paused = Math.max(row.created_at, state.delivery?.prepared_at ?? 0, batch?.completed_at ?? 0,
    ar?.abort_reason === "binding_needs_human" ? ar.ready_at : ar?.finished_at ?? 0, ar?.resumed_at ?? 0);
  if (opts.commentAt != null && opts.commentAt <= paused) return reject("stale_comment", "恢复评论早于本次人工介入");
  const pending = () => db.query(
    "SELECT 1 FROM review_notes WHERE binding_id = ? AND handled = 0 AND note != ? LIMIT 1",
  ).get(binding, RESUME_COMMENT);
  if (pending()) return reject("pending_review_notes", "请先处理待返修评论");
  const target = { projectId: row.gitlab_project_id, mrIid: row.mr_iid };
  const live = await (opts.getMergeRequestReviewStateFn ?? getMergeRequestReviewState)(target);
  if (!live.ok) return reject("mr_query_failed", "无法读取 GitLab MR");
  const mr = live.mr;
  const sha = mr.sha;
  const spec = { repoDir: row.repo_dir, worktreePath: row.worktree_path, branch: row.branch, trunk: row.trunk || state.trunk };
  if (mr.state !== "opened" || mr.draft || mr.workInProgress || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)
    || mr.projectId !== target.projectId || mr.iid !== target.mrIid
    || (mr.sourceProjectId != null && mr.sourceProjectId !== target.projectId)
    || mr.sourceBranch !== spec.branch || mr.targetBranch !== spec.trunk) {
    return reject("mr_mismatch", "请核对 MR 开放状态、草稿、项目、源分支和目标分支");
  }
  if (mergeReadiness(mr) === "conflict") return reject("mr_conflict", "请先解决合并冲突");
  if (evaluateMergeReviewCiGate(mr) === "fail") return reject("ci_failed", "请先修复失败的 CI");
  const since = opts.commentAt ?? now;
  const human = await (opts.getMergeRequestHumanActivityFn ?? getMergeRequestHumanActivity)({ ...target, since });
  if (!human.ok || human.hasUnresolvedDiscussion || human.hasHumanNote) {
    return reject("human_activity", "请核对新增人工评论和未解决的讨论");
  }
  // 网络等待期间可能已合并、重新派发或收到其他评论。事务内按同一审核周期再次核对。
  const current = () => {
    const fresh = getRow();
    const loop = readLoopState(dir);
    return fresh?.status === "mr_open" && fresh.needs_human === row.needs_human
      && fresh.mr_iid === target.mrIid && fresh.gitlab_project_id === target.projectId
      && fresh.branch === spec.branch && fresh.trunk === row.trunk && fresh.worktree_path === spec.worktreePath
      && fresh.repo_dir === spec.repoDir && loop?.binding_id === binding && loop.mr_fix?.batch_id === batch?.batch_id
      && loop.auto_review?.status === ar?.status && loop.auto_review?.finished_at === ar?.finished_at
      && loop.auto_review?.resumed_at === ar?.resumed_at && !pending();
  };
  const mismatch = reject("worktree_mismatch", "请检查原工单工作树、分支、未提交改动以及是否能快进到 MR 最新提交");
  try {
    if (!await alignSource(spec, sha, current)) return mismatch;
  } catch { return mismatch; }
  return db.transaction(() => {
    if (!current()) return reject("binding_changed", "恢复期间工单或评论已变化，请重新核对");
    db.query("UPDATE work_bindings SET needs_human = 0, fail_reason = '' WHERE id = ?").run(binding);
    ensureAutoReviewReady(dir, { sha, now, resume: true });
    return { ok: true as const, action: "resumed", binding, sha };
  }).immediate();
}
