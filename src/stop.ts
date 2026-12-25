/** 人工停止只回收终端，工作树、暂存区和验收资料留给后续续接。 */
import type { Database } from "bun:sqlite";
import fs from "node:fs";
import { cleanupBindingTerminals, saveBindingResumeSnapshot } from "./cleanup";
import { hcLsAll } from "./hc";
import {
  bindingArtifactDir, ensureLoopStateForBinding, failMrFixBatch, markIdleRecycled,
  prepareMrFixBatch, readLoopState, stateFilePath, writeLoopState,
} from "./review_protocol";
import { sh } from "./sh";

type Binding = {
  id: number; status: string; ident: string; hc_session: string; worktree_path: string;
  branch: string; trunk: string; mr_iid: number | null; mr_url: string; working_started_at: number | null;
};

function readHead(worktree: string): string | null {
  if (!worktree || !fs.existsSync(worktree)) return null;
  const result = sh(["git", "-C", worktree, "rev-parse", "--verify", "HEAD"], 10000);
  return result.code === 0 ? result.stdout.trim() : null;
}

function recordStop(dir: string, row: Binding, head: string, reason: string, now: number): void {
  const state = ensureLoopStateForBinding(dir, row);
  if (!row.mr_iid) {
    // 人工中断可以发生在提交前，无需验收报告，也不要求工作树干净。
    state.phase = "blocked";
    state.sha = head;
    state.reason = state.last_error = reason;
    state.delivery = null;
    writeLoopState(dir, state);
    return;
  }
  // 已有 MR 但会话仍在执行、尚无活动批次时，建立独立续接记录，保留已完成的批次。
  const batch = state.mr_fix;
  if (!batch || batch.status === "completed" || batch.status === "aborted") {
    prepareMrFixBatch(dir, {
      batchId: `mrfix-${row.id}-${Math.floor(now * 1000)}`, mode: "respawn", noteIds: [],
      mrIid: row.mr_iid, mrUrl: row.mr_url, now,
    });
  }
  const failed = failMrFixBatch(dir, { reason, now });
  if (!failed.ok) throw new Error(failed.error);
}

export function stopBinding(db: Database, id: number, reason = "") {
  const row = db.query<Binding, [number]>("SELECT * FROM work_bindings WHERE id = ?").get(id);
  if (!row) throw new Error(`未找到绑定 ID: ${id}`);
  const previous = row.status;
  const failReason = `manual_stop: ${reason.trim() || "人工停止"}`;
  const changed = "绑定状态已变化，请重新核对";
  const result = (status: string, terminals: string[], head: string | null) => {
    console.error(`[manual-stop] binding=${id} ${previous} -> ${status} terminals=${terminals.join(",")} ${JSON.stringify(failReason)}`);
    return { binding: id, previous_status: previous, status, terminals, worktree: previous === "queued" ? null : row.worktree_path, head };
  };
  if (previous === "queued") {
    const closed = db.query("UPDATE work_bindings SET status = 'closed', fail_reason = ? WHERE id = ? AND status = ?")
      .run(failReason, id, previous);
    if (!closed.changes) throw new Error(changed);
    return result("closed", [], null);
  }
  if (!["working", "blocked", "mr_open"].includes(previous)) throw new Error(`不能停止 ${previous} 状态的绑定`);

  const dir = bindingArtifactDir(id);
  const guard = "id = ? AND status = ? AND working_started_at IS ? AND mr_iid IS ?";
  const args = [id, previous, row.working_started_at, row.mr_iid] as const;
  const checkBinding = () => {
    if (!db.query("SELECT 1 FROM work_bindings WHERE " + guard).get(...args)) throw new Error(changed);
    const state = readLoopState(dir);
    if (state ? state.binding_id !== id || state.worktree_path !== row.worktree_path : fs.existsSync(stateFilePath(dir))) {
      throw new Error("验收记录不可读或与当前绑定不符");
    }
    return state;
  };
  const terminals = hcLsAll();
  if (!terminals) throw new Error("无法读取 hc 终端列表，未修改绑定");
  checkBinding();
  let active = previous === "working";
  const cleanup = cleanupBindingTerminals(row, terminals, {
    includeAutoReview: false, writeLog: console.error,
    beforeRemove(targets) {
      // 归档可能耗时，真正销毁会话前再次核对执行轮次。
      const batch = checkBinding()?.mr_fix;
      if (previous === "mr_open") {
        active = batch?.status === "prepared" || batch?.status === "in_progress"
          || [...targets.values()].some(t => t.state === "live" && t.status === "working");
      }
      if (active && !readHead(row.worktree_path)) throw new Error("无法读取工作树 HEAD，未停止会话");
    },
  });
  if (!cleanup.ok) throw new Error(`会话回收失败，未修改绑定：${JSON.stringify(cleanup.failed)}`);
  const head = readHead(row.worktree_path);
  const now = Date.now() / 1000;
  // hc 调用不占用数据库写锁。领取成功后才写受阻记录，防止覆盖已关闭或刚续接的绑定。
  const status = db.transaction(() => {
    const state = checkBinding();
    if (!active) {
      if (state && cleanup.removed.length) markIdleRecycled(dir, { reason: "manual_stop", now });
      return previous;
    }
    if (!head) throw new Error("回收后无法读取工作树 HEAD，请核对现场");
    const stopped = db.query(
      "UPDATE work_bindings SET status = 'blocked', needs_human = 1, fail_reason = ?, stall_since = NULL WHERE "
      + guard + " RETURNING *",
    ).get(failReason, ...args);
    if (!stopped) throw new Error(changed);
    // 派发尚未确认时，本批评论已保存到批次。只消费这批，避免下一轮立即重派。
    if (state?.mr_fix?.status === "prepared") {
      db.query("UPDATE review_notes SET handled = 1 WHERE binding_id = ? AND id IN (SELECT value FROM json_each(?))")
        .run(id, JSON.stringify(state.mr_fix.note_ids));
    }
    recordStop(dir, row, head, failReason, now);
    markIdleRecycled(dir, { reason: "manual_stop", now });
    saveBindingResumeSnapshot(stopped, { reason: "manual_stop", recycledAt: now });
    return "blocked";
  }).immediate();
  return result(status, cleanup.removed, head);
}
