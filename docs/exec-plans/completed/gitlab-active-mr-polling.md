# GitLab 活跃 MR 定时拉取（内网无 Webhook 兜底）

## 目标

新增统一的全局开关 `GITLAB_POLL_INTERVAL_SEC`（默认 `0` 关闭）：
- 当 GitLab Webhook 可直达守护进程时保持 `0`，不发起任何额外轮询请求；
- 当 GitLab Webhook 无法推送到内网时，将其设为正整数（如 `30` 或 `60` 秒），守护进程自动按该间隔拉取本地活跃 MR 的最新状态与评论，完整覆盖：
  1. **MR 合并 / 关闭**（含 `AUTO_MERGE_ENABLED=0`、`needs_human=1`、返修中 `working` 全场景）→ 复用既有收口逻辑完成终端回收、worktree 清理、Plane 自动关单与通知；
  2. **MR 评论返修（`@plane`）** → 拉取新评论幂等写入 `review_notes` 并唤醒调度循环派发返修；
  3. **Webhook 与轮询并存时完全幂等**，同一条评论绝不重复入库或重复触发返修。

## 范围

- **包含**：
  - `src/config.ts`：新增 `GITLAB_POLL_INTERVAL_SEC`（默认 `0`，负值钳位为 `0`）。
  - `src/db.ts`：`review_notes` 新增可空列 `gitlab_note_id INTEGER` 与部分唯一索引（`PRAGMA user_version` 升至 `2`）。
  - `src/gitlab.ts`：
    - 抽出统一的 `recordReviewNote()`，供 Webhook（`handleGitlabNoteEvent`）与轮询共用；
    - 为 `getMergeRequestReviewState()` 增加可选 `token` 参数，并新增 `listMergeRequestNotes()`；
    - 实现 `pollGitlabActiveMrs()`（支持依赖注入便于单测）与带防重入锁的 `pollGitlabOnce()`。
  - `src/main.ts`：当 `GITLAB_POLL_INTERVAL_SEC > 0` 时启动定时拉取（启动 10s 后首轮，随后每 `GITLAB_POLL_INTERVAL_SEC` 秒一轮），且未配置 `GITLAB_WEBHOOK_TOKEN` 时不再发出缺失告警。
  - `tests/db.test.ts`、`tests/gitlab-poll.test.ts`：更新数据库迁移单测，补齐轮询全场景单测。
  - `.env.example`、`README.md`、`docs/database.md`：补充配置项、内网无 Webhook 使用方式（含配合 Plane `PATROL_INTERVAL_MIN` 说明）与表结构说明。
- **不包含**：
  - 不移除 `src/orchestrator.ts` 中 `reconcileAutoMergeReview` 的 CI / 冲突 / `head_sha` / 人类活动门禁查询（该查询属于自动合并自身门禁，GitLab Webhook 本身不会推全这些状态，顺带检测 `merged`/`closed` 早停不增加额外请求）。
  - 不做 GitLab 全仓库/全项目 MR 扫描（只针对本地 SQLite 中已有 `mr_iid` 的活跃绑定查询，队列空闲时 0 请求）。
  - 不改动 Plane 兜底巡检 `src/patrol.ts` 的代码逻辑。

## 背景

- **相关代码与文档**：
  - `src/webhooks.ts`：`/webhooks/gitlab` 入口，分发 `Merge Request Hook` 与 `Note Hook`。
  - `src/gitlab.ts`：`handleGitlabMrEvent`、`handleGitlabNoteEvent`、`getMergeRequestReviewState`、`fetchGitlabPages`。
  - `src/orchestrator.ts`：`reconcileWorkingBindings`（MR 创建主动对账）、`reconcileAutoMergeReview`（仅在 `AUTO_MERGE_ENABLED=1` 时轮询自动审核门禁）。
  - `src/db.ts`、`docs/database.md`：`review_notes` 表定义与迁移版本。
  - `src/main.ts`、`src/config.ts`、`.env.example`：定时器装配与环境变量定义。
- **现状缺口（无 GitLab Webhook 时）**：
  1. MR 创建 / 绑定：已由 `herdr-ctl mr create` 与 `reconcileWorkingBindings` 对账，不依赖 Webhook。
  2. MR 合并 / 关闭：关闭自动合并、`needs_human=1` 或返修中 `working` 时无人对账，绑定长期滞留。
  3. MR 评论返修：完全依赖 `/webhooks/gitlab` 的 `Note Hook`，无拉取通道。
