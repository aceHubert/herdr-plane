// 面板共用的小部件。
// 中性基底色固定采用 Herdr App 默认黑灰主题（graphite），状态与强调色保留原鲜明配色以确保辨识度。
import { div, type Color, type Context, type NativeElement } from "gpui-kit";
import { h_flex } from "gpui-base";
import { settings } from "herdr";

export const C = {
  bg: "#101114",        // graphite.chrome
  panel: "#17191d",     // graphite.surface / background
  panel2: "#131518",    // graphite.canvas
  border: "#ffffff18",  // graphite.border
  hover: "#ffffff0e",   // graphite.hover
  text: "#eeeeef",      // graphite.foreground
  muted: "#98999b",     // graphite.muted
  accent: "#58a6ff",
  queued: "#8b949e",
  working: "#58a6ff",
  publishing: "#a371f7",
  mr: "#d29922",
  merged: "#3fb950",
  failed: "#f85149",
  timeout: "#db6d28",
  closed: "#6e7681",
  log: "#d2d4d9",       // graphite.terminal_foreground
} as const satisfies Record<string, Color>;

/** 工单的八种状态，顺序与网页的筛选标签一致。 */
export const STATUS: ReadonlyArray<{ key: string; label: string; color: Color }> = [
  { key: "queued", label: "排队中", color: C.queued },
  { key: "working", label: "处理中", color: C.working },
  { key: "publishing", label: "发布中", color: C.publishing },
  { key: "mr_open", label: "MR 待审", color: C.mr },
  { key: "merged", label: "已合并", color: C.merged },
  { key: "failed", label: "失败", color: C.failed },
  { key: "timeout", label: "超时", color: C.timeout },
  { key: "closed", label: "已关闭", color: C.closed },
];
export const STATUS_BY_KEY: Record<string, { label: string; color: Color }> = Object.fromEntries(
  STATUS.map((s) => [s.key, s]),
);
export const ACTIVE_STATUSES = ["queued", "working", "publishing", "mr_open"];

/** 会话树里终端自己报告的状态。 */
export const NODE_STATUS_ZH: Record<string, string> = {
  working: "工作中", idle: "等待中", done: "本轮完成", blocked: "已阻塞", error: "异常",
};
/** 验收循环的阶段。 */
export const PHASE_ZH: Record<string, string> = {
  developing: "开发中", awaiting_review: "等待验收", fixing: "返修中",
  ready_to_publish: "待交付", delivered: "已交付", needs_human: "待人工",
};

/** 给颜色加透明度：percent 是不透明度的百分比。 */
export const alpha = (color: string, percent: number): Color =>
  `${color}${Math.round((255 * percent) / 100).toString(16).padStart(2, "0")}` as Color;

/** 等宽字体：用 Herdr 设置里的字体，没设置时与自带 mod 一样用 JetBrains Mono。 */
export const mono = (): string => (settings().font_family as string | undefined) ?? "JetBrains Mono";

export interface TextOptions {
  size?: number;
  color?: Color;
  /** 字重，与 CSS 一致，例如 500、600。 */
  weight?: number;
  mono?: boolean;
}

export function text(value: string, options: TextOptions = {}): NativeElement {
  let el = options.mono ? div().font_family(mono()) : div();
  el = el.text_size(options.size ?? 13);
  if (options.color) el = el.text_color(options.color);
  if (options.weight !== undefined) el = el.font_weight(options.weight);
  return el.child(value);
}

/** 按容器的实际宽度省略，悬停时仍能看到完整值。 */
export function cellText(value: string, options: TextOptions = {}): NativeElement {
  return text(value, options).min_w(0).max_w_full().truncate().tooltip(value);
}

/** 圆点。pulse 为真时呼吸闪烁（网页里处理中的状态徽标）。 */
export function dot(color: Color, size = 7, pulse = false): NativeElement {
  return div().size(size).flex_none().rounded_full().bg(color)
    .when(pulse, (e) => e.loop("opacity", { from: 1, to: 0.25, period: 1600 }));
}

