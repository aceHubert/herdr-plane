# Agent 执行受限/停摆提醒（`blocked` 通知事件）

## 目标

当工单仍在 `working`（新工单 MR 尚未创建，或 MR 评论返修尚未完成）且整棵 Herdr 会话树（主终端 + `review-worker` 子终端）上已没有任何 Agent 处于 `working` 状态时，通过现有多渠道通知系统发送一次 `blocked` 提醒（附卡住的终端 ID、原因及 `hc attach` / `hc read` 介入命令），避免人工未察觉而一直占用并发槽位直到 `MAX_WORKING_SECONDS` 超时。同一次停摆绝对不重复发送，且保留活终端供人工 `hc attach` 接管。

## 范围

- 包含：
  - 新增默认启用的通知事件 `blocked` 及其内置模板 `templates/notify/blocked.md`。
  - 新增防抖配置 `STALL_NOTIFY_DELAY_SEC`（默认 `30` 秒），用于过滤主/子 Agent 交接及短暂状态抖动。
  - 在 `SessionTreeNode` 透传 `HcTerminal.turn`，用于构造精确去重键。
  - 在 `reconcileWorkingBindings` 中检测“任务未结束 + 全会话树无 `working`”：对新工单先向 GitLab 核实 MR 是否已建（已建则直接按交付收口，未建才发提醒）；对 MR 返修直接发提醒；同一次停摆写入 `notifications` 表去重，不重复发通知也不重复请求 GitLab。
  - 在 `reconcileAndDispatchMrOpen` 中，当空闲主会话处于 `blocked` / `error` 且有就绪评论等待派发时，同样按防抖与去重发一次 `blocked` 提醒。
  - 更新 `docs/notify.md`、`.env.example` 与对应单元测试。
- 不包含：
  - 不在通知中附带终端屏幕原文或日志内容（沿用现有 `docs/notify.md` 安全规范）。
  - 不改变现有 `MAX_WORKING_SECONDS` 超时兜底与 `needs_human` 数据库语义，不自动终止被阻塞的活终端。
  - 不做周期性重复催促提醒（每次停摆仅提醒一次）。

## 背景

- 相关文档与代码：
  - `src/orchestrator.ts`（`reconcileWorkingBindings`、`reconcileAndDispatchMrOpen`）
  - `src/hc.ts`（`HcTerminal`、`SessionTreeNode`、`buildTreeFromRoot`）
  - `src/mr-notify.ts`（`BUILTIN_TEMPLATES`、`buildContext`、`notifyBinding`）
  - `src/config.ts`（`NOTIFY_EVENT_NAMES`、`NOTIFY_DEFAULT_EVENTS`）
  - `docs/notify.md`、`.env.example`、`templates/notify/`
- 已知约束：
  - 现有系统以“新工单 MR 已创建”或“MR 返修 `state.mr_fix.status` 为 `completed`/`needs_human`”判断任务结束，不会因 `hc` 状态变为 `idle`/`done`/`blocked`/`error` 而提前结束会话。
  - 普通 shell 子进程或未上报 OSC 7501 状态的程序 `status` 为 `null`；不可将其误判为已停摆。
  - `notifications` 表按 `(dedup_key, channel)` 唯一去重，`herdr-ctl retry` 会清理该绑定的通知记录。

## 风险

- **主/子 Agent 交接间隙误报**：主终端发送 `hc send` 后进入 `idle`/`done`，子终端启动或接手前可能有数秒空窗。缓解：要求已过 `BOOT_GRACE_SEC` 且全树无 `working` 持续满 `STALL_NOTIFY_DELAY_SEC`（默认 `30s`）才触发。
- **Agent 已建 MR 但忘写 `state.delivery` 导致误报**：若直接发提醒会误报“未建 MR”。缓解：新工单即将触发提醒前先调一次 `findDeliveredMr` 核实，确认已建 MR 则直接按正常交付收口；已检查并通知过的停摆键记入去重状态，避免每轮重复请求 GitLab API。
- **单次卡住刷屏或重启重发**：缓解：去重键基于 `working_started_at` 与活节点 `turn`（或 `state.phase === "needs_human"` 的原因）落库 `notifications` 表，同一轮停摆跨轮询、跨重启仅发一次；人工 `hc attach` 推动进入新 `turn` 后若再次卡住才可再次提醒。
- **默认通知事件变化影响既有配置单测**：缓解：同步更新 `tests/config.test.ts` 与 `tests/mr-notify.test.ts` 的默认事件断言。

## 里程碑

1. **文档先行**：完成本执行计划，并同步更新 `docs/notify.md` 与 `.env.example`（补充 `blocked` 事件、`STALL_NOTIFY_DELAY_SEC` 及模板变量说明）。
2. **配置与通知模板**：更新 `src/config.ts`、`src/hc.ts`、`templates/notify/blocked.md`、`src/mr-notify.ts`。
3. **调度器检测与防重**：在 `src/orchestrator.ts` 实现全树无 `working` 判定、防抖、MR 二次核对、去重键与通知触发（含 `mr_open` 有待发评论时的 `blocked`/`error` 提醒）。
4. **测试与验收**：补全单测，运行 `bun run check` 与 `bun run test` 全部通过，归档本计划并记录变更历史。

## 验证方式

- 命令：`bun run check` 三个入口均打包通过；`bun run test` 全量单测通过（0 fail）。
- 行为检查：
  - 仍有任一存活终端处于 `working`（如主终端 `idle`、reviewer `working`）时，不发 `blocked` 提醒。
  - 全会话树无 `working` 且未满 `STALL_NOTIFY_DELAY_SEC` 时不触发；满防抖后，若新工单 MR 已存在则直接转 `mr_open` 并发 `delivered`；若 MR 不存在则仅发 1 次 `blocked` 提醒，后续轮询不再重复发送也不再重复查 GitLab。
  - 终端进入 `blocked`/`error`、全员 `idle`/`done`、新工单 `state.phase === "needs_human"` 及 `mr_open` 有就绪评论且主终端 `blocked` 均能正确定位终端并发送提醒；人工推进到新 `turn` 后再次卡住可重新提醒。

## 进度记录

- [x] 2026-12-02 里程碑 1：编写执行计划并同步更新 `docs/notify.md` 与 `.env.example`。
- [x] 2026-12-02 里程碑 2：更新 `src/config.ts`、`src/hc.ts`、`templates/notify/blocked.md` 与 `src/mr-notify.ts`。
- [x] 2026-12-02 里程碑 3：在 `src/orchestrator.ts` 实现全树停摆检测、MR 二次核对与防重提醒。
- [x] 2026-12-02 里程碑 4：补充单元测试，`bun run check` 与 `bun run test`（117 pass, 0 fail）全部通过，归档计划并记录变更历史。

## 决策记录

- 2026-12-02：采用“任务未结束 + 整棵会话树无 `working`”作为统一停摆判定模型，取代按场景拆分的多套独立逻辑，可同时覆盖 `blocked`/`error`、静默挂起、主/子 Agent 互等死锁及新工单 `phase=needs_human`。
- 2026-12-02：保留终端存活等待人工 `hc attach`，仍由 `MAX_WORKING_SECONDS` 兜底；通知严格沿用现有安全规范，不含屏幕或日志原文。
