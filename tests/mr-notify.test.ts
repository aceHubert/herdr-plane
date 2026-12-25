import test from "node:test";
import assert from "node:assert/strict";
import { runIsolated } from "./_helpers.ts";

// mr-notify 依赖 config/db：一律在隔离子进程中导入，避免读取本机 .env、LaunchAgent 或真实队列库。
const BASE_ENV = {
  QUEUE_DB: ":memory:",
  PLANE_URL: "https://plane.example.com",
  PLANE_WORKSPACES: JSON.stringify({ "ws-key": { slug: "team-a", secret: "s", api_key: "k" } }),
};

const ROW_SQL = `
  const insertRow = (extra = {}) => {
    const row = {
      work_item_id: "wi-1", plane_project_id: "p-1", plane_workspace: "ws-key", ident: "demo-7",
      repo_name: "demo", repo_dir: "/r", worktree_path: "/w", branch: "feat/demo-7", hc_session: "plane-demo-7",
      template: "plane-orchestrator", prompt_title: "修复登录", created_at: 100, status: "mr_open", trunk: "main",
      mr_iid: 12, mr_url: "https://git.example.com/g/demo/-/merge_requests/12", needs_human: 0, ...extra,
    };
    const keys = Object.keys(row);
    const r = dbRun(\`INSERT INTO work_bindings (\${keys.join(",")}) VALUES (\${keys.map(() => "?").join(",")})\`, ...keys.map(k => row[k]));
    return dbGet("SELECT * FROM work_bindings WHERE id = ?", Number(r.lastInsertRowid));
  };
`;

function run(script: string, env: Record<string, string> = {}) {
  const res = runIsolated(script, { ...BASE_ENV, ...env });
  assert.equal(res.exitCode, 0, res.stderr + res.stdout);
  return res.json();
}

test("mr-notify：模板变量、真假条件块、独占行控制标记与非法模板", () => {
  const d = run(`
    import { renderTemplate } from "./src/mr-notify.ts";
    const tpl = "A {{x}}\\n{{#on}}\\nyes {{x}}\\n{{/on}}\\n{{^on}}\\nno\\n{{/on}}\\nB";
    const errs = [];
    for (const t of ["{{missing}}", "{{#nope}}x{{/nope}}", "{{#on}}x"]) {
      try { renderTemplate(t, { x: "1" }, { on: true }); errs.push(null); } catch (e) { errs.push(e.constructor.name); }
    }
    console.log(JSON.stringify({
      on: renderTemplate(tpl, { x: "1" }, { on: true }),
      off: renderTemplate(tpl, { x: "1" }, { on: false }),
      inline: renderTemplate("a{{#on}}b{{/on}}{{^on}}c{{/on}}d", {}, { on: false }),
      collapse: renderTemplate("a\\n\\n\\n\\nb", {}, {}),
      errs,
    }));
  `);
  assert.equal(d.on, "A 1\nyes 1\nB");
  assert.equal(d.off, "A 1\nno\nB");
  assert.equal(d.inline, "acd");
  assert.equal(d.collapse, "a\n\nb");
  assert.deepEqual(d.errs, ["TemplateError", "TemplateError", "TemplateError"]);
});

test("mr-notify：正文转义动态文本、标题保持纯文本、链接只接受 http(s)", () => {
  const d = run(`
    import { renderMessage, safeUrl } from "./src/mr-notify.ts";
    const evil = "修复 [点我](https://evil.example) <at id=all></at> *粗*";
    const m = renderMessage("标题 {{t}}\\n**{{t}}**\\n[x]({{u}})", { t: evil }, { u: safeUrl("https://ok.example/a?b=1") }, {});
    console.log(JSON.stringify({
      m,
      urls: ["javascript:alert(1)", "https://a b", "https://x/(y)", "", "http://h/p"].map(safeUrl),
    }));
  `);
  assert.equal(d.m.title, "标题 修复 [点我](https://evil.example) <at id=all></at> *粗*");
  assert.ok(d.m.content.includes("\\[点我\\]\\(https://evil.example\\)"), d.m.content);
  assert.ok(d.m.content.includes("&lt;at id=all&gt;&lt;/at&gt;"), d.m.content);
  assert.ok(d.m.content.includes("\\*粗\\*"), d.m.content);
  assert.ok(d.m.content.endsWith("[x](https://ok.example/a?b=1)"), d.m.content);
  assert.deepEqual(d.urls, ["", "", "", "", "http://h/p"]);
});

