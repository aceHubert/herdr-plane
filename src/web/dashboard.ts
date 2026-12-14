/** Web 控制台（只读实时面板）：
 * 页面 src/web/dashboard.html 经 Bun text import 打进 bundle（部署仍是单文件、零外部依赖）；
 * 数据接口：
 *   - GET /api/status      工单状态 + Herdr 会话树 + 并发池 + 排障摘要（服务端分页，默认 50 条/页）
 *   - GET /api/events      SSE（内容变化才推，15s 心跳；分页参数随连接 URL 传递）
 *   - GET /api/log/:id     指定终端日志（优先 hc read，缺失/已清理则自动回退归档日志）
 *   - GET /api/reports/:id 工单 artifacts（state.json + 验收报告全文 + 归档日志）
 * 注意：本模块只读工单级数据与 Herdr/工单目录，不读写 SQLite 逐轮验收表。 */
import dashboardHtml from "./dashboard.html" with { type: "text" };
import {
  AUTO_MERGE_ENABLED,
  AUTO_MERGE_MAX_ROUNDS,
  AUTO_MERGE_REVIEW_TIMEOUT_SEC,
  HC,
  MAX_APP_CONCURRENT,
  MAX_GENERAL_CONCURRENT,
  MAX_MERGE_REVIEW_CONCURRENT,
  MAX_WORKING_SECONDS,
  PLANE_URL,
  POLL_INTERVAL,
  WORKSPACES,
} from "../config";
import { dbAll, dbGet } from "../db";
import {
  HC_SNAPSHOT,
  buildSessionTree,
  buildSubtreeById,
  flattenSessionTree,
  hcLsAll,
  hcReadLog,
  makeAccName,
  makeMergeReviewName,
  type HcTerminal,
} from "../hc";
import {
  bindingArtifactDir,
  listBindingArtifacts,
  readArchivedLog,
  readLoopState,
} from "../review_protocol";
import { slotReleased } from "../stall";

const BOOT_AT = Date.now();

