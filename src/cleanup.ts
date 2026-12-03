/** 清理：绑定结束后的日志归档 / 会话树销毁 / worktree / 分支 / 临时模拟器回收。
 *  注意：artifacts 目录（报告与归档日志）在清理后仍保留，供 Web 排障回看。 */
import fs from "node:fs";
import {
  buildSessionTree,
  buildSubtreeById,
  flattenSessionTree,
  hcLsAll,
  hcReadLog,
  isStrictDescendant,
  makeAccName,
  makeMergeReviewName,
  removeSubtreePostOrder,
  type HcTerminal,
  type RemoveSubtreeResult,
  type SessionTreeNode,
} from "./hc";
import { HC } from "./config";
import { log } from "./log";
import {
  archiveTerminalLog,
  bindingArtifactDir,
  listBindingArtifacts,
  readLoopState,
  readResumeContext,
  saveResumeContext,
  type ResumeContext,
} from "./review_protocol";
import { sh } from "./sh";

export function cleanupTmpArtifacts(ident: string): void {
  if (!ident) return;
  try {
    for (const entry of fs.readdirSync("/tmp")) {
      if (
        (entry.startsWith(`round-${ident}-`) && entry.endsWith(".done")) ||
        entry === `blocked-${ident}.md` ||
        (entry.startsWith(`acceptance-${ident}-`) && entry.endsWith(".md"))
      ) {
        try { fs.unlinkSync(`/tmp/${entry}`); } catch { /* 忽略 */ }
      }
    }
  } catch { /* 忽略 */ }
}

export function cleanupTempSimulators(ident: string): void {
  // 没有 Xcode 的机器（如 Linux）上不会有 iOS 模拟器，直接跳过。
  if (!Bun.which("xcrun")) return;
  const targetName = `ci-${ident}`;
  try {
    const r = sh(["xcrun", "simctl", "list", "devices", "-j"], 15000);
    if (r.code !== 0) return;
    for (const devList of Object.values<any>(JSON.parse(r.stdout).devices ?? {})) {
      for (const dev of devList) {
        if (dev?.name === targetName && dev?.udid) {
          sh(["xcrun", "simctl", "shutdown", dev.udid], 15000);
          sh(["xcrun", "simctl", "delete", dev.udid], 15000);
          log(`[sim-cleanup] 已回收残留模拟器 ${targetName} (${dev.udid})`);
        }
      }
    }
  } catch (e) {
    log(`[warn] 清理临时模拟器失败: ${e}`);
  }
}

type LogNodeMeta = {
  address: string;
  name?: string | null;
  state?: string;
  status?: string | null;
  reason?: string | null;
  exit_code?: number | null;
  signal?: number | null;
};

function nodeToMeta(n: SessionTreeNode): LogNodeMeta {
  return {
    address: n.address,
    name: n.name,
    state: n.state,
    status: n.status,
    reason: n.reason,
    exit_code: n.exit_code,
    signal: n.signal,
  };
}

/** 按确切终端 ID 列表递归收集所有完整后代子树（严格后序，叶子在前，按 address 去重）。 */
function collectExactSubtreesPostOrder(
  terminals: HcTerminal[],
  rootIds: Array<string | null | undefined>,
  excludeIds?: Set<string>,
): SessionTreeNode[] {
  const seen = new Set<string>();
  const out: SessionTreeNode[] = [];
  for (const rawId of rootIds) {
    const id = (rawId ?? "").trim();
    if (!id || excludeIds?.has(id)) continue;
    const sub = buildSubtreeById(terminals, id);
    if (!sub) continue;
    for (const n of flattenSessionTree(sub)) {
      if (excludeIds?.has(n.address) || (n.name && excludeIds?.has(n.name))) continue;
      if (seen.has(n.address)) continue;
      seen.add(n.address);
      out.push(n);
    }
  }
  return out;
}