test("mr-notify：内置模板在各事件与条件组合下都能完整渲染，变量取自绑定行与 state.json", () => {
  const d = run(`
    import fs from "node:fs";
    import path from "node:path";
    import { initDb, dbRun, dbGet } from "./src/db.ts";
    import { BUILTIN_TEMPLATES, buildContext, renderMessage } from "./src/mr-notify.ts";
    initDb();
    ${ROW_SQL}
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR, "mrn-art-"));
    const row = insertRow({ fail_reason: "mr_fix_needs_human:fix_timeout" });
    fs.mkdirSync(path.join(root, "binding-" + row.id), { recursive: true });
    fs.writeFileSync(path.join(root, "binding-" + row.id, "state.json"), JSON.stringify({
      delivery: { sha: "0123456789abcdef", round: 2 },
      mr_fix: { batch_id: "b1", note_ids: [1, 2, 3], commit_sha: "fedcba9876543210", last_error: "" },
    }));
    const out = {};
    for (const event of Object.keys(BUILTIN_TEMPLATES)) {
      for (const flag of [true, false]) {
        const r = { ...row, needs_human: flag ? 1 : 0 };
        const { raw, urls, flags } = buildContext(r, event, { key: 1, planeClosed: flag }, root);
        out[event + ":" + flag] = renderMessage(BUILTIN_TEMPLATES[event], raw, urls, flags);
      }
    }
    const ctx = buildContext(row, "fix_done", { key: 1 }, root);
    console.log(JSON.stringify({ out, ctx }));
  `);
  for (const [k, m] of Object.entries<any>(d.out)) {
    assert.ok(m.title && m.content, k);
    assert.ok(!m.title.includes("{{") && !m.content.includes("{{"), `${k}: ${JSON.stringify(m)}`);
    assert.ok(!m.title.includes("\n"), k);
  }
  assert.equal(d.out["delivered:true"].title, "🙋 MR 需人工审查｜demo !12");
  assert.equal(d.out["delivered:false"].title, "👀 MR 待审核｜demo !12");
  assert.equal(d.out["failed:false"].title, "❌ 任务失败｜demo-7");
  assert.equal(d.out["fix_done:false"].title, "🛠️ MR 返修完成｜demo !12");
  assert.equal(d.out["fix_needs_human:false"].title, "🆘 MR 返修需人工｜demo !12");
  assert.equal(d.out["auto_merge_needs_human:false"].title, "🤖 独立合并审核需人工｜demo-7");
  assert.equal(d.out["merged:false"].title, "✅ MR 已合并｜demo !12");
  assert.equal(d.out["closed:false"].title, "🚪 MR 已关闭（未合并）｜demo !12");
  assert.ok(d.out["delivered:false"].content.includes("✅ 主控验收第 2 轮通过"));
  assert.ok(d.out["delivered:false"].content.includes("提交 01234567"));
  assert.ok(d.out["fix_done:false"].content.includes("✅ 已按 3 条评论返修，推送提交 fedcba98"));
  assert.ok(d.out["merged:true"].content.includes("已自动关闭"));
  assert.ok(d.out["merged:false"].content.includes("未自动关闭"));
  assert.equal(d.out["blocked:false"].title, "⏸️ 任务需人工介入｜demo-7");
  assert.ok(d.out["blocked:false"].content.includes("hc attach plane-demo-7"));
  assert.ok(d.out["blocked:false"].content.includes("[!12](https://git.example.com/g/demo/-/merge_requests/12)"));
  assert.equal(d.ctx.urls["work.url"], "https://plane.example.com/team-a/projects/p-1/issues/wi-1/");
  assert.equal(d.ctx.urls["mr.url"], "https://git.example.com/g/demo/-/merge_requests/12");
  assert.equal(d.ctx.raw["work.title"], "修复登录");
});

