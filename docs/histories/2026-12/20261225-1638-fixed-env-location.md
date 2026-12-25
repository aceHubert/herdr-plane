## [2026-12-25 16:38] | Task: 统一守护进程和 CLI 的用户配置目录

### Execution Context

- **Agent ID**：Codex（write-ff19da3a3d，rev 13）
- **Base Model**：GPT-6
- **Runtime**：macOS，Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 让 CLI、后台服务和 macOS 前台启动器共用固定的 dotenv 配置，支持 XDG 路径、旧服务兼容、安装迁移与通知模板覆盖。暂缓本机迁移和重新部署。

### Changes Overview

- **Scope**：配置定位、服务生成、安装与卸载、启动入口、通知模板、测试和使用说明。
- **Key Actions**：按 HERDR_ENV_FILE、用户配置目录、旧服务文件的顺序加载，保留同目录 .env.local 覆盖。安装时按需移动配置并限制权限，保留现有文件和备份。通知按事件读取用户模板，缺失时使用内置模板。
- **验证**：`bun run check`、`node_modules/.bin/tsc --noEmit` 和三个 shell 脚本的语法检查通过。`bun run test` 共 283 项通过、1 项跳过、0 项失败。本机缺少 systemd-analyze。安装与迁移仅在临时目录中验证，未修改本机配置或运行中的服务。

### Design Intent (Why)

守护进程和主控终端可能从不同目录启动。为避免 Bun 预先导入其他项目的环境变量，启动入口显式禁用自动加载。旧版 Linux 的 env 不支持 -S，安装时用 shell 启动脚本为 CLI 传递 --no-env-file。已安装的 bundle 仅用构建时记录的仓库路径提示旧配置残留。

### Change Stats

相对 `584516d` 统计，排除本记录。

- **Files changed**：21
- **Insertions**：306
- **Deletions**：81

| File | +Added | -Removed |
| --- | ---: | ---: |
| `.env.example` | 5 | 4 |
| `AGENTS.md` | 4 | 2 |
| `LINUX.md` | 8 | 2 |
| `README.md` | 28 | 14 |
| `docs/notify.md` | 10 | 2 |
| `install.sh` | 38 | 10 |
| `package.json` | 3 | 3 |
| `scripts/gen-service.ts` | 6 | 4 |
| `scripts/install-herdr-templates.ts` | 3 | 3 |
| `src/config.ts` | 4 | 8 |
| `src/env-file.ts` | 31 | 3 |
| `src/launchd.ts` | 3 | 0 |
| `src/systemd.ts` | 3 | 1 |
| `start-plane-herdr.command` | 10 | 9 |
| `templates/README.md` | 2 | 2 |
| `tests/env-file.test.ts` | 36 | 1 |
| `tests/install-script.test.ts` | 96 | 6 |
| `tests/launchd.test.ts` | 3 | 1 |
| `tests/mr-notify.test.ts` | 8 | 4 |
| `tests/systemd.test.ts` | 3 | 1 |
| `uninstall.sh` | 2 | 1 |

### Files Modified

- `src/env-file.ts`、`src/config.ts` — 统一查找顺序、权限提醒和通知模板目录。
- `scripts/gen-service.ts`、`scripts/install-herdr-templates.ts`、`src/launchd.ts`、`src/systemd.ts` — 使用固定路径，向服务传递自定义 XDG 目录。
- `install.sh`、`uninstall.sh`、`start-plane-herdr.command`、`package.json` — 迁移与保留配置，统一各启动入口。
- `tests/env-file.test.ts`、`tests/install-script.test.ts`、`tests/launchd.test.ts`、`tests/systemd.test.ts`、`tests/mr-notify.test.ts` — 覆盖查找顺序、服务参数、通知回退、隔离迁移及跨目录 CLI。
- `.env.example`、`AGENTS.md`、`README.md`、`LINUX.md`、`docs/notify.md`、`templates/README.md` — 更新首次配置、迁移和自定义模板说明。
