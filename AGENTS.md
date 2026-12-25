# Repository Guidelines

## 项目结构

`plane-herdr` 是运行在 macOS 或 Linux 上的 Bun 守护进程。`src/main.ts` 注册 HTTP 路由，`src/webhooks.ts` 接收 Plane 和 GitLab 事件，`src/db.ts` 保存 SQLite 队列，`src/orchestrator.ts` 调度 herdr-core 会话。

- 修改管理命令时查看 `bin/herdr-ctl.ts`。控制台页面和只读 API 位于 `src/web/`，其中 `dashboard.html` 随守护进程打包。
- Herdr 面板（队列面板与连接设置框）的源码位于 `src/mod/`，是 TypeScript，由 `bun run mods` 编译并安装到 `~/.config/herdr-app/mods/plane-herdr/`，不进守护进程的 bundle。
- 主控、通用 Worker、App Worker 与独立合并审核的内置模板位于 `templates/herdr/*.md`。自建模板放在 Git 忽略的 `templates/herdr/local/*.md`，参考 `templates/examples/custom-worker.md`。派发逻辑见 `src/dispatch.ts`，Worker 协议从 `templates/protocol/worker-protocol.md` 作为文本打包，协议和示例不安装为 Herdr 模板。
- 运行配置写在 `~/.config/plane-herdr/.env` 或 Git 忽略的仓库根 `.env`（注释见 `.env.example`），macOS 的 LaunchAgent plist 与 Linux 的 systemd unit 由 `scripts/gen-service.ts` 生成，服务端部署文件位于 `server-deploy/`，MCP 配置示例位于 `mcp/`。
- `scripts/plane-add-bot.ts` 是给 Plane 项目管理员的独立工具（把机器人账号加入新项目），不属于守护进程：管理员令牌只在命令行传入、不从环境变量读取，Plane 地址与 workspace 复用环境变量 `PLANE_URL`、`PLANE_WORKSPACE`；不要把它接入守护进程配置或 `package.json` 命令。见 README「四、Plane 后台配置」。

## 本地开发与构建

在仓库根目录执行以下命令。启动守护进程前，确认 `hc` 在 `PATH` 中，并按 README 配置测试工作区。

- `bun run dev` 在前台启动守护进程，并监听源码变更。
- `bun run check` 分别打包守护进程和 CLI，检查入口能否构建，并对 `src/mod/` 做 TypeScript 类型检查（本机没装 Herdr 时跳过）。
- `bun run build` 生成单文件产物 `dist/index.js`。
- `bun run templates` 渲染并安装内置与本地自建模板。修改协议文本后需要重新打包 CLI。
- `bun run mods` 把 `src/mod/` 编译成 JS 并安装到 Herdr；改了面板源码后要重新执行才生效。
- `bun run ls` 查看队列中的工单及其状态。

## 代码风格与命名

TypeScript 使用 ES 模块、两空格缩进、双引号和分号。函数和变量采用 `camelCase`，类型采用 `PascalCase`，配置常量采用 `UPPER_SNAKE_CASE`。新增配置集中在 `src/config.ts`。仓库尚未配置格式化或 lint 工具，修改时沿用相邻代码的排版。

## 测试与验证

测试位于 `tests/`，没有覆盖率门槛。提交前运行 `bun run check` 和 `bun run test`。修改路由后，在本地服务运行时执行 `curl -fsS http://127.0.0.1:8901/healthz`，预期响应为 `ok`。修改调度逻辑时，按 README 的「端到端联调清单」给测试工单添加 `agent-ready` 标签，核对入队、会话启动和合并请求绑定。

## 提交与合并请求

当前仓库尚无提交历史。每次提交聚焦一项改动，并在提交说明中写明行为变化。处理 Plane 工单时，GitLab 合并请求标题采用 `feat(<ident>): <简短标题>` 或 `fix(<ident>): <简短标题>`。描述中列出改动摘要、验证命令及结果，用 `Refs <ident>` 关联工单，以免提前关单。末行原样保留任务提供的 `Plane-Binding: <id>`。

## 配置与凭据

开发机可在仓库根执行 `cp .env.example .env`，由安装脚本将绝对路径写入 plist 或 systemd unit。服务器和前台启动的 Mac 推荐使用 `~/.config/plane-herdr/.env`。设置了 `XDG_CONFIG_HOME` 时，用它替换 `~/.config`。安装脚本和前台启动器优先选固定路径，再选仓库根配置，均不搬动文件。手动迁移时先确认目标不存在，用 `mv` 移动 `.env` 和可选的 `.env.local`，逐个执行 `chmod 600`，然后重新安装并加载服务。

运行时依次查找显式 `HERDR_ENV_FILE`、固定路径、plist 或 unit 指向的配置。同目录 `.env.local` 可覆盖个别键，进程环境变量优先。开发机还未生成服务文件时可用 `HERDR_ENV_FILE="$PWD/.env" bun run dev`。直接执行源码时使用 `bun --no-env-file`，避免自动加载工作目录配置。

真实 Plane API 密钥、GitLab 令牌和 Webhook 密钥只保存在本地配置中，仓库仅提交示例占位值。

## Execution Plans & Histories

- **执行计划**：跨会话、涉及架构风险或需要分阶段验证的任务，从[执行计划模板](docs/exec-plans/templates/execution-plan.md)创建计划，放入 `docs/exec-plans/active/`。随进度更新决策和验证结果，完成后移至 `completed/`，延后处理的问题记入[技术债清单](docs/exec-plans/tech-debt-tracker.md)。详见[计划指南](docs/PLANS_GUIDE.md)。
- **变更历史**：实际修改仓库的任务完成后，按[历史模板](docs/histories/template.md)填写 Git 作者、变更摘要与行数统计，保存为 `docs/histories/YYYY-MM/YYYYMMDD-HHmm-task-slug.md`。同一任务持续更新同一份记录。详见[历史指南](docs/HISTORY_GUIDE.md)。
- 纯问答、调研，以及仅在 `docs/` 下创建或更新调研、评估、报告或执行计划的任务，免写历史。
