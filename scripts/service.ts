#!/usr/bin/env bun
/**
 * 跨平台的服务管理入口（`bun run start` / `bun run logs` / `bun run status`）。
 *   macOS：launchd（gui/<uid>/com.herdr.mac-daemon），日志在 ~/Library/Logs/herdr-mac-daemon.log
 *   Linux：systemd 系统服务 plane-herdr.service，日志在 journald
 * 用法：bun scripts/service.ts <restart|status|logs>
 */
import os from "node:os";
import path from "node:path";
import { LAUNCHD_LABEL } from "../src/launchd";
import { SYSTEMD_UNIT } from "../src/systemd";

const cmd = Bun.argv[2];
const IS_MAC = process.platform === "darwin";
/** Linux 上管理系统服务需要 root，非 root 时经 sudo 执行。 */
const asRoot = (args: string[]) => (process.getuid?.() === 0 ? args : ["sudo", ...args]);

function commands(): string[][] | null {
  if (IS_MAC) {
    const target = `gui/${process.getuid?.()}/${LAUNCHD_LABEL}`;
    switch (cmd) {
      case "restart": return [["launchctl", "kickstart", "-k", target]];
      case "status": return [["launchctl", "print", target]];
      case "logs": return [["tail", "-f", path.join(os.homedir(), "Library/Logs/herdr-mac-daemon.log")]];
    }
    return null;
  }
  switch (cmd) {
    // 重新生成的 unit 只有 daemon-reload 之后才生效，重启前顺带执行。
    case "restart": return [asRoot(["systemctl", "daemon-reload"]), asRoot(["systemctl", "restart", SYSTEMD_UNIT])];
    case "status": return [["systemctl", "status", "--no-pager", SYSTEMD_UNIT]];
    case "logs": return [["journalctl", "-u", SYSTEMD_UNIT, "-f", "-n", "200"]];
  }
  return null;
}

const steps = commands();
if (!steps) {
  console.error("用法: bun scripts/service.ts <restart|status|logs>");
  process.exit(2);
}
for (const args of steps) {
  const r = Bun.spawnSync(args, { stdio: ["inherit", "inherit", "inherit"] });
  if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
}
