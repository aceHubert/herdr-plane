## [2026-12-12 14:55] | Task: 验收与审核结果展示统一使用 Emoji 标识

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon
- **Runtime**：macOS 本地开发与测试（`bun run check`、`bun run test`）
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 把所有的验收结果的地方用emoji 替换 PASS 这种写法，很看一眼看清结论

### Changes Overview

- **Scope**：通知模板（`templates/notify/`）、Agent 模板（`templates/herdr/plane-worker.md`）、管理 CLI（`bin/herdr-ctl.ts`）、Web 控制台（`src/web/dashboard.html`）、Herdr 面板（`src/mod/panel.ts`）与相关单测
- **Key Actions**：
  - 保留底层机读协议（`report-*.md` 的 `## VERDICT`、`state.json` 枚举与 CLI 参数）不变，面向人展示的验收与审核结论统一使用 `✅ 通过` / `✅ 已合并`、`❌ 未通过`、`🔁 打回返修`、`⚠️ 需人工`、`⏹️ 已中止`。
  - 更新 `delivered.md`、`fix_done.md`、`fix_needs_human.md`、`auto_merge_needs_human.md` 与 `plane-worker.md` 的 MR 描述规范。
  - 在 `bin/herdr-ctl.ts` 的 `cmdReports` 中新增 `formatVerdictBadge()`，格式化交付结论、独立审核历史与最近有效通过记录。
  - 更新 `src/web/dashboard.html` 与 `src/mod/panel.ts` 中的 AI 审核标签与摘要映射。
  - 同步更新 `tests/auto-merge-dashboard.test.ts` 与 `tests/mr-notify.test.ts` 断言；`bun run check` 与 `bun run test`（239 tests across 53 files）全部通过。

### Design Intent (Why)

裸英文 `PASS` / `FAIL` / `merged` / `changes_requested` 在通知卡片、MR 描述、CLI 输出和面板中视觉辨识度低。在严格保持机读协议兼容的前提下，将所有人眼阅读的验收/审核结论统一加上语义化 Emoji，一眼即可分辨结论。

### Change Stats

- **Files changed**：10
- **Insertions**：45
- **Deletions**：30

| File | +Added | -Removed |
| --- | ---: | ---: |
| `bin/herdr-ctl.ts` | 19 | 4 |
| `src/web/dashboard.html` | 8 | 8 |
| `src/mod/panel.ts` | 4 | 4 |
| `templates/notify/delivered.md` | 2 | 2 |
| `templates/notify/fix_done.md` | 1 | 1 |
| `templates/notify/fix_needs_human.md` | 1 | 1 |
| `templates/notify/auto_merge_needs_human.md` | 1 | 1 |
| `templates/herdr/plane-worker.md` | 1 | 1 |
| `tests/auto-merge-dashboard.test.ts` | 4 | 4 |
| `tests/mr-notify.test.ts` | 4 | 4 |

### Files Modified

- `bin/herdr-ctl.ts` — `cmdReports` 新增 `formatVerdictBadge()`，用 Emoji 展示交付与独立审核结论
- `src/web/dashboard.html` — Web 控制台 AI 审核标签与摘要增加 Emoji 标识
- `src/mod/panel.ts` — Herdr 面板 AI 审核标签与摘要增加 Emoji 标识
- `templates/notify/delivered.md` — 验收通过/未通过行增加 `✅` / `❌`
- `templates/notify/fix_done.md` — 返修完成行增加 `✅`
- `templates/notify/fix_needs_human.md` — 返修未完成行增加 `❌`
- `templates/notify/auto_merge_needs_human.md` — 原因行增加 `⚠️`
- `templates/herdr/plane-worker.md` — 约定 MR 描述中的 `## Agent 验收摘要` 使用 `✅ 通过` / `❌ 未通过`
- `tests/auto-merge-dashboard.test.ts` — 同步更新 Dashboard Emoji 标签断言
- `tests/mr-notify.test.ts` — 同步加强通知 Emoji 结论断言
