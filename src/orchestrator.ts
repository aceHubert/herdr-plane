/** 调度循环（第二阶段 · 工单级监督 + MR 空闲复用与回收）：
 *  - dispatchWorking：并发池派发 queued 绑定（准备工单工作树 + 初始化工单目录 + 拉起主会话）
 *  - reconcileWorkingBindings：监控主/子会话存活与阻塞、对账 MR 交付、显式确认 MR 返修完成并开启/重置空闲窗口
 *  - reconcileAndDispatchMrOpen：按绑定串行处理 mr_open 评论复用、超时回收与断线后从原 worktree 续接重启
 *  注意：本模块仅管理工单级状态，不读写逐轮验收状态。 */
import fs from "node:fs";
import {
  AUTO_MERGE_CI_GRACE_SEC,
  AUTO_MERGE_DELAY_SEC,
  AUTO_MERGE_ENABLED,
  AUTO_MERGE_MAX_ROUNDS,
  AUTO_MERGE_REVIEW_TIMEOUT_SEC,
  BOOT_GRACE_SEC,
  MAX_APP_CONCURRENT,
  MAX_GENERAL_CONCURRENT,
  MAX_MERGE_REVIEW_CONCURRENT,
  MAX_REVIEW_ERRORS,
  MAX_REVIEW_ROUNDS,
  MAX_REVIEW_SECONDS,
  MAX_WORKING_SECONDS,
  MERGE_REVIEW_TEMPLATE,
  POLL_INTERVAL,
  REVIEW_DEBOUNCE_SEC,
  REVIEW_TEMPLATE,
  STALL_MAX_SECONDS,
  STALL_NOTIFY_DELAY_SEC,
  STALL_RELEASE_SEC,
  WORKER_IDLE_TIMEOUT_SECONDS,
} from "./config";
import { dbAll, dbGet, dbRun, queueDb } from "./db";
import { completeMrFix, resumeAutoReview } from "./auto-review-resume";
import {
  archiveBindingSessionLogs,
  cleanupAutoReviewTerminals,
  cleanupBindingTerminals,
  cleanupTempSimulators,
  cleanupTmpArtifacts,
  saveBindingResumeSnapshot,
} from "./cleanup";
import { unfinishedUpstream } from "./dependencies";
import {
  detectTrunk,
  RESUME_COMMENT,
  evaluateMergeReviewCiGate,
  findDeliveredMr,
  getMergeRequestHumanActivity,
  getMergeRequestReviewState,
  handleGitlabMrEvent,
  mergeReadiness,
  type MergeRequestReviewSnapshot,
} from "./gitlab";
import { reapUnrecycledTerminalBindings } from "./patrol";
import {
  HC_SNAPSHOT,
  buildSessionTree,
  buildSubtreeById,
  flattenSessionTree,
  hcKill,
  hcKillAndRm,
  hcLsAll,
  hcLsNames,
  hcRunBg,
  hcSend,
  makeMergeReviewName,
  type HcTerminal,
  type SessionTreeNode,
} from "./hc";
import { log } from "./log";
import { syncMergeTarget } from "./merge-target";
import { hasNotified, notifyBinding, type NotifierDeps } from "./mr-notify";
import { ensureBindingRepo } from "./repo";
import {
  abortPreparedMrFixBatch,
  activateMrFixBatch,
  bindingArtifactDir,
  ensureAutoReviewReady,
  ensureLoopStateForBinding,
  failMrFixBatch,
  initLoopState,
  markAutoReviewAborted,
  markAutoReviewRepairInjected,
  markIdleRecycled,
  openIdleWindow,
  prepareMrFixBatch,
  readLoopState,
  readResumeContext,
  recordAutoReviewDispatch,
  recordAutoReviewVerdict,
  type AutoReviewState,
  type MrFixBatchState,
  type ResumeContext,
  type ReviewLoopState,
} from "./review_protocol";
import { slotReleased, workingTimeoutKind, type WorkingTimeoutKind } from "./stall";
import { trustDirForAgents } from "./trust";
import { sleepWake, wakeNow } from "./wake";
import { prepareWorktree, WorktreeError } from "./worktree";

export type ReconcileOpts = {
  terminals?: HcTerminal[] | null;
  idleTimeoutSec?: number;
  now?: number;
  maxReviewRounds?: number;
  maxReviewErrors?: number;
  reviewTimeoutSec?: number;
  reviewTemplate?: string;
  stallDelaySec?: number;
  findDeliveredMrFn?: typeof findDeliveredMr;
  notifyDeps?: NotifierDeps;
  autoMergeEnabled?: boolean;
  autoMergeDelaySec?: number;
  autoMergeMaxRounds?: number;
  autoMergeReviewTimeoutSec?: number;
  autoMergeCiGraceSec?: number;
  maxMergeReviewConcurrent?: number;
  mergeReviewTemplate?: string;
  autoReviewPollIntervalSec?: number;
  getMergeRequestReviewStateFn?: typeof getMergeRequestReviewState;
  getMergeRequestHumanActivityFn?: typeof getMergeRequestHumanActivity;
  syncMergeTargetFn?: typeof syncMergeTarget;
  handleGitlabMrEventFn?: typeof handleGitlabMrEvent;
};

const STALL_SINCE = new Map<number, number>();
const STALL_HANDLED_KEY = new Map<number, string>();
/** 已为哪一次停摆（绑定 → 停摆起点）记过释放并发槽的日志，恢复工作或离开 working 时清除。 */
const STALL_RELEASED = new Map<number, number>();
const MR_OPEN_BLOCKED_SINCE = new Map<number, number>();
const AUTO_REVIEW_POLL_AT = new Map<number, number>();
const AUTO_REVIEW_STALL_NOTIFIED = new Map<number, string>();
const AUTO_REVIEW_DONE_SINCE = new Map<number, number>();

type WorkingStallInfo = {
  target: SessionTreeNode;
  reason: string;
  keySuffix: string;
  immediate: boolean;
  hasExplicitBlock: boolean;
};

/** 统一停摆判定：任务未结束且整棵会话树无存活终端处于 working 时返回停摆信息。 */
function inspectWorkingStall(
  tree: SessionTreeNode,
  state: ReviewLoopState | null,
  hasMr: boolean,
): WorkingStallInfo | null {
  const liveNodes = flattenSessionTree(tree).filter(n => n.state === "live");
  if (!liveNodes.length) return null;
  if (liveNodes.some(n => n.status === "working")) return null;

  const blockedNode = liveNodes.find(n => n.status === "blocked") ?? null;
  const errorNode = liveNodes.find(n => n.status === "error") ?? null;
  const phaseNeedsHuman = !hasMr && state?.phase === "needs_human" && !state?.delivery;
  // 普通 shell 或未报状态的终端 status 为 null，除非树上已明确出现 blocked/error/needs_human，否则不误判为停摆
  if (!blockedNode && !errorNode && !phaseNeedsHuman && liveNodes.some(n => n.status === null)) {
    return null;
  }

  const target = blockedNode ?? errorNode ?? tree;
  const reason = phaseNeedsHuman
    ? `验收异常重试耗尽 (${state?.last_error || "needs_human"})`
    : blockedNode
      ? "终端等待人工确认 (blocked)"
      : errorNode
        ? "终端异常暂停 (error)"
        : hasMr
          ? "所有 Agent 已停止工作，MR 返修尚未完成"
          : "所有 Agent 已停止工作，MR 尚未创建";

  let keySuffix = "";
  if (phaseNeedsHuman) {
    keySuffix = `phase_needs_human:${state?.last_error || "exhausted"}`;
  } else if (liveNodes.some(n => n.turn !== null)) {
    keySuffix = [...liveNodes]
      .sort((a, b) => a.address.localeCompare(b.address))
      .map(n => `${n.address}@${n.turn ?? "-"}`)
      .join(",");
  }
  return {
    target,
    reason,
    keySuffix,
    immediate: phaseNeedsHuman,
    hasExplicitBlock: Boolean(blockedNode || errorNode),
  };
}

function clearStallTracking(bindingId: number): void {
  STALL_SINCE.delete(bindingId);
  STALL_HANDLED_KEY.delete(bindingId);
  STALL_RELEASED.delete(bindingId);
}

/** 停摆记账，须先于超时判定：会话树无 Agent 工作时记下本轮停摆起点（显式 blocked/error 或 phase=needs_human
 * 立即记，其余过启动宽限期后记），恢复工作后把这段停摆累加进 stalled_seconds，执行时限只计有效执行时长。
 * 返回带上最新停摆字段的行；停摆满 STALL_RELEASE_SEC 释放并发槽、以及其后恢复时各记一条日志。 */
function syncStall(r: any, stall: WorkingStallInfo | null, wallElapsed: number, now: number): any {
  const counted = Boolean(stall) && (stall!.hasExplicitBlock || stall!.immediate || wallElapsed >= BOOT_GRACE_SEC);
  if (!counted) {
    if (r.stall_since == null) return r;
    const stalledSeconds = Number(r.stalled_seconds ?? 0) + Math.max(0, now - r.stall_since);
    dbRun("UPDATE work_bindings SET stalled_seconds = ?, stall_since = NULL WHERE id = ?", stalledSeconds, r.id);
    if (STALL_RELEASED.delete(r.id)) {
      log(`[stall-resume] binding=${r.id} ${r.ident} 停摆 ${Math.round(now - r.stall_since)}s 后恢复工作，重新占用并发槽`);
    }
    return { ...r, stalled_seconds: stalledSeconds, stall_since: null };
  }
  if (r.stall_since != null) {
    if (now - r.stall_since >= STALL_RELEASE_SEC && STALL_RELEASED.get(r.id) !== r.stall_since) {
      STALL_RELEASED.set(r.id, r.stall_since);
      log(`[stall-release] binding=${r.id} ${r.ident} 停摆已满 ${Math.round(now - r.stall_since)}s（${stall!.reason}），不再占用并发槽`);
    }
    return r;
  }
  dbRun("UPDATE work_bindings SET stall_since = ? WHERE id = ?", now, r.id);
  return { ...r, stall_since: now };
}

const REVIEW_FIX_RULE = "每轮 verify 接受报告并返回 fix 时，结合需求、本轮 SHA 和检查结果逐条复核 [BLOCKING]。"
  + "存在当前 worktree 内可修的代码、测试或仓库配置问题时，记录 start-fix，仅修复已核实的项目问题并复验新提交。"
  + "确认无可修项时当轮结束验收，不凑提交、不重送复验，直接进入第 6 步。";

