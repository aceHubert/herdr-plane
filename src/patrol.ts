/** 兜底巡检（webhook 掉线补漏 + 超时对账兜底 + finished 孤儿终端回收）：
 * 1. 扫描所有 workspace 中通过 PLANE_WEBHOOK_FILTER 的项目：带 agent-ready 且从未有过绑定（任何状态）的工单补入队。
 * 2. 兜底判定超时 working 绑定：先核对 GitLab MR，确认未交付再归档日志并停进程保留现场。
 * 3. 扫描 hc ls --all 中 state=finished 且前缀 plane-/acc-/mrv- 的非受保护孤儿终端，按 address hc rm。
 *    （活跃绑定以及 failed/timeout 且 needs_human=1 的排障终端受保护不被自动删记录。） */
import fs from "node:fs";
import { archiveBindingSessionLogs, cleanupBindingTerminals, cleanupTempSimulators, recycleBindingWorktree, saveBindingResumeSnapshot } from "./cleanup";
import {
  HC,
  MAX_WORKING_SECONDS,
  STALL_MAX_SECONDS,
  TARGET_LABEL,
  WORKER_IDLE_TIMEOUT_SECONDS,
  WORKSPACES,
  matchWebhookFilter,
} from "./config";
import { ACTIVE_STATUSES, dbAll, dbGet, dbRun } from "./db";
import { enqueueWorkBinding } from "./enqueue";
import { findDeliveredMr } from "./gitlab";
import {
  buildSessionTree,
  buildSubtreeById,
  flattenSessionTree,
  hcKill,
  hcLsAll,
  makeAccName,
  makeMergeReviewName,
  removeSubtreePostOrder,
  type HcTerminal,
} from "./hc";
import { log } from "./log";
import { normalizeLabelNames, planeListAll, planeStateGroupMap, wsApiCfg } from "./plane";
import {
  bindingArtifactDir,
  ensureAutoReviewReady,
  ensureLoopStateForBinding,
  failMrFixBatch,
  markIdleRecycled,
  openIdleWindow,
  readLoopState,
} from "./review_protocol";
import { workingTimeoutKind } from "./stall";

let patrolBusy = false;

/** 兜底扫描超时的 working 绑定：先向 GitLab 对账 MR，确认未交付再归档并保留现场交人工。
 * 超时判定与调度循环共用：执行时限只计有效执行时长，停摆另有上限。 */
