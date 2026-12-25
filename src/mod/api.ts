// plane-herdr 守护进程的地址处理、HTTP 请求与推送连接的纯逻辑。
// 这个文件不依赖 Herdr 的界面部分，tests/herdr-mod.test.ts 直接测它。
// Herdr 运行时没有 setTimeout：超时用的定时器由调用方通过 setTimer 注入，见 timerOf()。

export const MOD = "plane-herdr";          // 安装后的目录名，Herdr 用它当 mod 名
export const URL_KEY = "plane-herdr.url";  // 用户保存的地址在 shared() 里的键
export const DEFAULT_URL = "http://127.0.0.1:8901";
export const DAEMON_PORT = 8901;

/**
 * 一次请求的失败。reason 取值：
 *   timeout 我方超时；refused 连接被拒绝；status HTTP 状态码不是 200；
 *   bad 返回的内容不对；error 其他。
 */
export type FailureReason = "timeout" | "refused" | "status" | "bad" | "error";

export class RequestError extends Error {
  constructor(
    readonly reason: FailureReason,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

/** 调度一个超时：等待 ms 后调用 fn，返回取消函数。Herdr 里用 timerOf(cx)。 */
export type SetTimer = (fn: () => void, ms: number) => () => void;

/** fetch 的最小形状：Herdr 运行时的 fetch 和标准 fetch 都满足，测试里可以传假的。 */
export type FetchLike = (url: string) => Promise<{ status: number; text(): Promise<string> }>;

/** net 模块的 connect(host, port)。只用来看 TCP 连接有没有被拒绝，用完就关。 */
export type TcpProbe = (host: string, port: number) => Promise<{ close?: () => void }>;

function textOf(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object") {
    const message = (e as { message?: unknown }).message;
    if (typeof message === "string" && message) return message;
  }
  return String(e ?? "未知错误");
}

/** 任何异常的文本，用来原样显示。 */
export function messageOf(e: unknown): string {
  return textOf(e);
}

/** 把任意异常归一成 RequestError。fetch 抛出的错误只有文本，按关键词区分超时与连接被拒绝。 */
export function toRequestError(e: unknown): RequestError {
  if (e instanceof RequestError) return e;
  const message = textOf(e);
  let reason: FailureReason = "error";
  if (/refused|ECONNREFUSED/i.test(message)) reason = "refused";
  else if (/timed? ?out|timeout|ETIMEDOUT/i.test(message)) reason = "timeout";
  return new RequestError(reason, message);
}

/** 守护进程的基地址。合法时 url 有值，否则 error 有值。 */
export interface BaseUrl {
  /** 不带末尾斜杠。 */
  url?: string;
  error?: string;
  /** 主机名，IPv6 不带方括号。 */
  host: string;
  port: number;
}

/**
 * 用户输入 → 守护进程的基地址（不带末尾斜杠）。合法时 url 有值，否则 error 有值。
 * 接受 host、host:port、带 http:// 或 https:// 的完整地址；路径部分忽略。
 */
export function normalizeBaseUrl(input: unknown): BaseUrl {
  const bad = (error: string): BaseUrl => ({ error, host: "", port: 0 });
  let s = String(input ?? "").trim();
  if (!s) return bad("请输入地址");
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(s)?.[1]?.toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https") return bad("只支持 http:// 或 https:// 开头的地址");
  if (!scheme) s = `http://${s}`;
  const m = /^(https?):\/\/(\[[^\]\s/?#@\\]+\]|[^\s/@?#:\\[\]]+)(?::(\d+))?(?:[/?#].*)?$/i.exec(s);
  if (!m) return bad("地址格式不正确，例如 http://192.168.1.10:8901");
  const protocol = m[1].toLowerCase();
  const hostWithBrackets = m[2].toLowerCase();
  const host = hostWithBrackets.replace(/^\[|\]$/g, "");
  let port: number | null = m[3] ? Number(m[3]) : null;
  if (port !== null && !(port >= 1 && port <= 65535)) return bad("端口必须在 1–65535 之间");
  // http 没写端口时用守护进程的默认端口；https 一般经反向代理，不补
  if (port === null && protocol === "http") port = DAEMON_PORT;
  return {
    url: `${protocol}://${hostWithBrackets}${port === null ? "" : `:${port}`}`,
    host,
    port: port ?? 443,
  };
}

/** 基地址里的主机名（IPv6 带方括号）。 */
export function hostOf(baseUrl: string): string {
  const m = /^(?:https?):\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(baseUrl);
  return m ? m[1] : "";
}

/** 守护进程是否就在本机。只有这时工单里的终端地址才属于这台机器的 herdr-core。 */
export function isLoopback(baseUrl: string): boolean {
  const h = hostOf(baseUrl).toLowerCase();
  return h === "localhost" || h === "0.0.0.0" || h === "[::]" || h === "[::1]" || /^127\./.test(h);
}

/** 兼容 Herdr Context 的最小定时器宿主接口，避免 api.ts 直接依赖 gpui-kit 类型。 */
export interface TimerHost {
  timer: {
    after(ms: number, fn: () => void): { cancel(): void };
  };
}

/** 把 Herdr 的 cx.timer.after 包成 setTimer(fn, ms) → cancel()。只在拿到 cx 的那次回调里创建。 */
export function timerOf(cx: TimerHost): SetTimer {
  return (fn, ms) => {
    const task = cx.timer.after(ms, () => fn());
    return () => task.cancel();
  };
}

/** 等待 ms 后以超时拒绝的 promise，附带取消函数。 */
function expireAfter(setTimer: SetTimer, ms: number): { promise: Promise<never>; cancel: () => void } {
  let cancel = () => {};
  const promise = new Promise<never>((_, reject) => {
    cancel = setTimer(() => reject(new RequestError("timeout", `${Math.round(ms / 1000)} 秒内没有响应`)), ms);
  });
  return { promise, cancel };
}

/** 给一个 promise 加时限：到点按超时拒绝，结束时取消定时器。 */
export function withTimeout<T>(work: Promise<T>, ms: number, setTimer: SetTimer): Promise<T> {
  const guard = expireAfter(setTimer, ms);
  return Promise.race([work, guard.promise]).finally(() => guard.cancel());
}

export interface RequestOptions {
  setTimer: SetTimer;
  /** 默认 5 秒。 */
  timeoutMs?: number;
}

/** GET 一个 URL，要求状态码 200。成功返回 { status, text }，失败抛 RequestError。 */
export async function getText(
  fetchImpl: FetchLike,
  url: string,
  opts: RequestOptions,
): Promise<{ status: number; text: string }> {
  const guard = expireAfter(opts.setTimer, opts.timeoutMs ?? 5000);
  let res: { status: number; text(): Promise<string> };
  try {
    res = await Promise.race([fetchImpl(url), guard.promise]);
  } catch (e) {
    guard.cancel();
    throw toRequestError(e);
  }
  guard.cancel();
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    throw toRequestError(e);
  }
  // 连都没连上时有的实现给 0：按连接失败处理，不当成一个 HTTP 状态码
  if (!res.status) throw new RequestError("error", "没有收到 HTTP 响应");
  if (res.status !== 200) throw new RequestError("status", `HTTP ${res.status}`, res.status);
  return { status: res.status, text };
}

/** 「测试连接」结果的分类；message 是显示给用户的那句话。 */
export type TestState = "ok" | "refused" | "timeout" | "unresolved" | "bad" | "error" | "invalid";
export interface TestResult {
  state: TestState;
  message: string;
  url?: string;
}

export interface TestOptions extends RequestOptions {
  /** 用来在 fetch 很快失败时弄清原因，见 explainFailure。 */
  connect?: TcpProbe;
  /** 默认 3 秒。 */
  timeoutMs?: number;
}

const IP_LITERAL = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f:]+)$/i;

