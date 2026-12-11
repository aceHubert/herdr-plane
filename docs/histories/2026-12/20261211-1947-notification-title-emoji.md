## [2026-12-11 19:47] | Task: 用 emoji 区分工单和 MR 通知标题

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6
- **Runtime**：macOS、Bun
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main（基准 3fd8b62）

### User Query

> 在标题前面加一个 emoji 来区分不同类型的通知。

### Changes Overview

八种事件的默认模板使用九个标题图标，分别标记普通待审核与需要人工审查的交付。飞书卡片、邮件及其他渠道沿用同一标题。回归断言覆盖九种标题，以及发送给飞书和邮件的实际标题字段。

### Design Intent (Why)

用户在消息列表里可以通过首个符号识别事件。图标写在模板首行，运营人员可以直接调整，也可以继续使用自定义模板。

### Change Stats

- **Files changed**：11
- **Insertions**：23
- **Deletions**：17

| File | +Added | -Removed |
| --- | ---: | ---: |
| `docs/notify.md` | 2 | 2 |
| `templates/notify/auto_merge_needs_human.md` | 1 | 1 |
| `templates/notify/blocked.md` | 1 | 1 |
| `templates/notify/closed.md` | 1 | 1 |
| `templates/notify/delivered.md` | 1 | 1 |
| `templates/notify/failed.md` | 1 | 1 |
| `templates/notify/fix_done.md` | 1 | 1 |
| `templates/notify/fix_needs_human.md` | 1 | 1 |
| `templates/notify/merged.md` | 1 | 1 |
| `tests/mr-notify.test.ts` | 12 | 6 |
| `tests/orchestrator.test.ts` | 1 | 1 |

### Files Modified

- `templates/notify/*.md` — 更新八个默认模板的标题。
- `tests/mr-notify.test.ts`、`tests/orchestrator.test.ts` — 校验渲染后和发送时的标题。
- `docs/notify.md` — 说明标题图标的配置位置。
