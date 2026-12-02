## [2026-12-02 16:40] | Task: 新增 Agent 执行受限/停摆一次性提醒（blocked 事件）

### Execution Context

- **Agent ID**：Antigravity CLI
- **Base Model**：Gemini 4 Neon (High)
- **Runtime**：macOS
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> Agent 执行需要人工介入时会一直占着槽位直到超时，希望在轮询中检查到没有任何 Agent 处于 `working` 且 MR 尚未创建（或返修未完成）时发一次提醒，且不能重复发送；先写文档再实施。

### Changes Overview

- **Scope**：通知配置与模板（`src/config.ts`、`src/mr-notify.ts`、`templates/notify/blocked.md`）、Herdr 会话树（`src/hc.ts`）、调度循环（`src/orchestrator.ts`）、文档与单测
- **Key Actions**：
  - 先编写执行计划 `docs/exec-plans/active/agent-stall-notification.md`（完成后移至 `completed/`），并更新 `docs/notify.md` 与 `.env.example`。
  - 新增默认开启的 `blocked` 通知事件与内置模板 `templates/notify/blocked.md`，新增配置 `STALL_NOTIFY_DELAY_SEC`（默认 `30` 秒）；模板仅含工单、终端地址/名称、原因与 `hc attach`/`hc read` 命令，不附带屏幕或日志原文。
  - `SessionTreeNode` 透传 `HcTerminal.turn`，用于构造防重去重键；`src/mr-notify.ts` 新增 `hasNotified` 与 `terminal.id`、`terminal.name`、`blocked.reason`、`hasMr` 上下文渲染。
  - 在 `reconcileWorkingBindings` 中实现统一停摆检测：任务未结束且整棵会话树无存活终端处于 `working`（同时排除仅含 `status === null` 的无状态子进程，防抖满 `STALL_NOTIFY_DELAY_SEC`；新工单 `state.phase === "needs_human"` 立即触发）；新工单提醒前先查一次 GitLab MR（已建则直接按正常交付收口转 `mr_open`，未建才发一次 `blocked` 提醒）；同一次停摆写入 `notifications` 表与内存键双重防重，不重复发通知也不重复打 GitLab API。
  - 在 `reconcileAndDispatchMrOpen` 中，当空闲主会话处于 `blocked`/`error` 且有就绪 MR 评论等待派发时，同样按防抖与去重发一次 `blocked` 提醒。
  - 更新 `tests/mr-notify.test.ts` 并新增 `tests/orchestrator.test.ts` 停摆/MR 核对/去重/复发/`mr_open` 阻塞全路径单测；`bun run check` 与 `bun run test`（117 pass, 0 fail）全部通过。

### Design Intent (Why)

系统以“新工单 MR 已创建”或“MR 返修进入 `completed`/`needs_human`”作为任务结束标志，不以 `hc` 的 `idle`/`done` 判定结束。将停摆提醒收束为统一规则「任务未结束 + 整棵会话树无 `working`（加防抖与 `null` 保护）」，一份逻辑即可覆盖 `blocked`/`error`、静默挂起、主/子 Agent 互等死锁及新工单 `phase=needs_human`；发提醒前先核实一次 MR 可防止 Agent 建完 MR 漏写 `state.delivery` 导致的误报；基于 `working_started_at` + 活节点 `turn` 落库去重，既保证同一次卡住绝不重复发送，又能在人工 `hc attach` 推进到新轮次后再次卡住时重新提醒。

### Change Stats

- **Files changed**：10
- **Insertions**：596
- **Deletions**：36

| File | +Added | -Removed |
| --- | ---: | ---: |
| `.env.example` | 4 | 2 |
| `docs/exec-plans/completed/agent-stall-notification.md` | 63 | 0 |
| `docs/notify.md` | 5 | 1 |
| `src/config.ts` | 3 | 2 |
| `src/hc.ts` | 2 | 0 |
| `src/mr-notify.ts` | 26 | 3 |
| `src/orchestrator.ts` | 209 | 26 |
| `templates/notify/blocked.md` | 9 | 0 |
| `tests/mr-notify.test.ts` | 5 | 2 |
| `tests/orchestrator.test.ts` | 270 | 0 |

### Files Modified

- `.env.example` — 补充 `STALL_NOTIFY_DELAY_SEC` 与 `blocked` 默认通知事件注释
- `docs/exec-plans/completed/agent-stall-notification.md` — 本次任务的执行计划与验收归档
- `docs/notify.md` — 补充 `blocked` 事件、`STALL_NOTIFY_DELAY_SEC` 及新增模板变量/条件说明
- `src/config.ts` — 新增 `STALL_NOTIFY_DELAY_SEC` 并将 `blocked` 加入默认通知事件
- `src/hc.ts` — `SessionTreeNode` 透传 `turn` 字段
- `src/mr-notify.ts` — 注册 `blocked` 内置模板、扩展终端上下文字段并导出 `hasNotified`
- `src/orchestrator.ts` — 实现整棵会话树无 `working` 停摆检测、防抖、MR 二次核对及防重提醒
- `templates/notify/blocked.md` — 新增 `blocked` 通知内置模板
- `tests/mr-notify.test.ts` — 更新默认事件断言并校验 `blocked` 内置模板渲染
- `tests/orchestrator.test.ts` — 新增 `reconcileWorkingBindings` 与 `reconcileAndDispatchMrOpen` 停摆/MR 核对/去重单测