/** 筛选标签：圆角胶囊，左边一个彩色圆点，右边加粗的数量。 */
export function chip(
  id: string,
  dotColor: Color,
  label: string,
  count: number,
  on: boolean,
  onClick: (cx: Context) => void,
): NativeElement {
  return h_flex().id(id).h(31).px(12).gap(7).flex_none().items_center().rounded_full()
    .bg(on ? alpha(C.accent, 12) : C.panel)
    .border_1().border_color(on ? C.accent : C.border)
    .cursor_pointer().on_click((_e, cx) => onClick(cx))
    .child(dot(dotColor))
    .child(text(label, { size: 12, color: on ? C.text : C.muted }))
    .child(text(String(count), { size: 13, weight: 600 }));
}

/** 状态徽标：彩色圆点加文字，底色和描边是同一颜色的淡色。 */
export function badge(color: Color, label: string, pulse = false): NativeElement {
  return h_flex().gap(6).px(9).py(2).flex_none().items_center().rounded_full()
    .bg(alpha(color, 14)).border_1().border_color(alpha(color, 45))
    .child(dot(color, 6, pulse))
    .child(text(label, { size: 12, color }));
}

export type TagStyle = "live" | "done" | "blocked" | "error" | "finished";

/** 会话树里的状态小标签。 */
export function tag(label: string, style: TagStyle): NativeElement {
  const color = style === "live" ? C.working : style === "done" ? C.merged : style === "finished" ? C.muted : C.failed;
  const strong = style === "blocked" || style === "error";
  return h_flex().px(6).py(0).h(18).flex_none().max_w(144).items_center().rounded_full()
    .border_1()
    .border_color(style === "error" ? alpha(C.failed, 60) : style === "blocked" ? C.failed : alpha(color, 45))
    .when(style === "error", (e) => e.bg(alpha(C.failed, 14)))
    .child(cellText(label, { size: 11, color, weight: strong ? 600 : undefined }));
}

/** 「附注」一列里的描边小标签。 */
export function note(label: string, color: Color): NativeElement {
  return h_flex().px(8).h(18).max_w_full().min_w(0).items_center().rounded_full()
    .border_1().border_color(color)
    .child(cellText(label, { size: 11, color }));
}

export interface ButtonOptions {
  /** 会话树里「日志」「复制 attach」用的小一号按钮。 */
  mini?: boolean;
  disabled?: boolean;
  /** 复制成功后的绿色描边（网页的 .copied）。 */
  copied?: boolean;
}

/** 与网页的 .log-btn 同款：细描边的文字按钮，悬停时变强调色。 */
export function button(
  id: string,
  label: string,
  onClick: (cx: Context) => void,
  options: ButtonOptions = {},
): NativeElement {
  const mini = options.mini ?? false;
  return div().id(id).flex_none().rounded(6)
    .px(mini ? 6 : 8).py(mini ? 1 : 2)
    .border_1().border_color(options.copied ? C.merged : C.border)
    .text_size(mini ? 11 : 12)
    .text_color(options.copied ? C.merged : C.muted)
    .when(Boolean(options.disabled), (e) => e.opacity(0.45))
    .when(!options.disabled, (e) => e.cursor_pointer()
      .hover((s) => s.border_color(C.accent).text_color(C.accent))
      .on_click((_e, cx) => onClick(cx)))
    .child(label);
}

/** 关闭图标按钮（✕），方形居中，悬停时高亮，用于浮层和弹窗右上角。 */
export function closeButton(id: string, onClick: (cx: Context) => void): NativeElement {
  return h_flex().id(id).size(24).flex_none().items_center().justify_center().rounded(6)
    .text_size(13).text_color(C.muted)
    .cursor_pointer()
    .hover((s) => s.bg(C.hover).text_color(C.text))
    .on_click((_e, cx) => onClick(cx))
    .child("✕");
}

/** 描边红色、半透明底的提示条，连不上时显示原因。 */
export function alertBox(children: NativeElement[]): NativeElement {
  return h_flex().flex_none().mb(10).px(12).h(38).gap(8).items_center().rounded(8)
    .bg(alpha(C.failed, 10)).border_1().border_color(alpha(C.failed, 40))
    .children(children);
}
