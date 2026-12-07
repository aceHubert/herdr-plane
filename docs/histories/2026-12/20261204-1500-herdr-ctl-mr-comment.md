## [2026-12-04 15:00] | Task: 新增 herdr-ctl mr comment 作为 MR 返修的回复出口

### Execution Context

- **Agent ID**：ZCode
- **Base Model**：zai-api/GLM-5.4
- **Runtime**：macOS 本地修改并校验，经 SSH 部署到 `lejian_test_server`（CentOS 7，root），在真实工单上联调
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 审核一下当前的代码变更，然后部署到服务器上，把时间修改为 60s，然后创建一条评估继续修改。
>
> 追问：comment 不是合并角色的吗，这是由 agent 做 review 后写的吗。

### Changes Overview

- **Scope**：`bin/herdr-ctl.ts`、`src/gitlab.ts`、`src/orchestrator.ts`（MR 返修批次提示词）、`templates/herdr/plane-worker.md`、README、新增测试，以及 `tests/mr-notify.test.ts` 的一处偶发失败修复；部署、配置和评估均在仓库外。
- **Key Actions**：
  - 审核 GitLab 活跃 MR 轮询的变更：核对轮询合成的 MR 事件与 `handleGitlabMrEvent` 的 merge / close 分支所用字段一致；本地 `bun run check`、`tsc --noEmit`、`bun run test` 通过。
  - 部署：rsync 把受管文件和工作区改动同步到 `/root/plane-herdr`（排除 `.git`、`node_modules`、`dist`、`.env*`、`server-deploy/` 下被忽略的真实配置和本地生成的类型声明）。停服务后把队列库和旧 bundle 备份到 `~/.local/share/herdr-queue/backup-20261204-prepoll/`，执行 `./install.sh`，`.env` 设 `GITLAB_POLL_INTERVAL_SEC=60` 后启动。队列库迁移到 `user_version = 2`，完整性检查 ok。
  - 评估（Test PR 项目三张工单）：TPR-2 入队到交付 MR !41 约 7 分钟，`@plane` 评论 57 秒被轮询拉到并复用主终端返修，API 合并后 84 秒轮询发现并清理、自动关单；TPR-3 入队到交付 MR !42 约 6 分钟，评论 7 秒拉到，返修 4.5 分钟完成，关闭未合并的 MR 后 72 秒轮询收口且 Plane 状态保持不变；用户手动合并 MR !40 后，TPR-1 的绑定也在 1 分钟内被轮询收口并自动关单。
  - 评估发现的问题：返修批次第 5 步要求开发 Agent「在 MR 下以 [Agent] 开头回复」，但没有正式的写出口。Agent 自行读取守护进程 `.env` 里的 `GITLAB_TOKEN` 调接口发评论（令牌值未进入会话日志）。
  - 修复：新增 `herdr-ctl mr comment --binding <id> --body-file <path>`（或 `--body`）。`src/gitlab.ts` 把发表评论的请求抽为 `postMergeRequestNote`，新增 `createMergeRequestReply`；`bin/herdr-ctl.ts` 新增 `executeMrCommentCommand`；`buildMrReviewBatchPrompt` 第 5 步和 plane-worker 模板改为调用该命令，并注明不要自行读取或使用 GitLab Token；README「按角色分 Token」补充 `mr comment`。
  - 验证：新增 `tests/mr-comment-cli.test.ts`；`bun run check`、`tsc --noEmit` 通过，`bun run test` 173 通过、1 跳过、0 失败。部署后在服务器上直接调用成功（MR !40 的 note 100581）；TPR-3 的真实返修流程里 Agent 全程使用该命令，会话日志中直接调评论接口、读取守护进程 `.env`、出现令牌值均为 0 次。
  - 修复一处偶发失败的测试：`tests/mr-notify.test.ts` 里走 webhook 路径的通知用例无法注入 `fetchAssignees`，会真实请求 `plane.example.com`（本机 0.6 到 0.9 秒才失败）。负载高时发送被拖过用例 1 秒的等待上限，迟到的日志行破坏 stdout 末行的 JSON，报 `JSON Parse error: Expected ']'`。改为在该用例内让 Plane 请求立即失败，并断言查询确实被拦截；用例耗时从约 1000ms 降到 150ms 左右，全量套件连跑 5 轮均为 175 通过、1 跳过、0 失败。这个真实请求来自同日另一会话的「通知展示负责人」改动。
  - 补部署：收尾时发现另一会话 15:10 到 15:15 完成的「通知展示负责人」改动晚于 15:01 的部署，服务器上没有该功能。审核后按文件清单同步（不同步其他会话进行中的改动），在服务器上只读验证负责人查询（工单查询 139ms、成员表 112ms，三种返回形态都能解析出显示名），15:37 重建并重启，轮询仍为每 60 秒。

