# 由 Agent 驱动的验收循环与 Web 会话树

第二阶段实施与验证记录。上一阶段由 Bun 控制验收循环，原计划和执行记录保留在文末。

## 目标

- 同一工单正常只启动一次 `plane-worker` 和一次 `review-worker`。验收子终端挂在主终端下，在同批复验和下一批 MR 评论中都能复用。主会话回收时统一归档并清理其整棵子树。
- `plane-worker` 指派验收和后续复验。reviewer 写完报告后用 `hc send` 触发主会话继续，主会话可结束当前对话轮次并保持进程存活。
- Bun 负责启动和观察主会话，并根据对应 MR 的实际结果判断处理是否结束。Web 按 Herdr 会话关系展示树、交付状态和人工排障入口。
- MR 交付后，`plane-worker` 在有限的空闲窗口内接受人工评论。超时释放终端，后续评论仍可在原 worktree 恢复处理。
- 每批 MR 人工评论作为一项独立修改任务验收。主会话和 reviewer 能复用时继续使用既有上下文，已通过的验收结论可作为本批基线。

## 范围与职责

| 组件 | 职责 |
| --- | --- |
| `plane-worker` | 实现工单并首次创建 MR。处理后续评论时自行选择 reviewer、采纳当前有效报告、执行返修及推送，更新原 MR。 |
| `review-worker` | 读取需求、检查指定提交、运行验证并保存报告。通过 `hc send` 通知主会话，结束本轮后保持会话存活。验收模板及其 Agent 由配置选择，支持交互式多轮。 |
| Bun | 工单入队、主会话启动、交付结果确认、人工评论的会话复用与空闲回收、超时或异常归类，以及 GitLab 合并和 Plane 关单。移除验收池、逐轮派发、等待、重试和回灌。 |
| SQLite | 保留 `work_bindings` 和 `review_notes` 的用途。移除 `review_rounds` 的建表语句、索引定义和应用读写。新流程停止读写 `work_bindings` 的逐轮验收字段，会话树直接读取 Herdr。 |
| Web | 按工单展示 Herdr 父子会话、终端状态、退出原因、日志和验收报告，为仍存活的终端提供接管入口。 |

`review_rounds` 尚未投入使用。新库只初始化 `work_bindings`、`review_notes` 两张应用表。若已有本地库曾由旧版本初始化，旧表留在原处，应用忽略它。本阶段无需迁移验收数据，无需提升数据库版本，也不执行 `DROP TABLE` 或删列。

## 派发、回调和复验

1. `plane-worker` 在分支上准备本轮单个本地提交，确认工作区干净，记录提交 SHA。首轮从主会话执行 `hc run --bg`，由 Herdr 建立父子关系。验收任务传入主终端 ID、工单、轮次、尝试编号、提交 SHA 和报告路径。主会话记录 `hc run` 返回的子终端 ID，核对首条任务是否送达，随后结束当前对话轮次并保持终端存活。
2. reviewer 对指定 SHA 验收，在 worktree 外的工单目录原子写入本次报告。报告包含轮次、尝试编号、SHA、`PASS` 或 `FAIL`、验证摘要和问题清单。写完后用 `hc send <主终端 ID>` 提交完成通知，然后结束本轮并保留会话。通知携带报告路径和本轮标识，验收结论取自报告。
3. `plane-worker` 收到消息后，核对 reviewer ID、当前轮次、尝试编号、报告和提交 SHA。校验通过后登记该结果；重复或过期消息不重复推进。`FAIL` 时在原 worktree 返修并更新提交，再用 `hc send <原 reviewer ID>` 提交新 SHA 和新报告路径。`PASS` 时核对 HEAD 仍是验收通过的 SHA，才推送并创建 MR。首次派发以外，正常路径不调用 `hc run`。
4. 两个 Agent 通过消息进入下一轮。单次验收时限、执行异常重试次数和业务验收轮次分别受配置限制。收到有效的 `PASS` 或 `FAIL` 才完成一轮，执行异常单独计数。达到轮次上限仍是 `FAIL` 时，沿用创建人工评审 MR 的规则，保留未解决问题并标记 `needs_human`。执行异常耗尽时保留现场并交人工。

验收目录保存当前待处理请求、每次尝试的报告和已处理标记。返修开始前保存 `待返修`，提交后记录新 SHA。恢复时先对照 HEAD、未提交改动和报告，继续已开始的返修，或验收已提交的新 SHA。

## 中断与人工恢复

| 情况 | 恢复方式 |
| --- | --- |
| 首条验收任务或完成通知未送达 | 确认是否已送达后再补发。报告先落盘，后续按同一轮读取；重复通知按尝试编号去重。 |
| reviewer 崩溃、挂起或报告无效 | 子终端异常通知和单轮截止时间触发主会话检查。已有有效报告就处理报告；否则按执行异常重试同一 SHA。确认上一轮已结束或已停止后，向仍可用的 reviewer 发送复验请求。原进程已退出且需要重试时才启动新子终端。 |
| 主会话或 reviewer 遇到授权、信任或输入阻塞 | Web 标出对应终端并提供日志和 `hc attach` 命令。人工进入该终端处理；授权或信任确认由人工决定。 |
| 主会话退出、子会话随之结束 | Bun 先核对是否已交付对应 MR。处理已终止且没有对应 MR 时，标记待人工。保留原 worktree、请求和报告，人工恢复主会话后从记录的阶段接续。 |

单轮截止时间由 `plane-worker` 发起的辅助流程负责。到期时向主会话发送一次检查通知，主会话再对照本轮报告和尝试编号决定是否重试。辅助流程需验证在主对话轮次结束后仍能触发，且不创建额外 Herdr 终端。正常完成后的超时通知按已处理标记忽略。Bun 只观察主会话和整个工单的处理期限。

## 交付判定

- 主会话仍在处理且未超过工单总时限时，工单继续处于处理中。
- `plane-worker` 在发布前保存待交付的 SHA、验收结果和人工评审标记。Bun 核对 MR 的工单绑定、源分支、目标分支及提交 SHA，确认后记录 MR 编号与链接，进入 `mr_open`。创建请求超时时，先核对 GitLab 上是否已经创建，避免重复 MR。验收上限后的人工评审 MR 同样属于已交付，保留 `needs_human`。
- 主会话明确终止或超时，且对账确认没有对应 MR 时，记录最后阶段和原因，交由人工。GitLab 暂时不可查询时继续对账。终端的 `idle`、`done` 或正常退出只作为运行状态展示。
- GitLab 合并与 Plane `completed` 是后续节点，沿用现有合并和关单条件。

