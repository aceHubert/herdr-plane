## [2026-12-01 16:49] | Task: 工单与 MR 状态的飞书通知（里程碑 1–2）

### 执行上下文

- **Agent**：Kiro
- **模型**：claude-opus-5.5
- **运行环境**：macOS、Bun 1.4.5
- **Git 作者**：hubert <hubert@lejian.com>
- **分支**：`main`

### 用户诉求

> 按计划实施 MR 时的消息提醒，先使用飞书通知。

### 变更摘要

- 新增 `src/mr-notify.ts`：`notifyBinding(row, event, { key })` 检查事件是否启用及 `FEISHU_WEBHOOK` 是否配置，在 `notifications` 表同步领取 `<event>:<binding>:<key>`，领取成功后后台渲染模板并经 `src/notify.ts` 发送飞书卡片，结果回写表并写 `[notify]` 日志。不自动重发，发送失败不影响调度。
- 新增 `templates/notify/` 六个事件模板（`delivered`、`fix_done`、`fix_needs_human`、`failed`、`merged`、`closed`），首行为标题。模板语法支持变量、真/假条件块；正文动态文本转义，链接只接受 http/https。默认模板打包进 bundle，`install.sh` 安装到 `~/.config/plane-herdr/notify/`，发送时优先读取已安装文件。
- `src/db.ts` 新增 `notifications` 表（`CREATE TABLE IF NOT EXISTS`，不改 `user_version`）；`src/config.ts` 新增 `NOTIFY_EVENTS`（默认前四类）与模板目录常量。
- 接入点：`orchestrator.ts` 的交付对账、返修完成、返修需人工（批次失败、主会话退出、超时）、未产出 MR 的失败与派发阶段失败；`gitlab.ts` 的 Webhook 首次绑定 MR、关闭、合并。`closePlaneWorkItem` 改为返回是否关单成功。`herdr-ctl retry` 清除该绑定的通知记录；守护进程启动时提示遗留的 `sending` 记录。
- 文档：`docs/notify.md` 新增「工单与 MR 状态通知」，`docs/database.md` 新增 `notifications` 表，README 与 `.env.example` 补充配置；执行计划更新进度与决策。
- 验证：`tests/mr-notify.test.ts` 7 项通过，其中一项用本地自签 HTTPS 服务模拟飞书，GitLab `open` 事件投递两次加一次对账确认只发出 1 个请求；全量 `bun run test` 109 项通过；`bun run check`、`bunx tsc -p .` 通过；临时 HOME 运行 `./install.sh` 后通知模板就位。
- 用户在 `.env` 配置 `FEISHU_WEBHOOK` 后重装并重启服务，`/healthz` 返回 `ok`，正式库已建 `notifications` 表；用 test-pr-16 的数据渲染一张标题带「【联调测试】」的卡片发送到群，飞书返回 `accepted`（未写入通知记录）。
- 修订：通知模板不再由 `install.sh` 复制，模板目录取 `HERDR_ENV_FILE` 所在仓库的 `templates/notify/`，未加载 `.env` 时回退内置模板，并去掉 `NOTIFY_TEMPLATE_DIR` 环境变量。新增对应测试，全量 110 项通过。重建守护进程 bundle 并重启，删除先前安装的 `~/.config/plane-herdr/notify/` 副本（与仓库文件逐一比对一致后删除）。
- `bun run build` 产物由 `dist/herdr_mac_daemon.js` 改名为 `dist/index.js`（`package.json`、AGENTS.md），删除旧产物；安装路径 `~/bin/herdr_mac_daemon.js` 不变。
- 修订：按 newapi-check-in 的做法改为所有配置了凭据的渠道都发送。`src/notify.ts` 导出 `configuredChannels()`；`notifyBinding` 对每个已配置渠道独立领取 `(dedup_key, channel)`，飞书与 Server 酱发 Markdown，其余渠道发由模板转换的纯文本（链接写成「文字 地址」），邮件收件人取 `EMAIL_TO`。新增多渠道与无渠道测试，全量 112 项通过；重建并重启守护进程。`.env.example`、`docs/notify.md`、`docs/database.md`、README 同步更新。
- 里程碑 3：通过项目 Plane 客户端在 `Test PR` 创建 TPR-18（绑定 14），交付 MR !37 后发出 `delivered` 卡片；在 MR 留 `@plane` 评论后返修完成发出 `fix_done` 卡片，两条通知记录均为 `accepted`，用户确认收到。`failed` 卡片尚未真实验证。

### 设计意图

交付可能先后经 GitLab Webhook 和调度对账确认，用数据库唯一键在事件源头去重，各调用点只需传入事件内标识。通知异步、失败不重发，避免影响调度或在结果不明时刷屏。

### 变更统计

- **文件数**：22
- **新增行数**：约 650
- **删除行数**：约 20

| 文件 | 新增 | 删除 |
| --- | ---: | ---: |
| `src/mr-notify.ts` | 207 | 0 |
| `src/assets.d.ts` | 5 | 0 |
| `tests/mr-notify.test.ts` | 253 | 0 |
| `templates/notify/*.md`（6 个） | 37 | 0 |
| `src/orchestrator.ts` | 17 | 0 |
| `src/config.ts` | 14 | 0 |
| `src/db.ts` | 16 | 1 |
| `src/plane.ts` | 7 | 6 |
| `src/gitlab.ts` | 6 | 1 |
| `src/main.ts` | 2 | 0 |
| `bin/herdr-ctl.ts` | 2 | 0 |
| `install.sh` | 6 | 1 |
| `.env.example` | 9 | 3 |
| `docs/notify.md` | 50 | 1 |
| `docs/database.md` | 22 | 3 |
| `README.md` | 4 | 1 |
| `docs/exec-plans/active/mr-feishu-notification.md` | 7 | 3 |

### 修改文件

- `src/mr-notify.ts`、`src/assets.d.ts`、`templates/notify/` — 通知核心与模板。
- `src/orchestrator.ts`、`src/gitlab.ts`、`src/plane.ts`、`src/main.ts`、`bin/herdr-ctl.ts` — 事件接入。
- `src/db.ts`、`src/config.ts` — 表与配置。
- `install.sh`、`.env.example`、`README.md`、`docs/` — 安装与文档。
- `tests/mr-notify.test.ts` — 测试。
