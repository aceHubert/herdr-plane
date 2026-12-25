import assert from "node:assert/strict";
import test from "node:test";
import { mock } from "bun:test";
import type { WsSocket } from "../src/mod/api.ts";
import manifest from "../src/mod/mod.json";

const cases = {
  http: "旧服务的队列响应晚到，面板保留新服务的队列",
  ws: "旧服务的推送握手晚失败，新服务仍保持实时连接",
  viewer: "切换服务后，已打开的日志与报告仍使用原服务",
  dialogs: "控制台、服务设置、日志和报告均允许 Herdr 在点击外部时关闭",
  keep: "控制台浮层保留筛选和分页转为标签页，跨工作区复用已有控制台",
  workItem: "工单 ID 打开各服务返回的 Plane 地址，缺失或无效的地址不可点击",
  display: "面板显示统一工单池和可选审核池，按绑定展示并复制完整 worktree 路径",
  sessions: "会话树每个终端一行，折叠保留主控，日志与接管始终指向当前终端",
};
type Scenario = keyof typeof cases;

type Cell = {
  click?: (event: unknown, cx: unknown) => void;
  tip: string;
  label: string;
  nodes: Cell[];
};

/** 保留文本、子节点、点击处理器和提示，其余样式方法只需支持链式调用。 */
function mockDiv() {
  const cell: Cell = { click: undefined, tip: "", label: "", nodes: [] };
  return new Proxy(cell, {
    get(target, key, receiver) {
      if (key in target) return Reflect.get(target, key, receiver);
      return (value: unknown, apply?: (cell: Cell) => void) => {
        if (key === "on_click") target.click = value as typeof cell.click;
        if (key === "tooltip") target.tip = String(value);
        if (key === "when" && value) apply?.(receiver);
        if (key === "child" || key === "children") {
          for (const child of Array.isArray(value) ? value : [value]) {
            if (typeof child === "string") target.label = child;
            else target.nodes.push(child, ...child.nodes);
          }
        }
        return receiver;
      };
    },
  });
}

