## [2026-12-12 14:45] | Task: 失败与需人工通知明确展示阶段并附带具体验收问题摘要

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon
- **Runtime**：macOS 本地开发与测试（`bun run check`、`bun run test`）
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 1. 所以有2个问题需要处理，在哪个阶段失败的，现在没有体现出来，错误的具体原因没够具体
> 2. 原因：worker_exited:developing:exited 这种原因也不具体，也需要转换成具体原因

### Changes Overview

- **Scope**：工单/MR 通知上下文组装（`src/mr-notify.ts`）、通知模板（`templates/notify/*.md`）、通知单测（`tests/mr-notify.test.ts`）
- **Key Actions**：
  - 在 `src/mr-notify.ts` 中新增 `extractReviewIssues`、`formatFailReason`、`extractLatestLogTail`、`resolveStageLabel`、`resolveReportPath`，只读本地验收报告与归档终端日志，不增加数据库字段或网络请求。
  - 在 `buildContext` 中将 `fail_reason` 机器码（如 `worker_exited:developing:exited`、`stall_timeout:*`、`mr_fix_needs_human:*`、`repo_not_found` 等）转为中文说明（括注原码），并新增 `stage`、`review.issues`、`failDetail`（优先 `last_error`，回退最新归档终端日志末尾 6 行，自动去除 ANSI 转义）、`autoReview.feedback` 变量及对应条件标志。
  - 更新 `delivered.md`、`fix_needs_human.md`、`auto_merge_needs_human.md`、`failed.md`，明确标注失败阶段并直接呈现具体阻塞问题、终端末尾输出或审核意见摘要。
  - 在 `tests/mr-notify.test.ts` 中补充单元测试；`bun run check` 与 `bun run test`（223 tests across 50 files）全部通过。

### Design Intent (Why)

此前 `delivered`（`needs_human=1`）只提示「验收第 N 轮仍未通过，已达轮次上限，请人工审查」，既未说明是本地验收阶段（`review-worker`）失败且已跳过自动合并，也未展示具体阻塞项，容易误以为是 `auto-reviewer` 失败而去空的 MR 评论区排查。本次直接复用本地已落盘的验收报告与 `state.json` 补齐阶段标识与问题摘要，通知卡片即可定位根因。

### Change Stats

- **Files changed**：6
- **Insertions**：340
- **Deletions**：7

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/mr-notify.ts` | 185 | 4 |
| `templates/notify/delivered.md` | 6 | 1 |
| `templates/notify/fix_needs_human.md` | 9 | 0 |
| `templates/notify/auto_merge_needs_human.md` | 5 | 1 |
| `templates/notify/failed.md` | 6 | 1 |
| `tests/mr-notify.test.ts` | 129 | 0 |

### Files Modified

- `src/mr-notify.ts` — 新增阶段中文映射、`fail_reason` 中文翻译、本地报告 `## ISSUES` 提取与最新归档终端日志末尾提取
- `templates/notify/delivered.md` — `needsHuman` 分支标注本地验收阶段（跳过自动合并）、展示问题摘要与排查命令
- `templates/notify/fix_needs_human.md` — 增加返修阶段说明、现场信息与问题摘要
- `templates/notify/auto_merge_needs_human.md` — 明确独立合并审核阶段并按需展示审核意见
- `templates/notify/failed.md` — 增加失败阶段说明、中文原因与终端末尾现场信息
- `tests/mr-notify.test.ts` — 补充阶段标识、报告问题提取、`fail_reason` 翻译与终端日志末尾提取单测
