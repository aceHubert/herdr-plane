# Templates 模板说明

本目录包含两类模板：

- `herdr/`：Herdr Agent 角色模板（`plane-worker.md`、`app-worker.md`、`review-worker.md`、`merge-reviewer.md`）。模板头部的 `command` 只保留占位符，执行 `bun run install-local`（即 `./install.sh`）或 `bun run templates` 时，会按 `.env` / `.env.local` 中对应的启动命令变量渲染后安装到 `~/.config/herdr-core/templates/`；模板引用的变量未配置将报错中止。
- `notify/`：多渠道消息通知模板（`delivered.md`、`fix_done.md`、`fix_needs_human.md`、`failed.md`、`blocked.md`、`merged.md`、`closed.md`、`auto_merge_needs_human.md`）。守护进程原地读取，修改后即时生效，无需重装。

---

## 切换 Herdr Agent `command`

四个角色模板的正文与具体 Agent CLI 完全解耦，**无需修改仓库内的 `templates/herdr/*.md`（不会产生 Git 变更）**。在 `.env`（或 `.env.local`）中配置以下 3 个环境变量（示例见仓库根目录 `.env.example`），然后执行 `bun run templates`（或 `bun run install-local`）同步即可。启动命令按角色配置，不与模板一对一：

- `EXECUTION_WORKER_COMMAND` → 执行角色，内置的 `plane-worker.md` 与 `app-worker.md` 共用
- `REVIEW_WORKER_COMMAND` → 本地验收角色，内置的 `review-worker.md` 使用
- `MERGE_REVIEWER_COMMAND` → 独立合并审核角色，内置的 `merge-reviewer.md` 使用

三个变量对每份模板都可用：模板在自己的 frontmatter `command` 里用 `{{变量名}}` 声明取哪一个，安装时替换。以后新增自定义模板（如把 `DEFAULT_TEMPLATE` 指向自己写的模板）时，在 `command` 里按需任选其中一个即可，不用改安装脚本；`command` 也可以不写占位符而直接写完整命令，此时原样安装。

优先级与守护进程一致：`已有进程环境变量 > .env.local > .env`。模板引用的变量缺失或非法时，安装脚本会直接报错中止。

其中 `merge-reviewer.md` 是独立合并审核模板，建议使用独立模型；它不复用 `review-worker` 的会话或报告，写操作仅通过 `herdr-ctl mr`。

### 通用约束

1. **必须保持交互式运行**：严禁加 `-p` / `--print` / `--no-interactive` 等单次退出参数。Herdr 需要会话持续存活以接收 `hc send` 复验回调和后续 MR 评论。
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

Claude Code 需要较新版本才向 hc 上报状态：2.1.197 的 `status` 为 `null`，2.1.335 依次上报 `working` → `done`。版本过旧时只能做开发模板；`merge-reviewer` 的完成判定依赖 hc 状态变为 `done`。后台自动升级会打断无人值守的会话，在 `~/.claude/settings.json` 的 `env` 中加 `"DISABLE_AUTOUPDATER": "1"`。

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

v2 完成一轮后上报 `idle` 而不是 `done`，不要用于 `merge-reviewer`。