test("mr-notify：未配置 Webhook 或未启用事件不写记录；同一去重键只发送一次并回写结果", () => {
  const d = run(`
    import { initDb, dbRun, dbGet, dbAll } from "./src/db.ts";
    import { notifyBinding } from "./src/mr-notify.ts";
    initDb();
    ${ROW_SQL}
    const row = insertRow();
    const sent = [];
    const kit = { async pushMessage(factory, opts) { sent.push({ opts, msg: await factory("feishu") }); return [{ channel: "feishu", status: "accepted" }]; } };
    const env = { FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/x" };
    const events = new Set(["delivered", "failed"]);
    const noAssignees = async () => [];
    const noWebhook = notifyBinding(row, "delivered", { key: 12 }, { env: {}, kit, events, fetchAssignees: noAssignees });
    const disabled = notifyBinding(row, "merged", { key: 12 }, { env, kit, events, fetchAssignees: noAssignees });
    const first = notifyBinding(row, "delivered", { key: 12 }, { env, kit, events, fetchAssignees: noAssignees });
    const dup = notifyBinding(row, "delivered", { key: 12 }, { env, kit, events, fetchAssignees: noAssignees });
    await first;
    const other = notifyBinding(row, "failed", { key: "100:repo_not_found" }, { env, kit, events, fetchAssignees: noAssignees });
    await other;
    console.log(JSON.stringify({
      noWebhook, disabled, dup, sentCount: sent.length, channels: sent.map(s => s.opts.channels),
      title: sent[0].msg.title,
      rows: dbAll("SELECT event, dedup_key, channel, status, code FROM notifications ORDER BY id"),
    }));
  `);
  assert.equal(d.noWebhook, null);
  assert.equal(d.disabled, null);
  assert.equal(d.dup, null);
  assert.equal(d.sentCount, 2);
  assert.deepEqual(d.channels, [["feishu"], ["feishu"]]);
  assert.equal(d.title, "👀 MR 待审核｜demo !12");
  assert.deepEqual(d.rows, [
    { event: "delivered", dedup_key: "delivered:1:12", channel: "feishu", status: "accepted", code: "" },
    { event: "failed", dedup_key: "failed:1:100:repo_not_found", channel: "feishu", status: "accepted", code: "" },
  ]);
});

test("mr-notify：发送失败、抛错与模板错误分别记录，已安装模板优先于内置模板，遗留 sending 有提示", () => {
  const d = run(`
    import fs from "node:fs";
    import path from "node:path";
    import { initDb, dbRun, dbGet, dbAll } from "./src/db.ts";
    import { notifyBinding, reportStaleNotifications } from "./src/mr-notify.ts";
    initDb();
    ${ROW_SQL}
    const row = insertRow();
    const env = { FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/x" };
    const events = new Set(["delivered", "fix_done", "failed", "closed"]);
    const titles = [];
    const failing = { async pushMessage() { return [{ channel: "feishu", status: "unknown", code: "TIMEOUT" }]; } };
    const throwing = { async pushMessage() { throw new Error("boom secret"); } };
    const capture = { async pushMessage(f) { titles.push((await f("feishu")).title); return [{ channel: "feishu", status: "accepted" }]; } };
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR, "mrn-tpl-"));
    fs.writeFileSync(path.join(dir, "failed.md"), "自定义 {{work.ident}}\\n正文 {{nope}}");
    fs.writeFileSync(path.join(dir, "closed.md"), "自定义关闭 {{work.ident}}\\n正文");
    let pushedOnBadTemplate = false;
    const spy = { async pushMessage() { pushedOnBadTemplate = true; return []; } };
    const noAssignees = async () => [];
    await notifyBinding(row, "delivered", { key: 1 }, { env, kit: failing, events, templateDir: dir, fetchAssignees: noAssignees });
    await notifyBinding(row, "fix_done", { key: "b1" }, { env, kit: throwing, events, templateDir: dir, fetchAssignees: noAssignees });
    await notifyBinding(row, "failed", { key: "x" }, { env, kit: spy, events, templateDir: dir, fetchAssignees: noAssignees });
    await notifyBinding(row, "closed", { key: 12 }, { env, kit: capture, events, templateDir: dir, fetchAssignees: noAssignees });
    dbRun("INSERT INTO notifications (binding_id, event, dedup_key, channel, status, created_at) VALUES (1, 'delivered', 'delivered:1:99', 'feishu', 'sending', 1)");
    const logs = [];
    const orig = console.log;
    console.log = (m) => logs.push(String(m));
    reportStaleNotifications();
    console.log = orig;
    console.log(JSON.stringify({
      rows: dbAll("SELECT dedup_key, status, code FROM notifications ORDER BY id"),
      pushedOnBadTemplate, titles, stale: logs.join("\\n"),
    }));
  `);
  assert.deepEqual(d.rows, [
    { dedup_key: "delivered:1:1", status: "unknown", code: "TIMEOUT" },
    { dedup_key: "fix_done:1:b1", status: "unknown", code: "NOTIFY_FAILED" },
    { dedup_key: "failed:1:x", status: "failed", code: "INVALID_MESSAGE" },
    { dedup_key: "closed:1:12", status: "accepted", code: "" },
    { dedup_key: "delivered:1:99", status: "sending", code: "" },
  ]);
  assert.equal(d.pushedOnBadTemplate, false);
  assert.deepEqual(d.titles, ["自定义关闭 demo-7"]);
  assert.match(d.stale, /1 条通知停留在 sending.*delivered:1:99/);
  assert.ok(!d.stale.includes("boom secret"));
});

