import { randomBytes } from "node:crypto";
import type { HcTerminal } from "./hc";

/** 只对仍占用的名称重新抽取，不从工单、主控或上一次任务推导新后缀。 */
export function freshSuffix(
  occupied: (suffix: string) => boolean,
  draw: () => string = () => randomBytes(3).toString("hex"),
): string {
  for (let attempt = 0; attempt < 5; attempt++) {
    const suffix = draw();
    if (!/^[0-9a-f]{6}$/.test(suffix)) throw new Error("随机后缀格式错误");
    if (!occupied(suffix)) return suffix;
  }
  throw new Error("随机后缀连续 5 次冲突，未分配名称");
}

/** 包含 finished 终端，避免同一后缀跨角色复用。 */
export function freshTerminalName(
  prefix: "mr-verify" | "w-read" | "w-write" | "w-verify",
  row: { branch: string; hc_session: string },
  terminals: HcTerminal[],
  draw?: () => string,
): string {
  const names = [row.branch, row.hc_session, ...terminals.map(t => t.name)];
  const suffix = freshSuffix(s => names.some(name => name?.endsWith(`-${s}`)), draw);
  return `${prefix}-${suffix}`;
}
