# MR 与任务状态的飞书通知

## 目标

- MR 交付待审、评论返修完成、返修需人工介入、任务未产出 MR 而失败时，`.env` 中配置的飞书群自定义机器人各收到一张卡片，卡片带工单、MR 和排查入口。
- 同一事件只发送一次。同一交付先后经过 GitLab Webhook 和调度对账两条路径确认时不重复发送；`herdr-ctl retry` 重跑后再次失败会重新提醒。
- 通知失败或结果不明只写日志和通知记录，不改变绑定状态，也不阻塞调度循环和 Webhook 响应。
- 未配置 `FEISHU_WEBHOOK` 时行为与现在完全一致，不写通知记录。
- 消息正文由 `templates/notify/` 下的模板决定，修改已安装的模板后，下一条通知即采用新内容。

## 范围

- 包含：
  - `src/mr-notify.ts`：事件入口 `notifyBinding()`、去重领取、模板渲染、调用 `src/notify.ts` 的飞书渠道。
  - SQLite 新表 `notifications`。
  - `src/orchestrator.ts`、`src/gitlab.ts` 中各事件的调用点。
  - `templates/notify/*.md` 默认模板，守护进程从仓库原地读取。
  - `.env.example` 中 `FEISHU_WEBHOOK`、`NOTIFY_EVENTS` 的说明，README 与 `docs/notify.md` 的接入说明。
  - `tests/` 中渲染、去重和事件过滤的测试。
- 不包含：
  - 飞书应用私聊、按邮箱查 `open_id`、群内 @ 指定的人。
  - 邮件、钉钉、企业微信等其他渠道接入业务流程（模块已支持，本期不接）。
  - 设置 GitLab MR 审核人，或按 GitLab 审核人、Plane 负责人分别通知。
  - 失败自动重发、发送队列和 Web 控制台中的通知展示。
  - 飞书机器人签名校验。

## 背景

- 相关代码：
  - `src/notify.ts`：多渠道发送，移植自 bug-automation，说明见 `docs/notify.md`。
  - `src/orchestrator.ts`：`reconcileWorkingRows` 中的 `[delivered]`、`[mr-fix-done]`、`[mr-fix-human]`、返修主会话退出与超时、交付对账无 MR 的 `failed`/`timeout`；派发阶段的 `repo_not_found`、`no_trunk`、`worker_spawn_failed`。
  - `src/gitlab.ts`：`handleGitlabMrEvent` 中首次绑定 MR 进入 `mr_open`，以及 `close`、`merge` 分支。
  - `src/review_protocol.ts`：`state.json` 的 `delivery`（`sha`、`round`、`needs_human`）、`mr_fix`（`batch_id`、`note_ids`、`commit_sha`、`last_error`）。
  - 参考实现：bug-automation `scripts/lib/mr-review-notification.mjs`、`templates/mr-review-notification.md`、`docs/mr-review-notifications.md`。
- 已知约束：
  - 交付确认有两条路径，先后顺序不确定，因此通知不能只挂在其中一处。
  - Agent 创建的 MR 当前不指定审核人，本期只发群消息。
  - 飞书卡片正文按 Markdown 渲染，工单标题、失败原因等动态文本必须转义，避免伪造链接或 @。
  - 机器人若设置了关键词安全策略，卡片标题需包含该关键词。
  - 守护进程是单进程，`bun:sqlite` 同步执行，去重领取可在同一事务内完成。

## 设计

### 事件与调用点

| 事件 | 调用位置 | 去重键 | 默认启用 |
| --- | --- | --- | --- |
| `delivered` | `orchestrator.ts` `[delivered]`；`gitlab.ts` 首次绑定 MR 并进入 `mr_open` | `delivered:<binding>:<mr_iid>` | 是 |
| `fix_done` | `orchestrator.ts` `[mr-fix-done]` | `fix_done:<binding>:<batch_id>` | 是 |
| `fix_needs_human` | `orchestrator.ts` `[mr-fix-human]`、返修 `worker_exited`、返修 `fix_timeout` | `fix_needs_human:<binding>:<batch_id 或 fail_reason>` | 是 |
| `failed` | `orchestrator.ts` 交付对账无 MR（`failed`/`timeout`）、`repo_not_found`、`no_trunk`、`worker_spawn_failed` | `failed:<binding>:<working_started_at 或 started_at>` | 是 |
| `merged` | `gitlab.ts` `merge` 分支，附带 Plane 是否已自动关单 | `merged:<binding>:<mr_iid>` | 否 |
| `closed` | `gitlab.ts` `close` 分支 | `closed:<binding>:<mr_iid>` | 否 |

`delivered` 在 `needs_human=1` 时使用需人工审查的标题与段落，不单独设事件。`NOTIFY_EVENTS` 用逗号列出启用的事件，未设置时取上表默认值。