const REFUSED_TEXT = "连接被拒绝：地址可达，但没有服务在监听";
const TIMEOUT_TEXT = "超时：地址不通，或 tailnet 未连接";
const unresolvedText = (host: string): string =>
  `连不上 ${host}：主机名可能解析不了。检查地址拼写，并确认已经连上 tailnet。`;

/**
 * 探测 <地址>/healthz，守护进程活着时返回 200 和正文 ok。
 * 永远正常返回，失败原因见 explainFailure。
 */
export async function testConnection(fetchImpl: FetchLike, input: unknown, opts: TestOptions): Promise<TestResult> {
  const base = normalizeBaseUrl(input);
  if (!base.url) return { state: "invalid", message: base.error ?? "地址不合法" };
  try {
    const { status, text } = await getText(fetchImpl, `${base.url}/healthz`, opts);
    if (text.trim() !== "ok") {
      return { state: "bad", message: `返回异常（HTTP ${status}）：这不是 plane-herdr 守护进程`, url: base.url };
    }
    return { state: "ok", message: "已连接", url: base.url };
  } catch (e) {
    return { url: base.url, ...(await explainFailure(toRequestError(e), base, opts)) };
  }
}

/**
 * 请求失败后给人看的原因。
 *
 * Herdr 运行时的 fetch 对「连接被拒绝」和「主机名解析不了」报的是同一句话（error sending request），
 * 分不出来。两者的区别可以用 net 模块再连一次 TCP 来分：端口上没有服务时它明确报
 * Connection refused；主机名解析不了时它不会报拒绝。超过时限的情况由 fetch 自己的超时判定。
 */
