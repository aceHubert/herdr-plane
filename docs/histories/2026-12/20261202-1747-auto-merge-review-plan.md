## [2026-12-02 17:47] | Task: 独立审核与自动合并 MR 执行计划与全量实施

### Execution Context

- **Agent ID**：Antigravity（里程碑 1 计划） / Kiro（里程碑 2–6 实施）
- **Base Model**：Gemini 4 Neon (High) / amazon-ergo
- **Runtime**：macOS / Bun
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 讨论让 Agent 自动合并 MR：新增可通过纯全局开关启用的独立审核 Agent（合并者视角、独立模型、完全零信任不复用 `review-worker`），由 Agent 直接处理并支持轮次上限、等 CI 完成、独立 GitLab Token（缺省复用 `GITLAB_TOKEN`）、统一延时介入（默认 5 分钟）以及中途人工 `merged`/`closed` 时立即 kill 运行中的审核 Agent；先写执行文档并把流转流程图补充到 `README.md`，随后按执行计划实施里程碑 2–6。
>
> 实施期间补充 Dashboard 方案 A 与精简规则：不新增列，在「会话树 / 阶段」列内上下分区；顶栏仅开启时显示审核池；下半块仅在独立审核运行中显示，不展示 waiting/延时倒计时；审核记录与 `mrv-` 归档日志留在「报告/材料」弹窗。

### Changes Overview

- **Scope**：执行计划、配置、GitLab API、state.json 协议、终端生命周期、调度器、CLI、Herdr/通知模板、Web Dashboard、文档与全量测试。
- **Key Actions**：
  - 里程碑 1：创建执行计划，补充 `README.md` 独立审核与自动合并 Mermaid 流程图。
  - 里程碑 2：新增 `AUTO_MERGE_*`、`GITLAB_MERGE_TOKEN`、`MERGE_REVIEW_TEMPLATE` 等配置；实现 MR/CI/人类活动查询、审核评论、带 SHA 原子合并，以及 merge/close 事件对 `auto_review` 的中止联动。
  - 里程碑 3：`state.json` 新增 `auto_review` 原子状态协议；新增 `mrv-` 命名、归档、清理、巡检保护与孤儿回收；实现 `herdr-ctl mr merge|request-changes|escalate` 写前 DB/GitLab/人类活动复核，并扩展 `ls/reports`。
  - 里程碑 4：实现 `reconcileAutoMergeReview`：持久化统一延时、CI 并行门禁、同仓串行、顶级 `mrv-` 拉起、Webhook 丢包轮询 kill、打回注入返修、超限/CI 失败/冲突/超时/异常转人工与停摆提醒。
  - 里程碑 5：新增零信任 `merge-reviewer` 模板与 `auto_merge_needs_human` 默认通知；Dashboard 采用方案 A，仅在审核中显示 `mrv-` 下半块，顶栏按开关显示审核池，补齐阻塞聚合、审核耗时/超时进度、日志自动刷新与离线日志防串读。
  - 里程碑 6：补齐 config/GitLab/协议/CLI/调度/清理/巡检/通知/Dashboard 全路径测试；`bun run check`、`bunx tsc --noEmit`、`bun run test` 全绿（137 tests / 34 files），计划移至 `completed/`。
  - 追加修复 4 个边界：启动宽限与 `live+done` 防抖提醒；关闭开关后继续监督运行中/残留 `mrv-`；`merged` 后 Webhook 丢失立即补收口；`herdr-ctl mr merge` 写前复核 Draft/冲突/CI。
  - 修复真实 E2E CI 边界：`skipped`/`manual` 且 `mergeable` 的终态 Pipeline 放行，`ci_must_pass` 或明确不可合并转人工，统一由 `evaluateMergeReviewCiGate` 判定。
  - 修复合并体验：`herdr-ctl mr merge` 先合并成功再发通过评论；合并/评论 API 失败均将真实错误写入 `auto_review.needs_human`，避免误导评论与 running 卡死。

### Design Intent (Why)

以独立合并者视角做完全零信任复验，避免复用 `review-worker` 结论造成自证通过；通过 `herdr-ctl mr` 封装独立 Token 与写前竞态复核，既让 Agent 直接合并/打回/升级，又避免明文 Token 进入 Prompt。所有逐轮审核状态只落 `state.json`，保持 SQLite 精简；延时、轮次与终端 ID 持久化以跨守护进程重启。Dashboard 仅呈现运行中审核，避免 waiting 与历史状态干扰，历史审计统一留在报告/材料弹窗。

### Change Stats

- **Files changed**：35
- **Insertions**：3948
- **Deletions**：68

