import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  COMMAND_ENV_KEYS,
  TOOLS_USE_PROMPT_ENV_KEY,
  readTemplateCommand,
  renderHerdrTemplate,
  resolveRequiredCommand,
  resolveTemplateCommand,
  resolveToolsUsePrompt,
} from "../src/herdr-templates.ts";
import { withTempDir } from "./_helpers.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install-herdr-templates.ts");
const TEMPLATES_DIR = path.join(REPO_ROOT, "templates", "herdr");

const ORCHESTRATOR_CMD = "codex --no-daemon -m gpt-6.2-sol";
const WORKER_CMD = "agy --model test-worker";
const MERGE_CMD = "claude --dangerously-skip-permissions --model claude-fable-5-2 --effort high";
const ALL_COMMANDS: Record<string, string> = {
  ORCHESTRATOR_COMMAND: ORCHESTRATOR_CMD,
  WORKER_COMMAND: WORKER_CMD,
  MERGE_REVIEWER_COMMAND: MERGE_CMD,
};
const BUILTINS: Record<string, [string, string]> = {
  "plane-orchestrator.md": ["ORCHESTRATOR_COMMAND", ORCHESTRATOR_CMD],
  "plane-default-worker.md": ["WORKER_COMMAND", WORKER_CMD],
  "plane-app-worker.md": ["WORKER_COMMAND", WORKER_CMD],
  "plane-merge-reviewer.md": ["MERGE_REVIEWER_COMMAND", MERGE_CMD],
};

type MaybeError = { ok: true } | { ok: false; error: string };

/** 断言解析失败并返回错误信息。 */
function errorOf(result: MaybeError): string {
  if (result.ok) throw new Error("预期解析失败，实际成功");
  return result.error;
}

/** 构造一份最小 Herdr 模板。 */
function tpl(command: string, body = "正文说明"): string {
  return ["---", "name: custom", `command: ${command}`, "---", body, ""].join("\n");
}

test("herdr-templates：内置模板按 command 占位符取各自的启动命令变量，两个 Worker 共用执行命令", () => {
  assert.deepEqual(COMMAND_ENV_KEYS, ["ORCHESTRATOR_COMMAND", "WORKER_COMMAND", "MERGE_REVIEWER_COMMAND"]);
  for (const [file, [envKey, command]] of Object.entries(BUILTINS)) {
    const resolved = resolveTemplateCommand(fs.readFileSync(path.join(TEMPLATES_DIR, file), "utf8"), ALL_COMMANDS);
    assert.ok(resolved.ok, `${file}: ${resolved.ok ? "" : resolved.error}`);
    assert.deepEqual(resolved.envKeys, [envKey], file);
    assert.equal(resolved.command, command, file);
  }
});

test("herdr-templates：三个变量对每份模板都可用，自定义模板任选其一；字面 command 原样使用", () => {
  for (const envKey of COMMAND_ENV_KEYS) {
    const picked = resolveTemplateCommand(tpl(`{{${envKey}}}`), ALL_COMMANDS);
    assert.ok(picked.ok);
    assert.deepEqual(picked.envKeys, [envKey]);
    assert.equal(picked.command, ALL_COMMANDS[envKey]);
  }

  // 占位符可以和其他参数组合
  const combined = resolveTemplateCommand(tpl("env FOO=1 {{ORCHESTRATOR_COMMAND}} --verbose"), ALL_COMMANDS);
  assert.ok(combined.ok);
  assert.deepEqual(combined.envKeys, ["ORCHESTRATOR_COMMAND"]);
  assert.equal(combined.command, "env FOO=1 codex --no-daemon -m gpt-6.2-sol --verbose");

  // 不写占位符的 command 原样使用，不依赖任何变量
  assert.deepEqual(resolveTemplateCommand(tpl("agy --yolo"), {}), { ok: true, envKeys: [], command: "agy --yolo" });

  // 三个变量之外的占位符（含旧键名）不支持
  assert.match(
    errorOf(resolveTemplateCommand(tpl("{{REVIEW_WORKER_COMMAND}}"), ALL_COMMANDS)),
    /不支持的变量 \{\{REVIEW_WORKER_COMMAND\}\}.*MERGE_REVIEWER_COMMAND/s,
  );
  assert.match(errorOf(resolveTemplateCommand(tpl("{{NOT_A_COMMAND}}"), ALL_COMMANDS)), /不支持的变量/);

  // 缺少 frontmatter / command 字段，或替换后为空
  assert.match(errorOf(resolveTemplateCommand("没有 frontmatter 的正文", ALL_COMMANDS)), /frontmatter/);
  assert.match(errorOf(resolveTemplateCommand("---\nname: x\n---\n正文", ALL_COMMANDS)), /command 字段/);
  assert.deepEqual(errorOf(resolveTemplateCommand(tpl("   "), ALL_COMMANDS)), "command 不能为空");

  // frontmatter 没有 command 时，不会误取正文里以 command: 开头的行
  assert.equal(readTemplateCommand("---\nname: x\n---\ncommand: in-body\n"), null);
});