async function explainFailure(err: RequestError, base: BaseUrl, opts: TestOptions): Promise<TestResult> {
  if (err.reason === "timeout") return { state: "timeout", message: TIMEOUT_TEXT };
  if (err.reason === "status") {
    return { state: "bad", message: `返回异常（HTTP ${err.status}）：这不是 plane-herdr 守护进程` };
  }
  if (err.reason === "bad") return { state: "bad", message: err.message };
  if (/refused/i.test(err.message)) return { state: "refused", message: REFUSED_TEXT };
  if (/dns|resolv|lookup|name or service|enotfound/i.test(err.message)) {
    return { state: "unresolved", message: unresolvedText(base.host) };
  }
  const generic = (): TestResult => ({ state: "error", message: `连接失败：${err.message}` });
  if (!opts.connect) return generic();
  // IP 地址不存在解析问题：只有明确被拒绝才下结论，其余原样报告
  const literal = IP_LITERAL.test(base.host);
  const unresolved = (): TestResult => ({ state: "unresolved", message: unresolvedText(base.host) });
  const guard = expireAfter(opts.setTimer, opts.timeoutMs ?? 3000);
  let socket: { close?: () => void } | null = null;
  try {
    socket = await Promise.race([opts.connect(base.host, base.port), guard.promise]);
  } catch (e) {
    guard.cancel();
    if (/refused/i.test(textOf(e))) return { state: "refused", message: REFUSED_TEXT };
    return literal ? generic() : unresolved();
  }
  guard.cancel();
  try {
    socket?.close?.();
  } catch {
    // 探测用的连接，关不掉也无妨
  }
  return literal ? generic() : unresolved();
}

// ---- 数据：字段与 src/web/dashboard.ts 的 statusSnapshot 一一对应 -----------------------------------

/** 并发池的占用。 */
export interface Pool {
  /** 尚未拿到会话快照时占用未知。 */
  used: number | null;
  max: number;
}

/** hc 会话树上的一个节点，也就是一个终端。 */
export interface SessionNode {
  address: string;
  name: string | null;
  /** live 或 finished。 */
  state: string;
  /** working / idle / done / blocked / error；终端没有报告时为 null。 */
  status: string | null;
  reason: string | null;
  exit_code: number | null;
  signal: number | null;
  agent: string | null;
  template: string | null;
  job: string | null;
  access: string | null;
  rev: string | null;
  children: SessionNode[];
}

