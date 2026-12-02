import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  renderHerdrTemplate,
  resolveRequiredTemplateCommand,
  resolveTemplateCommandEnvKey,
} from "../src/herdr-templates.ts";
import { withTempDir } from "./_helpers.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install-herdr-templates.ts");

test("herdr-templates：角色映射、强校验报错与 frontmatter 精确替换（不误改正文）", () => {
  assert.equal(resolveTemplateCommandEnvKey("plane-worker", {}), "DEFAULT_TEMPLATE_COMMAND");
  assert.equal(resolveTemplateCommandEnvKey("app-worker", {}), "APP_TEMPLATE_COMMAND");
  assert.equal(resolveTemplateCommandEnvKey("review-worker", {}), "REVIEW_TEMPLATE_COMMAND");
  assert.equal(resolveTemplateCommandEnvKey("merge-reviewer", {}), "MERGE_REVIEW_TEMPLATE_COMMAND");
  assert.equal(
    resolveTemplateCommandEnvKey("custom-dev", { DEFAULT_TEMPLATE: "custom-dev" }),
    "DEFAULT_TEMPLATE_COMMAND",
  );
  assert.equal(resolveTemplateCommandEnvKey("unknown-tpl", {}), null);

  // 缺失、占位符原样、换行均拒绝
  const missing = resolveRequiredTemplateCommand("plane-worker", {});
  assert.ok(missing && !missing.ok && missing.reason === "missing");
  const placeholder = resolveRequiredTemplateCommand("plane-worker", {
    DEFAULT_TEMPLATE_COMMAND: "{{DEFAULT_TEMPLATE_COMMAND}}",
  });
  assert.ok(placeholder && !placeholder.ok && placeholder.reason === "invalid");
  const multiline = resolveRequiredTemplateCommand("review-worker", {
    REVIEW_TEMPLATE_COMMAND: "agy\nrm -rf /",
  });
  assert.ok(multiline && !multiline.ok && multiline.reason === "invalid");

  // 仅替换 frontmatter 的 command，正文示例原样保留
  const src = [
    "---",
    "name: plane-worker",
    "description: test",
    "command: {{DEFAULT_TEMPLATE_COMMAND}}",
    "---",
    "正文说明：",
    "```yaml",
    "command: example-in-body-must-stay",
    "```",
    "",
  ].join("\n");
  const rendered = renderHerdrTemplate(
    src,
    'codex --no-daemon -m gpt-6.2-sol -c model_reasoning_effort="high"',
  );
  assert.equal(rendered.command, 'codex --no-daemon -m gpt-6.2-sol -c model_reasoning_effort="high"');
  assert.ok(rendered.content.includes('command: codex --no-daemon -m gpt-6.2-sol -c model_reasoning_effort="high"'));
  assert.ok(rendered.content.includes("command: example-in-body-must-stay"));
  assert.throws(() => renderHerdrTemplate(src, "   "), /不能为空/);
});

