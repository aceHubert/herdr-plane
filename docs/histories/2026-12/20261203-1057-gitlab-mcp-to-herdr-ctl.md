## [2026-12-03 10:57] | Task: GitLab MCP 改为 herdr-ctl 创建 MR

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6.2
- **Runtime**：Bun 1.4.5 / macOS arm64
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> GitLab MCP 是否可以用 herdr-ctl 替换，并在确认 GITLAB_TOKEN 有写权限后补充环境配置备注。
>
> 追加：分角色时 `mr create` 由开发角色使用 `GITLAB_TOKEN`，`GITLAB_MERGE_TOKEN` 只给审核角色；单角色时全部使用 `GITLAB_TOKEN`。

### Changes Overview

- **Scope**：GitLab MR 交付 CLI、worker 交付提示、环境配置和 MCP 示例。
- **Key Actions**：新增 `herdr-ctl mr create`，复用已有 GitLab REST API；worker 改为通过 CLI 创建 MR；移除 GitLab MCP 示例配置；按角色区分 Token：开发角色（`mr create`、交付核对、MR 对账、项目查询）使用 `GITLAB_TOKEN`，审核角色（`mr merge|request-changes|escalate` 及独立审核查询）使用 `GITLAB_MERGE_TOKEN` 并在未配置时回退 `GITLAB_TOKEN`；补充 Token 权限说明；新增 CLI 和 Token 角色测试。

### Design Intent (Why)

GitLab MCP 在当前运行链路中只为 worker 提供创建 MR 的外部工具。现有 `src/gitlab.ts` 已具备创建 MR 的 API 封装，因此将入口收敛到 `herdr-ctl`。MR 由开发 Agent 创建，属于开发角色动作，因此使用 `GITLAB_TOKEN`；`GITLAB_MERGE_TOKEN` 只服务独立审核账号的查询、评论和合并，避免开发 Agent 借用审核身份。单角色部署只配置 `GITLAB_TOKEN`，审核侧自动回退。Webhook 和调度对账仍作为绑定状态的来源，CLI 不直接写入 `work_bindings`。

### Change Stats

- **Files changed**：10（不含本记录）
- **Insertions**：239
- **Deletions**：32

| File | +Added | -Removed |
| --- | ---: | ---: |
| `.env.example` | 4 | 2 |
| `README.md` | 9 | 6 |
| `bin/herdr-ctl.ts` | 100 | 3 |
| `mcp/mcp-router-import.json.example` | 0 | 12 |
| `src/config.ts` | 2 | 2 |
| `src/gitlab.ts` | 1 | 1 |
| `src/orchestrator.ts` | 1 | 1 |
| `templates/herdr/plane-worker.md` | 5 | 4 |
| `tests/gitlab.test.ts` | 6 | 1 |
| `tests/mr-create-cli.test.ts` | 111 | 0 |

### Verification

- `bun run check` 通过；`bunx tsc --noEmit` 通过。
- 相关测试 19 项通过（`gitlab`、`mr-create-cli`、`auto-merge-gitlab`、`auto-merge-cli`、`config`），断言同时配置两个 Token 时开发侧 MR 请求全部携带 `GITLAB_TOKEN`，审核评论与合并携带 `GITLAB_MERGE_TOKEN`，未配置审核 Token 时回退 `GITLAB_TOKEN`。
- `bun run test`：142 pass / 0 fail，36 files。

### Files Modified

- `.env.example` — 说明开发/审核角色 Token 的用途和权限。
- `README.md` — 更新按角色区分的 GitLab PAT 和 MR 创建说明。
- `bin/herdr-ctl.ts` — 新增 `mr create`。
- `mcp/mcp-router-import.json.example` — 删除 GitLab MCP server 示例。
- `src/config.ts` — 更新 Token 用途注释。
- `src/gitlab.ts` — 注明审核角色 Token 的回退规则，开发侧 MR API 保持 `GITLAB_TOKEN`。
- `src/orchestrator.ts` — 更新开发 Agent 交付提示。
- `templates/herdr/plane-worker.md` — 更新 MR 创建步骤。
- `tests/gitlab.test.ts` — 断言开发侧 MR API 在配置审核 Token 时仍使用 `GITLAB_TOKEN`。
- `tests/mr-create-cli.test.ts` — 新增创建、冲突复用和开发 Token 测试。
