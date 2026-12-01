/** 入队（Plane Webhook / 兜底巡检共用）：解析仓库名 → 防重 → INSERT work_bindings（queued）。 */
import path from "node:path";
import { ACTIVE_STATUSES, dbGet, dbRun } from "./db";
import { DEFAULT_TEMPLATE, WORKSPACE_ROOT, WORKTREES_ROOT } from "./config";
import { log } from "./log";
import { repoNameFromLabels } from "./repo";
import { wakeNow } from "./wake";

export function makeHcName(ident: string, bindingId: number): string {
  let name = `plane-${ident}`.toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  if (name.length >= 1 && name.length <= 32 && !/^t\d+$/.test(name)) return name;
  return `plane-b${bindingId}`;
}

export async function enqueueWorkBinding(payload: any): Promise<void> {
  const wsKey: string = payload.workspace ?? "";
  const repoName = await repoNameFromLabels(wsKey, payload.labels, payload.project_id);
  if (!repoName) {
    log(`[skip] 无法确定合法仓库名（ws=${wsKey}, labels=${[...payload.labels].sort().join(",")}）`);
    return;
  }
  const seq = payload.seq_id;
  const ident = seq ? `${repoName.toLowerCase()}-${seq}` : String(payload.work_item_id).slice(0, 8).toLowerCase();
  const repoDir = path.join(WORKSPACE_ROOT, repoName);
  const worktreePath = path.join(WORKTREES_ROOT, repoName, ident);
  const branch = `feat/${ident}`;

  const exists = dbGet(
    `SELECT 1 FROM work_bindings WHERE work_item_id = ? AND repo_name = ? AND status IN (${ACTIVE_STATUSES.map(() => "?").join(",")})`,
    payload.work_item_id, repoName, ...ACTIVE_STATUSES);
  if (exists) { log(`[skip] ${ident} 已有未完结绑定，防重跳过`); return; }

  const r = dbRun(`
    INSERT INTO work_bindings
    (work_item_id, plane_project_id, plane_workspace, ident, repo_name, repo_dir, worktree_path,
     branch, hc_session, template, prompt_title, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 'queued', ?)`,
    payload.work_item_id, payload.project_id, wsKey, ident, repoName, repoDir, worktreePath,
    branch, DEFAULT_TEMPLATE, payload.name ?? "", Date.now() / 1000);
  const bindingId = Number(r.lastInsertRowid);
  dbRun("UPDATE work_bindings SET hc_session = ? WHERE id = ?", makeHcName(ident, bindingId), bindingId);
  log(`[enqueue] ws=${wsKey} ${ident} -> ${repoName}（binding=${bindingId}）`);
  wakeNow();
}