## MR 评论返修与主会话空闲回收

- **交付后成对进入空闲窗口**。主会话记录 MR 交付结果，两个 Agent 结束当前对话轮次并保持存活。Bun 确认 MR 后进入 `mr_open` 并开始计时。`WORKER_IDLE_TIMEOUT_SECONDS` 默认 `900` 秒，设为 `0` 时交付或返修完成后立即归档并回收主会话和所有后代终端。
- **评论优先复用主会话**。合并同一 MR 的待处理评论，并沿用开发并发限制。原会话存活且空闲时，用 `hc send` 把评论发给同一个终端 ID。正在处理或阻塞时，评论继续排队。返修在原 worktree 和分支完成，按下节处理本批验收和推送。主会话明确报告本批完成后，再进入 `mr_open` 并重新计时。
- **超时或退出后从原 worktree 继续**。空闲窗口到期时，若待处理评论可立即派发，优先复用原会话。否则保留评论队列，归档日志和续接记录，并回收主终端。确认原终端已回收或已退出后，后续评论可以启动新的 `plane-worker`。启动提示携带原 MR、分支、最近提交 SHA、相关验收报告路径及新评论。
- **处理评论和回收同时发生的情况**。Bun 按绑定串行处理派发与回收。清理前再核对待处理评论、终端状态和该次空闲期限，发送或启动未确认时保留评论供后续处理。空闲期限保存在现有工单目录，Bun 重启后按原期限继续计时。
- **空闲和工作使用各自的计时规则**。Bun 只根据主终端状态和该工单的空闲期限决定是否回收。空闲会话不占开发并发槽，正在返修的主会话遵循工单处理时限。子终端状态用于选择 reviewer 和展示，空闲到期时统一归档并清理整棵树。MR 合并或关闭时立即执行同样的回收和现有收尾流程。若 Herdr 无法列出终端或回收子节点失败，下一次巡检按工单归属重试，整树回收成功后才记录完成。

## MR 评论批次的 Agent 验收循环

1. **按评论批次重新计数**。Bun 决定 `hc send` 复用主会话，或从原 worktree 启动新的主会话。两个入口都传入同一份返修协议，包括批次 ID、原 MR、分支、基线 SHA、可用的验收报告和当时的 `MAX_REVIEW_ROUNDS` 等验收配置。批次上下文在派发前可读取。每批有独立的验收记录，从第 1 轮、第 1 次尝试开始，同一批内的复验递增轮次。会话复用与轮次计算独立。
2. **复用已有验收结论**。`plane-worker` 利用已有对话或续接资料处理新评论。以上次有有效 `PASS` 的提交作为基线，让 reviewer 检查本批新增变更及受影响的范围。新 reviewer 可用上一份有效报告补足上下文。基线缺失或无法验证时，验收当前 MR 的完整差异。仅回复评论且 SHA 未变化时，可沿用该 SHA 的已有 `PASS`，无需另启 reviewer。
3. **由 `plane-worker` 查找和选择 reviewer**。新批次用 `select-reviewer --worker "$HC_TERMINAL_ID"` 检查主会话的子终端，并用 `--preferred` 优先选择上一批实际使用的 reviewer。如果它空闲，直接用 `hc send` 向返回的 `reviewer_id` 派发包含新批次 ID、R1/A1、当前 SHA 和差异基线的任务。没有可用候选时，使用选择命令返回的名称启动新子终端。同一轮切换 reviewer 按新尝试编号登记，执行异常遵循重试上限。
4. **由 `plane-worker` 采纳报告并推进**。reviewer 对指定提交给出独立报告，通过 `hc send` 回传。请求、报告、回调和截止通知包含批次、轮次、尝试编号、SHA、reviewer ID。切换 reviewer 时，将原请求标记为已替换。主会话只处理当前有效请求的报告一次，旧批次、旧 reviewer 或已替换尝试的结果保留供排查。Bun 不逐轮派发、等候或决定采用哪个 reviewer 的结果。
5. **验收通过后更新原 MR**。主会话核对当前 HEAD 和通过报告的 SHA，正常推送到原分支并记录本批完成，将通过的 SHA 和报告留作下一批基线。达到验收上限仍 `FAIL` 或执行异常重试耗尽时，保留本地提交和报告并标记待人工，原 MR 保持已推送的版本。首次交付上限后的人工评审 MR 仍按原规则处理。

批次请求和报告写入工单验收目录，保持 SQLite 结构不变。Web 从报告和对应终端日志展示验收进展。评论批次完成后重置主会话的空闲计时，同一个 reviewer 继续等待后续任务。启用新的评论批次时，按各自的 `MAX_REVIEW_ROUNDS` 从 R1/A1 重新计数。

自动回收只随 `plane-worker` 生命周期发生。Agent 收尾提示只要求完成当前对话轮次，下一批提示明确如何调用选择命令和复用 reviewer。原子树与报告保留到主会话超时、退出、显式清理或 MR 合并、关闭时，再按确切归属归档和后序回收。定时器停止与临时模拟器的资源清理仍按现有规则处理。

## Web 会话树

```text
工单 ABC-123 · 处理中
└── t7  plane-worker   等待验收
    └── t8  review-worker  已阻塞 · 查看日志 / 复制接管命令
```

- 按工单绑定的主会话定位根节点，用 `hc ls --all --json` 的 `address` 和 `parent` 建树。显示 Herdr 报告的状态和退出原因。缺少 Agent 状态时只显示终端存活情况。
- 存活节点提供只读日志和 `hc attach <终端 ID>` 命令。已退出节点显示退出原因、可读的历史日志以及相关报告，并指向原 worktree 供人工恢复。
- 主会话仍存活时，Web 可查看其等待下一批评论的 reviewer 和保留的异常子终端。回收主会话前保存整棵树的可读日志和报告，之后仍可从 Web 工单入口查看。

## 里程碑与验证

