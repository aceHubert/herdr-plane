import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withTempDir, writeExecutableScript } from "./_helpers.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const INSTALL_SH = path.join(REPO_ROOT, "install.sh");

/**
 * 用假的 bun / git 运行 install.sh，验证依赖安装与打包失败时脚本中止。
 * 假 bun 按子命令决定退出码：install 恒失败（模拟旧版 bun 读不了 bun.lock），
 * build 只在第一个参数是 src/main.ts 时成功，其余一律失败，避免真的往 $HOME/bin 写文件。
 */
function runInstall(
  root: string,
  opts: { bunInstallExit: number; bunBuildExit: number; xdg?: string; noRepoEnv?: boolean },
): { exitCode: number; stdout: string; stderr: string } {
  // 独立的安装脚本副本和临时 HOME，避免读写开发机配置。
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(INSTALL_SH, path.join(repo, "install.sh"));
  if (!opts.noRepoEnv) fs.writeFileSync(path.join(repo, ".env"), "MARK=repo\n");
  fs.writeFileSync(path.join(repo, ".env.local"), "MARK=local\n");
  fs.writeFileSync(path.join(repo, ".env.bak.123"), "backup");
  const binDir = path.join(root, "bin");
  const fakeBun = writeExecutableScript(
    binDir,
    "bun",
    `#!/bin/sh
echo "fake-bun $@" >> "${path.join(root, "bun-calls.log")}"
case "$1" in
  install) exit ${opts.bunInstallExit} ;;
  --version) echo "0.0.0-fake"; exit 0 ;;
  build)
    if [ "$3" = "${path.join(repo, "src", "main.ts")}" ]; then exit ${opts.bunBuildExit}; fi
    exit 1
    ;;
  *) exit 0 ;;
esac
`,
  );
  const fakeGit = writeExecutableScript(binDir, "git", "#!/bin/sh\necho 'git version 2.50.1'\n");
  const proc = Bun.spawnSync(["/bin/bash", path.join(repo, "install.sh")], {
    cwd: repo,
    env: {
      PATH: `${binDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: home,
      XDG_CONFIG_HOME: opts.xdg ?? "",
      TMPDIR: os.tmpdir(),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  assert.ok(fs.existsSync(fakeBun) && fs.existsSync(fakeGit));
  return {
    exitCode: proc.exitCode ?? -1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

test("install.sh：仅有仓库配置时原地使用，不创建固定文件", () => {
  withTempDir("herdr-repo-env-", root => {
    const res = runInstall(root, { bunInstallExit: 1, bunBuildExit: 0 });
    const dir = path.join(root, "home", ".config", "plane-herdr");
    assert.ok(res.stdout.includes("使用配置文件: " + path.join(root, "repo", ".env")));
    for (const [file, marker] of [[".env", "repo"], [".env.local", "local"]]) {
      assert.equal(fs.existsSync(path.join(dir, file)), false);
      assert.equal(fs.readFileSync(path.join(root, "repo", file), "utf8"), "MARK=" + marker + "\n");
    }
    assert.equal(fs.readFileSync(path.join(root, "repo", ".env.bak.123"), "utf8"), "backup");
  });
});

test("install.sh：两个位置都没有基础文件时即使有 .env.local 也退出", () => {
  withTempDir("herdr-missing-env-", root => {
    const res = runInstall(root, { bunInstallExit: 1, bunBuildExit: 0, noRepoEnv: true });
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr, /未找到 .*plane-herdr\/\.env 或 .*repo\/\.env/);
    assert.equal(fs.existsSync(path.join(root, "bun-calls.log")), false);
  });
});

test("install.sh：两边都有配置时优先 XDG 并提醒，两边都不改动", () => {
  withTempDir("herdr-no-overwrite-", root => {
    const xdg = path.join(root, "custom config");
    const dir = path.join(xdg, "plane-herdr");
    fs.mkdirSync(dir, { recursive: true });
    for (const f of [".env", ".env.local"]) fs.writeFileSync(path.join(dir, f), "original");
    const res = runInstall(root, { bunInstallExit: 1, bunBuildExit: 0, xdg });
    assert.ok(res.stderr.includes("以 " + path.join(dir, ".env") + " 为准"));
    assert.ok(res.stdout.includes("使用配置文件: " + path.join(dir, ".env")));
    for (const f of [".env", ".env.local"]) {
      assert.equal(fs.readFileSync(path.join(dir, f), "utf8"), "original");
      assert.ok(fs.existsSync(path.join(root, "repo", f)));
    }
  });
});

test("安装、服务、模板和跨目录 CLI 共用固定配置或服务文件指向的仓库配置", () => {
  withTempDir("herdr-bundle-", root => {
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    const bin = path.join(root, "tools");
    const xdg = path.join(root, "custom config");
    const fixed = path.join(xdg, "plane-herdr", ".env");
    fs.mkdirSync(repo);
    fs.mkdirSync(path.dirname(fixed), { recursive: true });
    fs.copyFileSync(INSTALL_SH, path.join(repo, "install.sh"));
    for (const dir of ["src", "bin", "node_modules"]) {
      fs.symlinkSync(path.join(REPO_ROOT, dir), path.join(repo, dir));
    }
    // 不读取开发机 templates/herdr/local 中的自建模板。
    for (const file of ["scripts/gen-service.ts", "scripts/install-herdr-templates.ts", "templates/herdr/plane-default-worker.md"]) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, file), path.join(repo, file));
    }
    for (const dir of ["notify", "protocol"]) {
      fs.symlinkSync(path.join(REPO_ROOT, "templates", dir), path.join(repo, "templates", dir));
    }
    // 跳过依赖下载，实际打包和运行 CLI。所有安装产物均写入临时 HOME。
    writeExecutableScript(bin, "bun", '#!/bin/sh\n[ "$1" = install ] && exit 0\nexec "$REAL_BUN" "$@"\n');
    const hc = writeExecutableScript(bin, "mock-hc", `#!/bin/sh
echo '{"templates":[{"name":"ok","description":"plane-worker[read] test"}]}'
`);
    const env = {
      HOME: home, XDG_CONFIG_HOME: xdg, REAL_BUN: process.execPath,
      PATH: bin + ":/usr/bin:/bin:/usr/sbin:/sbin",
    };
    fs.writeFileSync(fixed, "ORCHESTRATOR_COMMAND=codex\nWORKER_COMMAND=agy\nMERGE_REVIEWER_COMMAND=codex\n", { mode: 0o600 });
    fs.writeFileSync(fixed + ".local", "HC_BIN=" + hc + "\n", { mode: 0o600 });
    fs.writeFileSync(path.join(root, ".env"), "HC_BIN=/invalid/cwd\n");
    const repoEnv = path.join(repo, ".env");
    fs.writeFileSync(repoEnv, "WORKER_COMMAND=codex\nHC_BIN=/invalid/repo\n");
    fs.writeFileSync(repoEnv + ".local", "WORKER_COMMAND=claude\nHC_BIN=" + hc + "\n");
    const run = (...argv: string[]) => {
      const r = Bun.spawnSync(argv, { cwd: root, env, stdout: "pipe", stderr: "pipe" });
      assert.equal(r.exitCode, 0, r.stderr.toString());
      return r;
    };
    const installed = process.platform === "darwin"
      ? path.join(home, "Library/LaunchAgents/com.herdr.mac-daemon.plist")
      : path.join(home, ".config/plane-herdr/plane-herdr.service");
    for (const [selected, worker] of [[fixed, "agy"], [repoEnv, "claude"]]) {
      if (selected === repoEnv) env.XDG_CONFIG_HOME = path.join(root, "empty");
      run("/bin/bash", path.join(repo, "install.sh"));
      assert.ok(fs.readFileSync(installed, "utf8").includes(selected));
      const list = run(path.join(home, ".local/bin/herdr-ctl"), "dispatch", "list");
      assert.equal(JSON.parse(list.stdout.toString())[0].name, "ok");
      assert.equal(list.stderr.toString().match(/默认以/g)?.length ?? 0, selected === fixed ? 1 : 0);
      const service = path.join(root, "service");
      run(process.execPath, "--no-env-file", path.join(repo, "scripts/gen-service.ts"), "--out", service);
      assert.ok(fs.readFileSync(service, "utf8").includes(selected));
      const out = path.join(root, "rendered");
      run(process.execPath, "--no-env-file", path.join(repo, "scripts/install-herdr-templates.ts"), "--out", out);
      assert.ok(fs.readFileSync(path.join(out, "plane-default-worker.md"), "utf8").includes("command: " + worker));
    }
  });
});

test("前台脚本从任意目录启动时，主进程和健康检查都优先用固定配置，再用仓库配置", () => {
  withTempDir("herdr-foreground-", root => {
    const repo = path.join(root, "test repo");
    const xdg = path.join(root, "config");
    const fixed = path.join(xdg, "plane-herdr", ".env");
    const repoEnv = path.join(repo, ".env");
    const launcher = path.join(repo, "start-plane-herdr.command");
    const bin = path.join(root, "tools");
    fs.mkdirSync(repo);
    fs.copyFileSync(path.join(REPO_ROOT, "start-plane-herdr.command"), launcher);
    fs.symlinkSync(path.join(REPO_ROOT, "src"), path.join(repo, "src"));
    fs.mkdirSync(path.dirname(fixed), { recursive: true });
    fs.writeFileSync(repoEnv, "PORT=8101\n");
    fs.writeFileSync(path.join(root, ".env"), "PORT=8100\n");
    writeExecutableScript(bin, "uname", "#!/bin/sh\necho Darwin\n");
    fs.symlinkSync(process.execPath, path.join(bin, "bun"));
    writeExecutableScript(bin, "launchctl", "#!/bin/sh\nexit 1\n");
    writeExecutableScript(bin, "hc", '#!/bin/sh\nif [ "$1" = run ]; then printf "%s\\n" "$@" > "$HOME/args"; fi\n');
    writeExecutableScript(bin, "curl", '#!/bin/sh\necho "$2" > "$HOME/url"\n');
    for (const [file, port] of [[repoEnv, "8101"], [fixed, "8102"]]) {
      if (file === fixed) fs.writeFileSync(fixed, "PORT=8102\n", { mode: 0o600 });
      const r = Bun.spawnSync(["/bin/bash", launcher], {
        cwd: root, env: { HOME: root, XDG_CONFIG_HOME: xdg, PATH: bin + ":/usr/bin:/bin" },
      });
      assert.equal(r.exitCode, 0, r.stderr.toString());
      assert.ok(fs.readFileSync(path.join(root, "args"), "utf8").split("\n").includes(file));
      assert.equal(fs.readFileSync(path.join(root, "url"), "utf8").trim(), "http://127.0.0.1:" + port + "/healthz");
    }
  });
});

test("install.sh：bun install 失败时中止，不打印「安装完成」也不产出 bundle", () => {
  withTempDir("plane-herdr-install-", (root) => {
    const res = runInstall(root, { bunInstallExit: 1, bunBuildExit: 0 });
    assert.equal(res.exitCode, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /依赖安装失败/);
    assert.doesNotMatch(res.stdout, /安装完成/);
    const calls = fs.readFileSync(path.join(root, "bun-calls.log"), "utf8");
    assert.doesNotMatch(calls, / build /, "依赖安装失败后不应继续打包");
  });
});

test("install.sh：daemon 打包失败时中止，不打印「安装完成」", () => {
  withTempDir("plane-herdr-install-", (root) => {
    const res = runInstall(root, { bunInstallExit: 0, bunBuildExit: 1 });
    assert.equal(res.exitCode, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /daemon 打包失败/);
    assert.doesNotMatch(res.stdout, /安装完成/);
    assert.doesNotMatch(res.stdout, /已安装\(bundle\)/);
  });
});

test("install.sh：herdr-ctl 打包失败时中止，不打印「安装完成」", () => {
  withTempDir("plane-herdr-install-", (root) => {
    const res = runInstall(root, { bunInstallExit: 0, bunBuildExit: 0 });
    // fake bun 对 bin/herdr-ctl.ts 的 build 恒失败，因此三步都过了才会走到这里
    assert.equal(res.exitCode, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /herdr-ctl 打包失败/);
    assert.doesNotMatch(res.stdout, /安装完成/);
    assert.match(res.stdout, /已安装\(bundle\): .*herdr_mac_daemon\.js/);
  });
});