test("config：NOTIFY_EVENTS 默认七类，可显式指定并忽略未知名称", () => {
  const d = run(`
    const { NOTIFY_EVENTS } = await import("./src/config.ts");
    console.log(JSON.stringify([...NOTIFY_EVENTS]));
  `);
  assert.deepEqual(d, ["delivered", "delivery_blocked", "fix_done", "fix_needs_human", "failed", "blocked", "auto_merge_needs_human"]);
  const e = run(`
    const { NOTIFY_EVENTS } = await import("./src/config.ts");
    console.log(JSON.stringify([...NOTIFY_EVENTS]));
  `, { NOTIFY_EVENTS: "merged, bogus ,closed" });
  assert.deepEqual(e, ["merged", "closed"]);
});

test("mr-notify：GitLab Webhook 重复投递同一交付只向飞书发送一张卡片（本地 HTTPS 模拟）", () => {
  const d = run(`
    import fs from "node:fs";
    import path from "node:path";
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR, "mrn-tls-"));
    const key = path.join(dir, "key.pem"), cert = path.join(dir, "cert.pem");
    const gen = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
      "-days", "1", "-subj", "/CN=127.0.0.1"], { stderr: "pipe" });
    if (gen.exitCode !== 0) throw new Error("openssl failed");
    // 通知发送前会实时查询 Plane 负责人：webhook 路径无法注入 fetchAssignees，这里让 Plane 请求立即失败，
    // 否则真实网络时延会把发送拖过下面的等待上限，迟到的日志行还会破坏 stdout 末行的 JSON。
    const netFetch = globalThis.fetch;
    const planeRequests = [];
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://plane.example.com/")) {
        planeRequests.push(url);
        return Promise.reject(new Error("offline"));
      }
      return netFetch(input, init);
    };
    const bodies = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1",
      tls: { key: Bun.file(key), cert: Bun.file(cert) },
      async fetch(req) { bodies.push(await req.json()); return Response.json({ code: 0 }); } });
    process.env.FEISHU_WEBHOOK = "https://127.0.0.1:" + server.port + "/open-apis/bot/v2/hook/test";

    const { initDb, dbRun, dbGet, dbAll } = await import("./src/db.ts");
    const { handleGitlabMrEvent } = await import("./src/gitlab.ts");
    const { notifyBinding } = await import("./src/mr-notify.ts");
    initDb();
    ${ROW_SQL}
    const row = insertRow({ status: "working", mr_iid: null, mr_url: "" });
    const payload = { object_kind: "merge_request", project: { id: 5, path: "demo" },
      object_attributes: { action: "open", iid: 12, source_branch: "feat/demo-7",
        url: "https://git.example.com/g/demo/-/merge_requests/12",
        description: "Refs demo-7\\nPlane-Binding: " + row.id, last_commit: { id: "abc" } } };
    await handleGitlabMrEvent(payload);
    await handleGitlabMrEvent(payload);
    // 调度对账路径随后确认同一交付
    await notifyBinding(dbGet("SELECT * FROM work_bindings WHERE id = ?", row.id), "delivered", { key: 12 });
    for (let i = 0; i < 50 && dbAll("SELECT 1 FROM notifications WHERE status = 'sending'").length; i++) await Bun.sleep(20);
    server.stop(true);
    console.log(JSON.stringify({ bodies, rows: dbAll("SELECT dedup_key, status FROM notifications"),
      planeRequests: planeRequests.length,
      status: dbGet("SELECT status FROM work_bindings WHERE id = ?", row.id).status }));
  `, { NODE_TLS_REJECT_UNAUTHORIZED: "0", WORKER_IDLE_TIMEOUT_SECONDS: "900" });
  assert.equal(d.status, "mr_open");
  assert.ok(d.planeRequests >= 1, "负责人查询应被拦在本测试内，不得真实出网");
  assert.equal(d.bodies.length, 1);
  assert.equal(d.bodies[0].msg_type, "interactive");
  assert.equal(d.bodies[0].card.header.title.content, "👀 MR 待审核｜demo !12");
  assert.ok(d.bodies[0].card.elements[0].content.includes("[!12](https://git.example.com/g/demo/-/merge_requests/12)"));
  assert.deepEqual(d.rows, [{ dedup_key: "delivered:1:12", status: "accepted" }]);
});

