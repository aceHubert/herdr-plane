/** 配置：环境变量与 .env / .env.local（路径由 LaunchAgent / systemd unit 的 HERDR_ENV_FILE 注入），本模块是所有模块的唯一常量来源。 */
import os from "node:os";
import path from "node:path";
import { loadEnvFile } from "./env-file";

export const ENV_FILES = loadEnvFile();
const env = Bun.env;
const expand = (p: string) => p.replace(/^~(?=\/|$)/, os.homedir());
const intEnv = (key: string, dft: number) => {
  const v = parseInt(env[key] ?? "", 10);
  return Number.isFinite(v) ? v : dft;
};

export const DB_PATH = expand(env.QUEUE_DB ?? "~/.local/share/herdr-queue/jobs.db");
export const ARTIFACTS_ROOT = expand(env.ARTIFACTS_ROOT ?? path.join(path.dirname(DB_PATH), "artifacts"));
export const WORKSPACE_ROOT = expand(env.WORKSPACE_ROOT ?? "~/Projects");
export const WORKTREES_ROOT = path.join(WORKSPACE_ROOT, ".worktrees");
export const PORT = intEnv("PORT", 8901);
export const HOST = process.env.HOST || "127.0.0.1";

// 历史项目分组目录（冒号分隔）：仓库不在 WORKSPACE_ROOT 平铺时，先在这些根下递归搜索。
// 解析顺序：WORKSPACE_ROOT/<name> → SEARCH_ROOTS 搜索（按 .git remote 匹配，目录名可不同；遇 .git 即停、命中取最浅）
// → 都没有才从 GitLab clone。
export const SEARCH_ROOTS = (env.SEARCH_ROOTS ?? "")
  .split(":").map(s => s.trim()).filter(Boolean).map(expand);
export const SEARCH_MAX_DEPTH = intEnv("SEARCH_MAX_DEPTH", 3);

export const PLANE_URL = (env.PLANE_URL ?? "").replace(/\/+$/, "");
export const TARGET_LABEL = env.TARGET_LABEL ?? "agent-ready";

/**
 * Plane Webhook 本地筛选（对标云版 Webhook 的 Filters；社区版只能 workspace 级全量投递）：
 * JSON 对象，维度之间 AND、维度内多值 OR，不写的维度不限制。配置后 Webhook 与兜底巡检都只处理通过筛选的工单。
 * 目前支持 projects（项目 UUID 数组）；写了不支持的维度会在启动时抛错，避免误以为已生效。
 */
export type WebhookFilter = { projects: string[] };

function loadWebhookFilter(): WebhookFilter {
  const raw = (env.PLANE_WEBHOOK_FILTER ?? "").trim();
  if (!raw) return { projects: [] };
  const obj = JSON.parse(raw);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error('PLANE_WEBHOOK_FILTER 必须是 JSON 对象，例如 {"projects":["<项目UUID>"]}');
  }
  const unknown = Object.keys(obj).filter(k => k !== "projects");
  if (unknown.length) {
    throw new Error(`PLANE_WEBHOOK_FILTER 不支持的筛选维度：${unknown.join(", ")}（目前支持 projects）`);
  }
  const projects = obj.projects ?? [];
  if (!Array.isArray(projects) || projects.some((s: unknown) => typeof s !== "string")) {
    throw new Error("PLANE_WEBHOOK_FILTER 的 projects 必须是字符串数组");
  }
  return { projects: projects.map((s: string) => s.trim()).filter(Boolean) };
}
export const PLANE_WEBHOOK_FILTER = loadWebhookFilter();

/** 工单所属项目是否通过筛选的 projects 维度（空 project id 不通过）；未配置该维度则全部通过。 */
export function matchWebhookFilter(projectId: string): boolean {
  const projects = PLANE_WEBHOOK_FILTER.projects;
  return !projects.length || projects.includes(projectId);
}

