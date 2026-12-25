import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir } from "./_helpers.ts";

const EXPORT_CONFIG_SCRIPT = `
import * as cfg from "./src/config.ts";
console.log(JSON.stringify({
  ENV_FILES: cfg.ENV_FILES,
  DB_PATH: cfg.DB_PATH,
  ARTIFACTS_ROOT: cfg.ARTIFACTS_ROOT,
  WORKSPACE_ROOT: cfg.WORKSPACE_ROOT,
  WORKTREES_ROOT: cfg.WORKTREES_ROOT,
  PORT: cfg.PORT,
  HOST: cfg.HOST,
  SEARCH_ROOTS: cfg.SEARCH_ROOTS,
  SEARCH_MAX_DEPTH: cfg.SEARCH_MAX_DEPTH,
  PLANE_URL: cfg.PLANE_URL,
  TARGET_LABEL: cfg.TARGET_LABEL,
  GITLAB_URL: cfg.GITLAB_URL,
  GITLAB_TOKEN: cfg.GITLAB_TOKEN,
  GITLAB_MERGE_TOKEN: cfg.GITLAB_MERGE_TOKEN,
  GITLAB_WEBHOOK_TOKEN: cfg.GITLAB_WEBHOOK_TOKEN,
  GITLAB_GROUP: cfg.GITLAB_GROUP,
  ORCHESTRATOR_TEMPLATE: cfg.ORCHESTRATOR_TEMPLATE,
  MERGE_REVIEW_TEMPLATE: cfg.MERGE_REVIEW_TEMPLATE,
  ORCHESTRATOR_COMMAND: cfg.ORCHESTRATOR_COMMAND,
  WORKER_COMMAND: cfg.WORKER_COMMAND,
  MERGE_REVIEWER_COMMAND: cfg.MERGE_REVIEWER_COMMAND,
  MAX_CONCURRENT: cfg.MAX_CONCURRENT,
  MAX_WORKING_SECONDS: cfg.MAX_WORKING_SECONDS,
  WORKER_IDLE_TIMEOUT_SECONDS: cfg.WORKER_IDLE_TIMEOUT_SECONDS,
  MAX_FIX_ROUNDS: cfg.MAX_FIX_ROUNDS,
  NOTIFY_EVENTS: [...cfg.NOTIFY_EVENTS],
  STALL_RELEASE_SEC: cfg.STALL_RELEASE_SEC,
  STALL_MAX_SECONDS: cfg.STALL_MAX_SECONDS,
  BOOT_GRACE_SEC: cfg.BOOT_GRACE_SEC,
  REVIEW_TRIGGER_KEYWORD: cfg.REVIEW_TRIGGER_KEYWORD,
  REVIEW_DEBOUNCE_SEC: cfg.REVIEW_DEBOUNCE_SEC,
  POLL_INTERVAL: cfg.POLL_INTERVAL,
  AUTO_MERGE_ENABLED: cfg.AUTO_MERGE_ENABLED,
  AUTO_MERGE_DELAY_SEC: cfg.AUTO_MERGE_DELAY_SEC,
  AUTO_MERGE_MAX_ROUNDS: cfg.AUTO_MERGE_MAX_ROUNDS,
  AUTO_MERGE_REVIEW_TIMEOUT_SEC: cfg.AUTO_MERGE_REVIEW_TIMEOUT_SEC,
  AUTO_MERGE_CI_GRACE_SEC: cfg.AUTO_MERGE_CI_GRACE_SEC,
  MAX_MERGE_REVIEW_CONCURRENT: cfg.MAX_MERGE_REVIEW_CONCURRENT,
  AUTO_MERGE_DELETE_SOURCE_BRANCH: cfg.AUTO_MERGE_DELETE_SOURCE_BRANCH,
  LOG_RAW_PAYLOAD: cfg.LOG_RAW_PAYLOAD,
  HC: cfg.HC,
  PATROL_INTERVAL_MS: cfg.PATROL_INTERVAL_MS,
  WORKSPACES: [...cfg.WORKSPACES.entries()],
}));
`;