test("config：通知从 XDG 配置目录逐事件覆盖，忽略显式 .env 所在仓库，缺失时回退内置模板", () => {
  const d = run(`
    import fs from "node:fs";
    import path from "node:path";
    const repo = path.join(process.env.HOME, "repo");
    process.env.XDG_CONFIG_HOME = path.join(process.env.HOME, "custom");
    const dir = path.join(process.env.XDG_CONFIG_HOME, "plane-herdr", "notify");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "failed.md"), "覆盖模板\\n正文");
    fs.mkdirSync(path.join(repo, "templates", "notify"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".env"), "");
    fs.writeFileSync(path.join(repo, "templates", "notify", "failed.md"), "仓库模板\\n正文");
    process.env.HERDR_ENV_FILE = path.join(repo, ".env");
    const { NOTIFY_TEMPLATE_DIR } = await import("./src/config.ts");
    const { loadTemplate, BUILTIN_TEMPLATES } = await import("./src/mr-notify.ts");
    console.log(JSON.stringify({
      dirOk: NOTIFY_TEMPLATE_DIR === dir,
      failed: loadTemplate("failed"),
      closedIsBuiltin: loadTemplate("closed") === BUILTIN_TEMPLATES.closed,
      emptyDirIsBuiltin: loadTemplate("failed", "") === BUILTIN_TEMPLATES.failed,
    }));
  `);
  assert.deepEqual(d, { dirOk: true, failed: "覆盖模板\n正文", closedIsBuiltin: true, emptyDirIsBuiltin: true });
});

test("mr-notify：配置了凭据的渠道都发送，飞书用 Markdown、其余用纯文本，邮件发往 EMAIL_TO，按渠道独立去重", () => {
  const d = run(`
    import { initDb, dbRun, dbGet, dbAll } from "./src/db.ts";
    import { notifyBinding } from "./src/mr-notify.ts";
    initDb();
    ${ROW_SQL}
    const row = insertRow({ prompt_title: "修复 *登录*" });
    const calls = [];
    const kit = { async pushMessage(factory, { channels }) {
      const out = [];
      for (const ch of channels) {
        calls.push({ ch, msg: await factory(ch) });
        out.push(ch === "dingtalk" ? { channel: ch, status: "failed", code: "REJECTED" } : { channel: ch, status: "accepted" });
      }
      return out;
    } };
    const events = new Set(["delivered"]);
    const noAssignees = async () => [];
    const env1 = { FEISHU_WEBHOOK: "https://f/x", DINGDING_WEBHOOK: "https://d/x",
      EMAIL_USER: "bot@example.com", EMAIL_PASS: "p", EMAIL_TO: "a@example.com, b@example.com" };
    await notifyBinding(row, "delivered", { key: 12 }, { env: env1, kit, events, fetchAssignees: noAssignees });
    const firstChannels = calls.map(c => c.ch);
    // 后来新增 Telegram：已发送过的渠道不重复，只发新渠道
    const env2 = { ...env1, TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "c" };
    await notifyBinding(row, "delivered", { key: 12 }, { env: env2, kit, events, fetchAssignees: noAssignees });
    const again = notifyBinding(row, "delivered", { key: 12 }, { env: env2, kit, events, fetchAssignees: noAssignees });
    const by = Object.fromEntries(calls.map(c => [c.ch, c.msg]));
    console.log(JSON.stringify({ firstChannels, allChannels: calls.map(c => c.ch), again, by,
      rows: dbAll("SELECT channel, status, code FROM notifications ORDER BY id") }));
  `);
  assert.deepEqual(d.firstChannels.sort(), ["dingtalk", "email", "feishu"]);
  assert.deepEqual(d.allChannels.slice(3), ["telegram"]);
  assert.equal(d.again, null);
  assert.ok(d.by.feishu.content.includes("**修复 \\*登录\\***"), d.by.feishu.content);
  assert.ok(d.by.feishu.content.includes("[!12](https://git.example.com/g/demo/-/merge_requests/12)"));
  assert.ok(d.by.dingtalk.content.startsWith("修复 *登录*\n"), d.by.dingtalk.content);
  assert.ok(d.by.dingtalk.content.includes("MR：!12 https://git.example.com/g/demo/-/merge_requests/12"), d.by.dingtalk.content);
  assert.ok(!d.by.dingtalk.content.includes("**") && !d.by.dingtalk.content.includes("]("));
  assert.deepEqual(d.by.email.to, ["a@example.com", "b@example.com"]);
  assert.equal(d.by.email.title, "👀 MR 待审核｜demo !12");
  assert.equal(d.by.feishu.to, undefined);
  const rows = Object.fromEntries(d.rows.map((r: any) => [r.channel, r]));
  assert.deepEqual(rows.dingtalk, { channel: "dingtalk", status: "failed", code: "REJECTED" });
  assert.equal(rows.feishu.status, "accepted");
  assert.equal(rows.email.status, "accepted");
  assert.equal(rows.telegram.status, "accepted");
  assert.equal(d.rows.length, 4);
});

