/** 调度循环（第二阶段 · 工单级监督 + MR 空闲复用与回收）：
 *  - dispatchWorking：并发池派发 queued 绑定（主分支探测 + 初始化工单目录 + 拉起主会话）
 *  - reconcileWorkingBindings：监控主/子会话存活与阻塞、对账 MR 交付、显式确认 MR 返修完成并开启/重置空闲窗口
 *  - reconcileAndDispatchMrOpen：按绑定串行处理 mr_open 评论复用、超时回收与断线后从原 worktree 续接重启
 *  注意：本模块仅管理工单级状态，不读写逐轮验收状态。 */
import fs from "node:fs";
import {
  BOOT_GRACE_SEC,
  HC,
  MAX_APP_CONCURRENT,
  MAX_GENERAL_CONCURRENT,
  MAX_REVIEW_ERRORS,
  MAX_REVIEW_ROUNDS,
  MAX_REVIEW_SECONDS,
  MAX_WORKING_SECONDS,
  POLL_INTERVAL,
  REVIEW_DEBOUNCE_SEC,
  REVIEW_TEMPLATE,
  STALL_NOTIFY_DELAY_SEC,
  WORKER_IDLE_TIMEOUT_SECONDS,
} from "./config";
import { dbAll, dbGet, dbRun } from "./db";
import {
  archiveBindingSessionLogs,
  cleanupBindingTerminals,
  cleanupTempSimulators,
  cleanupTmpArtifacts,
  saveBindingResumeSnapshot,
} from "./cleanup";
import { unfinishedUpstream } from "./dependencies";
import { detectTrunk, findDeliveredMr } from "./gitlab";
import { reapUnrecycledTerminalBindings } from "./patrol";
import {
  HC_SNAPSHOT,
  buildSessionTree,
  flattenSessionTree,
  hcKill,
  hcKillAndRm,
  hcLsAll,
  hcLsNames,
  hcRunBg,
  hcSend,
  type HcTerminal,
  type SessionTreeNode,
} from "./hc";
import { log } from "./log";
import { hasNotified, notifyBinding, type NotifierDeps } from "./mr-notify";
import { ensureBindingRepo } from "./repo";
import {
  abortPreparedMrFixBatch,
  activateMrFixBatch,
  bindingArtifactDir,
  ensureLoopStateForBinding,
  failMrFixBatch,
  initLoopState,
  markIdleRecycled,
  openIdleWindow,
  prepareMrFixBatch,
  readLoopState,
  readResumeContext,
  type MrFixBatchState,
  type ResumeContext,
  type ReviewLoopState,
} from "./review_protocol";
import { sh } from "./sh";
import { trustDirForAgents } from "./trust";
import { sleepWake } from "./wake";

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
};

const STALL_SINCE = new Map<number, number>();
const STALL_HANDLED_KEY = new Map<number, string>();
const MR_OPEN_BLOCKED_SINCE = new Map<number, number>();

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
}

