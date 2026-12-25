/** Plane API 访问层：外部 API v1（X-API-Key）、按项目缓存的项目/标签/状态数据、标签归一化、关单、游标翻页。 */
import { PLANE_URL, WORKSPACES, type WsCfg } from "./config";
import { log } from "./log";

const ck = (wsKey: string, id: string) => `${wsKey}:${id}`;

export class HttpError extends Error {
  constructor(public status: number, msg: string) { super(msg); }
}

export async function planeApi(cfg: WsCfg, apiPath: string, method = "GET", payload?: unknown, timeoutMs = 8000) {
  const res = await fetch(`${PLANE_URL}${apiPath}`, {
    method,
    headers: { "X-API-Key": cfg.apiKey, "Content-Type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, `Plane API ${apiPath} HTTP ${res.status}`);
  return { status: res.status, data: text ? JSON.parse(text) : {} };
}

export function wsApiCfg(wsKey: string): WsCfg | null {
  const cfg = WORKSPACES.get(wsKey);
  return cfg && cfg.apiKey && PLANE_URL ? cfg : null;
}

// ---------------- 按项目缓存的元数据 ----------------
const PROJECT_INFO_CACHE = new Map<string, { name: string; description: string }>();   // "ws:projectId" -> {name, description}
const LABEL_MAP_CACHE = new Map<string, Map<string, string>>(); // "ws:projectId" -> uuid->name
const DONE_STATE_CACHE = new Map<string, string>();    // "ws:projectId" -> completed state uuid
const STATE_GROUP_CACHE = new Map<string, { groups: Map<string, string>; names: Map<string, string> }>();
const MEMBER_MAP_CACHE = new Map<string, Map<string, string>>();  // "ws" -> userId -> displayName

const UUID_RE = /^[0-9a-f-]{32,36}$/i;

/** 按 display_name → first_name + last_name → email 提取成员显示名；兼容嵌套 member 对象。 */
export function formatPlaneMemberName(raw: any): string {
  if (!raw || typeof raw !== "object") return "";
  const u = raw.member && typeof raw.member === "object" ? raw.member : raw;
  const display = String(u.display_name ?? "").trim();
  if (display) return display;
  const full = [String(u.first_name ?? "").trim(), String(u.last_name ?? "").trim()].filter(Boolean).join(" ");
  if (full) return full;
  return String(u.email ?? "").trim();
}

/** 查询并按 workspace 缓存成员 ID -> 显示名映射；优先 workspace members，404 时回退 project members。 */
export async function getPlaneMemberMap(
  wsKey: string,
  projectId = "",
  forceRefresh = false,
): Promise<Map<string, string>> {
  if (!forceRefresh && MEMBER_MAP_CACHE.has(wsKey)) return MEMBER_MAP_CACHE.get(wsKey)!;
  const mapping = new Map<string, string>();
  const cfg = wsApiCfg(wsKey);
  if (!cfg) return mapping;
  const paths = [`/api/v1/workspaces/${cfg.slug}/members/`];
  if (projectId) paths.push(`/api/v1/workspaces/${cfg.slug}/projects/${projectId}/members/`);
  for (const apiPath of paths) {
    try {
      const { data } = await planeApi(cfg, apiPath, "GET", undefined, 3000);
      const rows = Array.isArray(data) ? data : (data?.results ?? []);
      for (const item of rows) {
        const u = item?.member && typeof item.member === "object" ? item.member : item;
        const id = String(u?.id ?? item?.id ?? "").trim();
        const name = formatPlaneMemberName(item);
        if (id && name) mapping.set(id, name);
      }
      MEMBER_MAP_CACHE.set(wsKey, mapping);
      return mapping;
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) continue;
      log(`[warn] 查询 Plane 成员列表失败 ${wsKey}: ${e}`);
      return mapping;
    }
  }
  return mapping;
}

/** 查询工单当前负责人显示名列表（去重保序）；优先 expand=assignees，未展开时回退成员缓存；失败静默返回空数组。 */
export async function getPlaneWorkItemAssignees(
  wsKey: string,
  projectId: string,
  workItemId: string,
): Promise<string[]> {
  if (!wsKey || !projectId || !workItemId) return [];
  const cfg = wsApiCfg(wsKey);
  if (!cfg) return [];
  const base = `/api/v1/workspaces/${cfg.slug}/projects/${projectId}`;
  let data: any = null;
  for (const sub of ["work-items", "issues"]) {
    try {
      const res = await planeApi(cfg, `${base}/${sub}/${workItemId}/?expand=assignees`, "GET", undefined, 3000);
      data = res.data;
      break;
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) continue;
      log(`[warn] 查询 Plane 工单负责人失败 ${workItemId}: ${e}`);
      return [];
    }
  }
  if (!data) return [];

  const rawList = Array.isArray(data.assignees) && data.assignees.length
    ? data.assignees
    : (Array.isArray(data.assignee_details) ? data.assignee_details : []);
  if (!rawList.length) return [];

  const tokens: Array<{ name?: string; id?: string }> = [];
  const unresolvedIds: string[] = [];
  for (const item of rawList) {
    if (item && typeof item === "object") {
      const name = formatPlaneMemberName(item);
      if (name) { tokens.push({ name }); continue; }
      const u = item.member && typeof item.member === "object" ? item.member : item;
      const id = String(u?.id ?? item?.id ?? "").trim();
      if (id) { tokens.push({ id }); unresolvedIds.push(id); }
    } else if (typeof item === "string") {
      const s = item.trim();
      if (!s) continue;
      if (UUID_RE.test(s)) { tokens.push({ id: s }); unresolvedIds.push(s); }
      else tokens.push({ name: s });
    }
  }

  let memberMap: Map<string, string> | null = null;
  if (unresolvedIds.length) {
    memberMap = await getPlaneMemberMap(wsKey, projectId, false);
    if (unresolvedIds.some(id => !memberMap!.has(id))) {
      memberMap = await getPlaneMemberMap(wsKey, projectId, true);
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    const name = t.name ?? (t.id ? memberMap?.get(t.id) ?? "" : "");
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

export async function getPlaneProjectInfo(wsKey: string, projectId: string): Promise<{ name: string; description: string } | null> {
  if (!projectId) return null;
  const key = ck(wsKey, projectId);
  if (PROJECT_INFO_CACHE.has(key)) return PROJECT_INFO_CACHE.get(key)!;
  const cfg = wsApiCfg(wsKey);
  if (!cfg) return null;
  try {
    const { data } = await planeApi(cfg, `/api/v1/workspaces/${cfg.slug}/projects/${projectId}/`);
    const name = String(data?.name ?? "").trim();
    if (name) {
      const info = { name, description: String(data?.description ?? "") };
      PROJECT_INFO_CACHE.set(key, info);
      return info;
    }
  } catch (e) {
    log(`[warn] 查询 Plane 项目信息失败 ${projectId}: ${e}`);
  }
  return null;
}

export async function getPlaneLabelMap(wsKey: string, projectId: string): Promise<Map<string, string>> {
  const key = ck(wsKey, projectId);
  if (LABEL_MAP_CACHE.has(key)) return LABEL_MAP_CACHE.get(key)!;
  const mapping = new Map<string, string>();
  const cfg = wsApiCfg(wsKey);
  if (cfg) {
    try {
      const { data } = await planeApi(cfg, `/api/v1/workspaces/${cfg.slug}/projects/${projectId}/labels/`);
      const labels = Array.isArray(data) ? data : (data?.results ?? []);
      for (const lb of labels) {
        if (lb?.id && lb?.name) mapping.set(lb.id, lb.name);
      }
      LABEL_MAP_CACHE.set(key, mapping);
    } catch (e) {
      log(`[warn] 查询 Plane 标签映射失败 ${projectId}: ${e}`);
    }
  }
  return mapping;
}

/** payload 中 labels 可能是 UUID 数组 / dict 数组 / 名称数组，统一成名称集合。 */
export async function normalizeLabelNames(wsKey: string, projectId: string, rawLabels: any): Promise<Set<string>> {
  const names = new Set<string>();
  const labelMap = projectId ? await getPlaneLabelMap(wsKey, projectId) : new Map<string, string>();
  for (const lb of rawLabels ?? []) {
    if (lb && typeof lb === "object") {
      if (lb.name) names.add(lb.name);
      else if (lb.id && labelMap.has(lb.id)) names.add(labelMap.get(lb.id)!);
    } else if (typeof lb === "string") {
      if (labelMap.has(lb)) names.add(labelMap.get(lb)!);
      else if (!/^[0-9a-f-]{32,36}$/.test(lb)) names.add(lb); // 非 UUID 则当名称
    }
  }
  return names;
}

export async function getPlaneDoneStateId(wsKey: string, projectId: string): Promise<string | null> {
  const key = ck(wsKey, projectId);
  if (DONE_STATE_CACHE.has(key)) return DONE_STATE_CACHE.get(key)!;
  const cfg = wsApiCfg(wsKey);
  if (!cfg) return null;
  try {
    const { data } = await planeApi(cfg, `/api/v1/workspaces/${cfg.slug}/projects/${projectId}/states/`);
    const states = Array.isArray(data) ? data : (data?.results ?? []);
    for (const st of states) {
      if (st?.group === "completed" && st?.id) {
        DONE_STATE_CACHE.set(key, st.id);
        return st.id;
      }
    }
  } catch (e) {
    log(`[warn] 查询 Plane completed 状态失败 ${projectId}: ${e}`);
  }
  return null;

}

/** project states 的 id -> group 映射（按项目缓存，与 getPlaneDoneStateId 同源接口） */
export async function planeStateGroupMap(wsKey: string, projectId: string): Promise<Map<string, string> | null> {
  const key = ck(wsKey, projectId);
  const cached = STATE_GROUP_CACHE.get(key);
  if (cached) return cached.groups;
  const cfg = wsApiCfg(wsKey);
  if (!cfg) return null;
  try {
    const { data } = await planeApi(cfg, `/api/v1/workspaces/${cfg.slug}/projects/${projectId}/states/`);
    const rows = Array.isArray(data) ? data : (data?.results ?? []);
    const groups = new Map<string, string>();
    const names = new Map<string, string>();
    for (const state of rows) {
      if (!state?.id) continue;
      if (state.group) groups.set(state.id, state.group);
      if (state.name) names.set(state.id, state.name);
    }
    STATE_GROUP_CACHE.set(key, { groups, names });
    return groups;
  } catch {
    return null;
  }
}

/** 仅在开始前派发。巡检按项目预取状态表，传入 null 表示查询失败，避免逐单重试。 */
export async function canDispatchPlaneItem(
  wsKey: string,
  projectId: string,
  item: { id?: string; state?: string | { id?: string; name?: string; group?: string } | null; state_id?: string },
  groups?: Map<string, string> | null,
): Promise<boolean> {
  const state = typeof item.state === "string" ? { id: item.state } : item.state;
  const id = state?.id || item.state_id;
  let group = state?.group;
  if (!group && id && projectId) {
    if (groups === undefined) groups = await planeStateGroupMap(wsKey, projectId);
    group = groups?.get(id);
  }
  if (group === "backlog" || group === "unstarted" || group === "triage") return true;
  const name = state?.name || (id && STATE_GROUP_CACHE.get(ck(wsKey, projectId))?.names.get(id)) || id || "unknown";
  log(`[plane-skip] ws=${wsKey} project=${projectId} item=${item.id || "unknown"} state=${name} group=${group || "unknown"}`);
  return false;
}

/** 单条工单的 state group（查不到返回 null） */
export async function planeIssueStateGroup(wsKey: string, projectId: string, issueId: string): Promise<string | null> {
  const cfg = wsApiCfg(wsKey);
  if (!cfg) return null;
  try {
    const { data } = await planeApi(cfg, `/api/v1/workspaces/${cfg.slug}/projects/${projectId}/issues/${issueId}/`);
    const sid = data?.state;
    if (!sid) return null;
    const m = await planeStateGroupMap(wsKey, projectId);
    return m ? (m.get(sid) ?? null) : null;
  } catch {
    return null;
  }
}

/** 所有关联 MR 合并后把 Work Item 置为 completed。新版用 work-items，旧版 CE 回退 issues。返回是否已关闭。 */
export async function closePlaneWorkItem(wsKey: string, projectId: string, workItemId: string, ident: string): Promise<boolean> {
  const cfg = wsApiCfg(wsKey);
  if (!cfg) { log(`[warn] ${ident} 所属 workspace 未配置 API Key，跳过关单`); return false; }
  const doneState = await getPlaneDoneStateId(wsKey, projectId);
  if (!doneState) { log(`[warn] ${ident} 未找到 completed 状态，跳过关单`); return false; }
  const base = `/api/v1/workspaces/${cfg.slug}/projects/${projectId}`;
  for (const sub of ["work-items", "issues"]) {
    try {
      const r = await planeApi(cfg, `${base}/${sub}/${workItemId}/`, "PATCH", { state: doneState });
      log(`[plane] ${ident} 已自动关闭 Work Item（${sub}, HTTP ${r.status}）`);
      return true;
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) continue;
      log(`[warn] ${ident} 关单失败（${sub}）: ${e}`);
      return false;
    }
  }
  return false;
}

/** 在 Plane Work Item 下追加评论（用于贴 MR 链接或说明状态）。 */
export async function commentPlaneWorkItem(
  wsKey: string,
  projectId: string,
  workItemId: string,
  ident: string,
  commentHtml: string,
): Promise<boolean> {
  const cfg = wsApiCfg(wsKey);
  if (!cfg) {
    log(`[warn] ${ident} 所属 workspace 未配置 API Key，跳过写评论`);
    return false;
  }
  const base = `/api/v1/workspaces/${cfg.slug}/projects/${projectId}`;
  for (const sub of ["work-items", "issues"]) {
    try {
      const r = await planeApi(cfg, `${base}/${sub}/${workItemId}/comments/`, "POST", { comment_html: commentHtml });
      log(`[plane] ${ident} 已评论 Work Item（${sub}, HTTP ${r.status}）`);
      return true;
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) continue;
      log(`[warn] ${ident} 写评论失败（${sub}）: ${e}`);
      return false;
    }
  }
  return false;
}

/** 通用游标翻页：拉取外部 API 列表的全部页（防御性上限 20 页）。 */
export async function planeListAll(cfg: WsCfg, base: string, maxPages = 20): Promise<any[]> {
  const out: any[] = [];
  let cursor = "";
  for (let i = 0; i < maxPages; i++) {
    const qs = new URLSearchParams({ per_page: "100" });
    if (cursor) qs.set("cursor", cursor);
    const { data } = await planeApi(cfg, `${base}?${qs}`);
    out.push(...(data?.results ?? []));
    if (!(data?.next_page_results && data?.next_cursor)) break;
    cursor = data.next_cursor;
  }
  return out;
}
