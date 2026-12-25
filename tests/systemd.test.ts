import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ENV_FILE_KEY } from "../src/launchd.ts";
import { parseSystemdEnv, renderSystemdUnit } from "../src/systemd.ts";
import { runIsolated, withTempDir } from "./_helpers.ts";

const special = {
  bunPath: "/opt/my bun/$HOME/100%/bun",
  daemonPath: `/home/dev/a "b"/c\\d.js`,
  envFile: `/home/dev/x%y/"q"/back\\slash $NOT_EXPANDED/.env`,
  pathEnv: "/usr/local/bin:/opt/a b/bin:/bin",
  home: "/home/dev",
  xdgConfigHome: "/home/dev/alt config",
  user: "dev",
};

test("renderSystemdUnit：Environment 转义后可由 parseSystemdEnv 原样读回", () => {
  const unit = renderSystemdUnit(special, ENV_FILE_KEY);
  assert.equal(parseSystemdEnv(unit, ENV_FILE_KEY), special.envFile);
  assert.equal(parseSystemdEnv(unit, "PATH"), special.pathEnv);
  assert.equal(parseSystemdEnv(unit, "HOME"), special.home);
  assert.equal(parseSystemdEnv(unit, "XDG_CONFIG_HOME"), special.xdgConfigHome);
  assert.equal(parseSystemdEnv(unit, "MISSING"), "");
  assert.ok(unit.includes(`Environment="${ENV_FILE_KEY}=/home/dev/x%%y/\\"q\\"/back\\\\slash $NOT_EXPANDED/.env"`));
});

test("renderSystemdUnit：ExecStart 转义 $、%、引号，并保留重启不杀 Agent 的关键设置", () => {
  const unit = renderSystemdUnit(special, ENV_FILE_KEY);
  assert.ok(unit.includes(`ExecStart="/opt/my bun/$$HOME/100%%/bun" --no-env-file "/home/dev/a \\"b\\"/c\\\\d.js"`), unit);
  assert.match(unit, /^User=dev$/m);
  assert.match(unit, /^KillMode=process$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^WantedBy=multi-user\.target$/m);
});

test("renderSystemdUnit：值含换行时拒绝生成", () => {
  assert.throws(() => renderSystemdUnit({ ...special, envFile: "/a\n/b" }, ENV_FILE_KEY), /换行/);
});

test("renderSystemdUnit：生成的 unit 能通过 systemd-analyze verify", {
  skip: !Bun.which("systemd-analyze") && "本机没有 systemd-analyze",
}, () => {
  withTempDir("herdr-unit-", (dir) => {
    const daemon = path.join(dir, "daemon.js");
    fs.writeFileSync(daemon, "", "utf8");
    const unitFile = path.join(dir, "plane-herdr-verify.service");
    fs.writeFileSync(unitFile, renderSystemdUnit({
      bunPath: process.execPath,
      daemonPath: daemon,
      envFile: path.join(dir, ".env"),
      pathEnv: "/usr/bin:/bin",
      home: dir,
      user: "root",
    }, ENV_FILE_KEY), "utf8");
    const r = Bun.spawnSync(["systemd-analyze", "verify", unitFile], { stdout: "pipe", stderr: "pipe" });
    const out = r.stdout.toString() + r.stderr.toString();
    // 只关心本 unit 的问题，忽略宿主机其他 unit 的告警
    const own = out.split("\n").filter(l => l.includes("plane-herdr-verify"));
    assert.deepEqual(own, [], out);
  });
});

test("loadEnvFile：HERDR_ENV_FILE 与 plist 均缺失时回退读取 systemd unit", () => {
  withTempDir("herdr-envunit-", (dir) => {
    const envDir = path.join(dir, `a%b"c`);
    fs.mkdirSync(envDir, { recursive: true });
    const envFile = path.join(envDir, ".env");
    fs.writeFileSync(envFile, "UNIT_LOADED=yes\n", "utf8");
    const unitDir = path.join(dir, ".config", "plane-herdr");
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(
      path.join(unitDir, "plane-herdr.service"),
      renderSystemdUnit({ ...special, envFile }, ENV_FILE_KEY),
      "utf8",
    );

    const res = runIsolated(
      `
      import { loadEnvFile } from "./src/env-file.ts";
      const files = loadEnvFile();
      console.log(JSON.stringify({ files, UNIT_LOADED: Bun.env.UNIT_LOADED }));
      `,
      { HOME: dir },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const data = res.json();
    assert.deepEqual(data.files, [envFile]);
    assert.equal(data.UNIT_LOADED, "yes");
  });
});