### Design Intent (Why)

MR 下的 `[Agent]` 评论有两类来源。一类是合并审核角色经 `herdr-ctl mr merge|request-changes|escalate` 发表的 `[Agent][Merge-Review]` 评论；另一类是开发 Agent 在 MR 评论返修批次验收通过后，对「本批修改与验收结果」的说明。后者由 plane-worker 撰写，reviewer 只把结论回给主会话，所以 `comment` 归入开发角色，与 `mr create` 一样使用 `GITLAB_TOKEN`（留空回退审核 Token）。这个命令任何 Agent 都能调用，若改用合并 Token，开发 Agent 就能以审核账号身份发表任意评论，破坏按角色分 Token 的隔离。

命令强制给正文补 `[Agent]` 前缀，保证这类回复不会被评论返修当作人工意见再次触发。它不经过 `preflightMrWrite`：返修期间绑定可能处于 `working`，触发返修的评论也可能尚未标记 handled，这些约束属于合并审核的门禁，不适用于开发 Agent 的回复。

轮询间隔按用户要求设为 60 秒。实测事件发生到轮询发现的延迟在 7 到 84 秒之间，取决于事件落在轮询周期中的位置。

偶发失败的根因是测试依赖真实网络，不是等待上限太短，调大上限只会让失败更少见。`handleGitlabMrEvent` 内部触发的通知拿不到依赖注入，所以在这个用例里按 URL 拦截 Plane 请求并立即拒绝，本地 HTTPS 模拟服务照常放行。同时断言拦截次数不少于 1：以后代码变动让这条路径重新出网时，测试会直接失败，而不是重新变成偶发。

### Change Stats

- **Files changed**：7（不含本记录）
- **Insertions**：289
- **Deletions**：36

| File | +Added | -Removed |
| --- | ---: | ---: |
| `bin/herdr-ctl.ts` | 68 | 3 |
| `src/gitlab.ts` | 57 | 29 |
| `src/orchestrator.ts` | 1 | 1 |
| `templates/herdr/plane-worker.md` | 2 | 2 |
| `README.md` | 1 | 1 |
| `tests/mr-comment-cli.test.ts` | 146 | 0 |
| `tests/mr-notify.test.ts` | 14 | 0 |

### Files Modified

- `bin/herdr-ctl.ts` — 新增 `mr comment` 子命令与用法说明，导入 `createMergeRequestReply`
- `src/gitlab.ts` — 抽出 `postMergeRequestNote`，新增开发角色的 `createMergeRequestReply`
- `src/orchestrator.ts` — MR 返修批次提示词第 5 步改为通过 `herdr-ctl mr comment` 回复
- `templates/herdr/plane-worker.md` — `reuse_pass` 与批次收尾两处改为通过 `herdr-ctl mr comment` 回复
- `README.md` — 「按角色分 Token」补充 `herdr-ctl mr comment`
- `tests/mr-comment-cli.test.ts` — `mr comment` 的 Token 角色、前缀、错误分支与用法测试
- `tests/mr-notify.test.ts` — webhook 路径的通知用例拦截 Plane 请求，消除真实网络带来的偶发失败
