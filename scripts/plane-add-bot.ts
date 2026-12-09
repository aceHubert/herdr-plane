#!/usr/bin/env bun
/**
 * 把 Plane 的机器人账号加入指定项目（新建 Plane 项目后由项目管理员执行一次）。
 *
 * Plane 的项目权限不继承 workspace 角色：账号有该项目的成员记录才能读写工单。新项目默认只有创建者有权限，
 * 守护进程的机器人账号不在其中，处理该项目的工单会 403。机器人账号在网页的成员管理里不显示（成员列表与选人框
 * 都过滤机器人），MCP 的 add_to_project 走的新版接口在自托管 v1.5.x 上返回 404，所以由本脚本以项目管理员身份
 * 调用外部接口加入。
 *
 * 这是给管理员用的独立工具，不是 plane-herdr 的一部分：不引用守护进程的模块，守护进程也不调用它。
 * 管理员令牌只来自命令行（--api-key 或标准输入），不从环境变量读取；Plane 地址与 workspace 复用守护进程的环境变量
 * PLANE_URL、PLANE_WORKSPACE（在仓库目录下运行时取自 .env），也可以用 --url、--workspace 覆盖。
 *
 * 用法：bun scripts/plane-add-bot.ts --api-key <管理员令牌> <项目标识、名称或 UUID> [更多项目...]
 *      bun scripts/plane-add-bot.ts --api-key <管理员令牌> --all
 *      bun scripts/plane-add-bot.ts --api-key <管理员令牌> --workspace <slug> <项目...>    环境里配置了多个 workspace 时用它指定
 * 选项：--api-key <令牌|->          项目管理员本人的个人访问令牌；写 - 时从标准输入读取（令牌不进 shell 历史）
 *       --url <Plane 地址>          默认取环境变量 PLANE_URL
 *       --workspace <slug>          默认取环境变量 PLANE_WORKSPACE；配置了 PLANE_WORKSPACES 且只有一个时取它，多个时必须指定
 *       --member <UUID|名称>        要加入的账号，默认取 workspace 里唯一的机器人账号（邮箱 bot_user_… 开头）
 *       --role admin|member|guest   项目内角色，默认 admin，与已有项目里机器人的角色一致
 *       --dry-run                   只检查不修改
 *
 * 幂等：账号已在项目里的直接跳过；加入后重读项目成员确认；任一项目失败时退出码为 1，参数错误为 2。
 */
type FetchLike = typeof fetch;
type PlaneResponse = { status: number; data: any };
type Account = { id: string; name: string };
type Ctx = { url: string; slug: string; apiKey: string; fetchImpl: FetchLike };

const TAG = "[plane-add-bot]";
const TIMEOUT_MS = 15000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Plane 项目内三档角色的数值，与网页成员管理里的一致
const ROLES = { guest: 5, member: 15, admin: 20 } as const;
type RoleName = keyof typeof ROLES;
const DEFAULT_ROLE: RoleName = "admin";
// 种子机器人账号在 workspace 成员列表里没有标记字段，按邮箱前缀识别（邮箱形如 bot_user_...@主机）
const BOT_EMAIL_RE = /^bot_user_/i;

const USAGE = [
  "用法：bun scripts/plane-add-bot.ts --api-key <管理员令牌> <项目标识、名称或 UUID> [更多项目...]",
  "      bun scripts/plane-add-bot.ts --api-key <管理员令牌> --all                        处理 workspace 内全部未归档项目",
  "      bun scripts/plane-add-bot.ts --api-key <管理员令牌> --workspace <slug> <项目...>  环境里配置了多个 workspace 时用它指定",
  "由项目管理员执行，把机器人账号加入项目；已在项目里的自动跳过。令牌只从命令行传入，不读取环境变量。",
  "  --api-key <令牌|->          项目管理员本人的个人访问令牌；写 - 时从标准输入读取（令牌不进 shell 历史）",
  "  --url <Plane 地址>          默认取环境变量 PLANE_URL",
  "  --workspace <slug>          默认取环境变量 PLANE_WORKSPACE；配置了 PLANE_WORKSPACES 且只有一个时取它，多个时必须指定",
  "  --member <UUID|名称>        要加入的账号，默认取 workspace 里唯一的机器人账号（邮箱 bot_user_… 开头）",
  "  --role admin|member|guest   项目内角色，默认 admin",
  "  --dry-run                   只检查不修改",
].join("\n");

