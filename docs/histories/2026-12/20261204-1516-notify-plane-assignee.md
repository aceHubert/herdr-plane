## [2026-12-04 15:16] | Task: 消息通知新增 Plane 工单负责人展示

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon
- **Runtime**：macOS（arm64）、Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 在全部消息提示模板中添加从 Plane 获取的工单负责人：有负责人时展示（优先 `display_name`，回退 `first_name + last_name` / `email`，多人用 `、` 拼接），无负责人时隐藏该行。

### Changes Overview

- **Scope**：Plane API 访问层 `src/plane.ts`、消息通知组装与发送 `src/mr-notify.ts`、全部 8 个通知模板 `templates/notify/*.md`、文档 `docs/notify.md`、单元测试（`tests/plane.test.ts`、`tests/mr-notify.test.ts`、`tests/orchestrator.test.ts`）。
- **Key Actions**：
  - `src/plane.ts`：
    - 为 `planeApi` 增加可选 `timeoutMs` 参数（默认 8000ms，负责人查询使用 3000ms）；
    - 新增 `formatPlaneMemberName()`（按 `display_name` → `first_name + last_name` → `email` 提取，兼容嵌套 `member` 对象）、`getPlaneMemberMap()`（按 workspace 缓存，404 自动回退项目成员接口）及 `getPlaneWorkItemAssignees()`（优先 `work-items/{id}/?expand=assignees`，404 回退 `issues/{id}/?expand=assignees`；若返回 UUID 数组则回退成员缓存映射并在未命中时刷新一次；查询失败静默降级返回空数组）。
  - `src/mr-notify.ts`：
    - `buildContext()` 新增模板变量 `work.assignee` 与条件标记 `hasAssignee`；
    - `notifyBinding()` 在后台异步发送前实时查询 Plane 最新负责人（`NotifierDeps.fetchAssignees` 支持单测注入），失败静默降级不阻断通知发送。
  - `templates/notify/*.md`（全部 8 个模板）与 `docs/notify.md`：在标题下方统一加入 `{{#hasAssignee}}负责人：{{work.assignee}}{{/hasAssignee}}`，并补充变量与条件说明。
  - 单元测试：在 `tests/plane.test.ts`、`tests/mr-notify.test.ts` 补齐负责人查询、缓存刷新、全部 8 模板显隐渲染与异常降级单测；在离线测试 `notifyDeps` 中注入 `fetchAssignees` 避免触发无效网络请求。
  - 验证结果：`bun run check` 通过，`./node_modules/.bin/tsc --noEmit -p tsconfig.json` 0 错误，`bun run test` 176 项（41 个测试文件，0 fail）全部通过。

### Design Intent (Why)

- 采用发通知时在后台异步实时查询 Plane 负责人，而非入队时落库：不改动 SQLite 表结构，历史绑定同样生效，且工单处理中途在 Plane 改派负责人也能及时反映到通知里。
- 优先使用 `?expand=assignees` 单次请求获取成员信息，仅在旧版实例未展开返回 UUID 时再查缓存的成员列表，减少额外 API 往返；3 秒超时 + 异常静默降级确保 Plane 波动绝不阻塞或丢弃通知。

### Change Stats

- **Files changed**：14（不含本记录）
- **Insertions**：318
- **Deletions**：14

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/plane.ts` | 115 | 2 |
| `src/mr-notify.ts` | 21 | 1 |
| `templates/notify/delivered.md` | 3 | 0 |
| `templates/notify/fix_done.md` | 3 | 0 |
| `templates/notify/fix_needs_human.md` | 3 | 0 |
| `templates/notify/failed.md` | 3 | 0 |
| `templates/notify/blocked.md` | 3 | 0 |
| `templates/notify/merged.md` | 3 | 0 |
| `templates/notify/closed.md` | 3 | 0 |
| `templates/notify/auto_merge_needs_human.md` | 3 | 0 |
| `docs/notify.md` | 2 | 0 |
| `tests/plane.test.ts` | 104 | 0 |
| `tests/mr-notify.test.ts` | 50 | 11 |
| `tests/orchestrator.test.ts` | 2 | 0 |

### Files Modified

- `src/plane.ts` — 新增 `formatPlaneMemberName`、`getPlaneMemberMap` 与 `getPlaneWorkItemAssignees`（支持 `expand=assignees`、404 回退、成员缓存刷新与异常降级）。
- `src/mr-notify.ts` — 新增 `work.assignee` / `hasAssignee` 上下文并在后台发送前异步拉取 Plane 负责人。
- `templates/notify/*.md`（8 个模板） — 统一新增条件展示块 `{{#hasAssignee}}负责人：{{work.assignee}}{{/hasAssignee}}`。
- `docs/notify.md` — 补充 `work.assignee` 变量与 `hasAssignee` 条件说明。
- `tests/plane.test.ts`、`tests/mr-notify.test.ts`、`tests/orchestrator.test.ts` — 新增负责人查询与全模板渲染单测，完善离线测试隔离。