function buildDevPrompt(row: any, artifactDir: string, base: string): string {
  return (
    `处理 Plane Work Item ${row.ident}（Binding ID: ${row.id}，Work Item ID: ${row.work_item_id}，` +
    `Plane Project ID: ${row.plane_project_id}，目标端: ${row.platform_hint}）：${row.prompt_title}\n\n` +
    `工单级参数（由调度器预设）：\n` +
    `- trunk 主分支: ${row.trunk}\n` +
    `- worktree 路径: ${row.worktree_path}\n` +
    `- 分支名: ${row.branch}\n` +
    `- 验收工单目录（worktree 之外）: ${artifactDir}\n` +
    `- 验收模板: ${REVIEW_TEMPLATE}\n` +
    `- 验收上限: 最多 ${MAX_REVIEW_ROUNDS} 轮，单轮超时 ${MAX_REVIEW_SECONDS}s，执行异常最多重试 ${MAX_REVIEW_ERRORS} 次\n\n` +
    `若 herdr-ctl 不在 PATH，使用 "$HOME/bin/herdr-ctl"。\n\n` +
    `调度器已启动当前开发主会话。请在本会话执行以下步骤：\n` +
    `1. 调度器已从 origin/${row.trunk} 的 ${base} 创建工单 worktree。先核对 git rev-parse --show-toplevel、git symbolic-ref --short HEAD、git rev-parse HEAD 与上述路径、工单分支和起始提交一致。\n` +
    `   任一检查失败立即停止并报告。只在该 worktree 开发和测试，禁止重建、切分支或回到主仓开发。\n` +
    `2. 获取 Plane Work Item ${row.ident}，读取完整描述和其中显式引用的 Pages，将工单状态更新为 In Progress。\n` +
    `3. 完成本地开发、运行静态检查与单元测试后，执行 git add -A、暂存区自检，形成单个本地提交（origin/${row.trunk}..HEAD 恰有 1 个 commit）并记录 SHA=$(git rev-parse HEAD)。\n` +
    `4. 首次本地提交完成后，在当前主会话执行 hc run --bg，使用 ${REVIEW_TEMPLATE} 创建验收子终端。` +
    `将当前主终端 ID 传给 reviewer 用于回调。记录子终端 ID，校验 first_message.sent，` +
    `执行 herdr-ctl review request 与 start-timer，随后结束当前对话轮次并保持主会话存活。\n` +
    `5. 收到 [REVIEW_DONE] / [REVIEW_TIMEOUT] 后用 herdr-ctl review verify 去重校验。${REVIEW_FIX_RULE}返修时用 git commit --amend --no-edit 保持单 commit，通过 hc send 向原 reviewer 发起复验。\n` +
    `6. 执行 herdr-ctl review prepare-delivery，使用本轮 SHA 和报告。PASS 用 --verdict pass，确认无可修项提前结束或返回 publish_needs_human 时必须用 --verdict fail --needs-human。仅在交付校验通过且 HEAD === SHA 后 git push -u origin ${row.branch}。将改动摘要、验证结果、Agent 验收摘要（needs_human 时追加「## 未解决的验收问题」区块，写明阻塞证据和人工处理条件）、Refs ${row.ident} 写入 ${artifactDir}/mr-description.md，末行原样保留 Plane-Binding: ${row.id}，然后执行 herdr-ctl mr create --binding ${row.id} --title "feat(${row.ident}): <简短标题>" --description-file ${artifactDir}/mr-description.md（修复类标题使用 fix）。命令返回 MR 的 iid 和 URL，再调用 herdr-ctl review record-delivered 并在 Plane 贴 MR 链接。\n` +
    `7. 完成 record-delivered 与 Plane 评论后，结束当前对话轮次。`
  );
}

function formatMrComments(notes: any[]): string {
  return notes.map(n =>
    `- @${n.author}` + (n.file_loc ? `（${n.file_loc}）` : "") + `: ${n.note}`).join("\n");
}

function buildMrReviewBatchPrompt(params: {
  row: any;
  notes: any[];
  artifactDir: string;
  batch: MrFixBatchState;
  mode: "reuse" | "respawn";
  resume?: ResumeContext;
}): string {
  const { row, notes, artifactDir, batch, mode, resume } = params;
  const mrIid = resume?.mr_iid ?? row.mr_iid ?? "?";
  const mrUrl = resume?.mr_url || row.mr_url || "";
  const trunk = batch.trunk || resume?.trunk || row.trunk || "master";
  const baseLine = batch.baseline_sha
    ? `${batch.baseline_sha}${batch.baseline_report_path ? ` (报告: ${batch.baseline_report_path})` : ""}`
    : "（无可信 PASS 基线，需验收当前 MR 完整差异）";
  const headHint = mode === "respawn"
    ? `从原 worktree 续接处理 GitLab MR !${mrIid}${mrUrl ? ` (${mrUrl})` : ""} 的人工 Review 修改意见`
    : `GitLab MR !${mrIid}${mrUrl ? ` (${mrUrl})` : ""}（分支 ${row.branch}）收到以下人工 Review 修改意见`;
  const resumeBlock = mode === "respawn" && resume
    ? `- 续接最近提交 SHA: ${resume.last_commit_sha || "请运行 git rev-parse HEAD 查看"}\n`
      + `- 前期报告路径: ${resume.report_paths.length ? resume.report_paths.join(", ") : "无"}\n`
    : "";

  return (
    `${headHint}（Batch ID: ${batch.batch_id}）：\n` +
    `- Work Item: ${row.ident} (Binding ID: ${row.id})\n` +
    `- worktree 目录: ${row.worktree_path}（不要重建 worktree 或切分支）\n` +
    `- 分支 / 目标主分支: ${row.branch} -> origin/${trunk}\n` +
    `- 工单验收目录: ${artifactDir}\n` +
    `- 本批验收配置: 模板=${batch.review_template}，最多 ${batch.max_rounds} 轮（从第 1 轮第 1 次尝试开始），单轮超时 ${batch.review_timeout_sec}s，执行异常最多 ${batch.max_errors} 次\n` +
    `- 本批可信基线: ${baseLine}\n` +
    resumeBlock +
    `\n待处理的 Review 修改意见：\n${formatMrComments(notes)}\n\n` +
    `若 herdr-ctl 不在 PATH，使用 "$HOME/bin/herdr-ctl"。\n` +
    `请严格执行本批独立验收闭环（不新建 MR）：\n` +
    `1. 在原 worktree 逐条处理修改意见并自测；如有代码改动，执行 git add -A、暂存区自检后追加本批提交，保留已推送的提交与目标分支合并记录。记录 SHA=$(git rev-parse HEAD)。\n` +
    `2. 判定验收范围：运行 herdr-ctl review batch-scope --dir ${artifactDir} --batch ${batch.batch_id} --worktree ${row.worktree_path}\n` +
    `   - 若 mode=reuse_pass（未改代码且当前 SHA 已有有效 PASS）：直接执行第 5 步，传 --reused-pass 跳过重验。\n` +
    `   - 若 mode=incremental 或 full_mr：按返回的 diff_range 组织本批验收（incremental 可附带 baseline_report_path 给 reviewer）。\n` +
    `3. 查找并选择本批首次验收的 reviewer（每批均从 round=1, attempt=1 开始）：\n` +
    `   运行 herdr-ctl review select-reviewer --worker "$HC_TERMINAL_ID" --ident ${row.ident} --binding ${row.id} --template ${batch.review_template}${batch.reviewer_terminal_id ? ` --preferred ${batch.reviewer_terminal_id}` : ""}\n` +
    `   - action=reuse：从返回值取 reviewer_id，直接执行 hc send <reviewer_id> 给该原终端发送本批首轮验收任务，并传入新 Batch ID（${batch.batch_id}）、Round=1、Attempt=1、当前 SHA、差异基线（diff_base 与 diff_range，incremental 时附带 baseline_report_path）、report_path（${artifactDir}/report-${batch.batch_id}-r1-a1.md）与主终端 ID（$HC_TERMINAL_ID）；\n` +
    `   - action=spawn_new：没有可用 reviewer 时，按返回的 suggested_name 执行 hc run --bg --json --name <suggested_name> --cwd ${row.worktree_path} ${batch.review_template} "<验收任务>" 创建子终端并校验 first_message.sent。\n` +
    `   - 随后带 --batch ${batch.batch_id} --sha "$SHA" --reviewer <reviewer_id> 执行 herdr-ctl review request 与 start-timer，结束本轮对话等待回调。\n` +
    `4. 收到 [REVIEW_DONE] / [REVIEW_TIMEOUT] 后带 --batch ${batch.batch_id} 执行 herdr-ctl review verify（忽略 duplicate / stale）。${REVIEW_FIX_RULE}返回 needs_human_stop 时也进入第 6 步。复验优先复用原 reviewer，同轮异常重试或切换 reviewer 时带 --sha 与 --reviewer 执行 record-error / replace-attempt。\n` +
    `5. 仅在取得本批有效 PASS（或 reuse_pass）后，核对 HEAD === SHA 再 git push -u origin ${row.branch} 更新原 MR，用 herdr-ctl mr comment --binding ${row.id} --body-file <回复文件路径> 回复本批修改与验收结果（正文以 [Agent] 开头；不要自行读取或使用 GitLab Token），并执行：\n` +
    `   herdr-ctl review finish-mr-fix --dir ${artifactDir} --batch ${batch.batch_id} --sha "$(git rev-parse HEAD)" --report <pass_report_path_or_empty> [--reused-pass] --summary "<简短摘要>"\n` +
    `   执行完成后结束当前对话轮次。\n` +
    `6. 若达本批轮次上限仍 FAIL、确认无可修项提前结束，或执行异常耗尽：严禁推送覆盖原 MR，保留本地提交与报告现场，执行：\n` +
    `   herdr-ctl review fail-mr-fix --dir ${artifactDir} --batch ${batch.batch_id} --reason "<本批阻塞原因>" --summary "<验证证据和人工处理条件>"\n` +
    `   随后结束当前对话轮次，等待人工介入。`
  );
}

/** 并发池剩余可派发的类型：停摆满 STALL_RELEASE_SEC 的 working 绑定已释放并发槽，不计入占用。 */
function allowedPools(active: Set<string>, now = Date.now() / 1000): number[] {
  const rows = dbAll("SELECT is_app, hc_session, stall_since FROM work_bindings WHERE status = 'working'")
    .filter(r => !slotReleased(r, now));
  const appCnt = rows.filter(r => r.is_app && active.has(r.hc_session)).length;
  const genCnt = rows.filter(r => !r.is_app && active.has(r.hc_session)).length;
  const pools: number[] = [];
  if (appCnt < MAX_APP_CONCURRENT) pools.push(1);
  if (genCnt < MAX_GENERAL_CONCURRENT) pools.push(0);
  return pools;
}

