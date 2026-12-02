# 独立审核与自动合并 MR Agent（`auto-merge-review`）

## 目标

引入一个可通过纯全局开关（`AUTO_MERGE_ENABLED=1`，默认关闭）启用的独立「合并审核 Agent（`merge-reviewer`）」，在 MR 进入 `mr_open` 且超过统一人工处理延时（默认 5 分钟）、CI 完成后，站在**代码合并者视角**使用独立模型对 MR 进行**完全零信任独立重验**（不复用 `review-worker` 会话与报告），并由该 Agent 直接通过 `herdr-ctl mr` 使用独立 GitLab Token（`GITLAB_MERGE_TOKEN`，缺省回退 `GITLAB_TOKEN`）执行以下动作之一：

1. **通过并合并**：复核无新人类介入且提交 SHA 一致后，先执行带 `sha` 的原子合并，成功后再发表审核摘要评论，随后复用既有收口逻辑回收终端、清理 worktree 并关闭 Plane 工单。
2. **打回修改**：发表打回评论留痕；未达轮次上限时复用既有 `mr_open` 返修流程唤醒 `plane-worker` 修复重推（改完回到 `mr_open` 后重新走统一延时与 CI 门禁，再新开独立审核 Agent 复审）；达到上限则转人工介入。
3. **升级人工**：对高风险或无法自动决策的 MR 发表说明评论，标记 `needs_human=1` 并发送通知提醒人工处理。

在延时等待或独立审核运行期间，一旦人工对 MR 执行 `merged` 或 `closed`，系统必须立即归档日志并 `hc kill` / `hc rm` 运行中的审核 Agent 及其关联会话树；若人工在 MR 上发表评论，自动合并必须立即让位给人类。

## 范围

- 包含：
  - 新增全局开关及独立审核相关配置（`src/config.ts`、`.env.example`）：`AUTO_MERGE_ENABLED`、`GITLAB_MERGE_TOKEN`、`MERGE_REVIEW_TEMPLATE`、`AUTO_MERGE_DELAY_SEC`、`AUTO_MERGE_MAX_ROUNDS`、`AUTO_MERGE_REVIEW_TIMEOUT_SEC`、`AUTO_MERGE_CI_GRACE_SEC`、`MAX_MERGE_REVIEW_CONCURRENT`、`AUTO_MERGE_DELETE_SOURCE_BRANCH`。
  - 在 `src/gitlab.ts` 新增独立 Merge Token 解析、MR 详情与 CI Pipeline 查询、人类评论/未解决讨论探测、发表审核评论与带 `sha` 原子合并 API；强化 `merge`/`close` Webhook 事件对 `mrv-` 终端树的即时终止与清理。
  - 在 `src/review_protocol.ts` 的 `state.json` 协议中扩展 `auto_review` 状态区块（不向 SQLite 写入逐轮审核状态），持久化统一延时起点（守护进程重启不重置）、轮次计数、已审 SHA、终端 ID 与审核历史。
  - 在 `bin/herdr-ctl.ts` 新增 `herdr-ctl mr <merge|request-changes|escalate>` 子命令，供 `merge-reviewer` 直接操作 GitLab（不将明文 Token 注入 Prompt）并原子写回裁决状态。
  - 在 `src/hc.ts`、`src/cleanup.ts`、`src/patrol.ts` 中纳入 `mrv-` 顶级终端前缀的命名、日志归档、保护集合、后序 `kill/rm` 与孤儿清理。
  - 在 `src/orchestrator.ts` 新增 `reconcileAutoMergeReview`，负责统一延时 + CI 并行等待、拉起前门禁、同仓串行派发独立审核 Agent、运行期监督（含 Webhook 丢包兜底探测人工 `merged`/`closed` 并立即 `kill`、超时回收、停摆提醒、打回注入返修队列与超限转人工）。
  - 新增独立合并审核模板 `templates/herdr/merge-reviewer.md`（同步 `install.sh` 与 `templates/README.md`）。
  - 新增通知事件 `auto_merge_needs_human`（默认启用，附 `templates/notify/auto_merge_needs_human.md`）与 `docs/notify.md` 说明；同步更新 `herdr-ctl ls/reports` 与 Web Dashboard 展示。
  - 在 `README.md` 补充独立审核与自动合并流转流程图，补齐单元测试。
