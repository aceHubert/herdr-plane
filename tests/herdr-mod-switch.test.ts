import assert from "node:assert/strict";
import test from "node:test";
import { mock } from "bun:test";
import type { WsSocket } from "../src/mod/api.ts";

const cases = {
  http: "旧服务的队列响应晚到，面板保留新服务的队列",
  ws: "旧服务的推送握手晚失败，新服务仍保持实时连接",
  viewer: "切换服务后，已打开的日志与报告仍使用原服务",
  workItem: "工单 ID 打开各服务返回的 Plane 地址，缺失或无效的地址不可点击",
};
type Scenario = keyof typeof cases;

/** 保留真实单元格注册的点击处理器和提示，其余样式方法只需支持链式调用。 */
function mockDiv() {
  const cell = {
    click: undefined as ((event: unknown, cx: unknown) => void) | undefined,
    tip: "",
  };
  return new Proxy(cell, {
    get(target, key, receiver) {
      if (key in target) return Reflect.get(target, key, receiver);
      return (value: unknown) => {
        if (key === "on_click") target.click = value as typeof cell.click;
        if (key === "tooltip") target.tip = String(value);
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
  const overlays: Array<{ props: Record<string, unknown> }> = [];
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
    openOverlay: (options: typeof overlays[number]) => overlays.push(options), closeOverlay: () => {},
  }));
  mock.module("gpui-kit", () => ({ div: mockDiv }));
  mock.module("gpui-base", () => ({ h_flex: () => {}, v_flex: () => {}, Scrollbar: {}, ScrollHandle: {} }));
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
    openLog(row: typeof binding, terminal: string): void;
    openReports(row: typeof binding): void;
    workItemCell(row: { id: number; work_url?: string | null } & Partial<typeof archived>): ReturnType<typeof mockDiv>;
    snapshot: { workspaces: string[] } | null;
    conn: string;
    destroy(): Promise<void>;
  };
  const binding = { id: 7, ident: "TEST-7", hc_session: "test" };
  const firstWork = "http://plane-one.test/team/projects/a/issues/first/";
  const secondWork = "https://plane-two.test/team/projects/b/issues/second/";
  saveService(null, "第一台", first);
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
