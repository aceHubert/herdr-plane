#!/usr/bin/env bun
/**
 * 跨平台的服务管理入口（`bun run start` / `stop` / `restart` / `status` / `logs`）。
 *   macOS：launchd（gui/<uid>/com.herdr.mac-daemon），日志在 ~/Library/Logs/herdr-mac-daemon.log
 *   Linux：systemd 系统服务 plane-herdr.service，日志在 journald
 * 用法：bun scripts/service.ts <start|stop|restart|status|logs>
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LAUNCH_AGENT_PATH, LAUNCHD_LABEL } from "../src/launchd";
import { SYSTEMD_UNIT } from "../src/systemd";

export type ServiceCommand = "start" | "stop" | "restart" | "status" | "logs";

export interface ServicePlanOptions {
  platform?: NodeJS.Platform;
  uid?: number;
  home?: string;
  plistPath?: string;
  /** macOS 下服务是否已加载到 gui/<uid> 域（仅 start/stop/restart 使用）。 */
  loaded?: boolean;
}

export function planServiceCommands(cmd: string | undefined, opts: ServicePlanOptions = {}): string[][] | null {
  const platform = opts.platform ?? process.platform;
  const uid = opts.uid ?? (process.getuid?.() ?? 0);
  const home = opts.home ?? os.homedir();
  const plistPath = opts.plistPath ?? LAUNCH_AGENT_PATH;
  const loaded = opts.loaded ?? false;

  if (platform === "darwin") {
    const domain = `gui/${uid}`;
    const target = `${domain}/${LAUNCHD_LABEL}`;
    switch (cmd) {
      case "start":
        return loaded ? [["launchctl", "kickstart", target]] : [["launchctl", "bootstrap", domain, plistPath]];
      case "stop":
        return loaded ? [["launchctl", "bootout", target]] : [];
      case "restart":
        return loaded ? [["launchctl", "kickstart", "-k", target]] : [["launchctl", "bootstrap", domain, plistPath]];
      case "status":
        return [["launchctl", "print", target]];
      case "logs":
        return [["tail", "-f", path.join(home, "Library/Logs/herdr-mac-daemon.log")]];
    }
    return null;
  }

  /** Linux 上管理系统服务需要 root，非 root 时经 sudo 执行。 */
  const asRoot = (args: string[]) => (uid === 0 ? args : ["sudo", ...args]);
  switch (cmd) {
    case "start": return [asRoot(["systemctl", "start", SYSTEMD_UNIT])];
    case "stop": return [asRoot(["systemctl", "stop", SYSTEMD_UNIT])];
    // 重新生成的 unit 只有 daemon-reload 之后才生效，重启前顺带执行。
    case "restart": return [asRoot(["systemctl", "daemon-reload"]), asRoot(["systemctl", "restart", SYSTEMD_UNIT])];
    case "status": return [["systemctl", "status", "--no-pager", SYSTEMD_UNIT]];
    case "logs": return [["journalctl", "-u", SYSTEMD_UNIT, "-f", "-n", "200"]];
  }
  return null;
}

function isLaunchAgentLoaded(uid: number): boolean {
  const r = Bun.spawnSync(["launchctl", "print", `gui/${uid}/${LAUNCHD_LABEL}`], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return r.exitCode === 0;
}

if (import.meta.main) {
  const cmd = Bun.argv[2];
  const uid = process.getuid?.() ?? 0;
  const isMac = process.platform === "darwin";
  const needsProbe = isMac && (cmd === "start" || cmd === "stop" || cmd === "restart");
  const loaded = needsProbe ? isLaunchAgentLoaded(uid) : false;

  const steps = planServiceCommands(cmd, { uid, loaded });
  if (!steps) {
    console.error("用法: bun scripts/service.ts <start|stop|restart|status|logs>");
    process.exit(2);
  }
  if (steps.length === 0) {
    console.log(`服务未运行（${LAUNCHD_LABEL}）`);
    process.exit(0);
  }
  if (isMac && steps.some((args) => args[1] === "bootstrap") && !fs.existsSync(LAUNCH_AGENT_PATH)) {
    console.error(`未找到 ${LAUNCH_AGENT_PATH}，请先运行 ./install.sh`);
    process.exit(1);
  }
  for (const args of steps) {
    const r = Bun.spawnSync(args, { stdio: ["inherit", "inherit", "inherit"] });
    if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
  }
}
