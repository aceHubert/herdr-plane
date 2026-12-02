import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ensureSafeProcessEnv, withTempDir, writeExecutableScript } from "./_helpers.ts";

ensureSafeProcessEnv();
const hc = await import("../src/hc.ts");

test("makeAccName / makeMergeReviewName 与 extractHcStatus：命名合规清洗、超长回退与状态提取", () => {
  assert.equal(hc.makeAccName("Demo_1", 9), "acc-demo_1");
  assert.equal(hc.makeAccName("A/B C!!", 9), "acc-a-b-c");
  assert.equal(hc.makeAccName("x".repeat(40), 77), "acc-b77");
  assert.equal(hc.makeMergeReviewName("Demo_1", 9), "mrv-demo_1");
  assert.equal(hc.makeMergeReviewName("A/B C!!", 9), "mrv-a-b-c");
  assert.equal(hc.makeMergeReviewName("x".repeat(40), 77), "mrv-b77");
  assert.equal(hc.makeMergeReviewName("T123", 5), "mrv-t123");
  assert.ok(hc.makeMergeReviewName("x".repeat(40), 77).length <= 32);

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
    { address: "t3", name: "acc-demo-1", parent: "t2", state: "live", status: "working" },
    { address: "t4", name: "helper", parent: "acc-demo-1", state: "finished", status: null },
    // 自环节点不应导致死循环
    { address: "t5", name: "loop-a", parent: "t6", state: "live", status: "idle" },
    { address: "t6", name: "loop-b", parent: "t5", state: "live", status: "idle" },
  ];

  // 同名优先选 live 节点 t2
  const tree = hc.buildSessionTree(terminals, "plane-demo-1");
  assert.ok(tree);
  assert.equal(tree.address, "t2");
  assert.equal(tree.status, "idle");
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
    const root = {
      address: "t_root", name: "plane-x", parent: null, state: "live",
      status: null, reason: null, exit_code: null, signal: null, agent: null, template: null, turn: null,
      children: [
        {
          address: "t_ok", name: "c1", parent: "t_root", state: "finished",
          status: null, reason: null, exit_code: null, signal: null, agent: null, template: null, turn: null,
          children: [],
        },
        {
          address: "t_rm_fail", name: "c2", parent: "t_root", state: "finished",
          status: null, reason: null, exit_code: null, signal: null, agent: null, template: null, turn: null,
          children: [],
        },
        {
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