/** 归档工单会话树（及 state.json 中登记的终端及其后代子树）可读日志，便于清理后排障。 */
export function archiveBindingSessionLogs(row: any, terminals?: HcTerminal[] | null): string[] {
  const dir = bindingArtifactDir(row.id);
  const state = readLoopState(dir);
  const list = terminals ?? hcLsAll() ?? [];
  const tree = buildSessionTree(list, row.hc_session, state?.worker_terminal_id);
  const nodes = flattenSessionTree(tree);

  const targets = new Map<string, LogNodeMeta>();
  for (const n of nodes) {
    targets.set(n.address, nodeToMeta(n));
  }
  const extraSubtreeNodes = collectExactSubtreesPostOrder(list, [
    row.hc_session,
    state?.worker_terminal_id,
    state?.reviewer_terminal_id,
    state?.mr_fix?.reviewer_terminal_id,
    state?.auto_review?.reviewer_terminal_id,
    makeAccName(row.ident, row.id),
    makeMergeReviewName(row.ident, row.id),
  ]);
  for (const n of extraSubtreeNodes) {
    if (!targets.has(n.address)) targets.set(n.address, nodeToMeta(n));
  }
  for (const extra of [
    row.hc_session,
    state?.worker_terminal_id,
    state?.reviewer_terminal_id,
    state?.mr_fix?.reviewer_terminal_id,
    state?.auto_review?.reviewer_terminal_id,
  ]) {
    if (!extra) continue;
    const hit = list.find(t => t.address === extra || t.name === extra);
    const key = hit?.address ?? extra;
    if (!targets.has(key)) {
      targets.set(key, hit
        ? {
            address: hit.address,
            name: hit.name,
            state: hit.state,
            status: typeof hit.status === "string" ? hit.status : (hit.status as any)?.state ?? null,
            reason: hit.reason,
            exit_code: hit.exit_code,
            signal: hit.signal,
          }
        : { address: extra });
    }
  }

  const archived: string[] = [];
  for (const [key, meta] of targets) {
    const r = hcReadLog(key, 400);
    if (!r.text && r.code !== 0) continue;
    archived.push(archiveTerminalLog(dir, key, r.text, meta));
  }
  return archived;
}

function treeNodeIds(tree: SessionTreeNode | null): Set<string> {
  const ids = new Set<string>();
  for (const n of flattenSessionTree(tree)) {
    ids.add(n.address);
    if (n.name) ids.add(n.name);
  }
  return ids;
}

function belongsToForeignTree(
  terminals: HcTerminal[],
  sub: SessionTreeNode,
  ownIds: Set<string>,
): boolean {
  if (!sub.parent || ownIds.has(sub.parent)) return false;
  return terminals.some(t => t.address === sub.parent || t.name === sub.parent);
}

/** 收集去重后的最外层子树（排除 excludeIds 与明显归属其他活/独立树的脱离节点）。 */
function collectOuterSubtrees(
  terminals: HcTerminal[],
  rootIds: Array<string | null | undefined>,
  opts?: { excludeIds?: Set<string>; ownIds?: Set<string> },
): SessionTreeNode[] {
  const excludeIds = opts?.excludeIds;
  const ownIds = opts?.ownIds;
  const candidates: SessionTreeNode[] = [];
  for (const rawId of rootIds) {
    const id = (rawId ?? "").trim();
    if (!id || excludeIds?.has(id)) continue;
    const sub = buildSubtreeById(terminals, id);
    if (!sub || excludeIds?.has(sub.address) || (sub.name && excludeIds?.has(sub.name))) continue;
    if (ownIds && !ownIds.has(sub.address) && (!sub.name || !ownIds.has(sub.name))) {
      if (belongsToForeignTree(terminals, sub, ownIds)) continue;
    }
    if (!candidates.some(c => c.address === sub.address)) candidates.push(sub);
  }
  return candidates.filter(
    sub => !candidates.some(other => other.address !== sub.address && isStrictDescendant(other, sub.address)),
  );
}