1. **模板与消息协议**。跑通 `FAIL → 返修 → PASS`。核对两轮使用同一个主终端 ID 和同一个 reviewer ID，第二轮由 `hc send` 发起。切换两种兼容的 Agent 配置，确认派发流程一致。模拟重复通知和旧 SHA，确认只处理当前结果一次。
2. **交付与恢复**。模拟 reviewer 不回复、会话退出、报告已写但通知丢失、返修已提交但尚未复验。验证恢复路径与重试上限。覆盖 MR 已创建但回执超时、无 MR 的终态失败及 `needs_human` 的交付，确认 Bun 只推进工单级状态。用内存库验证新库仅创建两张应用表，确认现有库无需删表即可继续使用。
3. **Web 与排障**。同时检查主会话和 reviewer 的父子展示、阻塞提示、各自的日志和接管命令。验证终端退出及人工清理后仍能读取已保留的排障材料。
4. **MR 评论返修与主会话回收**。用短空闲时限验证窗口内评论复用原终端 ID，窗口外评论启动新终端并继续同一 MR。覆盖计时重置、`0` 秒立即回收、评论与超时同时到达、并发槽满时保留评论并回收空闲终端、Bun 重启保留期限，以及 MR 合并或关闭时立即回收。核对续接记录、日志和评论均可从原工单查找。
5. **MR 评论批次独立验收**。分别在复用主会话和重开主会话时验证每批从第 1 轮开始，批次预算使用派发时的配置。覆盖增量验收、同 SHA 沿用 `PASS`、`FAIL → 返修 → PASS`、复用空闲 reviewer、替换忙碌或阻塞的 reviewer、过滤迟到结果和重复通知。验证只在 `PASS` 后更新原 MR，耗尽轮次或重试时保留本地现场。
6. **切换与联调**。实施后执行 `bun run check`，以测试工单验证创建 MR、人工评审分流、GitLab 合并和 Plane 关单。逐项记录实际结果后归档。
7. **主会话与 reviewer 成对复用**。验证首次交付后及连续两批人工评论仍复用同一对终端 ID，各批从 R1/A1 计数。确认替换前的子终端在主会话存活时仍可查，普通 MR 更新和巡检保留子树。模拟主终端已空闲到期、子终端仍在运行的情况，确认按主终端状态归档并回收所有后代。覆盖 `0` 秒、主会话显式清理、MR 合并或关闭，并确认其他终端树保持可用。

## 进度与决策

- [x] 2026-11-30 更新第二阶段方案，记录会话复用、消息续跑、交付判定和 Web 接管要求。
- [x] 2026-11-30 完成里程碑 1–3 代码实现与本地隔离验证：
  - 新增 `src/review_protocol.ts` 与 `ARTIFACTS_ROOT`，实现原子报告写入、轮次/尝试编号/SHA/来源去重校验、`start-fix` / `record-commit` / `inspectRecovery` 断点恢复、`recordReviewError` 异常单独计数，以及脱离主对话轮次的后台单轮截止定时器（`spawnDeadlineTimer` / `runDeadlineTimerWorker`）；在 `bin/herdr-ctl.ts` 增加零 SQLite 读写的 `herdr-ctl review <subcmd>` 命令族。
  - 重写 `templates/plane-worker.md`、`templates/app-worker.md` 与 `templates/review-worker.md`，主会话首轮 `hc run` 拉起配置选定的 `review-worker` 后复用两端 ID 与上下文通过 `hc send` 完成返修复验并自主 push/建 MR。
  - 精简 `src/orchestrator.ts`、`src/patrol.ts` 与 `src/db.ts`：移除 `review_rounds` 建表与 `idx_review_rounds_binding` 索引定义（保留 `work_bindings` 全部既有列与 `review_notes` 人工 MR 评论功能，不执行 `DROP TABLE` 或删列，旧本地库原有表照常保留），移除验收池与逐轮 SQLite 读写，实现 `findDeliveredMr` 对账确认（含 GitLab 503 容错、已创建 MR 确认、无 MR 失败保留现场与 `needs_human=1` 标记）及清理前日志归档。
  - 升级 `src/hc.ts`、`src/web/dashboard.ts`、`src/web/dashboard.html` 与 `src/main.ts`：按 Herdr `address`/`parent` 展示会话树、缺失 Agent 状态时降级显示存活/已退出、暴露 `/api/reports/:id` 及 `/api/log/:id` 离线归档回退。
  - 已通过 `bun run check`（`src/main.ts` 与 `bin/herdr-ctl.ts` 打包通过）、内存新库仅建 `work_bindings`/`review_notes` 两表与旧本地库兼容验证，以及本地隔离端到端验证（mock GitLab HTTP + 临时 Git 仓库 + 临时 SQLite + mock `hc`）。
- [x] 里程碑 4（MR 评论返修与主会话回收）：
  - `src/config.ts` 与 `launchd/com.herdr.mac-daemon.plist.example` 新增 `WORKER_IDLE_TIMEOUT_SECONDS`（默认 `900`，`0` 表示立即回收）。
  - `src/review_protocol.ts` 新增工单级空闲窗口（`idle_window`）、MR 返修批次（`mr_fix`）及续接资料（`resume-context.json`），支持 `openIdleWindow(..., preserveExisting)`、`markIdleRecycled`、`startMrFixBatch`、`finishMrFixBatch`、`saveResumeContext` / `readResumeContext`（零 SQLite 读写）。
  - `src/hc.ts` 新增 `hcRunBg`（解析 `address` 与 `first_message.sent`）；`src/cleanup.ts` 新增 `cleanupReviewerChildren`（交付后仅回收子终端）与 `saveBindingResumeSnapshot`；`src/orchestrator.ts` 与 `src/patrol.ts` 实现交付后立即回收 reviewer 并开启空闲窗口、按绑定串行处理 `reconcileAndDispatchMrOpen`（空闲且存活优先 `hc send` 复用、到期且无立即派发则回收并保留评论队列、断线/回收后携带续接资料从原 worktree 重拉、显式 `finish-mr-fix` 确认并重置计时）；`src/gitlab.ts` 同步 `open/reopen/update` 空闲窗口及 `merge/close` 立即回收与返修期评论入队。
  - `templates/plane-worker.md`、`templates/app-worker.md`、`bin/herdr-ctl.ts`（`herdr-ctl review finish-mr-fix` 与 `reports` 扩展）、`src/web/dashboard.ts`、`src/web/dashboard.html` 同步适配。
  - 已通过 `bun run check` 与里程碑 4 全 9 项隔离场景验证（窗口内 `hc send` 复用、显式完成并重新计时、超时回收与原 worktree 续接重拉、`0` 秒立即回收、评论与到期并发优先复用、并发槽满保留评论并回收空闲终端、派发未确认保留评论、Bun 重启保留原 `deadline_at`、MR 合并/关闭立即回收、续接记录/日志/评论可查且 SQLite 保持 `work_bindings` + `review_notes` 两表）。
