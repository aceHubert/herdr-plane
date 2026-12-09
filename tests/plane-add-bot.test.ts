import test from "node:test";
import assert from "node:assert/strict";
import { runIsolated } from "./_helpers.ts";

const BOT_ID = "11111111-1111-4111-8111-111111111111";
const BOT2_ID = "55555555-5555-4555-8555-555555555555";
const ADMIN_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ID = "33333333-3333-4333-8333-333333333333";
const NEW_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const JOINED_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ARCHIVED_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PRIVATE_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const OTHERS_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const UNKNOWN_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const PLANE = "http://plane.example.invalid";
const PLANE_HOST = "plane.example.invalid";
const BASE_ARGS = ["--url", PLANE, "--workspace", "lejian", "--api-key", "plane_api_admin"];

/**
 * 模拟守护进程的配置环境：PLANE_API_KEY 是机器人令牌，脚本不得拿它当管理员令牌；
 * 地址与 workspace 故意写成别的值，命令行传了参数就必须以命令行为准。
 */
const DAEMON_ENV = {
  PLANE_URL: "http://daemon-env.example.invalid",
  PLANE_WORKSPACE: "daemon-env-ws",
  PLANE_API_KEY: "plane_api_bot",
};

/**
 * 模拟 Plane 外部 API，形态与真实实例一致：成员接口直接返回数组，项目列表返回带游标的分页对象，
 * 只有项目成员能读项目成员列表，加入成员要求管理员令牌。
 */
const PLANE_FAKE = `
  const BOT_ID = ${JSON.stringify(BOT_ID)};
  const BOT2_ID = ${JSON.stringify(BOT2_ID)};
  const ADMIN_ID = ${JSON.stringify(ADMIN_ID)};
  const state = {
    members: [
      { id: BOT_ID, first_name: "Plane", last_name: "", display_name: "Plane", email: "bot_user_x@plane.example.invalid", role: 20 },
      { id: ADMIN_ID, first_name: "Hubert", last_name: "Xiang", display_name: "hubert", email: "hubert@example.invalid", role: 20 },
      { id: ${JSON.stringify(OTHER_ID)}, first_name: "Zed", last_name: "", display_name: "zed", email: "zed@example.invalid", role: 15 },
    ],
    // 项目成员：键为项目 UUID，值为账号 UUID 数组
    projectMembers: {
      [${JSON.stringify(NEW_ID)}]: [ADMIN_ID],
      [${JSON.stringify(JOINED_ID)}]: [ADMIN_ID, BOT_ID],
      [${JSON.stringify(ARCHIVED_ID)}]: [ADMIN_ID],
      [${JSON.stringify(PRIVATE_ID)}]: [ADMIN_ID],
      [${JSON.stringify(OTHERS_ID)}]: [${JSON.stringify(OTHER_ID)}],
    },
    postStatus: 201,
    postTakesEffect: true,
    calls: [],
  };
  const projects = [
    { id: ${JSON.stringify(NEW_ID)}, identifier: "GOLDNURSEAP", name: "goldnurse_app_nurse_flutter2", network: 2 },
    { id: ${JSON.stringify(JOINED_ID)}, identifier: "LJE2EWEB", name: "lj_e2e_web", network: 2 },
    { id: ${JSON.stringify(ARCHIVED_ID)}, identifier: "OLD", name: "archived_one", network: 2, archived_at: "2026-12-01" },
    { id: ${JSON.stringify(PRIVATE_ID)}, identifier: "SECRET", name: "private_one", network: 0 },
    { id: ${JSON.stringify(OTHERS_ID)}, identifier: "OTHERS", name: "others_project", network: 2 },
  ];
  const users = { plane_api_admin: { id: ADMIN_ID, display_name: "hubert" }, plane_api_bot: { id: BOT_ID, display_name: "Plane" } };
  const FORBIDDEN = () => ({ detail: "You do not have permission to perform this action." });
  globalThis.fetch = async (url, init = {}) => {
    const key = new Headers(init.headers).get("X-API-Key");
    const method = init.method ?? "GET";
    const u = new URL(url);
    const path = u.pathname;
    state.calls.push({ method, path, host: u.host, key, body: init.body ? JSON.parse(init.body) : null });
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (path === "/api/v1/users/me/") {
      // 真实 Plane 对无效令牌返回的是 403 而不是 401
      if (key === "plane_api_rejected") return json(FORBIDDEN(), 403);
      return key in users ? json(users[key]) : json({ detail: "Invalid token" }, 401);
    }
    // workspace slug 不参与判断：调用方带哪个 slug 就按哪个处理，由断言检查用对了没有
    if (/^\\/api\\/v1\\/workspaces\\/([^/]+)\\/members\\/$/.test(path)) return json(state.members);
    if (/^\\/api\\/v1\\/workspaces\\/([^/]+)\\/projects\\/$/.test(path)) return json({ results: projects, next_page_results: false });
    const m = path.match(/^\\/api\\/v1\\/workspaces\\/([^/]+)\\/projects\\/([0-9a-f-]+)\\/members\\/$/);
    if (m) {
      const list = state.projectMembers[m[2]];
      const caller = users[key]?.id;
      if (!list) return json({ detail: "Not found." }, 404);
      if (!caller || !list.includes(caller)) return json(FORBIDDEN(), 403);
      if (method === "GET") return json(list.map((id) => state.members.find((x) => x.id === id)).filter(Boolean));
      const body = JSON.parse(init.body);
      if (key !== "plane_api_admin") return json(FORBIDDEN(), 403);
      if (state.postStatus !== 201) return json(FORBIDDEN(), state.postStatus);
      if (state.postTakesEffect && !list.includes(body.member)) list.push(body.member);
      return json({ ...body }, 201);
    }
    throw new Error("unexpected request: " + method + " " + path);
  };
  const deps = { fetch, isTTY: () => true };
  const posts = () => state.calls.filter((c) => c.method === "POST");
  const slugOf = (c) => (c.path.match(/\\/workspaces\\/([^/]+)\\//) ?? [])[1];
`;