/** 1. 并发池派发 queued 绑定，工作树就绪后才启动开发会话。 */
export async function dispatchWorking(): Promise<boolean> {
  const active = hcLsNames() ?? new Set<string>();
  let queued = dbAll("SELECT * FROM work_bindings WHERE status = 'queued' ORDER BY id ASC LIMIT 8");
  if (!queued.length) return false;

  for (const row of queued.filter(r => r.is_app === null).slice(0, 2)) {
    if (!(await ensureBindingRepo(row))) {
      dbRun("UPDATE work_bindings SET status = 'failed', fail_reason = 'repo_not_found', needs_human = 1 WHERE id = ?", row.id);
      notifyFailed(row.id);
    }
  }
  queued = dbAll("SELECT * FROM work_bindings WHERE status = 'queued' ORDER BY id ASC LIMIT 8");

  const pools = allowedPools(active, Date.now() / 1000);
  for (const row of queued) {
    if (row.is_app === null || !pools.includes(row.is_app)) continue;
    if (active.has(row.hc_session)) {
      log(`[skip] ${row.hc_session} 名称仍被占用，等待下轮`);
      return false;
    }
    if (!(await ensureBindingRepo(row))) {
      dbRun("UPDATE work_bindings SET status = 'failed', fail_reason = 'repo_not_found', needs_human = 1 WHERE id = ?", row.id);
      notifyFailed(row.id);
      continue;
    }
    try {
      const pending = await unfinishedUpstream(row.plane_workspace, row.plane_project_id, row.work_item_id);
      if (pending) {
        log(`[dep-wait] binding=${row.id} ${row.ident} ${pending}，暂缓派发`);
        continue;
      }
    } catch (e) {
      log(`[warn] 依赖检查失败 binding=${row.id}（${e}），保守放行派发`);
    }

    let trunk = String(row.trunk ?? "").trim();
    if (!trunk) {
      trunk = detectTrunk(row.repo_dir) ?? "";
      if (!trunk) {
        dbRun("UPDATE work_bindings SET status = 'failed', fail_reason = 'no_trunk', needs_human = 1 WHERE id = ?", row.id);
        log(`[failed] binding=${row.id} ${row.ident} 主分支探测失败（no_trunk）`);
        notifyFailed(row.id);
        continue;
      }
      dbRun("UPDATE work_bindings SET trunk = ? WHERE id = ?", trunk, row.id);
    }

    let base: string;
    try {
      base = await prepareWorktree({
        repoDir: row.repo_dir, worktreePath: row.worktree_path, branch: row.branch, trunk,
      });
    } catch (error) {
      const reason = error instanceof WorktreeError ? error.message : "worktree_prepare_failed:unexpected";
      const result = dbRun(
        "UPDATE work_bindings SET status = 'failed', fail_reason = ?, needs_human = 1 WHERE id = ? AND status = 'queued'",
        reason, row.id,
      );
      if (result.changes) {
        log(`[failed] binding=${row.id} ${row.ident} origin/${trunk} 工单工作树准备失败（${reason}）`);
        notifyFailed(row.id);
      }
      continue;
    }

    // 等待 Git 期间，绑定可能已被关闭，不能重新派发。
    if (!dbGet("SELECT 1 FROM work_bindings WHERE id = ? AND status = 'queued'", row.id)) continue;
    cleanupTmpArtifacts(row.ident);
    hcKillAndRm(row.hc_session);

    const artifactDir = bindingArtifactDir(row.id);
    initLoopState(artifactDir, {
      bindingId: row.id,
      ident: row.ident,
      trunk,
      branch: row.branch,
      worktreePath: row.worktree_path,
      reviewTemplate: REVIEW_TEMPLATE,
      maxRounds: MAX_REVIEW_ROUNDS,
      maxErrors: MAX_REVIEW_ERRORS,
      reviewTimeoutSec: MAX_REVIEW_SECONDS,
    });

    const now = Date.now() / 1000;
    const claimed = dbRun(
      "UPDATE work_bindings SET status = 'working', started_at = ?, working_started_at = ?, "
      + "fail_reason = '', needs_human = 0, stalled_seconds = 0, stall_since = NULL WHERE id = ? AND status = 'queued'",
      now, now, row.id,
    );
    if (!claimed.changes) continue;
    const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", row.id);
    trustDirForAgents(fresh.worktree_path);
    const spawned = hcRunBg({
      name: fresh.hc_session, template: fresh.template, cwd: fresh.worktree_path,
      prompt: buildDevPrompt(fresh, artifactDir, base),
    });
    if (spawned.ok && spawned.firstMessageSent !== false) {
      log(`[spawn] binding=${fresh.id} ${fresh.hc_session} origin/${trunk}@${base} -> ${fresh.worktree_path}（app=${fresh.is_app}, ${fresh.platform_hint}）`);
      return true;
    }
    log(`[warn] hc 拉起或首条任务发送失败 binding=${fresh.id} (${fresh.hc_session}): ${spawned.stderr}`);
    hcKillAndRm(fresh.hc_session);
    dbRun("UPDATE work_bindings SET status = 'failed', fail_reason = 'worker_spawn_failed', needs_human = 1 WHERE id = ?", fresh.id);
    notifyFailed(fresh.id);
  }
  return false;
}

/** 未产出 MR 的失败通知：去重键取本次启动时间，herdr-ctl retry 会清除该绑定的 failed 记录。 */
function notifyFailed(bindingId: number): void {
  const row = dbGet("SELECT * FROM work_bindings WHERE id = ?", bindingId);
  if (row) notifyBinding(row, "failed", { key: `${row.working_started_at ?? row.created_at}:${row.fail_reason}` });
}

/** 未产出 MR 的失败原因：区分有效执行超时、停摆超时与会话退出。 */
function deriveFailReason(timeoutKind: WorkingTimeoutKind | null, state: ReviewLoopState | null, rootReason?: string | null): string {
  const phase = state?.phase ?? "developing";
  if (timeoutKind === "stall") return `stall_timeout:${phase}`;
  if (timeoutKind === "working") return `working_timeout:${phase}`;
  if (state?.phase === "needs_human" && state.last_error) return `needs_human:${state.last_error}`;
  if (rootReason) return `worker_exited:${phase}:${rootReason}`;
  return `worker_exited:${phase}`;
}

function refreshSnapshot(terminals: HcTerminal[]): Set<string> {
  const activeSet = new Set<string>();
  for (const t of terminals) {
    if (t.state !== "live") continue;
    if (t.name) activeSet.add(t.name);
    activeSet.add(t.address);
  }
  HC_SNAPSHOT.at = Date.now();
  HC_SNAPSHOT.terminals = terminals;
  HC_SNAPSHOT.active = activeSet;
  HC_SNAPSHOT.blocked = new Set();
  return activeSet;
}

function resolveOpts(arg?: HcTerminal[] | null | ReconcileOpts): ReconcileOpts {
  if (Array.isArray(arg) || arg === null) return { terminals: arg };
  return arg ?? {};
}

/** 交付或返修完成后统一开启主会话空闲窗口（0 秒立即回收整棵会话树）。 */
function enterIdleOrRecycle(
  row: any,
  terminals: HcTerminal[],
  workerId: string,
  idleTimeoutSec: number,
  now: number,
  reasonIfImmediate = "immediate_recycle",
): void {
  const dir = bindingArtifactDir(row.id);
  ensureLoopStateForBinding(dir, row, {
    reviewTemplate: REVIEW_TEMPLATE,
    maxRounds: MAX_REVIEW_ROUNDS,
    maxErrors: MAX_REVIEW_ERRORS,
    reviewTimeoutSec: MAX_REVIEW_SECONDS,
  });
  if (idleTimeoutSec <= 0) {
    saveBindingResumeSnapshot(row, { reason: reasonIfImmediate, recycledAt: now, terminals });
    const rmRes = cleanupBindingTerminals(row, terminals, { includeAutoReview: false });
    if (rmRes.ok) {
      markIdleRecycled(dir, { reason: reasonIfImmediate, now });
      log(`[idle-recycle] binding=${row.id} ${row.ident} 空闲时限=0，已归档并回收整棵会话树`);
    } else {
      openIdleWindow(dir, { timeoutSec: 0, workerTerminalId: workerId || row.hc_session, now, preserveExisting: false });
      log(`[warn] binding=${row.id} ${row.ident} 空闲时限=0 整树回收未完全成功，保留关联待下轮重试`);
    }
    return;
  }
  saveBindingResumeSnapshot(row, { terminals });
  openIdleWindow(dir, {
    timeoutSec: idleTimeoutSec,
    workerTerminalId: workerId || row.hc_session,
    now,
    preserveExisting: false,
  });
  log(`[idle-window] binding=${row.id} ${row.ident} 主会话与 reviewer 一同进入空闲窗口 (${idleTimeoutSec}s, terminal=${workerId || row.hc_session})`);
}

function confirmDeliveredMr(params: {
  row: any;
  dir: string;
  state: ReviewLoopState | null;
  mr: { projectId: number; iid: number; webUrl: string; sha?: string };
  live: boolean;
  tree: SessionTreeNode | null;
  terminals: HcTerminal[];
  idleTimeoutSec: number;
  now: number;
  notifyDeps?: NotifierDeps;
}): void {
  const { row, dir, state, mr, live, tree, terminals, idleTimeoutSec, now, notifyDeps } = params;
  const needsHuman = state?.delivery?.needs_human ? 1 : Number(row.needs_human ?? 0);
  dbRun(
    "UPDATE work_bindings SET gitlab_project_id = ?, mr_iid = ?, "
    + "mr_url = COALESCE(NULLIF(mr_url, ''), ?), needs_human = ?, status = 'mr_open', fail_reason = '' "
    + "WHERE id = ?",
    mr.projectId, mr.iid, mr.webUrl, needsHuman, row.id,
  );
  clearStallTracking(row.id);
  const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", row.id);
  ensureLoopStateForBinding(dir, fresh, {
    reviewTemplate: REVIEW_TEMPLATE,
    maxRounds: MAX_REVIEW_ROUNDS,
    maxErrors: MAX_REVIEW_ERRORS,
    reviewTimeoutSec: MAX_REVIEW_SECONDS,
  });
  ensureAutoReviewReady(dir, {
    sha: state?.mr_fix?.commit_sha || state?.delivery?.sha || mr.sha || "",
    now,
    reset: Boolean(state?.mr_fix?.status === "completed"),
  });
  if (live && tree) {
    enterIdleOrRecycle(fresh, terminals, tree.address, idleTimeoutSec, now, "immediate_recycle");
  } else {
    saveBindingResumeSnapshot(fresh, { reason: "delivered_exited", recycledAt: now, terminals });
    const rmRes = cleanupBindingTerminals(fresh, terminals, { includeAutoReview: false });
    if (rmRes.ok) markIdleRecycled(dir, { reason: "delivered_exited", now });
  }
  if (row.is_app) cleanupTempSimulators(row.ident);
  log(`[delivered] binding=${row.id} ${row.ident} 对账确认 MR !${mr.iid}（needs_human=${needsHuman}）→ mr_open`);
  notifyBinding(fresh, "delivered", { key: mr.iid }, notifyDeps);
}

