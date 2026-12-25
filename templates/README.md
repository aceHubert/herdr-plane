# Templates 模板说明

每个 Plane 工单由一个主控负责。主控按任务选择 Worker，独立验收改动并交付 MR。启用自动合并时，独立审核会话会在合并前重新检查。

## Herdr 角色与启动命令

`templates/herdr/` 下有四个内置模板。

| 模板名 | 职责 | 启动命令变量 |
| --- | --- | --- |
| `plane-orchestrator` | 读取工单、拆分派发、验收、提交和交付 MR | `ORCHESTRATOR_COMMAND` |
| `plane-default-worker` | 通用分析、限定范围内的实现和独立验收 | `WORKER_COMMAND` |
| `plane-app-worker` | App 分析、实现、构建和独立验收，按设备加锁测试 | `WORKER_COMMAND` |
| `plane-merge-reviewer` | 独立审核 MR，通过 `herdr-ctl mr` 合并、打回或升级人工 | `MERGE_REVIEWER_COMMAND` |

参照仓库根目录的 `.env.example`，在 `~/.config/plane-herdr/.env` 或同目录 `.env.local` 配置启动命令（若设置了 `XDG_CONFIG_HOME`，用它替换 `~/.config`）。切换 Agent CLI 或模型时只需更新配置，在仓库根目录运行 `bun run templates` 即可。安装脚本将模板渲染到 `~/.config/herdr-core/templates/`。`bun run install-local` 也会执行这一步。

安装时按 `已有进程环境变量 > .env.local > .env` 取值。模板头部的 `command` 可用 `{{变量名}}` 引用表中任一变量，也可直接写完整命令。引用的变量缺失或非法时，安装会中止。

建议为 `plane-merge-reviewer` 使用独立模型。它只依据当前 MR、worktree 代码和亲自运行的检查作出判断，不读取 artifacts 中的验收结论。

### 自建 Worker

1. 将 [`templates/examples/custom-worker.md`](examples/custom-worker.md) 复制到 Git 忽略的 `templates/herdr/local/`。安装脚本只加载直接匹配 `templates/herdr/local/*.md` 的自建模板，文件名不能与内置模板重复。
2. 自行设置 `name`、`description`、`command` 和正文。模板名无需固定前缀。要让主控发现模板，`description` 必须以 `plane-worker[<模式>]` 开头，后接空格和职责说明。模式可选 `read`（只读分析）、`write`（限定范围写入）、`verify`（独立只读验收），多个模式用英文逗号分隔，不加空格。
3. 运行 `bun run templates` 安装，再用 `herdr-ctl dispatch list` 核对已加载的 Worker 名称、支持模式和职责。主控和合并审核模板没有该前缀，不参与 Worker 派发。

例如，只做 API 分析与验收的 Worker 可以这样声明：

```yaml
description: plane-worker[read,verify] 只读分析和独立复核 API 字段、错误语义与兼容性
```

主控执行 `herdr-ctl dispatch run` 时，会自动将 [`templates/protocol/worker-protocol.md`](protocol/worker-protocol.md) 附加到首条任务。这份 Worker 协议规定权限、轮次和回报格式。协议和示例文件本身都不会安装到 Herdr。

## 消息通知

守护进程每次发送时先读 `~/.config/plane-herdr/notify/<event>.md`（支持 `XDG_CONFIG_HOME`），缺失时用构建时打包的 `templates/notify/` 默认模板。

- 交付与返修包括 `delivered.md`、`delivery_blocked.md`、`fix_done.md`、`fix_needs_human.md`。
- 运行异常包括 `failed.md`、`blocked.md`。
- 合并审核与收尾包括 `auto_merge_needs_human.md`、`merged.md`、`closed.md`。

`blocked.md` 提醒人工处理等待输入的终端。`delivery_blocked.md` 表示首次交付或 MR 评论返修受阻，本次改动保留在本机，尚未推送。

---

## Agent 启动命令的通用约束

1. **必须保持交互式运行**：严禁加 `-p` / `--print` / `--no-interactive` 等单次退出参数。主控需要接收 Worker 回报和后续 MR 评论，Worker 需要接收主控通过 `hc send` 发来的续派、返修或复验任务。
2. **开启自动权限放行**：无人值守场景建议携带对应 CLI 的免确认参数，减少卡在审批弹窗的概率（若仍触发阻塞，调度器会发 `blocked` 通知提醒人工 `hc attach`）。
3. **确保命令在 `PATH` 中**：守护进程通过 `launchd` 启动，若 Agent 不在默认 `PATH`，在 `.env` 配置 `EXTRA_PATH` 后重跑 `bun run install-local`。
4. **目录信任预置**：`src/trust.ts` 已自动为 `agy`、`codex`、`claude`、`qodercli`、`codebuddy`、`kiro-cli` 预置 worktree 信任，避免首条任务被「Trust this folder?」吞掉。

---

## 常规 Agent `command` 参考

以下参数均按本机已安装 CLI 实测整理，模型名与推理强度可按各自账号可用列表替换。

### 1. Antigravity（`agy`）：

```yaml
command: agy --dangerously-skip-permissions --model gemini-4-neon-high --effort high
```

常用参数：
- `--dangerously-skip-permissions`：自动放行工具权限请求。
- `--model <model>`：指定会话模型（用 `agy models` 查看可用列表）。
- `--effort <low|medium|high|xhigh|max>`：推理强度。

### 2. Codex（`codex`）

```yaml
command: codex --no-daemon --sandbox danger-full-access --ask-for-approval never -m gpt-6.2-sol -c model_reasoning_effort="high"
```