test("config：空环境下的所有默认值与路径展开规则", () => {
  withTempDir("herdr-cfg-default-", (home) => {
    const res = runIsolated(EXPORT_CONFIG_SCRIPT, { HOME: home });
    assert.equal(res.exitCode, 0, res.stderr);
    const cfg = res.json();

    assert.deepEqual(cfg.ENV_FILES, []);
    assert.equal(cfg.DB_PATH, path.join(home, ".local/share/herdr-queue/jobs.db"));
    assert.equal(cfg.ARTIFACTS_ROOT, path.join(home, ".local/share/herdr-queue/artifacts"));
    assert.equal(cfg.WORKSPACE_ROOT, path.join(home, "Projects"));
    assert.equal(cfg.WORKTREES_ROOT, path.join(home, "Projects/.worktrees"));
    assert.equal(cfg.PORT, 8901);
    assert.equal(cfg.HOST, "127.0.0.1");
    assert.deepEqual(cfg.SEARCH_ROOTS, []);
    assert.equal(cfg.SEARCH_MAX_DEPTH, 3);
    assert.equal(cfg.PLANE_URL, "");
    assert.equal(cfg.TARGET_LABEL, "agent-ready");
    assert.equal(cfg.GITLAB_URL, "");
    assert.equal(cfg.ORCHESTRATOR_TEMPLATE, "plane-orchestrator");
    assert.equal(cfg.MERGE_REVIEW_TEMPLATE, "plane-merge-reviewer");
    assert.equal(cfg.ORCHESTRATOR_COMMAND, "");
    assert.equal(cfg.WORKER_COMMAND, "");
    assert.equal(cfg.MERGE_REVIEWER_COMMAND, "");
    assert.equal(cfg.MAX_CONCURRENT, 3);
    assert.equal(cfg.MAX_WORKING_SECONDS, 10800);
    assert.equal(cfg.WORKER_IDLE_TIMEOUT_SECONDS, 900);
    assert.equal(cfg.MAX_FIX_ROUNDS, 2);
    assert.ok(cfg.NOTIFY_EVENTS.includes("delivery_blocked"));
    assert.ok(cfg.NOTIFY_EVENTS.includes("blocked"));
    assert.equal(cfg.STALL_RELEASE_SEC, 300);
    assert.equal(cfg.STALL_MAX_SECONDS, 21600);
    assert.equal(cfg.BOOT_GRACE_SEC, 30);
    assert.equal(cfg.REVIEW_TRIGGER_KEYWORD, "@plane");
    assert.equal(cfg.REVIEW_DEBOUNCE_SEC, 15);
    assert.equal(cfg.POLL_INTERVAL, 10);
    assert.equal(cfg.AUTO_MERGE_ENABLED, false);
    assert.equal(cfg.GITLAB_MERGE_TOKEN, "");
    assert.equal(cfg.AUTO_MERGE_DELAY_SEC, 300);
    assert.equal(cfg.AUTO_MERGE_MAX_ROUNDS, 2);
    assert.equal(cfg.AUTO_MERGE_REVIEW_TIMEOUT_SEC, 900);
    assert.equal(cfg.AUTO_MERGE_CI_GRACE_SEC, 15);
    assert.equal(cfg.MAX_MERGE_REVIEW_CONCURRENT, 1);
    assert.equal(cfg.AUTO_MERGE_DELETE_SOURCE_BRANCH, true);
    assert.equal(cfg.LOG_RAW_PAYLOAD, true);
    assert.equal(cfg.HC, "hc");
    assert.equal(cfg.PATROL_INTERVAL_MS, 60 * 60_000);
    assert.deepEqual(cfg.WORKSPACES, []);
  });
});