export const GITLAB_URL = (env.GITLAB_URL ?? "").replace(/\/+$/, "");
export const GITLAB_TOKEN = env.GITLAB_TOKEN ?? "";            // 开发角色 PAT（需 api）：clone URL 搜索、项目查询、创建 MR 与 MR 对账
export const GITLAB_MERGE_TOKEN = env.GITLAB_MERGE_TOKEN ?? ""; // 审核角色 PAT：独立审核查询、评论与合并；单角色留空回退 GITLAB_TOKEN
export const GITLAB_WEBHOOK_TOKEN = env.GITLAB_WEBHOOK_TOKEN ?? "";
export const GITLAB_GROUP = env.GITLAB_GROUP ?? "";             // 可选：固定群组则免搜索直接拼 SSH 地址
// GitLab 主动拉取间隔（秒）：0=关闭（默认，Webhook 可达时不发额外请求）；>0 时定时拉取活跃 MR 的合并/关闭状态与评论。
export const GITLAB_POLL_INTERVAL_SEC = Math.max(0, intEnv("GITLAB_POLL_INTERVAL_SEC", 0));

export const DEFAULT_TEMPLATE = env.DEFAULT_TEMPLATE ?? "plane-worker";
export const APP_TEMPLATE = env.APP_TEMPLATE ?? "app-worker";
export const REVIEW_TEMPLATE = env.REVIEW_TEMPLATE ?? "review-worker";
export const MERGE_REVIEW_TEMPLATE = env.MERGE_REVIEW_TEMPLATE ?? "merge-reviewer";

// 启动命令按角色配置，不与模板一对一：plane-worker 与 app-worker 共用 EXECUTION_WORKER_COMMAND。
// 模板在自己的 command 里用 {{变量名}} 引用，安装时由 scripts/install-herdr-templates.ts 替换。
export const EXECUTION_WORKER_COMMAND = (env.EXECUTION_WORKER_COMMAND ?? "").trim();
export const REVIEW_WORKER_COMMAND = (env.REVIEW_WORKER_COMMAND ?? "").trim();
export const MERGE_REVIEWER_COMMAND = (env.MERGE_REVIEWER_COMMAND ?? "").trim();

export const MAX_APP_CONCURRENT = intEnv("MAX_APP_CONCURRENT", 1);
export const MAX_GENERAL_CONCURRENT = intEnv("MAX_GENERAL_CONCURRENT", 3);
export const MAX_WORKING_SECONDS = intEnv("MAX_WORKING_SECONDS", 10800);     // 工单执行时限（含返修）：只计会话树有 Agent 处于 working 的时间，停摆期间暂停
export const WORKER_IDLE_TIMEOUT_SECONDS = Math.max(0, intEnv("WORKER_IDLE_TIMEOUT_SECONDS", 900)); // MR 交付后主会话空闲保留窗口（0=立即回收）
export const MAX_REVIEW_SECONDS = intEnv("MAX_REVIEW_SECONDS", 900);         // 单轮验收上限
export const MAX_REVIEW_ROUNDS = intEnv("MAX_REVIEW_ROUNDS", 3);             // 1 次初始 + 2 次返修
export const MAX_REVIEW_ERRORS = intEnv("MAX_REVIEW_ERRORS", 2);             // 验收异常重拉上限，不占轮次
export const BOOT_GRACE_SEC = intEnv("BOOT_GRACE_SEC", 30);            // 启动宽限期，防误判死亡
export const REVIEW_TRIGGER_KEYWORD = env.REVIEW_TRIGGER_KEYWORD ?? "@plane";
export const REVIEW_DEBOUNCE_SEC = intEnv("REVIEW_DEBOUNCE_SEC", 15);
export const POLL_INTERVAL = intEnv("POLL_INTERVAL", 10);
export const STALL_NOTIFY_DELAY_SEC = Math.max(0, intEnv("STALL_NOTIFY_DELAY_SEC", 30));
export const STALL_RELEASE_SEC = Math.max(0, intEnv("STALL_RELEASE_SEC", 300)); // 停摆持续多久后 working 绑定不再占用并发槽（0=立即释放）
export const STALL_MAX_SECONDS = Math.max(0, intEnv("STALL_MAX_SECONDS", 21600)); // 单次停摆多久后按超时收口，应长于额度限制的恢复窗口（0=不收口）

