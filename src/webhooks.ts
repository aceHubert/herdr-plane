/** Webhook HTTP 层（Bun.serve 原生路由的 Handler）：
 * Plane 验签（HMAC-SHA256，多 workspace 逐一尝试或按路径精确匹配）→ processPlane（本地筛选 + 标签触发）；
 * GitLab 验 token → MR / Note 事件处理。均先回 200 再在微任务中处理（Plane/GitLab 要求快速响应）。 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  GITLAB_WEBHOOK_TOKEN,
  LOG_RAW_PAYLOAD,
  TARGET_LABEL,
  WORKSPACES,
  matchWebhookFilter,
  type WsCfg,
} from "./config";
import { enqueueWorkBinding } from "./enqueue";
import { handleGitlabMrEvent, handleGitlabNoteEvent } from "./gitlab";
import { log } from "./log";
import { canDispatchPlaneItem, normalizeLabelNames } from "./plane";

function safeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  if (ab.length !== bb.length || ab.length === 0) return false;
  return timingSafeEqual(ab, bb);
}

function planeSigOk(raw: Uint8Array, sig: string, cfg: WsCfg): boolean {
  if (!cfg.secret || !sig) return false;
  const expected = createHmac("sha256", cfg.secret).update(raw).digest("hex");
  return safeEqualStr(expected, sig);
}

/** 按 slug（JSON 键）或配置里的 workspace UUID/id 匹配，返回键名与配置。 */
function findWorkspace(key: string): [string, WsCfg] | null {
  const direct = WORKSPACES.get(key);
  if (direct) return [key, direct];
  for (const [k, cfg] of WORKSPACES) if (cfg.id && cfg.id === key) return [k, cfg];
  return null;
}

export async function handlePlane(req: Request, keyFromPath: string | null): Promise<Response> {
  const raw = new Uint8Array(await req.arrayBuffer());
  const sig = req.headers.get("x-plane-signature") ?? "";
  let wsKey: string | null = null;
  if (keyFromPath !== null) {
    const found = findWorkspace(keyFromPath);
    if (found && planeSigOk(raw, sig, found[1])) wsKey = found[0];
  } else {
    for (const [k, cfg] of WORKSPACES) {
      if (planeSigOk(raw, sig, cfg)) { wsKey = k; break; }
    }
  }
  if (wsKey === null) return new Response("bad signature", { status: 401 });

  // 先回 200（Plane 要求快速响应），再在微任务中解析处理
  queueMicrotask(async () => {
    try {
      const body = JSON.parse(new TextDecoder().decode(raw));
      if (LOG_RAW_PAYLOAD) log(`[plane-raw] ws=${wsKey} ${JSON.stringify(body).slice(0, 2000)}`);
      await processPlane(body, wsKey);
    } catch (e) {
      log(`[plane-error] ${e}`);
    }
  });
  return new Response("ok");
}

async function processPlane(body: any, wsKey: string): Promise<void> {
  const event = body?.event ?? "";
  const action = body?.action ?? "";
  const data = body?.data ?? {};
  const prev = body?.previous_attributes ?? {};

  // 兼容 Plane v2 (workitem.created/updated) 与旧版 CE (issue + create/update)
  const isWorkItem = ["workitem.created", "workitem.updated"].includes(event)
    || (event === "issue" && ["create", "update", "created", "updated"].includes(action));
  if (!isWorkItem) return;

  const projectId = data.project ?? data.project_id ?? "";
  // 本地筛选：未通过的工单直接丢弃，不再查询标签（省一次 Plane API 调用）
  if (!matchWebhookFilter(projectId)) {
    if (LOG_RAW_PAYLOAD) log(`[plane-skip] ws=${wsKey} project=${projectId || "(空)"} 未通过 PLANE_WEBHOOK_FILTER`);
    return;
  }
  const isCreated = event === "workitem.created" || ["create", "created"].includes(action);
  const labelsChanged = !prev || Object.keys(prev).length === 0 || "labels" in prev || "label_ids" in prev;
  if (!(isCreated || labelsChanged)) return;
  if (!(await canDispatchPlaneItem(wsKey, projectId, data))) return;
  const labelNames = await normalizeLabelNames(wsKey, projectId, data.labels ?? []);
  if (!labelNames.has(TARGET_LABEL)) return;
  await enqueueWorkBinding({
    work_item_id: data.id ?? body.entity_id ?? "unknown",
    seq_id: data.sequence_id ?? data.seq_id,
    project_id: projectId,
    name: data.name ?? "",
    labels: labelNames,
    workspace: wsKey,
  });
}

export async function handleGitlab(req: Request): Promise<Response> {
  const raw = new Uint8Array(await req.arrayBuffer());
  const token = req.headers.get("x-gitlab-token") ?? "";
  if (!GITLAB_WEBHOOK_TOKEN || !safeEqualStr(token, GITLAB_WEBHOOK_TOKEN)) {
    return new Response("bad token", { status: 401 });
  }
  const event = req.headers.get("x-gitlab-event") ?? "";
  queueMicrotask(async () => {
    try {
      const body = JSON.parse(new TextDecoder().decode(raw));
      if (LOG_RAW_PAYLOAD) log(`[gitlab-raw] ${JSON.stringify(body).slice(0, 1200)}`);
      if (event === "Merge Request Hook") await handleGitlabMrEvent(body);
      else if (event === "Note Hook") await handleGitlabNoteEvent(body);
    } catch (e) {
      log(`[gitlab-error] ${e}`);
    }
  });
  return new Response("ok");
}
