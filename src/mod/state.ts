// 面板、连接设置框和日志/报告弹窗共用的状态。
import { setShared, shared } from "herdr";
import { DEFAULT_URL, URL_KEY, type Snapshot, normalizeBaseUrl } from "./api.js";

/** 用户保存过的地址；没保存过，或保存的值不合法时返回 null。 */
export function savedUrl(): string | null {
  const value = shared(URL_KEY);
  if (typeof value !== "string" || !value.trim()) return null;
  return normalizeBaseUrl(value).url ?? null;
}

/** 记住用户保存的地址。写入后所有 mod 都会重渲染，面板据此换成新地址。 */
export function saveUrl(url: string): void {
  setShared(URL_KEY, url);
}

/** 当前该连的地址：布局里给的 props.url > 用户保存的地址 > 默认的本机地址。 */
export function baseUrl(layoutUrl?: unknown): string {
  return normalizeBaseUrl(layoutUrl).url ?? savedUrl() ?? DEFAULT_URL;
}

// 面板和弹窗是同一个 mod 的两个副本，实例各自独立，但模块代码只有一份：
// 面板把最新快照放在这里，日志弹窗据此判断要不要自动刷新（与网页的 openLog 规则相同）。

let latest: Snapshot | null = null;

export function setLatestSnapshot(snapshot: Snapshot): void {
  latest = snapshot;
}

export function latestSnapshot(): Snapshot | null {
  return latest;
}