- [x] 里程碑 5（MR 评论批次独立验收）：
  - `src/review_protocol.ts` 扩展 MR 评论批次独立验收协议：`prepareMrFixBatch`、`activateMrFixBatch`、`abortPreparedMrFixBatch` 锁定派发时 `MAX_REVIEW_ROUNDS` / `MAX_REVIEW_ERRORS` / `MAX_REVIEW_SECONDS` / `REVIEW_TEMPLATE` 与基线（每批从 0 起算、首轮请求 R1/A1），`resolveTrustedBaseline` 与 `evaluateBatchReviewScope` 实现同 SHA 沿用 `PASS`（`reuse_pass`）、基于最近有效 `PASS` 的增量验收（`incremental`）及无可信基线回退完整 MR 差异（`full_mr`）；`selectReviewerCandidate` 由 `plane-worker` 按主会话子节点状态决定复用 `idle`/`done` reviewer 或生成不重名 `acc-...`；`replaceReviewAttempt` 使旧尝试失效并递增 `attempt`；`makeReviewScope` 将 `batch_id`、`round`、`attempt`、`sha`、`reviewer_id` 隔离校验整合进请求/报告/返修/异常与后台截止定时器，`finishMrFixBatch` 与 `failMrFixBatch` 校验有效 `PASS` 后才允许收尾或保留现场标为 `needs_human`。
  - `src/orchestrator.ts` 统一 `reuse` (`hc send`) 与 `respawn` (`hc run`) 两条 MR 评论派发入口进入批次独立验收闭环；`reconcileWorkingBindings` 处理 `mr_fix.status === "needs_human"` 归档日志与续接资料并切回 `mr_open` (`needs_human=1`)，保留本地分支/报告且不覆盖已推送的原 MR。
  - `templates/plane-worker.md`、`templates/app-worker.md`、`templates/review-worker.md`、`bin/herdr-ctl.ts`（`batch-scope`、`select-reviewer`、`replace-attempt`、`fail-mr-fix` 及 `--batch`/`--reviewer`/`--diff-base`/`--reused-pass` 支持，`retry` 清理 `batch-*` 与 `resume-context.json`）及 `src/web/dashboard.ts` / `src/web/dashboard.html` 同步更新（看板与 `/api/reports/:id` 展示批次进展与报告）。
  - 已通过 `bun run check`、`src/` 与 `bin/` 零 `review_rounds` 引用检查、内存 SQLite 两表结构验证（`work_bindings`、`review_notes`，`user_version=1`），以及 `/tmp` 隔离端到端验证（Test A–F：复用与重开均从 R1 开始并锁定派发配置、同 SHA `reuse_pass` 跳过 reviewer 与未验收拦截、增量基线与 `FAIL -> fix -> PASS` 更新原 MR 及无基线回退 `full_mr`、复用空闲 reviewer 与阻塞切换不同名子终端 + `replaceReviewAttempt` 使旧定时器和迟到/重复回调失效、轮次上限与异常耗尽保留本地现场不覆盖原 MR、CLI 子命令与 Web `/api/reports/:id`）。
  - **2026-11-30 阻塞修复与隔离回归**：
    - `src/orchestrator.ts`、`src/patrol.ts`：评论返修中途退出（`worker_exited`）或超时（`fix_timeout`）时不再静默恢复 `mr_open` 挂起 `handled=1` 评论，改为 `failMrFixBatch(..., { preservePending: true })` 保留批次/断点/请求并标记 `mr_open` + `needs_human=1`（`fail_reason=mr_fix_needs_human:...`）；原 worktree 缺失时保留待处理 `review_notes`（`handled=0`）并显式标 `needs_human=1`（`mr_fix_worktree_missing`）。
    - `src/gitlab.ts`：已有 MR 返修 `working` 或活跃 `mr_fix` 期间收到的 `open`/`reopen`/`update` 事件（含返修 push 触发的 `update`）仅同步 `gitlab_project_id`/`mr_iid`/`mr_url` 元数据，禁止切回 `mr_open`、清理活跃 reviewer 或开启空闲窗口；`mr_open` 普通 `update` 同样只同步元数据。
    - `src/review_protocol.ts`、`src/orchestrator.ts`：两阶段派发在 `hc send`/`hc run` 前将 `prepared` 批次同步写入 `state.json` 与 `batch-*.json`，`activateMrFixBatch` 不覆写 Agent 竞态推进的新进度，未确认/失败时 `abortPreparedMrFixBatch` 精确回滚 `mr_fix`/`idle_window` 并保留评论；过期 `round`/`attempt`/`reviewer`/`sha` 的 `recordReviewError` / `spawnDeadlineTimer` / `runDeadlineTimerWorker` / `replaceReviewAttempt` 严格零副作用（不杀活定时器、不增计数、不终止新尝试）；禁止重开终态批次；批次报告强制要求匹配 `META.Batch` 与 `META.Reviewer`。
    - `bin/herdr-ctl.ts`、`templates/plane-worker.md`：补齐 `start-timer`/`timer-worker`/`record-error`/`replace-attempt` 的 `--sha`、`--reviewer` 与期望尝试校验参数；已通过 5 组隔离回归测试并保留全部已有 Flutter 规则。
- [x] 里程碑 6（切换与真实联调）。2026-11-30 在 Plane 的 `Test PR` 项目完成 `TPR-15` 联调，目标仓库为 `frontend/test-pr`。本机 LaunchAgent plist 补齐 11 项配置并保留原值。最终版 daemon、CLI 和模板已安装，`plutil -lint`、`bun run check`、`git diff --check` 和 `/healthz` 验证通过。
  - 修复前用真实工单数据隔离回放，验证验签、标签过滤、仓库映射及派发参数。对评论丢失、MR 更新中断返修、派发顺序和过期事件等问题复现的 8 项用例，修复后全部通过。
  - 真实 `agent-ready` 标签触发入队。主会话 `t5m`、reviewer `t5n` 对 `382bc1f` 给出 `PASS` 后创建 GitLab `!34`，核对 MR 绑定及远端 SHA 一致。Web 能显示两个终端的父子关系。
  - GitLab 评论 `100539` 在 Bun 重载后复用 `t5m`，由 `t5q` 以 `382bc1f` 作基线在 R1/A1 验收 `3c49bde`，通过后才更新 `!34`。主会话空闲时人为停止 `t5m`，评论 `100542` 从原 worktree 拉起 `t5r`，再由 `t5s` 以 `3c49bde` 作基线在独立的 R1/A1 验收 `fe13e05`。先后检查两批验收过程中，远端 SHA 都还停留在上一个通过的版本。
  - `!34` 只增加联调文档，GitLab 合并后，真实 webhook 将绑定标为 `merged`，自动更新 Plane 到 `Done`，并回收原 worktree。确认 `master` 上的测试文件内容正确，Web 仍可查看三份 `PASS` 报告。
  - 发现 Agy 的 MCP 路由需要发现聚合工具，且 `herdr-ctl` 原未列入 Agent 的默认 `PATH`。安装新增 CLI 软链接，模板和派发提示补充聚合工具用法；最新版已在真实返修前同步。[安装脚本](../../../install.sh) · [开发模板](../../../templates/plane-worker.md)
  - 收尾发现已结束的辅助终端 `t5p` 残留。已归档日志并回收该终端。修复后用已安装的 `cleanup-reviewer` 命令实测四层 Herdr 树，归档并按后序移除 reviewer 与三个辅助终端，同时保留主会话和另一棵树。验证拒绝外部树 ID，隔离注入深层 `rm` 失败时保留祖先与关联以供重试。最终安装后确认本次联调无残留会话，Web 可查看 4 份归档日志。[回收实现](../../../src/review_protocol.ts)
