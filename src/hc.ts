/** hc（herdr-core CLI）封装：会话列表 / 状态查询 / 终止并移除。
 * 设计约束（与实测核对过的 hc 0.1.22 行为）：
 *   * --name 限 1-32 字符、仅 a-z 0-9 - _ .，不能形如 t7（大写会被拒绝）。
 *   * hc ls 默认隐藏 finished 终端：会话不在 hc ls 即代表 Agent 已退出。
 *   * launchd 等非终端客户端拉起的终端 parent=null，daemon 重启不影响运行中的 Agent。
 *
 * HC_SNAPSHOT：调度循环每轮 reconcile 刷新的会话快照，Web 控制台据此展示
 * running 会话的存活 / blocked 状态（快照时间越新越可信）。 */
import { HC, MERGE_REVIEW_TEMPLATE } from "./config";
import { log } from "./log";
import { sh } from "./sh";

export const HC_SNAPSHOT = {
  at: 0,
  active: new Set<string>(),
  blocked: new Set<string>(),
  terminals: [] as HcTerminal[],
};

export type HcTerminal = {
  address: string;
  name?: string | null;
  parent?: string | null;
  state: string;
  status?: string | { app?: string; state?: string } | null;
  cwd?: string;
  reason?: string | null;
  exit_code?: number | null;
  signal?: number | null;
  agent?: string | null;
  template?: string | null;
  labels?: Record<string, string> | null;
  turn?: number;
};

export type HcTerminalInfo = {
  address?: string;
  name?: string | null;
  parent?: string | null;
  state?: string;
  status?: string | { app?: string; state?: string } | null;
  reason?: string | null;
  exit_code?: number | null;
  signal?: number | null;
  first_message?: { sent?: boolean } | null;
  labels?: Record<string, string> | null;
};

export type SessionTreeNode = {
  address: string;
  name: string | null;
  parent: string | null;
  state: string;
  status: string | null;
  reason: string | null;
  exit_code: number | null;
  signal: number | null;
  agent: string | null;
  template: string | null;
  job: string | null;
  access: string | null;
  rev: string | null;
  turn: number | null;
  children: SessionTreeNode[];
};

// 新旧审核前缀都需要补查标签，旧前缀仅供识别和回收。
const REVIEW_PREFIX = /^(?:mr-verify|mrv)-/;

/** 归属只取绑定标签。角色按模板识别，旧版 hc 未给模板时才参考角色前缀。 */
export function isBindingReviewer(t: HcTerminal, bindingId: number): boolean {
  return t.labels?.plane_binding === String(bindingId) && !t.labels.orch &&
    (t.template ? t.template === MERGE_REVIEW_TEMPLATE : REVIEW_PREFIX.test(t.name ?? ""));
}

/** 从 status 字段（字符串或 { app, state } 对象）提取可读状态。 */
export function extractHcStatus(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && typeof (raw as any).state === "string") {
    return (raw as any).state;
  }
  return null;
}

/** hc ls 输出的活跃终端名集合；命令本身失败返回 null（区别于“没有终端”的空集合，
 * 调用方据此避免把失败误判成“全部退出”）。 */
export function hcLsNames(): Set<string> | null {
  try {
    const r = sh([HC, "ls", "--json"], 15000);
    if (r.code !== 0) return null;
    const { terminals } = JSON.parse(r.stdout);
    if (!Array.isArray(terminals)) return null;
    return new Set(terminals.map(t => t.name).filter(Boolean));
  } catch (e) {
    log(`[warn] hc ls 失败: ${e}`);
    return null;
  }
}

// 旧版 hc ls 不返回标签。前缀仅缩小补查范围，改名后的主控直属子终端也要补查。
const terminalLabels = new Map<string, { at: number; labels: Record<string, string> }>();

export function hcLsAll(hcBin = HC, hydrateLabels = true): HcTerminal[] | null {
  try {
    const r = sh([hcBin, "ls", "--all", "--json"], 15000);
    if (r.code !== 0) return null;
    const data = JSON.parse(r.stdout);
    if (!Array.isArray(data.terminals)) return null;
    const terminals: HcTerminal[] = data.terminals;
    if (!hydrateLabels) return terminals;
    const parents = new Set(terminals.filter(t => t.name?.startsWith("plane-")).flatMap(t => [t.address, t.name]));
    const present = new Set<string>();
    const now = Date.now();
    for (const t of terminals) {
      const name = t.name ?? "";
      if (t.labels || (!/^(?:plane|w)-/.test(name) && !REVIEW_PREFIX.test(name) && !(t.parent && parents.has(t.parent)))) continue;
      const key = JSON.stringify([hcBin, t.address, t.name]);
      present.add(key);
      const cached = terminalLabels.get(key);
      if (!cached || (t.state === "live" && now - cached.at >= 30000)) {
        const info = hcGetInfo(t.address, hcBin);
        if (info) terminalLabels.set(key, { at: now, labels: info.labels ?? {} });
      }
      t.labels = terminalLabels.get(key)?.labels;
    }
    for (const key of terminalLabels.keys()) {
      if (!present.has(key)) terminalLabels.delete(key);
    }
    return terminals;
  } catch (e) {
    log(`[warn] hc ls --all 失败: ${e}`);
    return null;
  }
}

