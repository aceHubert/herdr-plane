## [2026-12-07 19:22] | Task: 修复安装脚本吞掉失败与 herdr-ctl 空库报错

### Execution Context

- **Agent ID**：CodeBuddy Code
- **Base Model**：MiniMax-M4
- **Runtime**：macOS（pro2，HubertdeMacBook-Pro-2）；另在 pro（hubertdeMacBook-Pro.local，macOS）上验证过安装
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 部署到 pro 时发现两个问题：`install.sh` 会吞掉失败（bun 1.3.5 读不了 `bun.lock`，第一次安装没产出任何 bundle，脚本却打印「安装完成」并以 0 退出）；`herdr-ctl ls` 在守护进程首次启动前报 `no such table: work_bindings`。直接修改。

### Changes Overview

- **Scope**：`install.sh`、管理 CLI `bin/herdr-ctl.ts`、队列 `src/db.ts`。
- **Key Actions**：
  - `install.sh`：把 `bun install --frozen-lockfile` 与两处 `bun build` 从 `&&` 链里拆成独立的 `if ... else ... exit 1`，失败时向 stderr 说明原因并中止；`ln -sf` 也去掉 `&&` 链。依赖安装失败时不再继续打包，打包失败时不再生成 plist，也不会再打印「安装完成」。
  - `src/db.ts`：把 `initDb()` 里的三条 `CREATE TABLE IF NOT EXISTS` 抽成导出的 `createTables(target)`，`initDb()` 改为调用它；`user_version` 迁移逻辑原样保留、仍只由守护进程执行。
  - `bin/herdr-ctl.ts`：`openDb()` 改为导出并调用 `createTables(db)`，守护进程首次启动前（库为空或文件不存在）不再报 `no such table: work_bindings`。
  - 新增 `tests/install-script.test.ts`（3 例：用假 bun/git 运行 `install.sh`，验证依赖安装失败、daemon 打包失败、herdr-ctl 打包失败三种情况都以 1 退出且不打印「安装完成」）与 `tests/herdr-ctl-db.test.ts`（2 例：空库上 `ls` 的查询正常返回空结果且 stderr 不含 `no such table`；已有库上的数据与 `user_version=2` 不被回退）。
  - 验证：`bash -n install.sh` 通过；`bun run check` 退出 0；`bun run test` 180 通过 0 失败（改动前为 175 通过 0 失败，新增 5 例）。另外手动用假 bun 复现了「前两步成功、第三步失败」的情形，确认脚本确实走到第三步才以 1 退出。

### Design Intent (Why)

`&&` 链左侧命令失败时整条语句的退出状态由右侧决定，`set -e` 因此不会中止脚本；`install.sh` 会带着空的 `~/bin` 继续生成指向不存在文件的 plist，并以 0 退出，把故障推迟到 `launchctl bootstrap` 之后才暴露。改成显式 `if` 后任何一步失败都立即中止，且报错里带上失败的步骤名。

`herdr-ctl` 的 `openDb()` 只做了 `SELECT 1` 探活，没有建表。守护进程首次启动前库文件为空，所有读 `work_bindings` 的命令都会抛 `SQLiteError`。直接复制建表语句会造成两处 schema 漂移，因此从 `src/db.ts` 抽出共用的 `createTables()`；`CREATE TABLE IF NOT EXISTS` 是幂等的，不会改动已有库的数据，迁移仍只由守护进程执行以免 CLI 擅自改结构。

`src/db.ts` 原本就在 `herdr-ctl` 的静态导入图里（经 `src/gitlab.ts`），新增的 `createTables` 导入不引入额外的模块级副作用。

### Change Stats

- **Files changed**：5
- **Insertions**：201
- **Deletions**：15

| File | +Added | -Removed |
| --- | ---: | ---: |
| `install.sh` | 23 | 8 |
| `bin/herdr-ctl.ts` | 4 | 1 |
| `src/db.ts` | 14 | 6 |
| `tests/install-script.test.ts` | 88 | 0 |
| `tests/herdr-ctl-db.test.ts` | 72 | 0 |

### Files Modified

- `install.sh` — 依赖安装与两处打包改为显式判断，失败即中止并说明原因
- `bin/herdr-ctl.ts` — `openDb()` 导出并补建表结构，空库不再报错
- `src/db.ts` — 抽出 `createTables(target)` 供守护进程与 CLI 共用
- `tests/install-script.test.ts` — 新增：`install.sh` 三种失败路径的退出码与输出断言
- `tests/herdr-ctl-db.test.ts` — 新增：`openDb()` 在空库与已有库上的行为断言
