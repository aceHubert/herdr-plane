## [2026-12-25 16:44] | Task: 跨工作区复用控制台标签页

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6
- **Runtime**：macOS，Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 在控制台右侧添加 keep，做成全局的，不需要区分工作区。

### Changes Overview

- **Scope**：Herdr 控制台弹窗顶栏、测试与使用说明。
- **Key Actions**：在关闭按钮左侧增加 `↗ keep`。首次点击在当前工作区新建标签页，携带筛选、分页和显式固定的服务地址。任一工作区已有控制台窗格时，显示 `↗ go to` 并聚焦已有窗格。
- **验证**：先复现跨区重复新建，再用模拟宿主验证新建参数、跨区聚焦、关闭浮层和移除标签页后按钮恢复。全量测试 284 项通过、1 项跳过、0 项失败，构建、类型检查、差异检查和 Herdr 加载检查通过。已备份并更新本机 Mod，实机确认按钮位置，未在远程工作区新建测试标签页。

### Design Intent (Why)

沿用 Herdr 预览栏的操作方式。直接查询 Herdr 的所有窗格，避免按工作区重复新建，也无需额外保存可能失效的窗格编号。已打开的控制台保留自己的查看进度。

### Change Stats

- **Files changed**：3
- **Insertions**：54
- **Deletions**：2

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 1 | 0 |
| `src/mod/panel.ts` | 24 | 1 |
| `tests/herdr-mod-switch.test.ts` | 29 | 1 |

### Files Modified

- `README.md` — 说明保留和跳转行为。
- `src/mod/panel.ts` — 增加浮层按钮与跨工作区复用逻辑。
- `tests/herdr-mod-switch.test.ts` — 覆盖按钮显示、新建标签页和全局跳转。
