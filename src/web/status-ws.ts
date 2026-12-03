/** WebSocket 推送端点（/api/ws）：连接后立刻推一帧状态，之后每秒对账一次、内容变化才推，并定时发心跳帧。
 * 推送规则与 SSE（/api/events）相同；SSE 留给浏览器里的 Web 控制台，Herdr 面板用这个端点
 * （经反向代理部署时走 wss，所以不用 SSE）。
 * 快照和查询串的解析由调用方注入（见 src/main.ts），本模块不读数据库，可以直接单测。 */

import type { ServerWebSocket } from "bun";
import type { StatusQuery } from "./dashboard";

export interface StatusWsDeps {
  /** 把连接地址上的查询串解析成快照参数。 */
  parse: (req: Request) => StatusQuery;
  /** 生成状态快照，与 GET /api/status 返回的 JSON 相同。 */
  snapshot: (query: StatusQuery) => unknown;
  /** 对账间隔，默认 1 秒。 */
  tickMs?: number;
  /** 心跳间隔，默认 15 秒。 */
  heartbeatMs?: number;
}

/** 一条连接上的状态。 */
interface Conn {
  query: StatusQuery;
  /** 上一帧的 JSON；内容不变就不重发。 */
  last: string;
  timers: ReturnType<typeof setInterval>[];
}

/** 心跳帧的正文。以冒号开头，与 SSE 的注释行一致，客户端据此判定连接还活着。 */
export const STATUS_WS_HEARTBEAT = ": ping";

export function createStatusWs(deps: StatusWsDeps) {
  const tickMs = deps.tickMs ?? 1000;
  const heartbeatMs = deps.heartbeatMs ?? 15000;

  /** 对账一次：内容变了才推，推的仍是完整快照。单轮快照失败跳过，下一轮重试。 */
  const reconcile = (ws: ServerWebSocket<Conn>): void => {
    const conn = ws.data;
    try {
      const snapshot = deps.snapshot(conn.query);
      // 与 sseHandler 相同：比较时去掉 serverNow，它每秒都在变，不算内容变化
      const { serverNow: _clock, ...content } = snapshot as { serverNow?: unknown } & Record<string, unknown>;
      const payload = JSON.stringify(content);
      if (payload === conn.last) return;
      conn.last = payload;
      ws.sendText(JSON.stringify(snapshot));
    } catch {
      // 单轮快照失败跳过，下一轮重试
    }
  };

  const open = (ws: ServerWebSocket<Conn>): void => {
    const conn = ws.data;
    reconcile(ws);
    conn.timers.push(
      setInterval(() => reconcile(ws), tickMs),
      setInterval(() => ws.sendText(STATUS_WS_HEARTBEAT), heartbeatMs),
    );
  };

  const close = (ws: ServerWebSocket<Conn>): void => {
    for (const timer of ws.data.timers) clearInterval(timer);
    ws.data.timers = [];
  };

  return {
    /** 装进 Bun.serve 的 routes：/api/ws。查询串与 /api/status、/api/events 相同。 */
    route: (req: Request, server: Bun.Server<Conn>): Response | undefined =>
      server.upgrade(req, { data: { query: deps.parse(req), last: "", timers: [] } satisfies Conn })
        ? undefined
        : new Response("upgrade failed", { status: 500 }),
    /** 装进 Bun.serve 的 websocket 选项。 */
    websocket: { open, close },
  };
}
