// 弹窗：某个工单某个终端的日志，或某个工单的「报告/材料」。对应网页控制台的两个模态框。
// 它是 plane-herdr 以 overlay 形式打开的副本，props 里带着 view: "log" | "reports" 和工单信息。
import { div, type Context, type NativeElement, type Task } from "gpui-kit";
import { ScrollHandle, Scrollbar, h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay } from "herdr";
import {
  type Binding,
  type SessionNode,
  type Snapshot,
  fetchLog,
  fetchReports,
  logText,
  messageOf,
  reportsText,
  timerOf,
} from "./api.js";
import { baseUrl, latestSnapshot } from "./state.js";
import { C, button, closeButton, text } from "./ui.js";

/** 与网页的 openLog 相同：工单在处理、合并审核进行中，或者正在看的终端还活着，才自动刷新。 */
function shouldRefresh(snapshot: Snapshot | null, bindingId: number, terminal: string): boolean {
  const current = snapshot?.bindings.find((b) => b.id === bindingId);
  if (!current) return false;
  if (current.status === "working" || current.loop_state?.auto_review?.status === "running") return true;
  if (!terminal) return false;
  return Boolean(findNode(current.session_tree, terminal) || findNode(current.auto_review_tree, terminal));
}

function findNode(node: SessionNode | null, target: string): SessionNode | null {
  if (!node || !target) return null;
  if (node.address === target || node.name === target) return node;
  for (const child of node.children) {
    const hit = findNode(child, target);
    if (hit) return hit;
  }
  return null;
}

export class Viewer {
  private readonly kind: "log" | "reports";
  private readonly bindingId: number;
  private readonly ident: string;
  private readonly terminal: string;
  private readonly hcSession: string;
  private readonly url: string;
  /** 正文按行拆开，每行是滚动容器的一个直接子元素，这样才能用 scroll_to_item 贴到底部。 */
  private lines: string[] = ["加载中…"];
  private error = "";
  private timer: Task | null = null;
  private scroll: ScrollHandle | null = null;
  private generation = 0;

  constructor(private props: Record<string, unknown>) {
    this.url = baseUrl(this.props.url);
    this.kind = this.props.view === "reports" ? "reports" : "log";
    this.bindingId = Number(this.props.bindingId);
    this.ident = String(this.props.ident ?? "");
    this.terminal = this.kind === "log" ? String(this.props.terminal ?? "") : "";
    this.hcSession = String(this.props.hcSession ?? "");
  }

  init(cx: Context): void {
    if (checking()) return;
    this.scroll = ScrollHandle.new();
    void this.refresh(cx, true);
    // 与网页相同：每 5 秒刷新一次，但只在工单还在处理、审核进行中，或正在看的终端还活着的时候
    if (this.kind === "log") {
      this.timer = cx.timer.every(5000, (cx) => {
        if (shouldRefresh(latestSnapshot(this.url), this.bindingId, this.terminal)) void this.refresh(cx, false);
      });
    }
  }

  /** 拉取并显示正文。日志弹窗在首次加载或原本位于底部附近时贴到底部；报告弹窗保持从顶部阅读。 */
  private async refresh(cx: Context, initial: boolean): Promise<void> {
    const generation = ++this.generation;
    const stick = this.kind === "log" && (initial || this.nearBottom());
    try {
      const body = this.kind === "log"
        ? logText(await fetchLog(fetch, this.url, this.bindingId, this.terminal, { setTimer: timerOf(cx) }))
        : reportsText(await fetchReports(fetch, this.url, this.bindingId, { setTimer: timerOf(cx) }));
      if (generation !== this.generation) return;
      this.lines = body.split("\n");
      this.error = "";
    } catch (e) {
      if (generation !== this.generation) return;
      this.lines = [];
      this.error = `加载失败: ${messageOf(e)}`;
    }
    if (stick && this.lines.length > 0) this.scroll?.scroll_to_item(this.lines.length - 1);
    cx.notify();
  }

  /** 与网页的 isNearBottom 相同：离底部不超过 24 像素。布局之前读到的是 0，当作在底部。 */
  private nearBottom(): boolean {
    const handle = this.scroll;
    if (!handle) return true;
    const { y } = handle.offset();
    const content = handle.content_size().height;
    const viewport = handle.viewport_size().height;
    if (content === 0) return true;
    return content - y - viewport <= 24;
  }

  private close(): void {
    closeOverlay(this.props.overlay as string);
  }

  async destroy(): Promise<void> {
    this.generation += 1;
    this.timer?.cancel();
    this.scroll?.release();
  }

  render(): NativeElement {
    const isLog = this.kind === "log";
    const hc = this.terminal || this.hcSession || "?";
    const title = h_flex().gap(8).items_center().flex_wrap()
      .child(text(`#${this.bindingId} · ${this.ident}`, { size: 13, weight: 600 }))
      .child(text(this.url, { size: 12, color: C.muted }))
      .child(text(isLog ? `hc: ${hc}` : "验收报告与排障材料", { size: 12, color: C.muted, mono: isLog }));
    const buttons = h_flex().gap(8).flex_none().items_center()
      .when(isLog, (e) => e.child(button("ph-viewer-refresh", "刷新", (cx) => void this.refresh(cx, false))))
      .child(closeButton("ph-viewer-close", () => this.close()));

    // 正文：等宽 12 号字，长行自动折行（网页里是 pre 的 pre-wrap），独立纵向滚动并常驻显示滚动条
    const shown = this.error ? [this.error] : this.lines;
    const scroller = v_flex().id("ph-viewer-body").size_full().min_h(0).overflow_y_scroll().p(14)
      .when(this.scroll !== null, (e) => e.track_scroll(this.scroll as ScrollHandle))
      .children(shown.map((line, index) => text(line || " ", { size: 12, color: C.log, mono: true }).id(`ph-line-${index}`)));
    const body = div().relative().flex_1().min_h(0)
      .child(scroller)
      .child(Scrollbar.vertical("ph-viewer-body").absolute().inset_0().mode("always"));
    return v_flex().id("ph-viewer").size_full().min_h(0).bg(C.panel).border_1().border_color(C.border).rounded(12)
      .overflow_hidden().text_size(13).text_color(C.text)
      .child(h_flex().flex_none().px(14).py(10).gap(10).items_center().justify_between()
        .border_b(1).border_color(C.border)
        .child(title)
        .child(buttons))
      .child(body);
  }
}

/** 给面板调用：描述这个弹窗要显示的工单，与网页弹窗标题用到的字段相同。 */
export function viewerProps(view: "log" | "reports", binding: Pick<Binding, "id" | "ident" | "hc_session">, url: string, terminal = ""): Record<string, unknown> {
  return { view, url, bindingId: binding.id, ident: binding.ident, hcSession: binding.hc_session ?? "", terminal };
}
