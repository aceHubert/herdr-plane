/** GitLab：主分支探测 / 项目 ID 解析 / MR 交付核对 + PAT 搜 clone URL + MR / Note Webhook 事件处理与主动轮询。 */
import { ACTIVE_STATUSES, dbAll, dbGet, dbRun } from "./db";
import { cleanupBindingTerminals, cleanupBindingWorkspace, hasUnclaimedWorkspace, saveBindingResumeSnapshot } from "./cleanup";
import {
  AUTO_MERGE_DELETE_SOURCE_BRANCH,
  BINDING_RE,
  GITLAB_GROUP,
  GITLAB_MERGE_TOKEN,
  GITLAB_TOKEN,
  GITLAB_URL,
  REVIEW_TRIGGER_KEYWORD,
  WORKER_IDLE_TIMEOUT_SECONDS,
} from "./config";
import { log } from "./log";
import { notifyBinding } from "./mr-notify";
import { closePlaneWorkItem } from "./plane";
import {
  bindingArtifactDir,
  ensureAutoReviewReady,
  ensureLoopStateForBinding,
  markAutoReviewAborted,
  markIdleRecycled,
  openIdleWindow,
  readLoopState,
} from "./review_protocol";
import { sh } from "./sh";
import { wakeNow } from "./wake";

/** 探测仓库默认主分支：
 * 1. git symbolic-ref --short refs/remotes/origin/HEAD -> 去 origin/
 * 2. git ls-remote --heads origin master -> master
 * 3. git ls-remote --heads origin main -> main
 * 4. 当前分支上溯第一个远端分支
 * 5. 都失败返回 null
 */
