// 服务地址统一规范化后作为唯一键，列表顺序保留用户添加服务的顺序。
import { DEFAULT_URL, normalizeBaseUrl } from "./api.js";

export interface Service {
  name: string;
  url: string;
}

export interface Services {
  items: Service[];
  activeUrl: string;
}

function service(name: unknown, url: string): Service {
  const label = typeof name === "string" ? name.trim() : "";
  return { name: label || (url === DEFAULT_URL ? "本机" : url.replace(/^https?:\/\//, "")), url };
}

/** 优先读取服务列表；首次升级时沿用旧版保存的地址。 */
export function readServices(value: unknown, legacyUrl: unknown): Services {
  const stored = value as Partial<Services> | null;
  const items: Service[] = [];
  const urls = new Set<string>();
  if (Array.isArray(stored?.items)) {
    for (const entry of stored.items) {
      if (typeof entry?.url !== "string") continue;
      const url = normalizeBaseUrl(entry.url).url;
      if (!url || urls.has(url)) continue;
      urls.add(url);
      items.push(service(entry.name, url));
    }
  }
  if (!items.length) {
    const url = typeof legacyUrl === "string" ? normalizeBaseUrl(legacyUrl).url : undefined;
    items.push(service("", url ?? DEFAULT_URL));
  }
  const activeUrl = typeof stored?.activeUrl === "string" && normalizeBaseUrl(stored.activeUrl).url;
  return { items, activeUrl: activeUrl && urls.has(activeUrl) ? activeUrl : items[0].url };
}

export function withActiveService(current: Services, url: string): Services {
  if (url === current.activeUrl || !current.items.some((item) => item.url === url)) return current;
  return { items: current.items, activeUrl: url };
}

/** 保存时在当前列表上合并，避免覆盖其他设置框期间新增、修改或移除的服务。 */
export function withSavedService(
  current: Services, previousUrl: string | null, name: string, input: string, previousName?: string,
): Services | string {
  const { url, error } = normalizeBaseUrl(input);
  if (!url) return error ?? "请输入有效的服务地址";
  const index = current.items.findIndex((item) => item.url === previousUrl);
  if (previousUrl !== null && (index < 0 || (previousName !== undefined && current.items[index].name !== previousName))) {
    return "这项服务配置已更改，请重新选择服务后编辑";
  }
  if (url !== previousUrl && current.items.some((item) => item.url === url)) return "该服务地址已存在";
  const items = current.items.slice();
  if (index < 0) items.push(service(name, url));
  else items[index] = service(name, url);
  return { items, activeUrl: url };
}

export function withoutService(current: Services, url: string): Services {
  if (current.items.length === 1) return current;
  const items = current.items.filter((item) => item.url !== url);
  if (items.length === current.items.length) return current;
  return { items, activeUrl: current.activeUrl === url ? items[0].url : current.activeUrl };
}
