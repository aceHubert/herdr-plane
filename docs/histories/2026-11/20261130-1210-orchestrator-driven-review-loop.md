## [2026-11-30 12:10] | Task: orchestrator-driven-review-loop

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon (High)
- **Runtime**：macOS / Bun (`plane-herdr`)
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 执行 `docs/exec-plans/active/orchestrator-driven-review-loop.md` 定义的方案，按里程碑 1 到 6 顺序实施：严格遵循计划设定的状态机、数据库列与模板调整，逐里程碑更新进度记录，完成后运行 `bun run check` 验证，归档计划至 `docs/exec-plans/completed/` 并撰写变更历史。

### Changes Overview

- **Scope**：配置与数据库（`src/config.ts`、`src/db.ts`）、Agent 模板（`templates/*.md`）、hc/Plane/GitLab 访问层（`src/hc.ts`、`src/plane.ts`、`src/gitlab.ts`）、核心调度器与清理巡检（`src/orchestrator.ts`、`src/cleanup.ts`、`src/patrol.ts`）、Web 控制台与管理 CLI（`src/web/dashboard.ts`、`src/web/dashboard.html`、`bin/herdr-ctl.ts`）。
- **Key Actions**：
  1. **数据层与配置**：扩展 `ACTIVE_STATUSES` 为 `queued / working / publishing / mr_open`，`work_bindings` 补充 `trunk`、`review_round`、`review_error_count`、`verdict_path`、`fail_reason`、`needs_human`、`mr_url`、`pushed_at`、`working_started_at` 9 列，新增 `review_rounds` 表与索引，通过 `PRAGMA user_version = 1` 将历史 `running` 迁移为 `working`。
  2. **模板规范**：重写 `templates/plane-worker.md`、`templates/app-worker.md` 与 `templates/review-worker.md`，移除 worker 侧 `git push` 与建 MR 指令，统一为本地单 commit（首轮 `commit`，返修 `--amend --no-edit`）+ `/tmp/round-<ident>-<n>.done` 轮次标记；reviewer 基于 `git diff origin/<trunk>..HEAD` 验收并输出机读 `## VERDICT` / `## SUMMARY` / `## ISSUES` 报告。
  3. **主分支探测与 MR 创建**：`src/gitlab.ts` 新增 `detectTrunk`、`resolveGitlabProjectId` 与 `createMergeRequest`（含 409 幂等查询），`merge` 阶段按 `needs_human` 控制是否关单，收窄 Note Webhook 仅匹配 `mr_open`；`src/plane.ts` 新增 `commentPlaneWorkItem`；`src/hc.ts` 补齐 `makeAccName`、`hcLsAll`、`hcGetInfo`、`hcSend`、`hcKeys`、`hcRm` 及容错 `hcKillAndRm`。
  4. **状态机重构**：`src/orchestrator.ts` 拆分为 `dispatchWorking`、`validateSubmission`、`dispatchAcceptance`、`reconcileAcceptance`、`publishBinding` 五段主流程及 `dispatchMrReviewWakeup`，将验收作为 `working` 子事件由 orchestrator 驱动，并在通过或达上限（`needs_human=1`）后幂等执行 `git push` 与创建 MR。
  5. **兜底与终端回收**：`src/cleanup.ts` 抽出 `cleanupTmpArtifacts` 并一并回收 `acc-` 终端；`src/patrol.ts` 新增 `reapTimeoutBindings` 与 `reapOrphanTerminals`（清理 `state=finished` 且非活跃 `plane-`/`acc-` 前缀终端）。
  6. **控制台与 CLI**：`src/web/dashboard.ts`、`src/web/dashboard.html` 适配 `working` / `publishing`、验收并发池、逐轮验收弹窗与 MR 外链；`bin/herdr-ctl.ts` 更新 `ls` / `retry` / `clean` 并新增 `rounds <id>` 子命令。
  7. **验证结果**：`bun run check` 构建通过（`src/main.ts` 与 `bin/herdr-ctl.ts` 两个入口均零报错）；完成旧库幂等迁移、`detectTrunk`、`parseVerdictReport`、`findBlacklistedPaths`、`validateSubmission`、`statusSnapshot()` 及 `herdr-ctl ls / rounds` 脚本验证。