- 不包含：
  - 不做仓库级 / 标签级精细白名单（当前仅采用纯全局开关 `AUTO_MERGE_ENABLED`）。
  - 不对 CI 失败（`failed`/`canceled`）或合并冲突做自动打回/自动 rebase（默认直接转 `needs_human=1` 通知人工，避免环境抖动死循环）。
  - 不处理 GitLab 仓库级审批规则与分支保护权限配置（由人工在 GitLab 侧配置独立 Token 对应账号权限）。

## 背景

- 相关文档与代码：
  - `README.md`（流转图与环境变量说明）
  - `src/config.ts`、`.env.example`（配置唯一来源）
  - `src/gitlab.ts`（GitLab API 与 MR/Note Webhook 处理）
  - `src/review_protocol.ts`（工单目录 `state.json` 原子状态协议）
  - `src/orchestrator.ts`（调度循环、`mr_open` 返修与空闲回收）
  - `src/hc.ts`、`src/cleanup.ts`、`src/patrol.ts`（Herdr 终端生命周期管理与孤儿回收）
  - `bin/herdr-ctl.ts`（Agent 与运维 CLI）
  - `src/mr-notify.ts`、`templates/notify/`、`docs/notify.md`（多渠道通知）
  - `src/web/dashboard.ts`、`src/web/dashboard.html`（只读实时面板）
  - `templates/herdr/`、`install.sh`（Herdr Agent 模板与安装）
- 已知约束：
  - `hc --name` 限制 1~32 字符小写（`a-z 0-9 . _ -`）且不可为 `t\d+`；新增 `mrv-<ident>` 需遵循相同规则并支持超长回退 `mrv-b<id>`。
  - `src/gitlab.ts` 的 `handleGitlabNoteEvent` 会忽略以 `[Agent]` 开头的评论；`herdr-ctl mr` 发表的审核留痕评论统一带 `[Agent][Merge-Review]` 前缀，避免触发自循环 Note Webhook，同时清晰区分真实人类评论。
  - `src/review_protocol.ts` 严禁导入 `db.ts`，逐轮审核状态须全部落在工单目录 `state.json`，保持 SQLite `work_bindings` 精简。
  - `hc` 运行在 `herdr-core` daemon 环境下，不一定继承 `.env`，因此 GitLab Token 不应透传进 Prompt，而是由 `herdr-ctl` 按现有规则加载 `.env` 读取。

## 架构与流程设计摘要

### 1. 配置项

| 变量 | 默认值 | 说明 |
|---|---|---|
| `AUTO_MERGE_ENABLED` | `0` | 纯全局开关；`1` 启用独立审核与自动合并，`0` 保持人工审核 |
| `GITLAB_MERGE_TOKEN` | 空 | 独立审核/合并用 GitLab Token；未设置时自动复用 `GITLAB_TOKEN` |
| `MERGE_REVIEW_TEMPLATE` | `merge-reviewer` | 独立审核 Agent 的 Herdr 模板名（独立配置模型） |
| `AUTO_MERGE_DELAY_SEC` | `300` | MR 进入 `mr_open` 后等待人工处理的统一延时（秒，默认 5 分钟；`0` 为不延时；与 CI 并行计时） |
| `AUTO_MERGE_MAX_ROUNDS` | `2` | 独立审核最大轮次上限（含首次审核；超限未通过转 `needs_human=1`） |
| `AUTO_MERGE_REVIEW_TIMEOUT_SEC` | `900` | 单次独立审核超时时间（秒）；超时归档并 `hc kill` 后转人工 |
| `AUTO_MERGE_CI_GRACE_SEC` | `15` | MR 刚推送后 `head_pipeline` 为 `null` 时的创建探测宽限期（秒） |
| `MAX_MERGE_REVIEW_CONCURRENT` | `1` | 全局独立审核并发上限（同时强制同仓库串行） |
| `AUTO_MERGE_DELETE_SOURCE_BRANCH` | `1` | `herdr-ctl mr merge` 是否删除远端源分支 |