export function detectTrunk(repoDir: string): string | null {
  const sym = sh(["git", "-C", repoDir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], 10000);
  if (sym.code === 0) {
    const ref = sym.stdout.trim();
    if (ref) return ref.replace(/^origin\//, "");
  }

  for (const cand of ["master", "main"]) {
    const ls = sh(["git", "-C", repoDir, "ls-remote", "--heads", "origin", cand], 15000);
    if (ls.code === 0 && ls.stdout.trim()) return cand;
  }

  const upstream = sh(["git", "-C", repoDir, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], 10000);
  if (upstream.code === 0) {
    const ref = upstream.stdout.trim();
    if (ref.startsWith("origin/") && ref !== "origin/HEAD") return ref.slice("origin/".length);
  }

  const deco = sh(
    ["git", "-C", repoDir, "log", "--decorate=short", "--simplify-by-decoration", "--format=%D", "-n", "20"],
    10000,
  );
  if (deco.code === 0) {
    for (const line of deco.stdout.split("\n")) {
      for (const part of line.split(",")) {
        const ref = part.trim().replace(/^HEAD ->\s*/, "");
        if (ref.startsWith("origin/") && ref !== "origin/HEAD") {
          return ref.slice("origin/".length);
        }
      }
    }
  }
  return null;
}

/** 从 git remote URL 提取 GitLab path_with_namespace（如 group/sub/repo）。 */
export function parseGitlabPathFromRemote(remoteUrl: string): string | null {
  const url = remoteUrl.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  if (!url) return null;
  if (/^https?:\/\//i.test(url) || /^ssh:\/\//i.test(url)) {
    try {
      const p = new URL(url).pathname.replace(/^\/+/, "");
      return p || null;
    } catch {
      return null;
    }
  }
  const m = url.match(/^[^@]+@[^:]+:(.+)$/);
  return m ? m[1].replace(/^\/+/, "") : null;
}

/** 通过本地 origin remote URL 或仓库名查询 GitLab Project ID。 */
export async function resolveGitlabProjectId(repoDir: string, repoName: string): Promise<number | null> {
  if (!GITLAB_URL || !GITLAB_TOKEN) return null;
  const r = sh(["git", "-C", repoDir, "remote", "get-url", "origin"], 10000);
  const pathWithNs = r.code === 0 ? parseGitlabPathFromRemote(r.stdout) : null;
  if (pathWithNs) {
    try {
      const res = await fetch(`${GITLAB_URL}/api/v4/projects/${encodeURIComponent(pathWithNs)}`, {
        headers: { "PRIVATE-TOKEN": GITLAB_TOKEN },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = (await res.json()) as any;
        if (typeof data?.id === "number") return data.id;
      }
    } catch (e) {
      log(`[warn] GitLab 项目精准查询失败 ${pathWithNs}: ${e}`);
    }
  }
  try {
    const qs = new URLSearchParams({ search: repoName, per_page: "20", simple: "true" });
    const res = await fetch(`${GITLAB_URL}/api/v4/projects?${qs}`, {
      headers: { "PRIVATE-TOKEN": GITLAB_TOKEN },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    for (const proj of (await res.json()) as any[]) {
      if (proj?.path === repoName || proj?.name === repoName) {
        if (typeof proj.id === "number") return proj.id;
      }
    }
  } catch (e) {
    log(`[warn] GitLab 项目搜索失败 ${repoName}: ${e}`);
  }
  return null;
}

export type CreateMrResult =
  | { ok: true; iid: number; webUrl: string; projectId: number }
  | { ok: false; status: number; error: string };

export type DeliveredMrCheck =
  | {
      status: "confirmed";
      mr: {
        iid: number;
        webUrl: string;
        projectId: number;
        sha: string;
        state: string;
        description: string;
      };
    }
  | { status: "not_found" }
  | { status: "unreachable"; error: string };

function shaPrefixMatch(expected: string, actual: string): boolean {
  const a = expected.trim().toLowerCase();
  const b = actual.trim().toLowerCase();
  if (!a || !b) return false;
  return a === b || (a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a)));
}

async function resolveProjectIdDetailed(
  repoDir: string,
  repoName: string,
): Promise<{ status: "ok"; id: number } | { status: "not_found" } | { status: "unreachable"; error: string }> {
  if (!GITLAB_URL || !GITLAB_TOKEN) return { status: "unreachable", error: "gitlab_not_configured" };
  const r = repoDir ? sh(["git", "-C", repoDir, "remote", "get-url", "origin"], 10000) : { code: 1, stdout: "", stderr: "" };
  const pathWithNs = r.code === 0 ? parseGitlabPathFromRemote(r.stdout) : null;
  if (pathWithNs) {
    try {
      const res = await fetch(`${GITLAB_URL}/api/v4/projects/${encodeURIComponent(pathWithNs)}`, {
        headers: { "PRIVATE-TOKEN": GITLAB_TOKEN },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = (await res.json()) as any;
        if (typeof data?.id === "number") return { status: "ok", id: data.id };
      } else if (res.status >= 500 || res.status === 429) {
        return { status: "unreachable", error: `HTTP ${res.status}` };
      }
    } catch (e) {
      return { status: "unreachable", error: e instanceof Error ? e.message : String(e) };
    }
  }
  try {
    const qs = new URLSearchParams({ search: repoName, per_page: "20", simple: "true" });
    const res = await fetch(`${GITLAB_URL}/api/v4/projects?${qs}`, {
      headers: { "PRIVATE-TOKEN": GITLAB_TOKEN },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      if (res.status >= 500 || res.status === 429) return { status: "unreachable", error: `HTTP ${res.status}` };
      return { status: "not_found" };
    }
    for (const proj of (await res.json()) as any[]) {
      if (proj?.path === repoName || proj?.name === repoName) {
        if (typeof proj.id === "number") return { status: "ok", id: proj.id };
      }
    }
    return { status: "not_found" };
  } catch (e) {
    return { status: "unreachable", error: e instanceof Error ? e.message : String(e) };
  }
}

/** 核对 GitLab 上是否已交付对应工单绑定、源分支、目标分支及提交 SHA 的 MR。 */
export async function findDeliveredMr(params: {
  projectId?: number | null;
  repoDir: string;
  repoName: string;
  sourceBranch: string;
  targetBranch?: string | null;
  bindingId: number;
  expectedSha?: string | null;
}): Promise<DeliveredMrCheck> {
  if (!GITLAB_URL || !GITLAB_TOKEN) {
    return { status: "unreachable", error: "gitlab_not_configured" };
  }

  let projectId = params.projectId ?? null;
  if (!projectId) {
    const resolved = await resolveProjectIdDetailed(params.repoDir, params.repoName);
    if (resolved.status === "unreachable") return { status: "unreachable", error: resolved.error };
    if (resolved.status === "not_found") return { status: "not_found" };
    projectId = resolved.id;
  }

  try {
    const qs = new URLSearchParams({
      source_branch: params.sourceBranch,
      order_by: "updated_at",
      sort: "desc",
      per_page: "10",
    });
    const res = await fetch(`${GITLAB_URL}/api/v4/projects/${projectId}/merge_requests?${qs}`, {
      headers: { "PRIVATE-TOKEN": GITLAB_TOKEN },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      if (res.status >= 500 || res.status === 429) {
        return { status: "unreachable", error: `HTTP ${res.status}` };
      }
      return { status: "not_found" };
    }

    const list = await res.json();
    if (!Array.isArray(list) || !list.length) return { status: "not_found" };

    const candidates = list.filter((mr: any) => {
      if (!mr || mr.state === "closed") return false;
      if (params.targetBranch && mr.target_branch && mr.target_branch !== params.targetBranch) return false;
      const m = BINDING_RE.exec(String(mr.description ?? ""));
      if (m && Number(m[1]) !== params.bindingId) return false;
      const mrSha = String(mr.sha ?? mr.diff_refs?.head_sha ?? "");
      if (params.expectedSha && mrSha && !shaPrefixMatch(params.expectedSha, mrSha)) return false;
      return true;
    });

    if (!candidates.length) return { status: "not_found" };

    // 优先匹配显式包含 Plane-Binding: <id> 且状态为 opened / merged 的 MR
    const exactBound = candidates.find((mr: any) => {
      const m = BINDING_RE.exec(String(mr.description ?? ""));
      return m && Number(m[1]) === params.bindingId;
    });
    const chosen = exactBound ?? candidates[0];
    return {
      status: "confirmed",
      mr: {
        iid: Number(chosen.iid),
        webUrl: String(chosen.web_url ?? ""),
        projectId: Number(chosen.project_id ?? projectId),
        sha: String(chosen.sha ?? chosen.diff_refs?.head_sha ?? ""),
        state: String(chosen.state ?? ""),
        description: String(chosen.description ?? ""),
      },
    };
  } catch (e) {
    return { status: "unreachable", error: e instanceof Error ? e.message : String(e) };
  }
}

/** 创建 GitLab Merge Request（409 Conflict 时幂等查询已存在的 opened MR）。 */
export async function createMergeRequest(params: {
  projectId: number;
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
}): Promise<CreateMrResult> {
  if (!GITLAB_URL || !GITLAB_TOKEN) {
    return { ok: false, status: 0, error: "GITLAB_URL 或 GITLAB_TOKEN 未配置" };
  }
  const baseUrl = `${GITLAB_URL}/api/v4/projects/${params.projectId}/merge_requests`;
  try {
    const res = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "PRIVATE-TOKEN": GITLAB_TOKEN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source_branch: params.sourceBranch,
        target_branch: params.targetBranch,
        title: params.title,
        description: params.description,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (res.ok) {
      const data = text ? JSON.parse(text) : {};
      return {
        ok: true,
        iid: Number(data.iid),
        webUrl: String(data.web_url ?? ""),
        projectId: Number(data.project_id ?? params.projectId),
      };
    }
    if (res.status === 409) {
      const qs = new URLSearchParams({
        state: "opened",
        source_branch: params.sourceBranch,
        target_branch: params.targetBranch,
      });
      const existingRes = await fetch(`${baseUrl}?${qs}`, {
        headers: { "PRIVATE-TOKEN": GITLAB_TOKEN },
        signal: AbortSignal.timeout(8000),
      });
      if (existingRes.ok) {
        const list = await existingRes.json();
        if (Array.isArray(list) && list.length > 0) {
          const mr = list[0];
          return {
            ok: true,
            iid: Number(mr.iid),
            webUrl: String(mr.web_url ?? ""),
            projectId: Number(mr.project_id ?? params.projectId),
          };
        }
      }
    }
    return { ok: false, status: res.status, error: text.slice(0, 300) };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function findGitlabCloneUrl(repoName: string): Promise<string | null> {
  const host = GITLAB_URL ? new URL(GITLAB_URL).hostname : null;
  if (GITLAB_GROUP && host) return `git@${host}:${GITLAB_GROUP}/${repoName}.git`;
  if (!GITLAB_URL || !GITLAB_TOKEN) return null;
  try {
    const qs = new URLSearchParams({ search: repoName, per_page: "20", simple: "true" });
    const res = await fetch(`${GITLAB_URL}/api/v4/projects?${qs}`, {
      headers: { "PRIVATE-TOKEN": GITLAB_TOKEN },
      signal: AbortSignal.timeout(8000),
    });
    for (const proj of (await res.json()) as any[]) {
      if (proj?.path === repoName || proj?.name === repoName) {
        return proj.ssh_url_to_repo ?? proj.http_url_to_repo ?? null;
      }
    }
  } catch (e) {
    log(`[warn] GitLab 项目搜索失败 ${repoName}: ${e}`);
  }
  return null;
}

/** 审核角色 Token：优先 GITLAB_MERGE_TOKEN；单角色部署未配置时回退 GITLAB_TOKEN。 */
export function resolveMergeGitlabToken(): string {
  return GITLAB_MERGE_TOKEN || GITLAB_TOKEN;
}

/** 通用只读轮询 Token：优先开发角色 GITLAB_TOKEN（覆盖全部项目），留空再回退 GITLAB_MERGE_TOKEN。 */
export function resolveReadGitlabToken(): string {
  return GITLAB_TOKEN || GITLAB_MERGE_TOKEN;
}

export type MergeRequestReviewSnapshot = {
  iid: number;
  projectId: number;
  sourceProjectId?: number;
  state: string;
  sha: string;
  draft: boolean;
  workInProgress: boolean;
  hasConflicts: boolean;
  sourceBranch: string;
  targetBranch: string;
  webUrl: string;
  mergeStatus: string;
  detailedMergeStatus: string;
  headPipeline: { status: string; sha?: string } | null;
};

export type MergeReviewCiGate = "none" | "pass" | "wait" | "fail";

/** GitLab 在异步计算期间也会返回 has_conflicts=false，只有明确可合并才放行。 */
export function mergeReadiness(
  mr: Pick<MergeRequestReviewSnapshot, "detailedMergeStatus" | "mergeStatus"> & { hasConflicts?: boolean },
): "ready" | "conflict" | "wait" | "blocked" {
  const detail = mr.detailedMergeStatus;
  if (mr.hasConflicts || detail === "conflict") return "conflict";
  if (detail === "mergeable") return "ready";
  if (detail) {
    if (["checking", "preparing", "unchecked", "approvals_syncing", "ci_still_running", "draft_status",
      "merge_time", "merge_request_blocked", "security_policy_pipeline_check"].includes(detail)) return "wait";
    return "blocked";
  }
  if (mr.mergeStatus === "can_be_merged") return "ready";
  if (mr.mergeStatus === "cannot_be_merged") return "blocked";
  return "wait";
}

const CI_RUNNING_STATUSES = new Set([
  "created",
  "waiting_for_resource",
  "preparing",
  "pending",
  "running",
  "scheduled",
]);

/** 统一 CI 门禁：success/无 CI/可合并 skipped/manual 放行，运行态等待，失败或需 CI 拦截。 */
export function evaluateMergeReviewCiGate(
  mr: Pick<MergeRequestReviewSnapshot, "headPipeline" | "mergeStatus" | "detailedMergeStatus"> & { sha?: string },
): MergeReviewCiGate {
  if (!mr.headPipeline) return "none";
  if (mr.headPipeline.sha && mr.headPipeline.sha !== mr.sha) return "wait";
  const status = mr.headPipeline.status;
  if (status === "success") return "pass";
  if (CI_RUNNING_STATUSES.has(status)) return "wait";
  if (status === "failed" || status === "canceled") return "fail";
  if (status === "skipped" || status === "manual") {
    if (!mr.detailedMergeStatus && !mr.mergeStatus) return "fail";
    const readiness = mergeReadiness(mr);
    if (readiness === "wait") return "wait";
    if (readiness === "ready") return "pass";
    return "fail";
  }
  return "wait";
}

export type MergeRequestReviewResult =
  | { ok: true; mr: MergeRequestReviewSnapshot }
  | { ok: false; status: number; error: string };

function tokenReady(explicitToken?: string): { ok: true; token: string } | { ok: false; status: number; error: string } {
  const token = explicitToken ?? resolveMergeGitlabToken();
  if (!GITLAB_URL || !token) {
    return { ok: false, status: 0, error: "GITLAB_URL 或 GITLAB_MERGE_TOKEN/GITLAB_TOKEN 未配置" };
  }
  return { ok: true, token };
}

function mergeTokenReady(): { ok: true; token: string } | { ok: false; status: number; error: string } {
  return tokenReady();
}

/** 查询 MR 实时详情（含 head_pipeline，保留 null 以区分无 CI）；可传入自定义 token。 */
export async function getMergeRequestReviewState(params: {
  projectId: number;
  mrIid: number;
  token?: string;
}): Promise<MergeRequestReviewResult> {
  const ready = tokenReady(params.token);
  if (!ready.ok) return ready;
  try {
    const res = await fetch(
      `${GITLAB_URL}/api/v4/projects/${params.projectId}/merge_requests/${params.mrIid}`,
      {
        headers: { "PRIVATE-TOKEN": ready.token },
        signal: AbortSignal.timeout(8000),
      },
    );
    const text = await res.text();
    if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 300) };
    const data = text ? JSON.parse(text) : {};
    const pipeline = data?.head_pipeline;
    return {
      ok: true,
      mr: {
        iid: Number(data?.iid ?? params.mrIid),
        projectId: Number(data?.project_id ?? params.projectId),
        ...(data?.source_project_id != null ? { sourceProjectId: Number(data.source_project_id) } : {}),
        state: String(data?.state ?? ""),
        sha: String(data?.sha ?? data?.diff_refs?.head_sha ?? ""),
        draft: Boolean(data?.draft ?? data?.work_in_progress),
        workInProgress: Boolean(data?.work_in_progress),
        hasConflicts: Boolean(data?.has_conflicts),
        sourceBranch: String(data?.source_branch ?? ""),
        targetBranch: String(data?.target_branch ?? ""),
        webUrl: String(data?.web_url ?? ""),
        mergeStatus: String(data?.merge_status ?? ""),
        detailedMergeStatus: String(data?.detailed_merge_status ?? ""),
        headPipeline: pipeline && typeof pipeline === "object"
          ? { status: String(pipeline.status ?? ""), ...(pipeline.sha ? { sha: String(pipeline.sha) } : {}) }
          : null,
      },
    };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

export type MergeRequestHumanNote = {
  author: string;
  body: string;
  createdAt: number;
};

export type MergeRequestHumanActivityResult =
  | {
      ok: true;
      hasHumanNote: boolean;
      hasUnresolvedDiscussion: boolean;
      humanNotes: MergeRequestHumanNote[];
      unresolvedDiscussionCount: number;
    }
  | { ok: false; status: number; error: string };

function isAgentOrSystemNote(note: any): boolean {
  if (!note || note.system) return true;
  return String(note.body ?? "").trim().startsWith("[Agent]");
}

/** 只有完整的独立指令才恢复，空触发词也不能把普通的 resume 当作授权。 */
export const RESUME_COMMENT = `${REVIEW_TRIGGER_KEYWORD.trim() || "@plane"} resume`;

async function fetchGitlabPages(
  path: string,
  token: string,
): Promise<{ ok: true; items: any[] } | { ok: false; status: number; error: string }> {
  const items: any[] = [];
  let page = 1;
  while (page > 0 && page <= 20) {
    const join = path.includes("?") ? "&" : "?";
    try {
      const res = await fetch(`${GITLAB_URL}/api/v4${path}${join}page=${page}`, {
        headers: { "PRIVATE-TOKEN": token },
        signal: AbortSignal.timeout(8000),
      });
      const text = await res.text();
      if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 300) };
      const data = text ? JSON.parse(text) : [];
      if (!Array.isArray(data)) return { ok: false, status: res.status, error: "GitLab 列表响应格式错误" };
      items.push(...data);
      const next = res.headers.get("x-next-page");
      if (next) {
        page = Number(next) || 0;
      } else if (data.length >= 100) {
        page++;
      } else {
        break;
      }
    } catch (e) {
      return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
    }
  }
  return { ok: true, items };
}

export type MergeRequestNotesResult =
  | { ok: true; notes: any[] }
  | { ok: false; status: number; error: string };

/** 分页拉取 MR 全部评论（升序），供无 Webhook 场景主动拉取评论返修使用。 */
export async function listMergeRequestNotes(params: {
  projectId: number;
  mrIid: number;
  token?: string;
}): Promise<MergeRequestNotesResult> {
  const ready = tokenReady(params.token ?? resolveReadGitlabToken());
  if (!ready.ok) return ready;
  const res = await fetchGitlabPages(
    `/projects/${params.projectId}/merge_requests/${params.mrIid}/notes?sort=asc&order_by=created_at&per_page=100`,
    ready.token,
  );
  if (!res.ok) return res;
  return { ok: true, notes: res.items };
}

/** 探测真实人类评论（不要求 @plane）与未解决讨论；[Agent] 与 system note 一律忽略。 */
export async function getMergeRequestHumanActivity(params: {
  projectId: number;
  mrIid: number;
  since?: number;
}): Promise<MergeRequestHumanActivityResult> {
  const ready = mergeTokenReady();
  if (!ready.ok) return ready;
  const base = `/projects/${params.projectId}/merge_requests/${params.mrIid}`;
  const [notesRes, discussionsRes] = await Promise.all([
    fetchGitlabPages(`${base}/notes?sort=asc&order_by=created_at&per_page=100`, ready.token),
    fetchGitlabPages(`${base}/discussions?per_page=100`, ready.token),
  ]);
  if (!notesRes.ok) return notesRes;
  if (!discussionsRes.ok) return discussionsRes;

  const since = params.since ?? 0;
  const humanNotes: MergeRequestHumanNote[] = [];
  for (const note of notesRes.items) {
    if (isAgentOrSystemNote(note) || String(note.body ?? "").trim() === RESUME_COMMENT) continue;
    const createdAt = Date.parse(String(note?.created_at ?? "")) / 1000;
    if (since > 0 && (!Number.isFinite(createdAt) || createdAt < since)) continue;
    humanNotes.push({
      author: String(note?.author?.username ?? note?.author?.name ?? ""),
      body: String(note?.body ?? ""),
      createdAt: Number.isFinite(createdAt) ? createdAt : 0,
    });
  }

  let unresolvedDiscussionCount = 0;
  for (const discussion of discussionsRes.items) {
    const notes = Array.isArray(discussion?.notes) ? discussion.notes : [];
    const hasHuman = notes.some((note: any) => !isAgentOrSystemNote(note));
    if (!hasHuman) continue;
    const unresolved = notes.some((note: any) =>
      !isAgentOrSystemNote(note) && note?.resolvable === true && note?.resolved !== true);
    if (unresolved) unresolvedDiscussionCount++;
  }

  return {
    ok: true,
    hasHumanNote: humanNotes.length > 0,
    hasUnresolvedDiscussion: unresolvedDiscussionCount > 0,
    humanNotes,
    unresolvedDiscussionCount,
  };
}

export type MergeReviewNoteResult =
  | { ok: true; noteId: number }
  | { ok: false; status: number; error: string };

/** 以给定 Token 在 MR 下发表一条评论。 */
async function postMergeRequestNote(params: {
  projectId: number;
  mrIid: number;
  body: string;
  token: string;
}): Promise<MergeReviewNoteResult> {
  try {
    const res = await fetch(
      `${GITLAB_URL}/api/v4/projects/${params.projectId}/merge_requests/${params.mrIid}/notes`,
      {
        method: "POST",
        headers: {
          "PRIVATE-TOKEN": params.token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ body: params.body }),
        signal: AbortSignal.timeout(15000),
      },
    );
    const text = await res.text();
    if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 300) };
    const data = text ? JSON.parse(text) : {};
    return { ok: true, noteId: Number(data?.id ?? 0) };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 发表带审计前缀的独立审核评论。 */
export async function createMergeReviewNote(params: {
  projectId: number;
  mrIid: number;
  body: string;
}): Promise<MergeReviewNoteResult> {
  const ready = mergeTokenReady();
  if (!ready.ok) return ready;
  return postMergeRequestNote({ ...params, token: ready.token });
}

/** 开发 Agent 的 MR 回复出口：用开发角色 GITLAB_TOKEN（留空回退审核 Token）发表评论，正文强制以 [Agent] 开头，
 * 以免 Agent 自行读取 Token，也保证回复不会被评论返修当作人工意见再次触发。 */
export async function createMergeRequestReply(params: {
  projectId: number;
  mrIid: number;
  body: string;
}): Promise<MergeReviewNoteResult> {
  const ready = tokenReady(GITLAB_TOKEN || GITLAB_MERGE_TOKEN);
  if (!ready.ok) return ready;
  const text = String(params.body ?? "").trim();
  return postMergeRequestNote({
    projectId: params.projectId,
    mrIid: params.mrIid,
    body: text.startsWith("[Agent]") ? text : `[Agent] ${text}`,
    token: ready.token,
  });
}

export type MergeRequestMergeResult =
  | { ok: true; state: string; merged: boolean; mergeCommitSha: string }
  | { ok: false; status: number; error: string };

/** 带 head sha 的原子合并；sha 不一致时 GitLab 会拒绝，避免合并审核期间的新推送。 */
export async function mergeMergeRequest(params: {
  projectId: number;
  mrIid: number;
  sha: string;
  shouldRemoveSourceBranch?: boolean;
}): Promise<MergeRequestMergeResult> {
  const ready = mergeTokenReady();
  if (!ready.ok) return ready;
  try {
    const res = await fetch(
      `${GITLAB_URL}/api/v4/projects/${params.projectId}/merge_requests/${params.mrIid}/merge`,
      {
        method: "PUT",
        headers: {
          "PRIVATE-TOKEN": ready.token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sha: params.sha,
          should_remove_source_branch: params.shouldRemoveSourceBranch ?? AUTO_MERGE_DELETE_SOURCE_BRANCH,
        }),
        signal: AbortSignal.timeout(15000),
      },
    );
    const text = await res.text();
    if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 300) };
    const data = text ? JSON.parse(text) : {};
    return {
      ok: true,
      state: String(data?.state ?? ""),
      merged: data?.state === "merged" || Boolean(data?.merged_at),
      mergeCommitSha: String(data?.merge_commit_sha ?? data?.squash_commit_sha ?? ""),
    };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function handleGitlabMrEvent(body: any): Promise<void> {
  const attrs = body?.object_attributes ?? {};
  const action = attrs.action;
  const glProjId = body?.project?.id;
  const repoName = body?.project?.path ?? body?.project?.path_with_namespace?.split("/").pop() ?? body?.project?.name ?? "";  // Jihu payload 无 path 字段
  const mrIid = attrs.iid;
  const branch = attrs.source_branch ?? "";
  const desc = attrs.description ?? "";

  const mrUrl = String(attrs.url ?? "");
  const mrHeadSha = String(attrs.last_commit?.id ?? "");

  // 阶段 1：MR 创建/更新时按 Plane-Binding 行绑定（同步只读参考 state.json 中的 needs_human 与待交付 SHA）
  if (["open", "reopen", "update"].includes(action)) {
    const m = BINDING_RE.exec(desc);
    let targetRow = m
      ? dbGet("SELECT * FROM work_bindings WHERE id = ? AND status NOT IN ('merged', 'closed')", Number(m[1]))
      : null;
    if (!targetRow && branch) {
      targetRow = dbGet(
        "SELECT * FROM work_bindings WHERE repo_name = ? AND branch = ? AND mr_iid IS NULL AND status NOT IN ('merged', 'closed')",
        repoName, branch,
      );
    }
    // 同名分支的 MR 不能接管尚未成功准备工作树的绑定。
    if (!targetRow || hasUnclaimedWorkspace(targetRow)) return;

    const dir = bindingArtifactDir(targetRow.id);
    const loopState = readLoopState(dir);
    const isMrFixing = Boolean(
      targetRow.mr_iid != null && (
        targetRow.status === "working" ||
        loopState?.mr_fix?.status === "in_progress" ||
        loopState?.mr_fix?.status === "prepared"
      ),
    );
    if (isMrFixing) {
      dbRun(
        "UPDATE work_bindings SET gitlab_project_id = COALESCE(gitlab_project_id, ?), mr_iid = COALESCE(mr_iid, ?), "
        + "mr_url = COALESCE(NULLIF(mr_url, ''), ?) WHERE id = ? AND status NOT IN ('merged', 'closed')",
        glProjId, mrIid, mrUrl, targetRow.id,
      );
      log(`[gitlab] binding=${targetRow.id} 处于 MR 返修中，${action} 事件仅同步元数据，不切回 mr_open 或清理 reviewer`);
      return;
    }
    // 同一 MR 重投时只同步元数据，避免用首次交付结论覆盖后续人工恢复。
    if (targetRow.mr_iid != null && targetRow.status === "mr_open") {
      if (targetRow.mr_iid !== mrIid || (targetRow.gitlab_project_id && targetRow.gitlab_project_id !== glProjId)) return;
      dbRun(
        "UPDATE work_bindings SET gitlab_project_id = COALESCE(gitlab_project_id, ?), "
        + "mr_url = COALESCE(NULLIF(mr_url, ''), ?) WHERE id = ? AND status NOT IN ('merged', 'closed')",
        glProjId, mrUrl, targetRow.id,
      );
      return;
    }

    if (loopState?.delivery?.sha && mrHeadSha && !shaPrefixMatch(loopState.delivery.sha, mrHeadSha)) {
      log(`[warn] binding=${targetRow.id} MR !${mrIid} head SHA(${mrHeadSha}) 与待交付 SHA(${loopState.delivery.sha}) 不一致，暂不自动绑定`);
      return;
    }
    const needsHuman = loopState?.delivery?.needs_human ? 1 : Number(targetRow.needs_human ?? 0);
    dbRun(
      "UPDATE work_bindings SET gitlab_project_id = ?, mr_iid = ?, "
      + "mr_url = COALESCE(NULLIF(mr_url, ''), ?), needs_human = ?, status = 'mr_open', fail_reason = '' "
      + "WHERE id = ? AND status NOT IN ('merged', 'closed')",
      glProjId, mrIid, mrUrl, needsHuman, targetRow.id,
    );
    const fresh = dbGet("SELECT * FROM work_bindings WHERE id = ?", targetRow.id);
    if (fresh && fresh.status === "mr_open") {
      notifyBinding(fresh, "delivered", { key: fresh.mr_iid });
      ensureLoopStateForBinding(dir, fresh);
      const now = Date.now() / 1000;
      ensureAutoReviewReady(dir, { sha: mrHeadSha || loopState?.delivery?.sha || "", now });
      if (WORKER_IDLE_TIMEOUT_SECONDS <= 0) {
        saveBindingResumeSnapshot(fresh, { reason: "immediate_recycle", recycledAt: now });
        const rmRes = cleanupBindingTerminals(fresh);
        if (rmRes.ok) {
          markIdleRecycled(dir, { reason: "immediate_recycle", now });
        } else {
          openIdleWindow(dir, {
            timeoutSec: 0,
            workerTerminalId: loopState?.worker_terminal_id || fresh.hc_session,
            now,
            preserveExisting: false,
          });
        }
      } else {
        saveBindingResumeSnapshot(fresh);
        openIdleWindow(dir, {
          timeoutSec: WORKER_IDLE_TIMEOUT_SECONDS,
          workerTerminalId: loopState?.worker_terminal_id || fresh.hc_session,
          now,
          preserveExisting: true,
        });
      }
    }
    wakeNow();
    return;
  }

  if (action !== "merge" && action !== "close") return;
  // 允许交付与合并事件乱序，但已知项目或 MR 编号不符时不能按同名分支回收。
  const row = dbGet("SELECT * FROM work_bindings WHERE gitlab_project_id = ? AND mr_iid = ?", glProjId, mrIid)
    ?? dbGet("SELECT * FROM work_bindings WHERE repo_name = ? AND branch = ? AND status NOT IN ('merged', 'closed') "
      + "AND (gitlab_project_id IS NULL OR gitlab_project_id = ?) AND (mr_iid IS NULL OR mr_iid = ?) ORDER BY id DESC LIMIT 1",
      repoName, branch, glProjId, mrIid);
  if (!row || hasUnclaimedWorkspace(row) || row.status === "merged" || row.status === "closed") return;
  const dir = bindingArtifactDir(row.id);
  const now = Date.now() / 1000;
  const status = action === "merge" ? "merged" : "closed";
  const reason = action === "merge" ? "mr_merged" : "mr_closed";
  markAutoReviewAborted(dir, { reason, now });
  saveBindingResumeSnapshot(row, { reason, recycledAt: null });
  // 先持久化终态，再回收资源。重复事件可命中原绑定，清理中断时巡检能补做。
  dbRun("UPDATE work_bindings SET status = ?, gitlab_project_id = ?, mr_iid = ? WHERE id = ?", status, glProjId, mrIid, row.id);
  const rmRes = cleanupBindingTerminals(row);
  const cleanedOk = cleanupBindingWorkspace({ ...row, status });
  if (rmRes.ok) {
    markIdleRecycled(dir, { reason, now });
    saveBindingResumeSnapshot(row, { reason, recycledAt: now });
  }

  // 直接关闭 MR 时保留 Plane 工单。
  if (action === "close") {
    dbRun("UPDATE review_notes SET handled = 1 WHERE binding_id = ?", row.id);
    log(`[closed] binding=${row.id} MR 已关闭，会话回收=${rmRes.ok}，工作树回收=${cleanedOk}`);
    notifyBinding(dbGet("SELECT * FROM work_bindings WHERE id = ?", row.id), "closed", { key: row.mr_iid ?? mrIid });
    wakeNow();
    return;
  }

  // MR 合并后，全部绑定终结才关 Plane 单。
  if (action === "merge") {
    const activeCnt = dbGet(
      `SELECT COUNT(*) AS c FROM work_bindings WHERE work_item_id = ? AND status IN (${ACTIVE_STATUSES.map(() => "?").join(",")})`,
      row.work_item_id, ...ACTIVE_STATUSES).c;
    const mergedCnt = dbGet(
      "SELECT COUNT(*) AS c FROM work_bindings WHERE work_item_id = ? AND status = 'merged'",
      row.work_item_id).c;
    const needsHumanCnt = dbGet(
      "SELECT COUNT(*) AS c FROM work_bindings WHERE work_item_id = ? AND needs_human = 1",
      row.work_item_id).c;
    log(`[merged] binding=${row.id} 会话回收=${rmRes.ok} 工作树回收=${cleanedOk}，活跃=${activeCnt} 已合=${mergedCnt} 人工=${needsHumanCnt}`);
    let planeClosed = false;
    if (activeCnt === 0 && mergedCnt >= 1 && needsHumanCnt === 0) {
      planeClosed = await closePlaneWorkItem(row.plane_workspace, row.plane_project_id, row.work_item_id, row.ident);
    } else if (needsHumanCnt > 0) {
      log(`[merged] binding=${row.id} 存在 needs_human=1 标记，按约定不自动关闭 Plane 工单`);
    }
    notifyBinding(dbGet("SELECT * FROM work_bindings WHERE id = ?", row.id), "merged", { key: row.mr_iid ?? mrIid, planeClosed });
    wakeNow();
  }
}

function normalizeNoteId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** 统一评论过滤与幂等入库（Webhook 与主动轮询共用）：真正写入新行时唤醒调度循环并返回 true。 */
export function recordReviewNote(params: {
  bindingId: number;
  author: string;
  fileLoc: string;
  noteText: string;
  noteUrl: string;
  gitlabNoteId?: number | null;
  createdAt?: number;
  bot?: boolean;
  edited?: boolean;
  source?: "webhook" | "poll";
}): boolean {
  const noteText = String(params.noteText ?? "").trim();
  if (!noteText || noteText.startsWith("[Agent]") || params.bot) return false;
  const resume = noteText === RESUME_COMMENT;
  if (!resume && REVIEW_TRIGGER_KEYWORD && !noteText.includes(REVIEW_TRIGGER_KEYWORD)) return false;

  const author = String(params.author ?? "");
  const fileLoc = String(params.fileLoc ?? "");
  const noteUrl = String(params.noteUrl ?? "");
  const noteId = normalizeNoteId(params.gitlabNoteId);
  const createdAt = params.createdAt ?? (Date.now() / 1000);
  if (resume && (!author.trim() || params.edited || !noteId || !Number.isFinite(params.createdAt))) return false;

  if (noteId !== null) {
    if (dbGet("SELECT 1 FROM review_notes WHERE gitlab_note_id = ? LIMIT 1", noteId)) {
      return false;
    }
    // 兼容升级前无 gitlab_note_id 的历史记录：按同绑定+作者+正文匹配回填 ID，避免首次开启轮询重复触发返修。
    const legacy = dbGet(
      "SELECT id FROM review_notes WHERE binding_id = ? AND gitlab_note_id IS NULL AND author = ? AND note = ? LIMIT 1",
      params.bindingId, author, noteText,
    );
    if (legacy) {
      dbRun("UPDATE review_notes SET gitlab_note_id = ? WHERE id = ?", noteId, legacy.id);
      return false;
    }
  }

  // 忙碌期间收到的指令只登记去重，不能在下一轮失败后自动解锁。
  let handled = 0;
  if (resume) {
    const row = dbGet("SELECT status, needs_human FROM work_bindings WHERE id = ?", params.bindingId);
    const review = readLoopState(bindingArtifactDir(params.bindingId))?.auto_review;
    if (row?.status !== "mr_open" || review?.status === "running"
      || (!row.needs_human && review?.status !== "aborted" && review?.status !== "needs_human")) handled = 1;
  }
  const res = dbRun(
    "INSERT OR IGNORE INTO review_notes (binding_id, author, file_loc, note, note_url, created_at, gitlab_note_id, handled) "
    + "VALUES (?,?,?,?,?,?,?,?)",
    params.bindingId, author, fileLoc, noteText, noteUrl, createdAt, noteId, handled,
  );
  if (Number(res?.changes ?? 0) === 0) return false;
  log(`[review${params.source === "poll" ? "-poll" : ""}] binding=${params.bindingId} 收到 @${author} 评论（${fileLoc || "MR 全局"}）`);
  wakeNow();
  return true;
}

export async function handleGitlabNoteEvent(body: any): Promise<void> {
  const attrs = body?.object_attributes ?? {};
  if (attrs.noteable_type !== "MergeRequest" || attrs.system) return;

  const glProjId = body?.project?.id;
  const mrIid = body?.merge_request?.iid;
  if (!glProjId || !mrIid) return;
  const row = dbGet(
    "SELECT id FROM work_bindings WHERE gitlab_project_id = ? AND mr_iid = ? "
    + "AND (status = 'mr_open' OR (status = 'working' AND mr_iid IS NOT NULL))",
    glProjId, mrIid);
  if (!row) return;

  const pos = attrs.position ?? {};
  const filePath = pos.new_path ?? pos.old_path ?? "";
  const lineNum = pos.new_line ?? pos.old_line ?? "";
  const fileLoc = filePath ? `${filePath}:${lineNum}` : "";
  recordReviewNote({
    bindingId: row.id,
    author: body?.user?.username ?? "",
    fileLoc,
    noteText: String(attrs.note ?? ""),
    noteUrl: String(attrs.url ?? ""),
    gitlabNoteId: normalizeNoteId(attrs.id),
    bot: Boolean(body?.user?.bot || attrs.author?.bot),
    edited: Boolean(attrs.action && attrs.action !== "create"),
    createdAt: attrs.created_at ? Date.parse(attrs.created_at) / 1000 || undefined : undefined,
    source: "webhook",
  });
}

export type GitlabPollSummary = {
  checked: number;
  terminal: number;
  newNotes: number;
};

export type GitlabPollOpts = {
  getMrFn?: typeof getMergeRequestReviewState;
  listNotesFn?: typeof listMergeRequestNotes;
  handleMrEventFn?: typeof handleGitlabMrEvent;
  token?: string;
  now?: number;
};

/** 主动拉取本地带 mr_iid 的活跃绑定：覆盖 MR 合并/关闭收口与 @plane 评论返修，无活跃 MR 时 0 请求。 */
export async function pollGitlabActiveMrs(opts: GitlabPollOpts = {}): Promise<GitlabPollSummary> {
  const rows = dbAll(
    "SELECT * FROM work_bindings WHERE status IN ('mr_open', 'working') "
    + "AND gitlab_project_id IS NOT NULL AND mr_iid IS NOT NULL ORDER BY id ASC",
  );
  if (!rows.length) return { checked: 0, terminal: 0, newNotes: 0 };

  const token = opts.token ?? resolveReadGitlabToken();
  const getMr = opts.getMrFn ?? getMergeRequestReviewState;
  const listNotes = opts.listNotesFn ?? listMergeRequestNotes;
  const handleMrEvent = opts.handleMrEventFn ?? handleGitlabMrEvent;
  if (!opts.getMrFn && (!GITLAB_URL || !token)) {
    return { checked: 0, terminal: 0, newNotes: 0 };
  }

  const now = opts.now ?? (Date.now() / 1000);
  let checked = 0;
  let terminal = 0;
  let newNotes = 0;

  for (const row of rows) {
    checked++;
    const projectId = Number(row.gitlab_project_id);
    const mrIid = Number(row.mr_iid);
    const live = await getMr({ projectId, mrIid, token });
    if (!live.ok) {
      log(`[gitlab-poll] binding=${row.id} MR !${mrIid} 状态暂不可查（${live.error}），下轮重试`);
      continue;
    }

    if (live.mr.state === "merged" || live.mr.state === "closed") {
      const action = live.mr.state === "merged" ? "merge" : "close";
      await handleMrEvent({
        project: { id: projectId, path: row.repo_name },
        object_attributes: {
          action,
          iid: mrIid,
          source_branch: row.branch,
          url: row.mr_url || live.mr.webUrl,
          description: `Plane-Binding: ${row.id}`,
        },
      });
      terminal++;
      log(`[gitlab-poll] binding=${row.id} 轮询发现 MR !${mrIid} 已 ${live.mr.state}，已触发收口`);
      continue;
    }

    if (live.mr.state !== "opened") continue;
    const notesRes = await listNotes({ projectId, mrIid, token });
    if (!notesRes.ok) {
      log(`[gitlab-poll] binding=${row.id} MR !${mrIid} 评论暂不可查（${notesRes.error}），下轮重试`);
      continue;
    }

    const minCreatedAt = Number(row.created_at ?? 0) - 60;
    const baseMrUrl = String(row.mr_url || live.mr.webUrl || "");
    for (const note of notesRes.notes) {
      if (!note || note.system) continue;
      const parsedAt = Date.parse(String(note.created_at ?? "")) / 1000;
      if (Number.isFinite(parsedAt) && minCreatedAt > 0 && parsedAt < minCreatedAt) continue;

      const noteId = normalizeNoteId(note.id);
      const pos = note.position ?? {};
      const filePath = pos.new_path ?? pos.old_path ?? "";
      const lineNum = pos.new_line ?? pos.old_line ?? "";
      const fileLoc = filePath ? `${filePath}:${lineNum}` : "";
      const noteUrl = baseMrUrl && noteId ? `${baseMrUrl}#note_${noteId}` : baseMrUrl;
      const inserted = recordReviewNote({
        bindingId: row.id,
        author: String(note.author?.username ?? note.author?.name ?? ""),
        fileLoc,
        noteText: String(note.body ?? ""),
        noteUrl,
        gitlabNoteId: noteId,
        bot: Boolean(note.author?.bot),
        edited: Boolean(note.updated_at && Date.parse(note.updated_at) > Date.parse(note.created_at)),
        createdAt: Number.isFinite(parsedAt) ? parsedAt : (String(note.body ?? "").trim() === RESUME_COMMENT ? undefined : now),
        source: "poll",
      });
      if (inserted) newNotes++;
    }
  }

  return { checked, terminal, newNotes };
}

let gitlabPollBusy = false;

/** 防重入的单轮 GitLab 主动轮询入口，供主进程定时器调用。 */
export async function pollGitlabOnce(): Promise<void> {
  if (gitlabPollBusy) return;
  gitlabPollBusy = true;
  try {
    const res = await pollGitlabActiveMrs();
    if (res.terminal > 0 || res.newNotes > 0) {
      log(`[gitlab-poll] 扫描 ${res.checked} 条活跃 MR：终态收口 ${res.terminal}，新增评论 ${res.newNotes}`);
    }
  } catch (e) {
    log(`[gitlab-poll-error] ${e}`);
  } finally {
    gitlabPollBusy = false;
  }
}