/** 主控验收与交付状态（工单目录里的 state.json 摘要）。 */
export interface LoopState {
  phase: string;
  round: number | null;
  last_acceptance: { round: number; verdict: string; sha: string } | null;
  worker_terminal_id: string | null;
  idle_window: { deadline_at: number; recycled_at?: number | null } | null;
  worktree_recycled_at?: number | null;
  mr_fix: { status: string; round?: number | null } | null;
  auto_review: {
    status: string;
    round?: number | null;
    started_at?: number | null;
    ready_at?: number | null;
    head_sha?: string | null;
    history?: unknown[] | null;
  } | null;
  last_passed_sha: string;
  has_resume_context: boolean;
  last_error: string | null;
}

/** /api/status 返回的一行工单。 */
export interface Binding {
  id: number;
  ident: string;
  repo_name: string;
  ws: string | null;
  status: string;
  mr_iid: number | null;
  mr_url: string | null;
  work_url?: string | null;
  platform_hint: string | null;
  prompt_title: string | null;
  hc_session: string | null;
  trunk: string | null;
  worktree_path: string | null;
  fail_reason: string | null;
  needs_human: number | boolean | null;
  /** 下面三个都是秒。 */
  working_started_at: number | null;
  started_at: number | null;
  created_at: number | null;
  /** 本轮 working 内已结束的停摆总秒数，以及进行中停摆的起点（秒）。旧守护进程不下发，按没有停摆处理。 */
  stalled_seconds?: number | null;
  stall_since?: number | null;
  pending_notes: number;
  session_tree: SessionNode | null;
  auto_review_tree: SessionNode | null;
  blocked_terminals: string[];
  /** 会话是否还活着；守护进程没看过时为 null。 */
  live: boolean | null;
  /** 终端正在等待输入。交付受阻由工单 status === "blocked" 表示。 */
  blocked: boolean;
  loop_state: LoopState | null;
  report_count: number;
  archived_log_count: number;
}

/** GET /api/status 的返回，也是推送帧的正文。 */
export interface Snapshot {
  /** 守护进程的当前时间，毫秒。 */
  serverNow: number;
  /** 守护进程启动时间，毫秒。 */
  bootAt: number;
  hcBin: string;
  /** Herdr 会话快照的时间，毫秒；0 表示还没有。 */
  hcAt: number;
  autoMergeEnabled: boolean;
  autoMergeMaxRounds: number;
  autoMergeReviewTimeoutSec: number;
  maxRunSec: number;
  maxWorkingSec: number;
  pollIntervalSec: number;
  pools: { working: Pool; mergeReview: Pool };
  counts: Record<string, number>;
  bindings: Binding[];
  page: number;
  pageSize: number;
  total: number;
  workspaces: string[];
}

/** 把 JSON 文本当成快照；不是快照时返回 null。 */
function asSnapshot(text: string): Snapshot | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const candidate = data as Partial<Snapshot> | null;
  if (!candidate || typeof candidate !== "object" || !Array.isArray(candidate.bindings)) return null;
  return candidate as Snapshot;
}

/** 快照的筛选参数，与 GET /api/status 查询串的含义相同。 */
export interface StatusQueryOptions {
  /** active、all 或具体状态键，默认 active。 */
  filter?: string;
  page?: number;
  pageSize?: number;
}

/** 与网页控制台的 pageQuery 相同：all 不带 status，其余都带上。 */
export function pageQuery(opts: StatusQueryOptions): string {
  const filter = opts.filter ?? "active";
  const status = filter === "all" ? "" : `&status=${encodeURIComponent(filter)}`;
  return `?page=${opts.page ?? 1}&pageSize=${opts.pageSize ?? 50}${status}`;
}

export interface StatusOptions extends StatusQueryOptions, RequestOptions {}

/** GET <地址>/api/status。成功返回快照，失败抛 RequestError。 */
export async function fetchStatus(fetchImpl: FetchLike, baseUrl: string, opts: StatusOptions): Promise<Snapshot> {
  const { text } = await getText(fetchImpl, `${baseUrl}/api/status${pageQuery(opts)}`, opts);
  const snapshot = asSnapshot(text);
  if (!snapshot) throw new RequestError("bad", "返回的内容不是状态快照");
  return snapshot;
}

// ---- 推送连接（WebSocket）-----------------------------------------------------------------------------

