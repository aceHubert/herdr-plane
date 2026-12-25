// 队列面板：与 Web 控制台（src/web/dashboard.html）同一套界面和逻辑，只是画在 Herdr 里。
//
// 列表用 HTTP 接口 GET /api/status 查询（首屏、切筛选、翻页），与网页相同；
// 状态更新由 WebSocket 推送（/api/ws，对应网页的 SSE），没有轮询兜底。
// 连不上时分两种情况处理，见 failed()：
//   server error（服务器连不上）—— 弹出连接设置框；
//   ws error（服务器正常，推送连接出问题）—— 只显示推送连接的错误信息。
import { div, type Context, type FocusHandle, type NativeElement, type Task } from "gpui-kit";
import { Scrollbar, h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, openOverlay, panes, readTextFile, run, spaces, window } from "herdr";
import { connect as netConnect } from "net";
import { WebSocket } from "websocket";
import {
  MOD,
  STREAM_CONNECT_MS,
  type Binding,
  type Pool,
  type SetTimer,
  type SessionNode,
  type Snapshot,
  type WsSocket,
  fetchStatus,
  formatDuration,
  formatRelative,
  elapsedOf,
  messageOf,
  normalizeBaseUrl,
  parseSnapshot,
  testConnection,
  timingOf,
  timerOf,
  withTimeout,
  wsStatusUrl,
} from "./api.js";
import { baseUrl, services, setLatestSnapshot } from "./state.js";
import {
  ACTIVE_STATUSES,
  C,
  NODE_STATUS_ZH,
  PHASE_ZH,
  STATUS,
  STATUS_BY_KEY,
  alertBox,
  badge,
  button,
  cellText,
  chip,
  closeButton,
  dot,
  note,
  tag,
  text,
} from "./ui.js";
import { viewerProps } from "./viewer.js";

const STREAM_DEAD_MS = 40_000;      // 这么久一帧都没收到就当连接已死（守护进程 15 秒发一次心跳）

/** 右上角的连接指示，文案与网页相同。 */
type Conn = "connecting" | "live" | "offline";
const CONN_TEXT: Record<Conn, string> = { connecting: "连接中", live: "实时", offline: "离线" };

/** 表格的列，顺序与网页一致。宽度为 0 的一列（会话树）占满剩余宽度。 */
const COLS: ReadonlyArray<{ label: string; w: number }> = [
  { label: "ID", w: 56 }, { label: "IDENT", w: 104 }, { label: "仓库", w: 112 }, { label: "WS", w: 56 },
  { label: "仓库平台", w: 104 }, { label: "状态", w: 106 }, { label: "会话树 / 阶段", w: 0 },
  { label: "MR", w: 56 }, { label: "附注", w: 156 }, { label: "时间", w: 96 }, { label: "", w: 104 },
];
/** 给子节点缩进、状态和两个操作按钮预留一行空间。 */
const TREE_MIN_W = 420;
const FIXED_COLS_W = COLS.reduce((sum, col) => sum + col.w, 0);
const TABLE_MIN_W = FIXED_COLS_W + TREE_MIN_W;
const TABLE_SCROLL_ID = "ph-table-scroll";
const NODE_HEIGHT = 24;

/** 每层记录后面是否还有兄弟节点，末项的竖线只画到行中间。 */
function treeBranch(levels: boolean[]): NativeElement {
  const depth = levels.length;
  const guide = div().relative().flex_none().h(NODE_HEIGHT).w(18 + (depth - 1) * 14);
  const middle = NODE_HEIGHT / 2;
  levels.forEach((continues, i) => {
    const last = i === depth - 1;
    const x = 8 + i * 14;
    if (continues || last) {
      guide.child(div().absolute().left(x).top(0).w(1).h(continues ? NODE_HEIGHT : middle).bg(C.closed));
    }
    if (last) guide.child(div().absolute().left(x).top(middle).w(10).h(1).bg(C.closed));
  });
  return guide;
}

type WorkLink = Pick<Binding, "id" | "ident" | "ws" | "created_at" | "work_url">;

function workLinkKey(service: string, row: WorkLink): string {
  return JSON.stringify([service, row.id, row.ident, row.ws, row.created_at]);
}

/** 设置框已经弹出来了，同一次失败里不再弹第二个。模块级变量，各副本共用。 */
let dialogOpen = false;