/** 2. 监督 working 绑定：更新会话树快照、对账 MR 交付、显式确认 MR 返修完成并管理空闲窗口。 */
export async function reconcileWorkingBindings(arg?: HcTerminal[] | null | ReconcileOpts): Promise<boolean> {
  const opts = resolveOpts(arg);
  const terminals = opts.terminals === undefined ? hcLsAll() : opts.terminals;
  if (!terminals) {
    log("[reconcile] hc ls --all 不可用，本轮跳过状态判定");
    return false;
  }

  refreshSnapshot(terminals);
  const idleTimeoutSec = opts.idleTimeoutSec ?? WORKER_IDLE_TIMEOUT_SECONDS;
  const stallDelaySec = opts.stallDelaySec ?? STALL_NOTIFY_DELAY_SEC;
  const findDeliveredMrFn = opts.findDeliveredMrFn ?? findDeliveredMr;
  const now = opts.now ?? (Date.now() / 1000);
  let progressed = false;
  const rows = dbAll("SELECT * FROM work_bindings WHERE status = 'working'");
  const workingIds = new Set(rows.map(r => r.id));
  for (const id of STALL_SINCE.keys()) if (!workingIds.has(id)) STALL_SINCE.delete(id);
  for (const id of STALL_HANDLED_KEY.keys()) if (!workingIds.has(id)) STALL_HANDLED_KEY.delete(id);
  for (const id of STALL_RELEASED.keys()) if (!workingIds.has(id)) STALL_RELEASED.delete(id);

  for (const r of rows) {
    const dir = bindingArtifactDir(r.id);
    const state = readLoopState(dir);
    const tree = buildSessionTree(terminals, r.hc_session, state?.worker_terminal_id);
    for (const node of flattenSessionTree(tree)) {
      if (node.state === "live" && node.status === "blocked") {
        HC_SNAPSHOT.blocked.add(node.address);
        if (node.name) HC_SNAPSHOT.blocked.add(node.name);
        log(`[blocked] binding=${r.id} 终端 ${node.address} (${node.name ?? node.agent ?? "-"}) 卡在确认/输入态，需要 hc attach 处理`);
      } else if (node.state === "live" && node.status === "error") {
        log(`[error] binding=${r.id} 终端 ${node.address} (${node.name ?? node.agent ?? "-"}) 处于异常暂停态，需要 hc read/attach 处理`);
      }
    }

    // elapsed 是启动以来的墙钟时长，只用于启动宽限期；超时看扣除停摆后的有效执行时长
    const started = r.working_started_at ?? r.started_at ?? r.created_at;
    const elapsed = now - started;
    const live = Boolean(tree && tree.state === "live");

    // 2a. mr_open 之后的人工 MR 评论返修（已有 mr_iid）
    if (r.mr_iid) {
      if (state?.mr_fix?.status === "completed") {
        const fresh = completeMrFix(r, state, now, opts.autoMergeEnabled);
        if (!fresh) continue;
        if (live && tree) {
          enterIdleOrRecycle(fresh, terminals, tree.address, idleTimeoutSec, now, "immediate_recycle");
        } else {
          saveBindingResumeSnapshot(fresh, { reason: "fix_completed_exited", recycledAt: now, terminals });
          const rmRes = cleanupBindingTerminals(fresh, terminals, { includeAutoReview: false });
          if (rmRes.ok) markIdleRecycled(dir, { reason: "fix_completed_exited", now });
        }
        if (r.is_app) cleanupTempSimulators(r.ident);
        log(`[mr-fix-done] binding=${r.id} ${r.ident} 返修批次 ${state.mr_fix.batch_id} 已验收通过并完成，回到 mr_open`);
        notifyBinding(fresh, "fix_done", { key: state.mr_fix.batch_id });
        progressed = true;
        continue;
      }

      if (state?.mr_fix?.status === "needs_human") {
        const reason = `mr_fix_needs_human:${state.mr_fix.last_error || "exhausted"}`;
        archiveBindingSessionLogs(r, terminals);
        dbRun("UPDATE work_bindings SET status = 'mr_open', needs_human = 1, fail_reason = ? WHERE id = ?", reason, r.id);
        const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", r.id);
        if (live && tree) {
          enterIdleOrRecycle(fresh, terminals, tree.address, idleTimeoutSec, now, "immediate_recycle");
        } else {
          saveBindingResumeSnapshot(fresh, { reason, recycledAt: now, terminals });
          markIdleRecycled(dir, { reason, now });
        }
        if (r.is_app) cleanupTempSimulators(r.ident);
        log(`[mr-fix-human] binding=${r.id} ${r.ident} 返修批次 ${state.mr_fix.batch_id} 需人工介入 (${reason})，已保留本地现场，原 MR 保持不变`);
        notifyBinding(fresh, "fix_needs_human", { key: state.mr_fix.batch_id });
        progressed = true;
        continue;
      }

      const stall = live && tree ? inspectWorkingStall(tree, state, true) : null;
      // 会话已退出时不动停摆字段，超时原因在等待 GitLab 对账期间保持不变
      const timeoutKind = workingTimeoutKind(live ? syncStall(r, stall, elapsed, now) : r, now);

      if (!live) {
        if (elapsed < BOOT_GRACE_SEC) continue;
        if (state?.mr_fix && (state.mr_fix.status === "prepared" || state.mr_fix.status === "in_progress")) {
          failMrFixBatch(dir, {
            batchId: state.mr_fix.batch_id,
            reason: "worker_exited",
            summary: "MR 评论返修主会话中途退出，保留现场等待续跑或人工处理",
            now,
            preservePending: true,
          });
        }
        archiveBindingSessionLogs(r, terminals);
        const failReason = `mr_fix_needs_human:worker_exited`;
        dbRun("UPDATE work_bindings SET status = 'mr_open', needs_human = 1, fail_reason = ? WHERE id = ?", failReason, r.id);
        const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", r.id);
        saveBindingResumeSnapshot(fresh, { reason: "worker_exited", recycledAt: now, terminals });
        markIdleRecycled(dir, { reason: "worker_exited", now });
        log(`[reconcile] binding=${r.id} MR 评论返修主终端已中途退出，已标 needs_human=1 并保留批次/日志/续接现场`);
        notifyBinding(fresh, "fix_needs_human", { key: state?.mr_fix?.batch_id ?? `${failReason}:${r.working_started_at ?? ""}` });
        if (r.is_app) cleanupTempSimulators(r.ident);
        progressed = true;
        continue;
      }
      if (timeoutKind) {
        const timeoutReason = timeoutKind === "stall" ? "stall_timeout" : "fix_timeout";
        if (state?.mr_fix && (state.mr_fix.status === "prepared" || state.mr_fix.status === "in_progress")) {
          failMrFixBatch(dir, {
            batchId: state.mr_fix.batch_id,
            reason: timeoutReason,
            summary: timeoutKind === "stall"
              ? `MR 返修停摆超过 ${STALL_MAX_SECONDS}s，保留现场等待人工处理`
              : `MR 返修超过 ${MAX_WORKING_SECONDS}s，保留现场等待人工处理`,
            now,
            preservePending: true,
          });
        }
        archiveBindingSessionLogs(r, terminals);
        for (const n of flattenSessionTree(tree)) {
          if (n.state === "live") hcKill(n.address);
        }
        const failReason = `mr_fix_needs_human:${timeoutReason}`;
        dbRun("UPDATE work_bindings SET status = 'mr_open', needs_human = 1, fail_reason = ? WHERE id = ?", failReason, r.id);
        const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", r.id);
        saveBindingResumeSnapshot(fresh, { reason: timeoutReason, recycledAt: now, terminals });
        markIdleRecycled(dir, { reason: timeoutReason, now });
        log(`[timeout] binding=${r.id} MR 返修${timeoutKind === "stall" ? `停摆超 ${STALL_MAX_SECONDS}s` : `超 ${MAX_WORKING_SECONDS}s`}，已停用活进程、标 needs_human=1 并保留现场`);
        notifyBinding(fresh, "fix_needs_human", { key: state?.mr_fix?.batch_id ?? `${failReason}:${r.working_started_at ?? ""}` }, opts.notifyDeps);
        if (r.is_app) cleanupTempSimulators(r.ident);
        clearStallTracking(r.id);
        progressed = true;
        continue;
      }

      // 返修仍在进行但整棵会话树无任何 Agent 处于 working：防抖后发一次 blocked 提醒
      if (stall) {
        if (stall.hasExplicitBlock || elapsed >= BOOT_GRACE_SEC) {
          const since = STALL_SINCE.get(r.id) ?? now;
          STALL_SINCE.set(r.id, since);
          if (now - since >= stallDelaySec) {
            const stallKey = stall.keySuffix ? `stall:${started}:${stall.keySuffix}` : `stall:${started}`;
            if (STALL_HANDLED_KEY.get(r.id) !== stallKey && !hasNotified(r.id, "blocked", stallKey)) {
              STALL_HANDLED_KEY.set(r.id, stallKey);
              log(`[stall] binding=${r.id} ${r.ident} 返修停摆（${stall.reason}，终端 ${stall.target.address}），发送一次 blocked 提醒`);
              notifyBinding(r, "blocked", {
                key: stallKey,
                terminalId: stall.target.address,
                terminalName: stall.target.name ?? r.hc_session,
                blockedReason: stall.reason,
              }, opts.notifyDeps);
            }
          }
        }
      } else {
        STALL_SINCE.delete(r.id);
      }
      continue;
    }

    // 2b. 新工单交付对账：主会话已准备交付 / 已退出 / 已超时
    const stall = live && tree ? inspectWorkingStall(tree, state, false) : null;
    const timeoutKind = workingTimeoutKind(live ? syncStall(r, stall, elapsed, now) : r, now);
    const isTimeout = timeoutKind !== null;
    const shouldCheckDelivery = Boolean(state?.delivery) || (!live && elapsed >= BOOT_GRACE_SEC) || isTimeout;
    if (!shouldCheckDelivery) {
      if (!live || !tree) continue;
      if (!stall) {
        STALL_SINCE.delete(r.id);
        continue;
      }
      if (!stall.hasExplicitBlock && !stall.immediate && elapsed < BOOT_GRACE_SEC) continue;
      const since = STALL_SINCE.get(r.id) ?? now;
      STALL_SINCE.set(r.id, since);
      if (!stall.immediate && now - since < stallDelaySec) continue;

      const stallKey = stall.keySuffix ? `stall:${started}:${stall.keySuffix}` : `stall:${started}`;
      if (STALL_HANDLED_KEY.get(r.id) === stallKey || hasNotified(r.id, "blocked", stallKey)) continue;

      // 提醒前先查一次 GitLab MR：若 MR 其实已经创建则直接按交付收口，不误报受限
      const mrCheck = await findDeliveredMrFn({
        projectId: r.gitlab_project_id,
        repoDir: r.repo_dir,
        repoName: r.repo_name,
        sourceBranch: r.branch,
        targetBranch: r.trunk || null,
        bindingId: r.id,
        expectedSha: null,
      });
      if (mrCheck.status === "confirmed") {
        confirmDeliveredMr({ row: r, dir, state, mr: mrCheck.mr, live, tree, terminals, idleTimeoutSec, now, notifyDeps: opts.notifyDeps });
        progressed = true;
        continue;
      }
      if (mrCheck.status === "unreachable") {
        log(`[stall] binding=${r.id} 停摆核实 MR 时 GitLab 暂不可查（${mrCheck.error}），留待下轮重试`);
        continue;
      }
      STALL_HANDLED_KEY.set(r.id, stallKey);
      log(`[stall] binding=${r.id} ${r.ident} 无 Agent 工作且 MR 未创建（${stall.reason}，终端 ${stall.target.address}），发送一次 blocked 提醒`);
      notifyBinding(r, "blocked", {
        key: stallKey,
        terminalId: stall.target.address,
        terminalName: stall.target.name ?? r.hc_session,
        blockedReason: stall.reason,
      }, opts.notifyDeps);
      continue;
    }

    const mrCheck = await findDeliveredMrFn({
      projectId: r.gitlab_project_id,
      repoDir: r.repo_dir,
      repoName: r.repo_name,
      sourceBranch: r.branch,
      targetBranch: r.trunk || null,
      bindingId: r.id,
      expectedSha: state?.delivery?.sha ?? null,
    });

    if (mrCheck.status === "confirmed") {
      confirmDeliveredMr({ row: r, dir, state, mr: mrCheck.mr, live, tree, terminals, idleTimeoutSec, now, notifyDeps: opts.notifyDeps });
      progressed = true;
      continue;
    }

    if (mrCheck.status === "unreachable") {
      if (isTimeout && live && tree) {
        archiveBindingSessionLogs(r, terminals);
        hcKill(tree.address);
      }
      log(`[reconcile] binding=${r.id} GitLab 暂时不可查询（${mrCheck.error}），保留 working 下轮继续对账`);
      continue;
    }

    // mrCheck.status === "not_found"
    if (live && !isTimeout) continue;
    if (!live && elapsed < BOOT_GRACE_SEC) continue;

    archiveBindingSessionLogs(r, terminals);
    if (live && tree) hcKill(tree.address);
    const failReason = deriveFailReason(timeoutKind, state, tree?.reason);
    const nextStatus = isTimeout ? "timeout" : "failed";
    dbRun(
      "UPDATE work_bindings SET status = ?, fail_reason = ?, needs_human = 1 WHERE id = ?",
      nextStatus, failReason, r.id,
    );
    if (r.is_app) cleanupTempSimulators(r.ident);
    log(`[reconcile] binding=${r.id} ${r.ident} 无对应 MR（${failReason}），保留现场并标为 ${nextStatus} + needs_human=1`);
    notifyFailed(r.id);
    progressed = true;
  }

  return progressed;
}

