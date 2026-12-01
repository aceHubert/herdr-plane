## [2026-11-30 14:31] | Task: stage2-agent-review-loop

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon (High)
- **Runtime**：macOS / Bun (`plane-herdr`)
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 实施更新后的 `docs/exec-plans/active/orchestrator-driven-review-loop.md` 第二阶段方案：由 `plane-worker` 首轮启动一次配置选定的 `review-worker` 子终端并复用两端 ID 与上下文，通过 `hc send` 与落盘报告推进验收/返修/复验与中断恢复；Bun 只管主会话和 MR 交付确认并移除逐轮验收管理，沿用现有 SQLite 结构保留历史数据；Web 按 Herdr `parent` 展示会话树、日志、报告与接管入口。

### Changes Overview

- **Scope**：配置与协议核心（`src/config.ts`、`src/review_protocol.ts`）、Agent 模板（`templates/*.md`）、Herdr/GitLab/清理（`src/hc.ts`、`src/cleanup.ts`、`src/gitlab.ts`）、调度器与巡检（`src/orchestrator.ts`、`src/patrol.ts`）、HTTP/Web/CLI（`src/main.ts`、`src/web/dashboard.ts`、`src/web/dashboard.html`、`bin/herdr-ctl.ts`）及执行计划进度记录。
- **Key Actions**：
  1. **协议核心与零 SQLite CLI**：新建 `src/review_protocol.ts`（不导入 `db.ts`）与 `ARTIFACTS_ROOT` 工单目录，实现 `state.json` / `request-*.json` / 原子报告读写、`verifyAndRecordReport`（轮次/尝试/SHA/来源校验与去重）、`recordFixStart` / `recordCommitAfterFix` / `inspectRecovery` 断点恢复、`recordReviewError` 异常单独计数、`prepareDelivery` / `recordDeliveredMr` 及脱离主对话轮次的后台单轮定时器（`spawnDeadlineTimer` / `runDeadlineTimerWorker`）；在 `bin/herdr-ctl.ts` 新增 `herdr-ctl review <subcmd>` 与 `reports <id>`。
  2. **模板协议切换**：重写 `templates/plane-worker.md`、`templates/app-worker.md`、`templates/review-worker.md`，改为首轮 `hc run --bg --json` 拉起 `<review_template>` 子终端、后续 `hc send` 复用两端 ID、报告原子落盘后回调主会话、验收通过或达轮次上限后由主会话本地校验并 push + 创建 MR。
  3. **会话树、日志归档与交付核对**：`src/hc.ts` 新增 `buildSessionTree`、`flattenSessionTree`、`hcReadLog`、`hcKill`；`src/cleanup.ts` 新增 `archiveBindingSessionLogs` 与 `cleanupBindingTerminals`（清理前先归档树节点日志并保留工单目录）；`src/gitlab.ts` 新增 `findDeliveredMr` 对账确认并在 `merge`/`close` 时先归档再回收会话树。
  4. **Bun 调度瘦身与数据库收窄**：`src/db.ts` 移除 `review_rounds` 建表与 `idx_review_rounds_binding` 索引定义，仅初始化 `work_bindings` 与 `review_notes`（保留 `work_bindings` 旧列、`PRAGMA user_version = 1` 及 `review_notes` 人工 MR 评论功能，不执行 `DROP TABLE` 或删列，兼容旧本地库）；`src/orchestrator.ts` 与 `src/patrol.ts` 移除验收池、`MAX_REVIEW_CONCURRENT` 及全部逐轮 SQLite 读写，改为工单级并发派发、GitLab 交付对账与排障终端保护。
  5. **Web 会话树与排障材料**：`src/web/dashboard.ts`、`src/web/dashboard.html` 与 `src/main.ts` 移除验收池，按 Herdr `address`/`parent` 渲染会话树（缺失 Agent 状态时降级显示存活/已退出）、暴露 `/api/reports/:id` 及 `/api/log/:id`（终端清理后回退读取归档日志）与复制 `hc attach` 入口。
  6. **里程碑 4（MR 评论返修与主会话空闲回收）**：
     - `src/config.ts` 与 `launchd/com.herdr.mac-daemon.plist.example` 新增 `WORKER_IDLE_TIMEOUT_SECONDS`（默认 `900`，`0` 表示立即回收）。
     - `src/review_protocol.ts` 扩展 `idle_window`、`mr_fix` 批次与 `resume-context.json` 续接记录；`src/cleanup.ts` 新增 `cleanupReviewerChildren` 与 `saveBindingResumeSnapshot`；`src/hc.ts` 新增 `hcRunBg` 检查 `first_message.sent`。
     - `src/orchestrator.ts`、`src/patrol.ts` 与 `src/gitlab.ts` 实现交付后立即回收 reviewer 并开启空闲窗口、按绑定串行处理空闲主终端 `hc send` 复用、到期归档回收（并发槽满时保留 `review_notes` 并允许回收空闲终端）、超时/退出后带续接资料从原 worktree 重拉、显式 `herdr-ctl review finish-mr-fix` 确认完成与重新计时、Bun 重启保留原 `deadline_at` 以及 MR 合并/关闭立即回收。
     - `templates/plane-worker.md`、`templates/app-worker.md`、`bin/herdr-ctl.ts`、`src/web/dashboard.ts`、`src/web/dashboard.html` 同步适配空闲保留倒计时、续接记录及 MR 评论展示。
   7. **里程碑 5（MR 评论批次独立验收）及阻塞修复**：
      - `src/review_protocol.ts` 实现批次独立状态文件（`batch-<batch_id>.json`）与锁定配置（`prepareMrFixBatch` / `activateMrFixBatch` / `abortPreparedMrFixBatch` 避免 `hc send`/`hc run` 前后读写竞态并支持精确回滚）、基线与范围判定（`resolveTrustedBaseline` / `evaluateBatchReviewScope` 支持 `reuse_pass` / `incremental` / `full_mr`）、主会话自驱选人（`selectReviewerCandidate`）、替换尝试（`replaceReviewAttempt`）、统一隔离校验（过期 `round`/`attempt`/`reviewer`/`sha` 零副作用，禁止重开终态批次，批次报告强校验 `META.Batch` 与 `META.Reviewer`）以及 `finishMrFixBatch` / `failMrFixBatch`（支持 `preservePending` 保留现场）。
      - `src/orchestrator.ts` 与 `src/patrol.ts` 统一 `reuse` 与 `respawn` MR 评论派发至同一批次独立验收闭环；修复主会话在评论批次中途退出/超时时不再静默恢复 `mr_open` 挂起评论，改为保存断点/日志并标 `needs_human=1`，以及原 worktree 缺失时保留待处理评论并显式标 `needs_human`。
      - `src/gitlab.ts` 修复已有 MR 返修 `working` 或活跃 `mr_fix` 期间 `open`/`reopen`/`update` 事件（含返修 push 触发的 `update`）仅同步元数据，不切回 `mr_open` 或清掉活跃 reviewer。
      - `templates/plane-worker.md`、`templates/review-worker.md`、`bin/herdr-ctl.ts`、`src/web/dashboard.ts` 与 `src/web/dashboard.html` 补齐批次指令、校验参数（`--sha`/`--reviewer`/`--old-reviewer`）、`Batch:` 元数据及看板批次展示（并完整保留 Flutter `app-worker` 相关规则）。
   8. **Agy Lazy MCP 与 `herdr-ctl` PATH 修复**：针对 `TPR-15` 实测 `t5m` 因未识别 `mcp-router-global` Lazy MCP 调用方式及 `$PATH` 缺少 `~/bin` 导致卡滞的问题，在 `templates/plane-worker.md`、`templates/app-worker.md`、`templates/review-worker.md` 与 `src/orchestrator.ts` 中明确使用 `call_mcp_tool(ServerName="mcp-router-global", ToolName=...)`（`workitem`/`state`/`page`/`workitem_comment`/`list_merge_requests`/`create_merge_request`/`create_merge_request_thread`）与 `"$HOME/bin/herdr-ctl"` 回退路径；同时更新 `install.sh` 软链 `$HOME/bin/herdr-ctl -> $HOME/.local/bin/herdr-ctl` 并在 `launchd/com.herdr.mac-daemon.plist.example` 的 `PATH` 中加入 `__HOME__/bin`。
   9. **reviewer 附属子终端递归清理修复**：针对真实 `TPR-15` 收尾时 reviewer `t5n` 移除了自身记录而留下其已结束辅助子终端 `t5p`（`check-test-pr-15-r1-a1`）的问题，在 `src/hc.ts` 新增精确 `buildSubtreeById`（兼容 `address` 和 `name` 作为 `parent`，不用名字前缀或 `cwd` 模糊匹配）、`isStrictDescendant` 与深层失败停止删祖先的 `removeSubtreePostOrder`；在 `src/review_protocol.ts` 与 `bin/herdr-ctl.ts` 新增 `cleanupReviewerSubtree` / `herdr-ctl review cleanup-reviewer`（严格校验证明目标归属指定或 `state.json` 中的主终端子树，拒绝跨树根/子终端且零 `kill`/`rm`；先归档全部节点日志、再严格后序 `kill`→`rm`，深层失败时保留祖先与 `state` 关联返回 `retryable: true`）；同步加固 `src/cleanup.ts`（`archiveBindingSessionLogs`、`cleanupReviewerChildren`、`cleanupBindingTerminals`），并更新 `templates/review-worker.md` 约束普通检查直接留在 reviewer shell 执行（保留完整 Flutter 规则）。
   10. **成对复用终端生命周期修正、列表失败护栏与批次提示词收口**：调整 `plane-worker` 与 `review-worker` 为成对跨 MR 评论批次复用，加固 `hc ls --all` 不可用时的防孤儿护栏，并收敛提示词使自动回收完全由 Bun 承担：
       - `src/review_protocol.ts`：`openIdleWindow` 保留 `reviewer_terminal_id`，`finishMrFixBatch` 同步写回最新的 `batch.reviewer_terminal_id`；`prepareMrFixBatch`（及 `activateMrFixBatch` 回退分支）优先继承上一批实际选中的 `state.mr_fix?.reviewer_terminal_id`（无记录时再回退首次交付的 `state.reviewer_terminal_id`）；`selectReviewerCandidate` 严格匹配当前主终端树下存活且空闲的子终端；
       - `src/orchestrator.ts`、`src/gitlab.ts`、`templates/plane-worker.md`、`templates/app-worker.md`、`templates/review-worker.md`：移除交付与批次回合中关于“不要清理/退出 reviewer/保留旧终端”的重复提示词，收尾仅交代完成命令并结束当前对话轮次（`review-worker.md` 正面说明「完成本轮后等待后续请求」）；并将复用流程集中到下一批评论的首次验收——先运行 `select-reviewer --worker "$HC_TERMINAL_ID"`（上一批 reviewer 可用时传 `--preferred`），`reuse` 直接从返回值取 `reviewer_id` 并 `hc send` 新 `Batch ID`、`R1/A1`、当前 `SHA` 与差异基线，无可用时才按 `suggested_name` 新建子终端（完整保留 Flutter 规则）；
       - `src/cleanup.ts`、`src/hc.ts`、`src/gitlab.ts`、`src/patrol.ts`、`src/orchestrator.ts`、`bin/herdr-ctl.ts`：仅在 0 秒回收、空闲超时、MR 合并/关闭或显式 `retry`/`clean` 回收 `plane-worker` 时才通过 `cleanupBindingTerminals`（支持 `excludeIds` 且先确定实际归属 `subtrees` 再归档与后序销毁）回收整棵子树；`RemoveSubtreeResult["failed"][number]["step"]` 扩展为 `"ls" | "kill" | "rm"`，`hc ls --all` 失败返回 `{ ok: false, failed: [{ address, step: "ls" }] }` 零 `kill`/`rm` 并移除裸回退与未用导出 `cleanupReviewerChildren`。`gitlab.ts` 的 `merge`/`close` 分支仅在整树回收成功后才写入 `recycled_at`；新增 `reapUnrecycledTerminalBindings` 接入 `patrolOnce` 与 `reconcileAndDispatchMrOpen` 末尾（复用同一 `terminals` 快照），对 `merged`/`closed` 且未 `recycled` 的绑定按实际归属补归档与后序回收，严格排除活跃/待人工树并跳过无 `state.json` 且无残留终端的历史单，不改写 MR/Plane 状态且不做数据库迁移，已回收单二次巡检零操作；`reapOrphanTerminals` 额外保护所有 `state=live` 终端名下的全部后代。
   11. **验证结果**：`bun run check` 构建通过（`src/main.ts` 20 modules / 168.75 KB 与 `bin/herdr-ctl.ts` 12 modules / 108.49 KB），`git diff --check` 无输出；`bash -n install.sh`、`plutil -lint launchd/com.herdr.mac-daemon.plist.example` 及隔离 `HOME` 安装软链演练通过；确认 `src/` 与 `bin/` 无 `review_rounds` / `idx_review_rounds_binding` / `cleanupReviewerChildren` 引用、提示词中无残留禁止短语、内存新库仅建两表（`user_version = 1`）；在隔离 `/tmp` 环境完成里程碑 1–5 既有验证、阻塞回归、跨树/失败保祖先清理测试、成对复用生命周期隔离验证、空闲判定与列表失败护栏回归（Reg A–C）、跨批次优先复用回归（子用例 1A–1C），以及 `merged`/`closed` 终态故障后巡检补回收隔离回归（Case 1–3：`merge` 遇 `hc ls --all` 失败或 `close` 遇深层 `rm` 失败保祖先后，分别由 `reapUnrecycledTerminalBindings`、`reconcileAndDispatchMrOpen` 及完整 `patrolOnce()` 恢复补归档并严格后序回收，保留活跃绑定与用户活树，无 `state.json` 历史单不建空目录，同会话名活跃树零触碰且二次巡检零操作）。部署、重启与真实工单/数据库操作不在本次范围。