test("herdr-templates：启动命令变量缺失、占位符原样、换行均拒绝，报错指明变量名", () => {
  assert.deepEqual(resolveRequiredCommand("WORKER_COMMAND", {}), {
    ok: false,
    envKey: "WORKER_COMMAND",
    reason: "missing",
    error: "未配置 WORKER_COMMAND",
  });
  assert.equal(
    errorOf(resolveRequiredCommand("WORKER_COMMAND", { WORKER_COMMAND: "{{ORCHESTRATOR_COMMAND}}" })),
    "WORKER_COMMAND 不能保持占位符原样（{{ORCHESTRATOR_COMMAND}}）",
  );
  assert.match(
    errorOf(resolveRequiredCommand("ORCHESTRATOR_COMMAND", { ORCHESTRATOR_COMMAND: "agy\nrm -rf /" })),
    /ORCHESTRATOR_COMMAND 不能包含换行符/,
  );
  assert.deepEqual(resolveRequiredCommand("MERGE_REVIEWER_COMMAND", { MERGE_REVIEWER_COMMAND: `  ${MERGE_CMD}  ` }), {
    ok: true,
    envKey: "MERGE_REVIEWER_COMMAND",
    command: MERGE_CMD,
  });

  // 模板引用的变量缺失时，错误带上所指变量
  assert.equal(errorOf(resolveTemplateCommand(tpl("{{WORKER_COMMAND}}"), {})), "未配置 WORKER_COMMAND");
});

test("herdr-templates：仅替换 frontmatter 的 command，正文示例原样保留", () => {
  const src = [
    "---",
    "name: plane-orchestrator",
    "description: test",
    "command: {{ORCHESTRATOR_COMMAND}}",
    "---",
    "正文说明：",
    "```yaml",
    "command: {{ORCHESTRATOR_COMMAND}}",
    "```",
    "",
  ].join("\n");
  const rendered = renderHerdrTemplate(src, 'codex --no-daemon -m gpt-6.2-sol -c model_reasoning_effort="high"');
  assert.equal(rendered.command, 'codex --no-daemon -m gpt-6.2-sol -c model_reasoning_effort="high"');
  assert.ok(rendered.content.includes('command: codex --no-daemon -m gpt-6.2-sol -c model_reasoning_effort="high"'));
  assert.ok(rendered.content.includes("command: {{ORCHESTRATOR_COMMAND}}"));
  assert.equal(readTemplateCommand(rendered.content), 'codex --no-daemon -m gpt-6.2-sol -c model_reasoning_effort="high"');
  assert.throws(() => renderHerdrTemplate(src, "   "), /不能为空/);
});