export async function reapTimeoutBindings(
  injectedTerminals?: HcTerminal[] | null,
  opts?: { now?: number },
): Promise<number> {
  const now = opts?.now ?? Date.now() / 1000;
  const rows = dbAll("SELECT * FROM work_bindings WHERE status = 'working'");
  if (!rows.length) return 0;

  const terminals = injectedTerminals === undefined ? hcLsAll() : injectedTerminals;
  let reaped = 0;

  for (const r of rows) {
    const timeoutKind = workingTimeoutKind(r, now);
    if (!timeoutKind) continue;
    const timeoutReason = timeoutKind === "stall" ? "stall_timeout" : "fix_timeout";

    if (r.mr_iid) {
      const dir = bindingArtifactDir(r.id);
      const state = readLoopState(dir);
      if (state?.mr_fix?.status === "completed") {
        archiveBindingSessionLogs(r, terminals);
        dbRun("UPDATE work_bindings SET status = 'mr_open', fail_reason = '' WHERE id = ?", r.id);
        const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", r.id);
        ensureAutoReviewReady(dir, {
          sha: state.mr_fix.commit_sha || state.delivery?.sha || "",
          now,
          reset: true,
        });
        const tree = terminals ? buildSessionTree(terminals, r.hc_session, state.worker_terminal_id) : null;
        if (WORKER_IDLE_TIMEOUT_SECONDS <= 0) {
          saveBindingResumeSnapshot(fresh, { reason: "immediate_recycle", recycledAt: now, terminals });
          const rmRes = cleanupBindingTerminals(fresh, terminals);
          if (rmRes.ok) markIdleRecycled(dir, { reason: "immediate_recycle", now });
        } else if (tree && tree.state === "live") {
          saveBindingResumeSnapshot(fresh, { terminals });
          openIdleWindow(dir, {
            timeoutSec: WORKER_IDLE_TIMEOUT_SECONDS,
            workerTerminalId: tree.address,
            now,
            preserveExisting: false,
          });
        } else {
          saveBindingResumeSnapshot(fresh, { reason: "fix_completed_exited", recycledAt: now, terminals });
          const rmRes = cleanupBindingTerminals(fresh, terminals);
          if (rmRes.ok) markIdleRecycled(dir, { reason: "fix_completed_exited", now });
        }
        if (r.is_app) cleanupTempSimulators(r.ident);
        log(`[patrol-mr-done] binding=${r.id} 返修批次 ${state.mr_fix.batch_id} 已完成，恢复 mr_open`);
        reaped++;
        continue;
      }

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
      const tree = terminals ? buildSessionTree(terminals, r.hc_session, state?.worker_terminal_id) : null;
      for (const n of flattenSessionTree(tree)) {
        if (n.state === "live") hcKill(n.address);
      }
      const reasonDetail = state?.mr_fix?.last_error || timeoutReason;
      dbRun(
        "UPDATE work_bindings SET status = 'mr_open', needs_human = 1, fail_reason = ? WHERE id = ?",
        `mr_fix_needs_human:${reasonDetail}`, r.id,
      );
      const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", r.id);
      saveBindingResumeSnapshot(fresh, { reason: timeoutReason, recycledAt: now, terminals });
      markIdleRecycled(dir, { reason: timeoutReason, now });
      if (r.is_app) cleanupTempSimulators(r.ident);
      log(`[patrol-timeout] binding=${r.id} MR 返修${timeoutKind === "stall" ? `停摆超 ${STALL_MAX_SECONDS}s` : `超 ${MAX_WORKING_SECONDS}s`}，已停用活进程、标 needs_human=1 并保留批次与续接现场`);
      reaped++;
      continue;
    }

    const state = readLoopState(bindingArtifactDir(r.id));
    const mrCheck = await findDeliveredMr({
      projectId: r.gitlab_project_id,
      repoDir: r.repo_dir,
      repoName: r.repo_name,
      sourceBranch: r.branch,
      targetBranch: r.trunk || null,
      bindingId: r.id,
      expectedSha: state?.delivery?.sha ?? null,
    });

    if (mrCheck.status === "confirmed") {
      const needsHuman = state?.delivery?.needs_human ? 1 : Number(r.needs_human ?? 0);
      dbRun(
        "UPDATE work_bindings SET gitlab_project_id = ?, mr_iid = ?, "
        + "mr_url = COALESCE(NULLIF(mr_url, ''), ?), needs_human = ?, status = 'mr_open', fail_reason = '' "
        + "WHERE id = ?",
        mrCheck.mr.projectId, mrCheck.mr.iid, mrCheck.mr.webUrl, needsHuman, r.id,
      );
      const dir = bindingArtifactDir(r.id);
      ensureLoopStateForBinding(dir, r);
      ensureAutoReviewReady(dir, {
        sha: state?.mr_fix?.commit_sha || state?.delivery?.sha || mrCheck.mr.sha || "",
        now,
      });
      const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", r.id);
      if (WORKER_IDLE_TIMEOUT_SECONDS <= 0) {
        saveBindingResumeSnapshot(fresh, { reason: "immediate_recycle", recycledAt: now, terminals });
        cleanupBindingTerminals(fresh, terminals);
        markIdleRecycled(dir, { reason: "immediate_recycle", now });
      } else {
        saveBindingResumeSnapshot(fresh, { terminals });
        openIdleWindow(dir, {
          timeoutSec: WORKER_IDLE_TIMEOUT_SECONDS,
          workerTerminalId: state?.worker_terminal_id || fresh.hc_session,
          now,
          preserveExisting: true,
        });
      }
      if (r.is_app) cleanupTempSimulators(r.ident);
      log(`[patrol-delivered] binding=${r.id} 超时前已交付 MR !${mrCheck.mr.iid}，转为 mr_open`);
      reaped++;
      continue;
    }

    if (mrCheck.status === "unreachable") {
      log(`[patrol-timeout] binding=${r.id} GitLab 不可达（${mrCheck.error}），暂保留状态等待对账`);
      continue;
    }

    archiveBindingSessionLogs(r, terminals);
    const tree = terminals ? buildSessionTree(terminals, r.hc_session, state?.worker_terminal_id) : null;
    if (tree && tree.state === "live") hcKill(tree.address);
    else hcKill(r.hc_session);

    const failReason = `${timeoutKind === "stall" ? "stall_timeout" : "working_timeout"}:${state?.phase ?? "developing"}`;
    dbRun(
      "UPDATE work_bindings SET status = 'timeout', fail_reason = ?, needs_human = 1 WHERE id = ?",
      failReason, r.id,
    );
    if (r.is_app) cleanupTempSimulators(r.ident);
    log(`[patrol-timeout] binding=${r.id} ${r.ident} ${timeoutKind === "stall" ? `停摆超 ${STALL_MAX_SECONDS}s` : `超时 ${MAX_WORKING_SECONDS}s`}且无 MR，已归档日志并标 timeout`);
    reaped++;
  }
  return reaped;
}