/** 3. 按绑定串行处理 mr_open 工单：优先 hc send 复用空闲主会话、到期回收、断线/超时后原 worktree 续接重拉。 */
export async function reconcileAndDispatchMrOpen(arg?: HcTerminal[] | null | ReconcileOpts): Promise<boolean> {
  const opts = resolveOpts(arg);
  const terminals = opts.terminals === undefined ? hcLsAll() : opts.terminals;
  if (!terminals) {
    log("[mr-open] hc ls --all 不可用，本轮跳过 MR 评论派发与空闲回收");
    return false;
  }

  const activeSet = refreshSnapshot(terminals);
  const idleTimeoutSec = opts.idleTimeoutSec ?? WORKER_IDLE_TIMEOUT_SECONDS;
  const now = opts.now ?? (Date.now() / 1000);

  // 仅统计正在 working 且主终端存活的任务占用（空闲中的 mr_open 主会话不占并发槽，停摆已释放的也不占）
  const workingRows = dbAll("SELECT is_app, hc_session, stall_since FROM work_bindings WHERE status = 'working'")
    .filter(r => !slotReleased(r, now));
  let appUsed = workingRows.filter(r => r.is_app && activeSet.has(r.hc_session)).length;
  let genUsed = workingRows.filter(r => !r.is_app && activeSet.has(r.hc_session)).length;

  let progressed = false;
  const mrOpenRows = dbAll("SELECT * FROM work_bindings WHERE status = 'mr_open' ORDER BY id ASC");
  const stallDelaySec = opts.stallDelaySec ?? STALL_NOTIFY_DELAY_SEC;
  const mrOpenIds = new Set(mrOpenRows.map(r => r.id));
  for (const id of MR_OPEN_BLOCKED_SINCE.keys()) if (!mrOpenIds.has(id)) MR_OPEN_BLOCKED_SINCE.delete(id);

  for (const r of mrOpenRows) {
    const dir = bindingArtifactDir(r.id);
    const state = ensureLoopStateForBinding(dir, r, {
      reviewTemplate: REVIEW_TEMPLATE,
      maxRounds: MAX_REVIEW_ROUNDS,
      maxErrors: MAX_REVIEW_ERRORS,
      reviewTimeoutSec: MAX_REVIEW_SECONDS,
    });
    const tree = buildSessionTree(terminals, r.hc_session, state.worker_terminal_id);
    const pending = dbAll("SELECT * FROM review_notes WHERE binding_id = ? AND handled = 0 ORDER BY id ASC", r.id);
    const commands = pending.filter(n => n.note === RESUME_COMMENT);
    const notes = pending.filter(n => n.note !== RESUME_COMMENT);
    if (commands.length) {
      const commentAt = Math.max(...commands.map(n => n.created_at));
      const result = await resumeAutoReview(queueDb(), r.id, { ...opts, commentAt });
      for (const cmd of commands) dbRun("UPDATE review_notes SET handled = 1 WHERE id = ?", cmd.id);
      const message = !result.ok ? result.error : "action" in result ? result.action : result.reason;
      log(`[auto-review-resume] binding=${r.id} ${message}`);
      progressed = true;
      // 网络检查后重新读取绑定和评论，避免将指令发给开发 Agent。
      continue;
    }
    const notesReady = notes.length > 0 && (now - Math.max(...notes.map(n => n.created_at)) >= REVIEW_DEBOUNCE_SEC);
    const poolAvailable = r.is_app !== null && (r.is_app ? appUsed < MAX_APP_CONCURRENT : genUsed < MAX_GENERAL_CONCURRENT);

    // 3a. 原主终端存活（成对保留存活与已结束子树，仅在主会话回收时整树归档清理）
    if (tree && tree.state === "live") {
      // 保持原 deadline_at（Bun 重启后 preserveExisting=true 不重置期限）
      const updatedState = openIdleWindow(dir, {
        timeoutSec: idleTimeoutSec,
        workerTerminalId: tree.address,
        now,
        preserveExisting: true,
      });

      if (tree.status === "blocked" || tree.status === "error") {
        if (tree.status === "blocked") {
          HC_SNAPSHOT.blocked.add(tree.address);
          if (tree.name) HC_SNAPSHOT.blocked.add(tree.name);
        }
        log(`[blocked] binding=${r.id} 空闲窗口内终端 ${tree.address} 处于 ${tree.status}，评论保留等待人工接管`);
        if (notesReady) {
          const since = MR_OPEN_BLOCKED_SINCE.get(r.id) ?? now;
          MR_OPEN_BLOCKED_SINCE.set(r.id, since);
          if (now - since >= stallDelaySec) {
            const key = `mr_open:${tree.address}:${tree.status}:${tree.turn ?? 0}`;
            notifyBinding(r, "blocked", {
              key,
              terminalId: tree.address,
              terminalName: tree.name ?? r.hc_session,
              blockedReason: `空闲主会话处于 ${tree.status}，${notes.length} 条 MR 评论等待派发`,
            }, opts.notifyDeps);
          }
        } else {
          MR_OPEN_BLOCKED_SINCE.delete(r.id);
        }
        continue;
      }
      MR_OPEN_BLOCKED_SINCE.delete(r.id);

      const isIdle = tree.status === "idle" || tree.status === "done" || tree.status === null;
      if (!isIdle) {
        // 终端正在工作中（如尚在收尾），不打断也不回收，评论继续留队
        continue;
      }

      // 优先复用原会话（即使此时恰好达到或超过 deadline_at，只要评论可立即派发即优先复用）
      if (notesReady && poolAvailable) {
        const prevMrFix = state.mr_fix ? structuredClone(state.mr_fix) : null;
        const prevIdleWindow = state.idle_window ? structuredClone(state.idle_window) : null;
        const batchId = `mrfix-${r.id}-${Math.floor(now * 1000)}`;
        const batch = prepareMrFixBatch(dir, {
          batchId,
          noteIds: notes.map(n => n.id),
          mode: "reuse",
          workerTerminalId: tree.address,
          mrIid: r.mr_iid,
          mrUrl: r.mr_url,
          branch: r.branch,
          trunk: r.trunk || state.trunk,
          worktreePath: r.worktree_path,
          reviewTemplate: opts.reviewTemplate ?? REVIEW_TEMPLATE,
          maxRounds: opts.maxReviewRounds ?? MAX_REVIEW_ROUNDS,
          maxErrors: opts.maxReviewErrors ?? MAX_REVIEW_ERRORS,
          reviewTimeoutSec: opts.reviewTimeoutSec ?? MAX_REVIEW_SECONDS,
          now,
        });
        const prompt = buildMrReviewBatchPrompt({ row: r, notes, artifactDir: dir, batch, mode: "reuse" });
        if (hcSend(tree.address, prompt)) {
          activateMrFixBatch(dir, { batchId, workerTerminalId: tree.address, now });
          for (const n of notes) dbRun("UPDATE review_notes SET handled = 1 WHERE id = ?", n.id);
          dbRun("UPDATE work_bindings SET status = 'working', fail_reason = '', started_at = ?, working_started_at = ?, stalled_seconds = 0, stall_since = NULL WHERE id = ?", now, now, r.id);
          if (r.is_app) appUsed++;
          else genUsed++;
          log(`[review-reuse] binding=${r.id} 复用主终端 ${tree.address} 启动批次 ${batchId}（${notes.length} 条评论）`);
          progressed = true;
          continue;
        }
        abortPreparedMrFixBatch(dir, batchId, { prevMrFix, prevIdleWindow });
        // 发送未确认：保留 review_notes，不切状态，不误回收
        log(`[warn] binding=${r.id} hc send ${tree.address} 失败（派发未确认），保留 ${notes.length} 条评论待下轮`);
        continue;
      }

      // 清理前再次核对：无立即派发条件且到达空闲期限 → 归档日志/续接资料并整树回收（并发槽满时保留 review_notes 不动）
      const deadlineAt = updatedState.idle_window?.deadline_at ?? (now + idleTimeoutSec);
      if (idleTimeoutSec === 0 || deadlineAt <= now) {
        const reason = idleTimeoutSec === 0 ? "immediate_recycle" : "idle_timeout";
        saveBindingResumeSnapshot(r, { reason, recycledAt: now, terminals });
        const rmRes = cleanupBindingTerminals(r, terminals, { includeAutoReview: false });
        if (rmRes.ok) {
          markIdleRecycled(dir, { reason, now });
          log(`[idle-recycle] binding=${r.id} ${r.ident} 已归档并回收空闲会话树 ${tree.address}（reason=${reason}, pending_notes=${notes.length}）`);
          progressed = true;
        } else {
          log(`[warn] binding=${r.id} ${r.ident} 空闲整树回收未完全成功，保留关联待下轮重试`);
        }
      }
      continue;
    }

    // 3b. 主终端已退出或不存在：异常待人工终端先保留日志与记录供排障；非异常退出先回收整树再重拉
    const preserveTroubleshoot = Boolean(r.needs_human && state.mr_fix?.status === "needs_human");
    if ((tree || state.worker_terminal_id) && (!preserveTroubleshoot || (notesReady && poolAvailable))) {
      saveBindingResumeSnapshot(r, { reason: tree?.reason || "worker_exited", recycledAt: now, terminals });
      const rmRes = cleanupBindingTerminals(r, terminals, { includeAutoReview: false });
      if (rmRes.ok) {
        markIdleRecycled(dir, { reason: tree?.reason || "worker_exited", now });
      } else {
        log(`[warn] binding=${r.id} 退出后整树清理未完全成功，延后重拉等待下轮重试`);
        continue;
      }
    }

    if (!notesReady || !poolAvailable) continue;

    if (!fs.existsSync(r.worktree_path)) {
      if (r.fail_reason !== "mr_fix_worktree_missing" || !r.needs_human) {
        dbRun("UPDATE work_bindings SET needs_human = 1, fail_reason = 'mr_fix_worktree_missing' WHERE id = ?", r.id);
        log(`[warn] binding=${r.id} 原 worktree 不存在: ${r.worktree_path}，保留 ${notes.length} 条待处理评论并标为 needs_human`);
      }
      continue;
    }

    const prevMrFix = state.mr_fix ? structuredClone(state.mr_fix) : null;
    const prevIdleWindow = state.idle_window ? structuredClone(state.idle_window) : null;
    const resumeCtx = readResumeContext(dir) ?? saveBindingResumeSnapshot(r, { terminals });
    const batchId = `mrfix-${r.id}-${Math.floor(now * 1000)}`;
    const batch = prepareMrFixBatch(dir, {
      batchId,
      noteIds: notes.map(n => n.id),
      mode: "respawn",
      mrIid: r.mr_iid ?? resumeCtx.mr_iid,
      mrUrl: r.mr_url || resumeCtx.mr_url,
      branch: r.branch,
      trunk: r.trunk || resumeCtx.trunk || state.trunk,
      worktreePath: r.worktree_path,
      reviewTemplate: opts.reviewTemplate ?? REVIEW_TEMPLATE,
      maxRounds: opts.maxReviewRounds ?? MAX_REVIEW_ROUNDS,
      maxErrors: opts.maxReviewErrors ?? MAX_REVIEW_ERRORS,
      reviewTimeoutSec: opts.reviewTimeoutSec ?? MAX_REVIEW_SECONDS,
      now,
    });
    const prompt = buildMrReviewBatchPrompt({ row: r, notes, artifactDir: dir, batch, mode: "respawn", resume: resumeCtx });
    trustDirForAgents(r.worktree_path);
    const spawned = hcRunBg({ name: r.hc_session, cwd: r.worktree_path, template: r.template, prompt });
    if (spawned.ok && spawned.firstMessageSent !== false) {
      const workerId = spawned.address || r.hc_session;
      activateMrFixBatch(dir, { batchId, workerTerminalId: workerId, now });
      for (const n of notes) dbRun("UPDATE review_notes SET handled = 1 WHERE id = ?", n.id);
      dbRun("UPDATE work_bindings SET status = 'working', fail_reason = '', started_at = ?, working_started_at = ?, stalled_seconds = 0, stall_since = NULL WHERE id = ?", now, now, r.id);
      if (r.is_app) appUsed++;
      else genUsed++;
      log(`[review-respawn] binding=${r.id} 从原 worktree 重启主终端 ${workerId} 启动批次 ${batchId}（${notes.length} 条评论）`);
      progressed = true;
      continue;
    }

    abortPreparedMrFixBatch(dir, batchId, { prevMrFix, prevIdleWindow });
    // 启动失败或 first_message.sent === false（派发未确认）：回收可能残留的终端并保留评论
    if (spawned.ok) {
      if (spawned.address) hcKillAndRm(spawned.address);
      hcKillAndRm(r.hc_session);
    }
    log(`[warn] binding=${r.id} 重启主会话派发未确认（ok=${spawned.ok}, sent=${spawned.firstMessageSent}, err=${spawned.stderr}），保留 ${notes.length} 条评论`);
  }

  if (reapUnrecycledTerminalBindings(terminals, { now }) > 0) {
    progressed = true;
  }

  return progressed;
}