- **已知约束**：
  - `GITLAB_MERGE_TOKEN` 可能是限定部分仓库的独立审核账号，因此通用轮询优先使用开发角色 `GITLAB_TOKEN`（留空再回退 `GITLAB_MERGE_TOKEN`）。
  - 历史数据库升级到 `user_version = 2` 前，已由 Webhook 写入的 `review_notes` 记录其 `gitlab_note_id` 为 `NULL`，轮询首次启用时需兼容判重，避免旧评论重复触发返修。

## 设计

### 1. 全局开关与定时器

- 配置项：`GITLAB_POLL_INTERVAL_SEC`（默认 `0`）。
  - `0`：完全关闭，不注册定时器，零额外 GitLab API 请求；
  - `> 0`：启动 10s 后执行首轮 `pollGitlabOnce()`，之后每 `GITLAB_POLL_INTERVAL_SEC * 1000` ms 执行一轮；使用模块级 `gitlabPollBusy` 防止上一轮未结束时重入。
- 启动告警收敛：`src/main.ts` 仅在 `GITLAB_POLL_INTERVAL_SEC <= 0 && !GITLAB_WEBHOOK_TOKEN` 时输出 `GITLAB_WEBHOOK_TOKEN` 未配置告警。

### 2. 数据库迁移与评论幂等去重

- `review_notes` 增加列 `gitlab_note_id INTEGER`，并建立部分唯一索引：
  ```sql
  CREATE UNIQUE INDEX IF NOT EXISTS idx_review_notes_gitlab_note_id
  ON review_notes(gitlab_note_id) WHERE gitlab_note_id IS NOT NULL;
  ```
- `PRAGMA user_version` 从 `1` 升至 `2`。
- 统一入库函数 `recordReviewNote(params)`：
  1. 复用原有过滤规则：正文 `trim()` 后为空跳过、以 `[Agent]` 开头跳过、配置了 `REVIEW_TRIGGER_KEYWORD` 且不包含该关键词跳过。
  2. 若携带有效正整数 `gitlabNoteId`：
     - 先查是否已存在相同 `gitlab_note_id`，存在直接返回 `false`；
     - 再查是否存在升级前旧 Webhook 写入的同内容记录（`binding_id = ? AND gitlab_note_id IS NULL AND author = ? AND note = ?`），若命中则回填 `gitlab_note_id` 并返回 `false`（不重复触发）；
  3. 执行 `INSERT OR IGNORE INTO review_notes (...)`，仅当 `changes > 0` 时记录日志并调用 `wakeNow()`。

### 3. 活跃 MR 轮询流程（`pollGitlabActiveMrs`）

1. 查询本地活跃带 MR 绑定：
   ```sql
   SELECT * FROM work_bindings
   WHERE status IN ('mr_open', 'working')
     AND gitlab_project_id IS NOT NULL
     AND mr_iid IS NOT NULL
   ORDER BY id ASC
   ```
   结果为空直接返回（0 请求）。
2. 检查 `GITLAB_URL` 与 `token = GITLAB_TOKEN || GITLAB_MERGE_TOKEN`，未配置则跳过。
3. 逐条处理绑定 `row`：
   - 调用 `getMergeRequestReviewState({ projectId, mrIid, token })`；
   - 请求失败时记录日志并继续下一条，不修改绑定状态；
   - 若 `live.mr.state === "merged" || live.mr.state === "closed"`：
     构造合成 MR 事件调用 `handleGitlabMrEvent(...)`（内部已包含 `markAutoReviewAborted`、`cleanupBindingTerminals`（含 `mrv-`）、worktree 清理、Plane 自动关单与通知发送）；
   - 若 `live.mr.state === "opened"`：
     调用 `listMergeRequestNotes({ projectId, mrIid, token })` 分页获取评论；逐条跳过 `note.system` 及创建时间早于 `binding.created_at - 60` 的历史评论，拼出 `fileLoc` 与 `noteUrl`，交由 `recordReviewNote(..., { source: "poll" })` 幂等入库。

## 风险

- **API 限流风险**：开启轮询后按 `活跃 MR 数 × 2`（状态 + 评论）每轮请求 GitLab。
  - 缓解：默认关闭（`0`），无活跃 MR 时 0 请求；建议配置 `30`–`60` 秒；分页上限复用 `fetchGitlabPages` 的 20 页保护。