调用点在状态更新语句之后、`continue` 之前调用 `notifyBinding(fresh, event, detail)`，只传已在本地的数据，不额外查询 GitLab 或 Plane。

### 去重与发送

```sql
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  binding_id INTEGER NOT NULL,
  event TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,          -- sending / accepted / failed / unknown
  code TEXT NOT NULL DEFAULT '',
  created_at REAL NOT NULL,
  finished_at REAL,
  UNIQUE (dedup_key, channel)
)
```

1. `notifyBinding` 同步执行 `INSERT OR IGNORE` 写入 `sending`。插入未生效说明已有记录，直接返回，不再发送。
2. 领取成功后异步渲染并发送，调用方不等待。完成后回写 `status`、`code`、`finished_at`，并写一行 `[notify]` 日志，日志只含事件、绑定 ID 和结果码。
3. `unknown`、`failed` 不自动重发。确认未送达需要补发时，删除对应记录后重新触发事件，方法写入 `docs/notify.md`。
4. 守护进程重启时遗留的 `sending` 记录保持原样，不重发，日志提示需人工核对。
5. 建表使用 `CREATE TABLE IF NOT EXISTS`，不提升 `user_version`，不改动现有两张表。

### 模板

- 每个事件一个文件：`templates/notify/<event>.md`。首行为卡片标题，其后为 Markdown 正文。
- 守护进程从 `.env` 所在仓库的 `templates/notify/` 原地读取（见决策记录修订），每次发送时读取，读取失败或文件缺失时使用打包进 bundle 的默认模板，并写一行警告日志。
- 语法沿用 bug-automation 的简化版：`{{变量}}` 替换，`{{#flag}}…{{/flag}}` 条件为真时显示，`{{^flag}}…{{/flag}}` 条件为假时显示。未知变量使本次渲染失败，记为 `failed / INVALID_MESSAGE`。
- 除 URL 外的动态文本做 Markdown 转义；URL 只接受 `http`/`https`。

可用变量，全部取自 `work_bindings` 行和工单目录中的 `state.json`、批次文件：

| 变量 | 来源 |
| --- | --- |
| `binding.id` | `work_bindings.id` |
| `work.ident` / `work.title` | `ident` / `prompt_title` |
| `work.url` | `PLANE_URL/<workspace>/projects/<plane_project_id>/issues/<work_item_id>` |
| `repo` / `branch` / `trunk` | `repo_name` / `branch` / `trunk` |
| `mr.iid` / `mr.url` | `mr_iid` / `mr_url` |
| `commit.shortSha` | `delivery.sha` 或 `mr_fix.commit_sha` 前 8 位 |
| `review.round` | `delivery.round` |
| `fix.batchId` / `fix.noteCount` | `mr_fix.batch_id` / `mr_fix.note_ids.length` |
| `status` / `failReason` | 绑定状态 / `fail_reason` |
| `needsHuman` / `planeClosed` | 条件标记 |

默认模板草稿：

`delivered.md`
```markdown
{{#needsHuman}}MR 需人工审查{{/needsHuman}}{{^needsHuman}}MR 待审核{{/needsHuman}}｜{{repo}} !{{mr.iid}}
**{{work.title}}**
工单：[{{work.ident}}]({{work.url}})
MR：[!{{mr.iid}}]({{mr.url}})　{{branch}} → {{trunk}}　提交 {{commit.shortSha}}
{{#needsHuman}}
验收第 {{review.round}} 轮仍未通过，已达轮次上限，请人工审查。
{{/needsHuman}}
{{^needsHuman}}
验收第 {{review.round}} 轮通过。
{{/needsHuman}}
```

`fix_done.md`
```markdown
MR 返修完成｜{{repo}} !{{mr.iid}}
**{{work.title}}**
已按 {{fix.noteCount}} 条评论返修，推送提交 {{commit.shortSha}}，请复审。
MR：[!{{mr.iid}}]({{mr.url}})
```

`fix_needs_human.md`
```markdown
MR 返修需人工｜{{repo}} !{{mr.iid}}
**{{work.title}}**
返修未完成：{{failReason}}
MR：[!{{mr.iid}}]({{mr.url}})
现场已保留，排查：`herdr-ctl reports {{binding.id}}`
```

`failed.md`
```markdown
任务失败｜{{work.ident}}
**{{work.title}}**
状态：{{status}}　原因：{{failReason}}
工单：[{{work.ident}}]({{work.url}})
排查：`herdr-ctl log {{binding.id}}`，重跑：`herdr-ctl retry {{binding.id}}`
```

`merged.md` / `closed.md` 各两到三行，`merged` 用 `planeClosed` 显示工单是否已自动关闭。

## 风险

