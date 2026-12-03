// 连接设置框：填守护进程地址、测试连接、保存。它是 plane-herdr 以 overlay 形式打开的那个副本。
// 这是网页控制台没有的部分：守护进程连不上时，在这里改成本机或远程的地址。
import { div, type Context, type NativeElement, type Task } from "gpui-kit";
import { h_flex, Input, InputState, v_flex } from "gpui-base";
import { checking, closeOverlay } from "herdr";
import { connect } from "net";
import { DEFAULT_URL, type TestState, normalizeBaseUrl, testConnection, timerOf } from "./api.js";
import { baseUrl, saveUrl } from "./state.js";
import { C, button, text } from "./ui.js";

/** 设置框里显示的测试结果；state 为 testing 表示测试进行中。 */
type Shown = { state: TestState | "testing"; message: string };

export class Settings {
  private typed = "";
  private result: Shown | null = null;
  private testing = false;
  private focused = false;
  private refocus: Task | null = null;
  private input!: InputState;

  constructor(private props: Record<string, unknown>) {}

  init(cx: Context): void {
    // 设置框是 overlay 副本，拿不到布局的 props：预填用户保存的地址，没有就是默认地址。
    // InputState.new 要在 init 或事件处理函数里调用，不能放在构造函数或 render 里。
    this.typed = baseUrl();
    this.input = InputState.new({ placeholder: DEFAULT_URL });
    this.input.set_value(this.typed);
    this.input.on("change", (_e, cx) => {
      this.typed = this.input.value();
      this.result = null;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.test(cx));
    this.input.on("focus", (_e, cx) => {
      this.focused = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.focused = false;
      cx.notify();
    });
    if (checking()) return;
    this.input.focus();
    // 对话框刚弹出时焦点可能还在别处，稍后再取一次
    this.refocus = cx.timer.after(200, () => this.input.focus());
  }

  /** 「测试连接」：探测 <地址>/healthz，把结果显示在按钮下面。回车等同点击。 */
  private test(cx: Context): void {
    if (this.testing) return;
    const typed = this.typed;
    this.testing = true;
    this.result = { state: "testing", message: "测试中…" };
    cx.notify();
    cx.spawn(async (cx) => {
      const result = await testConnection(fetch, typed, { setTimer: timerOf(cx), connect });
      this.testing = false;
      // 用户已经改了地址：这个结果过期了，不显示
      if (this.typed === typed) this.result = result;
      cx.notify();
    });
  }

  /** 「保存」：不要求测试通过，守护进程暂时没启动时也能先把地址存下来。 */
  private save(cx: Context): void {
    const norm = normalizeBaseUrl(this.typed);
    if (!norm.url) {
      this.result = { state: "invalid", message: norm.error ?? "地址不合法" };
      cx.notify();
      return;
    }
    saveUrl(norm.url);
    this.dismiss();
  }

  /** 「恢复默认地址」只重置输入框，不直接保存。 */
  private restoreDefault(cx: Context): void {
    this.input.set_value(DEFAULT_URL);
    this.typed = DEFAULT_URL;
    this.result = null;
    cx.notify();
  }

  private dismiss(): void {
    closeOverlay(this.props.overlay as string);
  }

  async destroy(): Promise<void> {
    this.refocus?.cancel();
    this.input?.release();
  }

  render(): NativeElement {
    const r = this.result;
    const testing = r?.state === "testing";
    const color = testing ? C.muted : r?.state === "ok" ? C.merged : C.failed;
    const shown = r?.message ?? "";
    return v_flex().id("ph-settings").w_full().p(18).gap(12).bg(C.panel).text_size(13).text_color(C.text)
      .child(h_flex().items_center()
        .child(h_flex().flex_1().gap(6).items_center()
          .child(text("◈", { color: C.working }))
          .child(text("连接 plane-herdr 守护进程", { size: 14, weight: 600 })))
        .child(text("Esc", { size: 11, color: C.muted })))
      .child(text("填守护进程的地址。它可以在本机，也可以在别的机器上（内网或 tailnet，或经反向代理的 https 地址）。", { size: 12, color: C.muted }))
      .child(h_flex().gap(8).items_center()
        .child(Input.new(this.input).flex_1().h(34).px(10).rounded(8)
          .border_1().border_color(this.focused ? C.accent : C.border)
          .bg(C.bg).text_size(13).text_color(C.text))
        .child(button("ph-test", "测试连接", (cx) => this.test(cx), { disabled: testing })))
      .when(Boolean(r), (e) => e.child(text(shown, { size: 12, color })))
      .child(h_flex().gap(8).items_center()
        .child(button("ph-restore", "恢复默认地址", (cx) => this.restoreDefault(cx)))
        .child(div().flex_1())
        .child(button("ph-save", "保存", (cx) => this.save(cx))));
  }
}
