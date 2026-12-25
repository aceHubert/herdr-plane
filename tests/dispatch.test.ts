import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ensureSafeProcessEnv, REPO_ROOT, withTempDir, writeExecutableScript } from "./_helpers.ts";

ensureSafeProcessEnv();
const { createTables } = await import("../src/db.ts");

function fixture(root: string) {
  const envFile = path.join(root, ".env");
  fs.writeFileSync(envFile, "");
  const dbPath = path.join(root, "jobs.db");
  const db = new Database(dbPath);
  createTables(db);
  const insert = db.query(`INSERT INTO work_bindings
    (id, work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, status, created_at)
    VALUES (?, 'wi', 'p', ?, 'demo', '/repo', '/work tree', 'feat/demo', ?, 'plane-orchestrator', 'working', 1)`);
  insert.run(7, "demo-1", "plane-demo-1");
  insert.run(8, "x".repeat(35), "t1");
  insert.run(9, "非法/名称", "t1");
  insert.run(10, "demo-1", "plane-demo-1-abc123");
  insert.run(11, "demo-1", "plane-main-3fa9c1");
  db.close();

  const templates = [
    { name: "custom", description: "plane-worker[read,write,verify] 通用\n第二行" },
    { name: "audit", description: "plane-worker[verify] 验收" },
    { name: "bad", description: "plane-worker[read] 加载错误", error: "invalid" },
    { name: "other", description: "orchestrator[read] 其他" },
    { name: "unknown", description: "plane-worker[write,admin] 未知模式" },
    { name: "empty", description: "plane-worker[read,] 空模式" },
  ];
  const terminals = [
    { address: "t1", state: "live", labels: { plane_binding: "7" } },
    { address: "t2", parent: "t1", state: "finished", labels: { plane_binding: "7", orch: "w-demo-1-1" } },
    { address: "t3", parent: "t1", state: "live", status: "idle", name: "w-demo-1-2", template: "custom" },
    { address: "t4", parent: "t3", state: "live", labels: { plane_binding: "6", orch: "other" } },
    { address: "t5", parent: "t1", state: "live" },
    { address: "t12", name: "w-write-aaaaaa", state: "live", labels: { plane_binding: "11" } },
    { address: "t13", name: "w-write-bbbbbb", state: "finished", labels: {} },
    { address: "t15", name: "w-read-cccccc", state: "finished", labels: { plane_binding: "14" } },
  ];
  const hc = writeExecutableScript(root, "hc", `#!/bin/sh
case "$1" in
  templates) [ "$2" = "--json" ] || exit 1; echo_json='${JSON.stringify({ templates })}' ;;
  ls) [ "$*" = "ls --all --json" ] || exit 1; echo_json='${JSON.stringify({ terminals })}' ;;
  get) case "$*" in
         "get --json t1") echo_json='{"address":"t1","name":"plane-demo-1"}' ;;
         "get --json t10") echo_json='{"address":"t10","name":"plane-demo-1-abc123"}' ;;
         "get --json t11") echo_json='{"address":"t11","name":"plane-main-3fa9c1","labels":{"plane_binding":"11"}}' ;;
         "get --json t16") echo_json='{"address":"t16","name":"plane-main-3fa9c1","labels":{"plane_binding":"12"}}' ;;
         "get --json t3") echo_json='{"address":"t3","name":"w-demo-1-2","labels":{"plane_binding":"7","orch":"w-demo-1-2","orch_access":"read"}}' ;;
         *) echo_json='{"labels":{}}' ;;
       esac ;;
  run) printf '%s\\000' "$@" > "$HOME/args"
       echo_json='{"address":"t6","first_message":{"sent":false,"reason":"not_ready"}}' ;;
  *) exit 1 ;;
esac
printf '%s\\n' "$echo_json"
`);
  return (args: string[], parent = "t1", task = "只改指定文件\n运行测试", draws?: string[]) => {
    const command = draws ? ["-e", `
      import { openDb } from "./bin/herdr-ctl.ts";
      import { cmdDispatch } from "./src/dispatch.ts";
      const draws = ${JSON.stringify(draws)};
      await cmdDispatch(${JSON.stringify(args)}, openDb, () => draws.shift());
    `] : ["bin/herdr-ctl.ts", "dispatch", ...args];
    const r = Bun.spawnSync([process.execPath, "--no-env-file", ...command], {
      cwd: REPO_ROOT, env: { HOME: root, HERDR_ENV_FILE: envFile, QUEUE_DB: dbPath, HC_BIN: hc, HC_TERMINAL_ID: parent },
      stdin: Buffer.from(task), stdout: "pipe", stderr: "pipe", timeout: 5000,
    });
    return {
      code: r.exitCode,
      error: r.stderr.toString(),
      json() {
        assert.equal(r.exitCode, 0, r.stderr.toString());
        return JSON.parse(r.stdout.toString());
      },
    };
  };
}

