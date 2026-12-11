## [2026-12-11 18:59] | Task: 修复 Herdr 队列长文本跨列重叠

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6
- **Runtime**：macOS、Bun、Herdr
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main（基准 9df81b9）

### User Query

> 队列表格的列文字超出后会叠加，使用省略号和 tooltip。

### Changes Overview

- 单元格限制自身绘制边界。文本按可用宽度显示省略号，悬停提示使用完整原文。IDENT、仓库名保留首尾，MR 保留点击操作。
- 构建和 Herdr 加载检查通过。全量测试 211 项通过，1 项依赖 systemd 的用例跳过。安装后在原生面板复验，长工单标识和仓库名都在各自列内显示。

### Design Intent (Why)

由原生渲染器按字体和实际列宽处理省略，使不同缩放比例下的长值都能留在列内。保留标识末尾有助于区分同一项目前缀的不同工单。

### Change Stats

- **Files changed**：2
- **Insertions**：19
- **Deletions**：13

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/mod/panel.ts` | 12 | 11 |
| `src/mod/ui.ts` | 7 | 2 |

### Files Modified

- `src/mod/panel.ts` — 约束行列绘制范围，为工单、仓库、工作区和会话节点等文本设置省略方式。
- `src/mod/ui.ts` — 复用原生省略和悬停提示，并约束长附注的宽度。
