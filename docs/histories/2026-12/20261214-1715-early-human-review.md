## [2026-12-14 17:15] | Task: 新需求与 MR 评论返修在验收受阻时当轮转人工

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6
- **Runtime**：macOS、Bash、Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 使用方案 A。开发 Agent 先复核验收意见，仅剩项目内无法解决的阻塞时结束验收循环。首次交付创建需人工审查的 MR，后续每批 MR 评论修改及其复验也适用提前结束规则。

### Changes Overview

- **Scope**：开发与验收模板、调度提示词、交付通知、说明文档与回归测试。
- **Key Actions**：调度器共用每轮复核规则。确认无可修项时，首次交付保留本轮 SHA 和失败报告，按 `--verdict fail --needs-human` 交付。已有 MR 的返修带当前批次 ID 执行 `fail-mr-fix`，保留本地提交和本批报告，不覆盖原 MR。新的评论仍能发起独立批次。
- **验证**：`git diff --check` 和 `bun --bun run check` 通过。串行测试达到 60 秒限制，改用 `bun --bun run test --parallel=3`，249 项通过，0 项失败，本机缺少 `systemd-analyze` 跳过 1 项。使用临时 Git 仓库、模拟 Webhook 和模拟终端验证首轮失败交付、自动审核拦截，以及同一 MR 的两批评论分别在首轮和第二轮转人工，未调用真实业务服务。

### Design Intent (Why)

由开发 Agent 结合需求、代码和检查结果判断是否还有可修项。移除未提交草稿中的跨轮文本和文件路径比对，避免在首轮已明确受阻时额外重试，也避免误判同一文件中的不同缺陷。保留原有协议、轮次上限和交付校验。

### Change Stats

以接手时的工作区为基准，不含本记录。移除草稿后 `src/review_protocol.ts` 与 HEAD 一致。

- **Files changed**：10
- **Insertions**：189
- **Deletions**：170

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 6 | 1 |
| `src/orchestrator.ts` | 9 | 5 |
| `src/review_protocol.ts` | 0 | 137 |
| `templates/herdr/app-worker.md` | 8 | 2 |
| `templates/herdr/plane-worker.md` | 20 | 14 |
| `templates/herdr/review-worker.md` | 3 | 3 |
| `templates/notify/delivered.md` | 1 | 1 |
| `tests/dispatch-working.test.ts` | 60 | 0 |
| `tests/mr-notify.test.ts` | 8 | 7 |
| `tests/orchestrator.test.ts` | 74 | 0 |

### Files Modified

- `README.md` — 说明首次人工交付与已有 MR 返修的区别。
- `src/orchestrator.ts` — 同步首次交付和批次返修的调度提示词。
- `src/review_protocol.ts` — 移除草稿的重复阻塞检测。
- `templates/herdr/app-worker.md` — 明确 App 验收缺少外部条件时的处理方式。
- `templates/herdr/plane-worker.md` — 增加返修前复核与提前交付规则。
- `templates/herdr/review-worker.md` — 要求记录受阻证据和人工处理条件，避免重复尝试。
- `templates/notify/delivered.md` — 移除所有人工交付均已达到轮次上限的表述。
- `tests/dispatch-working.test.ts` — 验证调度指令及首轮转人工后 MR 绑定和自动审核状态。
- `tests/mr-notify.test.ts` — 验证首轮受阻通知和问题摘要。
- `tests/orchestrator.test.ts` — 验证同一 MR 的连续评论批次、不同验收轮次和本批通知摘要。