type Options = { url: string; workspace: string; apiKey: string; member: string; targets: string[]; all: boolean; role: RoleName; dryRun: boolean };
type Parsed = { opt: Options } | { help: true } | { error: string };

function parseArgs(argv: string[]): Parsed {
  const bad = (message: string): Parsed => ({ error: `${message}\n${USAGE}` });
  const opt: Options = { url: "", workspace: "", apiKey: "", member: "", targets: [], all: false, role: DEFAULT_ROLE, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--all") {
      opt.all = true;
    } else if (arg === "--dry-run") {
      opt.dryRun = true;
    } else if (arg === "--url" || arg === "--workspace" || arg === "--api-key" || arg === "--member" || arg === "--role") {
      // 值是下一个不以 - 开头的参数；--api-key 的 - 是合法值，表示从标准输入读
      const next = argv[i + 1];
      const value = next !== undefined && (!next.startsWith("-") || (arg === "--api-key" && next === "-")) ? argv[++i] : "";
      if (!value) return bad(`${arg} 后面要跟一个值`);
      if (arg === "--url") opt.url = value;
      else if (arg === "--workspace") opt.workspace = value;
      else if (arg === "--api-key") opt.apiKey = value;
      else if (arg === "--member") opt.member = value;
      else if (!(value.toLowerCase() in ROLES)) return bad(`--role 只能是 ${Object.keys(ROLES).join("|")}，收到：${value}`);
      else opt.role = value.toLowerCase() as RoleName;
    } else if (arg.startsWith("-")) return bad(`不认识的选项：${arg}`);
    else opt.targets.push(arg);
  }
  if (opt.all && opt.targets.length) return bad("--all 不能和具体项目同时给出");
  if (!opt.all && !opt.targets.length) return bad("至少指定一个项目（标识、名称或 UUID），或用 --all 处理全部项目");
  return { opt };
}

/** 从错误响应里取一句可读原因：兼容 DRF 的 detail、字段错误数组与纯文本。 */
function errorText(data: any): string {
  const flat = (v: unknown): string =>
    Array.isArray(v)
      ? v.map(flat).join("；")
      : v && typeof v === "object"
        ? Object.values(v).map(flat).join("；")
        : String(v);
  return data === null || data === undefined || data === "" ? "（无响应体）" : flat(data);
}

/** 把 Plane 的拒绝原因翻译成可操作的说法。forbidden 是这次调用遇到 403 时的具体含义，不同接口被拒的原因不同。 */
function explain(status: number, data: any, forbidden = "没有权限（HTTP 403）"): string {
  const text = errorText(data);
  if (status === 401) return "令牌无效或已撤销（HTTP 401）";
  if (status === 404) return "找不到（HTTP 404），请核对 --url 与 --workspace";
  if (/not found in workspace/i.test(text)) return "要加入的账号不是这个 workspace 的成员";
  if (/higher than the member/i.test(text)) return "要加入账号的 workspace 角色低于要授予的项目角色，用 --role 指定更低的一档";
  if (status === 403) return forbidden;
  return `HTTP ${status}：${text.slice(0, 200)}`;
}

