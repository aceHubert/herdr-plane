# SQLite 数据库结构

守护进程用 `bun:sqlite` 保存工单队列和 GitLab 交付记录。数据库路径由 `QUEUE_DB` 指定，默认是 `~/.local/share/herdr-queue/jobs.db`。文件库初始化时启用 WAL。应用表为 `work_bindings`、`review_notes` 和通知去重表 `notifications`，旧版本可能创建的验收表见文末。[配置](../src/config.ts) · [建表与迁移](../src/db.ts)

## 表关系

```text
work_bindings.id
├── review_notes.binding_id   一条绑定可收到多条 MR 返修意见
└── notifications.binding_id  一条绑定可产生多条状态通知
```

`work_bindings`、`review_notes` 两张表的 `id` 都是 `INTEGER PRIMARY KEY AUTOINCREMENT`。`binding_id` 由应用代码关联 `work_bindings.id`。`work_bindings` 未声明外键、`CHECK` 或业务唯一约束；`review_notes` 在非空 `gitlab_note_id` 上建有部分唯一索引用于 Webhook 与轮询去重。[建表与迁移](../src/db.ts)

下表的 `—` 表示字段未声明默认值。所有 `*_at` 字段使用 Unix 秒，可带小数。

## `work_bindings` 工单交付绑定

Plane Webhook 和巡检只为 `backlog`、`unstarted`、`triage` 分组的工单创建新绑定。无法确定分组时跳过，巡检还会跳过已有任何绑定记录的工单。

新绑定在一次事务中完成防重、随机命名和插入。使用 `crypto.randomBytes(3)` 分别生成两个六位小写十六进制后缀，避开已登记的分支和主控后缀。分支与工作树共用第一个，主控使用第二个。旧记录无需迁移，`retry`、`resume` 和空闲回收后重启均沿用库中原值。

- `branch` 为 `feat/<ident>-<hash>`。
- `worktree_path` 为 `WORKTREES_ROOT/<repo_name>/<ident>-<hash>`。
- `hc_session` 为 `plane-main-<hash>`。独立审核每次启动时随机生成 `mr-verify-<hash>`，终端地址记入 `state.json` 的 `auto_review.reviewer_terminal_id`。

一条记录把 Plane 工单、仓库、worktree、主控及 GitLab MR 串起来。入队时，应用按 `work_item_id`、`repo_name` 和活跃状态检查重复绑定。GitLab 事件可通过 MR 描述里的 `Plane-Binding: <id>` 绑定，合并及关闭事件优先通过 `gitlab_project_id` 和 `mr_iid` 查找。[入队逻辑](../src/enqueue.ts) · [GitLab 事件](../src/gitlab.ts)

