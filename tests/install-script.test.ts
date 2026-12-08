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
  opts: { bunInstallExit: number; bunBuildExit: number },
): { exitCode: number; stdout: string; stderr: string } {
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
    if [ "$3" = "${path.join(REPO_ROOT, "src", "main.ts")}" ]; then exit ${opts.bunBuildExit}; fi
    exit 1
    ;;
  *) exit 0 ;;
esac
`,
  );
  const fakeGit = writeExecutableScript(binDir, "git", "#!/bin/sh\necho 'git version 2.50.1'\n");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "plane-herdr-install-home-"));
  const proc = Bun.spawnSync(["/bin/bash", INSTALL_SH], {
    cwd: REPO_ROOT,
    env: {
      PATH: `${binDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: home,
      TMPDIR: os.tmpdir(),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  fs.rmSync(home, { recursive: true, force: true });
  assert.ok(fs.existsSync(fakeBun) && fs.existsSync(fakeGit));
  return {
    exitCode: proc.exitCode ?? -1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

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