test("dispatch list 过滤错误与非法模式，children 只列存活直属终端并提取标签", () => {
  withTempDir("dispatch-list-", root => {
    const run = fixture(root);
    assert.deepEqual(run(["list"], "").json(), [
      { name: "custom", modes: ["read", "write", "verify"], description: "通用\n第二行" },
      { name: "audit", modes: ["verify"], description: "验收" },
    ]);
    assert.deepEqual(run(["children"]).json(), [
      { address: "t3", name: "w-demo-1-2", template: "custom", job: "w-demo-1-2", access: "read", state: "live", status: "idle" },
      { address: "t5", name: null, template: null, job: null, access: null, state: "live", status: null },
    ]);
    assert.deepEqual(run(["children"], "").json(), []);
  });
});

test("dispatch run 旧绑定新派发生成随机后缀，长编号和非法字符不影响任务名", () => {
  withTempDir("dispatch-run-", root => {
    const run = fixture(root);
    for (const [id, mode, role] of [
      ["7", "write", "implement"],
      ["8", "verify", "verify"],
      ["9", "read", "analyze"],
    ]) {
      const result = run(["run", "custom", mode, "--binding", id]).json();
      const job = result.job;
      assert.match(job, new RegExp("^w-" + mode + "-[a-f0-9]{6}$"));
      assert.deepEqual(result, {
        address: "t6", name: job, job, first_message: { sent: false, reason: "not_ready" },
      });
      const args = fs.readFileSync(path.join(root, "args"), "utf8").split("\0").slice(0, -1);
      const message = args.pop()!;
      assert.deepEqual(args, ["run", "--bg", "--json", "--name", job, "--parent", "t1", "--cwd", "/work tree",
        "--label", `plane_binding=${id}`, "--label", `orch=${job}`, "--label", `orch_access=${mode}`, "custom"]);
      assert.equal(message.split("\n")[0], `job=${job} rev=1 parent=t1 role=${role} access=${mode} hc_delegate=no`);
      assert.ok(message.includes(fs.readFileSync(path.join(REPO_ROOT, "templates/protocol/worker-protocol.md"), "utf8")));
      assert.ok(message.endsWith("只改指定文件\n运行测试"));
    }
  });
});

test("dispatch 按完整主控名鉴权，新 Worker 和 job 不复用旧主控后缀", () => {
  withTempDir("dispatch-suffix-", root => {
    const run = fixture(root);
    const args = ["run", "custom", "write", "--binding", "10"];
    assert.match(run(args, "t1").error, /不是绑定/);
    const result = run(args, "t10").json();
    assert.match(result.name, /^w-write-[a-f0-9]{6}$/);
    assert.notEqual(result.name, "w-write-abc123");
    assert.equal(result.job, result.name);
  });
});

test("dispatch 遇到主控、存活和已退出终端后缀时重抽，连续五次冲突拒绝启动", () => {
  withTempDir("dispatch-duplicates-", root => {
    const run = fixture(root);
    const args11 = ["run", "custom", "write", "--binding", "11"];
    const failed = run(args11, "t11", "只改指定文件", Array(5).fill("aaaaaa"));
    assert.notEqual(failed.code, 0);
    assert.match(failed.error, /连续 5 次冲突/);
    assert.equal(fs.existsSync(path.join(root, "args")), false);
    for (const [mode, suffix] of [["write", "fe0101"], ["read", "fe0202"], ["verify", "fe0303"]]) {
      const name = "w-" + mode + "-" + suffix;
      const result = run(["run", "custom", mode, "--binding", "11"], "t11", "任务",
        ["3fa9c1", "aaaaaa", "bbbbbb", "cccccc", suffix]).json();
      assert.equal(result.name, name);
      assert.equal(result.job, name);
      assert.match(name, /^[a-z0-9._-]{1,32}$/);
      const args = fs.readFileSync(path.join(root, "args"), "utf8").split("\0");
      assert.ok(args.includes("orch=" + name));
      assert.ok(args.at(-2)?.startsWith("job=" + name + " "));
    }
    assert.match(run(["run", "custom", "read", "--binding", "11"], "t16").error, /不是绑定/);
  });
});

test("dispatch 拒绝未授权调用、非法参数、空任务和未登记模板，不启动终端", () => {
  withTempDir("dispatch-reject-", root => {
    const run = fixture(root);
    const good = ["run", "custom", "write", "--binding", "7"];
    for (const [r, pattern] of [
      [run(good, "t3"), /不是绑定/],
      [run(good, ""), /HC_TERMINAL_ID/],
      [run(good, "t1", "  \n"), /标准输入/],
      [run(["run", "audit", "write", "--binding", "7"]), /不支持/],
      [run(["run", "bad", "read", "--binding", "7"]), /不可用/],
      [run(["run", "custom", "read", "--binding", "1"]), /未找到绑定/],
      [run(["run", "custom", "write", "--binding", "0"]), /用法/],
      [run(["run", "custom", "admin", "--binding", "7"]), /用法/],
      [run(["send"]), /用法/],
    ] as const) {
      assert.notEqual(r.code, 0);
      assert.match(r.error, pattern);
    }
    assert.equal(fs.existsSync(path.join(root, "args")), false);
  });
});