- **Webhook 与对账同时确认交付导致重复发送**：唯一约束加同步领取保证只发一次。测试覆盖两次调用同一去重键。
- **通知拖慢调度或 Webhook**：发送异步执行，`NotificationKit` 超时设为 10 秒。调用点只做一次同步插入。
- **动态文本破坏卡片或伪造链接**：统一转义，URL 校验协议，测试覆盖含 `[]()` `<at>` 的标题。
- **群内泄露信息**：卡片只含工单标题、链接、失败原因码和本地排查命令，不含 `.env` 中的值、日志正文或报告内容。Webhook 应指向有权查看这些项目的群。
- **模板改错导致通知失败**：渲染失败只影响该条通知并记录 `INVALID_MESSAGE`，回退方式是恢复默认模板或重跑 `./install.sh`。
- **回滚**：删除 `.env` 中的 `FEISHU_WEBHOOK` 并重启即停止发送；`notifications` 表保留不影响旧版本运行。

## 里程碑

1. **通知核心**：`src/mr-notify.ts`（事件过滤、去重领取、模板渲染、飞书发送、结果回写）、`notifications` 建表、`templates/notify/` 默认模板、打包内置默认模板。验收：单元测试覆盖渲染、转义、未知变量、条件块、`NOTIFY_EVENTS` 过滤、同键只领取一次、未配置 Webhook 不写记录；`bun run test`、`bun run check`、`bunx tsc -p .` 通过。
2. **接入调度与 Webhook**：在设计表中的调用点接入，`install.sh` 安装通知模板，`.env.example`、README、`docs/notify.md` 更新。验收：临时 HOME 运行 `./install.sh` 后模板就位；用测试 Webhook 地址的模拟服务回放 `delivered` 两次（Webhook 与对账各一次）只收到一次请求；`failed` 在 `retry` 后可再次发送。
3. **真实联调**：本机 `.env` 配置测试群 Webhook，重装并重启服务。在 Plane `Test PR` 项目建测试工单打 `agent-ready`，核对 `delivered` 卡片；在 MR 留 `@plane` 评论，核对 `fix_done` 卡片；人为制造一次 `repo_not_found`，核对 `failed` 卡片。验收：每个事件群里各一张卡片，`notifications` 记录为 `accepted`，链接可打开。

## 验证方式

- 命令：`bun run test`、`bun run check`、`bunx tsc -p .` 全部通过；`curl -fsS http://127.0.0.1:8901/healthz` 返回 `ok`。
- 行为检查：
  - 日志出现 `[notify] event=delivered binding=<id> status=accepted`，同一绑定不出现第二条 `delivered`。
  - `sqlite3 ~/.local/share/herdr-queue/jobs.db "SELECT event, dedup_key, status, code FROM notifications"` 与群内卡片一一对应。
  - 去掉 `FEISHU_WEBHOOK` 后重启，跑一单不新增通知记录，调度行为与改动前一致。

## 进度记录