### 2. 延时与 CI 并行门禁

- 每次 MR 进入 `mr_open`（无论是首次交付、人工评论返修后，还是 `merge-reviewer` 打回返修后），按当前提交 SHA 在 `state.json` 记录 `auto_review.ready_at`（已存在则保留，确保守护进程重启不重置倒计时）。
- 只有同时满足以下全部条件才会拉起独立审核 Agent：
  1. `AUTO_MERGE_ENABLED=1`，绑定状态为 `mr_open` 且 `needs_human=0`，无未处理的 `review_notes`；
  2. `now - ready_at >= AUTO_MERGE_DELAY_SEC`；
  3. 当前 `head_sha` 尚未审核过，且 `round < AUTO_MERGE_MAX_ROUNDS`；
  4. 全局并发池有空位，且同一仓库（`repo_name`）下没有其他正在运行中的独立审核 Agent；
  5. GitLab MR 实查通过：
     - `state === "opened"`（若已 `merged`/`closed` 则直接触发补收口）；
     - 非 `draft`/`work_in_progress`；
     - `has_conflicts === false`（冲突则直接标 `needs_human=1` + `fail_reason='mr_conflict'` 发通知）；
     - 无未解决的人类讨论，且本次进入 `mr_open` 之后无真实人类留言（即便未带 `@plane`，一旦检测到人类发言即暂停自动审合让位给人类）；
     - CI 状态为 `success`（`created`/`pending`/`running` 等继续轮询等待；`failed`/`canceled` 直接标 `needs_human=1` + `fail_reason='ci_failed'` 发通知；`head_pipeline === null` 在超过 `AUTO_MERGE_CI_GRACE_SEC` 后视为仓库无 CI 配置并放行）。
     - `skipped`/`manual` 为终态：仅当 `detailed_merge_status === "mergeable"`（或旧字段 `merge_status === "can_be_merged"`）时放行；`ci_must_pass` 或明确不可合并时按 `ci_failed` 转人工。

### 3. 零信任独立执行与三种出口

- 守护进程直接以 `hc run --bg --json --name mrv-<ident> --cwd <worktree> <MERGE_REVIEW_TEMPLATE> <prompt>` 拉起顶级终端（`parent=null`），**不传**本地 `review-worker` 报告，仅传 Plane 工单标识、GitLab 项目与 MR 信息、`trunk`/`branch`/`head_sha` 与 `worktree` 路径（要求只读核对 `HEAD === head_sha` 且工作区干净）。
- Agent 审核完成后直接调用 `herdr-ctl mr`（内部使用 `GITLAB_MERGE_TOKEN || GITLAB_TOKEN`）：
  - `herdr-ctl mr merge --binding <id> --sha <sha> --summary <text>`：二次校验本地绑定仍为 `mr_open`、无未处理人工 `review_notes`、GitLab MR 仍 `opened` 且 `head_sha === sha` → 先调 GitLab Merge API（传 `sha` 与 `should_remove_source_branch`）→ 成功后发 `[Agent][Merge-Review]` 通过摘要评论 → 写 `state.json` 为 `merged`；合并失败时写 `needs_human` 并保留真实错误，评论失败不掩盖已合并事实。
  - `herdr-ctl mr request-changes --binding <id> --sha <sha> --comment-file <path>`：复核状态仍 `opened` → 发 `[Agent][Merge-Review]` 修改意见评论 → 写 `state.json` 为 `changes_requested`；守护进程回收本次 `mrv-` 终端，若未达 `AUTO_MERGE_MAX_ROUNDS` 则将意见写入 `review_notes` 唤醒 `plane-worker` 返修，已达上限则标 `needs_human=1` 发通知。
  - `herdr-ctl mr escalate --binding <id> --sha <sha> --reason <text>`：复核状态仍 `opened` → 发 `[Agent][Merge-Review]` 升级说明评论 → 写 `state.json` 为 `needs_human`；守护进程回收 `mrv-` 终端、标 `needs_human=1` 发通知。

### 4. 中途人工 `merged` / `closed` 立即 Kill 机制

