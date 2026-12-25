import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ensureSafeProcessEnv, withTempDir, writeExecutableScript } from "./_helpers.ts";

ensureSafeProcessEnv();
const hc = await import("../src/hc.ts");
const { freshTerminalName } = await import("../src/names.ts");

test("审核名独立抽取，避开分支、主控和终端后缀，五次冲突不追加序号", () => {
  const row = { branch: "feat/demo-1-aa1122", hc_session: "plane-main-bb3344" };
  const terminals = [{ address: "t1", name: "w-write-cc5566", state: "finished" }];
  const draws = ["aa1122", "bb3344", "cc5566", "dd7788"];
  const name = freshTerminalName("mr-verify", row, terminals, () => draws.shift()!);
  assert.equal(name, "mr-verify-dd7788");
  terminals.push({ address: "t2", name, state: "live" });
  let count = 0;
  assert.throws(() => freshTerminalName("mr-verify", row, terminals, () => {
    count++;
    return "dd7788";
  }), /连续 5 次冲突/);
  assert.equal(count, 5);
});

test("extractHcStatus：状态提取", () => {
  assert.equal(hc.extractHcStatus("idle"), "idle");
  assert.equal(hc.extractHcStatus({ app: "codex", state: "blocked" }), "blocked");
  assert.equal(hc.extractHcStatus({ app: "codex" }), null);
  assert.equal(hc.extractHcStatus(null), null);
  assert.equal(hc.extractHcStatus(123), null);
});

test("会话树构建、后序展平、后代判断与防自环", () => {
  const terminals = [
    { address: "t1", name: "plane-demo-1", parent: null, state: "finished", status: "done" },
    { address: "t2", name: "plane-demo-1", parent: null, state: "live", status: { state: "idle" } },
    { address: "t3", name: "w-demo-1-1", parent: "t2", state: "live", status: "working",
      labels: { orch: "w-demo-1-1", orch_access: "verify", orch_rev: "3" } },
    { address: "t4", name: "helper", parent: "w-demo-1-1", state: "finished", status: null },
    // 自环节点不应导致死循环
    { address: "t5", name: "loop-a", parent: "t6", state: "live", status: "idle" },
    { address: "t6", name: "loop-b", parent: "t5", state: "live", status: "idle" },
  ];

  // 同名优先选 live 节点 t2
  const tree = hc.buildSessionTree(terminals, "plane-demo-1");
  assert.ok(tree);
  assert.equal(tree.address, "t2");
  assert.equal(tree.status, "idle");
  assert.equal(tree.job, null);
  assert.equal(tree.children[0].job, "w-demo-1-1");
  assert.equal(tree.children[0].access, "verify");
  assert.equal(tree.children[0].rev, "3");
  assert.deepEqual(hc.flattenSessionTree(tree).map(n => n.address), ["t4", "t3", "t2"]);
  assert.equal(hc.isStrictDescendant(tree, "t2"), false);
  assert.equal(hc.isStrictDescendant(tree, "t3"), true);
  assert.equal(hc.isStrictDescendant(tree, "t4"), true);
  assert.equal(hc.isStrictDescendant(tree, "t1"), false);

  // fallbackRootAddress 回退
  const fallback = hc.buildSessionTree(terminals, "nonexistent", "t1");
  assert.equal(fallback?.address, "t1");

  // buildSubtreeById 防自环
  const loopTree = hc.buildSubtreeById(terminals, "t5");
  assert.deepEqual(hc.flattenSessionTree(loopTree).map(n => n.address), ["t6", "t5"]);
  assert.equal(hc.buildSubtreeById(terminals, "  "), null);
  assert.deepEqual(hc.flattenSessionTree(null), []);
});

test("会话树以绑定标签排除同名主控和挂错父节点的 Worker", () => {
  const name = "plane-main-3fa9c1";
  const terminals = [
    { address: "t1", name, state: "live", labels: { plane_binding: "11" } },
    { address: "t2", name, state: "live", labels: { plane_binding: "12" } },
    { address: "t3", parent: "t2", state: "live", labels: { plane_binding: "11" } },
    { address: "t4", parent: "t2", state: "live", labels: { plane_binding: "12" } },
  ];
  const tree = hc.buildSessionTree(terminals, name, null, 12);
  assert.deepEqual(hc.flattenSessionTree(tree).map(t => t.address), ["t4", "t2"]);
  assert.equal(hc.buildSessionTree(terminals, name, "t1", 13), null);
});

