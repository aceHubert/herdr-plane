# 守护进程适配 Linux（无界面服务器）

## 目标

在无界面 Linux 服务器上用 `./install.sh` 安装守护进程，由 systemd 托管。`curl http://127.0.0.1:8901/healthz` 返回 `ok`；`systemctl restart plane-herdr` 之后，正在运行的 hc 终端（Agent）不受影响。macOS 的安装与运行方式保持不变。

## 范围

- 包含：systemd unit 渲染与生成、`HERDR_ENV_FILE` 从 unit 回读、`install.sh` 按平台分支、`bun run start`/`logs` 跨平台、Linux 上跳过 `xcrun` 模拟器回收、App 模板提示 iOS 在非 macOS 上无法验证、Linux 部署说明（后拆分为 `LINUX.md`）。
- 不包含：Herdr 面板（`src/mod/`，无界面服务器用不到）；iOS 任务的特殊调度（按用户决定交给 Agent 自行判断，只在交付说明里写明未验证）；Agent CLI 在服务器上的安装和登录；把 Mac 调度与 Linux 执行机拆开的「远端执行」方案。

## 背景

- 相关代码：`src/launchd.ts`、`scripts/gen-launchd.ts`、`src/env-file.ts`、`install.sh`、`src/cleanup.ts`、`templates/herdr/app-worker.md`。
- 测试服务器 `lejian_test_server`：CentOS 7，内核 3.10，glibc 2.17，systemd 219，以 root 登录，没有 `user@.service`（无 systemd 用户实例），系统 git 为 1.8.3，没有 `/dev/kvm`。
- 实测：bun 1.4.5（npm 包 `@oven/bun-linux-x64`）在该机可运行，`bun:sqlite`、`Bun.serve`、`Bun.spawnSync` 正常；GitHub 下载不通。hc 0.1.23 官方 Linux 构建可运行。
- hc 在没有 systemd 用户实例的机器上提示 `no systemd user manager here: the core ends with whatever started it`，即 hc core 留在启动它的进程所在 cgroup。hc 的 socket 默认在 `$XDG_RUNTIME_DIR`（未设置时为 `/run/user/<uid>`）。

## 风险

- systemd 默认 `KillMode=control-group`，重启服务会连带杀掉守护进程拉起的 hc core 与全部 Agent。缓解：unit 设 `KillMode=process`，并在服务器上实测重启后终端仍在。
- `/run/user/<uid>` 由 logind 管理：用户最后一个会话退出时删除，登录时挂载 tmpfs。服务（不属于任何会话）拉起的 hc core 的 socket 可能被删除或被遮住，导致交互式 `hc` 找不到 core。缓解：`loginctl enable-linger <user>` 让运行时目录常驻，作为部署步骤写进 README，需用户同意后在测试机上执行。
- 系统 git 1.8.3 没有 `git worktree`，Agent 按提示词执行 `git worktree add` 会失败，清理用的 `git worktree remove` 需要 2.17。缓解：README 与 `install.sh` 要求 git ≥ 2.17；测试机已升级到 git 2.43（见进度记录）。
- 回滚：`systemctl disable --now plane-herdr`，删除 `/etc/systemd/system/plane-herdr.service` 链接与 `~/.config/plane-herdr/`。

## 里程碑

1. 代码：`src/systemd.ts`、`src/service.ts`、`scripts/gen-service.ts`、`scripts/service.ts`，`env-file.ts` 支持 unit 回读，`install.sh` 平台分支；macOS 上 `bun run check`、`bun run test` 通过。
2. 服务器：bun 与 hc 装到用户目录，`bun run test` 在 Linux 上通过；`./install.sh` 生成 unit 并启用，`/healthz` 返回 `ok`。
3. 服务器：服务拉起 hc core 后，从交互 shell 启动一个终端，`systemctl restart plane-herdr`，终端仍然存活。
4. 文档：README 增加 Linux 部署章节，完成后移至 `completed/`。端到端联调按用户要求不做。

## 验证方式