/** 收集仍受保护的绑定终端与子树（活跃绑定 + failed/timeout 且 needs_human=1 的排障现场）。 */
function collectProtectedBindingTerminalIds(terminals: HcTerminal[]): Set<string> {
  const protectedRows = dbAll(
    `SELECT * FROM work_bindings WHERE status IN (${ACTIVE_STATUSES.map(() => "?").join(",")}) `
    + "OR (status IN ('failed', 'timeout') AND needs_human = 1)",
    ...ACTIVE_STATUSES,
  );
  const protectedKeys = new Set<string>();
  for (const r of protectedRows) {
    if (r.hc_session) protectedKeys.add(r.hc_session);
    protectedKeys.add(makeAccName(r.ident, r.id));
    protectedKeys.add(makeMergeReviewName(r.ident, r.id));
    const state = readLoopState(bindingArtifactDir(r.id));
    if (state?.worker_terminal_id) protectedKeys.add(state.worker_terminal_id);
    if (state?.reviewer_terminal_id) protectedKeys.add(state.reviewer_terminal_id);
    if (state?.mr_fix?.reviewer_terminal_id) protectedKeys.add(state.mr_fix.reviewer_terminal_id);
    if (state?.auto_review?.reviewer_terminal_id) protectedKeys.add(state.auto_review.reviewer_terminal_id);
    for (const rootRef of [
      r.hc_session,
      state?.worker_terminal_id,
      state?.reviewer_terminal_id,
      state?.mr_fix?.reviewer_terminal_id,
      state?.auto_review?.reviewer_terminal_id,
      makeMergeReviewName(r.ident, r.id),
    ]) {
      if (!rootRef) continue;
      const sub = buildSubtreeById(terminals, rootRef);
      for (const n of flattenSessionTree(sub)) {
        protectedKeys.add(n.address);
        if (n.name) protectedKeys.add(n.name);
      }
    }
  }
  return protectedKeys;
}

/** 补救已 merged/closed 但当次整树回收失败的绑定：按记录与实际归属补做归档与后序回收，成功才记 recycled。 */
export function reapUnrecycledTerminalBindings(
  injectedTerminals?: HcTerminal[] | null,
  opts?: { now?: number },
): number {
  const terminals = injectedTerminals === undefined ? hcLsAll() : injectedTerminals;
  const rows = dbAll("SELECT * FROM work_bindings WHERE status IN ('merged', 'closed') ORDER BY id ASC");
  if (!rows.length) return 0;

  const presentIds = new Set<string>();
  for (const t of terminals ?? []) {
    presentIds.add(t.address);
    if (t.name) presentIds.add(t.name);
  }

  let protectedIds: Set<string> | null = null;
  const now = opts?.now ?? (Date.now() / 1000);
  let reaped = 0;

  for (const r of rows) {
    const dir = bindingArtifactDir(r.id);
    const state = readLoopState(dir);
    // 空闲期可能早已回收终端；Git 清理失败仍需单独补偿，覆盖历史遗留目录。
    if (r.status === "merged" && !state?.worktree_recycled_at && fs.existsSync(r.worktree_path)) {
      if (recycleBindingWorktree(r, now)) log(`[patrol-recycle] binding=${r.id} 已补回收工作树 ${r.worktree_path}`);
    }
    if (!terminals || state?.idle_window?.recycled_at) continue;

    if (!state && !presentIds.has(r.hc_session) && !presentIds.has(makeAccName(r.ident, r.id))
      && !presentIds.has(makeMergeReviewName(r.ident, r.id))) {
      continue;
    }

    protectedIds ??= collectProtectedBindingTerminalIds(terminals);
    const reason = r.status === "closed" ? "mr_closed" : "mr_merged";
    const rmRes = cleanupBindingTerminals(r, terminals, { excludeIds: protectedIds });
    if (!rmRes.ok) {
      log(`[warn] binding=${r.id} (${r.status}) 终树补回收未完全成功，保留关联待下轮巡检重试`);
      continue;
    }

    if (!state) ensureLoopStateForBinding(dir, r);
    markIdleRecycled(dir, { reason, now });
    saveBindingResumeSnapshot(r, { reason, recycledAt: now, terminals });
    if (rmRes.removed.length > 0) {
      reaped++;
      log(`[patrol-recycle] binding=${r.id} (${r.status}) 已补归档并回收残留会话树 (${rmRes.removed.join(", ")})`);
    }
  }
  return reaped;
}