test("herdr-templates：正文独占一行的 {{TOOLS_USE_PROMPT}} 换成配置的说明，未配置时整行剔除", () => {
  const prompt = "## TOOLS-USE-PROMPT：本机的工具调用\n\n- 优先用 `apifox` CLI；替换专用的特殊字符 $& \\1 原样保留。";
  assert.equal(TOOLS_USE_PROMPT_ENV_KEY, "TOOLS_USE_PROMPT");
  // 默认为空：未配置、留空、只有空白都算没配置
  assert.equal(resolveToolsUsePrompt({}), "");
  assert.equal(resolveToolsUsePrompt({ TOOLS_USE_PROMPT: "  \n " }), "");
  assert.equal(resolveToolsUsePrompt({ TOOLS_USE_PROMPT: `  ${prompt}\n` }), prompt);

  const fm = ["---", "name: plane-default-worker", "command: {{WORKER_COMMAND}}", "---"];
  const head = ["---", "name: plane-default-worker", `command: ${WORKER_CMD}`, "---"];
  const tail = ["## 一、正文", "行内出现的 {{TOOLS_USE_PROMPT}} 不动。", ""];
  const src = [...fm, "开场说明。", "", "{{TOOLS_USE_PROMPT}}", "", ...tail].join("\n");

  // 配置了：占位行换成说明内容，前后各留一个空行
  assert.equal(
    renderHerdrTemplate(src, WORKER_CMD, prompt).content,
    [...head, "开场说明。", "", prompt, "", ...tail].join("\n"),
  );

  // 未配置：占位行连同多出的空行一起剔除，与没写过占位符的模板逐字相同
  const untouched = [...head, "开场说明。", "", ...tail].join("\n");
  for (const empty of [undefined, "", "   \n"]) {
    assert.equal(renderHerdrTemplate(src, WORKER_CMD, empty).content, untouched);
  }

  // 占位符在文件末尾且没有换行时同样成立
  const atEnd = [...fm, "开场说明。", "", "{{TOOLS_USE_PROMPT}}"].join("\n");
  assert.equal(renderHerdrTemplate(atEnd, WORKER_CMD).content, [...head, "开场说明。", "", ""].join("\n"));
  assert.equal(
    renderHerdrTemplate(atEnd, WORKER_CMD, prompt).content,
    [...head, "开场说明。", "", prompt, "", ""].join("\n"),
  );

  // 四份内置模板各有一处占位符，且都独占一行
  for (const file of Object.keys(BUILTINS)) {
    const body = fs.readFileSync(path.join(TEMPLATES_DIR, file), "utf8");
    assert.equal((body.match(/\{\{TOOLS_USE_PROMPT\}\}/g) ?? []).length, 1, file);
    assert.match(body, /\n\n\{\{TOOLS_USE_PROMPT\}\}\n\n\S/, file);
  }
});

