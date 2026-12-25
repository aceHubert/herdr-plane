## [2026-12-25 11:25] | Task: 每工单主控派发 Worker、登记验收与恢复交付

### Execution Context

- **Agent ID**：Codex（write-ff19da3a3d，rev 1、2、4、5、6、7、8、9、10、11、12）
- **Base Model**：GPT-6
- **Runtime**：macOS，Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 按主控与 Worker 执行计划实现里程碑 1–3 的代码、测试与文档。通过约定的模板和协议协作，保留独立合并审核。禁止修改本机配置、重启服务、提交或推送。

> 第二轮追加授权，补齐通知文档，迁移本机配置、备份旧模板、安装并重启服务，为 test-pr 联调做准备。不创建工单，不提交或推送。

> 第四轮固定主控和合并审核模板名，移除环境变量覆盖，更新测试、示例及说明，备份并清理本机配置后重新部署。

> 第五轮在所有主控任务提示中明确绑定所属的 Plane 工作区，防止访问工具默认工作区，测试后重新部署。

> 第六轮新增可保留现场的人工停止命令，部署后停止误触发的绑定 19。保持 Webhook 触发规则不变。

> 第七轮限制 Webhook 和巡检只派发尚未开始的工单。为新绑定的分支、工作树和主控名增加相同的六位哈希，保留既有绑定与重试时的名称。

> 第八轮缩短新主控和审核名。新派发的 Worker 按模式和哈希命名，重名时从 2 起编号。保留原有会话，优先按绑定标签核对归属，两端会话树不重复显示模式。

> 第九轮取消派生后缀和重名序号。除分支和工作树共用随机后缀外，主控、每次 Worker 派发和独立审核启动均各自随机命名。存库后重试与续接沿用原值。

> 第十轮将独立审核会话前缀改为 `mr-verify-`，保留对旧前缀的识别和回收能力，不改变随机命名规则。

> 第十一、十二轮将本次改动集成为单个本地提交。归档已验收计划，汇总最终统计，复查暂存文件与新增行中的敏感信息，不推送。

### Changes Overview