function buildDevPrompt(row: any, artifactDir: string): string {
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
    `1. 获取 Plane Work Item ${row.ident}，读取完整描述和其中显式引用的 Pages，将工单状态更新为 In Progress。\n` +
    `2. 在 ${row.repo_dir} 执行 git fetch origin，然后基于 origin/${row.trunk} 创建 worktree：\n` +
    `   git worktree add -b ${row.branch} ${row.worktree_path} origin/${row.trunk}\n` +
    `   全部开发与测试都在该 worktree 内完成，严禁改主仓目录。\n` +
    `3. 完成本地开发、运行静态检查与单元测试后，执行 git add -A、暂存区自检，形成单个本地提交（origin/${row.trunk}..HEAD 恰有 1 个 commit）并记录 SHA=$(git rev-parse HEAD)。\n` +
    `4. 首次本地提交完成后，在当前主会话执行 hc run --bg，使用 ${REVIEW_TEMPLATE} 创建验收子终端。` +
    `将当前主终端 ID 传给 reviewer 用于回调。记录子终端 ID，校验 first_message.sent，` +
    `执行 herdr-ctl review request 与 start-timer，随后结束当前对话轮次并保持主会话存活。\n` +
    `5. 收到 [REVIEW_DONE] / [REVIEW_TIMEOUT] 后用 herdr-ctl review verify 去重校验；FAIL 且未达轮次上限时记录 start-fix、原 worktree 修复并用 git commit --amend --no-edit 保持单 commit，再通过 hc send 向原 reviewer 发起复验（正常路径不重建终端）。\n` +
    `6. PASS 或达轮次上限（--needs-human）时，执行 herdr-ctl review prepare-delivery 校验 HEAD === SHA 后 git push -u origin ${row.branch}，在 GitLab 创建 Merge Request（Refs ${row.ident}，末行原样保留 Plane-Binding: ${row.id}），再调用 herdr-ctl review record-delivered 并在 Plane 贴 MR 链接。\n` +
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
    `1. 在原 worktree 逐条处理修改意见并自测；如有代码改动，执行 git add -A、暂存区自检并通过 git commit --amend --no-edit 保持单提交（或记录当前 SHA=$(git rev-parse HEAD)）。\n` +
    `2. 判定验收范围：运行 herdr-ctl review batch-scope --dir ${artifactDir} --batch ${batch.batch_id} --worktree ${row.worktree_path}\n` +
    `   - 若 mode=reuse_pass（未改代码且当前 SHA 已有有效 PASS）：直接执行第 5 步，传 --reused-pass 跳过重验。\n` +
    `   - 若 mode=incremental 或 full_mr：按返回的 diff_range 组织本批验收（incremental 可附带 baseline_report_path 给 reviewer）。\n` +
    `3. 查找并选择本批首次验收的 reviewer（每批均从 round=1, attempt=1 开始）：\n` +
    `   运行 herdr-ctl review select-reviewer --worker "$HC_TERMINAL_ID" --ident ${row.ident} --binding ${row.id} --template ${batch.review_template}${batch.reviewer_terminal_id ? ` --preferred ${batch.reviewer_terminal_id}` : ""}\n` +
    `   - action=reuse：从返回值取 reviewer_id，直接执行 hc send <reviewer_id> 给该原终端发送本批首轮验收任务，并传入新 Batch ID（${batch.batch_id}）、Round=1、Attempt=1、当前 SHA、差异基线（diff_base 与 diff_range，incremental 时附带 baseline_report_path）、report_path（${artifactDir}/report-${batch.batch_id}-r1-a1.md）与主终端 ID（$HC_TERMINAL_ID）；\n` +
    `   - action=spawn_new：没有可用 reviewer 时，按返回的 suggested_name 执行 hc run --bg --json --name <suggested_name> --cwd ${row.worktree_path} ${batch.review_template} "<验收任务>" 创建子终端并校验 first_message.sent。\n` +
    `   - 随后带 --batch ${batch.batch_id} --sha "$SHA" --reviewer <reviewer_id> 执行 herdr-ctl review request 与 start-timer，结束本轮对话等待回调。\n` +
    `4. 收到 [REVIEW_DONE] / [REVIEW_TIMEOUT] 后带 --batch ${batch.batch_id} 执行 verify（忽略 duplicate / stale）；FAIL 且未达 ${batch.max_rounds} 轮则记录 start-fix 修复并继续复用原 reviewer（必要时替换新子终端）发起复验；同轮异常重试或切换忙/阻塞 reviewer 时带 --sha 与 --reviewer 执行 record-error / replace-attempt。\n` +
    `5. 仅在取得本批有效 PASS（或 reuse_pass）后，核对 HEAD === SHA 再 git push -u origin ${row.branch} 更新原 MR，在 MR 下以 [Agent] 开头回复，并执行：\n` +
    `   herdr-ctl review finish-mr-fix --dir ${artifactDir} --batch ${batch.batch_id} --sha "$(git rev-parse HEAD)" --report <pass_report_path_or_empty> [--reused-pass] --summary "<简短摘要>"\n` +
    `   执行完成后结束当前对话轮次。\n` +
    `6. 若达本批轮次上限仍 FAIL 或执行异常耗尽：严禁推送覆盖原 MR，保留本地提交与报告现场，执行：\n` +
    `   herdr-ctl review fail-mr-fix --dir ${artifactDir} --batch ${batch.batch_id} --reason "<失败原因>" --summary "<摘要>"\n` +
    `   随后结束当前对话轮次，等待人工介入。`
  );
}

