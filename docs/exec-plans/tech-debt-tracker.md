# 技术债清单

记录实施中明确延后的问题。每项注明相关计划、保留现状的原因及可执行的后续动作。

| 日期 | 模块或计划 | 问题与影响 | 延后原因 | 后续动作 |
| --- | --- | --- | --- | --- |
| 2026-12-01 | `src/main.ts` | 模块顶层直接调用 `main()` 启动 `Bun.serve`、`workerLoop()` 与 `setInterval`，且无导出函数，无法在不启动真实守护进程的情况下导入做路由与启动参数单测 | 本次仅补测试、不改动业务代码结构 | 拆出 `createApp()` / `startDaemon()` 并在 `import.meta.main` 保护下执行 `main()` 后补充路由与启动单测 |
| 2026-12-01 | `src/config.ts` / `src/db.ts` / `src/trust.ts` | 模块顶层静态求值环境变量与 `HOME`，`src/db.ts` 在导入时直接执行 `fs.mkdirSync`，导致单测必须借助隔离 Bun 子进程（`--no-env-file`）避免污染或读取本机配置与目录 | 本次仅补测试、不改动业务结构 | 抽离纯函数 `parseConfig(env, home)`、`openDb(path)`、`trustDirForAgents(dir, home)` |
| 2026-12-01 | `src/launchd.ts` | `resolveStableBunPath` 硬编码候选路径 `/opt/homebrew/bin/bun` 与 `/usr/local/bin/bun` 无法注入，宿主机存在同版本 bun 时会影响 `volatile` 回归测试确定性 | 本次仅补测试、不重构接口 | 为 `resolveStableBunPath` 支持可选候选列表注入 |
| 2026-12-01 | `src/repo.ts` / `src/dependencies.ts` / `src/plane.ts` | 内部纯函数（`readRemoteUrl`、`remoteRepoName`、`classifyDir`、`detectAppPlatforms`）未导出，且模块级缓存（`REPO_PATH_CACHE`、`REL_CHECK_CACHE`、`PROJECT_INFO_CACHE` 等）无重置接口，只能通过子进程或间接调用覆盖 | 本次仅补测试、不改动业务代码 | 导出纯函数或提供测试用缓存重置能力；`REL_CHECK_CACHE` 键可补上 `wsKey` 避免跨工作区潜在冲突 |
| 2026-12-01 | `src/cleanup.ts` / `src/patrol.ts` / `src/orchestrator.ts` | `cleanupTempSimulators` 硬编码 `xcrun simctl`、`cleanupTmpArtifacts` 硬编码 `/tmp`；`patrolOnce`/`reapTimeoutBindings`/`dispatchWorking`/`workerLoop` 重度耦合全局 `db`/`hc`/`gitlab`/`plane`/`sh` 且 `workerLoop` 无停止信号，导致仅能覆盖部分核心状态流转而无法单测全链路 | 本次仅补测试、不重构调度器与巡检器 | 为外部依赖（`sh`/`hc`/`fetch`/时间与目录）引入可选依赖注入参数，并给 `workerLoop` 增设 `AbortSignal` 或单步 `tickOnce` 入口 |
| 2026-12-01 | `src/web/dashboard.ts` | `sseHandler` 定时循环缺少可控时钟注入，难以做确定性帧推送单测 | 本次仅补测试、不重构接口 | 为 `sseHandler` 增加可选时钟/轮询间隔注入并补充 SSE 帧推送单测 |
| 2026-12-01 | `templates/herdr/review-worker.md` / `herdr-core` 环境继承 | `herdr-core` 由 macOS `launchd` 启动且显式命令不走 login shell，无法继承 `~/.bash_profile` 中的 `LJ_API_KEY`，导致 `codex --profile lj` 报 `Missing environment variable: LJ_API_KEY` | 暂缓修改，待确定统一环境注入方式 | 选用 login shell / wrapper 加载环境、通过 LaunchAgent `launchctl setenv` 注入并重启 `herdr-core`，或改由 Codex 配置读取凭据，落地前验证 `hc` 首条任务投递与状态识别 |
| 2026-12-02 | `auto-merge-review` | 真实 E2E（test-pr-19 / MR !38）已发现并修复无匹配 job 时 `skipped` Pipeline 导致 waiting(R0) 卡死；完整合并、打回返修、超限与人工 merge/close kill 链路仍需在真实测试项目复验 | 真实环境已具备测试工单，但本轮仅修复 CI 终态门禁；其余链路以隔离单测覆盖 | 用 test-pr-19 / MR !38 复验 skipped/manual 放行与 `ci_must_pass` 拦截，并按 README「端到端联调清单」补齐合并、打回、超限和人工抢占 kill |