test("hcLsAll：补查缺少标签的主控、审核与直属终端，后续快照复用同一终端的标签", () => {
  withTempDir("herdr-hc-labels-", dir => {
    const callsLog = path.join(dir, "calls.log");
    const mockHc = writeExecutableScript(dir, "mock-hc", `#!/bin/sh
case "$1" in
  ls) echo '{"terminals":[{"address":"t1","name":"plane-main-3fa9c1","state":"live"},{"address":"t2","parent":"t1","name":"renamed","state":"live"},{"address":"t3","name":"w-a-2","state":"finished","labels":{"plane_binding":"2"}},{"address":"t4","name":"mrv-3fa9c1","state":"live"},{"address":"t5","name":"mr-verify-123abc","state":"live"}]}' ;;
  get) echo "$@" >> "${callsLog}"; echo '{"labels":{"plane_binding":"2","orch":"w-a-1","orch_access":"write"}}' ;;
esac
`);
    for (let i = 0; i < 2; i++) {
      const list = hc.hcLsAll(mockHc);
      assert.equal(list?.[1].labels?.orch, "w-a-1");
      assert.equal(list?.[2].labels?.plane_binding, "2");
    }
    assert.equal(fs.readFileSync(callsLog, "utf8").trim(), "get --json t1\nget --json t2\nget --json t4\nget --json t5");
  });
});

test("hcLsAll、hcReadLog、hcKill、hcRm 与 removeSubtreePostOrder（注入 mock hcBin）", () => {
  withTempDir("herdr-hc-cli-", (dir) => {
    const callsLog = path.join(dir, "calls.log");
    const mockHc = writeExecutableScript(
      dir,
      "mock-hc",
      `#!/bin/sh
echo "$@" >> "${callsLog}"
case "$1" in
  ls)
    printf '{"terminals":[{"address":"t1","name":"plane-a","state":"live"}]}\n'
    exit 0
    ;;
  read)
    printf '\\033[31mhello\\033[0m\\r\\nworld\\r\\n'
    exit 0
    ;;
  kill)
    if [ "$2" = "t_kill_fail" ]; then exit 1; fi
    exit 0
    ;;
  rm)
    if [ "$2" = "t_rm_fail" ]; then exit 1; fi
    exit 0
    ;;
esac
exit 1
`,
    );

    const list = hc.hcLsAll(mockHc);
    assert.equal(list?.length, 1);
    assert.equal(list?.[0].address, "t1");

    const readRes = hc.hcReadLog("t1", 50, mockHc);
    assert.equal(readRes.code, 0);
    assert.equal(readRes.text, "hello\nworld");
    assert.equal(hc.hcReadLog("", 50, mockHc).code, 1);

    assert.equal(hc.hcKill("t1", mockHc), true);
    assert.equal(hc.hcKill("", mockHc), false);
    assert.equal(hc.hcRm("t1", mockHc), true);

    // 严格后序移除：叶子失败时跳过祖先，且 excludeIds 保护节点不动
    const labels = { job: null, access: null, rev: null };
    const root = {
      ...labels,
      address: "t_root", name: "plane-x", parent: null, state: "live",
      status: null, reason: null, exit_code: null, signal: null, agent: null, template: null, turn: null,
      children: [
        {
          ...labels,
          address: "t_ok", name: "c1", parent: "t_root", state: "finished",
          status: null, reason: null, exit_code: null, signal: null, agent: null, template: null, turn: null,
          children: [],
        },
        {
          ...labels,
          address: "t_rm_fail", name: "c2", parent: "t_root", state: "finished",
          status: null, reason: null, exit_code: null, signal: null, agent: null, template: null, turn: null,
          children: [],
        },
        {
          ...labels,
          address: "t_keep", name: "protected", parent: "t_root", state: "live",
          status: null, reason: null, exit_code: null, signal: null, agent: null, template: null, turn: null,
          children: [],
        },
      ],
    };
    const rmRes = hc.removeSubtreePostOrder(root, mockHc, new Set(["t_keep"]));
    assert.equal(rmRes.ok, false);
    assert.deepEqual(rmRes.removed, ["t_ok"]);
    assert.deepEqual(rmRes.failed, [{ address: "t_rm_fail", step: "rm" }]);
    assert.deepEqual(rmRes.skippedAncestors, ["t_root"]);
  });
});