function runInstall(root: string, outDir: string, extraEnv: Record<string, string> = {}) {
  const srcDir = path.join(root, "src");
  // 只复制四份内置模板，隔离本机可能已经存在的 local/ 目录。
  if (!fs.existsSync(srcDir)) {
    fs.mkdirSync(srcDir);
    for (const file of Object.keys(BUILTINS)) fs.copyFileSync(path.join(TEMPLATES_DIR, file), path.join(srcDir, file));
  }
  const args = [process.execPath, "--no-env-file", INSTALL_SCRIPT, "--env", path.join(root, ".env"), "--out", outDir, "--src", srcDir];
  return Bun.spawnSync(args, {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH ?? "", HOME: root, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("install-herdr-templates：模板引用的启动命令缺失时报错中止且不写入半成品", () => {
  withTempDir("herdr-tpl-missing-", (root) => {
    const outDir = path.join(root, "out");

    // 只配了执行命令，主控与合并审核两份模板各报一条
    fs.writeFileSync(path.join(root, ".env"), `WORKER_COMMAND='${WORKER_CMD}'\n`);
    const partial = runInstall(root, outDir);
    const stderr = new TextDecoder().decode(partial.stderr);
    assert.equal(partial.exitCode, 1);
    assert.match(stderr, /plane-orchestrator\.md：未配置 ORCHESTRATOR_COMMAND/);
    assert.match(stderr, /plane-merge-reviewer\.md：未配置 MERGE_REVIEWER_COMMAND/);
    assert.doesNotMatch(stderr, /plane-default-worker\.md：|plane-app-worker\.md：/);
    assert.equal(fs.existsSync(outDir), false);

    // 仍只用旧键名的 .env 不生效，两个 Worker 都缺失同一个执行命令变量
    fs.writeFileSync(path.join(root, ".env"), "EXECUTION_WORKER_COMMAND='codex'\nREVIEW_WORKER_COMMAND='codex'\n");
    const none = runInstall(root, outDir);
    const noneErr = new TextDecoder().decode(none.stderr);
    assert.equal(none.exitCode, 1);
    assert.match(noneErr, /plane-default-worker\.md：未配置 WORKER_COMMAND/);
    assert.match(noneErr, /plane-app-worker\.md：未配置 WORKER_COMMAND/);
    assert.match(noneErr, /补齐对应启动命令（ORCHESTRATOR_COMMAND \/ WORKER_COMMAND \/ MERGE_REVIEWER_COMMAND/);
    assert.equal(fs.existsSync(outDir), false);
  });
});

test("install-herdr-templates：按 进程环境变量 > .env.local > .env 渲染安装，内容变化时自动备份", () => {
  withTempDir("herdr-tpl-ok-", (root) => {
    const outDir = path.join(root, "out");

    fs.writeFileSync(
      path.join(root, ".env"),
      [
        `ORCHESTRATOR_COMMAND='${ORCHESTRATOR_CMD}'`,
        `WORKER_COMMAND='${WORKER_CMD}'`,
        `MERGE_REVIEWER_COMMAND='${MERGE_CMD}'`,
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(root, ".env.local"),
      "WORKER_COMMAND='agy --model local-worker'\n",
    );

    // 首次安装：进程环境变量覆盖 MERGE_REVIEWER_COMMAND
    const procMerge = "agy --dangerously-skip-permissions --model gemini-4-carbon-high --effort high";
    const run1 = runInstall(root, outDir, { MERGE_REVIEWER_COMMAND: procMerge });
    assert.equal(run1.exitCode, 0, new TextDecoder().decode(run1.stderr));
    const read = (name: string) => fs.readFileSync(path.join(outDir, name), "utf8");
    assert.equal(readTemplateCommand(read("plane-orchestrator.md")), ORCHESTRATOR_CMD);
    assert.equal(readTemplateCommand(read("plane-default-worker.md")), "agy --model local-worker");
    assert.equal(readTemplateCommand(read("plane-app-worker.md")), "agy --model local-worker");
    assert.equal(readTemplateCommand(read("plane-merge-reviewer.md")), procMerge);

    // 二次安装且内容未变：不产生多余 .bak
    const run2 = runInstall(root, outDir, { MERGE_REVIEWER_COMMAND: procMerge });
    assert.equal(run2.exitCode, 0);
    assert.equal(fs.readdirSync(outDir).filter(f => f.includes(".bak.")).length, 0);

    // 三次安装修改 MERGE_REVIEWER_COMMAND：仅备份有变更的 plane-merge-reviewer.md
    const run3 = runInstall(root, outDir);
    assert.equal(run3.exitCode, 0);
    assert.equal(readTemplateCommand(read("plane-merge-reviewer.md")), MERGE_CMD);
    const baks = fs.readdirSync(outDir).filter(f => f.includes(".bak."));
    assert.equal(baks.length, 1);
    assert.ok(baks[0].startsWith("plane-merge-reviewer.md.bak."));
  });
});

test("install-herdr-templates：只安装根目录和 local/ 直属模板，自建模板可选启动命令或写字面命令", () => {
  withTempDir("herdr-tpl-custom-", (root) => {
    const srcDir = path.join(root, "src");
    const outDir = path.join(root, "out");
    const local = path.join(srcDir, "local");
    fs.mkdirSync(path.join(local, "nested"), { recursive: true });
    fs.mkdirSync(path.join(srcDir, "examples"));
    fs.writeFileSync(path.join(local, "nested", "ignored.md"), "不递归安装");
    fs.writeFileSync(path.join(srcDir, "examples", "ignored.md"), "不安装其他目录");
    fs.writeFileSync(path.join(local, "ignored.txt"), "只安装 Markdown");
    fs.writeFileSync(
      path.join(local, "custom-dev.md"),
      tpl("{{ORCHESTRATOR_COMMAND}}", "自定义开发模板，借用了主控的命令"),
    );
    fs.writeFileSync(path.join(srcDir, "literal.md"), tpl("gemini --yolo", "字面命令的自定义模板"));
    fs.writeFileSync(path.join(root, ".env"), Object.entries(ALL_COMMANDS).map(([k, v]) => `${k}='${v}'`).join("\n") + "\n");

    const run = runInstall(root, outDir);
    const stdout = new TextDecoder().decode(run.stdout);
    assert.equal(run.exitCode, 0, new TextDecoder().decode(run.stderr));
    assert.deepEqual(fs.readdirSync(outDir).sort(), ["custom-dev.md", "literal.md"]);
    assert.equal(readTemplateCommand(fs.readFileSync(path.join(outDir, "custom-dev.md"), "utf8")), ORCHESTRATOR_CMD);
    assert.match(fs.readFileSync(path.join(outDir, "literal.md"), "utf8"), /^command: gemini --yolo$/m);
    assert.match(stdout, /custom-dev\.md（ORCHESTRATOR_COMMAND: /);
    assert.match(stdout, /literal\.md（模板内置: gemini --yolo）/);

    // 引用不支持的占位符：报错中止，不留半成品
    const badOut = path.join(root, "bad-out");
    fs.writeFileSync(path.join(local, "bad.md"), tpl("{{EXECUTION_WORKER_COMMAND}}"));
    const bad = runInstall(root, badOut);
    assert.equal(bad.exitCode, 1);
    assert.match(new TextDecoder().decode(bad.stderr), /bad\.md：command 引用了不支持的变量 \{\{EXECUTION_WORKER_COMMAND\}\}/);
    assert.equal(fs.existsSync(badOut), false);
  });
});

test("install-herdr-templates：自建模板和内置模板重名时中止，避免静默覆盖", () => {
  withTempDir("herdr-tpl-duplicate-", (root) => {
    const src = path.join(root, "src");
    const out = path.join(root, "out");
    fs.mkdirSync(path.join(src, "local"), { recursive: true });
    fs.writeFileSync(path.join(src, "same.md"), tpl("codex --no-daemon"));
    fs.writeFileSync(path.join(src, "local", "same.md"), tpl("agy"));
    const duplicate = runInstall(root, out);
    assert.equal(duplicate.exitCode, 1);
    assert.match(duplicate.stderr.toString(), /local\/same\.md 与内置模板同名/);
    assert.equal(fs.existsSync(out), false);
  });
});

test("install-herdr-templates：TOOLS_USE_PROMPT 写入各模板正文，未配置时安装结果不留占位符", () => {
  withTempDir("herdr-tpl-tools-", (root) => {
    const outDir = path.join(root, "out");
    const writeEnv = (toolsPrompt: string) =>
      fs.writeFileSync(path.join(root, ".env"), [...Object.entries(ALL_COMMANDS).map(([k, v]) => `${k}='${v}'`), toolsPrompt, ""].join("\n"));

    // 未配置（默认为空）：四份模板都不含占位符，也没有留下多余的空行
    writeEnv("");
    const none = runInstall(root, outDir);
    assert.equal(none.exitCode, 0, new TextDecoder().decode(none.stderr));
    for (const file of fs.readdirSync(outDir)) {
      const body = fs.readFileSync(path.join(outDir, file), "utf8");
      assert.equal(body.includes("{{TOOLS_USE_PROMPT}}"), false, file);
      assert.equal(/\n\n\n/.test(body), false, file);
    }

    // 配置后重新安装：换行按 \n 展开，四份模板都在正文中写入说明
    writeEnv('TOOLS_USE_PROMPT="## TOOLS-USE-PROMPT：本机的工具调用\\n\\n- 优先用 `apifox` CLI。"');
    const set = runInstall(root, outDir);
    assert.equal(set.exitCode, 0, new TextDecoder().decode(set.stderr));
    for (const file of fs.readdirSync(outDir).filter(f => f.endsWith(".md"))) {
      const body = fs.readFileSync(path.join(outDir, file), "utf8");
      assert.match(body, /\n\n## TOOLS-USE-PROMPT：本机的工具调用\n\n- 优先用 `apifox` CLI。\n\n\S/, file);
    }
  });
});
