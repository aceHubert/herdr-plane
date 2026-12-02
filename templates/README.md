# Templates 模板说明

本目录包含两类模板：

- `herdr/`：Herdr Agent 角色模板（`plane-worker.md`、`app-worker.md`、`review-worker.md`）。执行 `bun run install-local`（即 `./install.sh`）时会复制到 `~/.config/herdr-core/templates/`。
- `notify/`：多渠道消息通知模板（`delivered.md`、`fix_done.md`、`fix_needs_human.md`、`failed.md`、`blocked.md`、`merged.md`、`closed.md`）。守护进程原地读取，修改后即时生效，无需重装。

---

## 切换 Herdr Agent `command`

三个角色模板的正文与具体 Agent CLI 解耦，切换模型或 Agent 只需修改对应文件 frontmatter 中的 `command:` 一行，然后执行 `bun run install-local` 同步即可。

### 通用约束

1. **必须保持交互式运行**：严禁加 `-p` / `--print` / `--no-interactive` 等单次退出参数。Herdr 需要会话持续存活以接收 `hc send` 复验回调和后续 MR 评论。
2. **开启自动权限放行**：无人值守场景建议携带对应 CLI 的免确认参数，减少卡在审批弹窗的概率（若仍触发阻塞，调度器会发 `blocked` 通知提醒人工 `hc attach`）。
3. **确保命令在 `PATH` 中**：守护进程通过 `launchd` 启动，若 Agent 不在默认 `PATH`，在 `.env` 配置 `EXTRA_PATH` 后重跑 `bun run install-local`。
4. **目录信任预置**：`src/trust.ts` 已自动为 `agy`、`codex`、`claude`、`qodercli`、`codebuddy`、`kiro-cli` 预置 worktree 信任，避免首条任务被「Trust this folder?」吞掉。

---

## 常规 Agent `command` 参考

以下参数均按本机已安装 CLI 实测整理，模型名与推理强度可按各自账号可用列表替换。

### 1. Antigravity（`agy`）

当前 `plane-worker.md` / `app-worker.md` 默认配置：

```yaml
command: agy --dangerously-skip-permissions --model gemini-4-neon-high --effort high
```

常用参数：
- `--dangerously-skip-permissions`：自动放行工具权限请求。
- `--model <model>`：指定会话模型（用 `agy models` 查看可用列表）。
- `--effort <low|medium|high|xhigh|max>`：推理强度。

### 2. Codex（`codex`）

当前 `review-worker.md` 默认配置：

```yaml
command: codex --no-daemon --sandbox danger-full-access --ask-for-approval never -m gpt-6.2-sol -c model_reasoning_effort="high"
```

常用参数：
- `--no-daemon`：**在 Herdr 中必填**，避免命令脱离 `hc` 终端执行。
- `--sandbox danger-full-access --ask-for-approval never`：关闭沙箱限制与审批弹窗。
- `-m <model>`：指定模型。
- `-c model_reasoning_effort="<low|medium|high>"`：推理强度。
- `--profile <name>`（可选）：加载 `~/.codex/<name>.config.toml` 自定义配置（注意 `launchd` 启动的 `herdr-core` 不加载 login shell，若 profile 依赖环境变量密钥需提前注入）。

### 3. Claude Code（`claude`）

```yaml
command: claude --dangerously-skip-permissions --model claude-opus-4-6 --effort high
```

精简写法（使用本机默认模型）：

```yaml
command: claude --dangerously-skip-permissions
```

常用参数：
- `--dangerously-skip-permissions`：跳过权限确认（也可改用 `--permission-mode <mode>`）。
- `--model <model>`：模型别名或完整名称。
- `--effort <level>`：会话推理强度。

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
command: kiro-cli chat --trust-all-tools --trust-workspace --model <model> --effort high
```

精简写法：

```yaml
command: kiro-cli chat --trust-all-tools --trust-workspace
```

常用参数：
- `--trust-all-tools`（短参 `-a`）：自动放行工具调用。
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
