/** 清理：绑定结束后的日志归档 / 会话树销毁 / worktree / 分支 / 设备锁回收。
 *  注意：artifacts 目录（报告与归档日志）在清理后仍保留，供 Web 排障回看。 */
import fs from "node:fs";
import path from "node:path";
import {
  bindingTerminals,
  buildSessionTree,
  buildSubtreeById,
  flattenSessionTree,
  hcLsAll,
  hcReadLog,
  isBindingReviewer,
  isStrictDescendant,
  removeSubtreePostOrder,
  type HcTerminal,
  type RemoveSubtreeResult,
  type SessionTreeNode,
} from "./hc";
import { DB_PATH, HC } from "./config";
import { dbGet } from "./db";
import { log } from "./log";
import {
  archiveTerminalLog,
  bindingArtifactDir,
  ensureLoopStateForBinding,
  listBindingArtifacts,
  readLoopState,
  readResumeContext,
  saveResumeContext,
  writeLoopState,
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

/** 仅回收本绑定遗留的设备锁，不操作设备或跟随符号链接。 */
export function cleanupDeviceLocks(bindingId: number, writeLog = log): void {
  if (DB_PATH === ":memory:" || !Number.isSafeInteger(bindingId) || bindingId < 1) return;
  const root = path.join(path.dirname(DB_PATH), "device-locks");
  try {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      try {
        const owner = path.join(dir, "owner");
        if (!fs.lstatSync(owner, { throwIfNoEntry: false })?.isFile()) continue;
        const bindings = fs.readFileSync(owner, "utf8").split(/\r?\n/).filter(line => line.startsWith("binding="));
        if (bindings.length !== 1 || bindings[0] !== `binding=${bindingId}`) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        writeLog(`[device-lock] binding=${bindingId} 已回收 ${entry.name}`);
      } catch (e) {
        writeLog(`[warn] binding=${bindingId} 回收设备锁 ${entry.name} 失败: ${e}`);
      }
    }
  } catch (e) {
    writeLog(`[warn] 扫描设备锁失败: ${e}`);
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

function bindingLogTargets(row: any, terminals?: HcTerminal[] | null): Map<string, LogNodeMeta> {
  const dir = bindingArtifactDir(row.id);
  const state = readLoopState(dir);
  const all = terminals ?? hcLsAll() ?? [];
  const list = bindingTerminals(all, row.id);
  const tree = buildSessionTree(list, row.hc_session, state?.worker_terminal_id);
  const nodes = flattenSessionTree(tree);

  const targets = new Map<string, LogNodeMeta>();
  for (const n of nodes) {
    targets.set(n.address, nodeToMeta(n));
  }
  const extraSubtreeNodes = collectExactSubtreesPostOrder(list, [
    row.hc_session,
    state?.worker_terminal_id,
    state?.auto_review?.reviewer_terminal_id,
    ...list.filter(t => t.labels?.plane_binding === String(row.id) && !targets.has(t.address)).map(t => t.address),
  ]);
  for (const n of extraSubtreeNodes) {
    if (!targets.has(n.address)) targets.set(n.address, nodeToMeta(n));
  }
  for (const extra of [
    row.hc_session,
    state?.worker_terminal_id,
    state?.auto_review?.reviewer_terminal_id,
  ]) {
    if (!extra) continue;
    const hit = list.find(t => t.address === extra || t.name === extra);
    if (!hit && all.some(t => t.address === extra || t.name === extra)) continue;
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

  return targets;
}

/** 单独归档时覆盖全部登记终端，回收时仅归档实际要回收的节点。 */
export function archiveBindingSessionLogs(
  row: any, terminals?: HcTerminal[] | null, targets = bindingLogTargets(row, terminals),
): string[] {
  const dir = bindingArtifactDir(row.id);
  const archived: string[] = [];
  for (const [key, meta] of targets) {
    const r = hcReadLog(key, 400);
    if (!r.text && r.code !== 0) continue;
    archived.push(archiveTerminalLog(dir, key, r.text, meta));
  }
  return archived;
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

/** 采集最近提交 SHA、验收报告与归档日志路径，原子写入工单目录 resume.json。 */
export function saveBindingResumeSnapshot(
  row: any,
  opts?: { reason?: string; recycledAt?: number | null; terminals?: HcTerminal[] | null; note?: string },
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
    sha = state?.sha || state?.mr_fix?.commit_sha || state?.delivery?.sha || prev?.last_commit_sha || "";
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
    needs_human: Boolean(row.needs_human),
    blocked_reason: row.status === "blocked" ? row.fail_reason || state?.reason || state?.mr_fix?.last_error : undefined,
    note: opts?.note ?? prev?.note,
    report_paths: artifacts.reports.map(r => r.path),
    archived_log_paths: artifacts.archivedLogs.map(l => l.path),
    last_summary: lastSummary,
    updated_at: Date.now() / 1000,
    recycled_at: opts?.recycledAt ?? prev?.recycled_at ?? null,
    recycle_reason: opts?.reason ?? prev?.recycle_reason,
  };
  return saveResumeContext(dir, ctx);
}

/** 先归档主控树与脱离的带标签 Worker，再按子节点优先的后序顺序回收（失败保留祖先）。 */
export function cleanupBindingTerminals(
  row: any,
  terminals?: HcTerminal[] | null,
  opts?: {
    excludeIds?: Set<string>;
    includeAutoReview?: boolean;
    beforeRemove?: (targets: ReadonlyMap<string, LogNodeMeta>) => void;
    writeLog?: typeof log;
  },
): RemoveSubtreeResult {
  const all = terminals ?? hcLsAll();
  const list = all && bindingTerminals(all, row.id);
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
      ...list.filter(t => t.labels?.plane_binding === String(row.id) && !ownIds.has(t.address)
        && (includeAutoReview || (!isBindingReviewer(t, row.id) && t.address !== state?.auto_review?.reviewer_terminal_id)))
        .map(t => t.address),
      ...(includeAutoReview ? [state?.auto_review?.reviewer_terminal_id] : []),
      row.hc_session,
      state?.worker_terminal_id,
    ],
    { ownIds, excludeIds },
  );

  // 先对实际归属、未被 excludeIds 排除的节点归档日志，再执行后序清理
  const targets = new Map<string, LogNodeMeta>();
  for (const sub of subtrees) {
    for (const n of flattenSessionTree(sub)) {
      if (excludeIds?.has(n.address) || (n.name && excludeIds?.has(n.name))) continue;
      targets.set(n.address, nodeToMeta(n));
    }
  }
  archiveBindingSessionLogs(row, list, targets);
  opts?.beforeRemove?.(targets);

  const removed: string[] = [];
  const failed: RemoveSubtreeResult["failed"] = [];
  const skippedAncestors: string[] = [];

  for (const sub of subtrees) {
    const res = removeSubtreePostOrder(sub, HC, excludeIds);
    removed.push(...res.removed);
    failed.push(...res.failed);
    skippedAncestors.push(...res.skippedAncestors);
    if (!res.ok) {
      (opts?.writeLog ?? log)(`[warn] binding=${row.id} 终端子树 ${sub.address} 清理未完全成功（已保留祖先记录）`);
    }
  }
  const ok = failed.length === 0 && skippedAncestors.length === 0;
  if (ok) cleanupDeviceLocks(row.id, opts?.writeLog);
  return {
    ok,
    removed,
    failed,
    skippedAncestors,
  };
}

/** 仅归档并回收独立合并审核顶级终端及其子树，不影响主控及 Worker。 */
export function cleanupAutoReviewTerminals(
  row: any,
  terminals?: HcTerminal[] | null,
): RemoveSubtreeResult {
  const all = terminals ?? hcLsAll();
  const list = all && bindingTerminals(all, row.id);
  if (!list) {
    const target = `binding-${row.id}`;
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
    ...list.filter(t => isBindingReviewer(t, row.id)).map(t => t.address),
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

/** 准备失败时，同名分支和路径可能属于另一个工单或开发者。 */
export function hasUnclaimedWorkspace(row: { status: string; fail_reason?: string | null; started_at?: number | null }): boolean {
  return row.status === "queued" || (row.status === "closed" && row.started_at === null)
    || row.fail_reason === "no_trunk" || row.fail_reason === "repo_not_found"
    || Boolean(row.fail_reason?.startsWith("worktree_prepare_failed:"));
}

/** 从已登记的工单工作树找回主仓，兼容主仓移动并修复 Git 关联后的旧绑定。 */
function worktreeOwner(row: any): string | null {
  const wt = row.worktree_path;
  // 后缀只在入队时生成，回收核对库中的分支、目录名和 Git 的实际检出。
  const name = path.basename(wt);
  const prefix = `${row.ident}-`;
  const legacy = row.branch === `feat/${row.ident}`;
  if (!path.isAbsolute(wt) || !fs.lstatSync(wt).isDirectory()
    || !fs.lstatSync(path.join(wt, ".git"), { throwIfNoEntry: false })?.isFile()
    || (!legacy && (row.branch !== `feat/${name}` || !name.startsWith(prefix) || !/^[0-9a-f]{6}$/.test(name.slice(prefix.length))))
    || row.branch === row.trunk) return null;
  const branch = sh(["git", "-C", wt, "symbolic-ref", "HEAD"]);
  const common = sh(["git", "-C", wt, "rev-parse", "--git-common-dir"]);
  if (branch.code !== 0 || branch.stdout.trim() !== `refs/heads/${row.branch}`
    || common.code !== 0 || !common.stdout.trim()) return null;
  const gitDir = fs.realpathSync(path.resolve(wt, common.stdout.trim()));
  const repo = path.dirname(gitDir);
  if (path.basename(gitDir) !== ".git" || repo === fs.realpathSync(wt)) return null;
  if (fs.existsSync(row.repo_dir) && fs.realpathSync(row.repo_dir) !== repo) return null;
  return repo;
}

/** 只回收本次绑定的工作树。无 --force，Git 会保留有本地改动或被锁定的工作树。 */
export function recycleBindingWorktree(row: any, now: number): boolean {
  if (hasUnclaimedWorkspace(row) || !["merged", "closed"].includes(row.status)) return false;
  const dir = bindingArtifactDir(row.id);
  const state = readLoopState(dir);
  if (state?.worktree_recycled_at) return true;
  const wt = row.worktree_path;
  try {
    if (fs.lstatSync(wt, { throwIfNoEntry: false })) {
      const reused = dbGet(
        "SELECT 1 FROM work_bindings WHERE worktree_path = ? AND id != ? "
        + "AND (id > ? OR status NOT IN ('merged', 'closed')) LIMIT 1", wt, row.id, row.id,
      );
      if (reused) return false;
      const repo = worktreeOwner(row);
      if (!repo) {
        log(`[warn] binding=${row.id} 无法确认工作树归属，保留 ${wt}`);
        return false;
      }
      // 返修受阻后，远端合并或关闭的是旧版本。干净的工作树也可能有仅存在于本机的提交。
      if (state?.mr_fix?.status === "needs_human") {
        const local = sh(["git", "-C", wt, "rev-list", "-1", "HEAD", "--not", "--remotes=origin"]);
        if (local.code !== 0 || local.stdout.trim()) {
          log(`[warn] binding=${row.id} 无法确认受阻返修的提交已推送，保留 ${wt}`);
          return false;
        }
      }
      const result = sh(["git", "-C", repo, "worktree", "remove", wt], 120000);
      if (result.code !== 0 || fs.lstatSync(wt, { throwIfNoEntry: false })) {
        log(`[warn] binding=${row.id} 工作树回收失败（git exit=${result.code}），保留现场等待重试: ${wt}`);
        return false;
      }
      // 保留未合并到上游的本地提交。分支清理失败不应再次操作已回收的路径。
      const dropped = sh(["git", "-C", repo, "branch", "-d", "--", row.branch]);
      if (dropped.code !== 0) log(`[warn] binding=${row.id} 已回收工作树，保留本地分支 ${row.branch}`);
    }
    const saved = state ?? ensureLoopStateForBinding(dir, row);
    saved.worktree_recycled_at = now;
    writeLoopState(dir, saved);
    return true;
  } catch (e) {
    log(`[warn] binding=${row.id} 工作树回收异常，等待重试: ${e}`);
    return false;
  }
}

export function cleanupBindingWorkspace(row: any): boolean {
  if (row.status === "blocked" || hasUnclaimedWorkspace(row)) return false;
  cleanupTmpArtifacts(row.ident);
  cleanupDeviceLocks(row.id);
  return recycleBindingWorktree(row, Date.now() / 1000);
}