export function dashboardPage(): Response {
  return new Response(dashboardHtml as unknown as string, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/** 分页/过滤查询（/api/status 与 /api/events 共用）：page 从 1 起，status 支持 active 或具体状态键。 */
export type StatusQuery = { page?: number; status?: string; pageSize?: number };

const ACTIVE_STATUSES = ["queued", "working", "publishing", "mr_open"];
const KNOWN_STATUSES = new Set([...ACTIVE_STATUSES, "merged", "failed", "timeout", "closed"]);

export function parseStatusQuery(req: Request): StatusQuery {
  const p = new URL(req.url).searchParams;
  const num = (v: string | null) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const status = p.get("status")?.trim() ?? "";
  return {
    page: num(p.get("page")),
    pageSize: num(p.get("pageSize")),
    status: status === "active" || KNOWN_STATUSES.has(status) ? status : "",
  };
}

/** 状态快照：绑定列表（服务端分页，按 id 倒序）+ Herdr 会话树 + 排障材料摘要 + 并发池。不含任何密钥。 */
export function statusSnapshot(query: StatusQuery = {}, injectedTerminals?: HcTerminal[] | null) {
  const counts: Record<string, number> = {};
  for (const r of dbAll("SELECT status, COUNT(*) AS c FROM work_bindings GROUP BY status")) counts[r.status] = r.c;

  const terminals: HcTerminal[] = injectedTerminals !== undefined
    ? (injectedTerminals ?? [])
    : (HC_SNAPSHOT.at > 0 ? HC_SNAPSHOT.terminals : (hcLsAll() ?? []));

  const liveSet = new Set<string>();
  for (const t of terminals) {
    if (t.state !== "live") continue;
    if (t.name) liveSet.add(t.name);
    liveSet.add(t.address);
  }

  // 与调度器一致：停摆满 STALL_RELEASE_SEC 的 working 绑定已释放并发槽，不计入占用
  const workingRows = dbAll("SELECT is_app, hc_session, stall_since FROM work_bindings WHERE status = 'working'");
  const pooled = (r: any) => (
    (injectedTerminals !== undefined || HC_SNAPSHOT.at > 0) ? liveSet.has(r.hc_session) : true
  ) && !slotReleased(r, Date.now() / 1000);
  const pools = {
    app: { used: workingRows.filter(r => r.is_app && pooled(r)).length, max: MAX_APP_CONCURRENT },
    general: { used: workingRows.filter(r => !r.is_app && pooled(r)).length, max: MAX_GENERAL_CONCURRENT },
    mergeReview: {
      used: dbAll("SELECT id, ident FROM work_bindings WHERE status = 'mr_open'").filter((r: any) => {
        const ar = readLoopState(bindingArtifactDir(r.id))?.auto_review;
        if (ar?.status !== "running") return false;
        const tree = buildSubtreeById(
          terminals,
          ar.reviewer_terminal_id || makeMergeReviewName(r.ident, r.id),
        );
        return tree?.state === "live";
      }).length,
      max: MAX_MERGE_REVIEW_CONCURRENT,
    },
  };

  // 服务端分页：status=active 走活跃状态集合，具体状态键走等值过滤，越界页码回落到最后一页
  const pageSize = Math.min(200, Math.max(1, query.pageSize ?? 50));
  let where = "";
  const args: any[] = [];
  if (query.status === "active") {
    where = `WHERE wb.status IN (${ACTIVE_STATUSES.map(() => "?").join(", ")})`;
    args.push(...ACTIVE_STATUSES);
  } else if (query.status && KNOWN_STATUSES.has(query.status)) {
    where = "WHERE wb.status = ?";
    args.push(query.status);
  }
  const total = (dbGet(`SELECT COUNT(*) AS c FROM work_bindings wb ${where}`, ...args) as any)?.c ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const curPage = Math.min(Math.max(1, query.page ?? 1), totalPages);

  const rawBindings = dbAll(`
    SELECT wb.id, wb.ident, wb.repo_name, wb.plane_workspace AS ws, wb.plane_project_id, wb.work_item_id,
           wb.status, wb.mr_iid, wb.mr_url,
           wb.is_app, wb.platform_hint, wb.prompt_title, wb.hc_session, wb.trunk, wb.worktree_path,
           wb.fail_reason, wb.needs_human, wb.working_started_at, wb.started_at, wb.created_at,
           wb.stalled_seconds, wb.stall_since,
           (SELECT COUNT(*) FROM review_notes rn WHERE rn.binding_id = wb.id AND rn.handled = 0) AS pending_notes
    FROM work_bindings wb ${where} ORDER BY wb.id DESC LIMIT ? OFFSET ?`,
    ...args, pageSize, (curPage - 1) * pageSize);

  const bindings = rawBindings.map((r: any) => {
    const slug = WORKSPACES.get(r.ws)?.slug || r.ws || "";
    const workUrl = PLANE_URL && slug && r.plane_project_id && r.work_item_id
      ? `${PLANE_URL}/${slug}/projects/${r.plane_project_id}/issues/${r.work_item_id}/`
      : null;
    const dir = bindingArtifactDir(r.id);
    const loopState = readLoopState(dir);
    const artifacts = listBindingArtifacts(dir);
    const sessionTree = buildSessionTree(terminals, r.hc_session, loopState?.worker_terminal_id);
    const autoReviewTree = buildSubtreeById(
      terminals,
      loopState?.auto_review?.reviewer_terminal_id || makeMergeReviewName(r.ident, r.id),
    );
    const blockedTerminals = [
      ...flattenSessionTree(sessionTree),
      ...flattenSessionTree(autoReviewTree),
    ]
      .filter(n => n.state === "live" && n.status === "blocked")
      .map(n => n.address);

    const isWorking = r.status === "working";
    const rootLive = sessionTree ? sessionTree.state === "live" : null;
    const isBlocked = blockedTerminals.length > 0 || (isWorking && HC_SNAPSHOT.blocked.has(r.hc_session));
    const autoReviewBlocked = flattenSessionTree(autoReviewTree).some(
      n => n.state === "live" && n.status === "blocked",
    );

    return {
      ...r,
      work_url: workUrl,
      session_tree: sessionTree,
      auto_review_tree: autoReviewTree,
      blocked_terminals: blockedTerminals,
      live: isWorking ? rootLive : (sessionTree ? sessionTree.state === "live" : null),
      blocked: isBlocked || autoReviewBlocked,
      loop_state: loopState
        ? {
            phase: loopState.phase,
            round: loopState.round,
            attempt: loopState.attempt,
            error_count: loopState.error_count,
            max_rounds: loopState.max_rounds,
            review_template: loopState.review_template,
            worker_terminal_id: loopState.worker_terminal_id,
            reviewer_terminal_id: loopState.reviewer_terminal_id,
            delivery: loopState.delivery,
            idle_window: loopState.idle_window ?? null,
            mr_fix: loopState.mr_fix ?? null,
            auto_review: loopState.auto_review ?? null,
            last_passed_sha: loopState.last_passed_sha || "",
            has_resume_context: Boolean(artifacts.resumeContext),
            last_error: loopState.last_error,
          }
        : null,
      report_count: artifacts.reports.length,
      archived_log_count: artifacts.archivedLogs.length,
    };
  });

  return {
    serverNow: Date.now(),
    bootAt: BOOT_AT,
    hcBin: HC,
    autoMergeEnabled: AUTO_MERGE_ENABLED,
    autoMergeMaxRounds: AUTO_MERGE_MAX_ROUNDS,
    autoMergeReviewTimeoutSec: AUTO_MERGE_REVIEW_TIMEOUT_SEC,
    maxRunSec: MAX_WORKING_SECONDS,
    maxWorkingSec: MAX_WORKING_SECONDS,
    pollIntervalSec: POLL_INTERVAL,
    hcAt: HC_SNAPSHOT.at,
    pools,
    counts,
    bindings,
    page: curPage,
    pageSize,
    total,
    workspaces: [...WORKSPACES.keys()],
  };
}

/** SSE：每秒对账一次，内容有变化才推一帧（运行时长等秒级信息由前端本地走秒），15s 心跳保活。
 * 分页/过滤参数取自连接 URL（前端翻页或切过滤时重建连接）。 */
export function sseHandler(req: Request): Response {
  const query = parseStatusQuery(req);
  let timer: ReturnType<typeof setInterval> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let lastPayload = "";
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        if (heartbeat) clearInterval(heartbeat);
        try { controller.close(); } catch { /* 连接已断开 */ }
      };
      const send = (chunk: string) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(chunk)); } catch { cleanup(); }
      };
      const tick = () => {
        if (closed) return;
        try {
          const snap = statusSnapshot(query);
          const { serverNow: _serverNow, ...core } = snap;
          const payload = JSON.stringify(core);
          if (payload === lastPayload) return;
          lastPayload = payload;
          send(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
        } catch { /* 单轮快照失败跳过，下一秒重试 */ }
      };
      tick();
      timer = setInterval(tick, 1000);
      heartbeat = setInterval(() => send(": ping\n\n"), 15000);
      req.signal.addEventListener("abort", cleanup);
    },
    cancel() {
      closed = true;
      if (timer) clearInterval(timer);
      if (heartbeat) clearInterval(heartbeat);
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}