- **旧数据升级后重复触发返修**：老库中已处理的 `review_notes` 无 `gitlab_note_id`。
  - 缓解：`recordReviewNote` 对 `gitlab_note_id IS NULL` 的历史同内容记录先匹配回填 ID 再跳过，且跳过早于 `binding.created_at - 60` 的评论。
- **Webhook 与轮询并发竞态**：同一条评论同时经 Webhook 和轮询到达。
  - 缓解：SQLite 部分唯一索引 + `INSERT OR IGNORE` 保证数据库层原子去重。
- **回滚方式**：将 `.env` 中 `GITLAB_POLL_INTERVAL_SEC` 设为 `0`（或移除该配置）重启即立即停用轮询；新增的 `gitlab_note_id` 列可空，不影响旧逻辑读写。

## 里程碑

1. **配置与数据库迁移**：`src/config.ts` 新增 `GITLAB_POLL_INTERVAL_SEC`、`src/db.ts` 升至 `user_version = 2`、更新 `tests/db.test.ts`。
2. **GitLab 轮询与统一评论入库**：`src/gitlab.ts` 实现 `recordReviewNote`、`listMergeRequestNotes`、`pollGitlabActiveMrs`、`pollGitlabOnce`，改造 `handleGitlabNoteEvent` 复用 `recordReviewNote`。
3. **入口挂载与文档更新**：`src/main.ts` 接入定时器并调整告警条件，更新 `.env.example`、`README.md`、`docs/database.md`。
4. **测试与全量校验**：新增 `tests/gitlab-poll.test.ts`，通过 `bun run check`、`tsc --noEmit` 与 `bun run test`。

## 验证方式

- **命令**：
  - `bun run check`：入口打包与类型检查通过。
  - `./node_modules/.bin/tsc --noEmit -p tsconfig.json`：0 错误。
  - `bun run test`：含新增 `tests/gitlab-poll.test.ts` 与更新后的 `tests/db.test.ts` 全部通过。
- **行为检查（单元测试覆盖）**：
  - `GITLAB_POLL_INTERVAL_SEC` 默认值为 `0`，关闭时不启动轮询；
  - 队列中无带 `mr_iid` 的活跃绑定时，0 次 GitLab 请求；
  - 轮询发现 `merged` / `closed`（含 `AUTO_MERGE_ENABLED=0`、`needs_human=1`、`working` 返修中）触发完整收口；
  - 轮询拉取新 `@plane` 评论写入 `review_notes`（含 `gitlab_note_id`、`file_loc`、`note_url`）并唤醒调度，过滤 system 评论、`[Agent]` 评论、无关键词评论和早于绑定的旧评论；
  - 同一条评论先 Webhook 后轮询、或先轮询后 Webhook，均只入库一次；
  - 兼容历史 `gitlab_note_id IS NULL` 的已处理记录，回填 `gitlab_note_id` 且不重复触发；
  - GitLab 临时不可达时不抛异常、不误改绑定状态。

## 进度记录

- [x] 2026-12-04：完成现有代码调研并创建本实施文档；完成里程碑 1（`src/config.ts`、`src/db.ts`、`tests/db.test.ts`）。
- [x] 2026-12-04：完成里程碑 2（`src/gitlab.ts` 统一评论入库 `recordReviewNote`、`listMergeRequestNotes`、`pollGitlabActiveMrs`、`pollGitlabOnce`）。
- [x] 2026-12-04：完成里程碑 3（`src/main.ts` 定时挂载与告警收敛，更新 `.env.example`、`README.md`、`docs/database.md`）。
- [x] 2026-12-04：完成里程碑 4（新增 `tests/gitlab-poll.test.ts`；`bun run check`、`tsc --noEmit -p tsconfig.json`、`bun run test` 171/171 全通过，计划归档至 `completed/`）。

## 决策记录

- 2026-12-04：采用单变量 `GITLAB_POLL_INTERVAL_SEC`（默认 `0` 关闭，正整数即启用并作为轮询秒数），与现有 `PATROL_INTERVAL_MIN`、`WORKER_IDLE_TIMEOUT_SECONDS` 风格一致，避免配置冗余。
- 2026-12-04：保留 `reconcileAutoMergeReview` 内部原有的 CI/冲突/人类活动安全门禁查询与早停，不与 Webhook 兜底轮询耦合。
- 2026-12-04：轮询仅查本地活跃带 `mr_iid` 的绑定（`mr_open` 及返修中 `working`），不扫整个 GitLab 仓库，零闲置开销。