/** 采集最近提交 SHA、验收报告与归档日志路径，原子写入工单目录 resume-context.json。 */
export function saveBindingResumeSnapshot(
  row: any,
  opts?: { reason?: string; recycledAt?: number | null; terminals?: HcTerminal[] | null },
): ResumeContext {
  const dir = bindingArtifactDir(row.id);
  const state = readLoopState(dir);
  const prev = readResumeContext(dir);
  const artifacts = listBindingArtifacts(dir);

  let sha = "";
  if (row.worktree_path && fs.existsSync(row.worktree_path)) {
    const h = sh(["git", "-C", row.worktree_path, "rev-parse", "HEAD"], 10000);
    if (h.code === 0) sha = h.stdout.trim();
  }
  if (!sha) {
    sha = state?.mr_fix?.commit_sha || state?.delivery?.sha || prev?.last_commit_sha || "";
  }

  const lastHistory = state?.history?.length ? state.history[state.history.length - 1] : null;
  const lastSummary = state?.mr_fix?.summary || lastHistory?.summary || prev?.last_summary || "";
  const ctx: ResumeContext = {
    binding_id: row.id,
    ident: row.ident,
    mr_iid: row.mr_iid ?? state?.delivery?.mr_iid ?? prev?.mr_iid ?? null,
    mr_url: row.mr_url || state?.delivery?.mr_url || prev?.mr_url || "",
    branch: row.branch,
    trunk: row.trunk || state?.trunk || prev?.trunk || "",
    worktree_path: row.worktree_path,
    last_commit_sha: sha,
    needs_human: Boolean(row.needs_human || state?.delivery?.needs_human),
    report_paths: artifacts.reports.map(r => r.path),
    archived_log_paths: artifacts.archivedLogs.map(l => l.path),
    last_summary: lastSummary,
    updated_at: Date.now() / 1000,
    recycled_at: opts?.recycledAt ?? prev?.recycled_at ?? null,
    recycle_reason: opts?.reason ?? prev?.recycle_reason,
  };
  return saveResumeContext(dir, ctx);
}

/** 先归档实际归属的会话树（含脱离的 reviewer 后代子树）的可读日志，再按子节点优先的后序顺序回收终端（失败保留祖先、不误碰他树）。 */
export function cleanupBindingTerminals(
  row: any,
  terminals?: HcTerminal[] | null,
  opts?: { excludeIds?: Set<string>; includeAutoReview?: boolean },
): RemoveSubtreeResult {
  const list = terminals ?? hcLsAll();
  if (!list) {
    const target = row.hc_session || `binding-${row.id}`;
    log(`[warn] binding=${row.id} hc ls --all 不可用，跳过整树清理并保留关联以待重试`);
    return {
      ok: false,
      removed: [],
      failed: [{ address: target, step: "ls" }],
      skippedAncestors: [],
    };
  }
  const excludeIds = opts?.excludeIds;
  const includeAutoReview = opts?.includeAutoReview !== false;
  const dir = bindingArtifactDir(row.id);
  const state = readLoopState(dir);
  const accName = makeAccName(row.ident, row.id);
  const mergeReviewName = makeMergeReviewName(row.ident, row.id);
  const rawMainTree = buildSessionTree(list, row.hc_session, state?.worker_terminal_id);
  const mainTree = rawMainTree && (
    excludeIds?.has(rawMainTree.address) || (rawMainTree.name && excludeIds?.has(rawMainTree.name))
  ) ? null : rawMainTree;

  const ownIds = new Set<string>();
  for (const n of flattenSessionTree(mainTree)) {
    if (excludeIds?.has(n.address) || (n.name && excludeIds?.has(n.name))) continue;
    ownIds.add(n.address);
    if (n.name) ownIds.add(n.name);
  }
  if (row.hc_session && !excludeIds?.has(row.hc_session)) ownIds.add(row.hc_session);
  if (state?.worker_terminal_id && !excludeIds?.has(state.worker_terminal_id)) ownIds.add(state.worker_terminal_id);

  const subtrees = collectOuterSubtrees(
    list,
    [
      state?.reviewer_terminal_id,
      state?.mr_fix?.reviewer_terminal_id,
      ...(includeAutoReview
        ? [state?.auto_review?.reviewer_terminal_id, mergeReviewName]
        : []),
      accName,
      row.hc_session,
      state?.worker_terminal_id,
    ],
    { ownIds, excludeIds },
  );

  // 先对实际归属、未被 excludeIds 排除的节点归档日志，再执行后序清理
  const archivedAddrs = new Set<string>();
  for (const sub of subtrees) {
    for (const n of flattenSessionTree(sub)) {
      if (archivedAddrs.has(n.address)) continue;
      if (excludeIds?.has(n.address) || (n.name && excludeIds?.has(n.name))) continue;
      archivedAddrs.add(n.address);
      const r = hcReadLog(n.address, 400);
      if (r.text || r.code === 0) {
        archiveTerminalLog(dir, n.address, r.text, nodeToMeta(n));
      }
    }
  }

  const removed: string[] = [];
  const failed: RemoveSubtreeResult["failed"] = [];
  const skippedAncestors: string[] = [];

  for (const sub of subtrees) {
    const res = removeSubtreePostOrder(sub, HC, excludeIds);
    removed.push(...res.removed);
    failed.push(...res.failed);
    skippedAncestors.push(...res.skippedAncestors);
    if (!res.ok) {
      log(`[warn] binding=${row.id} 终端子树 ${sub.address} 清理未完全成功（已保留祖先记录）`);
    }
  }
  return {
    ok: failed.length === 0 && skippedAncestors.length === 0,
    removed,
    failed,
    skippedAncestors,
  };
}

