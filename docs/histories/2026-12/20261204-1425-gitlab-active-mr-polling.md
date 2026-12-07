## [2026-12-04 14:25] | Task: 新增 GitLab 活跃 MR 定时拉取能力（内网无 Webhook 兜底）

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon
- **Runtime**：macOS（arm64）、Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 当 GitLab Webhook 推送无法进入内网时，新增统一全局开关控制是否定时主动拉取 GitLab 活跃 MR 的合并/关闭状态与评论返修，默认关闭（Webhook 可达时不发额外请求）。先写实施文档，确认后再实施。

### Changes Overview

- **Scope**：配置 `src/config.ts`、SQLite 迁移 `src/db.ts`、GitLab 事件与轮询 `src/gitlab.ts`、守护进程入口 `src/main.ts`、单元测试（`tests/db.test.ts`、`tests/gitlab-poll.test.ts`）与文档（`.env.example`、`README.md`、`docs/database.md`、`docs/exec-plans/completed/gitlab-active-mr-polling.md`）。
- **Key Actions**：
  - `src/config.ts`：新增 `GITLAB_POLL_INTERVAL_SEC`（默认 `0` 关闭，负值钳位为 `0`，正整数即启用并作为轮询秒数）。
  - `src/db.ts`：`review_notes` 表新增可空列 `gitlab_note_id INTEGER` 及部分唯一索引 `idx_review_notes_gitlab_note_id`，`PRAGMA user_version` 升至 `2`。
  - `src/gitlab.ts`：
    - 新增 `resolveReadGitlabToken()`（优先 `GITLAB_TOKEN`，回退 `GITLAB_MERGE_TOKEN`），`getMergeRequestReviewState()` 支持自定义 `token`，新增分页拉取评论的 `listMergeRequestNotes()`；
    - 抽出统一的 `recordReviewNote()`，供 Webhook（`handleGitlabNoteEvent`）与轮询共用，过滤规则一致并通过 `gitlab_note_id` 唯一索引 + 历史 `gitlab_note_id IS NULL` 回填实现 100% 幂等去重；
    - 实现 `pollGitlabActiveMrs()`（仅查询本地 `status IN ('mr_open', 'working') AND gitlab_project_id IS NOT NULL AND mr_iid IS NOT NULL` 活跃绑定，无活跃 MR 时 0 请求；覆盖 MR `merged`/`closed` 全场景收口与 `@plane` 评论拉取）及带防重入锁的 `pollGitlabOnce()`。
  - `src/main.ts`：`GITLAB_POLL_INTERVAL_SEC > 0` 时启动定时器（启动 10s 后首轮，随后按间隔执行），且未配 `GITLAB_WEBHOOK_TOKEN` 时不再发出缺失告警。
  - 文档与测试：更新 `.env.example`、`README.md`、`docs/database.md`、`tests/db.test.ts`，新增 `tests/gitlab-poll.test.ts`；执行计划归档至 `docs/exec-plans/completed/gitlab-active-mr-polling.md`。
  - 验证结果：`bun run check` 通过，`./node_modules/.bin/tsc --noEmit -p tsconfig.json` 0 错误，`bun run test` 171/171（40 个测试文件）全部通过。

### Design Intent (Why)

- 采用单一环境变量 `GITLAB_POLL_INTERVAL_SEC`（`0` 关闭、`> 0` 开启并指定秒数），兼顾 Webhook 可达时零额外请求与内网无 Webhook 时一键全场景兜底。
- 只针对本地 SQLite 中已有 `mr_iid` 的活跃绑定轮询，不扫整个 GitLab 仓库，队列空闲时 0 API 调用。
- 保留 `reconcileAutoMergeReview` 原有的 CI/冲突/人类活动安全门禁查询（其属于自动合并门禁而非 Webhook 替代），同时让普通轮询复用 `handleGitlabMrEvent` 与 `recordReviewNote`，避免维护两套收口/评论逻辑。

### Change Stats

- **Files changed**：9（不含本记录与执行计划归档文件）
- **Insertions**：532
- **Deletions**：27

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/config.ts` | 2 | 0 |
| `src/db.ts` | 10 | 1 |
| `src/gitlab.ts` | 212 | 12 |
| `src/main.ts` | 19 | 2 |
| `.env.example` | 3 | 0 |
| `README.md` | 5 | 8 |
| `docs/database.md` | 3 | 2 |
| `tests/db.test.ts` | 4 | 2 |
| `tests/gitlab-poll.test.ts` | 283 | 0 |

### Files Modified

- `src/config.ts` — 新增默认关闭的全局配置项 `GITLAB_POLL_INTERVAL_SEC`。
- `src/db.ts` — `review_notes` 新增 `gitlab_note_id` 列与非空部分唯一索引，迁移升至 `user_version = 2`。
- `src/gitlab.ts` — 统一评论过滤与幂等入库 `recordReviewNote`，新增 `listMergeRequestNotes`、`pollGitlabActiveMrs` 与 `pollGitlabOnce`。
- `src/main.ts` — 按 `GITLAB_POLL_INTERVAL_SEC` 挂载定时轮询并收敛 `GITLAB_WEBHOOK_TOKEN` 启动告警。
- `.env.example` — 补充 `GITLAB_POLL_INTERVAL_SEC=0` 模板与注释。
- `README.md` — 补充环境变量说明，并修正内网无 Webhook 场景下 GitLab 与 Plane 双侧兜底说明。
- `docs/database.md` — 更新 `review_notes.gitlab_note_id` 字段与 `user_version = 2` 说明。
- `tests/db.test.ts` — 更新迁移测试断言至 `user_version = 2` 并校验 `gitlab_note_id` 列。
- `tests/gitlab-poll.test.ts` — 新增配置边界、无活跃 MR 零请求、终态收口、评论过滤、Webhook+轮询幂等与历史记录兼容单测。
- `docs/exec-plans/completed/gitlab-active-mr-polling.md` — 本任务执行计划（已完成归档）。