/** websocket 模块 connect 返回的连接，只用读和关。 */
export interface WsSocket {
  read(): Promise<string | Uint8Array>;
  close(): Promise<void>;
}

/** websocket 模块的 connect(url)。 */
export type WsConnect = (url: string) => Promise<WsSocket>;

/** 推送连接（/api/ws）的握手时限。 */
export const STREAM_CONNECT_MS = 5000;

/** 推送端点 /api/ws 的地址：http 换成 ws、https 换成 wss，查询串与 /api/status 相同。 */
export function wsStatusUrl(baseUrl: string, opts: StatusQueryOptions): string {
  return `${baseUrl.replace(/^http/i, "ws")}/api/ws${pageQuery(opts)}`;
}

/** 推送帧 → 快照。心跳帧（以冒号开头，与 SSE 的注释行一致）和不是快照的内容返回 null。 */
export function parseSnapshot(frame: string): Snapshot | null {
  if (frame.startsWith(":")) return null;
  return asSnapshot(frame);
}

// ---- 日志与报告（弹窗用）------------------------------------------------------------------------------

/** GET /api/log/:id 的返回。 */
export interface LogResponse {
  id: number;
  ident: string;
  session: string;
  status: string;
  /** hc 是实时读到的，archived 是终端清理后留下的归档日志。 */
  source: "hc" | "archived" | "none";
  code: number;
  text: string;
}

/** 某个工单某个终端最近 200 行日志；terminal 留空时是主会话。 */
export async function fetchLog(
  fetchImpl: FetchLike,
  baseUrl: string,
  id: number,
  terminal: string,
  opts: RequestOptions,
): Promise<LogResponse> {
  const qs = terminal ? `?terminal=${encodeURIComponent(terminal)}` : "";
  const { text } = await getText(fetchImpl, `${baseUrl}/api/log/${id}${qs}`, opts);
  return JSON.parse(text) as LogResponse;
}

/** GET /api/reports/:id 的返回：工单信息、验收报告、协议状态和归档日志。 */
export interface ReportsResponse {
  binding: Partial<Binding> & { needs_human?: number | boolean | null };
  resumeContext?: unknown;
  state?: unknown;
  reviewNotes?: { id: number; author: string; file_loc?: string | null; note: string; handled?: number | boolean }[];
  batches?: { name: string; content: string }[];
  reports?: { name: string; content: string }[];
  archivedLogs?: { name: string; content: string }[];
}

export async function fetchReports(
  fetchImpl: FetchLike,
  baseUrl: string,
  id: number,
  opts: RequestOptions,
): Promise<ReportsResponse> {
  const { text } = await getText(fetchImpl, `${baseUrl}/api/reports/${id}`, opts);
  return JSON.parse(text) as ReportsResponse;
}

/** 日志弹窗显示的正文，与网页控制台相同：归档日志加一行说明，没有输出时给出提示。 */
export function logText(data: LogResponse): string {
  const sourceTag = data.source === "archived" ? "[已归档离线日志]\n" : "";
  return sourceTag + (data.text || "（无输出）");
}