- **Scope**：守护进程、管理 CLI、模板安装、控制台与 Herdr 面板、通知、自动化测试和部署文档。
- **Key Actions**：工单改用单池和主控模板。新增模板发现、派发和人工续接命令。主控按 HEAD 登记验收，通过后才准备发布。首次交付与评论返修主动受阻时保存现场，空闲到期归档会话树，保留工作树。已有 MR 仍接收评论及合并、关闭事件。
- **验证**：`bun run check`、`node_modules/.bin/tsc --noEmit`、`git diff --check` 通过。串行全量测试达到 60 秒限制，改用三个隔离进程并行运行同一套测试，`bun run test` 在 24.65 秒内完成 56 个测试文件，260 项通过、0 项失败。缺少 `systemd-analyze`，跳过 1 项 Linux unit 校验。已在获批环境执行本地回环监听测试。
- **本机验证**：第二轮先备份配置，按白名单迁移并逐字节核对，旧模板移入独立备份目录。运行 `bun run templates`，按安装脚本构建并安装守护进程及 CLI，复用已核对路径的 LaunchAgent。执行 `bun run restart` 后健康检查返回 `ok`。四个模板与本机配置渲染结果一致，`dispatch list` 返回两个内置 Worker，`herdr-ctl ls` 读取 16 条记录。
- **第四轮**：固定主控与合并审核模板名，移除未使用的审核模板注入选项。命令、协议和报告格式依赖这两份模板，仍可修改原文件的提示词。配置、入队和续接测试覆盖旧变量无法改名的行为。备份本机配置后仅删除旧审核模板名一行，逐字节复核通过。`bun run check` 和类型检查通过，`bun run test` 用时 25.83 秒，263 项通过，1 项因缺少 `systemd-analyze` 跳过，0 项失败。重装守护进程与 CLI 后重启，健康检查返回 `ok`。
- **第五轮**：主控共用提示从绑定解析 Plane 工作区 slug。配置键与 slug 不同时使用映射值，旧绑定缺失工作区时要求先核实。模拟审核打回先复现错误，再验证修复。首次开发、评论批次、空闲回收后重启和受阻续接都已核对实际派发参数。构建与类型检查通过，全量测试 25.70 秒内完成，263 项通过、1 项跳过、0 项失败。重新安装并重启后健康检查返回 `ok`。
- **第六轮**：新增 `stop`，归档日志后按子节点优先顺序回收，校验原状态、执行时间和 MR 编号后记录阻塞。补充守护进程并发更新保护。8 项停止测试通过，覆盖取消排队、未提交改动、返修续接、空闲回收、非法状态、失败和并发关单。构建与类型检查通过，全量测试耗时 28.83 秒，271 项通过、1 项跳过、0 项失败。重装并重启后健康检查返回 `ok`。
- **本机停止结果**：绑定 19 从 `working` 转为 `blocked`，主控 t105 和 Worker t106 的日志均已归档，两个终端已移除。工作树 HEAD 仍为 `aba0278`，远端 `feat/test-pr-2` 仍为 `fb7fee2`。未产生 `delivery_blocked` 通知。
- **第七轮**：仅允许 `backlog`、`unstarted`、`triage` 入队。状态分组缺失时按项目查询，解析失败记录 `[plane-skip]` 并跳过。新绑定在同一事务内按工作区配置键、工单 ID 和绑定 ID 生成后缀。Worker 和独立审核沿用主控后缀，以免同编号的终端被误认。工作树回收核对新旧分支及绑定归属。
- **第七轮验证**：构建、类型检查和差异检查通过，全量测试耗时 30.55 秒，57 个文件中 274 项通过、1 项因缺少 `systemd-analyze` 跳过、0 项失败。重新安装并重启后健康检查返回 `ok`。绑定 19 保持原名和 `blocked` 状态，工作树仍指向 `aba0278`。
- **第八轮**：主控改用 `plane-main-<hash>`，独立审核改用 `mrv-<hash>`。新派发的 Worker 以 `w-<mode>-<hash>` 为名，按实际终端名称取首个可用序号。job 与名称保持一致。主控和审核启动时也写入 `plane_binding`，避免同名、错挂子节点造成误操作。Web 和 Herdr 面板保留任务名，移除重复的模式文本。
- **第八轮验证**：命名、冲突处理、旧绑定、标签归属和显示测试通过。构建、类型检查和差异检查通过，全量测试 29.56 秒，276 项通过、1 项因缺少 `systemd-analyze` 跳过、0 项失败。执行 `bun run mods` 更新面板，重新安装守护进程和 CLI，逐项比对产物一致。重启后健康检查返回 `ok`，旧绑定 19 名称与状态未变。
- **第九轮**：入队时用 `crypto.randomBytes(3)` 独立生成分支与主控后缀。每次 Worker 派发和审核启动均按实际终端列表判重，连续 5 次冲突则报错。审核通过已登记的地址和绑定标签找回，孤儿回收不再按名称推断归属。工作树回收核对已登记的分支、目录和 Git 检出。
- **第九轮验证**：构建、类型检查和差异检查通过，57 个测试文件耗时 30.51 秒，277 项通过、1 项因缺少 `systemd-analyze` 跳过、0 项失败。隔离队列实际生成 `feat/demo-7-beaaef`、`plane-main-40ea65`、`w-write-6a938e`、`w-write-0a512f` 和 `mrv-4c37c7`。守护进程和 CLI 已重装，重启后健康检查返回 `ok`，旧绑定 19 保持原名和受阻状态。
- **第十轮**：独立审核仅生成 `mr-verify-<hash>`，实际生成示例为 `mr-verify-245983`。补查标签和审核回收支持新旧前缀。回收日志使用实际终端名或地址。新增隔离测试，确认只回收本绑定的新旧审核终端，跳过 Worker、无标签及其他绑定的终端。
- **第十轮验证**：定向测试 20 项通过。构建、类型检查和差异检查通过，全量测试耗时 31.04 秒，278 项通过、1 项因缺少 `systemd-analyze` 跳过、0 项失败。已安装守护进程和 CLI，比对产物一致，重启后健康检查返回 `ok`。
- **提交前验收**：主控确认 test-pr 端到端联调通过，里程碑 1–4 已完成，[执行计划](../../exec-plans/completed/orchestrator-worker-architecture.md)已归档。提交前 `bun run check` 通过，`bun run test` 用时 30.97 秒，57 个文件中 278 项通过、1 项因缺少 `systemd-analyze` 跳过、0 项失败。
- **边界**：本次集成未另建真实工单。状态回查、重新入队、重试、续接和新会话派发另有隔离测试覆盖。