### Design Intent (Why)

将原本由 Agent 在上下文中自驱动的「push → 建 MR → 交叉验收」闭环上收至 Bun 守护进程（`orchestrator`）统一调度：worker 常驻单会话在本地通过 `--amend` 保持单一 commit，独立只读 reviewer 基于 `origin/<trunk>..HEAD` 输出机读结论，闭环结束才由 orchestrator 幂等执行 push 与创建 MR，避免人工评审与过期代码并行、进程崩溃导致状态丢失以及 finished 终端名占用的问题。

### Change Stats

以下统计覆盖核心源码、模板与管理 CLI 改动（另已将执行计划归档移至 `docs/exec-plans/completed/orchestrator-driven-review-loop.md`）：

- **Files changed**：14
- **Insertions**：1439
- **Deletions**：306

| File | +Added | -Removed |
| --- | ---: | ---: |
| `bin/herdr-ctl.ts` | 58 | 45 |
| `src/cleanup.ts` | 22 | 3 |
| `src/config.ts` | 7 | 1 |
| `src/db.ts` | 53 | 10 |
| `src/gitlab.ts` | 187 | 11 |
| `src/hc.ts` | 92 | 6 |
| `src/orchestrator.ts` | 665 | 92 |
| `src/patrol.ts` | 67 | 8 |
| `src/plane.ts` | 28 | 0 |
| `src/web/dashboard.html` | 131 | 39 |
| `src/web/dashboard.ts` | 64 | 19 |
| `templates/app-worker.md` | 7 | 9 |
| `templates/plane-worker.md` | 27 | 44 |
| `templates/review-worker.md` | 31 | 19 |

### Files Modified

- `src/config.ts` — 新增验收轮次、异常重拉、并发池及超时常量
- `src/db.ts` — 扩展 `ACTIVE_STATUSES`、`work_bindings` 新列、`review_rounds` 表与 `user_version=1` 迁移
- `src/hc.ts` — 补充 `acc-` 命名、`hcLsAll`、`hcGetInfo`、`hcSend`、`hcKeys`、`hcRm` 及容错 `hcKillAndRm`
- `src/plane.ts` — 新增 `commentPlaneWorkItem` 用于发布 MR 后回贴链接
- `src/gitlab.ts` — 实现主分支探测 `detectTrunk`、项目 ID 解析、`createMergeRequest`（含 409 幂等）及事件收窄
- `src/cleanup.ts` — 新增 `cleanupTmpArtifacts` 并在清理时同步回收 `acc-` 终端与临时标记
- `src/orchestrator.ts` — 重构为五段闭环状态机与 `mr_open` 人工评论唤醒
- `src/patrol.ts` — 新增 `working` 超时兜底与 `finished` 孤儿终端扫描回收
- `src/web/dashboard.ts` — 快照补充 `review` 并发池、逐轮验收数据及 `acc` 日志查询支持
- `src/web/dashboard.html` — 适配 `working` / `publishing` 状态、验收轮次列、逐轮详情弹窗与 MR 链接
- `bin/herdr-ctl.ts` — 适配新状态、增强 `retry`/`clean` 现场清理并新增 `rounds <id>` 子命令
- `templates/plane-worker.md` — 改为本地单 commit + round-done 常驻协议，移除 push 与建 MR 指令
- `templates/app-worker.md` — 同步对齐本地单 commit + round-done 协议并保留分端测试隔离规范
- `templates/review-worker.md` — 改为基于 `origin/<trunk>..HEAD` 验收并输出机读 `VERDICT`/`SUMMARY`/`ISSUES`
- `docs/exec-plans/completed/orchestrator-driven-review-loop.md` — 更新全 6 个里程碑进度记录并从 `active/` 归档至 `completed/`