/** 报告弹窗显示的正文，与网页控制台的 openReports 逐段相同。 */
export function reportsText(data: ReportsResponse): string {
  const parts: string[] = [];
  const b = data.binding || {};
  parts.push(
    `=== 工单信息 ===\n` +
      `状态: ${b.status || "-"} | trunk: ${b.trunk || "-"} | needs_human: ${b.needs_human || 0}\n` +
      `worktree: ${b.worktree_path || "-"}\n` +
      `fail_reason: ${b.fail_reason || "-"}\n` +
      `MR: ${b.mr_iid ? "!" + b.mr_iid + " " + (b.mr_url || "") : "-"}`,
  );
  if (data.resumeContext) parts.push(`=== 续接记录 (resume.json) ===\n` + JSON.stringify(data.resumeContext, null, 2));
  if (data.state) parts.push(`=== 协议状态 (state.json) ===\n` + JSON.stringify(data.state, null, 2));
  if (data.reviewNotes && data.reviewNotes.length) {
    const noteLines = data.reviewNotes.map((n) =>
      `- #${n.id} [${n.handled ? "已处理" : "待处理"}] @${n.author}${n.file_loc ? ` (${n.file_loc})` : ""}: ${n.note}`,
    );
    parts.push(`=== MR 评论记录 (${data.reviewNotes.length}) ===\n` + noteLines.join("\n"));
  }
  if (data.batches && data.batches.length) {
    for (const bat of data.batches) parts.push(`=== MR 返修批次: ${bat.name} ===\n${bat.content}`);
  }
  if (data.reports && data.reports.length) {
    for (const rep of data.reports) parts.push(`=== 报告: ${rep.name} ===\n${rep.content}`);
  } else {
    parts.push(`=== 报告 ===\n（尚无验收报告）`);
  }
  if (data.archivedLogs && data.archivedLogs.length) {
    for (const lg of data.archivedLogs) parts.push(`=== 归档日志: ${lg.name} ===\n${lg.content}`);
  }
  return parts.join("\n\n");
}

// ---- 计时 ---------------------------------------------------------------------------------------------

/** 一段计时：从 startedSec 起算，上限 limitSec，都是秒。 */
export interface Timing {
  startedSec: number;
  limitSec: number;
  /** 已累计的停摆秒数；处理中的工单停摆期间执行时限暂停。 */
  pausedSec: number;
  /** 进行中的停摆起点（秒），没有则为 null，之后的时间同样不计入。 */
  stallSinceSec: number | null;
}

/** timingOf 用到的工单字段。 */
export interface TimedRow {
  status: string;
  working_started_at?: number | null;
  started_at?: number | null;
  stalled_seconds?: number | null;
  stall_since?: number | null;
  loop_state?: { auto_review?: { status?: string; started_at?: number | null; ready_at?: number | null } | null } | null;
}

/** timingOf 用到的时限配置。 */
export interface TimingConfig {
  autoMergeEnabled?: boolean;
  autoMergeReviewTimeoutSec?: number;
  maxWorkingSec?: number;
  maxRunSec?: number;
}

/**
 * 一行工单的计时。没有要计时的东西时返回 null。
 * 规则与 Web 控制台一致：处理中的工单从开始运行计时，上限是单次运行时限，停摆期间暂停；
 * 合并审核进行中的 MR 待审工单从审核启动计时，上限是审核超时。
 */
export function timingOf(row: TimedRow, snap: TimingConfig): Timing | null {
  const review = row.loop_state?.auto_review;
  if (snap.autoMergeEnabled && row.status === "mr_open" && review?.status === "running") {
    const started = review.started_at || review.ready_at || 0;
    return started ? { startedSec: started, limitSec: snap.autoMergeReviewTimeoutSec || 0, pausedSec: 0, stallSinceSec: null } : null;
  }
  if (row.status === "working") {
    const started = row.working_started_at || row.started_at;
    return started
      ? { startedSec: started, limitSec: snap.maxWorkingSec || snap.maxRunSec || 10800, pausedSec: Number(row.stalled_seconds ?? 0), stallSinceSec: row.stall_since ?? null }
      : null;
  }
  return null;
}

/** 一段计时到 nowSec 的已运行秒数：扣掉暂停的时段，进行中的停摆从起点起不计。 */
export function elapsedOf(timing: Timing, nowSec: number): number {
  const paused = timing.pausedSec + (timing.stallSinceSec !== null ? Math.max(0, nowSec - timing.stallSinceSec) : 0);
  return Math.max(0, nowSec - timing.startedSec - paused);
}

/** 时长：m:ss 或 h:mm:ss，与 Web 控制台一致。 */
export function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** 相对时间：刚刚 / n 秒前 / n 分钟前 / n 小时前 / n 天前。参数都是秒。 */
export function formatRelative(epochSec: number, nowSec: number): string {
  const d = nowSec - epochSec;
  if (!(d >= 5)) return "刚刚";
  if (d < 60) return `${Math.floor(d)} 秒前`;
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  return `${Math.floor(d / 86400)} 天前`;
}
