# 停摆感知的工单执行时限（执行时限只计有效执行时长，停摆释放并发槽）

## 目标

- 工单执行时限默认由 60 分钟调到 3 小时，并且只计「会话树里至少有一个 Agent 处于 `working`」的时间。Agent 因 429 或 5 小时额度限制进入 `blocked` 时执行时限暂停，不会因为等待额度恢复而被超时终止。
- 停摆持续满 5 分钟的 `working` 绑定不再占用并发槽，排队工单可以继续派发；Agent 恢复 `working` 后重新占槽。
- 单次停摆超过 6 小时才按超时收口转人工，`fail_reason` 以 `stall_timeout` 开头，现场保留方式与原有超时一致。

## 范围

- 包含：
  - `MAX_WORKING_SECONDS` 默认值改为 `10800`，语义改为有效执行时长；删除无人引用的 `MAX_RUN_SECONDS`。
  - 新增 `STALL_RELEASE_SEC`（默认 300）与 `STALL_MAX_SECONDS`（默认 21600）。
  - `work_bindings` 新增 `stall_since`、`stalled_seconds` 两列（`user_version` 升到 3）。
  - 调度循环在超时判定之前做停摆记账；并发池统计排除已释放槽位的绑定。
  - 兜底巡检 `reapTimeoutBindings` 改用同一超时判定。
  - Web 控制台与 Herdr 面板的运行时长与进度条扣除停摆时间。
  - 同步 `.env.example`、`README.md`、`docs/database.md`、`docs/notify.md` 与单元测试。
- 不包含：
  - 不改变 `blocked` 通知的触发条件与去重规则。
  - 不自动向停摆终端发消息或打断，停摆期间终端保持存活。
  - 不检测「状态仍为 `working` 但实际挂死」。
  - 不做账号额度级别的派发退避。
  - 服务器上的 `.env`、守护进程重新安装与重启由人工完成。

## 背景

- 相关文档与代码：
  - `src/orchestrator.ts`（`reconcileWorkingBindings`、`inspectWorkingStall`、`allowedPools`、`reconcileAndDispatchMrOpen`）
  - `src/patrol.ts`（`reapTimeoutBindings`）
  - `src/config.ts`、`src/db.ts`、`src/web/dashboard.ts`、`src/web/dashboard.html`、`src/mod/api.ts`、`src/mod/panel.ts`
  - `docs/exec-plans/completed/agent-stall-notification.md`
- 已知约束：
  - 停摆判定沿用现状：任务未结束且整棵会话树没有存活终端处于 `working`；显式 `blocked` / `error` 或 `state.phase = needs_human` 立即计入，其余要过 `BOOT_GRACE_SEC`。
  - 主 / 子 Agent 交接会有数秒空窗，期间全树也没有 `working`。
  - 本机生效配置来自 `.env`（plist 只注入 `HERDR_ENV_FILE`），其中写死了 `MAX_WORKING_SECONDS=3600`。

## 风险

- **交接空窗也记一次停摆**：每次交接会多两次写库，有效时长少计几秒，对执行时限的影响可以忽略；释放并发槽要求持续满 `STALL_RELEASE_SEC`，不受短空窗影响。
- **恢复后短暂超过并发上限**：停摆绑定恢复时如果槽位已被新工单占用，活跃数会暂时高于上限，调度器在回落之前不再派发新工单，不抢占任何一方。
- **短时 429 造成的超订阅**：`STALL_RELEASE_SEC` 默认 300 秒，短暂的限流在槽位释放前就会恢复，不会派出新工单。
- **额度是账号级时新工单再次停摆**：释放的槽位派出的新工单如果使用同一账号或模型，可能马上再次 429，它会按同一规则在 5 分钟后释放槽位。记入技术债清单。
- **误把正常等待当成停摆**：reviewer 是主终端的子终端，验收期间树里有 `working`；子终端启动中（`status = null`）不算停摆，均沿用现有判定。
- **守护进程重启**：停摆起点与累计时长落在 `work_bindings`，重启后延续，不需要重新累计。

## 里程碑

