# SQLite 数据库结构

守护进程用 `bun:sqlite` 保存工单队列和 GitLab 交付记录。数据库路径由 `QUEUE_DB` 指定，默认是 `~/.local/share/herdr-queue/jobs.db`。文件库初始化时启用 WAL。应用表为 `work_bindings`、`review_notes` 和通知去重表 `notifications`，旧版本可能创建的验收表见文末。[配置](../src/config.ts) · [建表与迁移](../src/db.ts)

## 表关系

```text
work_bindings.id
├── review_notes.binding_id   一条绑定可收到多条人工 MR 评论
└── notifications.binding_id  一条绑定可产生多条状态通知
```

`work_bindings`、`review_notes` 两张表的 `id` 都是 `INTEGER PRIMARY KEY AUTOINCREMENT`。`binding_id` 由应用代码关联 `work_bindings.id`。`work_bindings` 未声明外键、`CHECK` 或业务唯一约束；`review_notes` 在非空 `gitlab_note_id` 上建有部分唯一索引用于 Webhook 与轮询去重。[建表与迁移](../src/db.ts)

下表的 `—` 表示字段未声明默认值。所有 `*_at` 字段使用 Unix 秒，可带小数。

## `work_bindings` 工单交付绑定

一条记录把 Plane 工单、仓库、worktree、主会话及 GitLab MR 串起来。入队时，应用按 `work_item_id`、`repo_name` 和活跃状态检查重复绑定。GitLab 事件可通过 MR 描述里的 `Plane-Binding: <id>` 绑定，合并及关闭事件优先通过 `gitlab_project_id` 和 `mr_iid` 查找。[入队逻辑](../src/enqueue.ts) · [GitLab 事件](../src/gitlab.ts)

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
| `hc_session` | `TEXT` | `NOT NULL` | — | 主 Herdr 会话名称 |
| `template` | `TEXT` | `NOT NULL` | — | 开发 Agent 的模板名称 |
| `is_app` | `INTEGER` | 可空 | — | `NULL` 待识别，`0` 普通任务，`1` App 任务 |
| `platform_hint` | `TEXT` | `NOT NULL` | `'General'` | 平台提示 |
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
| `fail_reason` | `TEXT` | `NOT NULL` | `''` | 最近一次失败或超时的原因 |
| `needs_human` | `INTEGER` | `NOT NULL` | `0` | `1` 表示需要人工评审，会阻止自动关闭 Plane 工单 |
| `mr_url` | `TEXT` | `NOT NULL` | `''` | MR 链接 |
| `pushed_at` | `REAL` | 可空 | — | 分支推送时间 |
| `working_started_at` | `REAL` | 可空 | — | 当前处理阶段的起点，用于计算执行时限 |
| `stalled_seconds` | `REAL` | `NOT NULL` | `0` | 本阶段内已结束的停摆总时长（秒），计算执行时限时扣除 |
| `stall_since` | `REAL` | 可空 | — | 进行中的停摆起点（`NULL` 表示未停摆），此时执行时限暂停 |

停摆指任务未结束而整棵会话树没有 Agent 处于 `working`，例如 Agent 因 429 或额度用尽进入 `blocked`。停摆持续满 `STALL_RELEASE_SEC` 的 `working` 绑定不再占用并发槽，单次停摆超过 `STALL_MAX_SECONDS` 则按超时收口（`fail_reason` 以 `stall_timeout` 开头）。两列在绑定每次进入 `working` 时重置。

活跃状态为 `queued`、`working`、`publishing` 和 `mr_open`。MR 合并后绑定转为 `merged`，直接关闭后转为 `closed`。处理失败或超时分别记录为 `failed` 和 `timeout`。Plane 工单的 `completed` 由合并后的关单逻辑更新，SQLite 的 `status` 记录的是交付绑定的状态。[状态常量](../src/db.ts) · [调度流程](../src/orchestrator.ts) · [合并与关单](../src/gitlab.ts)

## `review_notes` 人工 MR 评论

保存已绑定 MR 上触发返修的人工评论，`handled` 用于追踪处理情况。[评论入库](../src/gitlab.ts) · [返修调度](../src/orchestrator.ts)

| 字段 | 类型 | 约束 | 默认值 | 用途 |
| --- | --- | --- | --- | --- |
| `id` | `INTEGER` | 自增主键 | — | 评论记录 ID |
| `binding_id` | `INTEGER` | `NOT NULL` | — | 所属绑定的 `work_bindings.id` |
| `author` | `TEXT` | `NOT NULL` | — | 评论作者 |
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
| `event` | `TEXT` | `NOT NULL` | — | `delivered`、`fix_done`、`fix_needs_human`、`failed`、`merged`、`closed` |
| `dedup_key` | `TEXT` | `NOT NULL`，与 `channel` 联合唯一 | — | `<event>:<binding_id>:<事件内标识>` |
| `channel` | `TEXT` | `NOT NULL` | — | 发送渠道：`feishu`、`dingtalk`、`wecom`、`telegram`、`email`、`pushplus`、`serverPush` |
| `status` | `TEXT` | `NOT NULL` | — | `sending`、`accepted`、`failed`、`unknown`、`partial`（邮件部分收件人被拒） |
| `code` | `TEXT` | `NOT NULL` | `''` | 固定结果码，例如 `TIMEOUT`、`INVALID_MESSAGE` |
| `created_at` | `REAL` | `NOT NULL` | — | 领取时间 |
| `finished_at` | `REAL` | — | — | 结果回写时间；仍为空且 `status = 'sending'` 表示进程中断，结果不明 |

建表使用 `CREATE TABLE IF NOT EXISTS`，不改变 `user_version`。

## 版本和第二阶段计划

- 当前初始化后的 `PRAGMA user_version` 为 `2`。从低版本迁移时，v1 补齐 `work_bindings` 的新增字段并将旧状态 `running` 改为 `working`，v2 为 `review_notes` 补齐 `gitlab_note_id` 列及部分唯一索引 `idx_review_notes_gitlab_note_id`。[初始化与迁移](../src/db.ts)
- 按 `orchestrator-driven-review-loop.md` 的第二阶段计划，新库不再创建 `review_rounds` 及其索引。旧本地库即使已有该表也可继续使用。Agent 保存逐轮报告及执行记录，应用不再读写 `review_rounds` 和 `work_bindings` 的 `review_round`、`review_error_count`、`verdict_path`，也无需执行删表或删列迁移。
- 主会话、MR、交付状态和人工评审标记继续保存在 `work_bindings`，人工 MR 评论继续使用 `review_notes`。Web 从 Herdr 获取终端 `address` 和 `parent` 生成实时会话树。
