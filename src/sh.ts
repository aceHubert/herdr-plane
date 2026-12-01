/** 子进程同步封装（Bun.spawnSync，事件循环内串行使用）。 */
export type ShResult = { code: number; stdout: string; stderr: string };
export function sh(args: string[], timeoutMs = 30000, cwd?: string): ShResult {
  const r = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  return {
    code: r.exitCode ?? -1,
    stdout: r.stdout?.toString() ?? "",
    stderr: r.stderr?.toString() ?? "",
  };
}