常用参数：
- `--no-daemon`：**在 Herdr 中必填**，避免命令脱离 `hc` 终端执行。
- `--sandbox danger-full-access --ask-for-approval never`：关闭沙箱限制与审批弹窗。
- `-m <model>`：指定模型。
- `-c model_reasoning_effort="<low|medium|high>"`：推理强度。
- `--profile <name>`（可选）：加载 `~/.codex/<name>.config.toml` 自定义配置；profile 用 `env_key` 取密钥时，变量取自登录 shell 的导出（hc 核心启动时捕获），Linux 宿主上的限制见 [LINUX.md](../LINUX.md)。
- 升级提示：Codex 启动时发现新版本会弹提示框，无人值守时卡住会话。在 `~/.codex/config.toml` 设 `check_for_update = false`，已缓存的提示按 [LINUX.md](../LINUX.md) 的办法忽略一次。

### 3. Claude Code（`claude`）

```yaml
command: claude --dangerously-skip-permissions --model claude-opus-4-6 --effort high
```

精简写法（使用本机默认模型）：

```yaml
command: claude --dangerously-skip-permissions
```

常用参数：
- `--dangerously-skip-permissions`：跳过权限确认（也可改用 `--permission-mode <mode>`）。以 root 运行时需在 `~/.claude/settings.json` 的 `env` 中设置 `"IS_SANDBOX": "1"`。
- `--model <model>`：模型别名或完整名称。
- `--effort <level>`：会话推理强度。

Claude Code 需要较新版本才向 hc 上报状态。2.1.197 的 `status` 为 `null`，2.1.335 依次上报 `working` → `done`。`plane-merge-reviewer` 的完成判定依赖 hc 状态变为 `done`。后台自动升级会打断无人值守的会话，在 `~/.claude/settings.json` 的 `env` 中加 `"DISABLE_AUTOUPDATER": "1"`。

### 4. Gemini CLI（`gemini`）

```yaml
command: gemini --yolo -m gemini-2.5-pro
```

精简写法：

```yaml
command: gemini --yolo
```

常用参数：
- `--yolo`（等价 `--approval-mode yolo`）：自动确认全部工具操作。
- `-m <model>`：指定模型（用 `gemini --list-models` 查看）。

### 5. Qoder CLI（`qodercli`）

```yaml
command: qodercli --dangerously-skip-permissions -m <model> --reasoning-effort high
```

精简写法：

```yaml
command: qodercli --dangerously-skip-permissions
```

常用参数：
- `--dangerously-skip-permissions`：跳过全部权限校验（也可使用 `--permission-mode bypass_permissions`）。
- `-m <model>`：指定模型（用 `qodercli --list-models` 查看）。
- `--reasoning-effort <level>`：推理强度。

### 6. CodeBuddy（`codebuddy`）

```yaml
command: codebuddy --dangerously-skip-permissions --model <model> --effort high
```

精简写法：

```yaml
command: codebuddy --dangerously-skip-permissions
```

常用参数：
- `--dangerously-skip-permissions`（短参 `-y`，也可使用 `--permission-mode bypassPermissions`）：跳过常规权限提示（高危操作如仍弹窗可由 `blocked` 提醒人工确认）。
- `--model <model>`：指定模型 ID。
- `--effort <minimal|low|medium|high|xhigh|max>`：推理强度。

### 7. Kiro CLI（`kiro-cli`）

```yaml
command: kiro-cli chat --trust-all-tools --trust-workspace --model claude-opus-5.5 --effort high
```

精简写法：

```yaml
command: kiro-cli chat --trust-all-tools --trust-workspace
```

常用参数：
- `--trust-all-tools`（短参 `-a`）：自动放行工具调用，执行命令、文件操作和 MCP 工具都不再请求确认。Kiro CLI V3 交互式启动时带上该参数，会先弹出默认选中 `No, exit` 的警告框；`hc run --bg` 无人值守派发时无人应答，会话会一直停在这一步。**后台使用前，先在本机执行一次**：

  ```bash
  kiro-cli settings chat.disableTrustAllConfirmation true
  ```

  该命令向全局设置 `~/.kiro/settings/cli.json` 写入 `"chat.disableTrustAllConfirmation": true`，此后启动不再弹出警告框，等同在警告框里选「Yes, and don't ask again」。它对本机所有 Kiro 会话生效（含手动启动），执行一次即可；撤销用 `kiro-cli settings chat.disableTrustAllConfirmation -d`。
- `--trust-workspace`：跳过当前会话的工作区信任弹窗。
- `--model <model>`：指定模型（用 `kiro-cli chat --list-models` 查看）。
- `--effort <low|medium|high|xhigh|max>`：推理强度。

### 8. OpenCode（`opencode`）

```yaml
command: opencode --auto --standalone
```

常用参数：
- `--auto`：自动批准未被显式拒绝的权限请求。
- `--standalone`：使用独立服务进程运行，避免与后台共享服务冲突。
- 模型与权限细则在 OpenCode 自身配置中指定（用 `opencode models` 查看可用模型）。

v2 接入自定义网关时，在 `~/.config/opencode/opencode.jsonc` 中声明 provider，密钥直接写在配置里：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "lj/gpt-6.2-sol",
  "providers": {
    "lj": {
      "name": "LJ CLI Proxy API (US)",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "https://cpapi2.mytijian.cn/v1", "apiKey": "<密钥>" },
      "models": { "gpt-6.2-sol": {}, "gpt-6.2-astra": {} }
    }
  }
}
```

v2 完成一轮后上报 `idle`，无法满足 `plane-merge-reviewer` 所需的 `done` 状态。
