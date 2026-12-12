## [2026-12-12 15:17] | Task: 人工介入后恢复原 MR 的独立审核

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6
- **Runtime**：macOS，Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 实现验收失败仍提交 MR 后的人工介入与自动审核恢复流程，并更新文档。

### Changes Overview

- **Scope**：GitLab 评论、审核调度与巡检、CLI、验收状态及操作手册。
- **Key Actions**：支持人工返修验收通过后自动恢复、独立恢复评论和本机恢复命令。保留工单绑定、原始结论和审核历史，隔离上一轮终端，限制本地工作树只能安全快进。构建、类型与差异检查通过，测试 245 项通过，macOS 跳过 1 项 systemd 校验。使用临时 Git 远端和模拟服务，未操作真实 MR。

### Design Intent (Why)

修复返修通过后旧人工标记仍阻断审核的问题。人工介入后可对原提交重开审核，自动打回继续使用原轮次上限。恢复命令只进入等待，后续仍须通过目标分支同步、CI 和独立审核。

### Change Stats

- **Files changed**：13
- **Insertions**：734
- **Deletions**：59

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 32 | 5 |
| `bin/herdr-ctl.ts` | 33 | 2 |
| `docs/exec-plans/completed/resume-auto-review.md` | 40 | 0 |
| `docs/notify.md` | 5 | 0 |
| `src/auto-review-resume.ts` | 133 | 0 |
| `src/db.ts` | 5 | 0 |
| `src/gitlab.ts` | 30 | 8 |
| `src/orchestrator.ts` | 37 | 15 |
| `src/patrol.ts` | 3 | 7 |
| `src/review_protocol.ts` | 7 | 4 |
| `tests/auto-review-resume.test.ts` | 278 | 0 |
| `tests/orchestrator.test.ts` | 43 | 18 |
| `tests/patrol.test.ts` | 88 | 0 |

### Files Modified

- `README.md`、`docs/notify.md` — 恢复操作、权限边界、验证及排障。
- `docs/exec-plans/completed/resume-auto-review.md` — 计划、决策和验证记录。
- `bin/herdr-ctl.ts` — 恢复命令、帮助和审核终端校验。
- `src/auto-review-resume.ts`、`src/db.ts` — 复用恢复检查、工作树快进与队列事务。
- `src/gitlab.ts` — 识别控制评论，防止重复交付重新置回人工状态。
- `src/orchestrator.ts`、`src/patrol.ts` — 消费恢复命令，统一返修收口。
- `src/review_protocol.ts` — 新审核周期与原有裁决历史分离。
- `tests/auto-review-resume.test.ts`、`tests/orchestrator.test.ts`、`tests/patrol.test.ts` — 验证恢复、重复投递、并发变化与拒绝路径。
