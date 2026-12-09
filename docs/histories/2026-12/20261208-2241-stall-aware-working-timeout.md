## [2026-12-08 22:41] | Task: 停摆感知的工单执行时限（3 小时只计有效执行时长，停摆释放并发槽）

### Execution Context

- **Agent ID**：ZCode
- **Base Model**：zai-api/GLM-5.4
- **Runtime**：macOS / Bun
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> SuperAgent 中的 watchdog 角色如何管理 Agent 执行是否阻塞？现在的问题是 60 分钟执行任务时间太短，但是一旦 Agent 执行异常就需要等超时才能结束。
>
> 追问（任务进行中）：很多 Agent 会遇到 429 或 5 小时额度限制，状态直接变成阻塞，进程不停止、也不需要人工介入，却一直占着并发直到超时。
>
> 追问（任务进行中）：很多变更任务 60 分钟不够，合理的时限应该设为 3 小时。

### Changes Overview

- **Scope**：调度器与兜底巡检（`src/orchestrator.ts`、`src/patrol.ts`、新增 `src/stall.ts`）、配置与数据层（`src/config.ts`、`src/db.ts`）、Web 控制台与 Herdr 面板的计时（`src/web/dashboard.ts`、`src/web/dashboard.html`、`src/mod/api.ts`、`src/mod/panel.ts`）、示例配置与文档（`.env.example`、`README.md`、`docs/database.md`、`docs/notify.md`、`docs/exec-plans/`）及单元测试。
- **Key Actions**：
  - 排查现状：`MAX_WORKING_SECONDS` 是一个墙钟时限，同时决定「正常能做多久」和「卡住后容忍多久」。Agent 进入 `blocked` 后调度器只发一条 `blocked` 通知，绑定仍是 `working` 且会话存活，`allowedPools` 一直把它算进并发数，直到超时才结束。
  - 配置：`MAX_WORKING_SECONDS` 默认值由 3600 改为 10800，语义改为有效执行时长；新增 `STALL_RELEASE_SEC`（默认 300）和 `STALL_MAX_SECONDS`（默认 21600）；删除在 `src/` 中没有任何引用的 `MAX_RUN_SECONDS`。
  - `src/db.ts`：`work_bindings` 新增 `stalled_seconds`（`NOT NULL DEFAULT 0`）与 `stall_since`，迁移到 `user_version = 3`。
  - `src/stall.ts`（新增）：`activeElapsedSec`、`stallElapsedSec`、`slotReleased`、`workingTimeoutKind`，调度循环与兜底巡检共用。
  - `reconcileWorkingBindings`：在超时判定之前用 `syncStall` 记账。会话树没有 `working` 时写入 `stall_since`（显式 `blocked` / `error` 或 `phase = needs_human` 立即记，其余过 `BOOT_GRACE_SEC` 后记），恢复后累加进 `stalled_seconds`。超时分为两类：有效执行时长超限记 `working_timeout:<phase>`，单次停摆超限记 `stall_timeout:<phase>`；MR 返修分别是 `mr_fix_needs_human:fix_timeout` 与 `mr_fix_needs_human:stall_timeout`。收口方式与原有超时一致（归档日志、结束会话、`needs_human = 1`）。
  - 并发池：`allowedPools`、`reconcileAndDispatchMrOpen` 的占用统计和 `/api/status` 的 `pools` 都排除停摆满 `STALL_RELEASE_SEC` 的绑定。三处进入 `working` 的 UPDATE 同时重置两列。
  - `reapTimeoutBindings`：改用 `workingTimeoutKind`，并增加可选的 `now` 参数。
  - 界面：运行时长和进度条扣除停摆时间，快照行多带 `stalled_seconds`、`stall_since`；面板新增 `elapsedOf`；两处页脚改为「单工单执行上限 N 分钟（停摆不计）」，兜底时限由 3600 改为 10800。
  - 本机 `.env`（Git 忽略）：`MAX_WORKING_SECONDS` 由 3600 改为 10800，删除 `MAX_RUN_SECONDS=7200` 及其注释。改之前本机生效的是 3600，`MAX_RUN_SECONDS` 不起作用。
  - 验证：`bun x tsc --noEmit -p .`、`bun run check` 均退出 0；`bun run test` 189 通过、1 跳过（只在 Linux 上运行的 systemd 校验）、0 失败，改动前为 184 通过。
  - 没有做的事：守护进程没有重新安装和重启，本机仍运行 12 月 3 日的 bundle；服务器上的 `.env` 没有同步；没有按 README「端到端联调清单」用真实工单验证。

### Design Intent (Why)

原实现把两件事压在一个旋钮上。Agent 因 429 或 5 小时额度用尽进入 `blocked` 时，这种阻塞会自行恢复，不需要人工介入，但调度器只在停摆 30 秒后通知一次，之后既不释放并发槽也不暂停计时。把时限从 60 分钟调到 3 小时，只会让这种占用从 1 小时变成 3 小时，所以两个问题必须一起解：时限只计有 Agent 在干活的时间，停摆单独处理。

停摆期间选择「暂停计时并释放并发槽」，没有选「停摆即终止」。额度限制会自行恢复，终止会丢掉会话上下文，还要人工 `herdr-ctl retry`；而且立刻重试大概率再次撞上同一个额度。停摆终端保持存活，与 `agent-stall-notification` 计划里「保留终端等待人工 `hc attach`」的决定一致。

`STALL_RELEASE_SEC` 取 300 秒而不是立即释放。主 / 子 Agent 交接有几秒空窗，短暂的 429 通常几十秒内恢复，立即释放会在这两种情况下派出新工单，等原 Agent 恢复后并发数就超过上限。

