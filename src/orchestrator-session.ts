/** 主控参数、并发占用与人工续接。 */
import type { Database } from "bun:sqlite";
import fs from "node:fs";
import { MAX_CONCURRENT, MAX_FIX_ROUNDS, ORCHESTRATOR_TEMPLATE, WORKSPACES } from "./config";
import { cleanupBindingTerminals, saveBindingResumeSnapshot } from "./cleanup";
import {
  bindingTerminals, buildSessionTree, buildSubtreeById, hcKillAndRm, hcLsAll, hcRunBg, hcSend, isBindingReviewer, type HcTerminal,
} from "./hc";
import {
  bindingArtifactDir, readLoopState, resumeBlocked, resumeContextFilePath, saveResumedState,
  type AutoReviewState,
} from "./review_protocol";
import { slotReleased } from "./stall";
import { trustDirForAgents } from "./trust";

export function orchestratorContext(row: any, artifactDir: string): string {
  // 绑定保存的是工作区配置键，多工作区配置可将它映射到不同的 Plane slug。
  const slug = WORKSPACES.get(row.plane_workspace)?.slug || row.plane_workspace;
  return [
    `Plane Work Item ${row.ident}（Binding ID: ${row.id}，Work Item ID: ${row.work_item_id}，Plane Project ID: ${row.plane_project_id}）`,
    slug
      ? `Plane 工作区: ${slug}（读写 Plane 时必须使用该工作区，工具默认工作区不同时显式指定或改用调度器提供的方式，不得按编号跨工作区查找）`
      : "Plane 工作区: 未记录（先核实绑定所属工作区再读写 Plane，不得使用工具默认工作区或按编号跨工作区查找）",
    `仓库检测到的端: ${row.platform_hint}，由主控按任务选择 Worker`,
    `trunk: ${row.trunk}，worktree: ${row.worktree_path}，branch: ${row.branch}`,
    `artifact_dir: ${artifactDir}，MAX_FIX_ROUNDS: ${MAX_FIX_ROUNDS}`,
    `Plane-Binding: ${row.id}`,
  ].join("\n");
}

/** 每个存活且未释放槽位的 working 主控占一个名额。 */
export function usedSlots(db: Database, active: Set<string>, now: number): number {
  const rows = db.query<{ hc_session: string; stall_since: number | null }, []>(
    "SELECT hc_session, stall_since FROM work_bindings WHERE status = 'working'",
  ).all();
  return rows.filter(r => active.has(r.hc_session) && !slotReleased(r, now)).length;
}

/** 兼容已登记的旧地址。启动后尚未登记或地址失效时，只从本绑定的标签找回审核终端。 */
export function autoReviewTerminal(
  terminals: HcTerminal[],
  ar: AutoReviewState | null | undefined,
  row: { id: number },
) {
  terminals = bindingTerminals(terminals, row.id);
  const byId = ar?.reviewer_terminal_id
    ? buildSubtreeById(terminals, ar.reviewer_terminal_id)
    : null;
  if (byId) return byId;
  const reviewer = terminals.find(t => t.state === "live" && isBindingReviewer(t, row.id));
  return reviewer ? buildSubtreeById(terminals, reviewer.address) : null;
}