function spawnHc(sessionName: string, template: string, cwd: string, prompt: string, worktreePath?: string): { ok: boolean; err: string } {
  trustDirForAgents(cwd);
  if (worktreePath && worktreePath !== cwd) trustDirForAgents(worktreePath);
  const r = sh([HC, "run", "--bg", "--name", sessionName, "--cwd", cwd, template, prompt], 60000);
  if (r.code === 0) return { ok: true, err: "" };
  return { ok: false, err: r.stderr.slice(0, 300) };
}

function allowedPools(active: Set<string>): number[] {
  const rows = dbAll("SELECT is_app, hc_session FROM work_bindings WHERE status = 'working'");
  const appCnt = rows.filter(r => r.is_app && active.has(r.hc_session)).length;
  const genCnt = rows.filter(r => !r.is_app && active.has(r.hc_session)).length;
  const pools: number[] = [];
  if (appCnt < MAX_APP_CONCURRENT) pools.push(1);
  if (genCnt < MAX_GENERAL_CONCURRENT) pools.push(0);
  return pools;
}

/** 1. 并发池派发 queued 绑定 → working（主分支探测 + 初始化工单目录 + 拉起主会话）。 */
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

  const pools = allowedPools(active);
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
    dbRun(
      "UPDATE work_bindings SET status = 'working', started_at = ?, working_started_at = ?, "
      + "fail_reason = '', needs_human = 0 WHERE id = ?",
      now, now, row.id,
    );
    const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", row.id);
    const spawned = spawnHc(
      fresh.hc_session,
      fresh.template,
      fresh.repo_dir,
      buildDevPrompt(fresh, artifactDir),
      fresh.worktree_path,
    );
    if (spawned.ok) {
      log(`[spawn] binding=${fresh.id} ${fresh.hc_session} trunk=${fresh.trunk} -> ${fresh.repo_dir}（app=${fresh.is_app}, ${fresh.platform_hint}）`);
      return true;
    }
    log(`[warn] hc 拉起失败 binding=${fresh.id} (${fresh.hc_session}): ${spawned.err}`);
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