### Design Intent (Why)

主控统一管理文件归属、验收与交付，按任务选择 Worker。平台仅作提示，设备按绑定清锁。交付受阻时释放工单槽，人工可从保留的提交恢复，也可用新评论继续处理原 MR。保留旧表结构和独立合并审核的身份字段，避免迁移和历史评论误匹配。

### Change Stats

以 `f6dc6b0` 为基准，统计本次集成的代码、角色模板、协议、示例、面板、测试、部署文档和已归档的执行计划。逐文件统计排除 `docs/histories/` 下的三份历史记录，合并审核模板按重命名后的路径列出。

- **Files changed**：88
- **Insertions**：4342
- **Deletions**：3659

| File | +Added | -Removed |
| --- | ---: | ---: |
| `.env.example` | 18 | 27 |
| `.gitignore` | 6 | 1 |
| `AGENTS.md` | 3 | 1 |
| `LINUX.md` | 8 | 3 |
| `README.md` | 151 | 76 |
| `bin/herdr-ctl.ts` | 72 | 188 |
| `docs/database.md` | 31 | 17 |
| `docs/exec-plans/completed/orchestrator-worker-architecture.md` | 236 | 0 |
| `docs/notify.md` | 4 | 3 |
| `install.sh` | 3 | 3 |
| `package.json` | 2 | 2 |
| `scripts/install-herdr-templates.ts` | 17 | 4 |
| `src/auto-review-resume.ts` | 5 | 4 |
| `src/cleanup.ts` | 83 | 67 |
| `src/config.ts` | 11 | 15 |
| `src/db.ts` | 1 | 1 |
| `src/dispatch.ts` | 99 | 0 |
| `src/enqueue.ts` | 30 | 26 |
| `src/gitlab.ts` | 19 | 26 |
| `src/hc.ts` | 57 | 30 |
| `src/herdr-templates.ts` | 5 | 5 |
| `src/main.ts` | 2 | 0 |
| `src/mod/api.ts` | 12 | 10 |
| `src/mod/panel.ts` | 117 | 73 |
| `src/mod/ui.ts` | 11 | 12 |
| `src/mr-notify.ts` | 32 | 32 |
| `src/names.ts` | 27 | 0 |
| `src/orchestrator-session.ts` | 132 | 0 |
| `src/orchestrator.ts` | 206 | 301 |
| `src/patrol.ts` | 48 | 49 |
| `src/plane.ts` | 32 | 6 |
| `src/repo.ts` | 6 | 14 |
| `src/review_protocol.ts` | 216 | 1321 |
| `src/stop.ts` | 118 | 0 |
| `src/sync.ts` | 4 | 4 |
| `src/web/dashboard.html` | 132 | 75 |
| `src/web/dashboard.ts` | 28 | 42 |
| `src/webhooks.ts` | 4 | 6 |
| `templates/README.md` | 40 | 16 |
| `templates/examples/custom-worker.md` | 20 | 0 |
| `templates/herdr/app-worker.md` | 0 | 78 |
| `templates/herdr/plane-app-worker.md` | 60 | 0 |
| `templates/herdr/plane-default-worker.md` | 18 | 0 |
| `templates/herdr/plane-merge-reviewer.md` | 4 | 4 |
| `templates/herdr/plane-orchestrator.md` | 143 | 0 |
| `templates/herdr/plane-worker.md` | 0 | 170 |
| `templates/herdr/review-worker.md` | 0 | 83 |
| `templates/notify/closed.md` | 1 | 1 |
| `templates/notify/delivered.md` | 5 | 10 |
| `templates/notify/delivery_blocked.md` | 21 | 0 |
| `templates/protocol/worker-protocol.md` | 20 | 0 |
| `tests/auto-merge-ci-skipped.test.ts` | 2 | 2 |
| `tests/auto-merge-cli.test.ts` | 2 | 2 |
| `tests/auto-merge-dashboard.test.ts` | 176 | 39 |
| `tests/auto-merge-failures.test.ts` | 2 | 2 |
| `tests/auto-merge-gitlab.test.ts` | 2 | 2 |
| `tests/auto-merge-orchestrator.test.ts` | 19 | 7 |
| `tests/auto-merge-same-sha.test.ts` | 2 | 2 |
| `tests/auto-merge-target-gate.test.ts` | 3 | 3 |
| `tests/auto-review-protocol.test.ts` | 0 | 4 |
| `tests/auto-review-resume.test.ts` | 35 | 11 |
| `tests/auto-review-supervision.test.ts` | 3 | 3 |
| `tests/cleanup.test.ts` | 73 | 6 |
| `tests/config.test.ts` | 29 | 23 |
| `tests/dashboard.test.ts` | 61 | 30 |
| `tests/db.test.ts` | 4 | 4 |
| `tests/dispatch-working.test.ts` | 116 | 48 |
| `tests/dispatch.test.ts` | 180 | 0 |
| `tests/enqueue.test.ts` | 62 | 18 |
| `tests/gitlab-poll.test.ts` | 49 | 6 |
| `tests/gitlab.test.ts` | 51 | 6 |
| `tests/hc.test.ts` | 59 | 11 |
| `tests/herdr-ctl-db.test.ts` | 19 | 8 |
| `tests/herdr-mod-switch.test.ts` | 105 | 8 |
| `tests/herdr-mod.test.ts` | 3 | 2 |
| `tests/herdr-templates.test.ts` | 99 | 82 |
| `tests/merged-worktree-cleanup.test.ts` | 43 | 5 |
| `tests/mr-comment-cli.test.ts` | 4 | 4 |
| `tests/mr-create-cli.test.ts` | 11 | 5 |
| `tests/mr-notify.test.ts` | 33 | 17 |
| `tests/orchestrator.test.ts` | 154 | 90 |
| `tests/patrol.test.ts` | 50 | 31 |
| `tests/repo.test.ts` | 7 | 7 |
| `tests/resume.test.ts` | 119 | 0 |
| `tests/review_protocol.test.ts` | 172 | 360 |
| `tests/stop.test.ts` | 207 | 0 |
| `tests/sync.test.ts` | 15 | 5 |
| `tests/webhooks.test.ts` | 51 | 0 |