/** 调 Plane 外部 API。HTTP 错误不抛出，状态码与响应体交给上层解释；只有网络异常才抛。 */
async function request(ctx: Ctx, path: string, method = "GET", payload?: unknown): Promise<PlaneResponse> {
  let res: Response;
  try {
    res = await ctx.fetchImpl(`${ctx.url}${path}`, {
      method,
      headers: { "X-API-Key": ctx.apiKey, "Content-Type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`连不上 Plane（${ctx.url}）：${e instanceof Error ? e.message : String(e)}`);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text.slice(0, 200);
  }
  return { status: res.status, data };
}

/** 成员、项目这类列表接口的行：有的直接返回数组，有的返回带游标的分页对象。 */
const rowsOf = (data: any): any[] => (Array.isArray(data) ? data : Array.isArray(data?.results) ? data.results : []);

const toAccount = (m: any): Account => {
  const id = String(m.id ?? "");
  return { id, name: String(m.display_name ?? m.first_name ?? "").trim() || id.slice(0, 8) };
};
const accountLabel = (a: Account): string => `${a.name}（${a.id.slice(0, 8)}）`;

/** 令牌对应的账号。 */
async function whoami(ctx: Ctx): Promise<Account> {
  const { status, data } = await request(ctx, "/api/v1/users/me/");
  // 无效令牌在 Plane 上可能返回 401，也可能返回 403，都只说明令牌本身不可用
  if (status !== 200) throw new Error(`管理员令牌无效：${explain(status, data, "令牌被 Plane 拒绝（HTTP 403）")}`);
  const account = toAccount(data ?? {});
  if (!account.id) throw new Error("管理员令牌对应的账号信息里没有 id");
  return account;
}

/** 读取列表接口的全部条目：不分页的接口直接返回数组，分页的按游标读完（防御性上限 20 页）。 */
async function listAll(ctx: Ctx, path: string, what: string): Promise<any[]> {
  const out: any[] = [];
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const qs = new URLSearchParams({ per_page: "100" });
    if (cursor) qs.set("cursor", cursor);
    const { status, data } = await request(ctx, `${path}?${qs}`);
    if (status !== 200) throw new Error(`读取${what}失败：${explain(status, data, "管理员令牌的账号无权读取，请确认它是这个 workspace 的成员（HTTP 403）")}`);
    if (Array.isArray(data)) return data;
    out.push(...rowsOf(data));
    if (!(data?.next_page_results && data?.next_cursor)) break;
    cursor = data.next_cursor;
  }
  return out;
}

/**
 * 定位要加入的账号：--member 给了 UUID 或显示名就按它找；没给时取 workspace 里唯一的机器人账号。
 * UUID 不在成员列表里也放行：列表可能不含机器人账号，账号是否属于该 workspace 由加入接口校验。
 */
function pickMember(members: any[], spec: string): { account: Account } | { error: string } {
  if (spec) {
    const key = spec.trim().toLowerCase();
    const hits = members.filter(
      (m) => String(m.id).toLowerCase() === key || [m.display_name, m.first_name].some((v) => String(v ?? "").trim().toLowerCase() === key),
    );
    if (hits.length === 1) return { account: toAccount(hits[0]) };
    if (!hits.length && UUID_RE.test(key)) return { account: { id: key, name: key.slice(0, 8) } };
    const list = (hits.length ? hits : members).map((m) => accountLabel(toAccount(m))).join("、") || "无";
    return {
      error: hits.length
        ? `--member「${spec}」对应多个账号，请改用 UUID：${list}`
        : `workspace 成员里找不到账号「${spec}」。可用账号：${list}`,
    };
  }
  const bots = members.filter((m) => BOT_EMAIL_RE.test(String(m.email ?? "")));
  if (bots.length === 1) return { account: toAccount(bots[0]) };
  const list = bots.map((m) => accountLabel(toAccount(m))).join("、");
  return {
    error: bots.length
      ? `workspace 里有多个机器人账号，用 --member 指定要加入的一个：${list}`
      : "workspace 成员里没有机器人账号（邮箱 bot_user_… 开头），用 --member 指定账号 UUID",
  };
}

/**
 * 把命令行给的项目标识、名称或 UUID 对应到项目列表；找不到时返回错误信息。
 * UUID 不必出现在列表里：管理员账号也可能看不到私有项目，按 UUID 仍然可以处理。
 */
function resolveTargets(targets: string[], projects: any[]): any[] | string {
  const byKey = new Map<string, any>();
  for (const p of projects) {
    byKey.set(String(p.id).toLowerCase(), p);
    if (p.identifier) byKey.set(String(p.identifier).toLowerCase(), p);
    if (p.name) byKey.set(String(p.name).toLowerCase(), p);
  }
  const out: any[] = [];
  for (const target of targets) {
    const key = target.trim().toLowerCase();
    const p = UUID_RE.test(key) ? byKey.get(key) ?? { id: key } : byKey.get(key);
    if (!p) {
      const visible = projects.map((x) => x.identifier || x.id).join("、") || "无";
      return `找不到项目「${target}」。管理员账号可见的项目：${visible}。看不到的私有项目请改用项目 UUID`;
    }
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

async function processProject(ctx: Ctx, project: any, opt: Options, member: Account): Promise<ProjectOutcome> {
  const outcome: ProjectOutcome = {
    id: String(project.id),
    identifier: String(project.identifier ?? ""),
    name: String(project.name ?? ""),
    status: "failed",
  };
  const inProject = async (): Promise<PlaneResponse & { present: boolean }> => {
    const res = await request(ctx, `/api/v1/workspaces/${ctx.slug}/projects/${outcome.id}/members/?per_page=100`);
    const present = res.status === 200 && rowsOf(res.data).some((m) => String(m.id).toLowerCase() === member.id.toLowerCase());
    return { ...res, present };
  };
  const before = await inProject();
  if (before.present) return { ...outcome, status: "already" };
  if (before.status === 403) return { ...outcome, detail: "管理员令牌的账号不是该项目的成员，读不到项目成员（HTTP 403）；加入成员要求项目管理员" };
  if (before.status !== 200) return { ...outcome, detail: `读取项目成员失败：${explain(before.status, before.data)}` };
  if (opt.dryRun) return { ...outcome, status: "would_join" };

  const joined = await request(
    ctx,
    `/api/v1/workspaces/${ctx.slug}/projects/${outcome.id}/members/`,
    "POST",
    { member: member.id, role: ROLES[opt.role] },
  );
  // 成功状态码按 2xx 判定并以重读结果为准：接口的实际返回值没有逐版本核对过
  if (joined.status < 200 || joined.status >= 300) {
    return { ...outcome, detail: explain(joined.status, joined.data, "管理员令牌的账号不是该项目的管理员（项目权限不继承 workspace 角色，HTTP 403）") };
  }
  const after = await inProject();
  return after.present
    ? { ...outcome, status: "joined" }
    : {
        ...outcome,
        detail: `接口已返回成功，但重读项目成员时没有看到该账号：${after.status === 200 ? "成员列表里没有它" : explain(after.status, after.data)}`,
      };
}

export type ProjectOutcome = {
  id: string;
  identifier: string;
  name: string;
  // already 已在项目里；joined 本次加入并重读确认；would_join 需要加入但处于 --dry-run；failed 失败，原因见 detail
  status: "already" | "joined" | "would_join" | "failed";
  detail?: string;
};

export type RunResult = {
  exitCode: number;
  dryRun: boolean;
  /** --help 时的用法文本 */
  usage?: string;
  /** 参数错误（退出码 2），或没能开始处理项目的错误（退出码 1）；此时 results 为空 */
  error?: string;
  workspace?: string;
  /** 管理员令牌对应的账号 */
  admin?: Account;
  /** 要加入项目的账号 */
  member?: Account;
  role?: RoleName;
  results: ProjectOutcome[];
};

export type RunDeps = {
  fetch?: FetchLike;
  /** 环境变量，默认取进程环境。只用来取 Plane 地址与 workspace，令牌不从这里读。 */
  env?: Record<string, string | undefined>;
  /** 标准输入是否为终端。是终端又没给 --api-key 时不读标准输入，否则会一直等待输入。 */
  isTTY?: () => boolean;
  readStdin?: () => Promise<string>;
};

/** Plane 地址：--url 优先，否则取 PLANE_URL；两处都没有时返回空字符串。 */
function resolveUrl(flag: string, env: RunDeps["env"]): string {
  return (flag || env?.PLANE_URL || "").trim().replace(/\/+$/, "");
}

/**
 * workspace slug：--workspace 优先；否则取 PLANE_WORKSPACE；配置了 PLANE_WORKSPACES（JSON，键为 slug，项内的 slug 可覆盖键）时以它为准，
 * 只有一个就用它，多个时必须用 --workspace 指定。两处都没有时返回空字符串。
 */
function resolveWorkspace(flag: string, env: RunDeps["env"]): string | { error: string } {
  if (flag) return flag;
  const multi = (env?.PLANE_WORKSPACES ?? "").trim();
  if (!multi) return (env?.PLANE_WORKSPACE ?? "").trim();
  let parsed: any;
  try {
    parsed = JSON.parse(multi);
  } catch {
    return { error: "环境变量 PLANE_WORKSPACES 不是合法的 JSON" };
  }
  const slugs = Object.entries<any>(parsed ?? {}).map(([key, cfg]) => String(cfg?.slug ?? key));
  if (slugs.length === 1) return slugs[0];
  return { error: slugs.length ? `环境变量 PLANE_WORKSPACES 里配置了 ${slugs.length} 个 workspace，用 --workspace 指定：${slugs.join("、")}` : "" };
}

const isStdinTty = (): boolean => Boolean(process.stdin.isTTY);
const readStdin = (): Promise<string> => Bun.stdin.text();

/** 主体：检查并把账号加入项目，返回结构化结果；打印与退出码交给调用方，便于测试。 */
export async function run(args: string[], deps: RunDeps = {}): Promise<RunResult> {
  const empty = (exitCode: number, dryRun = false): RunResult => ({ exitCode, dryRun, results: [] });
  const parsed = parseArgs(args);
  if ("help" in parsed) return { ...empty(0), usage: USAGE };
  if ("error" in parsed) return { ...empty(2), error: parsed.error };
  const opt = parsed.opt;
  const fail = (exitCode: number, message: string): RunResult => ({ ...empty(exitCode, opt.dryRun), error: message });

  // 令牌只来自 --api-key 或标准输入，不从环境变量取
  let apiKey = opt.apiKey;
  if (apiKey === "-" || (!apiKey && !(deps.isTTY ?? isStdinTty)())) {
    try {
      apiKey = (await (deps.readStdin ?? readStdin)()).trim();
    } catch (e) {
      return fail(2, `读取标准输入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!apiKey) return fail(2, "需要管理员令牌：用 --api-key 传入（写 - 时从标准输入读取）");
  const env = deps.env ?? Bun.env;
  const url = resolveUrl(opt.url, env);
  if (!url) return fail(2, "需要 Plane 实例地址：用 --url 传入，或设置环境变量 PLANE_URL");
  const workspace = resolveWorkspace(opt.workspace, env);
  if (typeof workspace === "object") return fail(2, workspace.error);
  if (!workspace) return fail(2, "需要 workspace：用 --workspace 传入，或设置环境变量 PLANE_WORKSPACE");
  const ctx: Ctx = { url, slug: workspace, apiKey, fetchImpl: deps.fetch ?? fetch };

  try {
    const admin = await whoami(ctx);
    const head = { workspace: ctx.slug, admin, role: opt.role };
    const member = pickMember(await listAll(ctx, `/api/v1/workspaces/${ctx.slug}/members/`, "workspace 成员"), opt.member);
    if ("error" in member) return { ...empty(1, opt.dryRun), ...head, error: member.error };
    const projects = await listAll(ctx, `/api/v1/workspaces/${ctx.slug}/projects/`, "项目列表");
    const selected = opt.all ? projects.filter((p) => !p.archived_at) : resolveTargets(opt.targets, projects);
    if (typeof selected === "string") return { ...empty(1, opt.dryRun), ...head, member: member.account, error: selected };

    const results: ProjectOutcome[] = [];
    for (const project of selected) {
      results.push(await processProject(ctx, project, opt, member.account));
    }
    return { exitCode: results.some((r) => r.status === "failed") ? 1 : 0, dryRun: opt.dryRun, ...head, member: member.account, results };
  } catch (e) {
    return { ...empty(1, opt.dryRun), workspace: ctx.slug, error: e instanceof Error ? e.message : String(e) };
  }
}

const projectLabel = (r: ProjectOutcome): string => `${r.identifier || r.id}${r.name ? `（${r.name}）` : ""}`;

if (import.meta.main) {
  run(Bun.argv.slice(2))
    .then((result) => {
      if (result.usage) {
        console.log(result.usage);
      } else if (result.error) {
        console.error(`${TAG} 错误：${result.error}`);
      } else {
        console.log(
          `${TAG} workspace ${result.workspace}：管理员账号 ${accountLabel(result.admin!)}，要加入的账号 ${accountLabel(result.member!)}${result.dryRun ? "，--dry-run 只检查不修改" : ""}`,
        );
        for (const r of result.results) {
          const verdict = {
            already: "已在项目里，跳过",
            joined: `不在项目里，已加入（${result.role}），重读项目成员确认`,
            would_join: "不在项目里，需要加入",
            failed: `失败：${r.detail}`,
          }[r.status];
          console.log(`  ${projectLabel(r)}：${verdict}`);
        }
        const count = (status: ProjectOutcome["status"]): number => result.results.filter((r) => r.status === status).length;
        console.log(
          `${TAG} 完成：加入 ${count("joined")}，已在项目 ${count("already")}，待加入 ${count("would_join")}，失败 ${count("failed")}`,
        );
      }
      process.exitCode = result.exitCode;
    })
    .catch((e) => {
      console.error(`${TAG} 错误：${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    });
}
