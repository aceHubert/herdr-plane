# 多渠道通知 notify

`src/notify.ts` 移植自 bug-automation 的 `scripts/lib/notify.mjs`（2026-11-04 版本 `dcb397f`），改写为 TypeScript，行为保持一致。
它只负责消息发送，不含业务模板、收件人映射或去重。导入模块不会发出请求，只有显式调用发送方法才发送。工单与 MR 状态通知由 `src/mr-notify.ts` 调用它，见下文「工单与 MR 状态通知」。

与原版的差异：邮件发件人显示名默认为 `plane-herdr`，可通过构造参数 `mailFromName` 修改；补充了 TypeScript 类型。

## 使用方式

```ts
import { notify } from "./notify";

const results = await notify.pushMessage((channel) => ({
  title: "MR 待审核",
  content: `工单：TPR-16\nMR：https://git.example.com/team/demo/-/merge_requests/1`,
  // 邮件渠道必须提供已核实的收件人
  ...(channel === "email" ? { to: "reviewer@example.com" } : {}),
}), { channels: ["feishu", "email"] });
// 调用方记录结果，并处理 failed、unknown 或 partial，不能一律当作成功。
```

`pushMessage(messageFactory, { channels } = {})` 返回每个渠道的结果数组。
notify 先选择渠道并检查必要配置，再为每个渠道调用一次 `messageFactory(channel)`，最后发送该渠道的消息。
工厂只接收渠道名，不会收到环境变量、Webhook 或密钥。工厂可同步或异步，返回 `{ title, content, msgType? }` 普通对象，标题和正文必须为非空字符串。
邮件工厂还必须返回 `to`，支持单个邮箱或非空邮箱数组，发送前去除首尾空白并去重。缺少或无效时返回 `failed / INVALID_MESSAGE`，不创建 SMTP 连接，也不回退到环境变量中的收件人。

- 不传 `channels` 时，尝试配置了凭据的渠道，完全未配置时返回空数组。凭据不全的渠道返回 `CONFIG_MISSING`，不调用该渠道的工厂，也不影响其他渠道。
- 传 `channels: []` 禁用本次发送。重复渠道只发送一次，未知渠道整体拒绝。
- 工厂与发送均按渠道并行处理，结果按渠道列表顺序返回。
- `msgType` 默认 `text`；`html` 仅影响邮件和 PushPlus。

单渠道方法 `sendFeishu(title, content)` 等直接接收消息内容，失败时抛出 `NotificationError`。
需要隔离配置或注入模拟实现时使用 `new NotificationKit({ env, fetchImpl, createTransport, connectTls, timeoutMs, mailFromName })`。
默认超时 30 秒，可设置为 1–120000 毫秒，每个渠道的工厂生成和发送分别受此时限约束。
工厂抛出异常返回 `failed / FACTORY_FAILED`，返回无效消息为 `failed / INVALID_MESSAGE`，生成超时为 `failed / FACTORY_TIMEOUT`，这些结果均表示尚未发送。

## 工单与 MR 状态通知

`src/mr-notify.ts` 在下列事件发生时发送到所有已配置的渠道：配置了哪个渠道的凭据就发哪个，可同时配置多个（做法与 newapi-check-in 一致）。没有任何渠道凭据时不发送，也不写通知记录。计划与决策见 [执行计划](exec-plans/completed/mr-feishu-notification.md)。

| 事件 | 触发时机 | 默认启用 |
| --- | --- | --- |
| `delivered` | MR 交付并进入 `mr_open`（GitLab Webhook 或调度对账确认）；`needs_human=1` 时标题为「🙋 MR 需人工审查」 | 是 |
| `delivery_blocked` | 主控报告首次交付或 MR 评论返修受阻，绑定进入 `blocked`，保留本地提交和工作树。处理后可用 `herdr-ctl resume <绑定 ID>` 续接 | 是 |
| `fix_done` | MR 评论返修批次完成 | 是 |
| `fix_needs_human` | 返修批次需人工介入、返修主会话中途退出或超时 | 是 |
| `failed` | 未产出 MR 的失败：仓库缺失、主分支探测失败、会话启动失败、主会话退出或超时 | 是 |
| `blocked` | 会话树停摆、主终端阻塞导致待发评论无法派发，或独立审核终端异常。提醒本身不改变绑定状态 | 是 |
| `merged` | MR 合并，附带工单是否已自动关闭 | 否 |
| `closed` | MR 关闭未合并 | 否 |
| `auto_merge_needs_human` | 独立合并审核超限、CI 失败/取消、MR 冲突、审核超时/异常退出或 Agent 主动升级人工 | 是 |

`NOTIFY_EVENTS` 用逗号列出要启用的事件，未设置时启用 `delivered`、`delivery_blocked`、`fix_done`、`fix_needs_human`、`failed`、`blocked`、`auto_merge_needs_human`。`STALL_NOTIFY_DELAY_SEC` 控制全树无 `working` 持续多久后触发 `blocked` 提醒（默认 `30` 秒，用于避开主/子 Agent 交接间隙）；同一次停摆按启动时间与终端 `turn` 去重，仅发送一次。停摆期间执行时限暂停，满 `STALL_RELEASE_SEC` 不占并发槽，超过 `STALL_MAX_SECONDS` 才按超时收口（走 `failed` 或 `fix_needs_human`）。

**收到需人工处理的 MR 通知后**，先查看通知中的原因和 MR，按需运行 `herdr-ctl reports <绑定 ID>` 查看完整报告。启用 `AUTO_MERGE_ENABLED=1` 时有两种处理方式。

- 需要 Agent 返修时，在原 MR 评论 `@plane` 并写明修改意见。该批返修通过验收并完成交付后，调度器自动恢复独立审核。
- 人工已解决问题时，单独新发一条 MR 评论 `@plane resume`，或在对应调度机执行 `herdr-ctl mr resume --binding <绑定 ID>`。恢复后保留原 MR 与验收历史，并重新检查最新提交和 CI。详见 [人工介入后恢复独立审核](../README.md#人工介入后恢复独立审核)。

**渠道与正文**：渠道凭据见下文「渠道与配置」。飞书和 Server 酱收到 Markdown 正文；钉钉、企业微信、Telegram、PushPlus 和邮件收到纯文本，模板中的链接写成「文字 地址」，粗体和行内代码标记去掉。邮件发往 `EMAIL_TO`（逗号分隔），未设置时邮件记为 `failed / INVALID_MESSAGE`。某个渠道凭据不全（例如只配了 `TELEGRAM_BOT_TOKEN`）时该渠道记为 `failed / CONFIG_MISSING`，不影响其他渠道。

**去重**：每次发送前按渠道在 `notifications` 表领取 `<event>:<binding_id>:<事件内标识>`，该渠道已有记录则不再发送。各渠道独立去重：之后新增渠道，只会给新渠道补发此后发生的事件，已发过的渠道不重复。交付可能先后由 Webhook 和调度对账确认，只会发送一次。`herdr-ctl retry` 会清除该绑定的通知记录。发送在后台进行，调用方不等待；结果写回表中，并在日志输出 `[notify] event=… binding=… status=…`。

**不自动重发**：`failed`、`unknown` 记录保留原样。确认未送达且需要补发时，删除对应记录后等待事件再次发生，或直接执行：

```bash
sqlite3 ~/.local/share/herdr-queue/jobs.db "DELETE FROM notifications WHERE dedup_key = '<去重键>' AND channel = '<渠道>'"
```

守护进程启动时若发现停留在 `sending` 的记录，会在日志提示，这些记录同样不会重发。

**自定义模板**。守护进程每次发送时先读 `~/.config/plane-herdr/notify/<event>.md`。设置了 `XDG_CONFIG_HOME` 时，用它替换 `~/.config`。即使显式指定 `HERDR_ENV_FILE`，模板目录也保持不变。缺失或不可读的文件逐个回退到构建时打包的 `templates/notify/<event>.md`。修改用户模板无需重启，修改内置模板需要重新打包部署。

例如，首次自定义交付通知时在仓库根目录执行以下命令，然后编辑复制出的文件。

```bash
dir="${XDG_CONFIG_HOME:-$HOME/.config}/plane-herdr/notify"
mkdir -p "$dir"
cp -n templates/notify/delivered.md "$dir/delivered.md"
```

- 首行是各渠道共用的纯文本标题。默认模板用不同的 emoji 标识事件类型，可在首行直接更改。其余行是 Markdown 正文。
- `{{变量}}` 替换；`{{#flag}}…{{/flag}}` 在条件为真时保留，`{{^flag}}…{{/flag}}` 在条件为假时保留。独占一行的控制标记不占行。未知变量或条件使本次通知记为 `failed / INVALID_MESSAGE`，不发送。
- Markdown 正文中的动态文本做转义，纯文本正文保持原样；`work.url`、`mr.url` 只接受 http/https，非法时为空。

| 变量 | 含义 |
| --- | --- |
| `binding.id` | 绑定 ID，可用于 `herdr-ctl` 命令 |
| `work.ident` / `work.title` | 工单标识 / 工单标题 |
| `work.assignee` | Plane 工单负责人显示名（发送前从 Plane 实时拉取，多人以 `、` 拼接；无负责人或查询失败时为空） |
| `work.url` | Plane 工单链接 |
| `repo` / `branch` / `trunk` | 仓库名 / 源分支 / 目标分支 |
| `mr.iid` / `mr.url` | MR 编号 / 链接 |
| `commit.shortSha` | 交付提交或返修提交的前 8 位 |
| `review.round` | 交付时的验收轮次 |
| `fix.batchId` / `fix.noteCount` | 返修批次 ID / 本批评论数 |
| `status` / `failReason` | 绑定状态 / 失败原因 |
| `terminal.id` / `terminal.name` | `blocked` 事件中卡住或需接入的终端地址（如 `t7`）与终端名 |
| `blocked.reason` | `blocked` 的会话停摆原因或 `delivery_blocked` 的交付受阻原因 |
| `autoReview.round` / `autoReview.status` | 独立合并审核轮次 / 状态 |
| `autoReview.reason` / `autoReview.sha` | 独立合并审核转人工原因 / 待审 SHA |

| 条件 | 含义 |
| --- | --- |
| `needsHuman` | 绑定标记了需人工 |
| `planeClosed` | `merged` 事件中工单已自动关闭 |
| `hasMr` | 绑定已关联有效的 MR 编号与链接 |
| `hasAssignee` | 工单在 Plane 中设置了负责人且解析出有效显示名 |

消息只含工单标题、链接、状态与原因码和本地排查命令，不含 `.env` 中的值、日志或验收报告内容。各渠道应指向有权查看这些项目的群或人。机器人开启关键词校验时，标题须包含该关键词。

## 渠道与配置

凭据写在用户配置目录的 `.env` 或 `.env.local`，示例见 `.env.example` 的「消息通知」一节。

| 渠道名 | 必要环境变量 | 单渠道方法 |
| --- | --- | --- |
| `feishu` | `FEISHU_WEBHOOK` | `sendFeishu` |
| `dingtalk` | `DINGDING_WEBHOOK` | `sendDingtalk` |
| `wecom` | `WEIXIN_WEBHOOK` | `sendWecom` |
| `telegram` | `TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID` | `sendTelegram` |
| `email` | `EMAIL_USER`、`EMAIL_PASS` | `sendEmail` |
| `pushplus` | `PUSHPLUS_TOKEN` | `sendPushplus` |
| `serverPush` | `SERVERPUSHKEY` | `sendServerPush` |

- 邮件入口为 `sendEmail(title, content, { to, msgType = "text" })`，缺失或无效的 `to` 抛出 `INVALID_RECIPIENT`。只接受独立邮箱，不接受显示名、逗号拼接或带换行的值。模块本身不读 `EMAIL_TO`；工单通知由 `src/mr-notify.ts` 读取 `EMAIL_TO` 拆分后传入。
- 邮件通过 Nodemailer 以 TLS 连接 SMTP 465 端口，主机默认 `smtp.<发件邮箱域名>`，可用 `CUSTOM_SMTP_SERVER` 指定。`EMAIL_USER` 和 `EMAIL_PASS` 仅用于发件认证。
- 飞书发送卡片，正文按 Markdown 渲染，调用方负责转义动态文本。钉钉和企业微信使用文本，Telegram 使用纯文本，避免标题中的 Markdown 符号导致拒绝。
- 沿用普通 Webhook 方式，不支持飞书或钉钉的签名校验，开启签名校验的机器人需要后续适配。
- 群消息不等于通知到指定的人。精准 @ 需要单独的身份映射。

## 发送结果和边界

- `accepted`：HTTP 与平台业务结果均成功，或 SMTP 接受邮件，仅代表接口受理。
- `failed`：配置不完整、参数错误、渠道拒绝或明确的 HTTP 错误。
- `unknown`：超时、网络错误、HTTP 408/5xx、无效或不完整响应等，无法确定是否发送成功。
- `partial`：邮件部分收件人被接受，返回接受与拒绝数量，不返回邮箱。

HTTP 请求禁止重定向，Webhook 只接受 HTTPS。SMTP 同样限制总等待时间，结束时主动销毁 TLS 连接，防止超时后继续发送。
所有渠道均不自动重试，避免结果不明时重复发送。去重和恢复由业务层负责，本模块不提供跨调用去重。
错误只含固定的中文说明、错误码和必要的 HTTP 状态，不输出地址、密钥、收件人或响应原文。

## 测试

`tests/notify.test.ts` 和 `tests/notify-factory.test.ts` 由原仓库测试直接迁移，使用模拟 HTTP/SMTP，运行 `bun run test`。
实际渠道投递、机器人权限和签名策略尚未验证。

## 协议参考

- [飞书自定义机器人](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot?lang=zh-CN)
- [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage)
- [PushPlus 消息接口](https://www.pushplus.plus/doc/guide/api.html)
- [Server 酱 SendKey](https://sct.ftqq.com/docs/getting-started/sendkey/)
- [Nodemailer SMTP](https://nodemailer.com/smtp)