export function hcGetInfo(name: string, hcBin = HC): HcTerminalInfo | null {
  try {
    const r = sh([hcBin, "get", "--json", name], 15000);
    if (r.code !== 0) return null;
    return JSON.parse(r.stdout) as HcTerminalInfo;
  } catch {
    return null;
  }
}

export function hcGetStatus(name: string): string | null {
  const info = hcGetInfo(name);
  return info ? extractHcStatus(info.status) : null;
}

export function hcSend(name: string, text: string): boolean {
  try {
    const r = sh([HC, "send", name, text], 30000);
    if (r.code !== 0) {
      log(`[warn] hc send ${name} 失败: ${r.stderr.slice(0, 200)}`);
      return false;
    }
    return true;
  } catch (e) {
    log(`[warn] hc send ${name} 异常: ${e}`);
    return false;
  }
}

export function hcKeys(name: string, ...keys: string[]): boolean {
  try {
    const r = sh([HC, "keys", name, ...keys], 15000);
    return r.code === 0;
  } catch {
    return false;
  }
}

export function hcRm(target: string, hcBin = HC): boolean {
  try {
    const r = sh([hcBin, "rm", target], 15000);
    return r.code === 0;
  } catch {
    return false;
  }
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** 读取指定终端的最近日志输出（去 ANSI 转义与 \r）。 */
export function hcReadLog(target: string, lines = 200, hcBin = HC): { code: number; text: string; stderr: string } {
  if (!target) return { code: 1, text: "", stderr: "empty target" };
  try {
    const r = sh([hcBin, "read", target, "--lines", String(lines)], 20000);
    const text = (r.stdout || "").replace(ANSI_RE, "").replace(/\r\n?/g, "\n").trimEnd();
    return { code: r.code, text, stderr: r.stderr.trim() };
  } catch (e) {
    return { code: 1, text: "", stderr: e instanceof Error ? e.message : String(e) };
  }
}

export function hcKill(target: string, hcBin = HC): boolean {
  if (!target) return false;
  try {
    const r = sh([hcBin, "kill", target], 15000);
    return r.code === 0;
  } catch {
    return false;
  }
}

export type HcRunResult = {
  ok: boolean;
  address: string;
  firstMessageSent: boolean | null;
  stderr: string;
};

/** 以 --bg --json 启动终端，返回终端地址与首条任务送达确认状态。 */
export function hcRunBg(params: {
  bindingId: number;
  name: string;
  cwd: string;
  template: string;
  prompt: string;
}): HcRunResult {
  const r = sh(
    [HC, "run", "--bg", "--json", "--name", params.name, "--cwd", params.cwd,
      "--label", `plane_binding=${params.bindingId}`, params.template, params.prompt],
    60000,
  );
  if (r.code !== 0) {
    return { ok: false, address: "", firstMessageSent: false, stderr: r.stderr.slice(0, 300) };
  }
  try {
    const data = JSON.parse(r.stdout);
    const address = String(data?.address ?? data?.terminal?.address ?? "");
    const sent = data?.first_message && typeof data.first_message.sent === "boolean"
      ? data.first_message.sent
      : null;
    return { ok: true, address, firstMessageSent: sent, stderr: "" };
  } catch {
    return { ok: true, address: params.name, firstMessageSent: null, stderr: "" };
  }
}

export function hcKillAndRm(name: string, hcBin = HC): void {
  if (!name) return;
  try { sh([hcBin, "kill", name], 15000); } catch { /* 忽略 */ }
  try { sh([hcBin, "rm", name], 15000); } catch { /* 忽略 */ }
}

/** 明确标记为其他绑定的终端不能因同名或父子关系被接管。无标签旧终端保留精确匹配。 */
export function bindingTerminals(terminals: HcTerminal[], bindingId: number): HcTerminal[] {
  return terminals.filter(t => !t.labels?.plane_binding || t.labels.plane_binding === String(bindingId));
}

function buildTreeFromRoot(terminals: HcTerminal[], root: HcTerminal): SessionTreeNode {
  const byParent = new Map<string, HcTerminal[]>();
  for (const t of terminals) {
    if (!t.parent) continue;
    const list = byParent.get(t.parent) ?? [];
    list.push(t);
    byParent.set(t.parent, list);
  }

  const visited = new Set<string>();
  const toNode = (t: HcTerminal): SessionTreeNode => {
    visited.add(t.address);
    const seenChild = new Set<string>();
    const rawChildren: HcTerminal[] = [];
    for (const key of t.name ? [t.address, t.name] : [t.address]) {
      for (const c of byParent.get(key) ?? []) {
        if (visited.has(c.address) || seenChild.has(c.address)) continue;
        seenChild.add(c.address);
        rawChildren.push(c);
      }
    }
    return {
      address: t.address,
      name: t.name ?? null,
      parent: t.parent ?? null,
      state: t.state,
      status: extractHcStatus(t.status),
      reason: t.reason ?? null,
      exit_code: t.exit_code ?? null,
      signal: t.signal ?? null,
      agent: t.agent ?? null,
      template: t.template ?? null,
      job: t.labels?.orch ?? null,
      access: t.labels?.orch_access ?? null,
      rev: t.labels?.orch_rev ?? null,
      turn: typeof t.turn === "number" ? t.turn : null,
      children: rawChildren.map(toNode),
    };
  };

  return toNode(root);
}

/** 按确切终端 ID（address 或 name）构建后代子树；不按前缀或 cwd 模糊匹配。 */
export function buildSubtreeById(terminals: HcTerminal[], targetId: string): SessionTreeNode | null {
  const id = targetId.trim();
  if (!id) return null;
  const byAddr = terminals.find(t => t.address === id);
  const byName = terminals.filter(t => t.name && t.name === id);
  const root = byAddr ?? byName.find(t => t.state === "live") ?? byName[byName.length - 1];
  return root ? buildTreeFromRoot(terminals, root) : null;
}

/** 根据 hc ls --all 的 address/parent 构建工单会话树（优先匹配 live 的同名根节点，防止自环）。 */
export function buildSessionTree(
  terminals: HcTerminal[],
  rootName: string,
  fallbackRootAddress?: string | null,
  bindingId?: number,
): SessionTreeNode | null {
  if (bindingId != null) terminals = bindingTerminals(terminals, bindingId);
  const byName = terminals.filter(t => t.name && t.name === rootName);
  let root: HcTerminal | undefined =
    byName.find(t => t.state === "live") ?? byName[byName.length - 1];
  if (!root && fallbackRootAddress) {
    root = terminals.find(t => t.address === fallbackRootAddress);
  }
  return root ? buildTreeFromRoot(terminals, root) : null;
}

/** 后序展平会话树（子节点在前、根节点在后），便于归档后按安全顺序销毁终端。 */
export function flattenSessionTree(root: SessionTreeNode | null): SessionTreeNode[] {
  if (!root) return [];
  const out: SessionTreeNode[] = [];
  const walk = (node: SessionTreeNode) => {
    for (const c of node.children) walk(c);
    out.push(node);
  };
  walk(root);
  return out;
}

/** 判断 targetAddress 是否是 tree 的严格后代节点（不含根节点自身）。 */
export function isStrictDescendant(tree: SessionTreeNode, targetAddress: string): boolean {
  const walk = (children: SessionTreeNode[]): boolean => {
    for (const c of children) {
      if (c.address === targetAddress) return true;
      if (walk(c.children)) return true;
    }
    return false;
  };
  return walk(tree.children);
}

export type RemoveSubtreeResult = {
  ok: boolean;
  removed: string[];
  failed: Array<{ address: string; step: "ls" | "kill" | "rm" }>;
  skippedAncestors: string[];
};

/** 严格后序移除子树：深层节点 rm/kill 失败时立即停止销毁其祖先，避免先删父节点制造孤儿。 */
export function removeSubtreePostOrder(
  root: SessionTreeNode,
  hcBin = HC,
  excludeIds?: Set<string>,
): RemoveSubtreeResult {
  const removed: string[] = [];
  const failed: Array<{ address: string; step: "kill" | "rm" }> = [];
  const skippedAncestors: string[] = [];

  const isExcluded = (n: SessionTreeNode) =>
    Boolean(excludeIds && (excludeIds.has(n.address) || (n.name && excludeIds.has(n.name))));

  const walk = (node: SessionTreeNode): boolean => {
    if (isExcluded(node)) return true;
    let childFailed = false;
    for (const child of node.children) {
      if (!walk(child)) childFailed = true;
    }
    if (childFailed) {
      skippedAncestors.push(node.address);
      return false;
    }
    if (node.state === "live" && !hcKill(node.address, hcBin)) {
      failed.push({ address: node.address, step: "kill" });
      return false;
    }
    if (!hcRm(node.address, hcBin)) {
      failed.push({ address: node.address, step: "rm" });
      return false;
    }
    removed.push(node.address);
    return true;
  };

  walk(root);
  return {
    ok: failed.length === 0 && skippedAncestors.length === 0,
    removed,
    failed,
    skippedAncestors,
  };
}
