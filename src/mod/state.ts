// 面板、连接设置框和日志/报告弹窗共用的状态。
import { setShared, shared } from "herdr";
import { URL_KEY, type Snapshot, normalizeBaseUrl } from "./api.js";
import { type Services, readServices, withActiveService, withSavedService, withoutService } from "./services.js";

const SERVICES_KEY = "plane-herdr.services";

/** 列表和当前选择共用一个持久化键，所有面板能在同一次重绘中看到新状态。 */
export function services(): Services {
  return readServices(shared(SERVICES_KEY), shared(URL_KEY));
}

export function activateService(url: string): void {
  const current = services();
  const next = withActiveService(current, url);
  if (next !== current) setShared(SERVICES_KEY, next);
}

export function saveService(previousUrl: string | null, name: string, url: string, previousName?: string): string | null {
  const next = withSavedService(services(), previousUrl, name, url, previousName);
  if (typeof next === "string") return next;
  setShared(SERVICES_KEY, next);
  return null;
}

export function removeService(url: string): void {
  const current = services();
  const next = withoutService(current, url);
  if (next !== current) setShared(SERVICES_KEY, next);
}

/** 布局指定的地址优先，其余面板跟随当前选中的服务。 */
export function baseUrl(layoutUrl?: unknown): string {
  return normalizeBaseUrl(layoutUrl).url ?? services().activeUrl;
}

// 不同服务可能有相同的工单 ID。按地址保存近期快照供各自的日志弹窗判断是否刷新。
const snapshots = new Map<string, Snapshot>();
const SNAPSHOT_LIMIT = 8;

export function setLatestSnapshot(url: string, snapshot: Snapshot): void {
  snapshots.delete(url);
  snapshots.set(url, snapshot);
  if (snapshots.size > SNAPSHOT_LIMIT) {
    const oldest = snapshots.keys().next();
    if (!oldest.done) snapshots.delete(oldest.value);
  }
}

export function latestSnapshot(url: string): Snapshot | null {
  return snapshots.get(url) ?? null;
}