### Files Modified

- `templates/herdr/`、`templates/protocol/`、`templates/examples/` 和 `templates/README.md` — 主控、Worker 和独立审核模板，派发协议与自建示例。
- `src/mod/`、`src/web/` 和面板测试 — 汇总并发池、展示工作树和精简会话树，保留终端接管与日志操作。

- `src/plane.ts`、`src/webhooks.ts`、`src/patrol.ts` — Webhook 和巡检共享状态白名单与跳过日志。
- `src/names.ts`、`src/enqueue.ts`、`src/hc.ts` — 独立生成随机后缀、检测重名并核对会话标签。
- `src/dispatch.ts`、`bin/herdr-ctl.ts` — 按模板能力发现、校验绑定主控并派发 Worker，接入验收、受阻与续接命令。
- `src/stop.ts`、`tests/stop.test.ts` — 人工停止、归档与现场保留，验证停止后续接及并发保护。
- `src/orchestrator.ts`、`src/orchestrator-session.ts`、`src/review_protocol.ts` — 单池调度、验收登记、续接提示、失败回滚与评论批次。
- `src/hc.ts`、`src/cleanup.ts`、`src/patrol.ts` — 补查标签、保护绑定、归档回收终端、清理设备锁。
- `src/db.ts`、`src/repo.ts`、`src/enqueue.ts`、`src/gitlab.ts`、`src/sync.ts`、`src/auto-review-resume.ts` — 入队防重、平台检测、受阻 MR 的事件处理与独立审核边界。
- `src/config.ts`、`src/herdr-templates.ts`、`scripts/install-herdr-templates.ts`、`src/main.ts` — 主控配置、模板安装与协议打包。
- `src/web/`、`src/mod/`、`src/mr-notify.ts`、`templates/notify/` — 展示受阻现场、恢复命令、Worker 标签和验收记录。
- `tests/`、`package.json` — 更新夹具，增加派发、受阻、续接及资源清理覆盖，按文件并行执行。
- `.env.example`、`.gitignore`、`install.sh`、`README.md`、`LINUX.md`、`AGENTS.md`、`docs/database.md` 和执行计划 — 同步配置、部署、状态与验证记录。
- `docs/notify.md` 和 `.gitignore` — 区分交付受阻与会话停摆提醒，忽略带时间戳的本机配置备份。