test("config：环境变量解析（数字回退、负数钳制、URL 去尾斜杠、SEARCH_ROOTS 与 ~ 展开）", () => {
  withTempDir("herdr-cfg-custom-", (home) => {
    const res = runIsolated(EXPORT_CONFIG_SCRIPT, {
      HOME: home,
      QUEUE_DB: "~/custom-db/q.db",
      WORKSPACE_ROOT: "~",
      PORT: "not-a-number",
      HOST: "",
      SEARCH_ROOTS: " ~/repos/a : : ~/repos/b : ~other/c ",
      SEARCH_MAX_DEPTH: "5",
      PLANE_URL: "https://plane.example.invalid///",
      GITLAB_URL: "https://gitlab.example.invalid/",
      GITLAB_TOKEN: "glpat-base",
      GITLAB_MERGE_TOKEN: "glpat-merge",
      AUTO_MERGE_ENABLED: "1",
      AUTO_MERGE_DELAY_SEC: "0",
      AUTO_MERGE_MAX_ROUNDS: "4",
      AUTO_MERGE_REVIEW_TIMEOUT_SEC: "60",
      AUTO_MERGE_CI_GRACE_SEC: "5",
      MAX_MERGE_REVIEW_CONCURRENT: "2",
      AUTO_MERGE_DELETE_SOURCE_BRANCH: "0",
      MAX_WORKING_SECONDS: "1800",
      STALL_RELEASE_SEC: "120",
      STALL_MAX_SECONDS: "-5",
      WORKER_IDLE_TIMEOUT_SECONDS: "-50",
      LOG_RAW_PAYLOAD: "0",
      PATROL_INTERVAL_MIN: "-1",
      HC_BIN: "/custom/bin/hc",
      ORCHESTRATOR_TEMPLATE: "custom-orchestrator",
      MERGE_REVIEW_TEMPLATE: "custom-reviewer",
      ORCHESTRATOR_COMMAND: " codex --no-daemon  ",
      WORKER_COMMAND: "  kiro-cli chat --trust-all-tools  ",
      MAX_CONCURRENT: "5",
      MAX_FIX_ROUNDS: "0",
      NOTIFY_EVENTS: "delivery_blocked",
    });
    assert.equal(res.exitCode, 0, res.stderr);
    const cfg = res.json();

    // 旧环境变量不能替换依赖固定协议的主控与合并审核模板。
    assert.equal(cfg.ORCHESTRATOR_TEMPLATE, "plane-orchestrator");
    assert.equal(cfg.MERGE_REVIEW_TEMPLATE, "plane-merge-reviewer");
    assert.equal(cfg.ORCHESTRATOR_COMMAND, "codex --no-daemon");
    assert.equal(cfg.WORKER_COMMAND, "kiro-cli chat --trust-all-tools");
    assert.equal(cfg.MAX_CONCURRENT, 5);
    assert.equal(cfg.MAX_FIX_ROUNDS, 0);
    assert.deepEqual(cfg.NOTIFY_EVENTS, ["delivery_blocked"]);
    assert.equal(cfg.DB_PATH, path.join(home, "custom-db/q.db"));
    assert.equal(cfg.ARTIFACTS_ROOT, path.join(home, "custom-db/artifacts"));
    assert.equal(cfg.WORKSPACE_ROOT, home);
    assert.equal(cfg.PORT, 8901);
    assert.equal(cfg.HOST, "127.0.0.1");
    assert.deepEqual(cfg.SEARCH_ROOTS, [
      path.join(home, "repos/a"),
      path.join(home, "repos/b"),
      "~other/c",
    ]);
    assert.equal(cfg.SEARCH_MAX_DEPTH, 5);
    assert.equal(cfg.PLANE_URL, "https://plane.example.invalid");
    assert.equal(cfg.GITLAB_URL, "https://gitlab.example.invalid");
    assert.equal(cfg.GITLAB_MERGE_TOKEN, "glpat-merge");
    assert.equal(cfg.AUTO_MERGE_ENABLED, true);
    assert.equal(cfg.AUTO_MERGE_DELAY_SEC, 0);
    assert.equal(cfg.AUTO_MERGE_MAX_ROUNDS, 4);
    assert.equal(cfg.AUTO_MERGE_REVIEW_TIMEOUT_SEC, 60);
    assert.equal(cfg.AUTO_MERGE_CI_GRACE_SEC, 5);
    assert.equal(cfg.MAX_MERGE_REVIEW_CONCURRENT, 2);
    assert.equal(cfg.AUTO_MERGE_DELETE_SOURCE_BRANCH, false);
    assert.equal(cfg.MAX_WORKING_SECONDS, 1800);
    assert.equal(cfg.STALL_RELEASE_SEC, 120);
    assert.equal(cfg.STALL_MAX_SECONDS, 0);
    assert.equal(cfg.WORKER_IDLE_TIMEOUT_SECONDS, 0);
    assert.equal(cfg.LOG_RAW_PAYLOAD, false);
    assert.equal(cfg.PATROL_INTERVAL_MS, 0);
    assert.equal(cfg.HC, "/custom/bin/hc");
  });
});

