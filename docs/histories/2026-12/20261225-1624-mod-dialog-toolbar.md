## [2026-12-25 16:24] | Task: 加宽控制台，支持点击外部关闭并添加任务入口

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6
- **Runtime**：macOS，Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 加宽 Mod 弹窗，点击外侧空白区域可以关闭。Herdr 顶栏将放大镜放在文件前，任务入口放在手机前。

### Changes Overview

- **Scope**：控制台和服务设置对话框、本机个人顶栏、回归测试与使用说明。
- **Key Actions**：将控制台改为 1480 × 780 的原生居中对话框，移除设置框的外部点击限制。日志和报告沿用原有行为。
- **本机安装**：备份并更新 plane-herdr 和个人 t3-tabs。为 herdr-t3-files 布局新增任务清单图标，通过 mod.open 打开控制台。顶栏文件独立于仓库的安装脚本，不计入下表。未重启守护进程。
- **验证**：旧配置下回归测试失败，修改后全量 279 项通过、1 项跳过、0 项失败。加宽后复跑面板测试 7 项通过。构建、类型检查、SVG 校验及两个 Mod 加载检查通过。原版和修改版顶栏均有同一条重载异步任务警告。
- **实机检查**：核对顶栏排列，点击任务图标打开控制台，确认右侧列可见，点击外侧遮罩关闭并保留文件侧栏。

### Design Intent (Why)

由 Herdr 处理遮罩和对话框层级，避免给标签页或固定布局注册全局点击事件。控制台居中后不再支持浮窗拖动。增加的宽度用于容纳各列和会话树。

### Change Stats

- **Files changed**：4
- **Insertions**：18
- **Deletions**：6

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 2 | 1 |
| `src/mod/mod.json` | 1 | 1 |
| `src/mod/panel.ts` | 2 | 3 |
| `tests/herdr-mod-switch.test.ts` | 13 | 1 |

### Files Modified

- `README.md` — 补充对话框的关闭方式。
- `src/mod/mod.json` — 调整控制台的类型和宽度。
- `src/mod/panel.ts` — 允许点击设置框外部关闭。
- `tests/herdr-mod-switch.test.ts` — 校验四类对话框的宿主参数。