### Design Intent (Why)

`plane-worker` 通过消息驱动 `review-worker` 逐轮验收，工单目录和 `herdr-ctl review` 协议记录请求与结果，用于消息去重、提交 SHA 校验和断点恢复。MR 交付后，主会话和 reviewer 一起进入有限的空闲窗口，后续评论可复用双方的上下文。回收主会话时统一归档并清理整棵树，MR 终结时回收失败可由巡检补做。`review_rounds` 尚未投入使用，因此移除新库的 DDL 与应用读写，旧本地库保留原结构。

### Change Stats

> 注：仓库当前尚无 commit（`main` unborn），以下统计为工作区相对 Git index（包含第一阶段保留基线与第二阶段实施）的累计改动，不含历史记录与执行计划文档本身。

- **Files changed**：18
- **Insertions**：5555
- **Deletions**：443

| File | +Added | -Removed |
| --- | ---: | ---: |
| `bin/herdr-ctl.ts` | 435 | 64 |
| `install.sh` | 4 | 2 |
| `launchd/com.herdr.mac-daemon.plist.example` | 44 | 2 |
| `src/cleanup.ts` | 307 | 4 |
| `src/config.ts` | 9 | 2 |
| `src/db.ts` | 41 | 10 |
| `src/gitlab.ts` | 422 | 23 |
| `src/hc.ts` | 319 | 8 |
| `src/main.ts` | 5 | 4 |
| `src/orchestrator.ts` | 619 | 117 |
| `src/patrol.ts` | 298 | 9 |
| `src/plane.ts` | 28 | 0 |
| `src/review_protocol.ts` | 2300 | 0 |
| `src/web/dashboard.html` | 295 | 70 |
| `src/web/dashboard.ts` | 200 | 38 |
| `templates/app-worker.md` | 22 | 12 |
| `templates/plane-worker.md` | 148 | 52 |
| `templates/review-worker.md` | 59 | 26 |