| 字段 | 类型 | 约束 | 默认值 | 用途 |
| --- | --- | --- | --- | --- |
| `id` | `INTEGER` | 自增主键 | — | 本地绑定 ID |
| `work_item_id` | `TEXT` | `NOT NULL` | — | Plane 工单 ID |
| `plane_project_id` | `TEXT` | `NOT NULL` | — | Plane 项目 ID |
| `plane_workspace` | `TEXT` | `NOT NULL` | `''` | Plane 工作区配置键 |
| `ident` | `TEXT` | `NOT NULL` | — | 用于展示及命名的工单标识 |
| `repo_name` | `TEXT` | `NOT NULL` | — | 仓库名称 |
| `repo_dir` | `TEXT` | `NOT NULL` | — | 本地仓库目录 |
| `worktree_path` | `TEXT` | `NOT NULL` | — | 工单的 worktree 路径 |
| `branch` | `TEXT` | `NOT NULL` | — | 工单的工作分支 |
| `hc_session` | `TEXT` | `NOT NULL` | — | 绑定的主控终端名，供派发鉴权和续接 |
| `template` | `TEXT` | `NOT NULL` | — | 主控模板名，默认 `plane-orchestrator` |
| `is_app` | `INTEGER` | 可空 | — | 历史列，保留但不再读写 |
| `platform_hint` | `TEXT` | `NOT NULL` | `'General'` | 仓库检测到的端，供主控和面板参考，不参与调度 |
| `prompt_title` | `TEXT` | `NOT NULL` | `''` | 传给 Agent 的工单标题 |
| `gitlab_project_id` | `INTEGER` | 可空 | — | GitLab 项目 ID |
| `mr_iid` | `INTEGER` | 可空 | — | GitLab 项目内的 MR 编号 |
| `status` | `TEXT` | `NOT NULL` | `'queued'` | 绑定状态 |
| `started_at` | `REAL` | 可空 | — | 开发或返修派发时间 |
| `created_at` | `REAL` | `NOT NULL` | — | 入队时间 |
| `trunk` | `TEXT` | `NOT NULL` | `''` | 目标主分支 |
| `review_round` | `INTEGER` | `NOT NULL` | `0` | 上一流程已完成的验收轮次 |
| `review_error_count` | `INTEGER` | `NOT NULL` | `0` | 上一流程的验收执行异常计数 |
| `verdict_path` | `TEXT` | `NOT NULL` | `''` | 上一流程记录的验收报告路径 |
| `fail_reason` | `TEXT` | `NOT NULL` | `''` | 最近一次受阻、失败或超时的原因 |
| `needs_human` | `INTEGER` | `NOT NULL` | `0` | `1` 表示需要人工介入，阻止自动审核合并和自动关闭 Plane 工单 |
| `mr_url` | `TEXT` | `NOT NULL` | `''` | MR 链接 |
| `pushed_at` | `REAL` | 可空 | — | 分支推送时间 |
| `working_started_at` | `REAL` | 可空 | — | 当前处理阶段的起点，用于计算执行时限 |
| `stalled_seconds` | `REAL` | `NOT NULL` | `0` | 本阶段内已结束的停摆总时长（秒），计算执行时限时扣除，进入 `working` 时清零。停摆指任务未结束而整棵会话树没有 Agent 处于 `working`（如 429 或额度用尽时的 `blocked`） |
| `stall_since` | `REAL` | 可空 | — | 进行中的停摆起点，`NULL` 表示未停摆；停摆期间执行时限暂停，满 `STALL_RELEASE_SEC` 不占并发槽，超过 `STALL_MAX_SECONDS` 按 `stall_timeout` 收口 |

活跃状态为 `queued`、`working`、`publishing`、`mr_open` 和 `blocked`。首次开发和返修共用 `MAX_CONCURRENT` 个工单槽。每次派发前重新解析仓库，不依赖历史平台标志。[状态常量](../src/db.ts) · [调度流程](../src/orchestrator.ts)

- 首次交付的 `state.json` 出现 `phase=blocked`，或原 MR 批次通过 `fail-mr-fix` 记录 `mr_fix.status=needs_human`，调度器将绑定置为 `blocked`，写入 `needs_human=1` 和 `fail_reason`。此状态防止重复入队，保留本地提交和 worktree，不占并发槽，不计执行时限。
- `herdr-ctl resume <id>` 使绑定恢复为 `working` 并重置执行计时。若 `mr_iid` 非空，受阻期间也接收 MR 评论、合并与关闭事件，新修改意见可开启返修批次。自动合并与 `@plane resume` 仅处理 `mr_open`。
- MR 合并后转为 `merged`，直接关闭后转为 `closed`。处理失败或超时分别记录为 `failed` 和 `timeout`。Plane 工单的 `completed` 由[合并后的关单逻辑](../src/gitlab.ts)更新，SQLite 的 `status` 只记录交付绑定状态。

## `review_notes` MR 返修意见

保存已绑定 MR 上触发返修的人工评论与独立审核打回意见，`handled` 用于追踪处理情况。[评论入库](../src/gitlab.ts) · [返修调度](../src/orchestrator.ts)