const sequence = (calls: any[]): string[] =>
  calls.map((c) => `${c.method} ${c.path.replace(/[0-9a-f-]{36}/, "<id>")} ${c.key}`);

test("plane-add-bot：把机器人账号加入指定项目，已在项目里的跳过，加入后重读项目成员确认；全部请求只用命令行传入的管理员令牌", () => {
  const res = runIsolated(
    `
    import { run } from "./scripts/plane-add-bot.ts";
    ${PLANE_FAKE}
    const result = await run([...${JSON.stringify(BASE_ARGS)}, "GOLDNURSEAP", ${JSON.stringify(JOINED_ID)}], deps);
    console.log(JSON.stringify({ result, calls: state.calls }));
    `,
    DAEMON_ENV,
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const data = res.json();
  assert.equal(data.result.exitCode, 0, JSON.stringify(data.result));
  assert.equal(data.result.workspace, "lejian");
  assert.deepEqual(data.result.admin, { id: ADMIN_ID, name: "hubert" });
  assert.deepEqual(data.result.member, { id: BOT_ID, name: "Plane" }, "没给 --member 时取 workspace 里唯一的机器人账号");
  assert.equal(data.result.role, "admin");
  assert.deepEqual(data.result.results, [
    { id: NEW_ID, identifier: "GOLDNURSEAP", name: "goldnurse_app_nurse_flutter2", status: "joined" },
    { id: JOINED_ID, identifier: "LJE2EWEB", name: "lj_e2e_web", status: "already" },
  ]);
  assert.deepEqual(sequence(data.calls), [
    "GET /api/v1/users/me/ plane_api_admin",
    "GET /api/v1/workspaces/lejian/members/ plane_api_admin",
    "GET /api/v1/workspaces/lejian/projects/ plane_api_admin",
    "GET /api/v1/workspaces/lejian/projects/<id>/members/ plane_api_admin",
    "POST /api/v1/workspaces/lejian/projects/<id>/members/ plane_api_admin",
    "GET /api/v1/workspaces/lejian/projects/<id>/members/ plane_api_admin",
    "GET /api/v1/workspaces/lejian/projects/<id>/members/ plane_api_admin",
  ]);
  assert.deepEqual([...new Set(data.calls.map((c: any) => c.host))], [PLANE_HOST], "命令行的 --url、--workspace 优先于环境变量");
  const posts = data.calls.filter((c: any) => c.method === "POST");
  assert.equal(posts.length, 1, "已在项目里的项目不得再发加入请求");
  assert.equal(posts[0].path, `/api/v1/workspaces/lejian/projects/${NEW_ID}/members/`);
  assert.deepEqual(posts[0].body, { member: BOT_ID, role: 20 });
});

test("plane-add-bot：--all --dry-run 列出全部未归档项目的状态，管理员不是成员的项目报失败，不发加入请求", () => {
  const res = runIsolated(
    `
    import { run } from "./scripts/plane-add-bot.ts";
    ${PLANE_FAKE}
    const result = await run([...${JSON.stringify(BASE_ARGS)}, "--all", "--dry-run"], deps);
    console.log(JSON.stringify({ result, posts: posts().length }));
    `,
    DAEMON_ENV,
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const data = res.json();
  assert.equal(data.result.exitCode, 1, "有失败的项目时退出码为 1");
  assert.equal(data.result.dryRun, true);
  assert.deepEqual(
    data.result.results.map((r: any) => [r.identifier, r.status]),
    [["GOLDNURSEAP", "would_join"], ["LJE2EWEB", "already"], ["SECRET", "would_join"], ["OTHERS", "failed"]],
  );
  assert.match(data.result.results[3].detail, /不是该项目的成员/);
  assert.equal(data.posts, 0);
});

test("plane-add-bot：--member 按名称或 UUID 指定账号；找不到、重名、机器人不唯一时报错并列出可选账号", () => {
  const res = runIsolated(
    `
    import { run } from "./scripts/plane-add-bot.ts";
    ${PLANE_FAKE}
    const base = ${JSON.stringify(BASE_ARGS)};
    const byName = await run([...base, "--member", "hubert", "GOLDNURSEAP"], deps);
    const byUuid = await run([...base, "--member", ${JSON.stringify(UNKNOWN_ID)}, "GOLDNURSEAP", "--dry-run"], deps);
    const missing = await run([...base, "--member", "nobody", "GOLDNURSEAP"], deps);
    state.members.push({ id: "44444444-4444-4444-8444-444444444444", display_name: "hubert", email: "hubert2@example.invalid", role: 15 });
    const duplicated = await run([...base, "--member", "hubert", "GOLDNURSEAP"], deps);
    state.members.push({ id: BOT2_ID, display_name: "Plane 2", email: "bot_user_y@plane.example.invalid", role: 20 });
    const twoBots = await run([...base, "GOLDNURSEAP"], deps);
    state.members = state.members.filter((m) => !String(m.email).startsWith("bot_user_"));
    const noBot = await run([...base, "GOLDNURSEAP"], deps);
    console.log(JSON.stringify({
      byName: { member: byName.member, status: byName.results[0]?.status },
      byUuid: { member: byUuid.member, status: byUuid.results[0]?.status, exitCode: byUuid.exitCode },
      missing: { exitCode: missing.exitCode, error: missing.error },
      duplicated: { exitCode: duplicated.exitCode, error: duplicated.error },
      twoBots: { exitCode: twoBots.exitCode, error: twoBots.error },
      noBot: { exitCode: noBot.exitCode, error: noBot.error },
      posts: posts().length,
    }));
    `,
    DAEMON_ENV,
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const data = res.json();
  assert.deepEqual(data.byName, { member: { id: ADMIN_ID, name: "hubert" }, status: "already" });
  assert.deepEqual(data.byUuid, { member: { id: UNKNOWN_ID, name: UNKNOWN_ID.slice(0, 8) }, status: "would_join", exitCode: 0 });
  assert.equal(data.missing.exitCode, 1);
  assert.match(data.missing.error, /找不到账号「nobody」.*hubert（22222222）/s);
  assert.equal(data.duplicated.exitCode, 1);
  assert.match(data.duplicated.error, /对应多个账号，请改用 UUID/);
  assert.equal(data.twoBots.exitCode, 1);
  assert.match(data.twoBots.error, /多个机器人账号.*Plane（11111111）.*Plane 2（55555555）/s);
  assert.equal(data.noBot.exitCode, 1);
  assert.match(data.noBot.error, /没有机器人账号.*--member/s);
  assert.equal(data.posts, 0);
});

test("plane-add-bot：令牌无效、管理员不是项目管理员、加入后重读看不到账号时报失败并退出 1", () => {
  const res = runIsolated(
    `
    import { run } from "./scripts/plane-add-bot.ts";
    ${PLANE_FAKE}
    const base = ${JSON.stringify(BASE_ARGS)};
    const badToken = await run([...base.slice(0, 4), "--api-key", "plane_api_bad", "GOLDNURSEAP"], deps);
    const requestsAfterBadToken = state.calls.length;
    const rejected = await run([...base.slice(0, 4), "--api-key", "plane_api_rejected", "GOLDNURSEAP"], deps);
    const notMember = await run([...base, "OTHERS", "--dry-run"], deps);
    const postsAfterRejections = posts().length;
    state.postStatus = 403;
    const forbidden = await run([...base, "GOLDNURSEAP"], deps);
    state.postStatus = 201;
    state.postTakesEffect = false;
    const notEffective = await run([...base, "GOLDNURSEAP"], deps);
    console.log(JSON.stringify({
      badToken: { exitCode: badToken.exitCode, error: badToken.error, requests: requestsAfterBadToken },
      rejected: { exitCode: rejected.exitCode, error: rejected.error },
      notMember: { exitCode: notMember.exitCode, detail: notMember.results[0]?.detail },
      postsAfterRejections,
      forbidden: { exitCode: forbidden.exitCode, detail: forbidden.results[0]?.detail },
      notEffective: { exitCode: notEffective.exitCode, detail: notEffective.results[0]?.detail },
    }));
    `,
    DAEMON_ENV,
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const data = res.json();
  assert.equal(data.badToken.exitCode, 1);
  assert.match(data.badToken.error, /管理员令牌无效/);
  assert.equal(data.badToken.requests, 1, "令牌无效时不该继续发请求");
  assert.equal(data.rejected.exitCode, 1);
  assert.match(data.rejected.error, /管理员令牌无效：令牌被 Plane 拒绝（HTTP 403）/);
  assert.doesNotMatch(data.rejected.error, /不是该项目的管理员/, "令牌被拒不能误报成项目权限问题");
  assert.equal(data.notMember.exitCode, 1);
  assert.match(data.notMember.detail, /不是该项目的成员/);
  assert.equal(data.postsAfterRejections, 0, "读不到项目成员时不得发加入请求");
  assert.equal(data.forbidden.exitCode, 1);
  assert.match(data.forbidden.detail, /不是该项目的管理员/);
  assert.equal(data.notEffective.exitCode, 1);
  assert.match(data.notEffective.detail, /没有看到该账号/);
});

test("plane-add-bot：令牌只来自 --api-key 或标准输入；地址与 workspace 默认取环境变量，命令行优先，多个 workspace 时必须指定", () => {
  const res = runIsolated(
    `
    import { run } from "./scripts/plane-add-bot.ts";
    ${PLANE_FAKE}
    const tty = { fetch, isTTY: () => true };
    const env = { PLANE_URL: ${JSON.stringify(PLANE)} + "/", PLANE_WORKSPACE: "lejian", PLANE_API_KEY: "plane_api_bot" };
    const noKey = await run(["GOLDNURSEAP"], { ...tty, env, readStdin: async () => { throw new Error("终端下没给 --api-key 时不得读标准输入"); } });
    const requestsAfterNoKey = state.calls.length;
    const fromEnv = await run(["--api-key", "plane_api_admin", "LJE2EWEB"], { ...tty, env });
    const hosts = [...new Set(state.calls.map((c) => c.host))];
    const otherEnv = { PLANE_URL: "http://daemon-env.example.invalid", PLANE_WORKSPACE: "daemon-env-ws" };
    const override = await run([...${JSON.stringify(BASE_ARGS)}, "LJE2EWEB"], { ...tty, env: otherEnv });
    const hostsAfterOverride = [...new Set(state.calls.map((c) => c.host))];
    const noUrl = await run(["--api-key", "plane_api_admin", "GOLDNURSEAP"], { ...tty, env: { PLANE_WORKSPACE: "lejian" } });
    const noWorkspace = await run(["--api-key", "plane_api_admin", "GOLDNURSEAP"], { ...tty, env: { PLANE_URL: ${JSON.stringify(PLANE)} } });
    const multi = {
      PLANE_URL: ${JSON.stringify(PLANE)},
      PLANE_WORKSPACE: "ignored-when-multi-is-set",
      PLANE_WORKSPACES: ${JSON.stringify(JSON.stringify({ "team-a": { api_key: "x" }, "team-b": { slug: "custom-b", api_key: "y" } }))},
    };
    const callsBeforeMultiMany = state.calls.length;
    const multiMany = await run(["--api-key", "plane_api_admin", "GOLDNURSEAP"], { ...tty, env: multi });
    const requestsAfterMultiMany = state.calls.length - callsBeforeMultiMany;
    const multiPicked = await run(["--api-key", "plane_api_admin", "--workspace", "custom-b", "GOLDNURSEAP", "--dry-run"], { ...tty, env: multi });
    const multiOne = await run(["--api-key", "plane_api_admin", "LJE2EWEB", "--dry-run"], { ...tty, env: { PLANE_URL: ${JSON.stringify(PLANE)}, PLANE_WORKSPACES: JSON.stringify({ "team-a": { api_key: "x" } }) } });
    const badJson = await run(["--api-key", "plane_api_admin", "GOLDNURSEAP"], { ...tty, env: { PLANE_URL: ${JSON.stringify(PLANE)}, PLANE_WORKSPACES: "not json" } });
    const emptyStdin = await run(["--api-key", "-", "GOLDNURSEAP"], { ...tty, env, readStdin: async () => "  \\n" });
    const dash = await run(["--api-key", "-", "LJE2EWEB"], { ...tty, env, readStdin: async () => "plane_api_admin\\n" });
    const piped = await run(["GOLDNURSEAP", "--dry-run"], { fetch, env, isTTY: () => false, readStdin: async () => "plane_api_admin" });
    console.log(JSON.stringify({
      noKey: { exitCode: noKey.exitCode, error: noKey.error },
      requestsAfterNoKey,
      fromEnv: { exitCode: fromEnv.exitCode, workspace: fromEnv.workspace, status: fromEnv.results[0]?.status },
      hosts,
      override: { exitCode: override.exitCode, workspace: override.workspace, status: override.results[0]?.status },
      hostsAfterOverride,
      noUrl: { exitCode: noUrl.exitCode, error: noUrl.error },
      noWorkspace: { exitCode: noWorkspace.exitCode, error: noWorkspace.error },
      multiMany: { exitCode: multiMany.exitCode, error: multiMany.error },
      requestsAfterMultiMany,
      multiPicked: { exitCode: multiPicked.exitCode, workspace: multiPicked.workspace, status: multiPicked.results[0]?.status },
      multiOne: { exitCode: multiOne.exitCode, workspace: multiOne.workspace, status: multiOne.results[0]?.status },
      badJson: { exitCode: badJson.exitCode, error: badJson.error },
      emptyStdin: { exitCode: emptyStdin.exitCode, error: emptyStdin.error },
      dash: { exitCode: dash.exitCode, status: dash.results[0]?.status },
      piped: { exitCode: piped.exitCode, status: piped.results[0]?.status },
      keys: [...new Set(state.calls.map((c) => c.key))],
      slugs: [...new Set(state.calls.map(slugOf).filter(Boolean))],
    }));
    `,
    {},
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const data = res.json();
  assert.equal(data.noKey.exitCode, 2);
  assert.match(data.noKey.error, /需要管理员令牌/);
  assert.equal(data.requestsAfterNoKey, 0, "环境里的 PLANE_API_KEY 是守护进程的令牌，不得拿来当管理员令牌");
  assert.deepEqual(data.fromEnv, { exitCode: 0, workspace: "lejian", status: "already" });
  assert.deepEqual(data.hosts, [PLANE_HOST], "环境变量里的地址带尾斜杠也要能用");
  assert.deepEqual(data.override, { exitCode: 0, workspace: "lejian", status: "already" });
  assert.deepEqual(data.hostsAfterOverride, [PLANE_HOST], "命令行的 --url 优先于环境变量");
  assert.equal(data.noUrl.exitCode, 2);
  assert.match(data.noUrl.error, /需要 Plane 实例地址.*PLANE_URL/);
  assert.equal(data.noWorkspace.exitCode, 2);
  assert.match(data.noWorkspace.error, /需要 workspace.*PLANE_WORKSPACE/);
  assert.equal(data.multiMany.exitCode, 2);
  assert.match(data.multiMany.error, /配置了 2 个 workspace，用 --workspace 指定：team-a、custom-b/);
  assert.equal(data.requestsAfterMultiMany, 0);
  assert.deepEqual(data.multiPicked, { exitCode: 0, workspace: "custom-b", status: "would_join" });
  assert.deepEqual(data.multiOne, { exitCode: 0, workspace: "team-a", status: "already" });
  assert.equal(data.badJson.exitCode, 2);
  assert.match(data.badJson.error, /PLANE_WORKSPACES 不是合法的 JSON/);
  assert.equal(data.emptyStdin.exitCode, 2);
  assert.match(data.emptyStdin.error, /需要管理员令牌/);
  assert.deepEqual(data.dash, { exitCode: 0, status: "already" });
  assert.deepEqual(data.piped, { exitCode: 0, status: "would_join" });
  assert.deepEqual(data.keys, ["plane_api_admin"], "不得使用环境里守护进程的 PLANE_API_KEY");
  assert.deepEqual(data.slugs, ["lejian", "custom-b", "team-a"], "没指定时用环境变量里的 workspace，指定时用指定的");
});

test("plane-add-bot：参数错误与 --help", () => {
  const res = runIsolated(
    `
    import { run } from "./scripts/plane-add-bot.ts";
    ${PLANE_FAKE}
    const base = ${JSON.stringify(BASE_ARGS)};
    const none = await run([], deps);
    const role = await run([...base, "GOLDNURSEAP", "--role", "owner"], deps);
    const mixed = await run([...base, "--all", "GOLDNURSEAP"], deps);
    const unknown = await run([...base, "GOLDNURSEAP", "--force"], deps);
    const dangling = await run([...base, "--member"], deps);
    const help = await run(["--help"], deps);
    console.log(JSON.stringify({
      none: none.exitCode, role: role.error, mixed: mixed.exitCode, unknown: unknown.error, dangling: dangling.error,
      help, requests: state.calls.length,
    }));
    `,
    DAEMON_ENV,
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const data = res.json();
  assert.equal(data.none, 2);
  assert.match(data.role, /--role 只能是 guest\|member\|admin，收到：owner/);
  assert.equal(data.mixed, 2);
  assert.match(data.unknown, /不认识的选项：--force/);
  assert.match(data.dangling, /--member 后面要跟一个值/);
  assert.equal(data.help.exitCode, 0);
  assert.match(data.help.usage, /^用法：bun scripts\/plane-add-bot\.ts --api-key <管理员令牌> <项目标识、名称或 UUID>/);
  assert.match(data.help.usage, /令牌只从命令行传入，不读取环境变量/);
  assert.match(data.help.usage, /--workspace <slug> +默认取环境变量 PLANE_WORKSPACE；.*多个时必须指定/);
  assert.equal(data.requests, 0);
});
