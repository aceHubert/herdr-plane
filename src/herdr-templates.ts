/**
 * Herdr 角色模板渲染：强制通过环境变量注入 YAML frontmatter 中的 command，
 * 让使用者在 .env / .env.local 调整模型与参数而不污染仓库内受 Git 跟踪的模板文件。
 * 启动命令按角色配置为 3 个变量，对每份模板都可用：模板在自己的 command 里用 {{变量名}} 声明取哪一个
 * （内置的 plane-worker / app-worker 取 EXECUTION_WORKER_COMMAND，review-worker 取 REVIEW_WORKER_COMMAND，
 * merge-reviewer 取 MERGE_REVIEWER_COMMAND），自定义模板可自行选择。
 */

/** 启动命令环境变量：执行（plane-worker 与 app-worker 共用）、本地验收、独立合并审核。 */
export const COMMAND_ENV_KEYS = ["EXECUTION_WORKER_COMMAND", "REVIEW_WORKER_COMMAND", "MERGE_REVIEWER_COMMAND"] as const;
export type CommandEnvKey = (typeof COMMAND_ENV_KEYS)[number];

export type ResolvedCommand =
  | { ok: true; envKey: CommandEnvKey; command: string }
  | { ok: false; envKey: CommandEnvKey; reason: "missing" | "invalid"; error: string };

/** 读取并强校验一个启动命令环境变量：缺失、留空、含换行符或保持占位符原样均视为无效。 */
export function resolveRequiredCommand(
  envKey: CommandEnvKey,
  env: Record<string, string | undefined>,
): ResolvedCommand {
  const command = (env[envKey] ?? "").trim();
  if (!command) {
    return { ok: false, envKey, reason: "missing", error: `未配置 ${envKey}` };
  }
  if (/[\r\n]/.test(command)) {
    return { ok: false, envKey, reason: "invalid", error: `${envKey} 不能包含换行符` };
  }
  if (/{{[^}]+}}/.test(command)) {
    return { ok: false, envKey, reason: "invalid", error: `${envKey} 不能保持占位符原样（${command}）` };
  }
  return { ok: true, envKey, command };
}

export type ResolvedTemplateCommand =
  | { ok: true; envKeys: CommandEnvKey[]; command: string }
  | { ok: false; error: string };

/** 读取模板 frontmatter 内的 command 值；没有 frontmatter 或 command 字段时返回 null。 */
export function readTemplateCommand(source: string): string | null {
  const fmBody = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  return fmBody?.match(/^command:[ \t]*(.*)$/m)?.[1] ?? null;
}

/**
 * 解析模板 frontmatter 的 command：把其中的 {{变量名}} 替换成环境变量里的启动命令。
 * 未写占位符的 command 原样使用；占位符不在 COMMAND_ENV_KEYS 之内，或所指变量缺失、非法时返回 ok: false。
 */
export function resolveTemplateCommand(
  source: string,
  env: Record<string, string | undefined>,
): ResolvedTemplateCommand {
  const rawCommand = readTemplateCommand(source);
  if (rawCommand === null) {
    return { ok: false, error: "缺少有效的 YAML frontmatter 或 command 字段" };
  }
  let failure: ResolvedTemplateCommand | null = null;
  const envKeys = new Set<CommandEnvKey>();
  const command = rawCommand.replace(/\{\{([^{}]+)\}\}/g, (placeholder, name: string) => {
    const envKey = name.trim() as CommandEnvKey;
    if (!(COMMAND_ENV_KEYS as readonly string[]).includes(envKey)) {
      failure ??= {
        ok: false,
        error: `command 引用了不支持的变量 ${placeholder}（可选：${COMMAND_ENV_KEYS.join(" / ")}）`,
      };
      return placeholder;
    }
    const resolved = resolveRequiredCommand(envKey, env);
    if (!resolved.ok) {
      failure ??= resolved;
      return placeholder;
    }
    envKeys.add(envKey);
    return resolved.command;
  }).trim();
  if (failure) return failure;
  if (!command) {
    return { ok: false, error: "command 不能为空" };
  }
  return { ok: true, envKeys: [...envKeys], command };
}

export type RenderedHerdrTemplate = {
  content: string;
  command: string;
};

/**
 * 渲染单份 Herdr 模板：仅替换开头 YAML frontmatter 内的 command 行，绝不触碰正文。
 * 必须传入非空且不含换行符的 command，避免把未配置的占位模板安装到本机。
 */
export function renderHerdrTemplate(
  source: string,
  command: string,
): RenderedHerdrTemplate {
  const fmMatch = source.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!fmMatch) {
    throw new Error("Herdr 模板缺少有效的 YAML frontmatter");
  }
  const [fullFm, openDelim, fmBody, closeDelim] = fmMatch;
  const cmdRe = /^command:[ \t]*(.*)$/m;
  if (!cmdRe.test(fmBody)) {
    throw new Error("Herdr 模板 frontmatter 缺少 command 字段");
  }

  const nextCommand = command.trim();
  if (!nextCommand) {
    throw new Error("模板 command 不能为空");
  }
  if (/[\r\n]/.test(nextCommand)) {
    throw new Error("模板 command 不能包含换行符");
  }

  const nextFmBody = fmBody.replace(cmdRe, () => `command: ${nextCommand}`);
  const rest = source.slice(fullFm.length);
  return {
    content: `${openDelim}${nextFmBody}${closeDelim}${rest}`,
    command: nextCommand,
  };
}
