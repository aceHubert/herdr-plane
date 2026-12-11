import assert from "node:assert/strict";
import test from "node:test";
import { mock } from "bun:test";
import type { WsSocket } from "../src/mod/api.ts";

const cases = {
  http: "旧服务的队列响应晚到，面板保留新服务的队列",
  ws: "旧服务的推送握手晚失败，新服务仍保持实时连接",
  viewer: "切换服务后，已打开的日志与报告仍使用原服务",
};
type Scenario = keyof typeof cases;

async function runScenario(scenario: Scenario): Promise<void> {
  const first = "http://first.test:8901";
  const second = "http://second.test:8901";
  const saved = new Map<string, unknown>();
  const overlays: Array<{ props: Record<string, unknown> }> = [];
  const requests: string[] = [];
  const handshakes: string[] = [];
  const oldHttp = Promise.withResolvers<Response>();
  const oldSocket = Promise.withResolvers<WsSocket>();
  const socket: WsSocket = { read: () => new Promise(() => {}), close: async () => {} };
  mock.module("herdr", () => ({
    shared: (key: string) => saved.get(key),
    setShared: (key: string, value: unknown) => saved.set(key, value),
    checking: () => false, window: () => ({ visible: true }), settings: () => ({}),
    openOverlay: (options: typeof overlays[number]) => overlays.push(options), closeOverlay: () => {},
  }));
  mock.module("gpui-kit", () => ({ div: () => {} }));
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
  const cx = {
    focus_handle: () => ({}), notify: () => {},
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
    snapshot: { workspaces: string[] } | null;
    conn: string;
    destroy(): Promise<void>;
  };
  const binding = { id: 7, ident: "TEST-7", hc_session: "test" };
  saveService(null, "第一台", first);
  panel.init(cx);
  await settle();
  if (scenario === "viewer") {
    panel.openLog(binding, "worker");
    panel.openReports(binding);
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
