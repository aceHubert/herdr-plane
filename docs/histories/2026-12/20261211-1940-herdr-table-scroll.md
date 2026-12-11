## [2026-12-11 19:40] | Task: 修复队列横向滚动与会话节点换行

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6
- **Runtime**：macOS、Bun、Herdr
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main（基准 3fd8b62）

### User Query

> 表格缺少横向滚动条，右边列超出。会话树留宽一点，不要换行。

### Changes Overview

- 表头与数据行按相同的实际列宽排版，滚动区域直接包含全部列。视口不足时，表格底部常驻横向滚动条。
- 会话树最小宽度增至 420，每个节点的名称、状态、日志和复制按钮在同一行。过长名称和状态可以悬停查看。
- 构建和 Herdr 加载检查通过，211 项测试通过，1 项 systemd 验证跳过。本机浮窗截图验证了父子节点分别占一行，以及表格底部的滚动条。

### Design Intent (Why)

按滚动视口的实测宽度计算会话树可用空间，使表格的实际边界与全部列宽一致。为底部滚动条留出空间，避免遮挡最后一行。

### Change Stats

- **Files changed**：3
- **Insertions**：38
- **Deletions**：25

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 2 | 2 |
| `src/mod/panel.ts` | 34 | 21 |
| `src/mod/ui.ts` | 2 | 2 |

### Files Modified

- `src/mod/panel.ts` — 根据视口统一列宽，接入常驻横向滚动条，并让每个会话节点单行显示。
- `src/mod/ui.ts` — 对过长的会话状态使用省略号与悬停提示。
- `README.md` — 更新会话节点和横向滚动的使用说明。