test("install-herdr-templates：缺少任意 *_TEMPLATE_COMMAND 时报错中止且不写入半成品", () => {
  withTempDir("herdr-tpl-missing-", (root) => {
    const envPath = path.join(root, ".env");
    const outDir = path.join(root, "out");
    fs.writeFileSync(
      envPath,
      [
        "DEFAULT_TEMPLATE_COMMAND='codex --no-daemon -m gpt-6.2-sol'",
        "APP_TEMPLATE_COMMAND='codex --no-daemon -m gpt-6.2-sol'",
        "",
      ].join("\n"),
    );

    const p = Bun.spawnSync(
      [process.execPath, "--no-env-file", INSTALL_SCRIPT, "--env", envPath, "--out", outDir],
      {
        cwd: REPO_ROOT,
        env: { PATH: process.env.PATH ?? "", HOME: root },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stderr = new TextDecoder().decode(p.stderr);
    assert.equal(p.exitCode, 1);
    assert.match(stderr, /REVIEW_TEMPLATE_COMMAND/);
    assert.match(stderr, /MERGE_REVIEW_TEMPLATE_COMMAND/);
    assert.equal(fs.existsSync(outDir), false);
  });
});

test("install-herdr-templates：按 进程环境变量 > .env.local > .env 渲染安装，内容变化时自动备份", () => {
  withTempDir("herdr-tpl-ok-", (root) => {
    const envPath = path.join(root, ".env");
    const envLocalPath = path.join(root, ".env.local");
    const outDir = path.join(root, "out");

    fs.writeFileSync(
      envPath,
      [
        "DEFAULT_TEMPLATE_COMMAND='codex --no-daemon -m gpt-6.2-sol'",
        "APP_TEMPLATE_COMMAND='codex --no-daemon -m gpt-6.2-sol'",
        "REVIEW_TEMPLATE_COMMAND='codex --no-daemon -m gpt-6.2-astra'",
        "MERGE_REVIEW_TEMPLATE_COMMAND='claude --dangerously-skip-permissions --model claude-fable-5-2 --effort high'",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      envLocalPath,
      "REVIEW_TEMPLATE_COMMAND='agy --dangerously-skip-permissions --model gemini-4-neon-high --effort high'\n",
    );

    // 首次安装：进程环境变量覆盖 MERGE_REVIEW_TEMPLATE_COMMAND
    const run1 = Bun.spawnSync(
      [process.execPath, "--no-env-file", INSTALL_SCRIPT, "--env", envPath, "--out", outDir],
      {
        cwd: REPO_ROOT,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: root,
          MERGE_REVIEW_TEMPLATE_COMMAND: "agy --dangerously-skip-permissions --model gemini-4-carbon-high --effort high",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    assert.equal(run1.exitCode, 0, new TextDecoder().decode(run1.stderr));
    assert.match(
      fs.readFileSync(path.join(outDir, "plane-worker.md"), "utf8"),
      /^command: codex --no-daemon -m gpt-6\.2-sol$/m,
    );
    assert.match(
      fs.readFileSync(path.join(outDir, "review-worker.md"), "utf8"),
      /^command: agy --dangerously-skip-permissions --model gemini-4-neon-high --effort high$/m,
    );
    assert.match(
      fs.readFileSync(path.join(outDir, "merge-reviewer.md"), "utf8"),
      /^command: agy --dangerously-skip-permissions --model gemini-4-carbon-high --effort high$/m,
    );

    // 二次安装且内容未变：不产生多余 .bak
    const run2 = Bun.spawnSync(
      [process.execPath, "--no-env-file", INSTALL_SCRIPT, "--env", envPath, "--out", outDir],
      {
        cwd: REPO_ROOT,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: root,
          MERGE_REVIEW_TEMPLATE_COMMAND: "agy --dangerously-skip-permissions --model gemini-4-carbon-high --effort high",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    assert.equal(run2.exitCode, 0);
    assert.equal(fs.readdirSync(outDir).filter(f => f.includes(".bak.")).length, 0);

    // 三次安装修改 MERGE_REVIEW_TEMPLATE_COMMAND：仅备份有变更的 merge-reviewer.md
    const run3 = Bun.spawnSync(
      [process.execPath, "--no-env-file", INSTALL_SCRIPT, "--env", envPath, "--out", outDir],
      {
        cwd: REPO_ROOT,
        env: { PATH: process.env.PATH ?? "", HOME: root },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    assert.equal(run3.exitCode, 0);
    assert.match(
      fs.readFileSync(path.join(outDir, "merge-reviewer.md"), "utf8"),
      /^command: claude --dangerously-skip-permissions --model claude-fable-5-2 --effort high$/m,
    );
    const baks = fs.readdirSync(outDir).filter(f => f.includes(".bak."));
    assert.equal(baks.length, 1);
    assert.ok(baks[0].startsWith("merge-reviewer.md.bak."));
  });
});