1. **配置与数据层**：`src/config.ts` 新增两个旋钮并调整默认值；`src/db.ts` 新增两列与迁移；新增 `src/stall.ts` 放共用的计时与超时判定。
2. **调度器**：`reconcileWorkingBindings` 在超时判定前记账，有效执行时长超限与停摆超限分别收口；`allowedPools` 与 `reconcileAndDispatchMrOpen` 的占用统计排除已释放槽位的绑定；进入 `working` 时重置停摆字段。
3. **兜底巡检与界面**：`reapTimeoutBindings` 改用同一判定并支持注入时钟；控制台与面板的时长、进度条、页脚同步。
4. **测试与文档**：补充停摆记账、槽位释放、两类超时与旧库迁移的单测；同步示例配置与文档；`bun run check` 与 `bun run test` 通过。

## 验证方式

- 命令：`bun run check` 三个入口打包通过；`bun run test` 全量通过。
- 行为检查：
  - 绑定停摆后 `stall_since` 落库；停摆满 300 秒时并发池出现空位，`mr_open` 的待发评论可以被派发；恢复 `working` 后 `stall_since` 清空、`stalled_seconds` 累加，重新占用槽位。
  - 工作与停摆交替的绑定，墙钟时间超过 `MAX_WORKING_SECONDS` 但有效执行时长未超限时不会被终止；有效时长超限后 `fail_reason` 为 `working_timeout:<phase>`。
  - 单次停摆超过 `STALL_MAX_SECONDS` 后收口为 `timeout` + `needs_human=1`，`fail_reason` 为 `stall_timeout:<phase>`；MR 返修为 `mr_fix_needs_human:stall_timeout`。
  - `user_version=2` 的旧库升级后新增两列且 `stalled_seconds` 默认 0。

## 进度记录

- [x] 2026-12-08 里程碑 1：`MAX_WORKING_SECONDS` 默认 10800，新增 `STALL_RELEASE_SEC`、`STALL_MAX_SECONDS`，删除 `MAX_RUN_SECONDS`；`work_bindings` 新增两列并迁移到 `user_version=3`；新增 `src/stall.ts`。
- [x] 2026-12-08 里程碑 2：`reconcileWorkingBindings` 在超时判定前记账，`working_timeout` 与 `stall_timeout` 分别收口；`allowedPools`、`reconcileAndDispatchMrOpen` 的占用统计排除已释放槽位的绑定；三处进入 `working` 的 UPDATE 重置停摆字段。
- [x] 2026-12-08 里程碑 3：`reapTimeoutBindings` 改用 `workingTimeoutKind` 并支持注入时钟；Web 控制台与 Herdr 面板的时长、进度条扣除停摆，页脚标明「停摆不计」。
- [x] 2026-12-08 里程碑 4：`bun x tsc --noEmit -p .` 与 `bun run check` 均退出 0；`bun run test` 189 通过、1 跳过（只在 Linux 上运行的 systemd 校验）、0 失败，改动前为 184 通过。示例配置与文档已同步。本机 `.env` 的 `MAX_WORKING_SECONDS` 已改为 `10800` 并删除无效的 `MAX_RUN_SECONDS`；未按 README「端到端联调清单」用真实工单验证，守护进程尚未重新安装和重启，服务器 `.env` 待人工同步。

## 决策记录

- 2026-12-08：停摆期间采用「暂停计时并释放并发槽」，没有采用「停摆即终止」。429 与 5 小时额度限制会自行恢复，终止会丢掉会话上下文，还要人工 `herdr-ctl retry`。
- 2026-12-08：`STALL_RELEASE_SEC` 默认 300 秒而不是立即释放，用来避开短时 429 和主 / 子 Agent 交接造成的超订阅。
- 2026-12-08：`STALL_MAX_SECONDS` 默认 6 小时，需要长于 5 小时额度窗口，否则额度尚未恢复就会被终止。
- 2026-12-08：执行时限默认 10800 秒，按使用方要求定为 3 小时；`MAX_RUN_SECONDS` 在 `src/` 中没有任何引用，一并删除。
- 2026-12-08：「已准备交付但 MR 未建」且全树无 `working` 也算停摆。`prepare-delivery` 先于 `mr create`，这期间同样可能被额度限制卡住；该路径只做记账，不发 `blocked` 提醒（见技术债清单）。
- 2026-12-08：会话已退出时不改停摆字段。超时后遇到 GitLab 不可达会先结束进程再等对账，停摆字段保持原样，`fail_reason` 才能稳定记成 `stall_timeout`。
- 2026-12-08：停摆满 `STALL_RELEASE_SEC` 释放槽位与恢复工作时各记一条日志（`[stall-release]`、`[stall-resume]`），交接空窗这类短停摆不记日志。
