// ---------------- Plane 依赖检查（Blocked by 等上游前置关系） ----------------
// 实测（v1.5.1）：GET /api/v1/workspaces/{slug}/projects/{pid}/work-items/{iid}/relations/
// 返回分桶结构 {blocking[], blocked_by[], duplicate[], relates_to[], start_after[],
//  start_before[], finish_after[], finish_before[]}，桶内是 {project_id, issue_id} 精简对象。
// 上游前置类 = blocked_by / start_after / finish_after（blocking/start_before/finish_before 指向下游，不算）。
import { planeApi, planeIssueStateGroup, wsApiCfg } from "./plane";

const DEP_GATE_KEYS = ["blocked_by", "start_after", "finish_after"] as const;
const REL_CHECK_TTL_MS = 15_000;
const REL_CHECK_CACHE = new Map<string, { until: number; verdict: "ok" | "wait"; label?: string }>();

/**
 * 检查工单是否存在未完结的上游依赖。
 * 返回 null：无依赖或已全部完结（放行）；返回 string：未完结上游的描述（暂缓）；
 * 查询本身失败时抛出，由调用方保守放行并打 [warn]。
 */
export async function unfinishedUpstream(wsKey: string, projectId: string, workItemId: string): Promise<string | null> {
  const cached = REL_CHECK_CACHE.get(workItemId);
  if (cached && cached.until > Date.now()) return cached.verdict === "ok" ? null : (cached.label ?? "上游未完结");
  const cfg = wsApiCfg(wsKey);
  if (!cfg) throw new Error("无 workspace API 配置");
  const { data } = await planeApi(
    cfg, `/api/v1/workspaces/${cfg.slug}/projects/${projectId}/work-items/${workItemId}/relations/`);
  const gates: { project_id: string; issue_id: string }[] = [];
  for (const k of DEP_GATE_KEYS) {
    for (const r of (data?.[k] ?? [])) {
      if (r?.project_id && r?.issue_id) gates.push({ project_id: r.project_id, issue_id: r.issue_id });
    }
  }
  for (const g of gates) {
    const group = await planeIssueStateGroup(wsKey, g.project_id, g.issue_id);
    if (group === null) continue; // 单个上游状态查不到：跳过该上游，继续检查其余（保守但不因数据缺失堵队列）
    if (group !== "completed" && group !== "cancelled") {
      const label = `上游工单 ${g.issue_id.slice(0, 8)}（state=${group}）未完结`;
      REL_CHECK_CACHE.set(workItemId, { until: Date.now() + REL_CHECK_TTL_MS, verdict: "wait", label });
      return label;
    }
  }
  REL_CHECK_CACHE.set(workItemId, { until: Date.now() + REL_CHECK_TTL_MS, verdict: "ok" });
  return null;
}