`STALL_MAX_SECONDS` 取 6 小时，要长于 5 小时额度窗口，否则额度还没恢复就被终止。`0` 表示不因停摆收口。

停摆的判定沿用 `inspectWorkingStall`，没有引入新的信号。「状态仍是 `working` 但实际挂死」仍然识别不了，只能等执行时限；释放槽位后如果额度是账号级的，新工单可能马上再次停摆。这两项和另外两个延后问题记在 `docs/exec-plans/tech-debt-tracker.md`。

两处取舍：

- 「已准备交付但 MR 未建」且全树无 `working` 也算停摆。`prepare-delivery` 先于 `mr create`，这期间同样可能被额度卡住。这条路径只记账，不发 `blocked` 提醒，`blocked` 通知的触发条件本次没有改。
- 会话已退出时不改停摆字段。超时后遇到 GitLab 不可达会先结束进程再等对账，字段保持原样，`fail_reason` 才能稳定记成 `stall_timeout`。

`MAX_RUN_SECONDS` 被删除而不是保留。它是早期兼容项，`src/config.ts` 只导出、无处引用，本机 `.env` 里写了 7200 却不生效，容易让人以为时限已经是 2 小时。快照里的 `maxRunSec` 字段是面板用的 JSON 字段名，与这个环境变量无关，保持不变。

### Change Stats

- **Files changed**：23（不含本记录）
- **Insertions**：722
- **Deletions**：78

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/orchestrator.ts` | 71 | 26 |
| `src/patrol.ts` | 22 | 13 |
| `src/stall.ts` | 43 | 0 |
| `src/config.ts` | 3 | 2 |
| `src/db.ts` | 10 | 1 |
| `src/web/dashboard.ts` | 7 | 4 |
| `src/web/dashboard.html` | 11 | 5 |
| `src/mod/api.ts` | 20 | 3 |
| `src/mod/panel.ts` | 4 | 3 |
| `.env.example` | 6 | 4 |
| `README.md` | 6 | 3 |
| `docs/database.md` | 5 | 1 |
| `docs/notify.md` | 2 | 0 |
| `docs/exec-plans/completed/stall-aware-working-timeout.md` | 78 | 0 |
| `docs/exec-plans/tech-debt-tracker.md` | 4 | 0 |
| `tests/orchestrator.test.ts` | 163 | 0 |
| `tests/patrol.test.ts` | 81 | 0 |
| `tests/dashboard.test.ts` | 54 | 0 |
| `tests/db.test.ts` | 54 | 3 |
| `tests/stall.test.ts` | 48 | 0 |
| `tests/herdr-mod.test.ts` | 20 | 5 |
| `tests/config.test.ts` | 9 | 4 |
| `tests/herdr-ctl-db.test.ts` | 1 | 1 |

统计以任务开始时的提交 `fcae08a` 为基准，工作区当时没有未提交改动。本机 `.env` 不在统计内。

### Files Modified

- `src/stall.ts` — 新增：有效执行时长、停摆时长、并发槽是否已释放、两类超时判定
- `src/config.ts` — 执行时限默认 10800 并改为有效时长语义，新增 `STALL_RELEASE_SEC`、`STALL_MAX_SECONDS`，删除 `MAX_RUN_SECONDS`
- `src/db.ts` — `work_bindings` 新增 `stalled_seconds`、`stall_since`，迁移到 `user_version = 3`
- `src/orchestrator.ts` — 超时判定前做停摆记账，两类超时分别收口，并发池统计排除已释放槽位的绑定，进入 `working` 时重置停摆字段，释放与恢复各记一条日志
- `src/patrol.ts` — `reapTimeoutBindings` 改用同一超时判定，支持注入时钟
- `src/web/dashboard.ts` — 快照行带出两列，`pools` 的占用排除已释放槽位的绑定
- `src/web/dashboard.html` — 运行时长与进度条扣除停摆，页脚标明停摆不计
- `src/mod/api.ts` — `Binding` 增加两个可选字段，`Timing` 增加 `pausedSec`、`stallSinceSec`，新增 `elapsedOf`
- `src/mod/panel.ts` — 时长改用 `elapsedOf`，页脚同步
- `.env.example` — 时限示例改为 10800，补充两个新旋钮，去掉 `MAX_RUN_SECONDS`
- `README.md` — 状态图、控制台说明与配置表同步
- `docs/database.md` — 两列的说明与停摆规则
- `docs/notify.md` — 补充提醒之后释放并发槽与停摆上限的行为
- `docs/exec-plans/completed/stall-aware-working-timeout.md` — 本次执行计划，已归档
- `docs/exec-plans/tech-debt-tracker.md` — 记录 4 项延后问题
- `tests/stall.test.ts` — 新增：计时、释放与两类超时的边界
- `tests/orchestrator.test.ts` — 新增：停摆记账、槽位释放后派发评论、恢复后重新占槽、两类超时收口的完整时间线
- `tests/patrol.test.ts` — 新增：兜底巡检扣除停摆时长，停摆超限按 `stall_timeout` 收口
- `tests/dashboard.test.ts` — 新增：已释放槽位的绑定不计入并发池，快照带出停摆字段，网页时长单元格带停摆属性
- `tests/db.test.ts` — 迁移目标版本改为 3，新增 `user_version = 2` 的库升级用例
- `tests/herdr-mod.test.ts` — `timingOf` 的新字段与 `elapsedOf`
- `tests/config.test.ts` — 默认值与解析断言同步
- `tests/herdr-ctl-db.test.ts` — 库版本号断言改为 3