- **实时路径（Webhook）**：GitLab `Merge Request Hook` 收到 `action=merge` 或 `action=close` 时，`handleGitlabMrEvent` 标记 `auto_review` 中止并通过增强后的 `cleanupBindingTerminals` 立即归档日志、按后序对 `mrv-` 及其可能派生的子终端执行 `hc kill` + `hc rm`。
- **兜底路径（轮询探测）**：`reconcileAutoMergeReview` 在监督运行中的 `mrv-` 时按节流间隔（如每 20~30s）探测一次 GitLab MR 状态；若发现已被人工 `merged` 或 `closed`，不等每小时 `patrol`，当场触发 `handleGitlabMrEvent` 收口并 `hc kill` 掉运行中的审核 Agent。
- **写操作防竞态**：`herdr-ctl mr` 写 GitLab 前均实时复查 DB 与 GitLab MR 状态，已被人工合并或关闭时直接安全退出，不发多余评论。

### 5. Web Dashboard 展示规范（方案 A：列内上下分区）

- **布局定位（不新增列）**：保持现有 11 列表格宽度不变；在「会话树 / 阶段」列内按职责拆成上下两块，用细虚线分隔（未开启且无活跃 `mrv-` 终端时不显示；开启时仅在独立审核运行中，即 `auto_review.status === "running"` 或存在尚未结束的活跃 `auto_review_tree` 终端时渲染下半块；关闭开关前已运行的 `mrv-` 终端仍保留可见、可接管）：
  - **上半块（开发会话）**：开发主树（`plane-worker` / `app-worker` 及 `review-worker` 子节点）→ 开发阶段（如 `已交付 · R1/3`）→ 空闲保留倒计时（如 `空闲保留 12:34`），不再与合并审核信息交叉混排。
  - **下半块（独立合并审核，仅审核中显示）**：`[合并审核]` 标签 + `审核中 · R<round>/<max>` + 短 SHA → 下方紧接 `mrv-` 独立终端树节点（含终端地址、模板名、状态、`日志`、`复制 attach` 及其子终端）；不展示延时倒计时。审核结束后该区块自动收起，审核记录与 `mrv-` 归档日志统一留在行尾「报告/材料」弹窗（`/api/reports/:id`）中查看。
- **状态列与时间列联动**：
  - 工单为 `mr_open` 且 `auto_review.status === "running"` 时，「状态」列徽章显示为带呼吸脉冲点的 `MR 审核中`；「时间」列显示本次独立审核已耗时及超时进度条（基于 `AUTO_MERGE_REVIEW_TIMEOUT_SEC`）。
- **顶栏状态与并发池**：
  - `statusSnapshot` 下发 `autoMergeEnabled`、`autoMergeMaxRounds`、`autoMergeReviewTimeoutSec` 以及 `pools.mergeReview`（`used` 统计活跃运行中的 `mrv-` 审核任务数，`max = MAX_MERGE_REVIEW_CONCURRENT`）。
  - 顶栏仅在 `autoMergeEnabled` 为真时展示 `审核池 used/max`；未开启自动审核时**完全不显示**（不渲染「自动审核: 关」）。
- **阻塞检测与日志弹窗修复**：
  - `statusSnapshot` 计算 `blocked_terminals` 与行级 `blocked` 时，同时扫描 `sessionTree` 与 `autoReviewTree`，确保 `mrv-` 卡在 `blocked` 时行尾「附注」正常亮出 `终端已阻塞`。
  - 前端日志弹窗的 5 秒定时刷新条件同时覆盖 `cur.status === "working"` 与 `cur.loop_state?.auto_review?.status === "running"`（或当前查看的终端节点处于 `live`），保证查看 `mrv-` 实时日志自动滚动刷新。
  - `apiLogHandler` 在显式指定 `?terminal=` 或 `?target=acc|auto` 时，若目标终端尚未归档，严禁静默回退到主终端 `row.hc_session` 的归档日志，避免串日志。

**方案 A 界面排布示例（表格「会话树 / 阶段」列内上下分区，仅审核中显示下半块）**：