test("config：PATROL_INTERVAL_MIN=0 回退 60 分钟，正数按分钟换算毫秒", () => {
  withTempDir("herdr-cfg-patrol-", (home) => {
    const r0 = runIsolated(EXPORT_CONFIG_SCRIPT, { HOME: home, PATROL_INTERVAL_MIN: "0" });
    assert.equal(r0.exitCode, 0, r0.stderr);
    assert.equal(r0.json().PATROL_INTERVAL_MS, 60 * 60_000);

    const r15 = runIsolated(EXPORT_CONFIG_SCRIPT, { HOME: home, PATROL_INTERVAL_MIN: "15" });
    assert.equal(r15.exitCode, 0, r15.stderr);
    assert.equal(r15.json().PATROL_INTERVAL_MS, 15 * 60_000);
  });
});

test("config：PLANE_WORKSPACES JSON 解析与旧版单 workspace 回退优先级", () => {
  withTempDir("herdr-cfg-ws-", (home) => {
    const multi = runIsolated(EXPORT_CONFIG_SCRIPT, {
      HOME: home,
      PLANE_WORKSPACES: JSON.stringify({
        "team-a": { secret: "sec-a", api_key: "key-a", id: "uuid-a" },
        "team-b": { slug: "custom-b", secret: "sec-b", apiKey: "camel-b" },
        "api-only": { api_key: "key-only" },
        "camel-only": { apiKey: "camel-only-key" },
        "empty-secret": { secret: "", api_key: "key-with-empty-secret" },
        "empty-entry": {},
        "null-entry": null,
      }),
      PLANE_WORKSPACE: "legacy-ws",
      PLANE_WEBHOOK_SECRET: "legacy-sec",
      PLANE_API_KEY: "legacy-key",
    });
    assert.equal(multi.exitCode, 0, multi.stderr);
    assert.deepEqual(multi.json().WORKSPACES, [
      ["team-a", { slug: "team-a", secret: "sec-a", apiKey: "key-a", id: "uuid-a" }],
      ["team-b", { slug: "custom-b", secret: "sec-b", apiKey: "camel-b", id: "" }],
      ["api-only", { slug: "api-only", secret: "", apiKey: "key-only", id: "" }],
      ["camel-only", { slug: "camel-only", secret: "", apiKey: "camel-only-key", id: "" }],
      ["empty-secret", { slug: "empty-secret", secret: "", apiKey: "key-with-empty-secret", id: "" }],
    ]);

    const legacy = runIsolated(EXPORT_CONFIG_SCRIPT, {
      HOME: home,
      PLANE_WORKSPACE: "legacy-ws",
      PLANE_WEBHOOK_SECRET: "legacy-sec",
      PLANE_API_KEY: "legacy-key",
    });
    assert.equal(legacy.exitCode, 0, legacy.stderr);
    assert.deepEqual(legacy.json().WORKSPACES, [
      ["legacy-ws", { slug: "legacy-ws", secret: "legacy-sec", apiKey: "legacy-key", id: "" }],
    ]);
  });
});

