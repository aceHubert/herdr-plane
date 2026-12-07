## [2026-12-04 16:22] | Task: Web 控制台与 Herdr 面板展示已结束的 AI 合并审核状态

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon
- **Runtime**：macOS（arm64）、Bun 1.4.5、Herdr 0.1.18
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> Web 控制台与 Herdr 原生面板在独立合并审核（`merge-reviewer`）结束后隐藏了 `[合并审核]` 一节，无法分辨哪些工单经过了 AI Review 及审核结果；直接复用 `loop_state.auto_review` 补充展示。

### Changes Overview

- **Scope**：Web 控制台 `src/web/dashboard.html`、Herdr 原生面板 `src/mod/api.ts` 与 `src/mod/panel.ts`、单元测试 `tests/auto-merge-dashboard.test.ts`。
- **Key Actions**：
  - `src/web/dashboard.html`、`src/mod/panel.ts`、`src/mod/api.ts`：
    - 新增 `hasAiReviewExecuted()` 与 `autoReviewBadge()`：精准判定是否实际调用过 `merge-reviewer`（`round > 0` 或 `history.length > 0` 或 `status` 为 `running`/`merged`/`changes_requested`），过滤未启动过审核的 `waiting` / `round=0` 的 `aborted` / `needs_human`，避免误标人工合并单。
    - 「附注」列新增 AI 审核结果标签：`AI 审核合并`（绿）、`AI 打回返修`（黄）、`AI 审核转人工`（橙）、`AI 审核中止`（灰）。
    - 「会话树 / 阶段」列：审核结束后保留 `[合并审核]` 结果摘要行（如 `[合并审核] AI 已合并 · R1 · <sha>`）。
    - `src/mod/api.ts` 为 `LoopState["auto_review"]` 补充可选 `history` 字段。
  - `tests/auto-merge-dashboard.test.ts`：补齐全部 4 种结束态的摘要与标签断言，以及 `waiting` / `round=0` 未跑过审核时的隐藏断言。
  - 验证结果：`bun run check`、`tsc --noEmit -p tsconfig.json`、`tsc --noEmit -p src/mod/tsconfig.json`、`bun run test`（176 项，0 fail）、`bun run mods` 与 `herdr-app check dist/herdr-mod` 全部通过。

### Design Intent (Why)

- `/api/status` 已完整透出 `state.json` 中的 `loop_state.auto_review`，无需改动 SQLite 表结构即可实时呈现所有历史及新工单的 AI 审核结果。
- 严格以是否实际调用过 `merge-reviewer` 作为判断依据，防止等待期人工直接合并或 CI 门禁失败的工单被误标为 AI Review。
- Web 控制台与 Herdr 原生面板保持 1:1 视觉与文案一致。

### Change Stats

- **Files changed**：4（不含本记录）
- **Insertions**：115
- **Deletions**：22

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/web/dashboard.html` | 41 | 8 |
| `src/mod/api.ts` | 1 | 0 |
| `src/mod/panel.ts` | 38 | 6 |
| `tests/auto-merge-dashboard.test.ts` | 35 | 8 |

### Files Modified

- `src/web/dashboard.html` — 新增 `.p-ai` 样式、`hasAiReviewExecuted`/`autoReviewBadge`，在附注列和会话树列展示已结束的 AI 合并审核结果。
- `src/mod/api.ts` — `LoopState["auto_review"]` 补充可选 `history` 字段。
- `src/mod/panel.ts` — 与 Web 控制台同步在附注列和 `[合并审核]` 一节展示已结束的 AI 审核结果。
- `tests/auto-merge-dashboard.test.ts` — 更新并补全已结束 AI 审核状态与未执行审核边界的单元测试。
