/**
 * 工单与 MR 状态通知：配置了凭据的渠道都发送（飞书、钉钉、企业微信、Telegram、邮件、PushPlus、Server 酱），
 * 每个渠道按事件独立去重领取后异步发送，失败只记日志与 notifications 表，不影响调度。
 * 发送由 src/notify.ts 完成；本模块负责事件过滤、去重、上下文组装和按渠道渲染。
 */
import fs from "node:fs";
import path from "node:path";
import { NOTIFY_EVENTS, NOTIFY_TEMPLATE_DIR, PLANE_URL, WORKSPACES, type NotifyEvent } from "./config";
import { dbAll, dbGet, dbRun } from "./db";
import { log } from "./log";
import { NotificationKit, configuredChannels, type Channel, type NotifyMessage } from "./notify";
import { getPlaneWorkItemAssignees } from "./plane";
import { bindingArtifactDir, parseStage2Report, readLoopState, type ReviewLoopState } from "./review_protocol";
import autoMergeNeedsHumanTpl from "../templates/notify/auto_merge_needs_human.md" with { type: "text" };
import blockedTpl from "../templates/notify/blocked.md" with { type: "text" };
import closedTpl from "../templates/notify/closed.md" with { type: "text" };
import deliveredTpl from "../templates/notify/delivered.md" with { type: "text" };
import deliveryBlockedTpl from "../templates/notify/delivery_blocked.md" with { type: "text" };
import failedTpl from "../templates/notify/failed.md" with { type: "text" };
import fixDoneTpl from "../templates/notify/fix_done.md" with { type: "text" };
import fixNeedsHumanTpl from "../templates/notify/fix_needs_human.md" with { type: "text" };
import mergedTpl from "../templates/notify/merged.md" with { type: "text" };

/** 内置默认模板：模板目录缺少对应文件时使用。 */
export const BUILTIN_TEMPLATES: Record<NotifyEvent, string> = {
  delivered: deliveredTpl,
  delivery_blocked: deliveryBlockedTpl,
  fix_done: fixDoneTpl,
  fix_needs_human: fixNeedsHumanTpl,
  failed: failedTpl,
  blocked: blockedTpl,
  merged: mergedTpl,
  closed: closedTpl,
  auto_merge_needs_human: autoMergeNeedsHumanTpl,
};

/** 正文按 Markdown 渲染的渠道；其余渠道收到转换后的纯文本。 */
const MARKDOWN_CHANNELS = new Set<Channel>(["feishu", "serverPush"]);

export class TemplateError extends Error {}