test("config：PLANE_WEBHOOK_FILTER 解析（留空、projects、非法 JSON、未知维度、类型错误）与 matchWebhookFilter", () => {
  withTempDir("herdr-cfg-filter-", (home) => {
    const script = `
      import { PLANE_WEBHOOK_FILTER, matchWebhookFilter } from "./src/config.ts";
      console.log(JSON.stringify({
        filter: PLANE_WEBHOOK_FILTER,
        checks: {
          inList: matchWebhookFilter("proj-1"),
          outList: matchWebhookFilter("proj-2"),
          emptyId: matchWebhookFilter(""),
        },
      }));
    `;
    const run = (PLANE_WEBHOOK_FILTER?: string) => runIsolated(script, { HOME: home, PLANE_WEBHOOK_FILTER });

    // 留空：不限制，任何 project（含空 id）都通过
    const off = run();
    assert.equal(off.exitCode, 0, off.stderr);
    assert.deepEqual(off.json(), {
      filter: { projects: [] },
      checks: { inList: true, outList: true, emptyId: true },
    });

    // 配置 projects：去空白、丢空项；名单内通过，名单外与空 project id 不通过
    const on = run('{"projects":[" proj-1 ",""]}');
    assert.equal(on.exitCode, 0, on.stderr);
    assert.deepEqual(on.json(), {
      filter: { projects: ["proj-1"] },
      checks: { inList: true, outList: false, emptyId: false },
    });

    // 配置错误在导入时抛错，避免筛选被静默忽略后处理了全部项目
    const bad: [string, RegExp][] = [
      ["{not-json", /SyntaxError|JSON/i],
      ["[1,2]", /必须是 JSON 对象/],
      ['{"labels":["agent-ready"]}', /不支持的筛选维度.*labels/],
      ['{"projects":"proj-1"}', /projects 必须是字符串数组/],
      ['{"projects":[1]}', /projects 必须是字符串数组/],
    ];
    for (const [value, pattern] of bad) {
      const res = run(value);
      assert.notEqual(res.exitCode, 0, `应拒绝：${value}`);
      assert.match(res.stderr, pattern);
    }
  });
});

test("config：PLANE_WORKSPACES 为非法 JSON 时导入即抛出 SyntaxError", () => {
  withTempDir("herdr-cfg-badjson-", (home) => {
    const res = runIsolated(EXPORT_CONFIG_SCRIPT, {
      HOME: home,
      PLANE_WORKSPACES: "{not-json",
    });
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr, /SyntaxError|JSON/i);
  });
});

test("config：通过 HERDR_ENV_FILE 合并 .env、.env.local 与已有环境变量", () => {
  withTempDir("herdr-cfg-envfile-", (dir) => {
    const base = path.join(dir, ".env");
    const local = path.join(dir, ".env.local");
    fs.writeFileSync(base, "PORT=9001\nTARGET_LABEL=from-base\nPOLL_INTERVAL=20\n", "utf8");
    fs.writeFileSync(local, "TARGET_LABEL=from-local\nPOLL_INTERVAL=30\n", "utf8");

    const res = runIsolated(EXPORT_CONFIG_SCRIPT, {
      HOME: dir,
      HERDR_ENV_FILE: base,
      POLL_INTERVAL: "5",
    });
    assert.equal(res.exitCode, 0, res.stderr);
    const cfg = res.json();
    assert.deepEqual(cfg.ENV_FILES, [local, base]);
    assert.equal(cfg.PORT, 9001);
    assert.equal(cfg.TARGET_LABEL, "from-local");
    assert.equal(cfg.POLL_INTERVAL, 5);
  });
});

test("config：BINDING_RE 与 SAFE_REPO_RE 正则边界", () => {
  const res = runIsolated(`
    import { BINDING_RE, SAFE_REPO_RE } from "./src/config.ts";
    console.log(JSON.stringify({
      matchSimple: BINDING_RE.exec("Plane-Binding: 42")?.[1] ?? null,
      matchMulti: BINDING_RE.exec("desc\\nRefs PROJ-1\\nPlane-Binding:   108\\n")?.[1] ?? null,
      matchNone: BINDING_RE.exec("Plane-Binding: abc")?.[1] ?? null,
      safeOk: ["repo-1", "a.b_c", "MyRepo01"].every(s => SAFE_REPO_RE.test(s)),
      safeBad: ["", "group/repo", "a b", "../x", "repo;rm"].every(s => !SAFE_REPO_RE.test(s)),
    }));
  `);
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.equal(d.matchSimple, "42");
  assert.equal(d.matchMulti, "108");
  assert.equal(d.matchNone, null);
  assert.equal(d.safeOk, true);
  assert.equal(d.safeBad, true);
});
