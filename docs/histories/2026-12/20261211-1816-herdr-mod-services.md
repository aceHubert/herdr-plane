## [2026-12-11 18:16] | Task: Herdr 面板多服务切换

### Execution Context

- **Agent ID**：Codex
- **Base Model**：GPT-6
- **Runtime**：macOS、Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main（基准 58267be）

### User Query

> herdr mod 中应该添加支持多个服务配置，可以切换

### Changes Overview

- 面板可添加、编辑、测试、删除和切换服务，重启后保留选择，升级后沿用原地址。
- 切换时从第一页重新查询并建立推送连接，已打开的工单日志和报告继续读取原服务。
- `bun run check` 和 `herdr-app check dist/herdr-mod` 通过。全量测试 211 项通过，1 项依赖 Linux systemd 的测试跳过。
- 经用户确认，`bun run mods` 已更新本机面板。安装文件与构建产物逐一匹配，安装目录通过 Herdr 首屏检查。

### Design Intent (Why)

规范化后的服务地址同时用于去重和识别数据来源。服务列表与当前选择写入同一份 Herdr 共享配置，所有普通面板同步切换。显式设置地址的布局仍可同时观察不同服务。

### Change Stats

- **Files changed**：10
- **Insertions**：462
- **Deletions**：138

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 8 | 6 |
| `src/mod/api.ts` | 2 | 2 |
| `src/mod/panel.ts` | 35 | 30 |
| `src/mod/services.ts` | 68 | 0 |
| `src/mod/settings.ts` | 125 | 75 |
| `src/mod/state.ts` | 38 | 19 |
| `src/mod/viewer.ts` | 8 | 5 |
| `tests/herdr-mod-switch.test.ts` | 116 | 0 |
| `tests/herdr-mod.test.ts` | 2 | 1 |
| `tests/herdr-services.test.ts` | 60 | 0 |

### Files Modified

- `README.md` — 面板使用方法及固定地址的布局行为。
- `src/mod/api.ts` — 守护进程地址校验与主机名加端口的输入格式。
- `src/mod/panel.ts` — 当前服务入口、切换时重连及过期请求处理。
- `src/mod/services.ts` — 服务配置读取、校验和更新规则。
- `src/mod/settings.ts` — 服务管理、连接测试及启用操作。
- `src/mod/state.ts` — 服务列表持久化与按地址隔离的近期快照。
- `src/mod/viewer.ts` — 日志、报告与各自来源服务绑定。
- `tests/herdr-mod-switch.test.ts` — 延迟响应、过期握手与跨服务弹窗的回归测试。
- `tests/herdr-mod.test.ts` — 主机名加端口及非法地址的测试。
- `tests/herdr-services.test.ts` — 配置迁移、保存、切换及删除回退测试。
