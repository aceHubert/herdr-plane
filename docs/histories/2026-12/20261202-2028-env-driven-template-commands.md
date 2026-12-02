## [2026-12-02 20:28] | Task: 将 Herdr 模板 command 提升至环境变量配置

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon (High)
- **Runtime**：macOS / Bun
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 把 `templates` 中的 `command` 提到环境变量中去，这样使用者修改就不会改变 git changes；采用 `DEFAULT_TEMPLATE_COMMAND` 与 `*_TEMPLATE` 对应的命名格式，模板本身不写默认命令、安装时未配置则报错，推荐示例写入 `.env.example`（执行用 `codex` `gpt-6.2-sol`，review 用 `codex` `gpt-6.2-astra`，mr-reviewer 用 `claude` `claude-fable-5-2`），并把本机现有配置写入 `.env`。

### Changes Overview

- **Scope**：模板渲染与安装脚本（`src/herdr-templates.ts`、`scripts/install-herdr-templates.ts`、`install.sh`、`package.json`）、配置与示例（`src/config.ts`、`.env.example`）、角色模板与文档（`templates/herdr/*.md`、`templates/README.md`、`README.md`）及单元测试（`tests/herdr-templates.test.ts`、`tests/config.test.ts`）。
- **Key Actions**：
  - 新增 `src/herdr-templates.ts`：实现 `*_TEMPLATE` 到 `*_TEMPLATE_COMMAND` 的映射解析、必填与非法值（空/换行/占位符原样）强校验，以及仅替换 YAML frontmatter `command:` 行的精确渲染函数（不触碰正文）。
  - 新增 `scripts/install-herdr-templates.ts`：配合 `bun --no-env-file` 严格按 `进程环境变量 > .env.local > .env` 加载配置，缺失任意 `*_TEMPLATE_COMMAND` 时一次性列出并报错中止，校验全通过后原子写入 `~/.config/herdr-core/templates/`（内容变化且非 `FORCE=1` 时自动备份）。
  - 将 4 份 `templates/herdr/*.md` 的 `command:` 改为 `{{DEFAULT_TEMPLATE_COMMAND}}` / `{{APP_TEMPLATE_COMMAND}}` / `{{REVIEW_TEMPLATE_COMMAND}}` / `{{MERGE_REVIEW_TEMPLATE_COMMAND}}` 占位符；在 `.env.example` 补充推荐示例，并在本地 `.env` 写入本机现行配置。
  - 更新 `install.sh`（移除旧 `backup_install` 死函数并改调安装脚本）、`package.json`（新增 `bun run templates` 并将安装脚本纳入 `bun run check`）、`src/config.ts`、`templates/README.md`、`README.md`。
  - 新增 `tests/herdr-templates.test.ts` 并补充 `tests/config.test.ts`；`bun run check`、`bunx tsc --noEmit`、`bun run test`（140 pass / 0 fail，35 files）全绿；执行 `bun run install-local` 核验 4 份安装产物 `command:` 准确生效。

### Design Intent (Why)

将模型/CLI 命令与仓库内受 Git 跟踪的提示词模板彻底解耦，避免用户切换本地模型时污染 `git status`；模板不硬编码默认命令并在安装期强制校验，保证未配置时快速显式失败而非静默使用错误模型；通过 `bun --no-env-file` 避免 Bun 自动加载 `cwd/.env` 干扰 `--env` 指定文件与 `.env.local` 优先级。

### Change Stats

- **Files changed**：14
- **Insertions**：437
- **Deletions**：41

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/herdr-templates.ts` | 95 | 0 |
| `scripts/install-herdr-templates.ts` | 114 | 0 |
| `tests/herdr-templates.test.ts` | 176 | 0 |
| `src/config.ts` | 5 | 0 |
| `install.sh` | 6 | 18 |
| `package.json` | 2 | 1 |
| `.env.example` | 9 | 4 |
| `templates/herdr/plane-worker.md` | 1 | 1 |
| `templates/herdr/app-worker.md` | 1 | 1 |
| `templates/herdr/review-worker.md` | 1 | 1 |
| `templates/herdr/merge-reviewer.md` | 1 | 1 |
| `templates/README.md` | 10 | 3 |
| `README.md` | 12 | 11 |
| `tests/config.test.ts` | 4 | 0 |

### Files Modified

- `src/herdr-templates.ts` — 模板命令环境变量映射、强校验与 frontmatter 精确渲染模块
- `scripts/install-herdr-templates.ts` — Herdr 模板渲染安装 CLI（缺失配置直接报错中止）
- `src/config.ts` — 导出 4 个 `*_TEMPLATE_COMMAND` 配置常量
- `install.sh` — 改由 `bun --no-env-file scripts/install-herdr-templates.ts` 渲染安装模板，清理旧 `backup_install`
- `package.json` — 新增 `templates` 快捷脚本并将安装脚本纳入 `check` 构建校验
- `.env.example` — 写入 4 项 `*_TEMPLATE_COMMAND` 推荐示例（`gpt-6.2-sol` / `gpt-6.2-astra` / `claude-fable-5-2`）
- `templates/herdr/plane-worker.md`、`app-worker.md`、`review-worker.md`、`merge-reviewer.md` — `command:` 改为环境变量占位符
- `templates/README.md`、`README.md` — 更新通过 `.env` 与 `bun run templates` 切换模型命令的说明
- `tests/herdr-templates.test.ts`、`tests/config.test.ts` — 新增模板渲染/强校验/优先级/备份单测并补充配置导出