| File | +Added | -Removed |
| --- | ---: | ---: |
| `docs/exec-plans/completed/auto-merge-review-agent.md` | 187 | 0 |
| `docs/exec-plans/tech-debt-tracker.md` | 1 | 1 |
| `.env.example` | 22 | 2 |
| `README.md` | 61 | 11 |
| `bin/herdr-ctl.ts` | 372 | 7 |
| `docs/notify.md` | 4 | 1 |
| `install.sh` | 1 | 0 |
| `src/cleanup.ts` | 66 | 2 |
| `src/config.ts` | 13 | 2 |
| `src/gitlab.ts` | 306 | 2 |
| `src/hc.ts` | 11 | 1 |
| `src/mr-notify.ts` | 11 | 0 |
| `src/orchestrator.ts` | 740 | 7 |
| `src/patrol.ts` | 26 | 4 |
| `src/review_protocol.ts` | 187 | 0 |
| `src/web/dashboard.html` | 78 | 11 |
| `src/web/dashboard.ts` | 41 | 5 |
| `templates/README.md` | 5 | 3 |
| `templates/herdr/merge-reviewer.md` | 52 | 0 |
| `templates/notify/auto_merge_needs_human.md` | 8 | 0 |
| `tests/cleanup.test.ts` | 9 | 1 |
| `tests/config.test.ts` | 35 | 0 |
| `tests/dashboard.test.ts` | 1 | 1 |
| `tests/hc.test.ts` | 10 | 5 |
| `tests/mr-notify.test.ts` | 2 | 2 |
| `tests/patrol.test.ts` | 3 | 1 |
| `tests/auto-merge-cli.test.ts` | 201 | 0 |
| `tests/auto-merge-dashboard.test.ts` | 276 | 0 |
| `tests/auto-merge-failures.test.ts` | 112 | 0 |
| `tests/auto-merge-gitlab.test.ts` | 166 | 0 |
| `tests/auto-merge-orchestrator.test.ts` | 353 | 0 |
| `tests/auto-merge-same-sha.test.ts` | 77 | 0 |
| `tests/auto-review-protocol.test.ts` | 104 | 0 |
| `tests/auto-review-supervision.test.ts` | 277 | 0 |
| `tests/auto-merge-ci-gate.test.ts` | 27 | 0 |
| `tests/auto-merge-ci-skipped.test.ts` | 103 | 0 |

> 注：`templates/README.md` 仅统计本任务新增的独立审核/通知模板说明；并行的 worker 模型切换改动及其余 3 个模板文件、README 的 Kiro 信任提示、`merge-reviewer.md` 的 command 调整见 `20261202-1818-switch-worker-templates.md` 及并行任务，未计入本记录。

### Files Modified

- `docs/exec-plans/completed/auto-merge-review-agent.md` — 执行计划归档，里程碑 1–6 全部完成并记录验证结果。
- `docs/exec-plans/tech-debt-tracker.md` — 记录真实 GitLab 测试工单端到端联调待补。
- `.env.example`、`src/config.ts` — 独立审核/合并配置与默认值。
- `README.md`、`docs/notify.md` — 自动合并流程、环境变量、通知事件与模板说明。
- `src/gitlab.ts` — 独立 Merge Token、MR/CI/人类活动查询、评论、原子合并与事件联动。
- `src/review_protocol.ts` — `auto_review` 状态、历史、延时与裁决原子读写。
- `src/hc.ts`、`src/cleanup.ts`、`src/patrol.ts` — `mrv-` 命名、清理、归档、保护与孤儿回收。
- `src/orchestrator.ts` — `reconcileAutoMergeReview` 全状态机与人工抢占 kill；`confirmDeliveredMr` 补齐无 `state.json`/`state.delivery` 时的 `ensureLoopStateForBinding` 与 `mr.sha` 兜底初始化 `auto_review`。
- `bin/herdr-ctl.ts` — `mr merge|request-changes|escalate` 与 `ls/reports` 展示。
- `src/mr-notify.ts`、`templates/notify/auto_merge_needs_human.md` — 独立审核转人工通知。
- `templates/herdr/merge-reviewer.md`、`install.sh`、`templates/README.md` — 零信任独立审核模板与安装说明。
- `src/web/dashboard.ts`、`src/web/dashboard.html` — 方案 A 上下分区、审核池、阻塞聚合、运行中状态/耗时、日志刷新与防串读。
- `tests/` — 新增独立审核全路径测试（含启动宽限、done 防抖、关闭开关监督、merged 补收口、CLI 写前门禁、skipped/manual CI 终态、合并顺序与写失败转人工等边界），并同步更新 config、GitLab、清理、巡检、通知、Dashboard 等既有测试。
