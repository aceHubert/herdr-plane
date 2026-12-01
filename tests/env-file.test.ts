import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { envFileChain } from "../src/env-file.ts";
import { runIsolated, withTempDir } from "./_helpers.ts";

test("envFileChain：空路径或基础文件不存在时返回空数组（即使同目录有 .env.local）", () => {
  withTempDir("herdr-envchain-", (dir) => {
    fs.writeFileSync(path.join(dir, ".env.local"), "A=1\n", "utf8");
    assert.deepEqual(envFileChain(""), []);
    assert.deepEqual(envFileChain(path.join(dir, ".env")), []);
  });
});

test("envFileChain：仅基础 .env 存在时只返回基础文件", () => {
  withTempDir("herdr-envchain-", (dir) => {
    const base = path.join(dir, ".env");
    fs.writeFileSync(base, "A=1\n", "utf8");
    assert.deepEqual(envFileChain(base), [base]);
  });
});

test("envFileChain：同目录存在 .env.local 时排在 .env 之前", () => {
  withTempDir("herdr-envchain-", (dir) => {
    const base = path.join(dir, ".env");
    const local = path.join(dir, ".env.local");
    fs.writeFileSync(base, "A=1\n", "utf8");
    fs.writeFileSync(local, "A=2\n", "utf8");
    assert.deepEqual(envFileChain(base), [local, base]);
  });
});

test("envFileChain：指向 .env.local 本身时不重复返回", () => {
  withTempDir("herdr-envchain-", (dir) => {
    const local = path.join(dir, ".env.local");
    fs.writeFileSync(local, "A=2\n", "utf8");
    assert.deepEqual(envFileChain(local), [local]);
  });
});

test("loadEnvFile：遵循 已有环境变量 > .env.local > .env 的优先级", () => {
  withTempDir("herdr-envload-", (dir) => {
    const base = path.join(dir, ".env");
    const local = path.join(dir, ".env.local");
    fs.writeFileSync(base, "FROM_BASE=base\nOVERRIDE_LOCAL=base\nOVERRIDE_ENV=base\n", "utf8");
    fs.writeFileSync(local, "OVERRIDE_LOCAL=local\nOVERRIDE_ENV=local\nONLY_LOCAL=local\n", "utf8");

    const res = runIsolated(
      `
      import { loadEnvFile } from "./src/env-file.ts";
      const files = loadEnvFile();
      console.log(JSON.stringify({
        files,
        FROM_BASE: Bun.env.FROM_BASE,
        OVERRIDE_LOCAL: Bun.env.OVERRIDE_LOCAL,
        OVERRIDE_ENV: Bun.env.OVERRIDE_ENV,
        ONLY_LOCAL: Bun.env.ONLY_LOCAL,
      }));
      `,
      {
        HOME: dir,
        HERDR_ENV_FILE: base,
        OVERRIDE_ENV: "preset-env",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const data = res.json();
    assert.deepEqual(data.files, [local, base]);
    assert.equal(data.FROM_BASE, "base");
    assert.equal(data.OVERRIDE_LOCAL, "local");
    assert.equal(data.OVERRIDE_ENV, "preset-env");
    assert.equal(data.ONLY_LOCAL, "local");
  });
});

test("loadEnvFile：HERDR_ENV_FILE 缺失时回退读取 LaunchAgent plist（含 XML 实体反转义）", () => {
  withTempDir("herdr-envplist-", (dir) => {
    const envDir = path.join(dir, `a&b'c"d`);
    fs.mkdirSync(envDir, { recursive: true });
    const envFile = path.join(envDir, ".env");
    fs.writeFileSync(envFile, "PLIST_LOADED=yes\n", "utf8");

    const launchDir = path.join(dir, "Library", "LaunchAgents");
    fs.mkdirSync(launchDir, { recursive: true });
    const plistPath = path.join(launchDir, "com.herdr.mac-daemon.plist");
    const escaped = envFile
      .replaceAll("&", "&amp;")
      .replaceAll("'", "&apos;")
      .replaceAll("\"", "&quot;");
    fs.writeFileSync(
      plistPath,
      `<plist><dict><key>HERDR_ENV_FILE</key>\n<string>${escaped}</string></dict></plist>`,
      "utf8",
    );

    const res = runIsolated(
      `
      import { loadEnvFile } from "./src/env-file.ts";
      const files = loadEnvFile();
      console.log(JSON.stringify({ files, PLIST_LOADED: Bun.env.PLIST_LOADED }));
      `,
      { HOME: dir },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const data = res.json();
    assert.deepEqual(data.files, [envFile]);
    assert.equal(data.PLIST_LOADED, "yes");
  });
});

test("loadEnvFile：HERDR_ENV_FILE 与 LaunchAgent plist 均缺失时安全返回空数组", () => {
  withTempDir("herdr-envmiss-", (dir) => {
    const res = runIsolated(
      `
      import { loadEnvFile } from "./src/env-file.ts";
      console.log(JSON.stringify({ files: loadEnvFile() }));
      `,
      { HOME: dir },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    assert.deepEqual(res.json().files, []);
  });
});

test("loadEnvFile：HERDR_ENV_FILE 指向不存在文件时返回空数组且不回退读取 plist", () => {
  withTempDir("herdr-envbad-", (dir) => {
    const fallbackEnv = path.join(dir, "fallback.env");
    fs.writeFileSync(fallbackEnv, "SHOULD_NOT_LOAD=1\n", "utf8");
    const launchDir = path.join(dir, "Library", "LaunchAgents");
    fs.mkdirSync(launchDir, { recursive: true });
    fs.writeFileSync(
      path.join(launchDir, "com.herdr.mac-daemon.plist"),
      `<plist><dict><key>HERDR_ENV_FILE</key><string>${fallbackEnv}</string></dict></plist>`,
      "utf8",
    );

    const res = runIsolated(
      `
      import { loadEnvFile } from "./src/env-file.ts";
      console.log(JSON.stringify({ files: loadEnvFile(), val: Bun.env.SHOULD_NOT_LOAD ?? null }));
      `,
      {
        HOME: dir,
        HERDR_ENV_FILE: path.join(dir, "not-exists.env"),
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const data = res.json();
    assert.deepEqual(data.files, []);
    assert.equal(data.val, null);
  });
});
