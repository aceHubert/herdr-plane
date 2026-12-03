# plane-herdr：Linux 无界面服务器部署

Linux 上由 systemd 系统服务托管守护进程。本文只写和 macOS 不同的部分，Workspace、Agent、Plane 与 GitLab 后台配置见 [README](README.md)。已在 CentOS 7（systemd 219）上验证。

## 前置条件

- **Bun**：`curl -fsSL https://bun.sh/install | bash`。GitHub 不通时可用 npm 包：`npm pack @oven/bun-linux-x64`，解压后把 `package/bin/bun` 放到 `~/.bun/bin/bun`。
- **hc**：`curl -fsSL https://releases.herdr.dev/core/install.sh | sh`，装到 `~/.local/bin`。无界面服务器不需要 Herdr 桌面应用和面板，用 Web 控制台查看队列。
- **git ≥ 2.17**：调度用到 `git worktree remove`。CentOS 7 自带 1.8.3，需升级。IUS 源已下线，可用 [Endpoint 源](https://packages.endpointdev.com/rhel/7/os/x86_64/) 的 git 2.43 `yum update git`，它依赖的 `pcre2` 从 CentOS vault 镜像（如 `mirrors.aliyun.com/centos-vault/7.9.2009/`）获取。`install.sh` 检测到旧版本会告警。
- Agent CLI 已安装并登录，iOS 任务在 Linux 上无法编译和运行，Agent 会跳过并在 MR 中注明未验证。

## 安装与启动

```bash
cp .env.example .env && vi .env      # Webhook 来自其他机器时 HOST=0.0.0.0
./install.sh                         # 打包 bundle、安装模板、生成 ~/.config/plane-herdr/plane-herdr.service
sudo loginctl enable-linger $(id -un)
sudo systemctl link ~/.config/plane-herdr/plane-herdr.service
sudo systemctl enable --now plane-herdr
curl -fsS http://127.0.0.1:8901/healthz   # 预期 ok
```

日常运维：`bun run start` 重启（先 `daemon-reload`），`bun run status` 看状态，`bun run logs` 跟踪 journald 日志（等价于 `journalctl -u plane-herdr -f`）。卸载：`sudo systemctl disable --now plane-herdr`，再删除 `/etc/systemd/system/plane-herdr.service` 链接。

## 与 macOS 的差异

- **重启不影响 Agent**：没有 systemd 用户实例时（如 CentOS 7），守护进程拉起的 hc core 和 Agent 终端会留在 `plane-herdr.service` 的 cgroup。unit 设置了 `KillMode=process`，重启只结束守护进程本身。
- **`enable-linger` 的作用**：hc 的 socket 在 `/run/user/<uid>`，logind 会在该用户最后一个会话退出时删除这个目录。开启 linger 后目录常驻，SSH 登录后的 `hc ls` 才能连上服务拉起的 core。
- **日志**：写入 journald，不再落到 `~/Library/Logs/`。
- **防休眠**：服务器一般无需处理；桌面发行版可用 `sudo systemctl mask sleep.target suspend.target`。

## 与 Plane 同机部署

守护进程和 Plane 在同一台机器上时：

- `.env` 的 `PLANE_URL` 填 `http://127.0.0.1:8900`。
- Plane 的 Webhook 不能填宿主机 IP：Plane 拒绝与自身访问地址同主机的 Webhook，容器里的 `127.0.0.1` 也不是宿主机。改填 `http://host.docker.internal:8901/webhooks/plane/workspaces/<slug>`，并按 `server-deploy/plane-override.env.example` 放行该主机名（`server-deploy/docker-compose.yml` 已配 `extra_hosts`）。
