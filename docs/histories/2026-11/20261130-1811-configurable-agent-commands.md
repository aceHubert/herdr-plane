## [2026-11-30 18:11] | Task: 通用化 Agent 工具提示与启动配置

### 执行上下文

- **Agent**：Codex
- **模型**：GPT-6
- **运行环境**：macOS、Bun、herdr-core
- **Git 作者**：hubert <hubert@lejian.com>
- **分支**：`main`

### 用户诉求

> 直接描述 Plane 和 GitLab 业务动作，例如获取指定的 Plane Work Item。模板保留默认启动命令，使用者可在安装前修改，例如用 Codex 开发、Claude 验收。

### 变更摘要

- 移除角色模板和调度提示中的 MCP Router、客户端本地路径、工具名、调用参数和工具选择说明，直接写出工单读取、状态更新及 MR 操作。
- 保留三个角色模板的默认 `command`，明确安装器复制仓库模板以及重装备份规则。补充按角色组合 Codex 与 Claude 的部署例子。
- 删除 README 中单独验证 Agent 工单和 MR 操作能力的说明，联调清单直接检查终端启动和 MR 绑定等结果。
- `bun run check`、`bash -n install.sh` 和差异空白检查通过。隔离目录验证默认安装、修改三个角色命令后的重装和旧模板备份。

### 设计意图

提示词直接说明要对哪条工单或 MR 执行什么操作。Herdr 按模板名启动独立角色，部署者通过修改模板头部指定所选客户端及启动参数。

### 变更统计

- **文件数**：7
- **新增行数**：31
- **删除行数**：66

| 文件 | 新增 | 删除 |
| --- | ---: | ---: |
| `README.md` | 15 | 41 |
| `install.sh` | 3 | 3 |
| `package.json` | 1 | 1 |
| `src/orchestrator.ts` | 4 | 6 |
| `templates/plane-worker.md` | 4 | 12 |
| `templates/app-worker.md` | 3 | 2 |
| `templates/review-worker.md` | 1 | 1 |

### 修改文件

- `README.md`、`install.sh`、`package.json` — 更新安装和角色配置说明。
- `src/orchestrator.ts` — 简化首次派发和 MR 评论返修的工具提示。
- `templates/plane-worker.md`、`templates/app-worker.md`、`templates/review-worker.md` — 直接描述各角色的业务动作。