function autoReviewTerminal(
  terminals: HcTerminal[],
  ar: AutoReviewState | null | undefined,
  ident: string,
  bindingId: number,
) {
  const byId = ar?.reviewer_terminal_id
    ? buildSubtreeById(terminals, ar.reviewer_terminal_id)
    : null;
  return byId ?? buildSubtreeById(terminals, makeMergeReviewName(ident, bindingId));
}

function pendingReviewNoteCount(bindingId: number): number {
  return Number(
    (dbGet("SELECT COUNT(*) AS c FROM review_notes WHERE binding_id = ? AND handled = 0", bindingId) as any)?.c ?? 0,
  );
}

function synthesizedMrEvent(row: any, action: "merge" | "close") {
  return {
    project: { id: row.gitlab_project_id, path: row.repo_name },
    object_attributes: {
      action,
      iid: row.mr_iid,
      source_branch: row.branch,
      url: row.mr_url,
      description: `Plane-Binding: ${row.id}`,
    },
  };
}

/** 轮询兜底发现人工 merged/closed：先按注入/实时终端列表立即回收 mrv-，再复用 Webhook 收口。 */
async function handleRemoteTerminalMr(params: {
  row: any;
  dir: string;
  state: "merged" | "closed";
  now: number;
  terminals: HcTerminal[];
  handleMrEvent: typeof handleGitlabMrEvent;
}): Promise<void> {
  const { row, dir, state, now, terminals, handleMrEvent } = params;
  markAutoReviewAborted(dir, { reason: state === "merged" ? "mr_merged" : "mr_closed", now });
  cleanupAutoReviewTerminals(row, terminals);
  await handleMrEvent(synthesizedMrEvent(row, state === "merged" ? "merge" : "close"));
}

/** 统一转人工：写 state.json 裁决、DB needs_human、回收 mrv- 并发 auto_merge_needs_human。 */
function escalateAutoReview(params: {
  row: any;
  dir: string;
  reason: string;
  summary: string;
  now: number;
  terminals: HcTerminal[];
  opts: ReconcileOpts;
  recordVerdict?: boolean;
}): boolean {
  const { row, dir, reason, summary, now, terminals, opts } = params;
  const state = readLoopState(dir);
  const ar = state?.auto_review ?? null;
  const sha = ar?.head_sha || state?.delivery?.sha || "";
  if (params.recordVerdict !== false && ar?.status !== "needs_human") {
    recordAutoReviewVerdict(dir, {
      sha,
      verdict: "needs_human",
      summary,
      feedback: summary,
      reviewerTerminalId: ar?.reviewer_terminal_id ?? "",
      now,
    });
  }
  dbRun(
    "UPDATE work_bindings SET needs_human = 1, fail_reason = ? WHERE id = ?",
    reason, row.id,
  );
  cleanupAutoReviewTerminals(row, terminals);
  const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", row.id);
  notifyBinding(fresh, "auto_merge_needs_human", {
    key: `${ar?.resumed_at ? ar.resumed_at + ":" : ""}${ar?.round ?? 0}:${reason}`,
    autoReviewRound: ar?.round ?? 0,
    autoReviewReason: summary,
    autoReviewSha: sha,
  }, opts.notifyDeps);
  log(`[auto-review-human] binding=${row.id} ${row.ident} ${reason}: ${summary}`);
  return true;
}

/** 处理 CLI 已写入的终态：打回注入返修、超限转人工、needs_human/merged/aborted 收尾。 */
async function handleTerminalAutoReview(params: {
  row: any;
  dir: string;
  now: number;
  terminals: HcTerminal[];
  opts: ReconcileOpts;
  maxRounds: number;
  handleMrEvent: typeof handleGitlabMrEvent;
}): Promise<boolean> {
  const { row, dir, now, terminals, opts, maxRounds, handleMrEvent } = params;
  const state = readLoopState(dir);
  const ar = state?.auto_review;
  if (!ar) return false;

  if (ar.status === "needs_human") {
    if (Number(row.needs_human ?? 0) === 1) return false;
    return escalateAutoReview({
      row,
      dir,
      reason: "auto_review_needs_human",
      summary: ar.feedback || "独立合并审核要求人工介入",
      now,
      terminals,
      opts,
      recordVerdict: false,
    });
  }

  if (ar.status === "changes_requested") {
    if (ar.repair_injected_at) return false;
    cleanupAutoReviewTerminals(row, terminals);
    if (ar.round >= maxRounds) {
      return escalateAutoReview({
        row,
        dir,
        reason: "auto_review_max_rounds",
        summary: ar.feedback || `独立审核打回已达 ${maxRounds} 轮上限`,
        now,
        terminals,
        opts,
      });
    }
    const note = `[Agent][Merge-Review] 独立审核打回返修 (R${ar.round})：\n${ar.feedback || "请根据合并审核意见修复"}`;
    const existing = dbGet(
      "SELECT id FROM review_notes WHERE binding_id = ? AND author = ? AND note = ? AND handled = 0 LIMIT 1",
      row.id, "merge-reviewer", note,
    );
    if (!existing) {
      dbRun(
        "INSERT INTO review_notes (binding_id, author, file_loc, note, note_url, created_at) VALUES (?,?,?,?,?,?)",
        row.id, "merge-reviewer", "", note, row.mr_url ?? "", now,
      );
    }
    markAutoReviewRepairInjected(dir, { now });
    wakeNow();
    log(`[auto-review-fix] binding=${row.id} ${row.ident} R${ar.round} 打回意见已注入返修队列`);
    return true;
  }

  if (ar.status === "merged" || ar.status === "aborted") {
    if (row.status === "mr_open" && (ar.status === "merged" || ar.abort_reason === "mr_merged")) {
      // CLI 合并成功，或写前复核发现人工已合并。即使 Webhook 丢失也按合并事件回收。
      await handleRemoteTerminalMr({ row, dir, state: "merged", now, terminals, handleMrEvent });
      log(`[auto-review-finalize] binding=${row.id} 审核已合并但 Webhook 未达，已触发补收口`);
      return true;
    }
    const root = autoReviewTerminal(terminals, ar, row.ident, row.id);
    if (root?.state === "live") {
      cleanupAutoReviewTerminals(row, terminals);
      return true;
    }
  }
  return false;
}

