## [2026-12-25 14:06] | Task: 精简会话树并将模板移入悬停提示

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6
- **Runtime**：macOS，Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 会话树太占空间。把 Worker 任务名和执行模式用作树节点标题，模板名放进悬停提示。

### Changes Overview

- **Scope**：Herdr 面板和 Web 控制台的会话树、渲染测试与使用说明。
- **Key Actions**：每个终端一行，标题展示任务名和执行模式，悬停时只显示模板名。用细线连接子树，状态和操作靠右。根节点显示直属子会话数，点击可折叠，数据刷新后保留选择。阶段和空闲倒计时共用一行。
- **验证**：先用两个 Worker 复现旧面板多出两行，再验证展开三行、折叠一行、不同工单和根会话状态隔离、日志和接管目标。构建、类型检查、`git diff --check` 与 Herdr 加载检查通过。全量测试 263 项通过，0 项失败，缺少 systemd-analyze 跳过 1 项。
- **安装**：仅更新本机 Mod，安装前自动备份 panel.js 和 ui.js。已在 Herdr 实时窗口确认标题、模板悬停提示、分支线和操作对齐。Web 已构建，未部署或重启守护进程。
- **14:14 追加调整**：按要求去掉提示中重复的名称、模式与轮次，缺少模板时不显示提示。两端 9 项相关测试、构建和 Herdr 加载检查通过，已重新安装并核对本机 panel.js。

### Design Intent (Why)

同一工单的 Worker 经常共用模板。将能区分任务的名称和模式放到标题，让用户能直接定位终端，减少重复行。折叠只隐藏子节点，保留验收、路径和恢复操作。

### Change Stats

按本轮开始时的工作区统计，不含历史记录和构建产物。

- **Files changed**：6
- **Insertions**：261
- **Deletions**：68

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 1 | 1 |
| `src/mod/panel.ts` | 60 | 26 |
| `src/mod/ui.ts` | 5 | 7 |
| `src/web/dashboard.html` | 80 | 32 |
| `tests/auto-merge-dashboard.test.ts` | 74 | 2 |
| `tests/herdr-mod-switch.test.ts` | 41 | 0 |

### Files Modified

- `README.md` — 说明会话标题、悬停和折叠交互。
- `src/mod/panel.ts` — 实现单行节点、分支线、标题提示和折叠。
- `src/mod/ui.ts` — 使用定宽的状态圆点和文本。
- `src/web/dashboard.html` — 同步 Web 树布局和交互。
- `tests/auto-merge-dashboard.test.ts` — 验证 Web 节点渲染、转义和折叠。
- `tests/herdr-mod-switch.test.ts` — 验证 Mod 行数、提示、折叠和操作目标。