/** 把布局 props 里的正整数取出来；没有或不是正整数时返回 undefined。 */
function positiveInt(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** 判断工单是否实际调用过独立合并审核（merge-reviewer）；waiting 或未派发过的 aborted/needs_human 不算。 */
function hasAiReviewExecuted(ar: NonNullable<Binding["loop_state"]>["auto_review"] | undefined): boolean {
  if (!ar) return false;
  return ar.status === "running"
    || ar.status === "merged"
    || ar.status === "changes_requested"
    || Number(ar.round ?? 0) > 0
    || (Array.isArray(ar.history) && ar.history.length > 0);
}

/** 已结束的 AI 审核结果标签（与网页 autoReviewBadge 相同）。 */
function autoReviewBadge(
  ar: NonNullable<Binding["loop_state"]>["auto_review"] | undefined,
): { label: string; summary: string; color: (typeof C)[keyof typeof C] } | null {
  if (!ar || ar.status === "running" || ar.status === "waiting" || !hasAiReviewExecuted(ar)) return null;
  if (ar.status === "merged") return { label: "✅ AI 审核合并", summary: "✅ AI 已合并", color: C.merged };
  if (ar.status === "changes_requested") return { label: "🔁 AI 打回返修", summary: "🔁 AI 打回返修", color: C.mr };
  if (ar.status === "needs_human") return { label: "⚠️ AI 审核转人工", summary: "⚠️ AI 转人工", color: C.timeout };
  if (ar.status === "aborted") return { label: "⏹️ AI 审核中止", summary: "⏹️ 已中止", color: C.muted };
  return null;
}

export class Panel {
  private tableViewportWidth = 0;
  private collapsedTrees = new Set<string>();
  private snapshot: Snapshot | null = null;
  /** 筛选：active、all 或某个状态键。 */
  private filter = "active";
  private page = 1;
  private pageSize = 50;
  /** 守护进程时钟与本机的差；时长按守护进程的时钟算。 */
  private clockOffsetMs = 0;
  private lastMsgMs = 0;
  private conn: Conn = "connecting";
  /** 列表接口还没成功过时显示「加载中…」。 */
  private list: "loading" | "ready" | "error" = "loading";
  /** 连不上的原因，分两类，见 failed()。 */
  private failure: { kind: "server" | "ws"; message: string } | null = null;
  /** 刚触发复制的按钮，短暂显示「已复制 ✓」。 */
  private copiedButton = "";
  private copiedReset: Task | null = null;
  /** 地址、筛选或页码一变就加一，用来丢弃过期的结果。 */
  private generation = 0;
  private currentUrl = "";
  private localWorkLinks = new Map<string, string>();
  private stream: WsSocket | null = null;
  private lastFrameMs = 0;
  private classifying = false;
  private hidden = false;
  private timer: Task | null = null;
  private focus: FocusHandle | null = null;

  constructor(private props: Record<string, unknown>) {}

  init(cx: Context): void {
    this.focus = cx.focus_handle();
    this.currentUrl = baseUrl(this.props.url);
    // 与网页的地址栏参数（?status=&page=&pageSize=）对应：布局块可以用 props 预设初始视图
    const status = String(this.props.status ?? "");
    if (status === "all" || status === "active" || STATUS_BY_KEY[status]) this.filter = status;
    this.page = positiveInt(this.props.page) ?? 1;
    this.pageSize = Math.min(200, positiveInt(this.props.pageSize) ?? 50);
    if (checking()) return;      // check 模式没有网络，也等不到异步结果：只渲染首屏
    cx.spawn(async (cx) => {
      // 可选的本机映射供未下发链接的旧服务使用，不从其他服务按编号猜测。
      try {
        const raw = await readTextFile(`${appHome()}/data/${MOD}/work-links.json`);
        if (!raw) return;
        for (const [service, rows] of Object.entries(JSON.parse(raw))) {
          if (!Array.isArray(rows)) continue;
          for (const row of rows) {
            if (row?.ident && row.ws && Number.isFinite(row.created_at) && typeof row.work_url === "string") {
              this.localWorkLinks.set(workLinkKey(service, row), row.work_url);
            }
          }
        }
        cx.notify();
      } catch { /* 文件缺失或损坏时，仍可正常查看队列和使用服务提供的链接。 */ }
    });
    this.startTimer(cx);
    this.reloadView(cx);
  }

  // ---- 定时 -----------------------------------------------------------------

  /** 每秒刷新运行时长和更新时间，并检查推送连接。 */
  private startTimer(cx: Context): void {
    this.stopTimer();
    this.hidden = false;
    this.timer = cx.timer.every(1000, (cx) => this.tick(cx));
  }

  private stopTimer(): void {
    this.timer?.cancel();
    this.timer = null;
  }

  private tick(cx: Context): void {
    // 窗口不可见时停掉定时器，render 里看到它重新可见时再启动
    if (window()?.visible === false) {
      this.hidden = true;
      this.stopTimer();
      return;
    }
    // 守护进程每 15 秒发一次心跳；连心跳都没有，说明连接已经悄悄死了
    if (this.stream && Date.now() - this.lastFrameMs > STREAM_DEAD_MS) {
      this.disconnect(`连接没有响应：${STREAM_DEAD_MS / 1000} 秒没有收到任何数据`, cx);
    }
    cx.notify();
  }

  // ---- 取数 -----------------------------------------------------------------

  /** 与网页的 reloadView 相同：先用接口取当前页，再让推送连接跟随新的筛选和页码。 */
  private reloadView(cx: Context, notify = true): void {
    this.dropStream();
    const generation = ++this.generation;
    dialogOpen = false;
    this.failure = null;
    this.classifying = false;
    this.conn = "connecting";
    if (notify) cx.notify();
    cx.spawn(async (cx) => {
      if (generation !== this.generation) return;
      await this.load(cx, generation);
      if (generation === this.generation) this.connect(cx, generation);
    });
  }

  /** 列表查询：GET /api/status，与网页的 fetchStatus 相同。 */
  private async load(cx: Context, generation: number): Promise<void> {
    try {
      const snapshot = await fetchStatus(fetch, this.currentUrl, {
        filter: this.filter, page: this.page, pageSize: this.pageSize, setTimer: timerOf(cx),
      });
      if (generation !== this.generation) return;   // 期间地址、筛选或页码变了
      this.accept(snapshot);
      this.list = "ready";
    } catch (e) {
      if (generation !== this.generation) return;
      this.list = "error";
      await this.failed(`列表查询失败：${messageOf(e)}`, cx, generation);
    }
    cx.notify();
  }

  /** 收到一份新快照（来自接口或推送）。页码和每页条数以守护进程返回的为准，与网页相同。 */
  private accept(snapshot: Snapshot): void {
    this.snapshot = snapshot;
    this.clockOffsetMs = snapshot.serverNow - Date.now();
    this.lastMsgMs = Date.now();
    if (snapshot.page) this.page = snapshot.page;
    if (snapshot.pageSize) this.pageSize = snapshot.pageSize;
    setLatestSnapshot(this.currentUrl, snapshot);
  }

  // ---- 推送 -------------------------------------------------------------------------------------------------

  /** 连上 /api/ws：连上后守护进程先推一帧，之后内容变化才推；这里一直读。 */
  private connect(cx: Context, generation: number): void {
    const url = wsStatusUrl(this.currentUrl, { filter: this.filter, page: this.page, pageSize: this.pageSize });
    cx.spawn(async (cx) => {
      let socket: WsSocket;
      try {
        socket = await this.handshake(url, timerOf(cx));
      } catch (e) {
        await this.failed(`推送连接失败：${messageOf(e)}`, cx, generation);
        return;
      }
      if (generation !== this.generation) {
        socket.close().catch(() => {});
        return;
      }
      this.stream = socket;
      this.lastFrameMs = Date.now();
      this.conn = "live";
      this.failure = null;
      cx.notify();
      try {
        for (;;) {
          // 同一时刻只能挂一个 read；一直挂着读，才不会让未读的消息堆满
          const frame = await socket.read();
          if (this.stream !== socket) break;   // 已经主动断开了
          this.lastFrameMs = Date.now();
          const snapshot = typeof frame === "string" ? parseSnapshot(frame) : null;
          if (snapshot) {
            this.accept(snapshot);
            this.list = "ready";
          }
          cx.notify();
        }
      } catch (e) {
        // 对端关闭或读出错。是自己断开的不重复报告。
        if (this.stream === socket) await this.failed(`连接已断开：${messageOf(e)}`, cx, generation);
      }
    });
  }

  /** 握手，带时限。失败时抛出原因。 */
  private async handshake(url: string, setTimer: SetTimer): Promise<WsSocket> {
    const connecting = WebSocket.connect(url);
    try {
      return await withTimeout(connecting, STREAM_CONNECT_MS, setTimer);
    } catch (e) {
      // 超时之后才连上的连接没人用了，关掉
      connecting.then((late) => late.close()).catch(() => {});
      throw e;
    }
  }

  /**
   * 连不上后，用 /healthz 分清是哪一层的问题：
   *   服务器连不上 —— server error：显示原因，并弹出连接设置框；
   *   服务器正常，只是接口或推送连接出问题 —— ws error：只把错误信息显示出来。
   *
   * @param clientMessage 接口或推送连接自己的错误信息
   */
  private async failed(clientMessage: string, cx: Context, generation: number): Promise<void> {
    if (generation !== this.generation || this.classifying) return;
    this.classifying = true;
    this.conn = "offline";
    cx.notify();
    const health = await testConnection(fetch, this.currentUrl, { setTimer: timerOf(cx), connect: netConnect });
    if (generation !== this.generation) return;   // 探测期间地址、筛选或页码变了
    this.classifying = false;
    const serverError = health.state !== "ok";
    this.failure = { kind: serverError ? "server" : "ws", message: serverError ? health.message : clientMessage };
    if (serverError && !dialogOpen) {
      dialogOpen = true;
      this.openSettings();
    }
    cx.notify();
  }

  /** 主动断开当前连接，然后按 failed() 的规则报告原因。 */
  private disconnect(clientMessage: string, cx: Context): void {
    this.dropStream();
    void this.failed(clientMessage, cx, this.generation);
  }

  /** 丢掉当前的推送连接（地址、筛选或页码变了，或者面板要关了）。 */
  private dropStream(): void {
    const socket = this.stream;
    this.stream = null;
    socket?.close().catch(() => {});
  }

  async destroy(): Promise<void> {
    this.generation += 1;
    this.dropStream();
    this.stopTimer();
    this.copiedReset?.cancel();
  }

  // ---- 操作 -------------------------------------------------------------------------------------------------

  /** 设置框单独指定宽度，沿用 Herdr 对话框默认的点击外部关闭行为。 */
  private openSettings(): void {
    openOverlay({ mod: MOD, kind: "dialog", width: 560,
      props: { dialog: "settings", fixedUrl: normalizeBaseUrl(this.props.url).url } });
  }

  /** 全局复用已有控制台，只有首次保留时才需要当前工作区。 */
  private keepButton(overlay: string): NativeElement | null {
    const home = panes().find(p => p.mod === MOD);
    const space = home ? undefined : spaces().find(s => s.active);
    if (!home && !space) return null;
    return div().id("ph-keep").flex_none().px(8).py(2).rounded(5)
      .text_size(12).text_color(C.muted).cursor_pointer()
      .hover(s => s.bg(C.hover).text_color(C.text))
      .on_click(() => {
        if (home) {
          run("pane.focus", { pane: home.pane });
        } else if (space) {
          const url = normalizeBaseUrl(this.props.url).url;
          run("tab.new", { space: space.id, name: MOD, mod: MOD,
            props: { status: this.filter, page: this.page, pageSize: this.pageSize, ...(url ? { url } : {}) } });
        }
        closeOverlay(overlay);
      })
      .child(home ? "↗ go to" : "↗ keep");
  }

  private setFilter(filter: string, cx: Context): void {
    if (filter === this.filter) return;
    this.filter = filter;
    this.page = 1;
    this.reloadView(cx);
  }

  private setPage(page: number, cx: Context): void {
    this.page = page;
    this.reloadView(cx);
  }

  /** 命令和路径均来自调度机，面板只复制原文。 */
  private copyButton(id: string, label: string, value: string): NativeElement {
    const copied = this.copiedButton === id;
    return button(id, copied ? "已复制 ✓" : label, (cx) => {
      cx.write_to_clipboard(value);
      this.copiedButton = id;
      this.copiedReset?.cancel();
      this.copiedReset = cx.timer.after(1400, (cx) => {
        this.copiedButton = "";
        cx.notify();
      });
      cx.notify();
    }, { mini: true, copied }).tooltip(value);
  }

  private openLog(binding: Binding, terminal: string): void {
    openOverlay({ mod: MOD, kind: "dialog", width: 980, height: 0.86, props: viewerProps("log", binding, this.currentUrl, terminal) });
  }

  private openReports(binding: Binding): void {
    openOverlay({ mod: MOD, kind: "dialog", width: 980, height: 0.86, props: viewerProps("reports", binding, this.currentUrl) });
  }

  // ---- 界面 -----------------------------------------------------------------------------------------------

  /** 地址变了（设置框保存了新地址）就重新查询；窗口重新可见就恢复定时器。 */
  private sync(cx: Context, url = baseUrl(this.props.url)): void {
    if (checking()) return;
    if (url !== this.currentUrl) {
      // 本帧就清掉旧服务的行和连接状态，新的网络请求由 reloadView 异步发出。
      this.currentUrl = url;
      this.page = 1;
      this.snapshot = null;
      this.list = "loading";
      this.lastMsgMs = 0;
      this.copiedButton = "";
      this.collapsedTrees.clear();
      this.reloadView(cx, false);
    }
    if (this.hidden && window()?.visible !== false) {
      this.hidden = false;
      cx.spawn(async (cx) => this.startTimer(cx));
    }
  }

  render(cx: Context): NativeElement {
    const config = services();
    const fixedUrl = normalizeBaseUrl(this.props.url).url;
    const url = fixedUrl ?? config.activeUrl;
    this.sync(cx, url);
    const name = config.items.find((item) => item.url === url)?.name ?? url;
    const failureBar = this.failure === null ? null : this.failureBar(this.failure);
    return v_flex().id("plane-herdr").size_full().min_w(0).min_h(0).bg(C.bg).text_size(13).text_color(C.text)
      .when(this.focus !== null, (e) => e.track_focus(this.focus as FocusHandle))
      .child(this.header(fixedUrl ? `固定服务 · ${name}` : `服务 · ${name} ▾`))
      .when(failureBar !== null, (e) => e.child(failureBar as NativeElement))
      .child(this.main());
  }

  /** 顶栏：并发池、更新时间和连接指示，与网页 header 相同。
   *  在标签页/布局块里，Herdr 的窗格标题已经显示名称，不重复画；以浮层弹出打开时没有窗格标题栏，在左上角显示标题。 */
  private header(serviceLabel: string): NativeElement {
    const snap = this.snapshot;
    const pool = (name: string, p: Pool | undefined): NativeElement => {
      const row = h_flex().gap(3).flex_none().items_center().child(text(name, { color: C.muted }));
      if (!p || p.used === null || !Number.isSafeInteger(p.used) || p.used < 0 || !Number.isSafeInteger(p.max) || p.max < 0) {
        return row.child(text("—", { color: C.muted }));
      }
      return row.child(text(String(p.used), { weight: 600, color: p.used >= p.max ? C.timeout : C.text }))
        .child(text(`/${p.max}`, { color: C.muted }));
    };
    const pools: NativeElement[] = [];
    if (snap) {
      pools.push(pool("工单池", snap.pools?.working));
      if (snap.autoMergeEnabled) pools.push(pool("审核池", snap.pools?.mergeReview));
    }
    const updated = this.lastMsgMs ? `${Math.max(0, Math.floor((Date.now() - this.lastMsgMs) / 1000))}秒前更新` : "—";
    // 网页里：实时是绿色，连接中是黄色，离线是红色
    const connColor = this.conn === "live" ? C.merged : this.conn === "offline" ? C.failed : C.mr;
    // 左侧显示浮窗标题，右侧信息从更新时间开始。
    const overlay = typeof this.props.overlay === "string" ? this.props.overlay : "";
    const keep = overlay ? this.keepButton(overlay) : null;
    return h_flex().flex_none().h(40).px(18).gap(12).items_center().border_b(1).border_color(C.border)
      .when(Boolean(overlay), (e) => e.child(
        h_flex().gap(6).flex_none().items_center()
          .child(text("◈", { size: 14, weight: 600, color: C.working }))
          .child(text("plane-herdr 控制台", { size: 14, weight: 600 })),
      ))
      .child(div().flex_1())
      .child(cellText(updated, { mono: true, color: C.muted }).w(96).flex_none().text_right())
      .child(h_flex().gap(10).flex_wrap().justify_end().children(pools))
      .child(h_flex().gap(6).flex_none().items_center()
        .child(dot(connColor, 8))
        .child(text(CONN_TEXT[this.conn], { color: C.muted })))
      .child(button("ph-settings", serviceLabel, () => this.openSettings()).max_w(200).truncate())
      .when(keep !== null, e => e.child(keep as NativeElement))
      .when(Boolean(overlay), (e) => e.child(closeButton("ph-close", () => closeOverlay(overlay))));
  }

  /** 连不上时的提示条（面板特有）：说明原因，给出重试和修改地址。 */
  private failureBar(failure: { kind: "server" | "ws"; message: string }): NativeElement {
    const title = failure.kind === "server" ? `连不上 ${this.currentUrl}：${failure.message}` : `状态推送失败：${failure.message}`;
    return v_flex().flex_none().px(18).pt(12)
      .child(alertBox([
        text(title, { size: 12, color: C.failed }),
        div().flex_1(),
        button("ph-retry", "重试", (cx) => this.reloadView(cx)),
        button("ph-open-settings", "服务设置", () => this.openSettings()),
      ]));
  }

  /** 主体是一个整页纵向滚动区（网页里整页纵向滚动、表格容器独立横向滚动）：筛选标签、表格、分页条、页脚。 */
  private main(): NativeElement {
    const snap = this.snapshot;
    const parts: NativeElement[] = [this.stats(), this.table()];
    if (snap && snap.total > snap.pageSize) parts.push(this.pager(snap));
    parts.push(this.footer());
    return v_flex().id("ph-main").flex_1().min_w(0).min_h(0).overflow_y_scrollbar().px(18).pt(16).pb(40)
      .children(parts);
  }

  /** 筛选标签，与网页的 renderStats 相同：活跃、全部和各状态的数量。 */
  private stats(): NativeElement {
    const counts = this.snapshot?.counts ?? {};
    const countOf = (key: string): number => counts[key] ?? 0;
    const active = ACTIVE_STATUSES.reduce((n, key) => n + countOf(key), 0);
    const total = STATUS.reduce((n, s) => n + countOf(s.key), 0);
    return h_flex().flex_none().flex_wrap().gap(8)
      .child(chip("ph-filter-active", C.text, "活跃", active, this.filter === "active", (cx) => this.setFilter("active", cx)))
      .child(chip("ph-filter-all", C.accent, "全部", total, this.filter === "all", (cx) => this.setFilter("all", cx)))
      .children(STATUS.map((s) =>
        chip(`ph-filter-${s.key}`, s.color, s.label, countOf(s.key), this.filter === s.key, (cx) => this.setFilter(s.key, cx)),
      ));
  }

  /** 表头和数据行共用列宽，会话树占用固定列以外的空间。 */
  private tableCell(width: number): NativeElement {
    return h_flex().w(width || Math.max(TREE_MIN_W, this.tableViewportWidth - FIXED_COLS_W))
      .flex_none().py(8).px(12).items_center().overflow_hidden();
  }

  /** 滚动区直接承载整张表，滚动范围覆盖最后一列。 */
  private table(): NativeElement {
    const snap = this.snapshot;
    const head = h_flex().flex_none().h(36).bg(C.panel2).border_b(1).border_color(C.border)
      .children(COLS.map((col) => this.tableCell(col.w).child(text(col.label, { size: 12, color: C.muted, weight: 500 }))));
    const rows = snap ? snap.bindings : [];
    const body: NativeElement[] = rows.length
      ? rows.map((r, index) => this.row(r, snap as Snapshot, index === rows.length - 1))
      // 空状态文案与网页相同
      : [v_flex().flex_none().p(40).items_center().child(text(
          this.list === "loading" ? "加载中…"
            : this.list === "error" ? `加载失败：${this.failure?.message ?? ""}`
              : (snap?.total ?? 0) > 0 ? "没有更多数据"
                : this.filter === "all" ? "队列为空：给 Plane 工单打上 agent-ready 标签试试" : "当前过滤条件下没有绑定",
          { color: C.muted },
        ))];
    const needsScroll = this.tableViewportWidth > 0 && this.tableViewportWidth < TABLE_MIN_W;
    const inner = v_flex().flex_none().w(Math.max(TABLE_MIN_W, this.tableViewportWidth))
      .child(head)
      .children(body);
    return div().relative().flex_none().w_full().min_w(0).mt(14).bg(C.panel)
      .border_1().border_color(C.border).rounded(10).overflow_hidden()
      .child(h_flex().id(TABLE_SCROLL_ID).w_full().min_w(0).overflow_x_scroll()
        .on_size_change(({ width }, cx) => {
          const measured = Math.floor(width);
          if (measured === this.tableViewportWidth) return;
          this.tableViewportWidth = measured;
          cx.notify();
        })
        .when(needsScroll, (e) => e.pb(12))
        .child(inner))
      .when(needsScroll, (e) => e.child(Scrollbar.horizontal(TABLE_SCROLL_ID).absolute().inset_0().mode("always")));
  }

  /** 绑定 ID 只在当前服务内唯一，不能用其他服务的同号工单补链接。 */
  private workItemCell(row: WorkLink): NativeElement {
    const { id } = row;
    const url = row.work_url === undefined ? this.localWorkLinks.get(workLinkKey(this.currentUrl, row)) : row.work_url;
    const label = `#${id}`;
    const cell = text(label, { size: 12, mono: true }).id(`ph-work-${id}`).w_full().min_w(0).truncate();
    if (typeof url !== "string" || !/^https?:\/\/[^\s/?#]+(?:\/[^\s]*)?$/i.test(url)) {
      const reason = url === undefined
        ? "当前服务未提供 Plane 链接，请更新该服务的守护进程"
        : "工单链接不可用，请检查 Plane 地址、工作区和工单信息";
      return cell.text_color(C.muted).tooltip(`${label} · ${reason}`);
    }
    return cell.text_color(C.mr).cursor_pointer().tooltip(`${label} · 打开 Plane 工单`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.open_url(url));
  }

  /** 一行工单，各列的内容与网页的 rowHtml 逐列相同。 */
  private row(r: Binding, snap: Snapshot, last: boolean): NativeElement {
    const nowS = (Date.now() + this.clockOffsetMs) / 1000;
    const review = r.loop_state?.auto_review;
    const autoRunning = Boolean(snap.autoMergeEnabled && r.status === "mr_open" && review?.status === "running");
    const isWorking = r.status === "working";
    const started = r.working_started_at || r.started_at;
    // 排队时 General 只是数据库默认值，派发前才会检查仓库。
    const platform = r.platform_hint === "General"
      ? (r.status === "queued" ? "—" : "通用")
      : r.platform_hint || "—";

    // 附注
    const notes: NativeElement[] = [];
    const aiBadge = autoReviewBadge(review);
    if (aiBadge) notes.push(note(aiBadge.label, aiBadge.color));
    if (r.blocked) notes.push(note("终端已阻塞", C.failed));
    if (r.needs_human) notes.push(note("人工处理", C.timeout));
    if (r.fail_reason && r.status !== "blocked") notes.push(note(r.fail_reason, C.failed));
    if (r.pending_notes > 0) notes.push(note(`评审 ${r.pending_notes}`, C.mr));
    if (isWorking && r.live === false && snap.hcAt > (started || 0) * 1000) notes.push(note("主终端已退出", C.muted));
    // 时间：处理中和审核中的工单显示已运行时长和进度条（停摆期间暂停），其余显示相对时间
    const timing = timingOf(r, snap);
    const elapsed = timing ? elapsedOf(timing, nowS) : 0;
    const percent = timing && timing.limitSec > 0 ? Math.min(100, (elapsed / timing.limitSec) * 100) : 0;
    const hasArtifacts = r.report_count > 0 || r.archived_log_count > 0 || r.loop_state !== null;

    const contents: NativeElement[] = [
      this.workItemCell(r),
      cellText(r.ident, { mono: true }).text_ellipsis_middle(),
      cellText(r.repo_name).text_ellipsis_middle(),
      cellText(r.ws || "—", { color: C.muted }),
      cellText(platform, { color: C.muted })
        .when(platform === "通用", e => e.tooltip("General · 未检测到移动端工程特征")),
      autoRunning
        ? badge(C.working, "MR 审核中", true)
        : badge((STATUS_BY_KEY[r.status] ?? { color: C.muted }).color, STATUS_BY_KEY[r.status]?.label ?? r.status, isWorking),
      this.treeCell(r, snap, nowS),
      r.mr_iid
        ? h_flex().id(`ph-mr-${r.id}`).max_w_full().min_w(0).cursor_pointer()
          .on_click((_e, cx) => { if (r.mr_url) cx.open_url(r.mr_url); })
          .child(cellText(`!${r.mr_iid}`, { color: C.mr, mono: true }))
        : text("—", { color: C.muted }),
      notes.length
        ? h_flex().w_full().min_w(0).flex_wrap().gap(4).children(notes)
        : text("—", { color: C.muted }),
      timing
        ? v_flex().gap(3).w_full()
          .child(cellText(formatDuration(elapsed), { mono: true }).w_full())
          .child(h_flex().w_full().h(3).rounded(2).overflow_hidden().bg(C.border)
            .child(div().h_full().rounded(2).w(`${Math.round(percent * 10) / 10}%`).bg(percent > 80 ? C.timeout : C.working)))
        : cellText(formatRelative(r.created_at ?? 0, nowS), { color: C.muted, mono: true }).w_full(),
      hasArtifacts
        ? button(`ph-reports-${r.id}`, "报告/材料", () => this.openReports(r))
        : text("", { color: C.muted }),
    ];
    return h_flex().id(`ph-row-${r.id}`).w_full().items_center()
      .when(!last, (e) => e.border_b(1).border_color(C.border))
      .hover((s) => s.bg(C.hover))
      .children(COLS.map((col, index) => this.tableCell(col.w).child(contents[index])));
  }

  /** 「会话树 / 阶段」一列，与网页的 sessionTreeCellHtml 相同。 */
  private treeCell(r: Binding, snap: Snapshot, nowS: number): NativeElement {
    const ls = r.loop_state;
    const mf = ls?.mr_fix;
    const batch = mf && ["in_progress", "prepared", "needs_human"].includes(mf.status);
    const phase = batch ? (mf.status === "needs_human" ? "MR 返修受阻" : "MR 返修中")
      : ls && (PHASE_ZH[ls.phase] || ls.phase);
    const last = ls?.last_acceptance;
    const summary = last ? ` · 验收 R${last.round} ${last.verdict.toUpperCase()}` : "";
    const phaseTag = phase ? phase + summary : "";
    const blocked = r.status === "blocked";
    const iw = ls?.idle_window;
    const idle = (r.status === "mr_open" || blocked) && iw != null && !iw.recycled_at && r.session_tree?.state === "live";
    const left = iw ? Math.max(0, Math.floor(iw.deadline_at - nowS)) : 0;
    const path = r.worktree_path?.trim() ? r.worktree_path : "";
    const pathLabel = r.status === "queued" ? "worktree（计划）" : ls?.worktree_recycled_at ? "worktree（已回收）" : "worktree";
    const hasArtifacts = r.report_count > 0 || r.archived_log_count > 0;
    const muted = (value: string): NativeElement => text(value, { color: C.muted });

    const autoSection = this.autoReviewSection(r, snap);
    if (!r.session_tree && !autoSection && !hasArtifacts && !phaseTag && !path && !blocked) {
      return muted("—");
    }
    const noSession = r.status === "queued" ? "尚未启动"
      : r.status === "mr_open" || blocked || iw?.recycled_at ? "主控已回收" : "暂无会话信息";
    const mainTree = r.session_tree
      ? v_flex().w_full().children(this.nodeRows(r, r.session_tree))
      : muted(noSession);
    const resume = `herdr-ctl resume ${r.id}`;
    return v_flex().w_full().gap(4)
      .child(mainTree)
      .when(Boolean(phaseTag) || idle, (e) => e.child(h_flex().w_full().gap(10).items_center().flex_wrap()
        .when(Boolean(phaseTag), line => line.child(muted(phaseTag)))
        .when(idle, line => line.child(left > 0
          ? h_flex().gap(4).items_center().child(muted("空闲保留"))
            .child(cellText(formatDuration(left), { mono: true, color: C.muted }).w(64).flex_none())
          : muted("空闲窗口已到期（待回收）")))))
      .when(Boolean(path), (e) => e.child(h_flex().w_full().min_w(0).gap(6).items_center()
        .child(cellText(`${pathLabel}: ${path}`, { size: 11, color: C.muted, mono: true }).text_ellipsis_middle())
        .child(this.copyButton(`ph-path-${r.id}`, "复制路径", path))))
      .when(blocked, (e) => e.child(text(r.fail_reason || "等待人工处理", { size: 12, color: C.blocked }))
        .child(h_flex().child(this.copyButton(`ph-resume-${r.id}`, `复制 ${resume}`, resume))))
      .when(autoSection !== null, (e) => e.child(h_flex().mt(2).pt(6).border_t(1).border_dashed().border_color(C.border).child(autoSection as NativeElement)));
  }

  /** 合并审核一节，与网页的 autoReviewSectionHtml 相同：运行中显示审核终端树；已结束且跑过 AI 审核时保留结果摘要。 */
  private autoReviewSection(r: Binding, snap: Snapshot): NativeElement | null {
    const ar = r.loop_state?.auto_review;
    const liveTree = r.auto_review_tree?.state === "live";
    const running = ar?.status === "running";
    const round = Number(ar?.round ?? 0);
    const shaText = ar?.head_sha ? ` · ${ar.head_sha.slice(0, 8)}` : "";
    if (liveTree || (snap.autoMergeEnabled && running)) {
      const maxRounds = snap.autoMergeMaxRounds || round;
      return v_flex().w_full().gap(4)
        .child(h_flex().gap(6).items_center()
          .child(text("[合并审核]", { size: 11, color: C.accent, weight: 600 }))
          .child(text(`审核中 · R${round}/${maxRounds}${shaText}`, { color: C.muted })))
        .when(r.auto_review_tree !== null, (e) => e.child(v_flex().w_full().children(this.nodeRows(r, r.auto_review_tree as SessionNode))));
    }
    const done = autoReviewBadge(ar);
    if (!done) return null;
    const roundText = round > 0 ? ` · R${round}` : "";
    return v_flex().gap(4)
      .child(h_flex().gap(6).items_center()
        .child(text("[合并审核]", { size: 11, color: C.accent, weight: 600 }))
        .child(text(`${done.summary}${roundText}${shaText}`, { color: C.muted })));
  }

  /** 与网页的 renderSessionTree 一致，每个节点一行，只有根节点可折叠。 */
  private nodeRows(binding: Binding, node: SessionNode, levels: boolean[] = []): NativeElement[] {
    const root = levels.length === 0;
    const canFold = root && node.children.length > 0;
    const key = `${binding.id}:${node.address}`;
    const folded = canFold && this.collapsedTrees.has(key);
    const fallback = root ? (node === binding.auto_review_tree ? "合并审核" : "主控") : "Worker";
    const name = node.job || node.name || fallback;
    const template = node.template?.trim() || "";
    const color = node.job ? C.accent : C.text;
    const title = h_flex().id(`ph-tree-${key}`).min_w(0).flex_1().items_center().gap(4).overflow_hidden()
      .when(Boolean(template), e => e.tooltip(template))
      .when(canFold, e => e.cursor_pointer()
        .accessibility_label(`${folded ? "展开" : "收起"} ${name} 的 ${node.children.length} 个子会话`)
        .on_click((_event, cx) => {
          if (folded) this.collapsedTrees.delete(key);
          else this.collapsedTrees.add(key);
          cx.notify();
        })
        .child(text(folded ? "▸" : "▾", { color: C.muted }).flex_none().w(18).text_center()))
      .when(!root, e => e.child(treeBranch(levels)))
      .child(text(node.address, { size: 11, color: C.muted, mono: true }).max_w(56).flex_none().truncate())
      .child(text(name, { size: 11, color, mono: true }).min_w(0).truncate().text_ellipsis_middle())
      .when(canFold, e => e.child(text(`(${node.children.length})`, { size: 11, color: C.muted }).flex_none()));
    const row = h_flex().w_full().min_w(0).h(NODE_HEIGHT).gap(4).items_center()
      .child(title)
      .child(this.nodeStatus(node))
      .child(button(`ph-log-${binding.id}-${node.address}`, "日志", () => this.openLog(binding, node.address), { mini: true }))
      .when(node.state === "live", (e) => e.child(
        this.copyButton(`ph-attach-${node.address}`, "复制 attach", `${this.snapshot?.hcBin || "hc"} attach ${node.address}`),
      ));
    const out = [row];
    if (folded) return out;
    node.children.forEach((child, index) => {
      out.push(...this.nodeRows(binding, child, [...levels, index < node.children.length - 1]));
    });
    return out;
  }

  /** 终端的状态标签，与网页的 renderNodeStatus 相同。 */
  private nodeStatus(node: SessionNode): NativeElement {
    if (node.state !== "live") {
      const exitDetail = [
        node.reason ?? "",
        node.exit_code !== null && node.exit_code !== undefined ? `code=${node.exit_code}` : "",
        node.signal ? `sig=${node.signal}` : "",
      ].filter(Boolean).join(" ");
      return tag("已退出", "finished", exitDetail ? `已退出 (${exitDetail})` : "已退出");
    }
    if (node.status === "blocked") return tag("已阻塞", "blocked");
    if (node.status) {
      const style = node.status === "done" ? "done" : node.status === "error" ? "error" : "live";
      return tag(NODE_STATUS_ZH[node.status] || node.status, style);
    }
    // 缺少 Agent 状态时只显示终端存活情况
    return tag("存活", "live");
  }

  /** 分页条，与网页相同：总数不超过一页时不显示。 */
  private pager(snap: Snapshot): NativeElement {
    const totalPages = Math.max(1, Math.ceil(snap.total / snap.pageSize));
    return h_flex().flex_none().mt(10).gap(10).items_center().justify_end()
      .child(text(`共 ${snap.total} 条 · 第 ${snap.page}/${totalPages} 页`, { size: 12, color: C.muted }))
      .child(button("ph-prev", "上一页", (cx) => this.setPage(snap.page - 1, cx), { mini: true, disabled: snap.page <= 1 }))
      .child(button("ph-next", "下一页", (cx) => this.setPage(snap.page + 1, cx), { mini: true, disabled: snap.page >= totalPages }));
  }

  /** 静态信息靠左，计时组靠右。空间不足时计时组换行后仍靠右。 */
  private footer(): NativeElement {
    const snap = this.snapshot;
    if (!snap) return text("", { color: C.muted });
    const nowMs = Date.now() + this.clockOffsetMs;
    const hcAgo = snap.hcAt ? Math.max(0, Math.floor((nowMs - snap.hcAt) / 1000)) : null;
    const maxMin = Math.round((snap.maxWorkingSec || snap.maxRunSec || 0) / 60);
    const muted = (value: string): NativeElement => text(value, { size: 12, color: C.muted });
    const strong = (value: string): NativeElement => text(value, { size: 12, weight: 500 });
    const summary = h_flex().min_w(0).flex_wrap().items_center()
      .child(muted("调度轮询 ")).child(strong(`${snap.pollIntervalSec}s`))
      .child(muted(" · 单工单执行上限 ")).child(strong(`${maxMin} 分钟`)).child(muted("（停摆不计）"))
      .child(muted(" · 本页 ")).child(strong(String(snap.bindings.length)))
      .child(muted(" · 共 ")).child(strong(String(snap.total)))
      .child(muted(" 条 · workspaces: "))
      .child(strong(snap.workspaces.length ? snap.workspaces.join(", ") : "—"));
    const timers = h_flex().flex_grow(1).flex_wrap().justify_end().items_center()
      .child(h_flex().flex_none().gap(4).items_center()
        .child(muted("守护进程已运行"))
        .child(cellText(formatDuration((nowMs - snap.bootAt) / 1000), { size: 12, mono: true, weight: 500 })
          .w(80).flex_none().text_right()))
      .child(h_flex().flex_none().gap(4).items_center()
        .child(muted(" · hc 会话快照"))
        .child(cellText(hcAgo === null ? "—" : String(hcAgo), { size: 12, mono: true, weight: 500 })
          .w(32).flex_none().text_right())
        .child(muted(hcAgo === null ? "" : "秒前").w(24).flex_none()));
    return h_flex().w_full().flex_none().mt(12).gap(12).flex_wrap().items_center()
      .child(summary)
      .child(timers);
  }
}
