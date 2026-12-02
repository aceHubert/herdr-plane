## [2026-12-02 16:18] | Task: 优化 review-worker 验收提示词与分级规范

### Execution Context

- **Agent ID**：Antigravity CLI
- **Base Model**：Gemini 4 Neon (High)
- **Runtime**：macOS
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 讨论 review-worker 是否应触发 Codex 原生 `/review`；确认保持 Agent 无关的通用提示词方案后，审查并优化 `templates/herdr/review-worker.md`，其中依赖安装规则不硬编码 `bun install` / `npm install`，改为按仓库锁文件判断。

### Changes Overview

- **Scope**：Herdr 验收 Agent 模板（`templates/herdr/review-worker.md`）
- **Key Actions**：
  - 补充首轮、复验轮（防止多轮目标漂移）与 MR 评论批次的执行要求，增加 `git status --porcelain` 工作区干净性校验。
  - 补充结合上下文审查 diff 的高信噪比检查清单（契约/调用方、边界与错误处理、并发/状态一致、资源清理与安全、测试真实性）。
  - 将依赖准备规则改为按仓库锁文件与项目规范选择包管理器并优先冻结锁文件安装，要求未引入新的 git 跟踪改动；补充受限环境验证边界如实汇报要求。
  - 明确 `[BLOCKING]` 与 `[INFO]` 的判定红线及可操作性要求，移除 `## META` 模板块内 HTML 注释并明确 `Reviewer` 填写展开后的实际终端 ID。
  - 验证通过：`bun run check` 与 `bun run test`（115 pass, 0 fail）。

### Design Intent (Why)

`review-worker.md` 是跨 Agent（Codex / Claude 等）通用的验收协议层，不应耦合特定 CLI 的 `/review` 命令；直接强化通用提示词中的审查维度、分级边界与防污染规则，可同时提升各模型验收质量并避免模板分裂。同时去掉具体包管理器示例、改为依据仓库锁文件判断，防止在非 Bun/npm 项目中误装依赖或污染锁文件。

### Change Stats

- **Files changed**：1
- **Insertions**：27
- **Deletions**：15

| File | +Added | -Removed |
| --- | ---: | ---: |
| `templates/herdr/review-worker.md` | 27 | 15 |

### Files Modified

- `templates/herdr/review-worker.md` — 补强跨 Agent 通用的代码审查维度、工作区干净性核对、按锁文件安装依赖、`[BLOCKING]`/`[INFO]` 分级边界及 `## META` 机读格式约束
