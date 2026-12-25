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
  opts: { bunInstallExit: number; bunBuildExit: number; xdg?: string },
): { exitCode: number; stdout: string; stderr: string } {
  // 迁移会移动 .env，测试必须使用独立的安装脚本副本和临时 HOME。
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(INSTALL_SH, path.join(repo, "install.sh"));
  fs.writeFileSync(path.join(repo, ".env"), "MARK=repo\n");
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

test("install.sh：先迁移基础和覆盖文件，收紧权限，备份保留原地", () => {
  withTempDir("herdr-migrate-", root => {
    const res = runInstall(root, { bunInstallExit: 1, bunBuildExit: 0 });
    const dir = path.join(root, "home", ".config", "plane-herdr");
    assert.match(res.stdout, /已迁移/);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    for (const [file, marker] of [[".env", "repo"], [".env.local", "local"]]) {
      assert.equal(fs.existsSync(path.join(root, "repo", file)), false);
      assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), "MARK=" + marker + "\n");
      assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
    }
    assert.equal(fs.readFileSync(path.join(root, "repo", ".env.bak.123"), "utf8"), "backup");
  });
});

test("install.sh：XDG 已有配置时两边都不改动", () => {
  withTempDir("herdr-no-overwrite-", root => {
    const xdg = path.join(root, "custom config");
    const dir = path.join(xdg, "plane-herdr");
    fs.mkdirSync(dir, { recursive: true });
    for (const f of [".env", ".env.local"]) fs.writeFileSync(path.join(dir, f), "original");
    const res = runInstall(root, { bunInstallExit: 1, bunBuildExit: 0, xdg });
    assert.match(res.stderr, /不覆盖/);
    for (const f of [".env", ".env.local"]) {
      assert.equal(fs.readFileSync(path.join(dir, f), "utf8"), "original");
      assert.ok(fs.existsSync(path.join(root, "repo", f)));
    }
  });
});

test("install.sh：隔离安装后 CLI 在其他项目下只读固定配置，服务与模板脚本默认共用该路径", () => {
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
    fs.writeFileSync(path.join(repo, ".env"), "HC_BIN=/invalid/repo\n");
    const run = (...argv: string[]) => {
      const r = Bun.spawnSync(argv, { cwd: root, env, stdout: "pipe", stderr: "pipe" });
      assert.equal(r.exitCode, 0, r.stderr.toString());
      return r;
    };
    run("/bin/bash", path.join(repo, "install.sh"));
    const list = run(path.join(home, ".local/bin/herdr-ctl"), "dispatch", "list");
    assert.equal(JSON.parse(list.stdout.toString())[0].name, "ok");
    assert.equal(list.stderr.toString().match(/仓库仍有/g)?.length, 1);
    const service = path.join(root, "service");
    run(process.execPath, "--no-env-file", path.join(repo, "scripts/gen-service.ts"), "--out", service);
    assert.ok(fs.readFileSync(service, "utf8").includes(fixed));
    const out = path.join(root, "rendered");
    run(process.execPath, "--no-env-file", path.join(repo, "scripts/install-herdr-templates.ts"), "--out", out);
    assert.match(fs.readFileSync(path.join(out, "plane-default-worker.md"), "utf8"), /command: agy/);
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