/** 该绑定指定终端（默认主会话）的最近输出：优先 hc read，若终端已清理则返回工单归档日志。 */
export function apiLogHandler(req: Request): Response {
  const id = Number((req as any).params.id);
  const row = Number.isInteger(id)
    ? dbGet("SELECT id, ident, hc_session, status FROM work_bindings WHERE id = ?", id) : null;
  if (!row) return Response.json({ error: "binding not found" }, { status: 404 });

  const url = new URL(req.url);
  const terminalParam = url.searchParams.get("terminal")?.trim() ?? "";
  const targetParam = url.searchParams.get("target")?.trim() ?? "";
  const dir = bindingArtifactDir(row.id);
  const loopState = readLoopState(dir);

  const target = terminalParam
    || (targetParam === "acc"
      ? (loopState?.reviewer_terminal_id || makeAccName(row.ident, row.id))
      : targetParam === "auto"
        ? (loopState?.auto_review?.reviewer_terminal_id || makeMergeReviewName(row.ident, row.id))
        : (loopState?.worker_terminal_id || row.hc_session));
  const explicitTarget = Boolean(terminalParam || targetParam === "acc" || targetParam === "auto");

  const r = hcReadLog(target, 200);
  if (r.code === 0 && r.text) {
    return Response.json({
      id: row.id, ident: row.ident, session: target, status: row.status,
      source: "hc", code: r.code, text: r.text,
    });
  }

  const archived = readArchivedLog(dir, target)
    ?? (explicitTarget ? null : readArchivedLog(dir, row.hc_session));
  if (archived) {
    return Response.json({
      id: row.id, ident: row.ident, session: target, status: row.status,
      source: "archived", code: 0, text: archived,
    });
  }

  return Response.json({
    id: row.id, ident: row.ident, session: target, status: row.status,
    source: "none", code: r.code,
    text: r.stderr ? `[hc read 失败] ${r.stderr}` : "（无输出：会话可能已结束且未归档日志）",
  });
}

/** 工单验收报告、state.json 与归档终端日志（清理后仍可读）。 */
export function apiReportsHandler(req: Request): Response {
  const id = Number((req as any).params.id);
  const row = Number.isInteger(id)
    ? dbGet(
        "SELECT id, ident, repo_name, status, trunk, worktree_path, mr_iid, mr_url, fail_reason, needs_human "
        + "FROM work_bindings WHERE id = ?",
        id,
      )
    : null;
  if (!row) return Response.json({ error: "binding not found" }, { status: 404 });

  const artifacts = listBindingArtifacts(bindingArtifactDir(row.id));
  const reviewNotes = dbAll(
    "SELECT id, author, file_loc, note, note_url, created_at, handled "
    + "FROM review_notes WHERE binding_id = ? ORDER BY id ASC",
    row.id,
  );
  return Response.json({ binding: row, ...artifacts, reviewNotes });
}
