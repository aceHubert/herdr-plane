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
| 2026-12-02 | `auto-merge-review` | 真实 E2E（test-pr-19 / MR !38）已发现并修复无匹配 job 时 `skipped` Pipeline 导致 waiting(R0) 卡死；完整合并、打回返修、超限与人工 merge/close kill 链路仍需在真实测试项目复验 | 真实环境已具备测试工单，但本轮仅修复 CI 终态门禁；其余链路以隔离单测覆盖 | 用 test-pr-19 / MR !38 复验 skipped/manual 放行与 `ci_must_pass` 拦截，并按 README「端到端联调清单」补齐合并、打回、超限和人工抢占 kill |
| 2026-12-03 | `herdr-mod-dashboard` | 本机窗口交互、日志/报告滚动条与 `TPR-20` 全链路已验收通过；仅余 2 项外部部署场景未在真实环境复验：经反向代理的 `https / wss`、远程守护进程地址 | 当前仅在本机守护进程验证，尚未搭建反向代理或跨机环境 | 部署到远程/反向代理环境时，按 `docs/exec-plans/completed/herdr-mod-dashboard.md` 验证 `https / wss` 推送与远程地址连接 |
| 2026-12-08 | `stall-aware-working-timeout` | 停摆释放并发槽后，如果额度限制是账号或模型级的，释放出的槽位派出的新工单可能马上再次 429 并停摆，队列会被逐个拉起成一排停摆会话 | 本次只做单工单的停摆记账与槽位释放，没有额度级别的信号 | 观察上线后同一并发池里「启动后很快停摆」的比例；必要时加池级退避（短时间内多个工单启动即停摆时暂停派发） |
| 2026-12-08 | `stall-aware-working-timeout` | 「状态仍为 `working` 但实际挂死」（如工具调用不返回）识别不了，只能等 `MAX_WORKING_SECONDS` | 停摆判定只看 Agent 上报的状态，没有进展信号；`hc ls` 不带 `status_ms`，提交与屏幕内容要另外采集 | 用 `hc get --json` 的 `status_ms`、`turn`、`state.json` 修改时间和 worktree 的 HEAD / `git status` 做「多久没有进展」判定 |
| 2026-12-08 | `stall-aware-working-timeout` | Agent 停摆在「已准备交付但 MR 未建」阶段时只暂停计时、释放并发槽，不发 `blocked` 提醒，要等停摆超限才有通知 | 本次不改 `blocked` 通知的触发条件 | 把停摆提醒抽成函数，在交付对账的 `not_found` 分支复用 |
| 2026-12-08 | `stall-aware-working-timeout` | 停摆恢复时如果槽位已被新工单占用，并发池的活跃数会暂时高于上限 | 不抢占任何一方，等自然回落，调度器在此期间不派发新工单 | 需要严格上限时，对恢复后超出的绑定 `hc interrupt` 并重新排队 |