test("mr-notify：没有任何渠道凭据时不写记录", () => {
  const d = run(`
    import { initDb, dbRun, dbGet, dbAll } from "./src/db.ts";
    import { notifyBinding } from "./src/mr-notify.ts";
    initDb();
    ${ROW_SQL}
    const row = insertRow();
    const r = notifyBinding(row, "delivered", { key: 1 }, { env: {}, events: new Set(["delivered"]),
      kit: { async pushMessage() { throw new Error("不应调用"); } } });
    console.log(JSON.stringify({ r, n: dbAll("SELECT 1 FROM notifications").length }));
  `);
  assert.deepEqual(d, { r: null, n: 0 });
});

test("mr-notify：全部模板在有负责人时展示负责人行、无负责人时隐藏；实时查询失败不阻断通知发送", () => {
  const d = run(`
    import { initDb, dbRun, dbGet } from "./src/db.ts";
    import { BUILTIN_TEMPLATES, buildContext, notifyBinding, renderVariants } from "./src/mr-notify.ts";
    initDb();
    ${ROW_SQL}
    const row = insertRow();
    const withAssignee = {};
    const withoutAssignee = {};
    for (const event of Object.keys(BUILTIN_TEMPLATES)) {
      const ctxOn = buildContext(row, event, { key: 1, assignee: "hubert_x、alice" });
      const ctxOff = buildContext(row, event, { key: 1 });
      withAssignee[event] = renderVariants(BUILTIN_TEMPLATES[event], ctxOn.raw, ctxOn.urls, ctxOn.flags);
      withoutAssignee[event] = renderVariants(BUILTIN_TEMPLATES[event], ctxOff.raw, ctxOff.urls, ctxOff.flags);
    }

    const sent = [];
    const kit = {
      async pushMessage(factory) {
        sent.push(await factory("feishu"));
        return [{ channel: "feishu", status: "accepted" }];
      },
    };
    const env = { FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/x" };
    const events = new Set(["delivered", "failed"]);
    await notifyBinding(row, "delivered", { key: "a1" }, {
      env, kit, events,
      fetchAssignees: async () => ["hubert", "alice"],
    });
    await notifyBinding(row, "failed", { key: "a2" }, {
      env, kit, events,
      fetchAssignees: async () => { throw new Error("plane down"); },
    });
    console.log(JSON.stringify({ withAssignee, withoutAssignee, sent }));
  `);
  for (const [event, msg] of Object.entries<any>(d.withAssignee)) {
    assert.ok(msg.markdown.includes("负责人：hubert\\_x、alice"), `${event} md: ${msg.markdown}`);
    assert.ok(msg.plain.includes("负责人：hubert_x、alice"), `${event} plain: ${msg.plain}`);
  }
  for (const [event, msg] of Object.entries<any>(d.withoutAssignee)) {
    assert.ok(!msg.markdown.includes("负责人："), `${event} should hide assignee: ${msg.markdown}`);
    assert.ok(!msg.plain.includes("负责人："), `${event} should hide assignee: ${msg.plain}`);
  }
  assert.equal(d.sent.length, 2);
  assert.ok(d.sent[0].content.includes("负责人：hubert、alice"), d.sent[0].content);
  assert.ok(!d.sent[1].content.includes("负责人："), d.sent[1].content);
});

