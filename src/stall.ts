/** 停摆计时：工单执行时限只计会话树有 Agent 处于 working 的时间，停摆（整棵会话树无 working）期间暂停。
 * work_bindings.stall_since 记录本轮停摆的起点（NULL=未停摆），stalled_seconds 是本轮 working 内已结束的停摆总时长。
 * 两列由调度循环每轮记账，调度循环与兜底巡检共用这里的判定。 */
import { MAX_WORKING_SECONDS, STALL_MAX_SECONDS, STALL_RELEASE_SEC } from "./config";

export type StallRow = {
  working_started_at?: number | null;
  started_at?: number | null;
  created_at?: number | null;
  stalled_seconds?: number | null;
  stall_since?: number | null;
};

/** working 绑定的超时原因：working=有效执行时长超限，stall=单次停摆超限。 */
export type WorkingTimeoutKind = "working" | "stall";

/** 停摆已持续的秒数；未停摆返回 0。 */
export function stallElapsedSec(row: StallRow, now: number): number {
  return row.stall_since != null ? Math.max(0, now - row.stall_since) : 0;
}

/** 有效执行时长（秒）：从 working 起点起的墙钟时长，扣除累计停摆与进行中的停摆。 */
export function activeElapsedSec(row: StallRow, now: number): number {
  const started = row.working_started_at ?? row.started_at ?? row.created_at ?? 0;
  return Math.max(0, now - started - Number(row.stalled_seconds ?? 0) - stallElapsedSec(row, now));
}

/** 停摆的 working 绑定是否已不再占用并发槽。 */
export function slotReleased(row: StallRow, now: number): boolean {
  return row.stall_since != null && now - row.stall_since >= STALL_RELEASE_SEC;
}

/** working 绑定的超时判定，未超时返回 null。 */
export function workingTimeoutKind(
  row: StallRow,
  now: number,
  limits: { maxWorkingSec?: number; stallMaxSec?: number } = {},
): WorkingTimeoutKind | null {
  if (activeElapsedSec(row, now) > (limits.maxWorkingSec ?? MAX_WORKING_SECONDS)) return "working";
  const stallMaxSec = limits.stallMaxSec ?? STALL_MAX_SECONDS;
  if (stallMaxSec > 0 && stallElapsedSec(row, now) > stallMaxSec) return "stall";
  return null;
}