- 命令：本机与服务器上 `bun run check`、`bun run test` 全部通过。
- 行为检查：服务器上 `systemctl status plane-herdr` 为 active；`curl -fsS http://127.0.0.1:8901/healthz` 输出 `ok`；`journalctl -u plane-herdr` 出现 `[ready]`；重启服务前后 `hc ls` 中的测试终端地址不变且状态为 running。

## 进度记录

- [x] 2026-12-03 调研：确认 bun 与 hc 能在 CentOS 7 上运行，记录 cgroup、运行时目录和 git 版本三个问题。
- [x] 2026-12-03 里程碑 1：本机 `bun run check` 通过，`bun run test` 166 通过、1 跳过（`systemd-analyze` 用例仅在 Linux 上跑）。
- [x] 2026-12-03 里程碑 2：服务器上 `bun run check` 通过；`bun run test` 162 通过、4 失败，失败全部来自 git 1.8.3（测试用的 `git init -b` 需要 2.28，`git remote get-url` 需要 2.7），与本次改动无关。`systemd-analyze verify` 用例通过。`./install.sh` 生成 unit 并告警 git 版本；`systemctl link` 加 `enable --now` 后服务 active，`/healthz` 返回 `ok`，journald 出现 `[ready]`。
- [x] 2026-12-03 里程碑 3：服务拉起的 `herdr-core serve` 位于 `/system.slice/plane-herdr.service`，从 SSH 用 `hc run --bg` 起的 `sleep 600` 也在该 cgroup。`bun run start` 重启后主进程 PID 变化，hc core 与 `sleep` 仍在，`hc ls` 显示 running。未设置 `HERDR_ENV_FILE` 时 `herdr-ctl ls` 能从 unit 读到配置。测试终端已清理，服务以占位配置保持运行（只监听 127.0.0.1）。
- [x] 2026-12-03 里程碑 4（文档部分）：README 增加「一（Linux）、无界面服务器部署」，后按用户要求拆分到 `LINUX.md`。
- [x] 2026-12-03 升级测试机 git（用户同意）。IUS 与 CentOS 7 原镜像的包已 404，`yum swap` 下载失败、系统未改动。改用 Endpoint 源 git 2.43.0 加 aliyun centos-vault 的 `pcre2`，通过临时 `reposdir` 执行 `yum update git`，没有改动 `/etc/yum.repos.d`。升级后服务器 `bun run test` 166 通过、0 失败，`install.sh` 不再告警 git 版本。
- [x] 2026-12-03 测试机执行 `loginctl enable-linger root`（用户同意），`loginctl show-user root` 显示 `Linger=yes`。新 SSH 会话里 `hc server status` 能连上服务拉起的 core。测试机控制台（seat0）上一直有 root 会话，所以没法实测「root 会话全部退出后目录仍保留」。
- [x] 2026-12-03 测试机 `HOST=0.0.0.0` 重启后，从 Mac 访问 `http://172.16.30.232:8901/` 的 `/`、`/healthz`、`/api/status` 都返回 200，`/api/events` 能推送 snapshot。按用户要求不做 Work Item 端到端联调，测试机保留占位配置。

## 决策记录

- 2026-12-03 使用 systemd 系统服务加 `User=`，不用用户服务。理由：CentOS 7 没有 `user@.service`，系统服务在新旧发行版上都能用，只维护一条代码路径。
- 2026-12-03 unit 文件写在 `~/.config/plane-herdr/plane-herdr.service`，再用 `systemctl link` 链接到 `/etc/systemd/system/`。理由：生成脚本不需要 root，`herdr-ctl` 能从固定的用户目录读回 `HERDR_ENV_FILE`。
- 2026-12-03 Linux 日志走 journald（`journalctl -u plane-herdr`）。理由：systemd 219 不支持 `StandardOutput=append:`，用 shell 重定向又要处理 systemd 的 `$`/`%` 转义。
- 2026-12-03 Linux 上 git 来源推荐 Endpoint 源。理由：IUS 已下线，CentOS 7 原镜像已移到 vault；Endpoint 源仍提供 EL7 的 git 2.4x 且带签名。
- 2026-12-03 iOS 任务不做特殊处理，由 Agent 发现 `xcrun` 缺失后自行跳过并在交付说明中写明未验证（用户决定）。
