## [2026-11-30 19:10] | Task: review-worker 改用 Codex lj profile

### 执行上下文

- **Agent**：ZCode
- **模型**：GLM-5.4
- **运行环境**：macOS、Codex CLI 0.172.0、herdr-core
- **Git 作者**：hubert <hubert@lejian.com>
- **分支**：`main`

### 用户诉求

> 把 `codex-lj` 对应的 Codex profile 切到新的网关地址，默认使用 `gpt-6.2-sol` / `high`，密钥由用户自行设置；模板里同步加上该 profile；去掉不再使用的 `lj-models.json`。

### 变更摘要

- `~/.codex/lj.config.toml`（仓库外）：`base_url` 改为新的 CLI Proxy API 网关（`/v1`），默认模型 `gpt-6.2-sol`、`model_reasoning_effort = "high"`，移除只含 GLM 模型的 `model_catalog_json`，原文件备份为 `lj.config.toml.bak-llmgw-*`；按要求删除 `lj-models.json`。随后补充 `supports_websockets = true`，Codex 改经 WebSocket 而非 SSE 连接网关。
- `templates/review-worker.md`：Codex 启动命令加 `--profile lj`，模型与推理强度参数不变。
- `README.md`：Codex 开发角色示例同步加 `--profile lj`，并说明该 profile 依赖登录 shell 环境中的 `LJ_API_KEY`。
- 验证：`codex -p lj mcp list` 正常加载。用本地监听器替代网关探测，确认请求发往 `/v1/responses`，默认请求体为 `model=gpt-6.2-sol`、`reasoning.effort=high`，bearer token 取自 `LJ_API_KEY`（同时设置 `OPENAI_API_KEY` 时亦然）。模板命令行追加 `--version` 解析通过。
- WebSocket 验证（用户设置密钥后）：复刻 Codex 握手（`GET /v1/responses` 升级 + Bearer 头）网关返回 101；真实 `codex -p lj exec` 的调试日志出现 `successfully connected to Responses WebSocket status=101`，`codex doctor --network-only` 的 websocket 检查通过，网关模型列表包含 `gpt-6.2-sol`。已安装的 Herdr 模板未重装。

### 设计意图

Codex 0.172 的 `--profile <name>` 会把 `~/.codex/<name>.config.toml` 叠加到主配置之上，因此沿用现有 `lj` profile 而不新建，也不改动被桌面端频繁重写的主 `config.toml`。新网关使用的 `gpt-6.2-sol` 已在内置模型目录中，自定义 GLM 目录不再需要。Codex 0.172 已移除 `responses_websockets` 特性开关，是否使用 WebSocket 取决于 provider 的 `supports_websockets`（地址由 `base_url` 推导，无单独的 URL 配置项）；自定义 provider 默认关闭，这是此前走 SSE 的唯一原因，主配置并未覆盖。Herdr 以登录 shell 启动模板命令，密钥经 `~/.bash_profile` 导出后可同时供交互使用和模板会话使用。

### 变更统计

- **文件数**：2
- **新增行数**：4
- **删除行数**：2

| 文件 | 新增 | 删除 |
| --- | ---: | ---: |
| `README.md` | 3 | 1 |
| `templates/review-worker.md` | 1 | 1 |

### 修改文件

- `templates/review-worker.md` — 启动命令加 `--profile lj`。
- `README.md` — 更新 Codex 角色示例并补充 profile 依赖说明。