/** 运行期监督：Webhook 丢包时轮询人工 merged/closed、新推送、人类评论，处理超时与异常退出。 */
async function superviseRunningAutoReview(params: {
  row: any;
  dir: string;
  now: number;
  terminals: HcTerminal[];
  opts: ReconcileOpts;
  getMr: typeof getMergeRequestReviewState;
  getHuman: typeof getMergeRequestHumanActivity;
  handleMrEvent: typeof handleGitlabMrEvent;
}): Promise<boolean> {
  const { row, dir, now, terminals, opts, getMr, getHuman, handleMrEvent } = params;
  const state = readLoopState(dir);
  const ar = state?.auto_review;
  if (!ar || ar.status !== "running") return false;

  if (pendingReviewNoteCount(row.id) > 0) {
    markAutoReviewAborted(dir, { reason: "pending_review_notes", now });
    cleanupAutoReviewTerminals(row, terminals);
    log(`[auto-review-yield] binding=${row.id} 检测到待处理人工评论，已中止独立审核`);
    return true;
  }

  const root = autoReviewTerminal(terminals, ar, row.ident, row.id);
  const elapsed = now - (ar.started_at ?? now);
  const rootMissing = !root || root.state !== "live";

  // 刚派发时 hc 快照可能尚未出现 mrv- 终端，给启动宽限，避免误判异常退出。
  if (rootMissing && elapsed < BOOT_GRACE_SEC) return false;

  // done 可能是收尾瞬时状态：先看是否已写终态；否则按停摆防抖提醒，不直接 kill。
  if (!rootMissing && root.status === "done") {
    const latest = readLoopState(dir);
    if (latest?.auto_review && latest.auto_review.status !== "running") {
      AUTO_REVIEW_DONE_SINCE.delete(row.id);
      return handleTerminalAutoReview({
        row,
        dir,
        now,
        terminals,
        opts,
        maxRounds: opts.autoMergeMaxRounds ?? AUTO_MERGE_MAX_ROUNDS,
        handleMrEvent,
      });
    }
    const since = AUTO_REVIEW_DONE_SINCE.get(row.id) ?? now;
    AUTO_REVIEW_DONE_SINCE.set(row.id, since);
    const timeoutSec = opts.autoMergeReviewTimeoutSec ?? AUTO_MERGE_REVIEW_TIMEOUT_SEC;
    if (elapsed >= timeoutSec) {
      AUTO_REVIEW_DONE_SINCE.delete(row.id);
      return escalateAutoReview({
        row,
        dir,
        reason: "auto_review_timeout",
        summary: `独立合并审核超过 ${timeoutSec}s 未完成，已回收并转人工`,
        now,
        terminals,
        opts,
      });
    }
    const stallDelaySec = opts.stallDelaySec ?? STALL_NOTIFY_DELAY_SEC;
    if (now - since >= stallDelaySec) {
      const stallKey = `auto-review-done:${ar.round}:${root.address}:${root.turn ?? 0}`;
      if (AUTO_REVIEW_STALL_NOTIFIED.get(row.id) !== stallKey && !hasNotified(row.id, "blocked", stallKey)) {
        AUTO_REVIEW_STALL_NOTIFIED.set(row.id, stallKey);
        notifyBinding(row, "blocked", {
          key: stallKey,
          terminalId: root.address,
          terminalName: root.name ?? makeMergeReviewName(row.ident, row.id),
          blockedReason: "独立合并审核终端已停止但未写回裁决，需人工确认",
        }, opts.notifyDeps);
        log(`[auto-review-stall] binding=${row.id} ${root.address} done 未写裁决，已防抖提醒`);
      }
    }
    return false;
  }
  AUTO_REVIEW_DONE_SINCE.delete(row.id);

  const timeoutSec = opts.autoMergeReviewTimeoutSec ?? AUTO_MERGE_REVIEW_TIMEOUT_SEC;
  if (elapsed >= timeoutSec) {
    return escalateAutoReview({
      row,
      dir,
      reason: "auto_review_timeout",
      summary: `独立合并审核超过 ${timeoutSec}s 未完成，已回收并转人工`,
      now,
      terminals,
      opts,
    });
  }

  if (rootMissing) {
    const latest = readLoopState(dir);
    if (latest?.auto_review && latest.auto_review.status !== "running") {
      return handleTerminalAutoReview({
        row,
        dir,
        now,
        terminals,
        opts,
        maxRounds: opts.autoMergeMaxRounds ?? AUTO_MERGE_MAX_ROUNDS,
        handleMrEvent,
      });
    }
    return escalateAutoReview({
      row,
      dir,
      reason: "auto_review_exited",
      summary: "独立合并审核终端异常退出，转人工处理",
      now,
      terminals,
      opts,
    });
  }

  if (root.status === "blocked" || root.status === "error") {
    const stallKey = `auto-review:${ar.round}:${root.address}:${root.status}:${root.turn ?? 0}`;
    if (AUTO_REVIEW_STALL_NOTIFIED.get(row.id) !== stallKey && !hasNotified(row.id, "blocked", stallKey)) {
      AUTO_REVIEW_STALL_NOTIFIED.set(row.id, stallKey);
      notifyBinding(row, "blocked", {
        key: stallKey,
        terminalId: root.address,
        terminalName: root.name ?? makeMergeReviewName(row.ident, row.id),
        blockedReason: `独立合并审核终端 ${root.status}，需要人工接入`,
      }, opts.notifyDeps);
      log(`[auto-review-stall] binding=${row.id} ${root.address} ${root.status}`);
    }
  }

  const pollInterval = opts.autoReviewPollIntervalSec ?? 20;
  const lastPoll = AUTO_REVIEW_POLL_AT.get(row.id) ?? 0;
  if (now - lastPoll < pollInterval) return false;
  AUTO_REVIEW_POLL_AT.set(row.id, now);

  const live = await getMr({ projectId: Number(row.gitlab_project_id), mrIid: Number(row.mr_iid) });
  if (!live.ok) {
    log(`[auto-review-poll] binding=${row.id} GitLab 暂不可查（${live.error}），保留审核现场`);
    return false;
  }
  if (live.mr.state === "merged" || live.mr.state === "closed") {
    await handleRemoteTerminalMr({ row, dir, state: live.mr.state, now, terminals, handleMrEvent });
    AUTO_REVIEW_POLL_AT.delete(row.id);
    log(`[auto-review-kill] binding=${row.id} 轮询发现 MR 已 ${live.mr.state}，已触发收口并回收 mrv-`);
    return true;
  }
  if (live.mr.sha && ar.head_sha && live.mr.sha !== ar.head_sha) {
    markAutoReviewAborted(dir, { reason: "head_sha_changed", now });
    cleanupAutoReviewTerminals(row, terminals);
    ensureAutoReviewReady(dir, { sha: live.mr.sha, now, reset: true });
    AUTO_REVIEW_POLL_AT.delete(row.id);
    log(`[auto-review-restart] binding=${row.id} MR head 已变化，中止旧审核并重新计时`);
    return true;
  }

  if (mergeReadiness(live.mr) === "conflict") {
    return escalateAutoReview({
      row, dir, now, terminals, opts, reason: "mr_conflict",
      summary: "审核期间检测到合并冲突，已停止审核并转人工",
    });
  }

  const human = await getHuman({
    projectId: Number(row.gitlab_project_id),
    mrIid: Number(row.mr_iid),
    since: ar.ready_at,
  });
  if (!human.ok) {
    log(`[auto-review-poll] binding=${row.id} 人类活动暂不可查（${human.error}），保留审核现场`);
    return false;
  }
  if (human.hasHumanNote || human.hasUnresolvedDiscussion) {
    markAutoReviewAborted(dir, {
      reason: human.hasUnresolvedDiscussion ? "human_discussion" : "human_activity",
      now,
    });
    cleanupAutoReviewTerminals(row, terminals);
    AUTO_REVIEW_POLL_AT.delete(row.id);
    log(`[auto-review-yield] binding=${row.id} 检测到人类评论/未解决讨论，已让位并回收 mrv-`);
    return true;
  }
  return false;
}

/**
 * 独立合并审核调度：统一延时 + CI 并行门禁、同仓串行派发顶级 mrv-、运行期监督与打回返修。
 * 仅处理 mr_open 绑定；AUTO_MERGE_ENABLED=0 时不发起任何 GitLab 轮询。
 */
