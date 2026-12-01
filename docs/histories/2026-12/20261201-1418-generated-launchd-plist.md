## [2026-12-01 14:18] | Task: LaunchAgent plist 自动生成，配置迁入 .env

### 执行上下文

- **Agent**：Kiro
- **模型**：claude-opus-5.5
- **运行环境**：macOS、Bun 1.4.5
- **Git 作者**：hubert <hubert@lejian.com>
- **分支**：`main`

### 用户诉求

> 把 plist 重构成自动生成，参考 codex-cliproxy。把环境变量配置在 .env 中并排除。写一个 .env.example 用于注释。

### 变更摘要

- 新增 `src/launchd.ts`，参考 codex-cliproxy `apps/gateway/src/launchd.ts` 渲染 plist：XML 转义、稳定 bun 路径解析（仅在版本相同时从 nvm 换到 `~/.bun/bin` 等稳定入口）。
- 新增 `scripts/gen-launchd.ts`，生成 `~/Library/LaunchAgents/com.herdr.mac-daemon.plist`。plist 只注入 `PATH`、`HOME`、`HERDR_ENV_FILE`。`install.sh` 改为调用它，缺少 `.env` 时直接退出。
- 新增 `src/env-file.ts`，`src/config.ts` 启动时用 dotenv 加载 `HERDR_ENV_FILE` 指向的 `.env`，已有环境变量优先。生成脚本同样用 `dotenv.parse` 读取 `EXTRA_PATH` 等键。新增运行时依赖 `dotenv`，由 `bun build` 打进单文件产物，`install.sh` 构建前执行 `bun install --frozen-lockfile`。终端里的 `herdr-ctl` 从已安装 plist 读取同一路径，删除原先从 plist 逐键解析的 `plistEnv`。
- `.env` 同目录存在 `.env.local` 时一并加载，优先级为已有环境变量 > `.env.local` > `.env`（dotenv 多路径，先出现的值生效）。生成脚本按同一优先级读取 `EXTRA_PATH` 等键，`[ready]` 日志列出实际加载的文件。
- 新增带注释的 `.env.example`。`.env` 加入 `.gitignore`。本机原 `launchd/com.herdr.mac-daemon.plist` 的全部取值迁入 `.env`（权限 600）后删除该文件与 `.plist.example`。
- 守护进程 `[ready]` 日志追加实际加载的 `.env` 路径。`bun run check` 增加生成脚本的构建，新增 `bun run plist`。
- 验证：`bun run check`、`bash -n install.sh` 通过；生成到临时路径的 plist 经 `plutil -lint` 通过；在 `/tmp` 下设置 `HERDR_ENV_FILE`、以及伪造 HOME 只放 plist 两种方式加载 `config`，`HOST`、`SEARCH_ROOTS`、workspace、`GITLAB_URL` 与迁移前一致；dotenv 解析覆盖引号 JSON、`export`、行尾注释与空值；外部 `PORT` 覆盖 `.env` 的值；临时目录验证 `.env.local` 覆盖 `.env`、外部变量覆盖二者、无 `.env.local` 时只加载 `.env`。
- `tsconfig.json` 的 `include` 加入 `scripts`，修复编辑器中 `Bun` 无类型。顺带修复 `tsc` 报出的两处既有错误：`herdr-ctl reports` 的 MR 批次列表原先输出 `- undefined`，改为显示 `batch_id`、`mode`、`status` 与轮次；`cleanupReviewer` 返回类型的 `step` 补上 `"ls"`，与 `src/hc.ts` 一致。`bunx tsc -p .` 零错误。
- 2026-12-01 15:35 执行 `./install.sh` 并重新 bootout/bootstrap：服务 running，`/healthz` 返回 `ok`，`[ready]` 日志显示 `env=…/plane-herdr/.env`、`HOST=0.0.0.0`、workspace `lejian`，首轮巡检正常。在 `/tmp` 下不设 `HERDR_ENV_FILE` 运行 `herdr-ctl sync`，经 plist 定位 `.env` 后对账成功。

### 设计意图

参考 codex-cliproxy 的做法，plist 只描述如何启动进程，业务配置在单独的文件里。修改 `.env` 后重启即可生效，仓库移动、bun 路径或 `EXTRA_PATH` 变化时才需要重新生成 plist。

### 变更统计

- **文件数**：18
- **新增行数**：335
- **删除行数**：54（不含删除的未入库 plist 示例）

| 文件 | 新增 | 删除 |
| --- | ---: | ---: |
| `.env.example` | 89 | 0 |
| `scripts/gen-launchd.ts` | 63 | 0 |
| `src/env-file.ts` | 34 | 0 |
| `src/launchd.ts` | 90 | 0 |
| `README.md` | 24 | 19 |
| `bin/herdr-ctl.ts` | 2 | 17 |
| `install.sh` | 9 | 8 |
| `src/config.ts` | 3 | 1 |
| `package.json` | 5 | 1 |
| `bun.lock` | 5 | 0 |
| `src/main.ts` | 2 | 2 |
| `.gitignore` | 1 | 1 |
| `AGENTS.md` | 1 | 1 |
| `src/sync.ts` | 1 | 1 |
| `tsconfig.json` | 1 | 1 |
| `src/review_protocol.ts` | 1 | 1 |
| `launchd/com.herdr.mac-daemon.plist.example` | 0 | 删除 |

### 修改文件

- `src/launchd.ts`、`scripts/gen-launchd.ts` — plist 渲染与生成。
- `src/env-file.ts`、`src/config.ts`、`src/main.ts`、`bin/herdr-ctl.ts`、`src/sync.ts` — `.env` 加载。
- `.env.example`、`.gitignore`、`install.sh`、`package.json`、`bun.lock`、`README.md`、`AGENTS.md` — 配置示例与部署流程。
