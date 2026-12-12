## [2026-12-12 11:52] | Task: 固定 Herdr 面板计时宽度

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6.3 Astra
- **Runtime**：macOS、Bun、Herdr
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main（基准 33711ea）

### User Query

> 顶栏计时放在右侧信息组第一位，页脚左右对齐，固定数字宽度，避免读秒变化时界面闪动。

### Changes Overview

- 顶栏左侧显示图标和标题，右侧信息组以「X秒前更新」开头，接着显示 App 池、普通池和审核池。页脚左侧显示调度、分页和工作区信息，右侧显示运行时长和快照时间。
- 用固定宽度的等宽数字显示计时，标签和单位成组排列。工单时间和空闲倒计时也约束在各自的显示区域。
- 已安装到本机 Herdr，连续截图确认计时变化时相邻文字位置稳定。构建与面板加载检查通过，全量测试 211 项通过，1 项 systemd 验证跳过。

### Design Intent (Why)

给数字预留固定空间，避免数字进位时触发相邻内容移动或换行。页脚的计时组在窄面板中可以整体换行。

### Change Stats

- **Files changed**：1
- **Insertions**：26
- **Deletions**：13

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/mod/panel.ts` | 26 | 13 |

### Files Modified

- `src/mod/panel.ts` — 调整顶栏、页脚和队列表格中的计时布局。
