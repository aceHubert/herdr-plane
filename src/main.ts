#!/usr/bin/env bun
/**
 * main.ts — herdr_mac_daemon（Plane + GitLab + herdr-core 调度守护进程 · Bun 版）· 入口。
 *
 * 链路：Plane/GitLab Webhook --> 本进程(HOST:PORT，POST /webhooks/*)
 *      --> SQLite work_bindings 队列 --> 调度循环按并发池拉起 hc 终端执行 Agent
 *      --> MR 合并/关闭/评论/超时事件驱动清理与关单。
 *
 * 实现在本目录按领域分模块（安装时由 install.sh 打包成单文件 bundle）：
 *      config / log / sh / wake / db / hc          —— 基础设施
 *      plane / dependencies / gitlab / repo         —— 外部系统访问层
 *      cleanup / enqueue / orchestrator / patrol    —— 调度域
 *      webhooks / web                               —— HTTP 层
 *
 * Webhook 路由使用 Bun.serve 原生 routes：
 *      GET  /healthz                          健康检查
 *      GET  /                                 Web 控制台（web/dashboard.html，只读实时面板）
 *      GET  /api/status                       状态快照 JSON
 *      GET  /api/events                       SSE：内容变化时推送状态快照（15s 心跳）
 *      GET  /api/ws                           WebSocket：推送规则同 SSE，给 Herdr 面板用（查询串同 /api/status）
 *      GET  /api/log/:id                      该绑定 hc 会话最近 200 行日志
 *      POST /webhooks/plane                   验签时逐个尝试所有 workspace 的密钥
 *      POST /webhooks/plane/workspaces/:key   按 slug / UUID 精确匹配 workspace 验签
 *      POST /webhooks/gitlab                  GitLab MR / Note Hook
 *
 * 多 workspace：环境变量 PLANE_WORKSPACES（JSON），见 config.ts。
 */
import {
  ENV_FILES,
  GITLAB_POLL_INTERVAL_SEC,
  GITLAB_URL,
  GITLAB_WEBHOOK_TOKEN,
  HC,
  HOST,
  PATROL_INTERVAL_MS,
  PLANE_URL,
  PORT,
  WORKSPACES,
} from "./config";
import { initDb } from "./db";
import { pollGitlabOnce } from "./gitlab";
import { log } from "./log";
import { reportStaleNotifications } from "./mr-notify";
import { patrolOnce } from "./patrol";
import { handleGitlab, handlePlane } from "./webhooks";
import { workerLoop } from "./orchestrator";
import { apiLogHandler, apiReportsHandler, dashboardPage, parseStatusQuery, sseHandler, statusSnapshot } from "./web/dashboard";
import { createStatusWs } from "./web/status-ws";
import workerProtocol from "../templates/protocol/worker-protocol.md" with { type: "text" };

function main(): void {
  if (!workerProtocol.trim()) throw new Error("内置 Worker 协议为空，请检查模板并重新构建");
  const missing: string[] = [];
  if (!PLANE_URL) missing.push("PLANE_URL");
  if (WORKSPACES.size === 0) {
    missing.push("PLANE_WORKSPACES（或旧版 PLANE_WORKSPACE + PLANE_API_KEY + PLANE_WEBHOOK_SECRET）");
  }
  if (!GITLAB_URL) missing.push("GITLAB_URL");
  if (!GITLAB_WEBHOOK_TOKEN && GITLAB_POLL_INTERVAL_SEC <= 0) missing.push("GITLAB_WEBHOOK_TOKEN");
  if (missing.length) {
    log(`[warn] 以下环境变量尚未配置：${missing.join(", ")}（服务照常启动，但相应链路不可用）`);
  }
  if (!Bun.which(HC)) {
    log(`[fatal] PATH 中找不到 ${HC}，服务配置（LaunchAgent / systemd unit）的 PATH 需包含其安装目录`);
    process.exit(1);
  }
  initDb();
  reportStaleNotifications();
  workerLoop();
  if (PATROL_INTERVAL_MS > 0) {
    setTimeout(() => { void patrolOnce(); }, 15_000);   // 启动 15s 后先扫一轮，覆盖断线漏单
    setInterval(() => { void patrolOnce(); }, PATROL_INTERVAL_MS);
    log(`[patrol] 兜底巡检已启用：启动 15s 后首轮，此后每 ${PATROL_INTERVAL_MS / 60_000} 分钟`);
  }
  if (GITLAB_POLL_INTERVAL_SEC > 0) {
    setTimeout(() => { void pollGitlabOnce(); }, 10_000);
    setInterval(() => { void pollGitlabOnce(); }, GITLAB_POLL_INTERVAL_SEC * 1000);
    log(`[gitlab-poll] GitLab 活跃 MR 主动拉取已启用：启动 10s 后首轮，此后每 ${GITLAB_POLL_INTERVAL_SEC} 秒`);
  }
  const statusWs = createStatusWs({ parse: parseStatusQuery, snapshot: statusSnapshot });
  Bun.serve({
    port: PORT,
    hostname: HOST,
    development: false,
    routes: {
      "/": { GET: dashboardPage },
      "/healthz": { GET: () => new Response("ok") },
      "/api/status": { GET: (req: Request) => Response.json(statusSnapshot(parseStatusQuery(req))) },
      "/api/events": { GET: (req: Request) => sseHandler(req) },
      "/api/ws": { GET: statusWs.route },
      "/api/log/:id": { GET: (req: Request) => apiLogHandler(req) },
      "/api/reports/:id": { GET: (req: Request) => apiReportsHandler(req) },
      "/webhooks/plane": { POST: (req: Request) => handlePlane(req, null) },
      "/webhooks/plane/workspaces/:key": { POST: (req: Request) => handlePlane(req, (req as any).params.key) },
      "/webhooks/gitlab": { POST: (req: Request) => handleGitlab(req) },
    },
    websocket: statusWs.websocket,
    fetch: () => new Response("not found", { status: 404 }),
  });
  log(`[ready] ui=http://${HOST}:${PORT}/ webhooks=${HOST}:${PORT}（POST /webhooks/plane、` +
      `/webhooks/plane/workspaces/:key、/webhooks/gitlab；GET /healthz）workspaces=${[...WORKSPACES.keys()].join(",")} env=${ENV_FILES.join(",") || "(未加载 .env)"}`);
}

main();
