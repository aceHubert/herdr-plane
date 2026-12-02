/**
 * Herdr 角色模板渲染：强制通过环境变量（*_TEMPLATE_COMMAND）注入 YAML frontmatter 中的 command，
 * 让使用者在 .env / .env.local 调整模型与参数而不污染仓库内受 Git 跟踪的模板文件。
 */

const ROLE_PAIRS: ReadonlyArray<readonly [templateEnvKey: string, defaultTemplateName: string, commandEnvKey: string]> = [
  ["DEFAULT_TEMPLATE", "plane-worker", "DEFAULT_TEMPLATE_COMMAND"],
  ["APP_TEMPLATE", "app-worker", "APP_TEMPLATE_COMMAND"],
  ["REVIEW_TEMPLATE", "review-worker", "REVIEW_TEMPLATE_COMMAND"],
  ["MERGE_REVIEW_TEMPLATE", "merge-reviewer", "MERGE_REVIEW_TEMPLATE_COMMAND"],
];

export const TEMPLATE_COMMAND_ENV_MAP: Readonly<Record<string, string>> = Object.fromEntries(
  ROLE_PAIRS.map(([, name, cmdKey]) => [name, cmdKey]),
);

/** 根据模板名解析对应的 *_TEMPLATE_COMMAND 环境变量名（优先匹配自定义 *_TEMPLATE 值）。 */
export function resolveTemplateCommandEnvKey(
  templateName: string,
  env: Record<string, string | undefined>,
): string | null {
  const name = templateName.trim();
  if (!name) return null;
  for (const [tplKey, defaultName, cmdKey] of ROLE_PAIRS) {
    const configured = (env[tplKey] ?? "").trim() || defaultName;
    if (configured === name) return cmdKey;
  }
  return TEMPLATE_COMMAND_ENV_MAP[name] ?? null;
}

export type ResolvedTemplateCommand =
  | { ok: true; envKey: string; command: string }
  | { ok: false; envKey: string; reason: "missing" | "invalid"; error: string };

/**
 * 读取并强校验某模板对应的启动命令环境变量：
 * 未映射的自定义模板返回 null；已映射模板缺失或留空时返回 ok: false 以便安装脚本报错中止。
 */
export function resolveRequiredTemplateCommand(
  templateName: string,
  env: Record<string, string | undefined>,
): ResolvedTemplateCommand | null {
  const envKey = resolveTemplateCommandEnvKey(templateName, env);
  if (!envKey) return null;
  const command = (env[envKey] ?? "").trim();
  if (!command) {
    return { ok: false, envKey, reason: "missing", error: `未配置 ${envKey}（对应模板 ${templateName}.md）` };
  }
  if (/[\r\n]/.test(command)) {
    return { ok: false, envKey, reason: "invalid", error: `${envKey} 不能包含换行符` };
  }
  if (/^{{[^}]+}}$/.test(command)) {
    return { ok: false, envKey, reason: "invalid", error: `${envKey} 不能保持占位符原样（${command}）` };
  }
  return { ok: true, envKey, command };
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