// 独立合并审核（auto-merge-review）：纯全局开关，默认关闭；逐轮状态只写 state.json。
export const AUTO_MERGE_ENABLED = (env.AUTO_MERGE_ENABLED ?? "0") === "1";
export const AUTO_MERGE_DELAY_SEC = Math.max(0, intEnv("AUTO_MERGE_DELAY_SEC", 300));
export const AUTO_MERGE_MAX_ROUNDS = Math.max(1, intEnv("AUTO_MERGE_MAX_ROUNDS", 2));
export const AUTO_MERGE_REVIEW_TIMEOUT_SEC = Math.max(0, intEnv("AUTO_MERGE_REVIEW_TIMEOUT_SEC", 900));
export const AUTO_MERGE_CI_GRACE_SEC = Math.max(0, intEnv("AUTO_MERGE_CI_GRACE_SEC", 15));
export const MAX_MERGE_REVIEW_CONCURRENT = Math.max(1, intEnv("MAX_MERGE_REVIEW_CONCURRENT", 1));
export const AUTO_MERGE_DELETE_SOURCE_BRANCH = (env.AUTO_MERGE_DELETE_SOURCE_BRANCH ?? "1") !== "0";
export const LOG_RAW_PAYLOAD = (env.LOG_RAW_PAYLOAD ?? "1") === "1";  // 联调期记录原始 payload
export const HC = env.HC_BIN ?? "hc";
export const PATROL_INTERVAL_MS = Math.max(0, (Number(env.PATROL_INTERVAL_MIN) || 60)) * 60_000;

// 通知（src/mr-notify.ts）：渠道凭据（FEISHU_WEBHOOK、EMAIL_* 等）由 src/notify.ts 直接读取环境变量，配置了即发送。
export const NOTIFY_EVENT_NAMES = ["delivered", "fix_done", "fix_needs_human", "failed", "blocked", "merged", "closed", "auto_merge_needs_human"] as const;
export type NotifyEvent = typeof NOTIFY_EVENT_NAMES[number];
export const NOTIFY_DEFAULT_EVENTS: NotifyEvent[] = ["delivered", "fix_done", "fix_needs_human", "failed", "blocked", "auto_merge_needs_human"];
/** 启用的通知事件，逗号分隔；未设置时取默认值，未知名称忽略。 */
export const NOTIFY_EVENTS = new Set<NotifyEvent>(
  env.NOTIFY_EVENTS === undefined
    ? NOTIFY_DEFAULT_EVENTS
    : env.NOTIFY_EVENTS.split(",").map(s => s.trim())
      .filter((s): s is NotifyEvent => (NOTIFY_EVENT_NAMES as readonly string[]).includes(s)),
);
/**
 * 通知模板目录：.env 所在仓库的 templates/notify/（与 .env 一样原地使用，不复制）。
 * 未加载 .env 时为空，缺失的文件回退到打包进 bundle 的内置模板。
 */
const BASE_ENV_FILE = ENV_FILES.at(-1);
export const NOTIFY_TEMPLATE_DIR = BASE_ENV_FILE ? path.join(path.dirname(BASE_ENV_FILE), "templates", "notify") : "";

export const BINDING_RE = /Plane-Binding:\s*(\d+)/;
export const SAFE_REPO_RE = /^[a-zA-Z0-9._-]+$/;

export type WsCfg = { slug: string; secret: string; apiKey: string; id: string };

function loadWorkspaces(): Map<string, WsCfg> {
  const map = new Map<string, WsCfg>();
  const raw = (env.PLANE_WORKSPACES ?? "").trim();
  if (raw) {
    for (const [key, cfg] of Object.entries<any>(JSON.parse(raw))) {
      const secret = cfg?.secret ?? "";
      const apiKey = cfg?.api_key ?? cfg?.apiKey ?? "";
      if (!cfg || !(secret || apiKey)) continue;
      map.set(key, {
        slug: cfg.slug ?? key,
        secret,
        apiKey,
        id: cfg.id ?? "",
      });
    }
  } else if (env.PLANE_WORKSPACE) {
    map.set(env.PLANE_WORKSPACE, {
      slug: env.PLANE_WORKSPACE,
      secret: env.PLANE_WEBHOOK_SECRET ?? "",
      apiKey: env.PLANE_API_KEY ?? "",
      id: "",
    });
  }
  return map;
}
export const WORKSPACES = loadWorkspaces();