```text
# 审核运行中（状态列显示带脉冲的「MR 审核中」，时间列显示本次审核耗时与进度条）
会话树 / 阶段
────────────────────────────────────────────────────────
t12  plane-worker  [等待中]  [日志] [复制 attach]
  └─ t15  review-worker  [本轮完成]  [日志] [复制 attach]
已交付 · R1/3 · 空闲保留 12:34
- - - - - - - - - - - - - - - - - - - - - - - - - - - -
[合并审核] 审核中 · R1/2 · a1b2c3d4
t28  merge-reviewer  [工作中]  [日志] [复制 attach]
```

## 风险

- **评论自循环或覆盖人类意见**：若审核 Agent 评论触发 Note Webhook 会造成重复入队，若在人类未带 `@plane` 留言时直接合并会越权。缓解：审核评论统一带 `[Agent][Merge-Review]` 前缀跳过 Note Hook；拉起审核前与 `merge` 前均检查真实人类评论和未解决讨论。
- **人工合并/关闭后 `mrv-` 终端残留继续跑或误评论**：缓解：`cleanupBindingTerminals` 与 `patrol.ts` 全链路接管 `mrv-` 子树；Webhook 实时 kill + 监督循环定期探测兜底 + `herdr-ctl mr` 写前双检状态。
- **同仓库多个 MR 并发自动合并引发主分支推进冲突**：缓解：调度层强制同 `repo_name` 串行执行独立审核与合并，并由 `PUT .../merge` 携带 `sha` 参数保证原子性。
- **守护进程重启重置 5 分钟延时或丢失审核轮次**：缓解：将 `ready_at`、`round`、`reviewer_terminal_id` 等原子落盘于 `state.json`，重启后继续沿用原计时与状态。
- **无 CI 仓库误判一直等待，或有 CI 仓库刚 push 尚未创建 Pipeline 误放行**：缓解：通过 `AUTO_MERGE_CI_GRACE_SEC`（默认 15s）处理刚推送时的 Pipeline 创建延迟，超宽限仍无 Pipeline 再判定为无 CI 放行。
- **默认通知事件变化影响既有单测**：缓解：同步更新 `tests/config.test.ts` 与 `tests/mr-notify.test.ts`。

## 里程碑

