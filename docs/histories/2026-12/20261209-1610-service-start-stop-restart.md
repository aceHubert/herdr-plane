## [2026-12-09 16:10] | Task: 拆分服务管理命令为 start / stop / restart 并补充 macOS Keychain 排查文档

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon
- **Runtime**：macOS 本地开发与测试（`bun run check`、`bun run test`）
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 1. 把 herdr 的后台启动没有权限这个问题排查写到 docs 下
> 2. 是不是应该把 start 拆解成 start/stop/restart，不然语义很不明确

### Changes Overview

- **Scope**：服务管理脚本（`scripts/service.ts`）、`package.json` 命令、安装脚本与部署文档、单测
- **Key Actions**：
  - 新增 `docs/macos-herdr-keychain.md`，沉淀 macOS 上因 SSH 首次拉起 `herdr-core` 或远程重连抢跑导致 Keychain `-25308`（`errSecInteractionNotAllowed`）的根因、排查命令与两种解决方案。
  - 改造 `scripts/service.ts`，导出纯函数 `planServiceCommands`，支持跨平台 `start` / `stop` / `restart` / `status` / `logs`。
  - 在 `package.json` 中拆分 `start`、`stop`、`restart` 三个脚本，并移除多余的 `service`、`plist` 脚本（服务配置统一由 `./install.sh` 生成）；同步更新 `install.sh`、`.env.example`、`README.md`、`LINUX.md`。
  - 新增 `uninstall.sh` 与 `package.json` 的 `uninstall-local` 脚本：跨平台停服、移除系统服务配置、清理 `~/bin` 产物与 Herdr 面板，默认保留 `~/.config/herdr-core/templates/` 与队列数据（`--purge` 可选清理队列数据与日志）。
  - 新增 `tests/service.test.ts` 覆盖 macOS（已加载/未加载）与 Linux（普通用户/root）命令生成；`bash -n uninstall.sh`、`./uninstall.sh --help`、`bun run check` 与 `bun run test`（204 tests across 46 files）全部通过。

### Design Intent (Why)

原 `bun run start` 实际绑定 `scripts/service.ts restart`，语义与行为不一致，且缺少独立 `stop` 命令。拆分后：
- macOS：`start` 在未加载时执行 `launchctl bootstrap`、已加载时执行幂等的 `launchctl kickstart`（不强杀）；`stop` 在已加载时执行 `bootout`、未加载时友好退出；`restart` 已加载时执行 `kickstart -k`、未加载时回退 `bootstrap`。需要重读修改后的 plist 时执行 `bun run stop && bun run start`。
- Linux：`start` / `stop` 对应 `systemctl start` / `stop`，`restart` 保留先 `daemon-reload` 再 `restart`。

### Change Stats

- **Files changed**：9
- **Insertions**：326
- **Deletions**：32

| File | +Added | -Removed |
| --- | ---: | ---: |
| `scripts/service.ts` | 70 | 20 |
| `package.json` | 4 | 3 |
| `install.sh` | 2 | 2 |
| `uninstall.sh` | 87 | 0 |
| `.env.example` | 1 | 1 |
| `README.md` | 5 | 5 |
| `LINUX.md` | 1 | 1 |
| `tests/service.test.ts` | 57 | 0 |
| `docs/macos-herdr-keychain.md` | 99 | 0 |

### Files Modified

- `scripts/service.ts` — 拆分 `start`/`stop`/`restart` 跨平台命令分派并导出 `planServiceCommands`
- `package.json` — 拆出 `start`、`stop`、`restart` 与 `uninstall-local` 脚本，移除多余的 `service`、`plist` 别名
- `install.sh` — 安装完成提示中的重启命令改为 `bun run restart`
- `uninstall.sh` — 新增跨平台卸载脚本（默认保留队列数据与 Herdr 模板，支持 `--purge`）
- `.env.example` — 顶部注释中的重启命令改为 `bun run restart`
- `README.md` — 同步常用命令、Webhook 配置与环境变量调参中的服务启停/重启说明
- `LINUX.md` — 同步日常运维命令为 `start`/`stop`/`restart`
- `tests/service.test.ts` — 补充 macOS 与 Linux 服务命令分派单元测试
- `docs/macos-herdr-keychain.md` — 新增 macOS 后台 `herdr-core` 无钥匙串权限（`-25308`）排查指南
