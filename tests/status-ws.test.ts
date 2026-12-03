import test from "node:test";
import assert from "node:assert/strict";
import { createStatusWs, STATUS_WS_HEARTBEAT } from "../src/web/status-ws.ts";

/** 轮询直到条件成立，超过时限就失败。 */
async function until(condition: () => boolean, what: string, limitMs = 3000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await Bun.sleep(5);
  }
}

/** 起一个只带 /api/ws 的服务，用真实的 WebSocket 客户端连上去。 */
function serve(deps: Parameters<typeof createStatusWs>[0]) {
  const statusWs = createStatusWs(deps);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: { "/api/ws": { GET: statusWs.route } },
    websocket: statusWs.websocket,
    fetch: () => new Response("not found", { status: 404 }),
  });
  return server;
}

function connect(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/api/ws?status=active`);
    client.onopen = () => resolve(client);
    client.onerror = () => reject(new Error("WebSocket 连接失败"));
  });
}

test("createStatusWs：连接后立刻推一帧，内容变化才再推，并定时发心跳；查询串交给 parse", async () => {
  let snapshot = { marker: "a", bindings: [1] };
  const parsed: string[] = [];
  const server = serve({
    parse: (req) => {
      parsed.push(new URL(req.url).searchParams.get("status") ?? "");
      return { status: "active" };
    },
    snapshot: () => snapshot,
    tickMs: 20,
    heartbeatMs: 60,
  });
  const client = await connect(server.port ?? 0);
  const frames: string[] = [];
  client.onmessage = (event) => frames.push(String(event.data));
  const dataFrames = () => frames.filter((frame) => frame !== STATUS_WS_HEARTBEAT);

  try {
    // 连接后立刻有一帧
    await until(() => dataFrames().length >= 1, "首帧");
    assert.deepEqual(JSON.parse(dataFrames()[0]), snapshot);
    assert.deepEqual(parsed, ["active"]);

    // 内容没变：过了好几轮对账也不重发；心跳照常到
    await until(() => frames.includes(STATUS_WS_HEARTBEAT), "心跳");
    assert.equal(dataFrames().length, 1, "内容没变时不应该重发");

    // 内容变了：一轮对账内推新的一帧
    snapshot = { marker: "b", bindings: [1, 2] };
    await until(() => dataFrames().length >= 2, "变化后的推送");
    assert.deepEqual(JSON.parse(dataFrames()[1]), snapshot);
  } finally {
    client.close();
    await server.stop();
  }
});

test("createStatusWs：快照出错的那一轮跳过，连接不断，下一轮恢复", async () => {
  let broken = true;
  const server = serve({
    parse: () => ({}),
    snapshot: () => {
      if (broken) throw new Error("数据库忙");
      return { ok: true };
    },
    tickMs: 20,
  });
  const client = await connect(server.port ?? 0);
  const got: string[] = [];
  client.onmessage = (event) => got.push(String(event.data));
  try {
    await Bun.sleep(60);
    assert.deepEqual(got, [], "快照失败时不应该推半截数据");
    broken = false;
    await until(() => got.length >= 1, "恢复后的推送");
    assert.deepEqual(JSON.parse(got[0]), { ok: true });
  } finally {
    client.close();
    await server.stop();
  }
});

test("createStatusWs：serverNow 每秒都变不算内容变化（与 sseHandler 相同），推出的帧仍带 serverNow", async () => {
  let content = { marker: "a", bindings: [1] };
  let clock = 1000;
  const server = serve({
    parse: () => ({}),
    // 每次对账都返回新对象：时钟在走，内容不变
    snapshot: () => ({ ...content, serverNow: (clock += 1000) }),
    tickMs: 10,
  });
  const client = await connect(server.port ?? 0);
  const frames: string[] = [];
  client.onmessage = (event) => frames.push(String(event.data));
  try {
    await until(() => frames.length >= 1, "首帧");
    assert.equal(JSON.parse(frames[0]).serverNow, 2000, "帧里带着 serverNow");
    // 过了 30 多轮对账，时钟一直变，但没有第二帧
    await Bun.sleep(350);
    assert.equal(frames.length, 1, "只有时钟在变时不应该重发");
    content = { marker: "b", bindings: [1, 2] };
    await until(() => frames.length >= 2, "内容变化后的推送");
    assert.equal(JSON.parse(frames[1]).marker, "b");
  } finally {
    client.close();
    await server.stop();
  }
});

test("createStatusWs：客户端断开后停止对账，不再有定时器留着", async () => {
  let calls = 0;
  const server = serve({ parse: () => ({}), snapshot: () => ({ calls: ++calls }), tickMs: 10 });
  const client = await connect(server.port ?? 0);
  await Bun.sleep(50);
  client.close();
  await Bun.sleep(50);
  const afterClose = calls;
  await Bun.sleep(80);
  assert.equal(calls, afterClose, "断开后不应该再生成快照");
  await server.stop();
});
