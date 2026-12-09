import { describe, expect, test } from "bun:test";
import { planServiceCommands } from "../scripts/service";
import { LAUNCHD_LABEL } from "../src/launchd";
import { SYSTEMD_UNIT } from "../src/systemd";

describe("planServiceCommands (macOS)", () => {
  const base = { platform: "darwin" as const, uid: 501, home: "/Users/alice", plistPath: "/Users/alice/Library/LaunchAgents/com.herdr.mac-daemon.plist" };
  const target = `gui/501/${LAUNCHD_LABEL}`;

  test("start: 未加载时 bootstrap，已加载时 kickstart（不强杀）", () => {
    expect(planServiceCommands("start", { ...base, loaded: false })).toEqual([
      ["launchctl", "bootstrap", "gui/501", base.plistPath],
    ]);
    expect(planServiceCommands("start", { ...base, loaded: true })).toEqual([
      ["launchctl", "kickstart", target],
    ]);
  });

  test("stop: 已加载时 bootout，未加载时返回空步骤", () => {
    expect(planServiceCommands("stop", { ...base, loaded: true })).toEqual([
      ["launchctl", "bootout", target],
    ]);
    expect(planServiceCommands("stop", { ...base, loaded: false })).toEqual([]);
  });

  test("restart: 已加载时 kickstart -k，未加载时 bootstrap", () => {
    expect(planServiceCommands("restart", { ...base, loaded: true })).toEqual([
      ["launchctl", "kickstart", "-k", target],
    ]);
    expect(planServiceCommands("restart", { ...base, loaded: false })).toEqual([
      ["launchctl", "bootstrap", "gui/501", base.plistPath],
    ]);
  });

  test("status / logs / 未知命令", () => {
    expect(planServiceCommands("status", base)).toEqual([["launchctl", "print", target]]);
    expect(planServiceCommands("logs", base)).toEqual([["tail", "-f", "/Users/alice/Library/Logs/herdr-mac-daemon.log"]]);
    expect(planServiceCommands("unknown", base)).toBeNull();
  });
});

describe("planServiceCommands (Linux)", () => {
  test("非 root 用户通过 sudo 调用 systemctl", () => {
    const opts = { platform: "linux" as const, uid: 1000 };
    expect(planServiceCommands("start", opts)).toEqual([["sudo", "systemctl", "start", SYSTEMD_UNIT]]);
    expect(planServiceCommands("stop", opts)).toEqual([["sudo", "systemctl", "stop", SYSTEMD_UNIT]]);
    expect(planServiceCommands("restart", opts)).toEqual([
      ["sudo", "systemctl", "daemon-reload"],
      ["sudo", "systemctl", "restart", SYSTEMD_UNIT],
    ]);
    expect(planServiceCommands("status", opts)).toEqual([["systemctl", "status", "--no-pager", SYSTEMD_UNIT]]);
    expect(planServiceCommands("logs", opts)).toEqual([["journalctl", "-u", SYSTEMD_UNIT, "-f", "-n", "200"]]);
  });

  test("root 用户直接调用 systemctl 不加 sudo", () => {
    const opts = { platform: "linux" as const, uid: 0 };
    expect(planServiceCommands("start", opts)).toEqual([["systemctl", "start", SYSTEMD_UNIT]]);
    expect(planServiceCommands("stop", opts)).toEqual([["systemctl", "stop", SYSTEMD_UNIT]]);
    expect(planServiceCommands("restart", opts)).toEqual([
      ["systemctl", "daemon-reload"],
      ["systemctl", "restart", SYSTEMD_UNIT],
    ]);
  });
});