1. **文档先行（设计对齐与流程图）**：创建本执行计划文档，在 `README.md` 补充独立审核与自动合并 Mermaid 流转流程图。验收：方案边界、配置项、延时与人工 kill 流程与讨论结论完全一致。
2. **配置与 GitLab 能力层**：更新 `src/config.ts`、`.env.example` 与 `src/gitlab.ts`（独立 Token 解析、MR/CI/人类活动查询、评论与原子合并 API、`merge`/`close` 事件联动清理 `auto_review`），补齐单测。验收：`bun run test` 中 config 与 gitlab 测试全过。
3. **协议状态、终端管理与 `herdr-ctl mr` CLI**：扩展 `src/review_protocol.ts`（`auto_review` 原子状态读写）、`src/hc.ts`（`makeMergeReviewName`）、`src/cleanup.ts`、`src/patrol.ts` 与 `bin/herdr-ctl.ts`（`herdr-ctl mr merge|request-changes|escalate` 及 `ls`/`reports` 展示），补齐单测。验收：CLI 在正常、人类插话、已被人工关闭/合并等场景均行为正确。
4. **调度循环与人工抢占 Kill**：在 `src/orchestrator.ts` 实现 `reconcileAutoMergeReview`（统一延时、CI 门禁、同仓串行派发、Webhook 丢包兜底探测 kill、打回注入返修、超限/超时/失败转人工、停摆提醒），补齐单测。验收：覆盖全路径状态机单元测试全部通过。
5. **独立模板、通知与 Web Dashboard（方案 A）**：
   - 新增 `templates/herdr/merge-reviewer.md` 与 `templates/notify/auto_merge_needs_human.md`，同步更新 `install.sh`、`templates/README.md`、`src/mr-notify.ts`、`docs/notify.md`。
   - 更新 `src/web/dashboard.ts`：
     - `statusSnapshot` 透出 `autoMergeEnabled`、`autoMergeMaxRounds`、`autoMergeReviewTimeoutSec` 与 `pools.mergeReview`；
     - `blocked_terminals` 与行级 `blocked` 同时纳入 `autoReviewTree` 的 `live + blocked` 节点；
     - `apiLogHandler` 显式查询 `terminal` 或 `target=acc|auto` 时仅回退读取该目标终端的归档日志，禁止串读主终端 `hc_session` 归档日志。
   - 更新 `src/web/dashboard.html`：
     - 采用**方案 A（列内上下分区）**：在「会话树 / 阶段」列内用细虚线把「开发树 + 开发阶段 + 空闲保留」与「`[合并审核] 审核中 · R<round>/<max>` + `mrv-` 独立终端树」上下分组；**不显示延时倒计时或等待态**，仅在独立审核运行中（`auto_review.status === "running"` 或存在尚未退出的活跃 `mrv-` 终端）时渲染下半块；未开启且无活跃 `mrv-` 时隐藏，关闭前已运行的 `mrv-` 仍显示以便接管；
     - 顶栏仅在 `autoMergeEnabled=true` 时展示 `审核池 used/max`，未开启时不显示；
     - `mr_open` 且 `auto_review.status === "running"` 时，「状态」列显示带活跃脉冲的 `MR 审核中」，「时间」列显示本次独立审核已耗时与超时进度条；
     - 日志弹窗 5 秒自动刷新覆盖 `auto_review.status === "running"`（或所查看终端仍 `live`）场景。
   - 验收：构建与模板安装检查通过；`tests/auto-merge-dashboard.test.ts` 覆盖审核池计数、`mrv-` 阻塞透传、非主终端离线日志不串读以及页面渲染字段。
6. **全量验证与归档**：执行 `bun run check` 与 `bun run test` 全部通过；按需完成真实测试工单端到端联调（延时、CI 等待、审核合并、打回返修、超限转人工、中途人工 merge/close 立即 kill）；将本计划移至 `docs/exec-plans/completed/` 并补齐变更历史。

## 验证方式

- 命令：
  - `bun run check`：守护进程、`herdr-ctl` 与 `gen-launchd` 入口全部打包通过。
  - `bun run test`：全量单元测试 0 fail。
- 行为检查：
  - `AUTO_MERGE_ENABLED=0` 时完全不触发独立审核与 GitLab 轮询，保持原行为。
  - `AUTO_MERGE_ENABLED=1` 时，首次交付与返修回 `mr_open` 均等待满 `AUTO_MERGE_DELAY_SEC` 且 CI 为 `success`（或过宽限确认无 CI）才拉起 `mrv-` 独立终端；守护进程重启不重置延时。
  - 延时期间或审核运行期间，人工 `merge`/`close` 后通过 Webhook（以及无 Webhook 时的轮询兜底）立即 `hc kill` + `hc rm` 掉 `mrv-` 终端。
  - 审核中若人类发表评论，拉起前让位暂停、`herdr-ctl mr merge` 拒绝合并。
  - `merge-reviewer` 打回修改时，未超 `AUTO_MERGE_MAX_ROUNDS` 自动触发 `plane-worker` 返修，超限则标 `needs_human=1` 并发 `auto_merge_needs_human` 通知。
  - CI `failed`/`canceled`、MR 冲突、审核超时或异常退出均标 `needs_human=1` 并发通知。
  - `GITLAB_MERGE_TOKEN` 优先使用，未配置时回退 `GITLAB_TOKEN`。

## 进度记录

- [x] 2026-12-02 里程碑 1：创建执行计划文档 `docs/exec-plans/completed/auto-merge-review-agent.md`，并在 `README.md` 补充独立审核与自动合并流转流程图。
- [x] 2026-12-02 里程碑 2：`src/config.ts`、`.env.example`、`src/gitlab.ts` 完成独立开关/Token/MR/CI/人类活动/评论与原子合并 API，merge/close 事件联动 `auto_review` 中止。
- [x] 2026-12-02 里程碑 3：`state.json.auto_review` 原子协议、`mrv-` 命名/清理/巡检保护、`herdr-ctl mr merge|request-changes|escalate` 写前复核与 `ls/reports` 展示完成。
- [x] 2026-12-02 里程碑 4：`reconcileAutoMergeReview` 完成统一延时、CI 并行门禁、同仓串行、顶级 `mrv-` 拉起、轮询兜底 kill、打回返修、超限/CI/冲突/超时/异常转人工与停摆提醒。
- [x] 2026-12-02 里程碑 5：独立 `merge-reviewer` 模板、`auto_merge_needs_human` 通知与 Dashboard 方案 A 完成；审核记录/归档日志保留在「报告/材料」弹窗。
- [x] 2026-12-02 里程碑 6：`bun run check`、`bunx tsc --noEmit`、`bun run test` 全部通过（137 tests / 34 files）；计划归档至 `docs/exec-plans/completed/`。真实 E2E（test-pr-19 / MR !38）发现并修复 skipped/manual CI 终态门禁，完整合并、打回、超限与人工抢占 kill 链路待测试项目复验。

## 决策记录

- 2026-12-02：采用「独立合并审核 Agent 直接处理」模式，通过 `herdr-ctl mr` 封装 GitLab 写操作，既满足 Agent 直接执行合并/打回/升级，又避免在 Prompt 中暴露明文 Token 并保留写前防竞态校验。
- 2026-12-02：采用「完全零信任独立重验」定位，新增 `merge-reviewer` 模板与顶级终端 `mrv-`，使用独立模型且不复用 `review-worker` 会话或报告，以合并者视角把关。
- 2026-12-02：开关粒度采用纯全局开关 `AUTO_MERGE_ENABLED`（默认关闭）；独立 GitLab Token 使用 `GITLAB_MERGE_TOKEN`，缺省自动复用 `GITLAB_TOKEN`，仓库权限由人工在 GitLab 侧配置。
- 2026-12-02：CI 失败（`failed`/`canceled`）与合并冲突直接转 `needs_human=1` 通知人工，不自动打回返修；超过 `AUTO_MERGE_MAX_ROUNDS` 轮次上限同样转人工。
- 2026-12-02：统一延时策略：每次进入 `mr_open`（含首次交付、人工评论返修及审核 Agent 打回返修）统一走 `AUTO_MERGE_DELAY_SEC`（默认 5 分钟）并与 CI 并行计时；中途人工对 MR 执行 `merged`/`closed` 时通过 Webhook 实时与轮询兜底双路径立即 `hc kill` 运行中的审核 Agent。
- 2026-12-02：Web Dashboard 采用方案 A（列内上下分区）：不新增列以保持紧凑宽度，在「会话树 / 阶段」列内用细虚线隔离开发会话与独立合并审核，未开启自动审核时不显示审核池；审核区块仅在运行中显示，关闭前已运行的 `mrv-` 仍可见可接管，且不展示延时倒计时；同步补齐 `mrv-` 阻塞聚合、审核耗时进度条、日志弹窗自动刷新与离线日志防串读。
- 2026-12-02：打回返修若未改变 head SHA，仍按下一轮重新独立复审（`reviewed_shas` 仅阻止同轮重复派发，不阻止 `changes_requested` 后的复审）；审核结束后的状态与 `mrv-` 归档日志统一留在行尾「报告/材料」弹窗，列表下半块自动收起。
- 2026-12-02：边界修复：独立审核启动宽限内不误判退出，`live+done` 未写裁决时按 `STALL_NOTIFY_DELAY_SEC` 防抖提醒而非直接 kill；关闭开关后仍监督运行中/残留 `mrv-`；`herdr-ctl mr merge` 成功但 Webhook 丢失时由 `handleTerminalAutoReview` 直接补收口；CLI `merge` 写前增加 Draft/冲突/CI 非成功复核。
- 2026-12-02：真实 E2E（test-pr-19 / MR !38）发现无匹配 job 时 GitLab 创建 `head_pipeline.status=skipped` 且 `detailed_merge_status=mergeable`；统一 CI 门禁辅助函数放行此类 skipped/manual，只有 `ci_must_pass`/明确不可合并才转人工，避免 waiting(R0) 永久卡死。
- 2026-12-02：`herdr-ctl mr` 写出口改为先合并成功再发通过评论；合并 API 或评论 API 失败均写入 `auto_review.needs_human` 真实错误，避免 MR 留下误导性通过评论或 auto_review 永久停在 running。
