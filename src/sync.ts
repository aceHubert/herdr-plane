/** 状态同步（webhook 掉线补漏的 GitLab 侧）：mr_open 绑定与 MR 实际状态对账。
 * 做法：查 GitLab API 的 MR state，构造最小事件 payload 走 handleGitlabMrEvent 原路径，
 * 保证与真实 merge/close webhook 完全一致（含 worktree 清理、会话终止、关单、计数）。
 * 两个入口共用：herdr-ctl sync（手动）与 patrolOnce（每小时自动）。
 * 注意：调用前需已 initDb()；GITLAB_URL/TOKEN 作参数传入（daemon 与 CLI 均从 config 读取，config 加载 .env）。 */
import { dbAll } from "./db";
import { handleGitlabMrEvent } from "./gitlab";
import { log } from "./log";

async function fetchMr(gitlabUrl: string, token: string, projectId: number, mrIid: number): Promise<any | null> {
  try {
    const res = await fetch(`${gitlabUrl}/api/v4/projects/${projectId}/merge_requests/${mrIid}`, {
      headers: { "PRIVATE-TOKEN": token },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * 对账所有 mr_open 绑定：MR 实际已 merged/closed 但绑定停在 mr_open 的，按对应事件补收尾。
 * 返回对账修正的条数；GITLAB 未配置时返回 -1。
 */
export async function syncMrStates(gitlabUrl: string, gitlabToken: string): Promise<number> {
  if (!gitlabUrl || !gitlabToken) {
    log("[sync] 未配置 GITLAB_URL/GITLAB_TOKEN，跳过 MR 对账");
    return -1;
  }
  const rows = dbAll(
    "SELECT * FROM work_bindings WHERE status = 'mr_open' "
    + "AND gitlab_project_id IS NOT NULL AND mr_iid IS NOT NULL");
  let fixed = 0;
  for (const row of rows) {
    const mr = await fetchMr(gitlabUrl, gitlabToken, row.gitlab_project_id, row.mr_iid);
    if (!mr) {
      log(`[sync] binding=${row.id} 查询 MR !${row.mr_iid} 失败（GitLab API），下轮重试`);
      continue;
    }
    const action = mr.state === "merged" ? "merge" : mr.state === "closed" ? "close" : null;
    if (!action) continue; // opened/locked 等状态本就该停在 mr_open
    await handleGitlabMrEvent({
      object_kind: "merge_request",
      event_type: "merge_request",
      project: { id: row.gitlab_project_id, path: row.repo_name },
      object_attributes: {
        action, iid: row.mr_iid,
        source_branch: row.branch,
        description: mr.description ?? "",
      },
    });
    log(`[sync] binding=${row.id} ${row.ident} MR !${row.mr_iid} 实际为 ${mr.state}，已按 ${action} 事件补对账`);
    fixed++;
  }
  return fixed;
}
