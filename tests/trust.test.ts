import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir } from "./_helpers.ts";

test("trustDirForAgents：在隔离 HOME 中幂等写入各 CLI 信任配置，忽略相对路径且单点失败不阻断其余 CLI", () => {
  withTempDir("herdr-trust-", (home) => {
    // 预建 .qoder/settings.json（qoder 仅在文件存在时写入）与 .claude.json 已有字段
    fs.mkdirSync(path.join(home, ".qoder"), { recursive: true });
    fs.writeFileSync(path.join(home, ".qoder", "settings.json"), JSON.stringify({ existing: true }), "utf8");
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ theme: "dark" }), "utf8");

    const targetDir = path.join(home, `work "quoted"`);
    const res = runIsolated(
      `
      import { trustDirForAgents } from "./src/trust.ts";
      trustDirForAgents("relative/path");
      trustDirForAgents(${JSON.stringify(targetDir)});
      trustDirForAgents(${JSON.stringify(targetDir)}); // 幂等重复调用
      console.log(JSON.stringify({ ok: true }));
      `,
      { HOME: home },
    );
    assert.equal(res.exitCode, 0, res.stderr);

    // 1. codex TOML 含引号转义且不重复
    const codexToml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    const expectedHeader = `[projects."${targetDir.replaceAll('"', '\\"')}"]`;
    assert.equal(codexToml.split(expectedHeader).length - 1, 1);

    // 2. agy
    const agy = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"));
    assert.deepEqual(agy.trustedWorkspaces, [targetDir]);

    // 3. claude 保留已有字段
    const claude = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
    assert.equal(claude.theme, "dark");
    assert.equal(claude.projects[targetDir].hasTrustDialogAccepted, true);

    // 4. kiro sha256 前 16 位
    const hash = crypto.createHash("sha256").update(targetDir).digest("hex").slice(0, 16);
    const kiroYaml = fs.readFileSync(path.join(home, ".kiro", "workspace-roots", hash, "permissions.yaml"), "utf8");
    assert.match(kiroYaml, /workspaceTrusted: true/);

    // 5. qoder 仅写入存在的 .qoder，未创建 .qoder-cn
    const qoder = JSON.parse(fs.readFileSync(path.join(home, ".qoder", "settings.json"), "utf8"));
    assert.equal(qoder.existing, true);
    assert.deepEqual(qoder.permissions.trustDirectories, [targetDir]);
    assert.equal(fs.existsSync(path.join(home, ".qoder-cn")), false);

    // 6. codebuddy
    const cb = JSON.parse(fs.readFileSync(path.join(home, ".codebuddy", "settings.json"), "utf8"));
    assert.deepEqual(cb.trustedDirectories, [targetDir]);
  });
});

test("trustDirForAgents：单个 CLI 写入异常时仅记日志不阻断后续 CLI", () => {
  withTempDir("herdr-trust-err-", (home) => {
    // 故意把 .codex/config.toml 建为目录导致 codex 写入失败
    fs.mkdirSync(path.join(home, ".codex", "config.toml"), { recursive: true });
    const targetDir = path.join(home, "repo");
    const res = runIsolated(
      `
      import { trustDirForAgents } from "./src/trust.ts";
      trustDirForAgents(${JSON.stringify(targetDir)});
      console.log(JSON.stringify({ ok: true }));
      `,
      { HOME: home },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const agy = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"));
    assert.deepEqual(agy.trustedWorkspaces, [targetDir]);
  });
});
