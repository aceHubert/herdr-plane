## [2026-12-25 13:57] | Task: 修复工单池、仓库平台与 worktree 显示

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6
- **Runtime**：macOS，Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 根据主控与 Worker 架构调整 Web 和 Mod，修正旧并发池数据、恢复 worktree 路径并解释平台一直显示「识别中」的原因。仅在本机安装 Mod。

### Changes Overview

- **Scope**：只读状态接口、Web 控制台、Herdr 面板、共享会话查询、测试与使用说明。
- **Key Actions**：统一展示工单池和按开关显示的审核池。首次查询不到终端快照时显示未知。仓库平台使用平台提示，General 显示为「通用」。各状态均可查看并复制已登记路径，排队和已确认回收的路径另加标注。
- **验证**：`bun run check`、`node_modules/.bin/tsc --noEmit`、`bun run build` 和 `git diff --check` 通过。沙箱禁止监听本机端口，获准后在沙箱外重跑 `bun run test`，261 项通过，0 项失败，缺少 systemd-analyze 跳过 1 项。
- **本机安装**：`bun run mods` 备份并更新 3 个文件，安装目录与 9 个构建文件逐一比对一致。沙箱外执行 `herdr-app check dist/herdr-mod` 通过。在实时面板核对到工单池 0/3，两条活跃工单分别为 MR 待审和交付受阻，均显示通用、路径和复制按钮。Web 只构建，未替换或重启本机守护进程。

### Design Intent (Why)

旧 Mod 仍读取已移除的分池字段和 is_app，导致缺失字段被显示为零或「识别中」。两端还将路径限制在异常工单。改为直接读取统一工单池和仓库平台提示，工单槽位与审核终端查找复用调度器逻辑。路径显示依据工单记录，避免把终端回收误当成工作树回收。

### Change Stats

以本次修改前的工作区为基准，排除已有架构改动、构建产物和本记录。

- **Files changed**：10
- **Insertions**：242
- **Deletions**：92

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 5 | 1 |
| `src/mod/api.ts` | 3 | 1 |
| `src/mod/panel.ts` | 36 | 24 |
| `src/orchestrator-session.ts` | 17 | 1 |
| `src/orchestrator.ts` | 1 | 14 |
| `src/web/dashboard.html` | 25 | 16 |
| `src/web/dashboard.ts` | 17 | 23 |
| `tests/auto-merge-dashboard.test.ts` | 53 | 1 |
| `tests/dashboard.test.ts` | 22 | 3 |
| `tests/herdr-mod-switch.test.ts` | 63 | 8 |

### Files Modified

- `README.md` — 说明显示规则和 Mod 独立升级步骤。
- `src/mod/api.ts` — 描述未知占用和工作树回收时间。
- `src/mod/panel.ts` — 调整并发池、仓库平台、会话和路径复制。
- `src/orchestrator-session.ts` — 提供共享的审核终端查询。
- `src/orchestrator.ts` — 引用移出的查询函数，保持调度行为。
- `src/web/dashboard.html` — 同步 Web 展示和复制操作。
- `src/web/dashboard.ts` — 复用调度计数和审核查询，透出工作树回收记录。
- `tests/auto-merge-dashboard.test.ts` — 验证审核计数、路径转义、平台与缺值展示。
- `tests/dashboard.test.ts` — 验证首帧计数、过滤和路径回收标记。
- `tests/herdr-mod-switch.test.ts` — 模拟宿主检查池、平台、路径和复制行为。
