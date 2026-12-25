# plane-herdr：Linux 无界面服务器部署

Linux 上由 systemd 系统服务托管守护进程。本文只写和 macOS 不同的部分，Workspace、Agent、Plane 与 GitLab 后台配置见 [README](README.md)。已在 CentOS 7（systemd 219）上验证。

## 前置条件

- **Bun**：`curl -fsSL https://bun.sh/install | bash`。GitHub 不通时可用 npm 包：`npm pack @oven/bun-linux-x64`，解压后把 `package/bin/bun` 放到 `~/.bun/bin/bun`。
- **hc**：`curl -fsSL https://releases.herdr.dev/core/install.sh | sh`，装到 `~/.local/bin`。无界面服务器不需要 Herdr 桌面应用和面板，用 Web 控制台查看队列。
- **git ≥ 2.17**：调度用到 `git worktree remove`。CentOS 7 自带 1.8.3，需升级。IUS 源已下线，可用 [Endpoint 源](https://packages.endpointdev.com/rhel/7/os/x86_64/) 的 git 2.43 `yum update git`，它依赖的 `pcre2` 从 CentOS vault 镜像（如 `mirrors.aliyun.com/centos-vault/7.9.2009/`）获取。`install.sh` 检测到旧版本会告警。
- 主控、Worker 与独立审核使用的 Agent CLI 已安装并登录（配置方式见下节）。Linux 上无法编译和运行 iOS 任务，Worker 会完成其余检查并说明缺口。若 iOS 验证为必需项，交付会受阻，请提前选择具备条件的调度机。
- **仓库访问**：守护进程按 GitLab 返回的 SSH 地址 clone 和推送，宿主账号要有能访问各仓库的密钥。服务器上用 Deploy Key：`ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519`，公钥登记到 GitLab 项目的 Deploy keys（勾选可写入）；`ssh-keyscan -t ed25519 <GitLab 域名>` 的指纹与已信任的机器核对一致后写入 `~/.ssh/known_hosts`。同时设置 `git config --global user.name` 和 `user.email`，否则 Agent 提交失败。

## Agent CLI 在宿主机上的配置

hc 终端的环境来自 herdr-core 进程，传给 `hc run` 的环境变量不会进入终端。核心启动时会执行一次非交互的登录 shell，捕获其中导出的变量（`/etc/profile`、`~/.bash_profile`；`~/.bashrc` 里交互守卫之后的导出不算），之后不再刷新。依赖环境变量密钥的配置（如 Codex `--profile` 对应 provider 的 `env_key`）在 Linux 上同样能拿到变量，在 `~/.bash_profile` 里导出即可（hc 0.1.23 实测）。

服务器上的核心由守护进程第一次调用 hc 时拉起，之后一直存活，守护进程重启也不会换。所以往 `~/.bash_profile` 里补的变量要等核心重启才对 Agent 生效：实测改完后新起的终端仍是旧值，`hc server stop` 后由下一次 hc 调用重新拉起才拿到新值，而停核心会影响这台机器上全部 hc 终端。各 Agent CLI 的网关地址和密钥因此要写在 CLI 自己的配置文件里，不要依赖 shell 里 `export` 的变量：

- **Codex**：自定义 provider 不要写 `env_key`（缺少环境变量时直接报 `Missing environment variable`），改为 `requires_openai_auth = true`，密钥放 `~/.codex/auth.json`（`{"OPENAI_API_KEY": "..."}`）。
- **Claude Code**：`~/.claude/settings.json` 的 `env` 里写 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 和默认模型 `ANTHROPIC_MODEL`。
- **OpenCode v2**：`~/.config/opencode/opencode.jsonc` 的 `providers.<id>.settings` 里写 `baseURL` 与 `apiKey`，`model` 设为 `<id>/<模型>`。CPU 不支持 AVX2 的机器要装 `baseline` 变体，官方安装脚本会自动选择；脚本从 npm 仓库下载，`registry.npmjs.org` 不通时可先从镜像取同版本的包，校验 sha512 后用 `--binary <路径>` 安装。

`~/.codex/config.toml` 必须是真实文件：`src/trust.ts` 会往末尾追加 `[projects."..."]` 信任项，软链到其他目录会写到别处。

以 root 运行时，Claude Code 还有三点：

- 拒绝 `--dangerously-skip-permissions`。需在 `~/.claude/settings.json` 的 `env` 中加 `"IS_SANDBOX": "1"`。
- 首次交互启动有三道一次性引导（选主题、安全提示、免确认模式警告），无人值守时首条任务会被吞掉。部署前手动启动一次走完，完成状态写回 `~/.claude/settings.json`（`theme`、`skipDangerousModePermissionPrompt`）和 `~/.claude.json`（`hasCompletedOnboarding`、`lastOnboardingVersion`）。
- 在家目录下启动时，`~/.claude/settings.json` 会同时被当作项目级配置读取；排查配置问题时换一个目录再试。

**hc 状态上报**。独立合并审核模板 `plane-merge-reviewer` 的完成判定依赖 hc 状态变为 `done`。Codex 与 Claude Code 2.1.335 依次上报 `working` → `done`。OpenCode v2 上报 `working` → `idle`，Claude Code 2.1.197 的 `status` 为 `null`，都不适合作为独立合并审核。安装后用 `hc get <终端>` 核对状态。

**升级流程要关掉**：无人值守的会话没有人去点升级提示，升级一律改为手动。

- Codex 启动时发现有新版本会弹升级提示框，一直不就绪，守护进程在 60 秒后记 `worker_spawn_failed`。在 `~/.codex/config.toml` 顶层加 `check_for_update = false`。已经缓存的那次提示不会因此消失（`~/.codex/version.json` 的 `dismissed_version` 为空时仍会弹），需在终端里启动一次 Codex 选「Skip until next version」。
- Claude Code 的后台自动升级在会话运行中执行 `npm install -g`，会话此时被结束就会留下装了一半的状态（`claude` 命令缺失）。在 `~/.claude/settings.json` 的 `env` 中加 `"DISABLE_AUTOUPDATER": "1"`。

## Agent 的 MCP

守护进程拉起的 Agent 可以直接用 Plane、Playwright 和 OpenDesign 三个 MCP，部署文件在 [`mcp/host/`](mcp/host/README.md)：Plane 装成宿主命令，Playwright 的浏览器和 OpenDesign 的 daemon 各自跑在容器里，各 Agent 的配置只引用三个入口命令（`/usr/local/bin/plane-mcp`、`/usr/local/bin/playwright-mcp`、`/usr/local/bin/open-design-mcp`）。安装步骤、Agent 配置写法和需要处理的三个坑见该目录的 README。Plane MCP 的 workspace 要与守护进程处理的一致。

## 安装与启动

按 [README 的 Agent 启动配置](README.md#三agent-启动配置) 在所选 `.env` 填写 `ORCHESTRATOR_COMMAND`、`WORKER_COMMAND` 和 `MERGE_REVIEWER_COMMAND`。默认由 `plane-orchestrator` 在工单 worktree 中派发 `plane-default-worker`、`plane-app-worker` 或自建模板。所有平台共用 `MAX_CONCURRENT` 个工单槽（默认 3），每个工单的 Worker 并发不限。升级前先处理在途工单，按示例迁移配置，旧模板由人工清理。

```bash
# 仅首次配置，已有仓库 .env 时跳过这四步，直接运行安装脚本
dir="${XDG_CONFIG_HOME:-$HOME/.config}/plane-herdr"
mkdir -p -m 700 "$dir"
cp -n .env.example "$dir/.env"
chmod 600 "$dir/.env" && vi "$dir/.env"  # Webhook 来自其他机器时 HOST=0.0.0.0
./install.sh                         # 打包 bundle、安装模板、生成 ~/.config/plane-herdr/plane-herdr.service
herdr-ctl dispatch list              # 核对内置与自建 Worker 的模式和职责
sudo loginctl enable-linger $(id -un)
sudo systemctl link ~/.config/plane-herdr/plane-herdr.service
sudo systemctl enable --now plane-herdr
curl -fsS http://127.0.0.1:8901/healthz   # 预期 ok
```

**配置位置**。服务器推荐 `~/.config/plane-herdr/.env`，开发机可在仓库根目录执行 `cp .env.example .env`。设置了 `XDG_CONFIG_HOME` 时固定配置与通知模板位于其下的 `plane-herdr/`，systemd unit 本身仍在原路径。安装脚本优先选固定路径，缺失时将仓库根 `.env` 的绝对路径写入 unit，不移动或复制配置。同目录的 `.env.local` 可覆盖个别键。

**手动迁移可选**。确认目标目录没有同名文件后，用 `mv` 移动 `.env` 和可选的 `.env.local`，对每个文件执行 `chmod 600`。详见 [README 安装步骤](README.md#一安装)。路径变化后重新运行 `./install.sh` 和 `bun run restart`。卸载和 `--purge` 均保留配置。

日常运维：`bun run start` 启动、`bun run stop` 停止、`bun run restart` 重启（先 `daemon-reload`），`bun run status` 看状态，`bun run logs` 跟踪 journald 日志（等价于 `journalctl -u plane-herdr -f`）。卸载：运行 `./uninstall.sh`（或 `bun run uninstall-local`；默认保留队列数据与 Herdr 模板，加 `--purge` 一并清理队列数据）。

**交付受阻**。App 设备测试只使用已有设备，按设备取锁。设备占用或不可用、缺少必需验证条件或返修超限时，绑定进入 `blocked`，本地提交保留，空闲到期只回收会话树。用 `herdr-ctl reports <id>` 查看阻塞原因，处理后执行 `herdr-ctl resume <id> --note "补充说明"`。已有 MR 也可用新 `@plane <修改意见>` 发起返修。`@plane resume` 仅用于 `mr_open` 绑定恢复独立审核。

## 与 macOS 的差异

- **重启不影响 Agent**：没有 systemd 用户实例时（如 CentOS 7），守护进程拉起的 hc core 和 Agent 终端会留在 `plane-herdr.service` 的 cgroup。unit 设置了 `KillMode=process`，重启只结束守护进程本身。
- **`enable-linger` 的作用**：hc 的 socket 在 `/run/user/<uid>`，logind 会在该用户最后一个会话退出时删除这个目录。开启 linger 后目录常驻，SSH 登录后的 `hc ls` 才能连上服务拉起的 core。
- **日志**：写入 journald，不再落到 `~/Library/Logs/`。
- **防休眠**：服务器一般无需处理；桌面发行版可用 `sudo systemctl mask sleep.target suspend.target`。

## 与 Plane 同机部署

守护进程和 Plane 在同一台机器上时：

- `.env` 的 `PLANE_URL` 填 `http://127.0.0.1:8900`。
- Plane 的 Webhook 不能填宿主机 IP：Plane 拒绝与自身访问地址同主机的 Webhook，容器里的 `127.0.0.1` 也不是宿主机。改填 `http://host.docker.internal:8901/webhooks/plane/workspaces/<slug>`，并按 `server-deploy/plane-override.env.example` 放行该主机名（`server-deploy/docker-compose.yml` 已配 `extra_hosts`）。

## GitLab Webhook

GitLab 服务器要能访问到守护进程的 `/webhooks/gitlab`。GitLab 不接受内网地址的 Webhook（接口返回 `Invalid url given`）时，可设置 `GITLAB_POLL_INTERVAL_SEC=30` 主动拉取活跃 MR 的评论、合并与关闭状态，包括已有 MR 的受阻绑定。默认值 `0` 关闭主动拉取。若使用反向代理接收事件，仅转发 Webhook 路由，并在 GitLab 项目中配置网址与密钥（`GITLAB_WEBHOOK_TOKEN`）。

多个守护进程共用同一个 GitLab 仓库时（例如 Mac 与服务器各有自己的 workspace），每个仓库给每个守护进程各配一个 Webhook；守护进程只处理自己队列里的工单，其余事件忽略。