/** 仅归档并回收独立合并审核顶级终端及其子树，不影响开发/验收主会话。 */
export function cleanupAutoReviewTerminals(
  row: any,
  terminals?: HcTerminal[] | null,
): RemoveSubtreeResult {
  const list = terminals ?? hcLsAll();
  if (!list) {
    const target = makeMergeReviewName(row.ident, row.id);
    return {
      ok: false,
      removed: [],
      failed: [{ address: target, step: "ls" }],
      skippedAncestors: [],
    };
  }
  const dir = bindingArtifactDir(row.id);
  const state = readLoopState(dir);
  const roots = [
    state?.auto_review?.reviewer_terminal_id,
    makeMergeReviewName(row.ident, row.id),
  ];
  const subtrees = collectOuterSubtrees(list, roots);
  const archivedAddrs = new Set<string>();
  for (const sub of subtrees) {
    for (const n of flattenSessionTree(sub)) {
      if (archivedAddrs.has(n.address)) continue;
      archivedAddrs.add(n.address);
      const r = hcReadLog(n.address, 400);
      if (r.text || r.code === 0) {
        archiveTerminalLog(dir, n.address, r.text, nodeToMeta(n));
      }
    }
  }
  const removed: string[] = [];
  const failed: RemoveSubtreeResult["failed"] = [];
  const skippedAncestors: string[] = [];
  for (const sub of subtrees) {
    const res = removeSubtreePostOrder(sub, HC);
    removed.push(...res.removed);
    failed.push(...res.failed);
    skippedAncestors.push(...res.skippedAncestors);
  }
  return {
    ok: failed.length === 0 && skippedAncestors.length === 0,
    removed,
    failed,
    skippedAncestors,
  };
}

export function cleanupBindingWorkspace(row: any, removeHc = false): boolean {
  let hcOk = true;
  if (removeHc) {
    hcOk = cleanupBindingTerminals(row).ok;
  }
  cleanupTmpArtifacts(row.ident);
  if (fs.existsSync(row.repo_dir)) {
    sh(["git", "-C", row.repo_dir, "worktree", "remove", "--force", row.worktree_path], 30000);
    sh(["git", "-C", row.repo_dir, "worktree", "prune"], 30000);
    sh(["git", "-C", row.repo_dir, "branch", "-D", row.branch], 30000);
  }
  if (row.is_app) cleanupTempSimulators(row.ident);
  return hcOk;
}