/** 扫描 hc ls --all 中 state=finished 且名为 plane-/acc- 前缀的非受保护孤儿记录并 hc rm。 */
export function reapOrphanTerminals(injectedTerminals?: HcTerminal[] | null): number {
  const terminals = injectedTerminals === undefined ? hcLsAll() : injectedTerminals;
  if (!terminals) return 0;

  // 活跃绑定 + 待人工排障绑定（failed/timeout 且 needs_human=1）的会话树均受保护，保留供排查
  const protectedKeys = collectProtectedBindingTerminalIds(terminals);

  // 任何仍存活的主会话/父终端名下的所有后代（包括 finished 的旧 reviewer 与辅助终端）一律保留至父会话回收
  for (const t of terminals) {
    if (t.state !== "live") continue;
    const liveTree = buildSubtreeById(terminals, t.address);
    for (const n of flattenSessionTree(liveTree)) {
      protectedKeys.add(n.address);
      if (n.name) protectedKeys.add(n.name);
    }
  }

  // 对尚未归档的已终结绑定，若发现其 finished 终端，先补归档再后序清理
  const finishedBindings = dbAll(
    "SELECT * FROM work_bindings WHERE status IN ('merged', 'closed') "
    + "OR (status IN ('failed', 'timeout') AND needs_human = 0)",
  );
  const bySession = new Map<string, any>();
  for (const b of finishedBindings) {
    if (b.hc_session) bySession.set(b.hc_session, b);
    bySession.set(makeAccName(b.ident, b.id), b);
    bySession.set(makeMergeReviewName(b.ident, b.id), b);
  }

  let removed = 0;
  const handled = new Set<string>();
  for (const t of terminals) {
    if (t.state !== "finished" || handled.has(t.address)) continue; // live 终端一律不碰
    const name = t.name ?? "";
    if (!name || (!name.startsWith("plane-") && !name.startsWith("acc-") && !name.startsWith("mrv-"))) continue;
    if (protectedKeys.has(t.address) || protectedKeys.has(name)) continue;

    const owner = bySession.get(name);
    if (owner) archiveBindingSessionLogs(owner, terminals);
    const orphanTree = buildSubtreeById(terminals, t.address);
    if (orphanTree) {
      const exclude = new Set<string>(protectedKeys);
      const rmRes = removeSubtreePostOrder(orphanTree, HC, exclude);
      for (const addr of rmRes.removed) handled.add(addr);
      removed += rmRes.removed.length;
      if (rmRes.removed.includes(t.address)) {
        log(`[patrol-rm] 已清理 finished 孤儿终端 ${name} (${t.address})`);
      }
    }
  }
  return removed;
}

export async function patrolOnce(): Promise<void> {
  if (patrolBusy) return;
  patrolBusy = true;
  const begun = Date.now();
  let seen = 0, enqueued = 0, skippedBound = 0, timeouts = 0, recycled = 0, orphanRm = 0;
  try {
    const terminals = hcLsAll();
    timeouts = await reapTimeoutBindings(terminals);
    recycled = reapUnrecycledTerminalBindings(terminals);
    const nextTerminals = recycled > 0 ? (hcLsAll() ?? terminals) : terminals;
    orphanRm = reapOrphanTerminals(nextTerminals);
    for (const wsKey of WORKSPACES.keys()) {
      const cfg = wsApiCfg(wsKey);
      if (!cfg) continue;
      const projects = await planeListAll(cfg, `/api/v1/workspaces/${cfg.slug}/projects/`);
      for (const pj of projects) {
          const projectId = pj?.id;
          if (!projectId) continue;
          if (!matchWebhookFilter(projectId)) continue; // 未通过筛选的项目不拉状态与工单列表
          const stateGroups = await planeStateGroupMap(wsKey, projectId);
        const items = await planeListAll(cfg, `/api/v1/workspaces/${cfg.slug}/projects/${projectId}/issues/`);
        for (const it of items) {
          if (!it?.id) continue;
          seen++;
          const group = stateGroups ? stateGroups.get(it.state ?? "") : undefined;
          if (group === "completed" || group === "cancelled") continue;
          const labels = await normalizeLabelNames(wsKey, projectId, it.labels ?? []);
          if (!labels.has(TARGET_LABEL)) continue;
          if (dbGet("SELECT 1 FROM work_bindings WHERE work_item_id = ? LIMIT 1", it.id)) { skippedBound++; continue; }
          await enqueueWorkBinding({
            work_item_id: it.id,
            seq_id: it.sequence_id,
            project_id: projectId,
            name: it.name ?? "",
            labels,
            workspace: wsKey,
          });
          enqueued++;
        }
      }
    }
    log(`[patrol] 扫描 ${seen} 单：补入队 ${enqueued}，跳过 ${skippedBound}，超时处理 ${timeouts}，终态补回收 ${recycled}，孤儿终端清理 ${orphanRm}（${Date.now() - begun}ms）`);
  } catch (e) {
    log(`[patrol-error] ${e}`);
  } finally {
    patrolBusy = false;
  }
}