test("mr-notify：失败与需人工通知明确展示阶段，并从本地报告提取具体阻塞问题摘要", () => {
  const d = run(`
    import fs from "node:fs";
    import path from "node:path";
    import { initDb, dbRun, dbGet } from "./src/db.ts";
    import { BUILTIN_TEMPLATES, buildContext, extractReviewIssues, renderVariants } from "./src/mr-notify.ts";
    initDb();
    ${ROW_SQL}
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR, "mrn-stage-"));
    const row = insertRow({ needs_human: 1, status: "failed", fail_reason: "worker_exited:developing:server_stop" });
    const dir = path.join(root, "binding-" + row.id);
    fs.mkdirSync(dir, { recursive: true });
    const deliveryReport = path.join(dir, "accept-r1.md");
    fs.writeFileSync(deliveryReport, [
      "## META",
      "Round: 1",
      "## VERDICT",
      "FAIL",
      "## SUMMARY",
      "真机验收受阻",
      "## ISSUES",
      "- [BLOCKING] 无在线真机，请接入设备后验证",
    ].join("\\n"));
    const fixReport = path.join(dir, "accept-b1-r1.md");
    fs.writeFileSync(fixReport, [
      "## VERDICT",
      "FAIL",
      "## SUMMARY",
      "返修复验摘要",
      "## ISSUES",
      "- [BLOCKING] 表单校验未覆盖空字符串",
    ].join("\\n"));
    const noneReport = path.join(dir, "report-none.md");
    fs.writeFileSync(noneReport, [
      "## VERDICT",
      "FAIL",
      "## SUMMARY",
      "回退到摘要文本",
      "## ISSUES",
      "NONE",
    ].join("\\n"));
    const longReport = path.join(dir, "report-long.md");
    fs.writeFileSync(longReport, "## VERDICT\\nFAIL\\n## SUMMARY\\nS\\n## ISSUES\\n" + "长".repeat(500));

    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
      phase: "developing",
      sha: "fbaa11320000", report: deliveryReport, reason: "device_busy",
      mr_fix: { batch_id: "b1", note_ids: [1], commit_sha: "abcd1234", last_error: "fix_review_failed", history: [{ report_path: fixReport }] },
      auto_review: { round: 2, status: "aborted", feedback: "缺少单元测试覆盖边界条件" },
    }));

    const render = (event, detail = { key: 1 }, overrides = {}) => {
      const ctx = buildContext({ ...row, ...overrides }, event, detail, root);
      return renderVariants(BUILTIN_TEMPLATES[event], ctx.raw, ctx.urls, ctx.flags);
    };

    console.log(JSON.stringify({
      delivered: render("delivered"),
      firstBlocked: render("delivery_blocked", { key: 1 }, { status: "blocked", fail_reason: "", mr_iid: null, mr_url: "" }),
      fixBlocked: render("delivery_blocked", { key: 2 }, { status: "blocked", fail_reason: "表单测试失败" }),
      fixNeedsHuman: render("fix_needs_human"),
      autoDiff: render("auto_merge_needs_human", { key: 1, autoReviewRound: 2, autoReviewReason: "达到独立审核轮次上限" }),
      autoSame: render("auto_merge_needs_human", { key: 1, autoReviewRound: 2, autoReviewReason: "缺少单元测试覆盖边界条件" }),
      failed: render("failed"),
      noneFallback: extractReviewIssues(noneReport),
      truncated: extractReviewIssues(longReport, 50),
    }));
  `);
  assert.ok(d.delivered.plain.includes("需人工审查，跳过自动合并"), d.delivered.plain);
  assert.doesNotMatch(d.delivered.plain, /轮通过|轮未通过/);
  assert.ok(d.delivered.plain.includes("herdr-ctl reports "), d.delivered.plain);

  assert.equal(d.firstBlocked.title, "⛔ 交付受阻｜demo-7");
  assert.match(d.firstBlocked.plain, /首次交付受阻.*尚未推送/);
  assert.match(d.firstBlocked.plain, /原因：device_busy/);
  assert.match(d.firstBlocked.plain, /主控验收记录：\n- \[BLOCKING\] 无在线真机，请接入设备后验证/);
  assert.match(d.firstBlocked.plain, /本地提交：fbaa1132/);
  assert.match(d.firstBlocked.plain, /工作区：\/w/);
  assert.match(d.firstBlocked.plain, /herdr-ctl resume 1/);
  assert.doesNotMatch(d.firstBlocked.plain, /MR：|hc attach|表单校验/);
  assert.match(d.fixBlocked.plain, /MR 评论返修受阻.*尚未推送/);
  assert.match(d.fixBlocked.plain, /原因：表单测试失败/);
  assert.match(d.fixBlocked.plain, /表单校验未覆盖空字符串/);
  assert.match(d.fixBlocked.plain, /本地提交：abcd1234/);
  assert.match(d.fixBlocked.plain, /MR：!12/);
  assert.doesNotMatch(d.fixBlocked.plain, /无在线真机|fbaa1132/);

  assert.ok(d.fixNeedsHuman.plain.includes("阶段：MR 评论返修（主控验收）"), d.fixNeedsHuman.plain);
  assert.ok(d.fixNeedsHuman.plain.includes("表单校验未覆盖空字符串"), d.fixNeedsHuman.plain);

  assert.ok(d.autoDiff.plain.includes("阶段：独立合并审核（merge-reviewer）"), d.autoDiff.plain);
  assert.ok(d.autoDiff.plain.includes("⚠️ 原因：达到独立审核轮次上限"), d.autoDiff.plain);
  assert.ok(d.autoDiff.plain.includes("审核意见：\n缺少单元测试覆盖边界条件"), d.autoDiff.plain);
  assert.ok(!d.autoSame.plain.includes("审核意见："), d.autoSame.plain);

  assert.ok(d.failed.plain.includes("阶段：主控调度与开发"), d.failed.plain);
  assert.ok(d.failed.plain.includes("herdr-core 服务停止导致终端中断（worker_exited:developing:server_stop）"), d.failed.plain);
  assert.equal(d.noneFallback, "回退到摘要文本");
  assert.equal(d.truncated.length, 51);
  assert.ok(d.truncated.endsWith("…"));
});