async function runScenario(scenario: Scenario): Promise<void> {
  const first = "http://first.test:8901";
  const second = "http://second.test:8901";
  const archived = { id: 7, ws: "team", ident: "test-20", created_at: 123.45 };
  const archivedUrl = "https://old.test/team/projects/p/issues/archived/";
  const saved = new Map<string, unknown>();
  const overlays: Array<{ kind: string; modal?: boolean; props: Record<string, unknown> }> = [];
  const commands: unknown[] = [];
  const panes = [{ mod: "other", pane: "other", tab: "local" }];
  const requests: string[] = [];
  const handshakes: string[] = [];
  const oldHttp = Promise.withResolvers<Response>();
  const oldSocket = Promise.withResolvers<WsSocket>();
  const socket: WsSocket = { read: () => new Promise(() => {}), close: async () => {} };
  mock.module("herdr", () => ({
    appHome: () => "/app",
    readTextFile: async (path: string) => path === "/app/data/plane-herdr/work-links.json"
      ? JSON.stringify({ [first]: [{ ...archived, work_url: archivedUrl }] }) : null,
    shared: (key: string) => saved.get(key),
    setShared: (key: string, value: unknown) => saved.set(key, value),
    checking: () => false, window: () => ({ visible: true }), settings: () => ({}),
    openOverlay: (options: typeof overlays[number]) => overlays.push(options),
    closeOverlay: (id: string) => commands.push(["close", id]),
    spaces: () => [{ id: "here", active: true, tabs: [{ id: "local" }] }],
    panes: () => panes,
    run: (name: string, args: unknown) => commands.push([name, args]),
  }));
  mock.module("gpui-kit", () => ({ div: mockDiv }));
  mock.module("gpui-base", () => ({ h_flex: mockDiv, v_flex: mockDiv, Scrollbar: {}, ScrollHandle: {} }));
  mock.module("websocket", () => ({
    WebSocket: { connect: (url: string) => {
      handshakes.push(new URL(url).hostname);
      return scenario === "ws" && new URL(url).hostname === "first.test" ? oldSocket.promise : Promise.resolve(socket);
    } },
  }));
  const status = (origin: string) => Response.json({ bindings: [], counts: {}, workspaces: [origin] });
  globalThis.fetch = (async (url: string) => {
    requests.push(url);
    const { origin, pathname } = new URL(url);
    if (pathname === "/api/status") return scenario === "http" && origin === first ? oldHttp.promise : status(origin);
    if (pathname === "/healthz") return new Response("ok");
    return Response.json({ text: "日志", binding: {} });
  }) as typeof fetch;

  // 这些模块由 mod 的 tsconfig 按 Herdr 的类型定义检查，测试在模拟宿主注册后加载。
  const modDir = "../src/mod";
  const { Panel } = await import(`${modDir}/panel.ts`);
  const { Viewer } = await import(`${modDir}/viewer.ts`);
  const { saveService } = await import(`${modDir}/state.ts`);
  const opened: string[] = [];
  const cx = {
    focus_handle: () => ({}), notify: () => {},
    open_url: (url: string) => opened.push(url), stop_propagation: () => {},
    timer: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    spawn: (fn: (context: unknown) => Promise<void>) => fn(cx),
  };
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  // 只替代宿主，队列查询、推送、服务存储与弹窗参数均通过实际面板执行。
  const panel = new Panel({}) as unknown as {
    init(cx: unknown): void;
    sync(cx: unknown): void;
    openSettings(): void;
    openLog(row: typeof binding, terminal: string): void;
    openReports(row: typeof binding): void;
    workItemCell(row: { id: number; work_url?: string | null } & Partial<typeof archived>): ReturnType<typeof mockDiv>;
    header(service: string): Cell;
    row(row: Record<string, unknown>, snapshot: unknown, last: boolean): Cell;
    treeCell(row: Record<string, unknown>, snapshot: unknown, now: number): Cell;
    nodeRows(row: typeof binding, node: Record<string, unknown>): Cell[];
    snapshot: { workspaces: string[]; pools?: unknown; autoMergeEnabled?: boolean } | null;
    conn: string;
    destroy(): Promise<void>;
  };
  const binding = { id: 7, ident: "TEST-7", hc_session: "test" };
  const firstWork = "http://plane-one.test/team/projects/a/issues/first/";
  const secondWork = "https://plane-two.test/team/projects/b/issues/second/";
  saveService(null, "第一台", first);
  if (scenario === "keep") {
    assert.ok(!panel.header("服务").nodes.some(n => /↗|✕/.test(n.label)));
    const popup = new Panel({ overlay: "dialog", status: "all", page: 3, pageSize: 20 }) as typeof panel;
    popup.init(cx);
    const buttons = () => popup.header("服务").nodes.filter(n => n.click);
    assert.deepEqual(buttons().map(n => n.label), ["服务", "↗ keep", "✕"]);
    buttons()[1].click?.({}, cx);
    assert.deepEqual(commands, [
      ["tab.new", { space: "here", mod: "plane-herdr", name: "plane-herdr", props: { status: "all", page: 3, pageSize: 20 } }],
      ["close", "dialog"],
    ]);
    panes.push({ mod: "plane-herdr", pane: "existing", tab: "elsewhere" });
    const go = buttons()[1];
    assert.equal(go.label, "↗ go to");
    go.click?.({}, cx);
    assert.deepEqual(commands.slice(2), [["pane.focus", { pane: "existing" }], ["close", "dialog"]]);
    panes.pop();
    assert.equal(buttons()[1].label, "↗ keep");
    await popup.destroy();
    return;
  }
  panel.init(cx);
  await settle();
  if (scenario === "viewer") {
    panel.openLog(binding, "worker");
    panel.openReports(binding);
  } else if (scenario === "workItem") {
    panel.workItemCell(archived).click?.({}, cx);
    panel.workItemCell({ ...archived, work_url: firstWork }).click?.({}, cx);
    assert.deepEqual(opened, [archivedUrl, firstWork]);
    assert.equal(panel.workItemCell({ ...archived, work_url: null }).click, undefined);
    assert.equal(panel.workItemCell({ ...archived, created_at: 124 }).click, undefined);
    assert.equal(panel.workItemCell({ ...archived, ident: "other-20" }).click, undefined);
    assert.equal(panel.workItemCell({ ...archived, ws: "other" }).click, undefined);
  }
  saveService(null, "第二台", second);
  panel.sync(cx);
  await settle();
  assert.deepEqual(panel.snapshot?.workspaces, [second]);
  assert.equal(panel.conn, "live");

  if (scenario === "http") {
    oldHttp.resolve(status(first));
    await settle();
    assert.deepEqual(panel.snapshot?.workspaces, [second]);
    assert.deepEqual(handshakes, ["second.test"]);
  } else if (scenario === "ws") {
    assert.deepEqual(handshakes, ["first.test", "second.test"]);
    oldSocket.reject(new Error("旧握手失败"));
    await settle();
    assert.equal(panel.conn, "live");
    assert.ok(requests.every((url) => !url.endsWith("/healthz")));
  } else if (scenario === "workItem") {
    panel.workItemCell({ id: 7, work_url: secondWork }).click?.({}, cx);
    assert.deepEqual(opened, [archivedUrl, firstWork, secondWork]);
    const legacy = panel.workItemCell(archived);
    assert.equal(legacy.click, undefined);
    assert.match(legacy.tip, /当前服务/);
    const missing = panel.workItemCell({ id: 7, work_url: null });
    assert.equal(missing.click, undefined);
    assert.match(missing.tip, /工单/);
    for (const url of ["file:///tmp/unsafe", "javascript:alert(1)", "/relative"]) {
      assert.equal(panel.workItemCell({ id: 7, work_url: url }).click, undefined);
    }
  } else if (scenario === "dialogs") {
    panel.openSettings();
    panel.openLog(binding, "worker");
    panel.openReports(binding);
    assert.equal(overlays.length, 3);
    for (const spec of [manifest.overlay, ...overlays]) {
      assert.equal(spec.kind, "dialog");
      assert.ok(!("modal" in spec && spec.modal));
    }
  } else if (scenario === "sessions") {
    const worker = {
      address: "t9y", state: "live", template: "plane-default-worker", status: "done",
      job: "w-write-3fa9c1", name: "w-write-3fa9c1", access: "write", rev: "2", children: [],
    };
    const root = {
      address: "t9x", name: "plane-test-7", state: "live", template: "plane-orchestrator", status: "idle",
      children: [worker, { ...worker, address: "t9z", name: "w-verify-3fa9c1", job: "w-verify-3fa9c1", access: "verify" }],
    };
    const rows = () => panel.nodeRows(binding, root);
    const [main, firstWorker, secondWorker] = rows();
    const labels = (row: Cell) => row.nodes.map(n => n.label).filter(Boolean);
    assert.equal(rows().length, 3);
    assert.ok(labels(main).includes("plane-test-7"));
    assert.ok(labels(main).includes("(2)"));
    assert.deepEqual(labels(firstWorker), ["t9y", "w-write-3fa9c1", "本轮完成", "日志", "复制 attach"]);
    assert.ok(main.nodes.some(n => n.tip === "plane-orchestrator"));
    assert.ok(firstWorker.nodes.some(n => n.tip === "plane-default-worker"));
    const [noTemplate] = panel.nodeRows(binding, { ...worker, template: null });
    assert.ok(!noTemplate.nodes.some(n => n.tip.includes(worker.job)));
    assert.ok(labels(secondWorker).includes("w-verify-3fa9c1"));
    assert.ok(!labels(secondWorker).includes("· verify"));
    const copied: string[] = [];
    firstWorker.nodes.find(n => n.label === "复制 attach")?.click?.({}, { ...cx, write_to_clipboard: (v: string) => copied.push(v) });
    assert.deepEqual(copied, ["hc attach t9y"]);
    secondWorker.nodes.find(n => n.label === "日志")?.click?.({}, cx);
    assert.equal(overlays[0].props.terminal, "t9z");
    const toggle = (row: Cell) => row.nodes.find(n => n.click && !n.label)?.click?.({}, cx);
    toggle(main);
    assert.equal(rows().length, 1);
    assert.equal(panel.nodeRows(binding, { ...root, address: "t10" }).length, 3);
    assert.equal(panel.nodeRows({ ...binding, id: 8 }, root).length, 3);
    toggle(rows()[0]);
    assert.equal(rows().length, 3);
    const [finished] = panel.nodeRows(binding, { ...worker, template: "custom", state: "finished", exit_code: 1 });
    assert.ok(!labels(finished).includes("custom"));
    assert.ok(finished.nodes.some(n => n.tip === "custom"));
    assert.ok(labels(finished).includes("日志"));
    assert.ok(!labels(finished).includes("复制 attach"));
    assert.ok(finished.nodes.some(n => n.tip.includes("code=1")));
  } else if (scenario === "display") {
    const header = (pools: unknown, autoMergeEnabled = false) => {
      panel.snapshot = { workspaces: [], pools, autoMergeEnabled };
      return panel.header("服务").nodes.map(n => n.label).join("");
    };
    const pools = { working: { used: 0, max: 4 }, mergeReview: { used: 1, max: 2 } };
    assert.match(header(pools, true), /工单池0\/4审核池1\/2/);
    assert.doesNotMatch(header(pools), /审核池|App 池|普通池/);
    assert.match(header(undefined, true), /工单池—审核池—/);
    for (const used of [null, NaN, -1, "0"]) {
      assert.match(header({ working: { used, max: 4 } }), /工单池—/);
    }
    assert.match(header({ working: { used: 1, max: Infinity } }), /工单池—/);
    assert.match(header({ working: { used: 0, max: 0 } }), /工单池0\/0/);

    const row = (platform_hint: string, status = "working") =>
      panel.row({ ...binding, status, platform_hint, repo_name: "demo", loop_state: null }, panel.snapshot, true).nodes;
    assert.ok(row("General").some(n => n.label === "通用" && n.tip.includes("移动端")));
    assert.ok(row("iOS/Android").some(n => n.label === "iOS/Android"));
    assert.ok(!row("General", "queued").some(n => /识别中|通用/.test(n.label)));

    const path = "/a long/path/中文/.worktrees/demo-7 ";
    const tree = (status: string, worktree_path: string | null, recycled = false) =>
      panel.treeCell({ ...binding, status, worktree_path, loop_state: recycled ? { worktree_recycled_at: 123 } : null }, panel.snapshot, 0).nodes;
    for (const status of ["working", "publishing", "mr_open", "blocked", "failed", "timeout", "closed"]) {
      const nodes = tree(status, path);
      assert.ok(nodes.some(n => n.label === `worktree: ${path}` && n.tip === n.label), status);
      if (status === "working") assert.ok(nodes.some(n => n.label === "暂无会话信息"));
      if (status === "mr_open") assert.ok(nodes.some(n => n.label === "主控已回收"));
      if (status === "blocked") assert.ok(nodes.some(n => n.label === "复制 herdr-ctl resume 7"));
    }
    assert.ok(tree("queued", path).some(n => n.label === `worktree（计划）: ${path}`));
    assert.ok(tree("merged", path, true).some(n => n.label === `worktree（已回收）: ${path}`));
    for (const empty of [null, "", "   "]) {
      assert.ok(!tree("blocked", empty).some(n => /worktree|复制路径/.test(n.label)));
    }
    const copied: string[] = [];
    const button = tree("working", path).find(n => n.label === "复制路径");
    button?.click?.({}, { ...cx, write_to_clipboard: (value: string) => copied.push(value) });
    assert.deepEqual(copied, [path]);
  } else {
    assert.equal(overlays.length, 2);
    const before = requests.length;
    for (const { props } of overlays) {
      const viewer = new Viewer(props) as unknown as { refresh(cx: unknown, initial: boolean): Promise<void> };
      await viewer.refresh(cx, true);
    }
    assert.deepEqual(requests.slice(before), [first + "/api/log/7?terminal=worker", first + "/api/reports/7"]);
  }
  await panel.destroy();
}

if (process.argv[2] === "--mod-scenario") {
  await runScenario(process.argv[3] as Scenario);
} else {
  for (const [scenario, title] of Object.entries(cases)) {
    test(title, () => {
      // Bun 的模块模拟会影响同进程的其他文件，每个场景独立启动以隔离宿主与存储。
      const result = Bun.spawnSync([process.execPath, "--no-env-file", import.meta.path, "--mod-scenario", scenario], {
        stdout: "pipe", stderr: "pipe", timeout: 5000,
      });
      assert.equal(result.exitCode, 0, result.stderr.toString());
    });
  }
}