- [x] 里程碑 1（2026-12-01）：新增 `src/mr-notify.ts`、`notifications` 建表、`templates/notify/` 六个默认模板（经 `with { type: "text" }` 打包进 bundle）、`NOTIFY_EVENTS` 配置。`tests/mr-notify.test.ts` 覆盖模板语法与非法模板、正文转义与标题纯文本、链接协议校验、全部内置模板在两种条件下渲染、Webhook 未配置与事件未启用不写记录、同键只发一次、`unknown`/抛错/`INVALID_MESSAGE` 结果回写、已安装模板优先、遗留 `sending` 提示、`NOTIFY_EVENTS` 解析。
- [x] 里程碑 2（2026-12-01）：按设计表接入 `orchestrator.ts`（10 处）与 `gitlab.ts`（交付、关闭、合并），`closePlaneWorkItem` 改为返回是否关单成功供 `merged` 使用；`herdr-ctl retry` 清除该绑定通知记录；启动时提示遗留 `sending`。`install.sh` 安装通知模板。以本地自签 HTTPS 服务模拟飞书：同一 MR `open` 事件投递两次再加一次对账确认，只收到 1 个请求，卡片标题 `MR 待审核｜demo !12`，记录为 `accepted`。`bun run test` 109 项通过，`bun run check`、`bunx tsc -p .` 通过；临时 HOME 运行 `./install.sh` 后 6 个通知模板就位。文档更新 `docs/notify.md`、`docs/database.md`、README、`.env.example`。
- [x] 里程碑 3（2026-12-01 至 2026-12-02）：真实联调完成，交付、返修与失败卡片均已在群内收到，用户确认验收。
  - 本机 `.env` 配置 `FEISHU_WEBHOOK` 后重装重启，`/healthz` 返回 `ok`。
  - 在 Plane `Test PR` 创建「E2E 验证：飞书通知全流程」（TPR-18，绑定 14，仓库 `frontend/test-pr`）。17:13 入队并启动主会话，17:59 交付 [MR !37](https://git.mytijian.cn/frontend/test-pr/-/merge_requests/37)，`[notify] event=delivered key=delivered:14:37 status=accepted`，用户确认群内收到提醒。
  - 18:02 在 MR !37 留 `@plane` 评论，复用主终端 t6g 启动返修批次 `mrfix-14-1796119365417`；18:06 返修完成，`[notify] event=fix_done status=accepted`。返修期间 GitLab `update` 事件未重复触发 `delivered`。
  - `notifications` 表两条记录均为 `accepted`。
  - 2026-12-02 绑定 15（test-pr-19）主会话两次异常退出，发出 `failed` 卡片：19:09 `failed:15:1796209742.537:worker_exited:developing:exited`、19:15 `failed:15:1796210065.628:worker_exited:developing:exited`，飞书均返回 `accepted`。两次去重键的启动时间不同，说明 `herdr-ctl retry` 后再次失败会重新提醒；对应记录已随 `retry` 按设计清除，日志保留结果。失败卡片由真实 `worker_exited` 触发，未另行制造 `repo_not_found`，两者走同一 `failed` 模板与发送路径。
  - 同一绑定随后交付 MR !38，`delivered:15:38` 为 `accepted`，未出现重复交付通知。
  - 2026-12-03 归档前复核：`bun test tests/mr-notify.test.ts` 10 项通过，`/healthz` 返回 `ok`，正式库 `notifications` 现存记录均为 `accepted`。
  - 联调中出现的 reviewer 缺少 `LJ_API_KEY` 问题不属于本计划，原因是 hc 启动的 shell 未加载登录环境，已在 hc 侧解决，技术债清单中的对应条目已移除。

## 决策记录

- 2026-12-01（修订首条决策）：改为与 newapi-check-in 相同的做法，所有配置了凭据的渠道都发送，不再只发飞书。每个渠道在 `notifications` 中独立去重；飞书、Server 酱用 Markdown 正文，其余渠道用纯文本；邮件收件人取 `EMAIL_TO`（逗号分隔）。理由：用户要求配置即发送并支持多渠道。影响：新增渠道后只对此后的事件生效，已发过的渠道不重复。

- 2026-12-01：`herdr-ctl retry` 删除该绑定的全部通知记录，而非只删 `failed`。理由：重跑会清空 `mr_iid` 并重新交付，若保留旧 `delivered` 记录，复用同一 MR 编号时会漏发。影响：重跑后的各事件都会重新提醒，旧通知结果不再保留。
- 2026-12-01：`failed` 去重键为 `<working_started_at 或 created_at>:<fail_reason>`。理由：派发前失败（`repo_not_found` 等）没有启动时间，加入失败原因可区分同一轮内的不同失败。
- 2026-12-01：卡片标题按纯文本渲染不转义，正文动态文本做 Markdown 转义。理由：飞书卡片标题为 `plain_text`，转义字符会原样显示。

- 2026-12-01：本期只接飞书群自定义机器人（`FEISHU_WEBHOOK`），不做应用私聊和 @。理由：Agent 创建的 MR 没有审核人，暂无可靠的接收人映射；群消息无需额外权限即可验证流程。影响：消息不保证被指定的人看到，后续可在同一去重表上增加按人发送的渠道。
- 2026-12-01：去重放在 SQLite 的 `notifications` 表，以事件去重键加渠道为唯一键，结果不明不自动重发。理由：两条交付确认路径顺序不确定，且沿用 notify 不重试的原则。影响：补发需人工删除记录后重新触发。
- 2026-12-01：`merged`、`closed` 默认不发，可通过 `NOTIFY_EVENTS` 开启。理由：这两类是结果通知，不需要有人处理，默认开启会稀释待办类消息。
- 2026-12-01：模板放在 `templates/notify/`，安装到 `~/.config/plane-herdr/notify/` 并在发送时读取，缺失时用内置默认模板。理由：与 `templates/herdr/` 的安装方式一致，修改已安装模板无需重启。
- 2026-12-01（修订上一条）：通知模板不再复制，默认从 `HERDR_ENV_FILE` 所在仓库的 `templates/notify/` 原地读取。理由：模板只由本守护进程读取，与 `.env` 同样原地使用即可，改完无需重装；Herdr 角色模板由 herdr-core 从 `~/.config/herdr-core/templates/` 读取，仍需复制。影响：移动仓库后需重跑 `./install.sh`（与 `.env` 相同）。
- 2026-12-01：去掉 `NOTIFY_TEMPLATE_DIR` 环境变量，模板目录固定为 `.env` 所在仓库的 `templates/notify/`。理由：仓库位置固定，覆盖项没有使用场景。