- [x] 里程碑 7（主会话与 reviewer 成对复用）。`t5g` 更新开发模板和派发提示，收尾只要求结束当前对话轮次。新评论批次由主会话查找可用子终端，优先将上一批实际使用的 reviewer 作为 `--preferred`，并用 `hc send` 发送新批次任务。
  - 13 项隔离回归通过，覆盖首次交付后保留会话、两批评论复用同一对终端并重置轮次、上一批 reviewer 空闲时优先复用和忙碌时选其他本树候选、空闲和合并或关闭时回收整树，以及 MR 合并时列表读取失败和关闭时下级清理失败后的巡检补回收。`bun run check` 和 `git diff --check` 通过。
  - 2026-11-30 安装新版守护进程、CLI 和模板，按原配置重新生成 LaunchAgent plist，重载后健康检查通过。在 Plane `Test PR` 创建 `TPR-16`，真实 `agent-ready` 标签触发绑定 12，首次交付创建 [GitLab !35](https://git.mytijian.cn/frontend/test-pr/-/merge_requests/35)。
  - 首次交付和评论 `100546`、`100549` 各批均使用 `t66 → t67`，三次均在 R1/A1 通过，对应提交 `388ccad`、`01f5a80`、`38823d0`。采样确认两批返修均在验收通过前保留原远端 SHA，随后更新同一个 MR。第二批差异仅包含联调文档，标记为 `REVISION=2`。
  - 第二批完成后，看板仍显示同一对父子终端，两个批次均为 `completed`，原 MR 保持开放，主会话已开启 900 秒空闲窗口。本轮实测覆盖交付和跨批复用。整树回收及失败重试由隔离回归覆盖。
  - 手动正常退出 `t67` 后，通过评论 `100552` 触发第三批返修。`t66` 仍是原主终端，启动了新 reviewer `t68`，旧 `t67` 保留为已退出记录。第三批以 `38823d0` 及对应通过报告为基线，`t68` 在 R1/A1 验收 `53eba7d` 通过后更新原 MR，远端文档标记为 `REVISION=3`。批次完成后 `t66` 和 `t68` 保持存活。
- 2026-11-30 将验收循环交回 `plane-worker`。在 Herdr 中保留一个主终端和一个验收子终端，消息负责触发下一步，报告与请求记录负责恢复，Bun 保留工单级交付监督。
- 2026-11-30 确认 `review_rounds` 尚未投入使用。移除新库的表和索引定义以及应用读写，旧本地库保持原结构。
- 2026-11-30 主会话交付后默认空闲保留 15 分钟。短时间内收到的人工评论复用开发上下文，超时从原 worktree 和续接记录重新启动。
- 2026-11-30 MR 人工评论按批次重新计数，沿用此前已验收的结果和可用的会话上下文。本批 reviewer 的选择及有效报告的采纳由 `plane-worker` 负责。

<details>
<summary>上一阶段原计划与实施记录（由 Bun 驱动的验收循环）</summary>

# 由 orchestrator 驱动的 worker→reviewer 验收闭环

## 目标

一个 Plane Work Item 的完整交付在 **push 之前**就完成开发与验收闭环：代码在本地反复迭代，直到独立验收 Agent 判定通过或达到轮次上限，才推分支并创建 Merge Request。交付完成后使用者能观察到：

- `hc ls --all` 中同一任务恒不超过 2 条记录，名字固定为 `plane-<ident>` 与 `acc-<ident>`，无遗留 finished 终端。
- MR 上可见的 commit 恒为 1 个，且该 commit 就是 reviewer 验收过的那一份。
- 人工 reviewer 看到的 MR 一定是已通过 Agent 验收的版本，不存在「人工评审与 Agent 验收并行」的窗口。
- 控制台能查到该任务跑到第几轮验收、每轮的结论与问题清单、失败原因。

## 范围

- 包含：
  - `work_bindings` 增加验收相关列，新增 `review_rounds` 表记录逐轮结论。
  - 状态机重构：`queued → working → publishing → mr_open`，验收作为 `working` 下的子事件。
  - worker 常驻单会话，全程 `git commit --amend` 维持单一 commit。
  - orchestrator 在 loop 结束后执行 `git push` 与 `git merge_request` 创建。
  - `templates/plane-worker.md` 移除建 MR 与自驱动验收，`templates/review-worker.md` 改为机读输出与 branch diff 验收。
  - 补全各失败路径的终端回收，patrol 增加 finished 终端兜底扫描。
  - 控制台与管理 CLI 适配新状态。
- 不包含：
  - 已有 `mr_open` 之后的人工评论返修链路（保持现状，仅收窄触发条件）。
  - 多仓库 / monorepo 的多 trunk 适配。
  - 验收阶段引入 CI 流水线结果（reviewer 本地跑 lint/test）。

## 背景

- 相关代码：`src/db.ts`、`src/config.ts`、`src/orchestrator.ts`、`src/gitlab.ts`、`src/patrol.ts`、`src/web/dashboard.ts`、`src/web/dashboard.html`、`bin/herdr-ctl.ts`、`templates/plane-worker.md`、`templates/review-worker.md`。
- 相关文档：`README.md`、`AGENTS.md`。
- 已知约束：
  - 守护进程由 launchd 拉起，**不是任何 hc 终端的父终端**，因此无法使用 `hc wait --children`，只能轮询 `hc ls`。
  - `hc` 0.1.22 实测行为：`hc ls` 隐藏 finished 终端，但记录仍存在且占用名字；`hc get <name>` 对 finished 报 `not_found`，`hc rm <name>` 可删除。
  - 每次 `hc kill` 后必须紧跟 `hc rm`，否则留下 finished 记录。这是「id 遗留」的根因。
  - `--name` 限 1-32 字符、仅 `a-z 0-9 - _ .`。
  - daemon 重启后内存状态全丢，loop 进度必须能从数据库恢复。

## 现状问题

| 问题 | 表现 | 根因 |
| --- | --- | --- |
| MR 建得太早 | 人工评审与 Agent 验收并行，人工意见基于过期代码 | worker 在 push 后立刻建 MR，验收在其后 |
| 失败被误判为成功 | worker 建完 MR 后崩溃，被 reconcile 判为 `mr_open` | 完成判定依赖 `mr_iid` 存在与否的启发式 |
| loop 状态不可见 | 无法知道验收跑到第几轮 | loop 由 codex 按提示词驱动，状态在 LLM 上下文里 |
| 终端遗留 | `acc-<ident>` 成孤儿；超时路径只 kill 不 rm | 清理责任分散在提示词与代码中，且路径不全 |
| 重启后无法恢复 | daemon 重启后验收进度永久丢失 | DB 无验收相关字段 |

## 设计

### 核心原则

| 原则 | 内容 |
| --- | --- |
| 单终端 owner | 只有 worker 改代码，`plane-<ident>` 从 loop 开始活到 loop 结束 |
| 单 commit | 全程 `git commit --amend` 同一个 commit，`origin/<trunk>..HEAD` 恒为 1 个 |
| MR 是产物 | loop 结束（通过或到上限）后才 push + 建 MR |
| 无 force push | 中间状态全在本地，远端只见到最终结果 |
| 状态在代码 | orchestrator 持有轮次、结论、失败原因 |

### 终端拓扑

```
orchestrator (Bun daemon)
  ├─ hc run plane-<ident>   ← 常驻，唯一改代码者
  └─ hc run acc-<ident>     ← 每轮重建，只读验收
```

两者都由 orchestrator 拉起，不使用 `--parent`，生命周期由 orchestrator 掌握。

### 单轮流程

```
worker: plane-<ident>（常驻）
  N=1：读 Work Item → 创建 worktree → 开发
  N>1：收到问题清单 → 继续改同一份代码
  git add -A                          ← 全部进暂存区
  自检暂存区（禁构建产物 / 日志 / 本地配置）
  git commit --amend --no-edit        ← 仍只有 1 个 commit
  git status --porcelain 必须为空
  写 /tmp/round-<ident>-<n>.done → idle

orchestrator 校验（不通过则不浪费验收轮次）
  rev-list --count origin/<trunk>..HEAD == 1
  status --porcelain 为空
  暂存区无黑名单路径
        ↓ 通过
reviewer: acc-<ident>（每轮重建，只读）
  读 Work Item 描述 + 显式引用 Pages → 提炼验收标准
  git diff origin/<trunk>..HEAD    ← 就是最终要推的那一份
  git show --stat HEAD
  在 worktree 内跑 lint / test
  写 verdict 报告（机读格式）

PASS → 通知 worker 收尾退出 → publishing
FAIL → round++ ；< 上限 → hc send 回灌问题清单
               ；达上限 → needs_human=1 → 通知 worker 收尾 → publishing
```

### 状态机

```
queued → working → publishing → mr_open → merged / closed
              ↓ 崩溃 / 超时
        failed / timeout
```

`ACTIVE_STATUSES = ["queued", "working", "publishing", "mr_open"]`

验收不作为并列主状态，而是 `working` 下的子事件，由 `review_round` 表示进度。

### 每轮必须先入暂存区

reviewer 验收的是「本轮全部改动」。若直接 `git commit --amend` 而不先 `git add`，已跟踪但未暂存的修改会漏掉，导致 amend 出的 commit 不含全部改动，**reviewer 验收的版本与最终 push 的版本不一致**。因此每轮固定顺序：

```bash
git add -A
# 校验暂存区不含构建产物、日志、本地配置
git commit --amend --no-edit
git status --porcelain    # 必须为空
```

`git add -A` 会纳入未跟踪文件，因此依赖仓库 `.gitignore` 的完整性；发布前额外校验暂存区路径黑名单（`dist/`、`node_modules/`、`*.log`、`*.tmp`、本地 env 文件）。

### 数据库

`work_bindings` 新增列：

| 列 | 说明 |
| --- | --- |
| `trunk` | 探测到的主分支，首次派发写入，全程复用 |
| `review_round` | 已完成验收轮次 |
| `review_error_count` | 验收异常重拉次数（不占轮次） |
| `verdict_path` | 本轮报告路径 |
| `fail_reason` | 终态失败原因（机读枚举） |
| `needs_human` | 到上限交人工标记 |
| `mr_url` | 建 MR 后的 URL |
| `pushed_at` | 推分支时刻 |
| `working_started_at` | 会话启动时刻 |

新表 `review_rounds`：

```sql
CREATE TABLE IF NOT EXISTS review_rounds (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  binding_id  INTEGER NOT NULL,
  round       INTEGER NOT NULL,
  verdict     TEXT NOT NULL,             -- pass | fail | error
  summary     TEXT NOT NULL DEFAULT '',
  issues      TEXT NOT NULL DEFAULT '',
  report_path TEXT NOT NULL DEFAULT '',
  hc_session  TEXT NOT NULL DEFAULT '',
  started_at  REAL,
  ended_at    REAL
);
CREATE INDEX IF NOT EXISTS idx_review_rounds_binding ON review_rounds(binding_id);
```

`review_notes` 语义收窄为「`mr_open` 之后的人工 MR 评论」，验收意见统一进 `review_rounds`。

迁移：`ALTER TABLE ADD COLUMN` 逐条 `try/catch` 忽略已存在；用 `PRAGMA user_version` 记录版本避免重复执行；`UPDATE work_bindings SET status='working' WHERE status='running'`。

### 主分支探测

```
1. git symbolic-ref --short refs/remotes/origin/HEAD   → origin/master
2. git ls-remote --heads origin master                  → master
3. git ls-remote --heads origin main                    → main
4. 当前分支上溯第一个远端分支
5. 都失败 → failed, fail_reason=no_trunk
```

结果写入 `trunk` 列，后续 push 目标与 diff 基线复用，不重复探测。

### 发布（publishing）

幂等：

```
1. db.mr_iid 已存在 → 跳过创建，只补 Plane 贴链接
2. git push -u origin <branch>        （已推送则 Everything up-to-date，无害）
3. POST /projects/:id/merge_requests
     source=<branch>, target=<trunk>
     title=feat(<ident>): <title> | fix(<ident>): <title>
     description=改动摘要 + 验证结果 + Refs <ident> + Plane-Binding: <id>
4. 回写 mr_iid / mr_url / pushed_at → status=mr_open
```

到达轮次上限时，description 追加「未解决的验收问题」区块，`needs_human=1`，Plane 侧不自动关单。

### 模板调整

`plane-worker.md`：

- 删除 MR 规范、交叉验收两节。
- 新需求与返修共用流程，返修时 prompt 携带问题清单。
- 收尾固定三步：`git add -A` → `git commit --amend --no-edit` → 写 round-done 标记。
- 不 push、不建 MR，写完标记后 idle 等待下一步。
- 无法完成时写 `/tmp/blocked-<ident>.md` 并退出。

`review-worker.md`：

- 验收对象由 MR diff 改为 `git diff origin/<trunk>..HEAD`，明确告知这是最终要推送的唯一 commit。
- 按 Work Item 描述提炼验收标准逐条核对，在 worktree 内跑 lint/test。
- 输出机读格式：

```
## VERDICT
PASS|FAIL
## SUMMARY
一句话结论
## ISSUES
- [BLOCKING] path:line 描述
```

### 失败处置

| 故障 | 检测 | 处置 |
| --- | --- | --- |
| worker 崩溃 | `plane-<ident>` 消失且无 round-done | `failed` / `worker_crash` |
| worker 超时 | 超 `MAX_WORKING_SECONDS` | `hcKillAndRm` → `timeout` |
| 提交校验失败 | commit 数≠1 / 工作区脏 / 黑名单路径 | `hc send` 回灌原因，不占验收轮次 |
| reviewer 崩溃 | `acc-<ident>` 消失且无报告 | `error++`，≤2 重拉，否则 `failed` |
| reviewer 超时 | 超 `MAX_REVIEW_SECONDS` | 同上 |
| 报告非法 | `## VERDICT` 解析失败 | 同上 / `verdict_unparsable` |
| 验收 FAIL | VERDICT=FAIL | `round++`；< 上限回灌；达上限标 `needs_human` |
| push 失败 | 退出码非 0 | `failed` / `push_failed` |
| 建 MR 失败 | API 非 2xx | `failed` / `mr_create_failed`（保留已 push 状态） |
| daemon 重启 | 启动扫描 `working` / `publishing` | 终端不在按崩溃处理；publishing 幂等重试 |
| `blocked` | `hc get` | 快照告警，人工 `hc attach`，不自动处理 |
| 孤儿终端 | `hc ls --all` 中 finished 且前缀 `plane-` / `acc-` | patrol 按 address `hc rm` |

### hc 终端规范

- 每次 spawn 前执行 `hcKillAndRm(name)`，保证名字唯一、无 finished 残留。
- `plane-<ident>` 仅在 `working` 期间存活；`acc-<ident>` 仅单轮存活。
- 同一任务在 `hc ls --all` 中恒不超过 2 条记录，名字固定。
- patrol 每小时扫一次，只删 finished + `plane-` / `acc-` 前缀 + 不与 active 绑定同名；live 终端一律不碰。

### 配置

```ts
MAX_WORKING_SECONDS   = 3600    // 整个 loop 上限（常驻会话下 1 次初始 + 2 次返修）
MAX_REVIEW_SECONDS    = 900     // 单轮验收
MAX_REVIEW_ROUNDS     = 3       // 1 次初始 + 2 次返修
MAX_REVIEW_ERRORS     = 2       // 验收异常重拉，不占轮次
MAX_REVIEW_CONCURRENT = 2       // 验收并发池
```

## 风险

- **状态枚举迁移不彻底**：`'running'` 在 `src/orchestrator.ts`、`src/gitlab.ts`、`src/patrol.ts`、`src/web/dashboard.ts`、`src/web/dashboard.html`、`bin/herdr-ctl.ts` 均有引用，遗漏会导致记录失联（既不调度也不清理）。缓解：实施前用 `grep -rn "'running'" src/ bin/` 全量列出，逐项确认。
- **worker 会话长期存活的内存与上下文膨胀**：常驻会话经历 3 轮返修，codex 上下文可能接近上限。缓解：`MAX_WORKING_SECONDS` 兜底，超时强制收尾。
- **`git add -A` 误纳构建产物**：仓库 `.gitignore` 不完整时会把垃圾提交进唯一 commit。缓解：发布前暂存区黑名单校验 + worker prompt 明确要求。
- **reviewer 每轮重建的 Trust 对话框**：agy 首次打开新目录会弹 Trust，任务可能未送达。缓解：拉起后检查 `first_message.sent`，为 false 时 `hc keys enter` 后补发；同一 worktree 第 2 轮起目录已受信。
- **无自动化测试覆盖**：仓库尚无测试套件，调度逻辑改动无法通过 CI 验证。缓解：按 README 端到端联调清单，用测试工单逐步核对入队、会话启动、验收轮次、MR 创建与绑定。

## 里程碑

1. **数据层**：`src/db.ts` 新增列与 `review_rounds` 表，`ACTIVE_STATUSES` 扩展，`running → working` 迁移；`src/config.ts` 新增常量。验收条件：`bun run check` 通过，启动 daemon 后旧库可正常打开且 `status='running'` 记录已迁移。
2. **模板**：`templates/plane-worker.md` 移除建 MR 与自驱动验收；`templates/review-worker.md` 改为 branch diff + 机读输出。验收条件：`hc templates` 能列出，模板正文无 push / 建 MR 指令。
3. **MR 创建能力**：`src/gitlab.ts` 新增 `createMergeRequest` 与 trunk 探测，`trunk` 写入数据库。验收条件：对测试仓库能成功创建 MR 并回写 `mr_iid`、`mr_url`。
4. **状态机主体**：`src/orchestrator.ts` 改为 `dispatchWorking` / `validateSubmission` / `dispatchAcceptance` / `reconcileAcceptance` / `publishBinding` 五段。验收条件：测试工单完整跑通「开发 → 验收 FAIL → 返修 → 验收 PASS → push → MR」。
5. **兜底与回收**：`src/patrol.ts` 增加超时判定与 finished 终端扫描；各 spawn 路径统一 `hcKillAndRm`。验收条件：人为制造孤儿终端后一轮 patrol 内被回收；`hc ls --all` 无 `plane-` / `acc-` 残留。
6. **展示与 CLI**：`src/web/dashboard.ts`、`dashboard.html`、`bin/herdr-ctl.ts` 适配新状态，展示轮次、逐轮结论、失败原因；新增 `herdr-ctl retry <binding-id>`。验收条件：控制台能正确渲染 `working` / `publishing` 状态与轮次进度。

## 验证方式

- 命令：`bun run check`，预期 daemon 与 CLI 两个入口均构建成功。
- 命令：`curl -fsS http://127.0.0.1:9000/healthz`，预期响应 `ok`。
- 行为检查（完整闭环）：
  1. 给测试工单打 `agent-ready`，观察入队与 `plane-<ident>` 拉起。
  2. worker 首轮完成后，确认 `/tmp/round-<ident>-1.done` 出现且 `acc-<ident>` 被拉起。
  3. 人为让 reviewer 判 FAIL，确认 `review_round` 递增且问题清单被回灌到 worker。
  4. 最终 PASS 后确认远端只有 1 个 commit，MR 描述含 `Plane-Binding: <id>`。
  5. 确认 `hc ls --all` 中该任务无遗留终端。
- 行为检查（失败路径）：
  1. worker 超时：确认被 `hcKillAndRm` 且状态为 `timeout`。
  2. reviewer 连续崩溃：确认 `review_error_count` 递增至上限后转 `failed`。
  3. 达轮次上限：确认 MR 描述含未解决问题清单且 `needs_human=1`。
  4. daemon 重启：确认 `working` 记录能恢复调度。

## 进度记录

- [x] 里程碑 1（数据层）：`src/config.ts` 新增 `REVIEW_TEMPLATE`、`MAX_WORKING_SECONDS`、`MAX_REVIEW_SECONDS`、`MAX_REVIEW_ROUNDS`、`MAX_REVIEW_ERRORS`、`MAX_REVIEW_CONCURRENT`；`src/db.ts` 扩展 `ACTIVE_STATUSES`、`work_bindings` 新增 9 列、创建 `review_rounds` 表与索引，并完成 `PRAGMA user_version = 1` 与 `running → working` 迁移。已通过 `bun run check` 与旧库幂等迁移测试。
- [x] 里程碑 2（模板）：重写 `templates/plane-worker.md`、`templates/app-worker.md`、`templates/review-worker.md`，移除 worker 侧 push 与建 MR 指令，统一为本地单 commit + `/tmp/round-<ident>-<n>.done` 轮次标记；reviewer 改为基于 `git diff origin/<trunk>..HEAD` 验收并输出机读 `## VERDICT` / `## SUMMARY` / `## ISSUES` 格式。已核对 `hc templates` 与关键字检查。
- [x] 里程碑 3（MR 创建能力）：`src/hc.ts` 补齐 `makeAccName`、`hcLsAll`、`hcGetInfo`、`hcSend`、`hcKeys`、`hcRm` 及容错 `hcKillAndRm`；`src/plane.ts` 新增 `commentPlaneWorkItem`；`src/gitlab.ts` 实现 `detectTrunk`、`resolveGitlabProjectId`、`createMergeRequest`（含 409 幂等查询），收窄 `handleGitlabNoteEvent` 为仅 `mr_open`，`merge` 阶段按 `needs_human` 控制是否关单并统一 `hcKillAndRm`。已通过 `bun run check` 与本地 git 仓库 `detectTrunk` 单元测试。
- [x] 里程碑 4（状态机主体）：重构 `src/orchestrator.ts` 为 `dispatchWorking` / `validateSubmission` / `dispatchAcceptance` / `reconcileAcceptance` / `publishBinding` 五段闭环及 `dispatchMrReviewWakeup`；`src/cleanup.ts` 增加 `cleanupTmpArtifacts` 并一并回收 `acc-` 终端。已通过 `bun run check` 及 `parseVerdictReport` / `findBlacklistedPaths` / `validateSubmission` 单元测试。
- [x] 里程碑 5（兜底与回收）：`src/patrol.ts` 新增 `reapTimeoutBindings`（working 超时兜底）与 `reapOrphanTerminals`（按 `hc ls --all` 扫描 finished 且非活跃 `plane-`/`acc-` 前缀终端并 `hc rm`），独立于 Plane API 扫描执行。已通过 `bun run check` 与全库 `hc kill` 调用审计。
- [x] 里程碑 6（展示与 CLI）：`src/web/dashboard.ts` 与 `src/web/dashboard.html` 适配 `working` / `publishing` 状态、验收池、逐轮验收弹窗与 MR 链接；`bin/herdr-ctl.ts` 适配新状态、新增 `rounds <id>` 命令并在 `retry` 中完整重置验收列与历史记录。已通过 `bun run check`、`statusSnapshot()` 与 `herdr-ctl` 实测。

## 决策记录

- 2026-11-30：采用「orchestrator 驱动」而非「agent 自驱动」验收闭环。理由：agent 自驱动时，失败检测与失败处置在同一进程内，进程死亡即丢失全部状态；且 worker 崩溃会造成「建了 MR 但未验收」被误判为成功。影响：loop 状态迁入数据库，orchestrator 持有调度权。
- 2026-11-30：MR 在 loop 结束后创建，而非开发完成即创建。理由：避免人工评审与 Agent 验收并行，人工意见基于过期代码；且满足「一个 Work Item 的 loop 全部执行完才提 MR」的业务规则。影响：reviewer 验收对象由 MR diff 改为 `origin/<trunk>..HEAD` 分支 diff。
- 2026-11-30：worker 保持单会话常驻，返修不重建终端。理由：只有 worker 改代码，会话连续可保留上下文；单一 commit 通过反复 `--amend` 维持，避免 commit 数量膨胀。影响：状态机主状态由 `developing` / `reviewing` 合并为 `working`，验收降级为子事件。
- 2026-11-30：每轮提交前必须先 `git add -A` 再 `--amend`。理由：保证 reviewer 验收的暂存区内容与最终 push 的 commit 完全一致，reviewer 能确认本轮到底改了什么。影响：worker 收尾固定为三步，并增加暂存区黑名单校验。
- 2026-11-30：主分支探测优先 `origin/HEAD`，其次 `master`，再次 `main`。理由：仓库实际以 master 为主，需兼容 main。影响：`work_bindings` 新增 `trunk` 列缓存探测结果。
- 2026-11-30：返修使用 `--amend` 而非追加 commit。理由：loop 全程在本地完成，远端只见到最终结果，单一 commit 使 MR 历史干净且无需 force push。影响：worker prompt 必须明确禁止新建 commit。
- 2026-11-30：验收失败达到轮次上限后仍创建 MR，并在描述中列出未解决问题交人工处理。理由：用户明确要求「交给人工」。影响：`needs_human` 标记，Plane 侧不自动关单。

## 参考

- hc 行为依据：`hc` 0.1.22 实测（`hc ls --all`、`hc rm` 对 finished 终端的行为）。
- 相关模块说明见 `AGENTS.md`「项目结构」与 `README.md`。

</details>
