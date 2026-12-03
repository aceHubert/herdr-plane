// plane-herdr 的 Herdr 面板：Web 控制台的原生版本。
// 同一个 mod 有几种副本，按 props 区分：
//   布局里的副本，以及命令面板打开的浮层副本，是队列面板（panel.ts）；
//   props.view 是 log 或 reports 的浮层副本是日志、报告弹窗（viewer.ts）；
//   props.dialog 是 settings 的浮层副本是连接设置框（settings.ts）。
import { type AsyncContext, type Context, type NativeElement, View } from "gpui-kit";
import { props } from "herdr";
import { Panel } from "./panel.js";
import { Settings } from "./settings.js";
import { Viewer } from "./viewer.js";

/** 布局块或 openOverlay 传给这个副本的 props。 */
export type ModProps = Record<string, unknown> & { overlay?: string; url?: unknown; view?: unknown };

/** 三种副本共有的生命周期。 */
interface Copy {
  init(cx: Context): void;
  render(cx: Context): NativeElement;
  destroy(): Promise<void>;
}

export default class PlaneHerdr extends View {
  private inner!: Copy;

  init(given: ModProps | undefined, cx: AsyncContext): void {
    // 只在这里读一次 props 并存下来：之后的回调里 props() 答的可能是另一个副本。
    const own: ModProps = (given && Object.keys(given).length ? given : props()) || {};
    // 面板自己也可能以浮层形式打开（命令面板），所以不能凭 overlay 分辨设置框，要看它带的标记。
    const view = own.view;
    this.inner = view === "log" || view === "reports"
      ? new Viewer(own)
      : own.dialog === "settings"
        ? new Settings(own)
        : new Panel(own);
    this.inner.init(cx);
  }

  render(cx: Context): NativeElement {
    return this.inner.render(cx);
  }

  async close(): Promise<void> {
    await this.inner.destroy();
  }
}