// 飞书卡片按 Markdown 渲染：动态文本不得插入标签、链接或伪造 @。
export const escapeMarkdown = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/[\\`*_{}\[\]()!#|~]/g, "\\$&");

/** 只接受 http/https 且不含空白、括号、尖括号的链接，避免破坏 Markdown 链接语法。 */
export function safeUrl(value: unknown): string {
  const text = String(value ?? "").trim();
  if (!text || /[\s()<>\[\]]/.test(text)) return "";
  try {
    const url = new URL(text);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch { return ""; }
}

/**
 * 渲染模板：`{{var}}` 替换，`{{#flag}}…{{/flag}}` 条件为真时保留，`{{^flag}}…{{/flag}}` 条件为假时保留。
 * 独占一行的控制标记不占行；未知变量或标记抛出 TemplateError。不支持同名嵌套。
 */
export function renderTemplate(template: string, values: Record<string, string>, flags: Record<string, boolean>): string {
  let text = template.replace(/\r\n/g, "\n").replace(/^[ \t]*({{[#^/][\w.]+}})[ \t]*(?:\n|$)/gm, "$1");
  const section = /{{([#^])([\w.]+)}}([\s\S]*?){{\/\2}}/g;
  for (let prev = ""; prev !== text;) {
    prev = text;
    text = text.replace(section, (_, kind: string, name: string, block: string) => {
      if (!Object.hasOwn(flags, name)) throw new TemplateError(`未知条件 ${name}`);
      return (kind === "#") === flags[name] ? block : "";
    });
  }
  if (/{{[#^/]/.test(text)) throw new TemplateError("条件标记未闭合");
  text = text.replace(/{{([\w.]+)}}/g, (_, key: string) => {
    if (!Object.hasOwn(values, key)) throw new TemplateError(`未知变量 ${key}`);
    return values[key];
  });
  return text.replace(/\n(?:[ \t]*\n){2,}/g, "\n\n").trim();
}

/** 首行为卡片标题（纯文本，不转义），其余为 Markdown 正文（动态文本已转义）。 */
export function renderMessage(template: string, raw: Record<string, string>, urls: Record<string, string>,
  flags: Record<string, boolean>): { title: string; content: string } {
  const source = template.replace(/\r\n/g, "\n").replace(/^\n+/, "");
  const nl = source.indexOf("\n");
  const titleSrc = nl < 0 ? source : source.slice(0, nl);
  const bodySrc = nl < 0 ? "" : source.slice(nl + 1);
  const plain = { ...raw, ...urls };
  const escaped: Record<string, string> = { ...urls };
  for (const [k, v] of Object.entries(raw)) escaped[k] = escapeMarkdown(v);
  const title = renderTemplate(titleSrc, plain, flags).replace(/\s+/g, " ").trim();
  const content = renderTemplate(bodySrc, escaped, flags);
  if (!title || !content) throw new TemplateError("标题或正文为空");
  return { title, content };
}

/**
 * 把模板源码中的 Markdown 标记转成纯文本：链接写成「文字 地址」，去掉粗体与行内代码标记。
 * 在变量替换之前对模板执行，动态文本保持原样。
 */
export function markdownToPlain(template: string): string {
  return template
    .replace(/\[([^\]\n]*)\]\(([^)\s]*)\)/g, (_, label: string, url: string) => url ? `${label} ${url}` : label)
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1");
}

/** 同一模板渲染出两种正文：Markdown（动态文本已转义）与纯文本（原样）。 */
export function renderVariants(template: string, raw: Record<string, string>, urls: Record<string, string>,
  flags: Record<string, boolean>): { title: string; markdown: string; plain: string } {
  const md = renderMessage(template, raw, urls, flags);
  const source = template.replace(/\r\n/g, "\n").replace(/^\n+/, "");
  const nl = source.indexOf("\n");
  const plain = renderTemplate(markdownToPlain(nl < 0 ? "" : source.slice(nl + 1)), { ...raw, ...urls }, flags)
    .replace(/[ \t]+$/gm, "");
  return { title: md.title, markdown: md.content, plain: plain || md.content };
}

/** 邮件收件人：EMAIL_TO，逗号分隔（与 newapi-check-in 一致）。 */
export function emailRecipients(env: Record<string, string | undefined>): string[] {
  return String(env.EMAIL_TO ?? "").split(",").map(s => s.trim()).filter(Boolean);
}

export type NotifyDetail = {
  /** 事件内区分同一绑定多次发生的标识（MR IID、返修批次、启动时间等）。 */
  key: string | number;
  planeClosed?: boolean;
  /** 可选覆盖的 Plane 负责人显示名（多人用「、」拼接）；省略时在后台发送前实时从 Plane 查询。 */
  assignee?: string;
  /** blocked 事件的终端地址、名称，以及 blocked 或 delivery_blocked 的原因。 */
  terminalId?: string;
  terminalName?: string;
  blockedReason?: string;
  /** auto_merge_needs_human 事件：独立审核轮次、原因与 SHA。 */
  autoReviewRound?: number;
  autoReviewReason?: string;
  autoReviewSha?: string;
};

export type BindingRow = Record<string, any>;

const PHASE_LABELS: Record<string, string> = {
  developing: "主控调度与开发",
  fixing: "主控验收返修",
  blocked: "交付受阻",
  ready_to_publish: "待发布交付",
  delivered: "已交付",
};

function truncateText(text: string, maxChars = 400): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!normalized || normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars).trimEnd()}…`;
}

function extractMarkdownSection(content: string, name: string): string {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let active = false;
  for (const line of lines) {
    const m = line.trim().match(/^##\s+(.+?)\s*$/);
    if (m) {
      active = m[1].toUpperCase() === name.toUpperCase();
      continue;
    }
    if (active) out.push(line);
  }
  return out.join("\n").trim();
}

/** 从本地验收报告提取 ## ISSUES（无阻塞项时回退 ## SUMMARY），只读不抛错。 */
export function extractReviewIssues(reportPath: string | undefined, maxChars = 400): string {
  const file = String(reportPath ?? "").trim();
  if (!file) return "";
  let content = "";
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
  const parsed = parseStage2Report(content);
  const issues = (parsed.ok ? parsed.issues : extractMarkdownSection(content, "ISSUES")).trim();
  const summary = (parsed.ok ? parsed.summary : extractMarkdownSection(content, "SUMMARY")).trim();
  const hasRealIssues = Boolean(issues && !/^(?:-\s*)?none$/i.test(issues));
  return truncateText(hasRealIssues ? issues : summary, maxChars);
}

function resolveStageLabel(event: NotifyEvent, state: ReviewLoopState | null, row: BindingRow): string {
  switch (event) {
    case "delivered": return "主控验收";
    case "delivery_blocked": return row.mr_iid == null ? "首次交付" : "MR 评论返修";
    case "fix_done":
    case "fix_needs_human": return "MR 评论返修（主控验收）";
    case "auto_merge_needs_human": return "独立合并审核（merge-reviewer）";
    default: {
      const phase = state?.phase || String(row.fail_reason || "").split(":")[1] || "";
      return PHASE_LABELS[phase] || "调度/执行";
    }
  }
}

const WORKER_EXIT_LABELS: Record<string, string> = {
  exited: "主控终端已退出且未生成对应 MR",
  killed: "主控终端被强制终止",
  server_stop: "herdr-core 服务停止导致终端中断",
  error: "主控终端运行异常退出",
  missing: "主控终端已丢失",
  gone: "主控终端已丢失",
};

const MR_FIX_REASON_LABELS: Record<string, string> = {
  worker_exited: "主控终端已退出，未完成返修交付",
  fix_timeout: "返修有效执行时长超过上限",
  stall_timeout: "返修停摆超时（无 Agent 处于工作状态）",
  exhausted: "返修验收达到轮次上限仍未通过",
};

/** 将内部 fail_reason 机器码翻译为可读中文说明，并括注原码方便检索日志。 */
export function formatFailReason(rawReason: string): string {
  const code = rawReason.trim();
  if (!code) return "";
  if (code === "repo_not_found") return `未找到对应 GitLab 仓库或本地克隆失败（${code}）`;
  if (code === "no_trunk") return `无法确定仓库默认主分支（${code}）`;
  if (code === "worker_spawn_failed") return `启动主控终端失败（${code}）`;
  if (code === "mr_fix_worktree_missing") return `原 worktree 目录已不存在，无法续接返修（${code}）`;
  if (code.startsWith("worktree_prepare_failed:")) {
    const detail = code.slice("worktree_prepare_failed:".length).trim();
    return detail ? `准备 worktree 失败：${detail}` : `准备 worktree 失败（${code}）`;
  }
  const parts = code.split(":");
  const kind = parts[0];
  if (kind === "worker_exited") {
    const rootReason = parts[2] || "";
    const msg = WORKER_EXIT_LABELS[rootReason] || "主控终端退出且未生成对应 MR";
    return `${msg}（${code}）`;
  }
  if (kind === "stall_timeout") return `停摆超时，无 Agent 处于工作状态超过上限（${code}）`;
  if (kind === "working_timeout") return `有效执行时长超过上限（${code}）`;
  if (kind === "mr_fix_needs_human") {
    const sub = parts.slice(1).join(":");
    const msg = MR_FIX_REASON_LABELS[sub] || "返修未完成";
    return `${msg}（${code}）`;
  }
  return code;
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
}

/** 从工单归档日志目录读取最新终端日志的末尾若干行，只读不抛错。 */
export function extractLatestLogTail(artifactDir: string, maxLines = 6, maxChars = 350): string {
  const logsDir = path.join(artifactDir, "logs");
  let entries: string[];
  try {
    entries = fs.readdirSync(logsDir).filter((f) => f.endsWith(".log"));
  } catch {
    return "";
  }
  if (!entries.length) return "";
  let latestFile = "";
  let latestMtime = -1;
  for (const name of entries) {
    const full = path.join(logsDir, name);
    try {
      const mtime = fs.statSync(full).mtimeMs;
      if (mtime >= latestMtime) {
        latestMtime = mtime;
        latestFile = full;
      }
    } catch { /* 忽略并发删除的日志文件 */ }
  }
  if (!latestFile) return "";
  let raw = "";
  try {
    raw = fs.readFileSync(latestFile, "utf8");
  } catch {
    return "";
  }
  const lines = stripAnsi(raw).split("\n").map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  if (!lines.length) return "";
  return truncateText(lines.slice(-maxLines).join("\n"), maxChars);
}

/** 组装模板变量：只读本地 work_bindings 行与工单目录 state.json，不访问 GitLab/Plane。 */
export function buildContext(row: BindingRow, event: NotifyEvent, detail: NotifyDetail, artifactsRoot?: string) {
  const artifactDir = artifactsRoot ? bindingArtifactDir(row.id, artifactsRoot) : bindingArtifactDir(row.id);
  const state = readLoopState(artifactDir);
  const fix = state?.mr_fix ?? null;
  // 返修受阻时只展示本批验收记录，避免把上次已推送的提交当成本地进度。
  const isFix = event === "fix_done" || event === "fix_needs_human"
    || (event === "delivery_blocked" && row.mr_iid != null);
  const latest = isFix ? fix?.history?.at(-1) : state?.history?.at(-1);
  const sha = isFix ? fix?.commit_sha || latest?.sha || ""
    : (event === "delivery_blocked" ? state?.sha : state?.delivery?.sha) || "";
  const autoReview = state?.auto_review ?? null;
  const slug = WORKSPACES.get(row.plane_workspace)?.slug || row.plane_workspace || "";
  const workUrl = PLANE_URL && slug && row.plane_project_id && row.work_item_id
    ? `${PLANE_URL}/${slug}/projects/${row.plane_project_id}/issues/${row.work_item_id}/` : "";
  const assignee = String(detail.assignee ?? "").trim();
  const reviewIssues = event === "delivery_blocked" || event === "fix_needs_human"
    ? extractReviewIssues(isFix ? latest?.report_path : state?.report || latest?.report_path)
    : "";
  const autoReason = String(detail.autoReviewReason || autoReview?.feedback || row.fail_reason || "");
  const rawAutoFeedback = truncateText(String(autoReview?.feedback ?? ""));
  const autoFeedback = rawAutoFeedback && rawAutoFeedback !== autoReason.trim() ? rawAutoFeedback : "";
  const rawFailReason = String(row.fail_reason || fix?.last_error || "");
  const failReason = formatFailReason(rawFailReason);
  const failDetail = (event === "failed" || event === "fix_needs_human")
    ? truncateText(String(
      (event === "fix_needs_human" ? fix?.last_error : state?.last_error)
      || extractLatestLogTail(artifactDir),
    ), 350)
    : "";
  const effectiveFailDetail = failDetail && failDetail !== rawFailReason.trim() && failDetail !== failReason
    ? failDetail
    : "";
  const raw: Record<string, string> = {
    "binding.id": String(row.id ?? ""),
    "worktree": String(row.worktree_path ?? ""),
    "work.ident": String(row.ident ?? ""),
    "work.title": String(row.prompt_title || row.ident || ""),
    "work.assignee": assignee,
    "repo": String(row.repo_name ?? ""),
    "branch": String(row.branch ?? ""),
    "trunk": String(row.trunk ?? ""),
    "mr.iid": row.mr_iid == null ? "" : String(row.mr_iid),
    "commit.shortSha": sha.slice(0, 8),
    "stage": resolveStageLabel(event, state, row),
    "review.round": String((event === "delivered" ? state?.delivery?.round : latest?.round) ?? ""),
    "review.issues": reviewIssues,
    "fix.batchId": String(fix?.batch_id ?? ""),
    "fix.noteCount": String(fix?.note_ids?.length ?? 0),
    "status": String(row.status ?? ""),
    "failReason": failReason,
    "failDetail": effectiveFailDetail,
    "terminal.id": String(detail.terminalId || row.hc_session || ""),
    "terminal.name": String(detail.terminalName || row.hc_session || "-"),
    "blocked.reason": String(detail.blockedReason || row.fail_reason || (event === "delivery_blocked"
      ? (isFix ? fix?.last_error : state?.reason) || "交付受阻，等待人工处理"
      : "终端暂停，等待人工介入")),
    "autoReview.round": String(detail.autoReviewRound ?? autoReview?.round ?? ""),
    "autoReview.reason": autoReason,
    "autoReview.feedback": autoFeedback,
    "autoReview.sha": String(detail.autoReviewSha || autoReview?.head_sha || ""),
    "autoReview.status": String(autoReview?.status ?? ""),
  };
  const mrUrl = safeUrl(row.mr_url);
  const urls = { "work.url": safeUrl(workUrl), "mr.url": mrUrl };
  const flags = {
    needsHuman: Number(row.needs_human ?? 0) === 1,
    planeClosed: Boolean(detail.planeClosed),
    hasMr: Boolean(row.mr_iid != null && String(row.mr_iid) !== "" && mrUrl),
    hasAssignee: Boolean(assignee),
    hasCommit: Boolean(sha),
    hasDelivery: Boolean(state?.delivery?.round),
    hasReviewIssues: Boolean(reviewIssues),
    hasAutoReviewFeedback: Boolean(autoFeedback),
    hasFailDetail: Boolean(effectiveFailDetail),
  };
  return { raw, urls, flags };
}

/** 读取模板目录中的文件，目录未知、文件缺失或不可读时回退内置模板。 */
export function loadTemplate(event: NotifyEvent, dir = NOTIFY_TEMPLATE_DIR): string {
  if (!dir) return BUILTIN_TEMPLATES[event];
  const file = path.join(dir, `${event}.md`);
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e: any) {
    if (e?.code !== "ENOENT") log(`[notify] 模板 ${file} 读取失败，使用内置模板`);
    return BUILTIN_TEMPLATES[event];
  }
}

export type NotifierDeps = {
  env?: Record<string, string | undefined>;
  kit?: Pick<NotificationKit, "pushMessage">;
  events?: Set<NotifyEvent>;
  templateDir?: string;
  artifactsRoot?: string;
  now?: () => number;
  fetchAssignees?: (wsKey: string, projectId: string, workItemId: string) => Promise<string[]>;
};

let defaultKit: NotificationKit | null = null;
const kitFor = (deps: NotifierDeps) => deps.kit
  ?? (defaultKit ??= new NotificationKit({ env: process.env, timeoutMs: 10_000 }));

/**
 * 通知某绑定发生的事件：发送到所有配置了凭据的渠道。事件未启用或没有任何渠道时返回 null；
 * 每个渠道按 (去重键, 渠道) 同步领取，均已有记录时返回 null；否则返回发送 Promise（调用方无需等待，内部不抛错）。
 */
export function notifyBinding(row: BindingRow | null | undefined, event: NotifyEvent, detail: NotifyDetail,
  deps: NotifierDeps = {}): Promise<void> | null {
  if (!row) return null;
  const env = deps.env ?? process.env;
  if (!(deps.events ?? NOTIFY_EVENTS).has(event)) return null;
  const channels = configuredChannels(env);
  if (!channels.length) return null;
  const now = deps.now ?? (() => Date.now() / 1000);
  const dedupKey = `${event}:${row.id}:${detail.key}`;
  const claimed: Channel[] = [];
  for (const channel of channels) {
    try {
      const r = dbRun(
        "INSERT OR IGNORE INTO notifications (binding_id, event, dedup_key, channel, status, created_at) "
        + "VALUES (?, ?, ?, ?, 'sending', ?)",
        row.id, event, dedupKey, channel, now(),
      );
      if (Number(r?.changes ?? 0)) claimed.push(channel);
    } catch (e) {
      log(`[notify] event=${event} binding=${row.id} channel=${channel} 领取失败（${e}），跳过`);
    }
  }
  if (!claimed.length) return null;

  const finish = (channel: Channel, status: string, code: string) => {
    try {
      dbRun("UPDATE notifications SET status = ?, code = ?, finished_at = ? WHERE dedup_key = ? AND channel = ? AND status = 'sending'",
        status, code, now(), dedupKey, channel);
    } catch { /* 记录回写失败不影响调度 */ }
    log(`[notify] event=${event} binding=${row.id} key=${dedupKey} channel=${channel} status=${status}${code ? ` code=${code}` : ""}`);
  };

  return (async () => {
    let assignee = detail.assignee;
    if (assignee === undefined && row.plane_workspace && row.plane_project_id && row.work_item_id) {
      try {
        const names = await (deps.fetchAssignees ?? getPlaneWorkItemAssignees)(
          String(row.plane_workspace),
          String(row.plane_project_id),
          String(row.work_item_id),
        );
        assignee = names.filter(Boolean).join("、");
      } catch {
        assignee = "";
      }
    }
    let message: { title: string; markdown: string; plain: string };
    try {
      const { raw, urls, flags } = buildContext(row, event, { ...detail, assignee }, deps.artifactsRoot);
      message = renderVariants(loadTemplate(event, deps.templateDir), raw, urls, flags);
    } catch {
      for (const channel of claimed) finish(channel, "failed", "INVALID_MESSAGE");
      return;
    }
    const to = emailRecipients(env);
    const factory = (channel: Channel): NotifyMessage => ({
      title: message.title,
      content: MARKDOWN_CHANNELS.has(channel) ? message.markdown : message.plain,
      msgType: "text",
      ...(channel === "email" ? { to } : {}),
    });
    let results: Awaited<ReturnType<NotificationKit["pushMessage"]>> = [];
    try {
      results = await kitFor(deps).pushMessage(factory, { channels: claimed });
    } catch { /* 按结果不明处理 */ }
    for (const channel of claimed) {
      const result = results.find(r => r.channel === channel);
      if (!result) finish(channel, "unknown", "NOTIFY_FAILED");
      else finish(channel, result.status, "code" in result ? result.code : "");
    }
  })();
}

export function hasNotified(bindingId: number, event: NotifyEvent, key: string | number): boolean {
  const dedupKey = `${event}:${bindingId}:${key}`;
  try {
    return Boolean(dbGet("SELECT 1 AS ok FROM notifications WHERE dedup_key = ? LIMIT 1", dedupKey));
  } catch {
    return false;
  }
}

/** 启动时提示上次进程中断遗留的 sending 记录：结果不明，不自动重发。 */
export function reportStaleNotifications(): void {
  try {
    const rows = dbAll("SELECT dedup_key FROM notifications WHERE status = 'sending'");
    if (rows.length) {
      log(`[notify] 有 ${rows.length} 条通知停留在 sending（上次进程中断，结果不明，不会重发）：`
        + rows.slice(0, 5).map(r => r.dedup_key).join(", "));
    }
  } catch { /* 表不存在等情况忽略 */ }
}
