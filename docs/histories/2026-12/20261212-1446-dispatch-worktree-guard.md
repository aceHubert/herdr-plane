## [2026-12-12 14:46] | Task: 工作树准备失败时阻止开发会话启动

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6.3 Astra
- **Runtime**：macOS、Bun、Git
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main（基准 fd38fb0）

### User Query

> Agent 拉取失败后会直接在 master 分支开发。

### Changes Overview

- 调度器先拉取指定的远程主分支，使用该提交创建工单工作树，校验路径、仓库、分支和 HEAD 后才在该目录启动开发会话。
- 准备失败时记录失败阶段并转人工。重跑、清理及同名 MR 事件均保护未接管的工作区。
- 在临时仓库中使用模拟 hc、签名 Plane 工单及 GitLab 事件验证派发。构建、类型检查通过，全量测试 222 项通过，1 项 systemd 验证跳过。

### Design Intent (Why)

此前开发会话在主仓启动，Agent 负责拉取并创建工作树。将这两步前移到派发阶段，使拉取失败时有明确的停止点，也让同名分支或目录中的已有改动可以保留。

### Change Stats

- **Files changed**：11
- **Insertions**：443
- **Deletions**：43

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 15 | 5 |
| `bin/herdr-ctl.ts` | 6 | 3 |
| `docs/exec-plans/completed/dispatch-worktree-guard.md` | 40 | 0 |
| `src/cleanup.ts` | 8 | 0 |
| `src/gitlab.ts` | 5 | 4 |
| `src/orchestrator.ts` | 38 | 29 |
| `src/worktree.ts` | 71 | 0 |
| `templates/herdr/app-worker.md` | 3 | 1 |
| `templates/herdr/plane-worker.md` | 2 | 1 |
| `tests/dispatch-working.test.ts` | 135 | 0 |
| `tests/worktree.test.ts` | 120 | 0 |

### Files Modified

- `src/worktree.ts`、`src/orchestrator.ts` — 准备并核验工作树，指定开发会话的启动目录。
- `bin/herdr-ctl.ts`、`src/cleanup.ts`、`src/gitlab.ts` — 保护未接管工作区和同名分支。
- `templates/herdr/app-worker.md`、`templates/herdr/plane-worker.md` — 开工前核对现场，异常时停止。
- `tests/dispatch-working.test.ts`、`tests/worktree.test.ts` — 验证远端提交、失败分支、重试和派发流程。
- `README.md`、`docs/exec-plans/completed/dispatch-worktree-guard.md` — 记录流程、升级方式与验证结果。