### Files Modified

- `src/review_protocol.ts` — 新增纯文件原子状态的工单验收协议、空闲窗口、MR 返修独立批次闭环、基线/增量/同 SHA 复用判定、优先继承上一批 reviewer 的 `prepareMrFixBatch` 与本主树严格过滤的 `selectReviewerCandidate`、替换尝试、归属校验且失败保留祖先/关联的 `cleanupReviewerSubtree`、续接记录、日志归档与单轮后台定时器
- `src/config.ts` — 新增 `ARTIFACTS_ROOT`、`WORKER_IDLE_TIMEOUT_SECONDS` 并移除 `MAX_REVIEW_CONCURRENT`
- `install.sh` — 安装 `$HOME/bin/herdr-ctl` 后自动软链至 `$HOME/.local/bin/herdr-ctl` 确保在默认 `PATH` 可见
- `launchd/com.herdr.mac-daemon.plist.example` — 在 `PATH` 中补充 `__HOME__/bin` 并保留 `WORKER_IDLE_TIMEOUT_SECONDS` 示例
- `src/db.ts` — 移除 `review_rounds` 建表与索引定义，仅初始化 `work_bindings` 与 `review_notes`
- `src/hc.ts` — 新增 `buildSubtreeById`、`isStrictDescendant`、`removeSubtreePostOrder`、`buildSessionTree`、`flattenSessionTree`、`hcReadLog`、`hcKill`、`hcRunBg` 并扩展 `HC_SNAPSHOT`；`RemoveSubtreeResult["failed"][number]["step"]` 扩展为 `"ls" | "kill" | "rm"`
- `src/cleanup.ts` — 新增递归子树归档、不误碰他树（支持 `excludeIds` 先确定实际归属 `subtrees` 再归档与后序删除）与失败保留祖先的 `cleanupBindingTerminals`（`hc ls --all` 不可用时直接返回 `step: "ls"` 可重试失败并零 `kill`/`rm`，无裸回退）、`saveBindingResumeSnapshot`、`archiveBindingSessionLogs`；移除未用导出 `cleanupReviewerChildren`
- `src/gitlab.ts` — 新增 `findDeliveredMr`，返修 `working` / 活跃 `mr_fix` 期间普通 `update` 仅同步元数据；首次 `open`/`reopen` 不清 reviewer 使其与主会话一同进入空闲窗口，仅在 0 秒或 `merge`/`close` 回收整树（且仅在回收成功后才写 `recycled_at`）
- `src/orchestrator.ts` — 精简为工单级调度与交付对账，将评论批次首轮选人与 `hc send` 复用（含 `--preferred`、新 `Batch ID`、`Round=1/Attempt=1`、当前 `SHA` 与差异基线）写入 `buildMrReviewBatchPrompt` 并移除交付/收尾的重复清理禁令；在 `reconcileAndDispatchMrOpen` 末尾复用同快照调用 `reapUnrecycledTerminalBindings` 补救终态未回收绑定；保留两阶段派发竞态保护、worktree 缺失保留评论与中途退出/超时现场保护
- `src/patrol.ts` — 超时兜底接入 `findDeliveredMr`、MR 返修超时区分状态与 `needs_human`/现场保护；新增 `reapUnrecycledTerminalBindings` 补救已 `merged`/`closed` 但当次回收失败的绑定（仅成功后标记 `recycled`、保护活跃与同名复用树、历史无终端单不建空目录、二次零操作）；孤儿清理保护所有活终端名下后代（含已结束旧 reviewer/辅助子终端）并后序清理无主孤儿
- `src/main.ts` — 注册只读路由 `GET /api/reports/:id`
- `src/web/dashboard.ts` — 快照增加 Herdr `session_tree` 与 `idle_window` / `mr_fix` / `last_passed_sha`，`/api/log/:id` 支持归档回退，`/api/reports/:id` 含 `batches`、续接记录与评论
- `src/web/dashboard.html` — 顶部移除验收池，展示会话树、MR 批次进度、空闲保留倒计时、续接记录、MR 评论与排障弹窗
- `bin/herdr-ctl.ts` — 新增零 SQLite 读写的 `review` 子命令族（含 `batch-scope`、`select-reviewer`、`replace-attempt`、`cleanup-reviewer` 人工 CLI、`finish-mr-fix`、`fail-mr-fix` 及 `--batch` 参数）、`reports <id>` 及复用 `cleanupBindingTerminals(row, hcLsAll())` 的 `retry`/`clean`
- `templates/plane-worker.md` — 改为首轮启动并复用 `review-worker`、收敛交付与批次回合收尾提示仅交代完成命令和结束对话轮次，将 `select-reviewer --worker "$HC_TERMINAL_ID"`（带 `--preferred`）与 `hc send <reviewer_id>`（传新 `Batch ID`、`Round=1`、`Attempt=1`、`SHA` 与差异基线）集中在下一批评论首次验收，补充 `mcp-router-global` Lazy MCP 调用约定与 `$HOME/bin/herdr-ctl` 回退路径
- `templates/app-worker.md` — 同步对齐第二阶段 `plane-worker` 协议、将复用流程集中到 MR 评论首次验收与收尾简化（保留完整 Flutter 规则）并保留 `mcp-router-global` / `$HOME/bin/herdr-ctl` 约定
- `templates/review-worker.md` — 改为交互式多轮只读验收、正面说明完成本轮后等待后续请求、支持 `Batch:` 元数据、增量 diff 基线、普通测试就地执行约束与聚合 `mcp-router-global` 说明，原子写报告并通过 `hc send` 回调主终端
- `docs/exec-plans/active/orchestrator-driven-review-loop.md` — 更新里程碑 1–5 进度与隔离验证结果