export async function reconcileAutoMergeReview(arg?: HcTerminal[] | null | ReconcileOpts): Promise<boolean> {
  const opts = resolveOpts(arg);
  const enabled = opts.autoMergeEnabled ?? AUTO_MERGE_ENABLED;
  const terminals = opts.terminals === undefined ? hcLsAll() : opts.terminals;
  if (!terminals) return false;

  const now = opts.now ?? (Date.now() / 1000);
  const delaySec = opts.autoMergeDelaySec ?? AUTO_MERGE_DELAY_SEC;
  const maxRounds = opts.autoMergeMaxRounds ?? AUTO_MERGE_MAX_ROUNDS;
  const ciGraceSec = opts.autoMergeCiGraceSec ?? AUTO_MERGE_CI_GRACE_SEC;
  const maxConcurrent = opts.maxMergeReviewConcurrent ?? MAX_MERGE_REVIEW_CONCURRENT;
  const template = opts.mergeReviewTemplate ?? MERGE_REVIEW_TEMPLATE;
  const getMr = opts.getMergeRequestReviewStateFn ?? getMergeRequestReviewState;
  const getHuman = opts.getMergeRequestHumanActivityFn ?? getMergeRequestHumanActivity;
  const handleMrEvent = opts.handleGitlabMrEventFn ?? handleGitlabMrEvent;
  const pollInterval = opts.autoReviewPollIntervalSec ?? 20;

  const allRows = dbAll("SELECT * FROM work_bindings ORDER BY id ASC");
  const rows = allRows.filter((row: any) => {
    const ar = readLoopState(bindingArtifactDir(row.id))?.auto_review ?? null;
    const root = autoReviewTerminal(terminals, ar, row.ident, row.id);
    const hasLiveMrv = root?.state === "live";
    if (enabled) {
      return row.status === "mr_open" || ar?.status === "running" || hasLiveMrv;
    }
    // 关闭开关后不新派发、不轮询 waiting；仍监督运行中/残留 mrv- 与待收口终态。
    return ar?.status === "running" || hasLiveMrv
      || (row.status === "mr_open" && ar != null && ar.status !== "waiting");
  });

  let activeCount = 0;
  const activeRepos = new Set<string>();
  for (const row of rows) {
    if (Number(row.needs_human ?? 0) !== 0) continue;
    const ar = readLoopState(bindingArtifactDir(row.id))?.auto_review;
    if (ar?.status !== "running") continue;
    const root = autoReviewTerminal(terminals, ar, row.ident, row.id);
    if (root?.state === "live") {
      activeCount++;
      activeRepos.add(row.repo_name);
    }
  }

  let progressed = false;
  for (const snapshot of rows) {
    // 等待前一条 MR 的 GitLab 请求时，CLI 可能已恢复本条审核。
    const row = dbGet("SELECT * FROM work_bindings WHERE id = ?", snapshot.id);
    if (!row) continue;
    const dir = bindingArtifactDir(row.id);

    if (!enabled) {
      const existing = readLoopState(dir);
      const ar = existing?.auto_review ?? null;
      if (ar?.status === "running") {
        if (await superviseRunningAutoReview({ row, dir, now, terminals, opts, getMr, getHuman, handleMrEvent })) {
          progressed = true;
        }
        continue;
      }
      const root = autoReviewTerminal(terminals, ar, row.ident, row.id);
      if (ar && ar.status !== "waiting") {
        if (root?.state === "live") {
          cleanupAutoReviewTerminals(row, terminals);
          progressed = true;
        }
        if (ar.status === "changes_requested") {
          // 关闭后不注入新返修，只回收残留审核终端。
          continue;
        }
        if (await handleTerminalAutoReview({ row, dir, now, terminals, opts, maxRounds, handleMrEvent })) {
          progressed = true;
        }
        continue;
      }
      if (root?.state === "live") {
        cleanupAutoReviewTerminals(row, terminals);
        progressed = true;
      }
      continue;
    }

    const state = ensureLoopStateForBinding(dir, row, {
      reviewTemplate: REVIEW_TEMPLATE,
      maxRounds: MAX_REVIEW_ROUNDS,
      maxErrors: MAX_REVIEW_ERRORS,
      reviewTimeoutSec: MAX_REVIEW_SECONDS,
    });
    let ar = state.auto_review ?? null;

    if (ar?.status === "running") {
      if (await superviseRunningAutoReview({ row, dir, now, terminals, opts, getMr, getHuman, handleMrEvent })) {
        progressed = true;
      }
      continue;
    }
    if (ar && ar.status !== "waiting") {
      if (await handleTerminalAutoReview({ row, dir, now, terminals, opts, maxRounds, handleMrEvent })) {
        progressed = true;
      }
      continue;
    }
    if (row.status !== "mr_open") {
      const root = autoReviewTerminal(terminals, ar, row.ident, row.id);
      if (root?.state === "live") {
        cleanupAutoReviewTerminals(row, terminals);
        progressed = true;
      }
      continue;
    }
    if (Number(row.needs_human ?? 0) !== 0) {
      if (ar?.status === "waiting") {
        queueDb().transaction(() => {
          if (!dbGet("SELECT 1 FROM work_bindings WHERE id = ? AND needs_human = 1 AND status = 'mr_open'", row.id)) return;
          markAutoReviewAborted(dir, { reason: "binding_needs_human", now });
          progressed = true;
        }).immediate();
      }
      continue;
    }
    if (pendingReviewNoteCount(row.id) > 0) continue;

    ar = ensureAutoReviewReady(dir, {
      sha: ar?.head_sha || state.mr_fix?.commit_sha || state.delivery?.sha || "",
      now,
    });
    if (ar.round >= maxRounds) {
      if (escalateAutoReview({
        row,
        dir,
        reason: "auto_review_max_rounds",
        summary: ar.feedback || `独立审核已达 ${maxRounds} 轮上限`,
        now,
        terminals,
        opts,
      })) progressed = true;
      continue;
    }

    const waiting = now - ar.ready_at < delaySec;
    if (waiting) {
      const lastPoll = AUTO_REVIEW_POLL_AT.get(row.id) ?? 0;
      if (now - lastPoll < pollInterval) continue;
      AUTO_REVIEW_POLL_AT.set(row.id, now);
    }

    const target = { projectId: Number(row.gitlab_project_id), mrIid: Number(row.mr_iid) };
    const trunk = row.trunk || state.trunk;
    const head = ar.head_sha;
    const since = ar.ready_at;
    const stillWaiting = () => {
      const current = dbGet("SELECT status, needs_human, mr_iid FROM work_bindings WHERE id = ?", row.id);
      const review = readLoopState(dir)?.auto_review;
      return current?.status === "mr_open" && !current.needs_human && current.mr_iid === row.mr_iid
        && review?.status === "waiting" && review.head_sha === head && review.ready_at === since
        && pendingReviewNoteCount(row.id) === 0;
    };
    const stop = (reason: string, summary: string) => {
      if (!stillWaiting()) return;
      escalateAutoReview({ row, dir, reason, summary, now, terminals, opts });
      progressed = true;
    };

    // 延时内也发现冲突。Git 操作期间可能出现新评论或推送，写源分支和派发前都要重新检查。
    const checkCandidate = async (): Promise<MergeRequestReviewSnapshot | null> => {
      const live = await getMr(target);
      if (!live.ok) {
        log(`[auto-review-gate] binding=${row.id} GitLab 暂不可查，下轮重试`);
        return null;
      }
      const mr = live.mr;
      if (!stillWaiting()) return null;
      if (mr.state === "merged" || mr.state === "closed") {
        await handleRemoteTerminalMr({ row, dir, state: mr.state, now, terminals, handleMrEvent });
        progressed = true;
        return null;
      }
      if (mr.state !== "opened" || mr.draft || mr.workInProgress) return null;
      const readiness = mergeReadiness(mr);
      if (readiness === "conflict") {
        stop("mr_conflict", "MR 源分支与目标分支存在合并冲突，已停止自动审核");
        return null;
      }
      if (!mr.sha) return null;
      if (mr.sha !== head) {
        ensureAutoReviewReady(dir, { sha: mr.sha, now });
        progressed = true;
        return null;
      }
      const human = await getHuman({ ...target, since });
      if (!human.ok || !stillWaiting()) return null;
      if (human.hasHumanNote || human.hasUnresolvedDiscussion) {
        markAutoReviewAborted(dir, {
          reason: human.hasUnresolvedDiscussion ? "human_discussion" : "human_activity", now,
        });
        cleanupAutoReviewTerminals(row, terminals);
        progressed = true;
        return null;
      }
      const ci = evaluateMergeReviewCiGate(mr);
      if (ci === "fail") {
        stop("ci_failed", `MR CI 状态为 ${mr.headPipeline?.status ?? "unknown"}，自动合并已转人工处理`);
        return null;
      }
      if (waiting || readiness === "wait" || ci === "wait" || (ci === "none" && now - since < ciGraceSec)) return null;
      if (readiness === "blocked" && mr.detailedMergeStatus !== "need_rebase") {
        stop("mr_blocked", `GitLab 阻止合并（${mr.detailedMergeStatus || mr.mergeStatus}），需人工介入`);
        return null;
      }
      if (mr.projectId !== target.projectId || mr.iid !== target.mrIid
        || (mr.sourceProjectId != null && mr.sourceProjectId !== target.projectId)
        || mr.sourceBranch !== row.branch || mr.targetBranch !== trunk) {
        stop("auto_review_sync_mismatch", "MR 项目或分支与工单绑定不一致，已停止同步");
        return null;
      }
      return mr;
    };

    if (!await checkCandidate()) continue;
    if (ar.reviewed_shas.includes(head)) {
      const lastVerdict = ar.history.at(-1)?.verdict;
      // 打回返修可能未改变 head SHA（如仅补充说明/重推同一提交），仍须按轮次复审。
      if (lastVerdict !== "changes_requested") continue;
    }
    if (activeCount >= maxConcurrent || activeRepos.has(row.repo_name)) continue;
    if (!fs.existsSync(row.worktree_path)) {
      if (escalateAutoReview({
        row,
        dir,
        reason: "auto_review_worktree_missing",
        summary: `独立审核 worktree 不存在: ${row.worktree_path}`,
        now,
        terminals,
        opts,
      })) progressed = true;
      continue;
    }

    const sync = opts.syncMergeTargetFn ?? syncMergeTarget;
    const result = await sync({
      repoDir: row.repo_dir, worktreePath: row.worktree_path, branch: row.branch, trunk, sha: head,
    }, async () => Boolean(await checkCandidate()));
    if (result.status === "cancelled" || !stillWaiting()) continue;
    if (result.status === "failed") {
      stop(result.reason, result.summary);
      continue;
    }
    if (result.status === "pushed") {
      // 新的合并提交还没有经过 CI，不能沿用之前的流水线或消耗审核轮次。
      ensureAutoReviewReady(dir, { sha: result.sha, now: opts.now ?? Date.now() / 1000 });
      log(`[auto-review-sync] binding=${row.id} 已合入 origin/${trunk} 并推送 ${result.sha}，等待新提交通过门禁`);
      progressed = true;
      continue;
    }
    const mr = await checkCandidate();
    if (!mr) continue;
    if (mergeReadiness(mr) !== "ready") {
      stop("mr_blocked", "同步目标分支后 GitLab 仍要求变基，需人工介入");
      continue;
    }

    const reviewName = makeMergeReviewName(row.ident, row.id);
    const existing = buildSubtreeById(terminals, reviewName);
    if (existing?.state === "live") {
      // 人工恢复后，同名旧终端没有收到本次审核任务，不能把它认作新审核员。
      if (ar.resumed_at != null) {
        cleanupAutoReviewTerminals(row, terminals);
        continue;
      }
      recordAutoReviewDispatch(dir, {
        sha: mr.sha,
        round: ar.round + 1,
        reviewerTerminalId: existing.address,
        now,
      });
      activeCount++;
      activeRepos.add(row.repo_name);
      progressed = true;
      continue;
    }

    const round = ar.round + 1;
    const cycle = ar.resumed_at == null ? "" : `-${ar.resumed_at}`;
    const commentFile = `${dir}/merge-review${cycle}-r${round}.md`;
    const prompt =
      `你是完全零信任的独立合并审核 Agent（合并者视角），不得读取或复用 review-worker 的报告、会话或结论。\n`
      + `Work Item: ${row.ident} (Binding ID: ${row.id})\n`
      + `GitLab Project ID: ${mr.projectId}，MR: !${mr.iid} ${mr.webUrl || row.mr_url || ""}\n`
      + `分支: ${row.branch} -> ${trunk}，待审 head_sha: ${mr.sha}\n`
      + `worktree: ${row.worktree_path}\n\n`
      + `要求：\n`
      + `1. 只读核对 git rev-parse HEAD === ${mr.sha} 且 git status --porcelain 为空；独立审查完整差异、配置、测试与安全风险。\n`
      + `2. 不要修改代码、不要读取 review-worker 报告、不要直接调用 GitLab 写接口；所有写操作只能通过 herdr-ctl mr。\n`
      + `3. 通过并合并：herdr-ctl mr merge --binding ${row.id} --sha ${mr.sha} --summary "<审核摘要>"\n`
      + `4. 打回修改：先把意见写入 ${commentFile}，再执行 herdr-ctl mr request-changes --binding ${row.id} --sha ${mr.sha} --comment-file ${commentFile}\n`
      + `5. 无法自动决策或高风险：herdr-ctl mr escalate --binding ${row.id} --sha ${mr.sha} --reason "<原因>"\n`
      + `完成后结束当前对话轮次。`;
    trustDirForAgents(row.worktree_path);
    const spawned = hcRunBg({ name: reviewName, cwd: row.worktree_path, template, prompt });
    if (!spawned.ok || spawned.firstMessageSent === false) {
      if (spawned.address) hcKillAndRm(spawned.address);
      hcKillAndRm(reviewName);
      if (escalateAutoReview({
        row,
        dir,
        reason: "auto_review_spawn_failed",
        summary: `独立审核终端拉起失败: ${spawned.stderr || "first_message_not_sent"}`,
        now,
        terminals,
        opts,
      })) progressed = true;
      continue;
    }

    const reviewerId = spawned.address || reviewName;
    recordAutoReviewDispatch(dir, { sha: mr.sha, round, reviewerTerminalId: reviewerId, now });
    activeCount++;
    activeRepos.add(row.repo_name);
    progressed = true;
    log(`[auto-review-spawn] binding=${row.id} ${row.ident} R${round} 顶级终端 ${reviewerId} (${reviewName}) sha=${mr.sha}`);
  }

  return progressed;
}

export async function workerLoop(): Promise<void> {
  while (true) {
    let progressed = false;
    try {
      if (await reconcileWorkingBindings()) progressed = true;
      if (await reconcileAutoMergeReview()) progressed = true;
      if (await reconcileAndDispatchMrOpen()) progressed = true;
      if (!progressed) progressed = await dispatchWorking();
    } catch (e) {
      log(`[worker-error] ${e}`);
    }
    await sleepWake(progressed ? 300 : POLL_INTERVAL * 1000);
  }
}