test("mr-notify：fail_reason 机器码转为具体中文说明，并在失败通知中附带终端末尾日志", () => {
  const d = run(`
    import fs from "node:fs";
    import path from "node:path";
    import { initDb, dbRun, dbGet } from "./src/db.ts";
    import { BUILTIN_TEMPLATES, buildContext, extractLatestLogTail, formatFailReason, renderVariants } from "./src/mr-notify.ts";
    initDb();
    ${ROW_SQL}
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR, "mrn-fail-"));
    const row = insertRow({ status: "failed", fail_reason: "worker_exited:developing:exited" });
    const dir = path.join(root, "binding-" + row.id);
    fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "logs", "t1.log"), [
      "\\x1b[32mStarting codex...\\x1b[0m",
      "",
      "\\x1b[31mError: 429 rate limit exceeded\\x1b[0m",
      "Process exited with code 1",
    ].join("\\n"));
    const ctx = buildContext(row, "failed", { key: 1 }, root);
    const rendered = renderVariants(BUILTIN_TEMPLATES.failed, ctx.raw, ctx.urls, ctx.flags);
    console.log(JSON.stringify({
      rendered,
      tail: extractLatestLogTail(dir),
      samples: {
        exited: formatFailReason("worker_exited:developing:exited"),
        stall: formatFailReason("stall_timeout:developing"),
        working: formatFailReason("working_timeout:reviewing"),
        fixTimeout: formatFailReason("mr_fix_needs_human:fix_timeout"),
        repo: formatFailReason("repo_not_found"),
        wt: formatFailReason("worktree_prepare_failed:git fetch failed"),
      },
    }));
  `);
  assert.equal(d.samples.exited, "主控终端已退出且未生成对应 MR（worker_exited:developing:exited）");
  assert.ok(d.samples.stall.includes("停摆超时"));
  assert.ok(d.samples.working.includes("有效执行时长超过上限"));
  assert.ok(d.samples.fixTimeout.includes("返修有效执行时长超过上限"));
  assert.ok(d.samples.repo.includes("未找到对应 GitLab 仓库"));
  assert.equal(d.samples.wt, "准备 worktree 失败：git fetch failed");
  assert.ok(!d.tail.includes("\x1b"), d.tail);
  assert.ok(d.rendered.plain.includes("主控终端已退出且未生成对应 MR（worker_exited:developing:exited）"), d.rendered.plain);
  assert.ok(d.rendered.plain.includes("现场信息：\nStarting codex...\nError: 429 rate limit exceeded\nProcess exited with code 1"), d.rendered.plain);
});