export function resumeBinding(db: Database, id: number, note = "") {
  const row = db.query("SELECT * FROM work_bindings WHERE id = ?").get(id) as any;
  if (row?.status !== "blocked") throw new Error("只能恢复 blocked 状态的工单");
  const dir = bindingArtifactDir(id);
  const state = readLoopState(dir);
  if (!state || state.binding_id !== id || state.worktree_path !== row.worktree_path ||
    (row.mr_iid ? state.mr_fix?.status !== "needs_human" : state.phase !== "blocked")) {
    throw new Error("阻塞记录与绑定不符，请检查 state.json");
  }
  if (!fs.existsSync(row.worktree_path)) throw new Error("原 worktree 不存在，无法续接");
  const terminals = hcLsAll();
  if (!terminals) throw new Error("无法读取 hc 终端列表，已保留阻塞现场");
  const tree = buildSessionTree(terminals, row.hc_session, state.worker_terminal_id, row.id);
  const reuse = tree?.state === "live" && (tree.status === "idle" || tree.status === "done");
  const active = new Set(terminals.filter(t => t.state === "live").map(t => t.name || t.address));
  const batch = state.mr_fix;
  const comments = batch ? db.query(
    "SELECT author, file_loc, note FROM review_notes WHERE binding_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY id",
  ).all(id, JSON.stringify(batch.note_ids)) : [];
  const now = Date.now() / 1000;
  // 领取时清除阻塞标记，避免发送期间被守护进程重复对账。事务不跨 hc 调用。
  const ctx = db.transaction(() => {
    if (usedSlots(db, active, now) >= MAX_CONCURRENT) throw new Error("并发槽已满，请稍后重试");
    const claimed = db.query(
      "UPDATE work_bindings SET status = 'working', template = ?, working_started_at = ?, "
      + "stall_since = NULL, stalled_seconds = 0, needs_human = 0, fail_reason = '' WHERE id = ? AND status = 'blocked'",
    ).run(ORCHESTRATOR_TEMPLATE, now, id);
    if (!claimed.changes) throw new Error("工单状态已变化，请重新核对");
    const context = saveBindingResumeSnapshot(row, { terminals, note });
    resumeBlocked(dir, reuse ? tree.address : row.hc_session);
    return context;
  }).immediate();
  const prompt = [
    orchestratorContext(row, dir),
    `人工续接，请读取 ${resumeContextFilePath(dir)}，从本地提交继续验收，不重建工作树。`,
    `本地 SHA: ${ctx.last_commit_sha}，历史验收报告: ${ctx.report_paths.join(", ") || state.report || "无"}`,
    `阻塞原因: ${ctx.blocked_reason}，人工说明: ${note || "无"}`,
    batch ? `继续原 MR !${row.mr_iid} ${row.mr_url}（Batch ID: ${batch.batch_id}），原评论: ${JSON.stringify(comments)}`
      : "继续首次交付，验收通过前禁止推送和创建 MR。",
    `下一验收轮次: ${(batch ?? state).round + 1}。按主控模板执行 review inspect 并核对现场。`,
  ].join("\n");
  let address: string;
  try {
    if (reuse) {
      address = tree.address;
      if (!hcSend(address, prompt)) throw new Error("续接消息未确认送达，请先核实主控状态");
    } else {
      if (!cleanupBindingTerminals(row, terminals, { includeAutoReview: false }).ok) {
        throw new Error("旧会话树未完全回收，暂不启动新主控");
      }
      trustDirForAgents(row.worktree_path);
      const spawned = hcRunBg({ bindingId: id, name: row.hc_session, template: ORCHESTRATOR_TEMPLATE, cwd: row.worktree_path, prompt });
      if (!spawned.ok || spawned.firstMessageSent !== true) {
        if (spawned.address && spawned.firstMessageSent === false) hcKillAndRm(spawned.address);
        throw new Error("新主控未确认收到续接任务，请核实终端状态");
      }
      address = spawned.address || row.hc_session;
    }
  } catch (error) {
    // 发送失败时只回滚本次领取，不覆盖并行到达的 MR 合并或关闭事件。
    db.transaction(() => {
      const restored = db.query(
        "UPDATE work_bindings SET status = 'blocked', template = ?, working_started_at = ?, stall_since = ?, "
        + "stalled_seconds = ?, needs_human = 1, fail_reason = ? WHERE id = ? AND status = 'working' AND working_started_at = ?",
      ).run(row.template, row.working_started_at, row.stall_since, row.stalled_seconds, row.fail_reason, id, now);
      if (!restored.changes) return;
      saveResumedState(dir, { ...state, resume_context: ctx });
    }).immediate();
    throw error;
  }
  if (!reuse) {
    // 收到真实地址后回填，保留主控在首条消息期间已写入的验收进度。
    const fresh = readLoopState(dir);
    if (fresh && fresh.worker_terminal_id === row.hc_session && !fresh.idle_window) {
      saveResumedState(dir, fresh, address);
    }
  }
  return { ok: true, binding: id, action: reuse ? "reuse" : "respawn", address };
}
