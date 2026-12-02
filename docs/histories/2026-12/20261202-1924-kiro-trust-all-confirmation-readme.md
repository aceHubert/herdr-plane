## [2026-12-02 19:24] | Task: README 补充 Kiro CLI `--trust-all-tools` 免确认设置

### Execution Context

- **Agent ID**：ZCode
- **Base Model**：GLM-5.4
- **Runtime**：macOS / ZCode Desktop
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> `--trust-all-tools` 导致每次启动要确认，后台运行时无法人工确认。把 `kiro-cli settings chat.disableTrustAllConfirmation true` 写进 README。

### Changes Overview

- **Scope**：文档（`README.md`、`templates/README.md`），未改动模板、代码与配置
- **Key Actions**：
  - 核对 Kiro CLI 3.8.0 自带 TUI 代码：启动警告框的「Yes, and don't ask again」写入的就是 `chat.disableTrustAllConfirmation`。
  - `templates/README.md` Kiro CLI 小节：为 `--trust-all-tools` 补充启动警告框与后台派发卡住的说明，以及一次性命令 `kiro-cli settings chat.disableTrustAllConfirmation true`（写入 `~/.kiro/settings/cli.json`，对本机全部 Kiro 会话生效，`-d` 撤销）。
  - 根 `README.md`「三、Agent 启动配置」：补充同一条前置步骤，并指向 `templates/README.md`。
  - 验证：该设置在本机已为 `true`（非本次改动写入）；Herdr 以带 `--trust-all-tools` 的 `plane-worker` 模板后台派发 `plane-test-pr-19`，会话直接进入任务并显示 `Trust All Tools active, confirmations are off`。`bun run check` 通过。

### Design Intent (Why)

两个 worker 模板恢复携带 `--trust-all-tools` 后，README 没有写明跳过启动警告框的前置步骤，换机器照文档部署会让后台派发停在警告框。命令同时写进模板说明（查参数时看到）和安装文档（首次部署时看到），覆盖两种阅读路径。该命令是对本机全部 Kiro 会话生效的风险确认，因此只写入文档，不由安装脚本或 `src/trust.ts` 自动执行。

### Change Stats

- **Files changed**：2
- **Insertions**：9
- **Deletions**：1

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 2 | 0 |
| `templates/README.md` | 7 | 1 |

### Files Modified

- `README.md` — 「三、Agent 启动配置」补充 Kiro CLI 跳过 `--trust-all-tools` 警告框的一次性命令
- `templates/README.md` — Kiro CLI 小节补充 `--trust-all-tools` 的警告框说明与 `chat.disableTrustAllConfirmation` 设置命令