| 字段 | 类型 | 约束 | 默认值 | 用途 |
| --- | --- | --- | --- | --- |
| `id` | `INTEGER` | 自增主键 | — | 评论记录 ID |
| `binding_id` | `INTEGER` | `NOT NULL` | — | 所属绑定的 `work_bindings.id` |
| `author` | `TEXT` | `NOT NULL` | — | 评论作者，独立审核打回意见仍记为 `merge-reviewer` |
| `file_loc` | `TEXT` | `NOT NULL` | `''` | 评论关联的文件与行号 |
| `note` | `TEXT` | `NOT NULL` | — | 评论正文 |
| `note_url` | `TEXT` | `NOT NULL` | `''` | 评论链接 |
| `created_at` | `REAL` | `NOT NULL` | — | 评论记录的创建时间 |
| `handled` | `INTEGER` | `NOT NULL` | `0` | `0` 待处理，`1` 已处理 |
| `gitlab_note_id` | `INTEGER` | 可空，非空唯一索引 | — | GitLab Note ID，用于 Webhook 与主动轮询幂等去重 |

## `notifications` 状态通知

记录工单与 MR 状态通知的去重领取和发送结果。`(dedup_key, channel)` 唯一，同一事件在同一渠道只发送一次。没有任何渠道凭据时不写入。`herdr-ctl retry` 删除该绑定的全部记录，重跑后再次交付或失败会重新提醒。[通知](../src/mr-notify.ts) · [说明](notify.md)

| 字段 | 类型 | 约束 | 默认值 | 用途 |
| --- | --- | --- | --- | --- |
| `id` | `INTEGER` | 自增主键 | — | 记录 ID |
| `binding_id` | `INTEGER` | `NOT NULL` | — | 所属绑定的 `work_bindings.id` |
| `event` | `TEXT` | `NOT NULL` | — | `delivered`、`delivery_blocked`（交付受阻）、`fix_done`、`fix_needs_human`、`failed`、`blocked`（终端停摆）、`merged`、`closed`、`auto_merge_needs_human` |
| `dedup_key` | `TEXT` | `NOT NULL`，与 `channel` 联合唯一 | — | `<event>:<binding_id>:<事件内标识>` |
| `channel` | `TEXT` | `NOT NULL` | — | 发送渠道：`feishu`、`dingtalk`、`wecom`、`telegram`、`email`、`pushplus`、`serverPush` |
| `status` | `TEXT` | `NOT NULL` | — | `sending`、`accepted`、`failed`、`unknown`、`partial`（邮件部分收件人被拒） |
| `code` | `TEXT` | `NOT NULL` | `''` | 固定结果码，例如 `TIMEOUT`、`INVALID_MESSAGE` |
| `created_at` | `REAL` | `NOT NULL` | — | 领取时间 |
| `finished_at` | `REAL` | — | — | 结果回写时间；仍为空且 `status = 'sending'` 表示进程中断，结果不明 |

建表使用 `CREATE TABLE IF NOT EXISTS`，不改变 `user_version`。

## 版本与库外记录

- 当前初始化后的 `PRAGMA user_version` 为 `3`。v1 补齐 `work_bindings` 的新增字段并将旧状态 `running` 改为 `working`，v2 为 `review_notes` 补齐 `gitlab_note_id` 及部分唯一索引，v3 增加 `stalled_seconds`、`stall_since`。主控与 Worker 架构沿用现有结构。[初始化与迁移](../src/db.ts)
- 新库不创建 `review_rounds`。旧库可保留该表，应用不再读写它和 `work_bindings` 的 `review_round`、`review_error_count`、`verdict_path`。主控将验收报告 `accept-r<轮次>.md` 或 `accept-<批次>-r<轮次>.md` 写入 `ARTIFACTS_ROOT/<id>/`。同目录的 `state.json` 保存验收、交付、批次、空闲窗口与独立审核状态，`resume.json` 保存续接上下文。
- Herdr 终端通过 `address` 和 `parent` 组成会话树。新启动的主控、Worker 和独立审核均标注 `plane_binding=<绑定 ID>`。有标签冲突时按标签排除其他绑定的终端。
- Worker 不单独写入绑定表。`orch` 与实际终端名一致，格式为 `w-<mode>-<hash>`。`orch_access` 保留权限模式，面板省略重复的模式文本。
- Worker 和独立审核每次启动时独立抽取后缀，避开本绑定的分支、主控和 `hc ls --all --json` 中的实际终端后缀。连续 5 次冲突则报错。终端归属按 `plane_binding` 标签确认，不从后缀推算。
