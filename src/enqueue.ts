/** 入队（Plane Webhook / 兜底巡检共用）：解析仓库名 → 防重 → INSERT work_bindings（queued）。 */
import path from "node:path";
import { ACTIVE_STATUSES, dbGet, dbRun, queueDb } from "./db";
import { ORCHESTRATOR_TEMPLATE, WORKSPACE_ROOT, WORKTREES_ROOT } from "./config";
import { log } from "./log";
import { repoNameFromLabels } from "./repo";
import { wakeNow } from "./wake";
import { freshSuffix } from "./names";

export function makeHcName(hash: string): string {
  return `plane-main-${hash}`;
}

export async function enqueueWorkBinding(payload: any, draw?: () => string): Promise<void> {
  const wsKey: string = payload.workspace ?? "";
  const repoName = await repoNameFromLabels(wsKey, payload.labels, payload.project_id);
  if (!repoName) {
    log(`[skip] 无法确定合法仓库名（ws=${wsKey}, labels=${[...payload.labels].sort().join(",")}）`);
    return;
  }
  const seq = payload.seq_id;
  const ident = seq ? `${repoName.toLowerCase()}-${seq}` : String(payload.work_item_id).slice(0, 8).toLowerCase();
  const repoDir = path.join(WORKSPACE_ROOT, repoName);
  // 防重、抽取两份独立后缀和写入在同一事务内完成，重试只读取已有记录。
  const bindingId = queueDb().transaction(() => {
    const exists = dbGet(
      `SELECT 1 FROM work_bindings WHERE work_item_id = ? AND repo_name = ? AND status IN (${ACTIVE_STATUSES.map(() => "?").join(",")})`,
      payload.work_item_id, repoName, ...ACTIVE_STATUSES);
    if (exists) return null;

    const occupied = (suffix: string) => Boolean(dbGet(
      "SELECT 1 FROM work_bindings WHERE substr(branch, -7) = ? OR substr(hc_session, -7) = ? LIMIT 1",
      `-${suffix}`, `-${suffix}`,
    ));
    const branchSuffix = freshSuffix(occupied, draw);
    const name = `${ident}-${branchSuffix}`;
    const session = makeHcName(freshSuffix(s => s === branchSuffix || occupied(s), draw));
    const r = dbRun(`
      INSERT INTO work_bindings
      (work_item_id, plane_project_id, plane_workspace, ident, repo_name, repo_dir, worktree_path,
       branch, hc_session, template, prompt_title, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      payload.work_item_id, payload.project_id, wsKey, ident, repoName, repoDir,
      path.join(WORKTREES_ROOT, repoName, name), `feat/${name}`, session,
      ORCHESTRATOR_TEMPLATE, payload.name ?? "", Date.now() / 1000);
    return Number(r.lastInsertRowid);
  }).immediate();
  if (bindingId === null) { log(`[skip] ${ident} 已有未完结绑定，防重跳过`); return; }
  log(`[enqueue] ws=${wsKey} ${ident} -> ${repoName}（binding=${bindingId}）`);
  wakeNow();
}
