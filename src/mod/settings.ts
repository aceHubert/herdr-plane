// 连接设置框：管理已保存的守护进程，选择面板当前使用的服务。
import { div, type Context, type NativeElement } from "gpui-kit";
import { h_flex, Input, InputState, v_flex } from "gpui-base";
import { closeOverlay } from "herdr";
import { connect } from "net";
import { DEFAULT_URL, type TestState, testConnection, timerOf } from "./api.js";
import type { Service } from "./services.js";
import { activateService, removeService, saveService, services } from "./state.js";
import { C, button, closeButton, text } from "./ui.js";

type Shown = { state: TestState | "testing"; message: string };

export class Settings {
  /** undefined 显示列表，null 添加服务，已有配置用于编辑时校验原值。 */
  private editing: Service | null | undefined;
  private confirming = "";
  private name!: InputState;
  private address!: InputState;
  private result: Shown | null = null;
  private generation = 0;

  constructor(private props: Record<string, unknown>) {}

  init(): void {
    this.name = InputState.new({ placeholder: "例如：开发环境（可选）" });
    this.address = InputState.new({ placeholder: DEFAULT_URL });
    this.name.on("submit", () => this.address.focus());
    this.name.on("change", (_e, cx) => {
      if (this.result?.state === "invalid") this.result = null;
      cx.notify();
    });
    this.address.on("submit", (_e, cx) => this.test(cx));
    this.address.on("change", (_e, cx) => this.clearResult(cx));
  }

  private clearResult(cx: Context): void {
    this.generation++;
    this.result = null;
    cx.notify();
  }

  private edit(service: Service | null, cx: Context): void {
    this.editing = service;
    this.confirming = "";
    this.name.set_value(service?.name ?? "");
    this.address.set_value(service?.url ?? "");
    this.clearResult(cx);
    this.name.focus();
  }

  private test(cx: Context): void {
    if (this.result?.state === "testing") return;
    const address = this.address.value();
    const generation = ++this.generation;
    this.result = { state: "testing", message: "测试中…" };
    cx.notify();
    cx.spawn(async (cx) => {
      const result = await testConnection(fetch, address, { setTimer: timerOf(cx), connect });
      // 编辑其他服务、修改地址或关闭对话框都会让这次结果过期。
      if (generation !== this.generation) return;
      this.result = result;
      cx.notify();
    });
  }

  private save(cx: Context): void {
    const error = saveService(this.editing?.url ?? null, this.name.value(), this.address.value(), this.editing?.name);
    if (error) {
      this.generation++;
      this.result = { state: "invalid", message: error };
      cx.notify();
      return;
    }
    this.dismiss();
  }

  private dismiss(): void {
    this.generation++;
    closeOverlay(this.props.overlay as string);
  }

  async destroy(): Promise<void> {
    this.generation++;
    this.name.release();
    this.address.release();
  }

  private list(): NativeElement {
    const { items, activeUrl } = services();
    return v_flex().gap(12)
      .child(v_flex().id("ph-services").max_h(280).min_h(0).overflow_y_scrollbar()
        .children(items.map((service, index) => {
          const { name, url } = service;
          const active = url === activeUrl;
          const deleting = this.confirming === url && items.length > 1;
          const row = h_flex().flex_none().items_center().py(8).gap(6).border_b(1).border_color(C.border)
            .child(v_flex().flex_1().min_w(0)
              .child(text(name, { weight: 600 }).truncate().tooltip(name))
              .child(text(url, { size: 12, color: C.muted }).truncate().tooltip(url)));
          if (deleting) {
            return row
              .child(button(`ph-cancel-remove-${index}`, "取消", (cx) => {
                this.confirming = "";
                cx.notify();
              }))
              .child(button(`ph-remove-${index}`, "确认删除", (cx) => {
                removeService(url);
                this.confirming = "";
                cx.notify();
              }));
          }
          return row
            .child(active ? text("当前服务", { size: 12, color: C.accent })
              : button(`ph-switch-${index}`, "切换", () => {
                activateService(url);
                this.dismiss();
              }))
            .child(button(`ph-edit-${index}`, "编辑", (cx) => this.edit(service, cx)))
            .child(button(`ph-ask-remove-${index}`, "删除", (cx) => {
              this.confirming = url;
              cx.notify();
            }, { disabled: items.length === 1 }));
        })))
      .child(h_flex().child(button("ph-add", "添加服务", (cx) => this.edit(null, cx))));
  }

  private editor(): NativeElement {
    const r = this.result;
    const testing = r?.state === "testing";
    const field = (input: InputState): NativeElement => Input.new(input).flex_1().h(34).px(10).rounded(8)
      .border_1().border_color(C.border).focus((e) => e.border_color(C.accent))
      .bg(C.bg).text_size(13).text_color(C.text);
    return v_flex().gap(10)
      .child(h_flex().items_center().gap(8)
        .child(text("名称").w(36))
        .child(field(this.name)))
      .child(h_flex().items_center().gap(8)
        .child(text("地址").w(36))
        .child(field(this.address))
        .child(button("ph-test", "测试连接", (cx) => this.test(cx), { disabled: testing })))
      .when(r !== null, (e) => e.child(text(r?.message ?? "", {
        size: 12, color: testing ? C.muted : r?.state === "ok" ? C.merged : C.failed,
      })))
      .child(h_flex().gap(8).items_center()
        .child(button("ph-restore", "恢复默认地址", (cx) => {
          this.address.set_value(DEFAULT_URL);
          this.clearResult(cx);
        }))
        .child(div().flex_1())
        .child(button("ph-back", "取消", (cx) => {
          this.editing = undefined;
          this.clearResult(cx);
        }))
        .child(button("ph-save", "保存并启用", (cx) => this.save(cx))));
  }

  render(): NativeElement {
    const title = this.editing === undefined ? "服务设置" : this.editing ? "编辑服务" : "添加服务";
    return v_flex().id("ph-settings").w_full().p(18).gap(12).bg(C.panel).text_size(13).text_color(C.text)
      .child(h_flex().items_center().justify_between()
        .child(text(title, { size: 14, weight: 600 }))
        .child(closeButton("ph-close-settings", () => this.dismiss())))
      .when(typeof this.props.fixedUrl === "string", (e) => e.child(text(
        `此面板固定连接 ${this.props.fixedUrl}。切换服务会应用到使用默认连接的面板。`, { size: 12, color: C.muted },
      )))
      .child(this.editing === undefined ? this.list() : this.editor());
  }
}
