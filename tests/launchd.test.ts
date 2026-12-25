import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ENV_FILE_KEY,
  LAUNCHD_LABEL,
  renderLaunchAgent,
  resolveStableBunPath,
} from "../src/launchd.ts";
import { withTempDir, writeExecutableScript } from "./_helpers.ts";

test("renderLaunchAgent：对 XML 特殊字符与注释双连字符转义，且生成合法 plist 可被 plutil 解析", { skip: process.platform !== "darwin" && "plutil 仅在 macOS 上可用" }, () => {
  withTempDir("herdr-plist-", (dir) => {
    const opts = {
      bunPath: "/opt/bin/bun & <v1>",
      daemonPath: `/Users/dev/my "app"/daemon's.js`,
      envFile: `/Users/dev/a---b/c&d'e"f/.env`,
      xdgConfigHome: "/Users/dev/my & config",
      pathEnv: "/usr/local/bin:/opt/a&b/bin:/bin",
      home: "/Users/dev's <home>",
      stdoutPath: "/tmp/out & 1.log",
      stderrPath: "/tmp/err > 2.log",
    };

    const xml = renderLaunchAgent(opts);
    assert.match(xml, /&amp;/);
    assert.match(xml, /&lt;/);
    assert.match(xml, /&gt;/);
    assert.match(xml, /&quot;/);
    assert.match(xml, /&apos;/);
    assert.ok(xml.includes("a- - -b"), "注释中的连续连字符应全部拆开避免出现 --");
    const commentBody = xml.match(/<!--([\s\S]*?)-->/)?.[1] ?? "";
    assert.equal(commentBody.includes("--"), false, "XML 注释内部不得残留 --");

    const plistFile = path.join(dir, "test.plist");
    fs.writeFileSync(plistFile, xml, "utf8");

    const lint = Bun.spawnSync(["plutil", "-lint", plistFile], { stdout: "pipe", stderr: "pipe" });
    assert.equal(lint.exitCode, 0, `plutil -lint 失败: ${lint.stderr.toString()}`);

    const converted = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", plistFile], {
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.equal(converted.exitCode, 0, converted.stderr.toString());
    const parsed = JSON.parse(converted.stdout.toString("utf8"));

    assert.equal(parsed.Label, LAUNCHD_LABEL);
    assert.equal(parsed.LimitLoadToSessionType, "Aqua");
    assert.deepEqual(parsed.ProgramArguments, [opts.bunPath, "--no-env-file", opts.daemonPath]);
    assert.deepEqual(parsed.EnvironmentVariables, {
      PATH: opts.pathEnv,
      HOME: opts.home,
      [ENV_FILE_KEY]: opts.envFile,
      XDG_CONFIG_HOME: opts.xdgConfigHome,
    });
    assert.equal(parsed.RunAtLoad, true);
    assert.equal(parsed.KeepAlive, true);
    assert.equal(parsed.StandardOutPath, opts.stdoutPath);
    assert.equal(parsed.StandardErrorPath, opts.stderrPath);
  });
});

test("resolveStableBunPath：非易失路径直接保留并标记 volatile=false", () => {
  for (const stable of [
    "/Users/demo/.bun/bin/bun",
    "/usr/local/bin/bun",
    "/opt/homebrew/bin/bun",
    "/custom/tools/bun",
  ]) {
    assert.deepEqual(resolveStableBunPath(stable, "/nonexistent-home"), {
      path: stable,
      volatile: false,
    });
  }
});

test("resolveStableBunPath：识别所有版本管理易失路径，并在 home/.bun/bin/bun 版本一致时切换稳定入口", () => {
  withTempDir("herdr-bunpath-", (home) => {
    const stableBun = writeExecutableScript(
      path.join(home, ".bun", "bin"),
      "bun",
      `#!/bin/sh\necho "${Bun.version}"\n`,
    );

    const volatilePaths = [
      "/Users/demo/.nvm/versions/node/v22.0.0/bin/bun",
      "/Users/demo/.fnm/node-versions/v22.0.0/installation/bin/bun",
      "/Users/demo/.volta/tools/image/node/22/bin/bun",
      "/Users/demo/.asdf/installs/bun/1.4.5/bin/bun",
      "/Users/demo/.mise/installs/bun/1.4.5/bin/bun",
      "/opt/homebrew/Cellar/bun/1.4.5/bin/bun",
    ];
    for (const p of volatilePaths) {
      assert.deepEqual(resolveStableBunPath(p, home), {
        path: stableBun,
        volatile: false,
      });
    }
  });
});

test("resolveStableBunPath：候选 bun 版本不匹配或不可执行时回退原路径", () => {
  withTempDir("herdr-bunmismatch-", (home) => {
    // 候选版本不匹配
    writeExecutableScript(
      path.join(home, ".bun", "bin"),
      "bun",
      "#!/bin/sh\necho \"0.0.1-mismatch\"\n",
    );
    const execPath = "/Users/demo/.nvm/versions/node/v22.0.0/bin/bun";
    const result = resolveStableBunPath(execPath, home);
    // 若宿主机 /opt/homebrew/bin/bun 或 /usr/local/bin/bun 恰与当前 Bun.version 相同，会被系统候选命中
    const systemMatch = ["/opt/homebrew/bin/bun", "/usr/local/bin/bun"].find((cand) => {
      try {
        fs.accessSync(cand, fs.constants.X_OK);
        const r = Bun.spawnSync([cand, "--version"], { stdout: "pipe", stderr: "ignore" });
        return r.success && r.stdout.toString().trim() === Bun.version;
      } catch {
        return false;
      }
    });
    if (systemMatch) {
      assert.deepEqual(result, { path: systemMatch, volatile: false });
    } else {
      assert.deepEqual(result, { path: execPath, volatile: true });
    }
  });
});

test("resolveStableBunPath：候选路径是普通不可执行文件或目录时忽略", () => {
  withTempDir("herdr-bunnonexec-", (home) => {
    const nonExec = path.join(home, ".bun", "bin", "bun");
    fs.mkdirSync(path.dirname(nonExec), { recursive: true });
    fs.writeFileSync(nonExec, `#!/bin/sh\necho "${Bun.version}"\n`, { mode: 0o644 });
    const execPath = "/Users/demo/.mise/installs/bun/1.4.5/bin/bun";
    const result = resolveStableBunPath(execPath, home);
    assert.notEqual(result.path, nonExec);
  });
});
