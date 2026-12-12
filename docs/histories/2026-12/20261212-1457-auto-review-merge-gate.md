## [2026-12-12 14:57] | Task: 审核前合入目标分支，合并后回收工作树

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6.3 Astra
- **Runtime**：macOS、Bun、Git
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main（基准 fd38fb0，按本次开始前的工作区内容统计）

### User Query

> 先把最新目标分支合入 MR 源分支，成功后审核新提交，冲突转人工。合并后删除工单 worktree。

### Changes Overview

- 调度器核对 GitLab 可合并状态、提交和分支，在临时工作树合入最新目标分支，复核后推送到工单分支。等待新提交的 CI 和延时条件通过，再启动独立审核。
- 检测到冲突或合并失败即停止，转人工并发送通知。只有 GitLab 确认合并成功才进入合并收口。
- 工单工作树回收单独记录，巡检补偿清理失败的已合并绑定。保留脏工作树、身份不符及已复用的目录。
- 构建、类型检查和差异检查通过。全量测试 239 项通过，1 项 systemd 验证跳过。Git 操作在临时仓库执行，GitLab 与 hc 由测试模拟。

### Design Intent (Why)

让审核对象包含目标分支的最新改动。推送产生的新提交需要独立检查 CI。合并后分别确认终端和 Git 工作树的回收结果，使终端提前退出或 Git 暂时拒绝删除时仍有机会释放磁盘空间。

### Change Stats

- **Files changed**：20
- **Insertions**：973
- **Deletions**：267

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 10 | 2 |
| `bin/herdr-ctl.ts` | 63 | 39 |
| `docs/exec-plans/completed/auto-review-merge-gate.md` | 41 | 0 |
| `src/cleanup.ts` | 60 | 10 |
| `src/gitlab.ts` | 53 | 39 |
| `src/merge-target.ts` | 78 | 0 |
| `src/orchestrator.ts` | 122 | 140 |
| `src/patrol.ts` | 8 | 5 |
| `src/review_protocol.ts` | 2 | 0 |
| `src/worktree.ts` | 32 | 20 |
| `tests/auto-merge-ci-gate.test.ts` | 2 | 0 |
| `tests/auto-merge-ci-skipped.test.ts` | 2 | 1 |
| `tests/auto-merge-cli.test.ts` | 30 | 2 |
| `tests/auto-merge-failures.test.ts` | 2 | 1 |
| `tests/auto-merge-orchestrator.test.ts` | 13 | 8 |
| `tests/auto-merge-same-sha.test.ts` | 2 | 0 |
| `tests/auto-merge-target-gate.test.ts` | 182 | 0 |
| `tests/merge-target.test.ts` | 95 | 0 |
| `tests/merged-worktree-cleanup.test.ts` | 125 | 0 |
| `tests/review_protocol.test.ts` | 51 | 0 |

### Files Modified

- `src/merge-target.ts`、`src/worktree.ts` — 复用工作树核验，创建临时合并提交并安全推送。
- `src/orchestrator.ts`、`src/gitlab.ts`、`bin/herdr-ctl.ts` — 覆盖审核前状态判断、推送复核、失败转人工和合并确认。
- `src/cleanup.ts`、`src/patrol.ts`、`src/review_protocol.ts` — 记录实际回收状态，补偿历史工作树。
- `tests/` — 用临时仓库和模拟服务验证冲突、抢占、旧流水线、合并后的返修与回收。
- `README.md`、`docs/exec-plans/completed/auto-review-merge-gate.md` — 记录调度流程、部署条件和验证结果。