function deriveFailReason(isTimeout: boolean, state: ReviewLoopState | null, rootReason?: string | null): string {
  const phase = state?.phase ?? "developing";
  if (isTimeout) return `working_timeout:${phase}`;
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
    const rmRes = cleanupBindingTerminals(row, terminals);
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
  mr: { projectId: number; iid: number; webUrl: string };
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
  if (live && tree) {
    enterIdleOrRecycle(fresh, terminals, tree.address, idleTimeoutSec, now, "immediate_recycle");
  } else {
    saveBindingResumeSnapshot(fresh, { reason: "delivered_exited", recycledAt: now, terminals });
    const rmRes = cleanupBindingTerminals(fresh, terminals);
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

    const started = r.working_started_at ?? r.started_at ?? r.created_at;
    const elapsed = now - started;
    const isTimeout = elapsed > MAX_WORKING_SECONDS;
    const live = Boolean(tree && tree.state === "live");

    // 2a. mr_open 之后的人工 MR 评论返修（已有 mr_iid）
    if (r.mr_iid) {
      if (state?.mr_fix?.status === "completed") {
        dbRun("UPDATE work_bindings SET status = 'mr_open', fail_reason = '' WHERE id = ?", r.id);
        const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", r.id);
        if (live && tree) {
          enterIdleOrRecycle(fresh, terminals, tree.address, idleTimeoutSec, now, "immediate_recycle");
        } else {
          saveBindingResumeSnapshot(fresh, { reason: "fix_completed_exited", recycledAt: now, terminals });
          const rmRes = cleanupBindingTerminals(fresh, terminals);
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
      if (isTimeout) {
        if (state?.mr_fix && (state.mr_fix.status === "prepared" || state.mr_fix.status === "in_progress")) {
          failMrFixBatch(dir, {
            batchId: state.mr_fix.batch_id,
            reason: "fix_timeout",
            summary: `MR 返修超过 ${MAX_WORKING_SECONDS}s，保留现场等待人工处理`,
            now,
            preservePending: true,
          });
        }
        archiveBindingSessionLogs(r, terminals);
        for (const n of flattenSessionTree(tree)) {
          if (n.state === "live") hcKill(n.address);
        }
        const failReason = `mr_fix_needs_human:fix_timeout`;
        dbRun("UPDATE work_bindings SET status = 'mr_open', needs_human = 1, fail_reason = ? WHERE id = ?", failReason, r.id);
        const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", r.id);
        saveBindingResumeSnapshot(fresh, { reason: "fix_timeout", recycledAt: now, terminals });
        markIdleRecycled(dir, { reason: "fix_timeout", now });
        log(`[timeout] binding=${r.id} MR 返修超 ${MAX_WORKING_SECONDS}s，已停用活进程、标 needs_human=1 并保留现场`);
        notifyBinding(fresh, "fix_needs_human", { key: state?.mr_fix?.batch_id ?? `${failReason}:${r.working_started_at ?? ""}` }, opts.notifyDeps);
        if (r.is_app) cleanupTempSimulators(r.ident);
        clearStallTracking(r.id);
        progressed = true;
        continue;
      }

      // 返修仍在进行但整棵会话树无任何 Agent 处于 working：防抖后发一次 blocked 提醒
      if (tree) {
        const stall = inspectWorkingStall(tree, state, true);
        if (!stall) {
          STALL_SINCE.delete(r.id);
        } else if (stall.hasExplicitBlock || elapsed >= BOOT_GRACE_SEC) {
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
      }
      continue;
    }

    // 2b. 新工单交付对账：主会话已准备交付 / 已退出 / 已超总时限
    const shouldCheckDelivery = Boolean(state?.delivery) || (!live && elapsed >= BOOT_GRACE_SEC) || isTimeout;
    if (!shouldCheckDelivery) {
      if (!live || !tree) continue;
      const stall = inspectWorkingStall(tree, state, false);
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
    const failReason = deriveFailReason(isTimeout, state, tree?.reason);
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

  // 仅统计正在 working 且主终端存活的任务占用（空闲中的 mr_open 主会话不占并发槽）
  const workingRows = dbAll("SELECT is_app, hc_session FROM work_bindings WHERE status = 'working'");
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
    const notes = dbAll("SELECT * FROM review_notes WHERE binding_id = ? AND handled = 0 ORDER BY id ASC", r.id);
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
          dbRun("UPDATE work_bindings SET status = 'working', fail_reason = '', started_at = ?, working_started_at = ? WHERE id = ?", now, now, r.id);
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
        const rmRes = cleanupBindingTerminals(r, terminals);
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
      const rmRes = cleanupBindingTerminals(r, terminals);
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
      dbRun("UPDATE work_bindings SET status = 'working', fail_reason = '', started_at = ?, working_started_at = ? WHERE id = ?", now, now, r.id);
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

export async function workerLoop(): Promise<void> {
  while (true) {
    let progressed = false;
    try {
      if (await reconcileWorkingBindings()) progressed = true;
      if (await reconcileAndDispatchMrOpen()) progressed = true;
      if (!progressed) progressed = await dispatchWorking();
    } catch (e) {
      log(`[worker-error] ${e}`);
    }
    await sleepWake(progressed ? 300 : POLL_INTERVAL * 1000);
  }
}
