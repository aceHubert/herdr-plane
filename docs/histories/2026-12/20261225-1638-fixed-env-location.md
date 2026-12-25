## [2026-12-25 16:38] | Task: 统一守护进程和 CLI 的用户配置目录

### Execution Context

- **Agent ID**：Codex（write-ff19da3a3d，rev 13、14）
- **Base Model**：GPT-6
- **Runtime**：macOS，Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 让 CLI、后台服务和 macOS 前台启动器共用 dotenv 配置。开发机将配置留在仓库，服务器或前台启动的 Mac 推荐用固定路径。安装时只选取文件，迁移由用户手动执行。

### Changes Overview

- **Scope**：配置定位、服务生成、安装与卸载、启动入口、通知模板、测试和使用说明。
- **Key Actions**：安装时优先使用 XDG 固定路径，其次选仓库根 .env。生成的 plist 或 unit 记录所选绝对路径，配置文件原地保留。运行时依次按 HERDR_ENV_FILE、固定路径、服务文件加载，同目录 .env.local 可覆盖个别键。通知按事件读取用户模板，缺失时使用内置模板。
- **验证**：`bun run check`、`node_modules/.bin/tsc --noEmit` 和 shell 语法检查通过。第 14 轮 `bun run test` 共 286 项通过、1 项跳过、0 项失败。本机缺少 systemd-analyze。临时目录中验证两种配置位置、两者缺失、前台启动和跨目录 CLI。

### Design Intent (Why)

守护进程和主控终端可能从不同目录启动。为避免 Bun 预先导入其他项目的环境变量，启动入口显式禁用自动加载。旧版 Linux 的 env 不支持 -S，安装时用 shell 启动脚本为 CLI 传递 --no-env-file。已安装的 bundle 仅用构建时记录的仓库路径提示两处配置并存。

第 14 轮取消了第 13 轮的自动迁移，方便开发机直接编辑 Git 忽略的项目配置。仓库根路径由安装脚本确定，CLI 无需查找调用目录的 .env。

### Change Stats

相对 `584516d` 统计第 13、14 轮累计改动，排除本记录和其他任务。第 14 轮相对 `2305fe8` 单独统计为 11 个文件，新增 143 行，删除 78 行。

- **Files changed**：21
- **Insertions**：372
- **Deletions**：82

| File | +Added | -Removed |
| --- | ---: | ---: |
| `.env.example` | 6 | 4 |
| `AGENTS.md` | 6 | 2 |
| `LINUX.md` | 10 | 2 |
| `README.md` | 44 | 14 |
| `docs/notify.md` | 10 | 2 |
| `install.sh` | 26 | 10 |
| `package.json` | 3 | 3 |
| `scripts/gen-service.ts` | 6 | 4 |
| `scripts/install-herdr-templates.ts` | 3 | 3 |
| `src/config.ts` | 4 | 8 |
| `src/env-file.ts` | 37 | 3 |
| `src/launchd.ts` | 3 | 0 |
| `src/systemd.ts` | 3 | 1 |
| `start-plane-herdr.command` | 13 | 10 |
| `templates/README.md` | 2 | 2 |
| `tests/env-file.test.ts` | 36 | 1 |
| `tests/install-script.test.ts` | 144 | 6 |
| `tests/launchd.test.ts` | 3 | 1 |
| `tests/mr-notify.test.ts` | 8 | 4 |
| `tests/systemd.test.ts` | 3 | 1 |
| `uninstall.sh` | 2 | 1 |

### Files Modified

- `src/env-file.ts`、`src/config.ts` — 统一查找顺序、权限提醒和通知模板目录。
- `scripts/gen-service.ts`、`scripts/install-herdr-templates.ts`、`src/launchd.ts`、`src/systemd.ts` — 记录所选配置路径，向服务传递自定义 XDG 目录。
- `install.sh`、`uninstall.sh`、`start-plane-herdr.command`、`package.json` — 原地选取配置，统一各启动入口。
- `tests/env-file.test.ts`、`tests/install-script.test.ts`、`tests/launchd.test.ts`、`tests/systemd.test.ts`、`tests/mr-notify.test.ts` — 覆盖查找顺序、服务参数、通知回退、原地安装及跨目录 CLI。
- `.env.example`、`AGENTS.md`、`README.md`、`LINUX.md`、`docs/notify.md`、`templates/README.md` — 更新首次配置、迁移和自定义模板说明。
