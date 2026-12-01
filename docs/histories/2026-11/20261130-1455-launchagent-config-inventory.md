## 2026-11-30 14:55 · 补齐 LaunchAgent 示例和本地配置

### 执行信息

- 执行工具为 Codex，模型为 GPT-6，运行环境为 macOS 和 Bun。
- Git 作者为 `hubert <hubert@lejian.com>`，分支为 `main`。

### 用户诉求

> 把配置变量都写进文件，方便后续维护时查漏补缺。

> 同时补齐安装脚本优先读取的本地 `com.herdr.mac-daemon.plist`。

### 变更摘要

- 在 LaunchAgent 示例中补齐守护进程读取的 14 个环境变量，保留空闲超时配置和密钥占位值。
- README 指向完整示例，并同步工单总超时、仓库搜索根目录和巡检禁用方式的说明。
- `plutil -lint`、`bun run check` 和配置键对账通过。35 项应用配置均已列出，其中两项作为可选覆盖保留在注释中。
- 14:58 向 Git 忽略的本地配置补入 11 个启用项，并在注释中列出可选的 `ARTIFACTS_ROOT`。用 `plutil` 解析对账，确认原有 25 项配置的值和文件权限均未变化。

### 设计考虑

LaunchAgent 示例集中列出应用可用配置。`ARTIFACTS_ROOT` 默认仍随 `QUEUE_DB` 的目录计算，`MAX_RUN_SECONDS` 保留为旧版兼容示例。仓库本地配置补齐后，下次安装会读取新增项。已安装的 LaunchAgent 未修改，服务未重启。

### 变更统计

纳入 Git 的改动共 2 个文件，新增 47 行，删除 4 行。统计排除了历史记录本身及此前已有的空闲超时配置改动。本地忽略文件 `launchd/com.herdr.mac-daemon.plist` 另新增 35 行。

| 文件 | 新增 | 删除 |
| --- | --- | --- |
| `launchd/com.herdr.mac-daemon.plist.example` | 41 | 1 |
| `README.md` | 6 | 3 |
