## [2026-12-04 16:17] | Task: 宿主机接入 OpenDesign MCP

### Execution Context

- **Agent ID**：ZCode
- **Base Model**：zai-api/GLM-5.4
- **Runtime**：macOS 本地修改，经 SSH 部署到 `lejian_test_server`（CentOS 7，root）并实测
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 把 open-design 的 mcp 配置上，是使用 docker 配置在这台机器上的。
>
> 更正：不是本机，是服务器上。

### Changes Overview

- **Scope**：`mcp/host/bin/open-design-mcp`（新增）、`mcp/host/README.md`、`LINUX.md`；服务器上的入口命令和三个 Agent 的 MCP 配置在仓库外。
- **Key Actions**：
  - 摸清服务器上的部署：OpenDesign 是 compose 项目 `stack`（`/srv/od/stack/docker-compose.yml`），daemon 跑在 `od-open-design` 容器里，7456 端口只在容器网络内监听。OD 自带的 MCP 服务是 stdio 代理，把工具调用转发给 daemon 的 HTTP 接口。
  - 新增宿主机入口 `/usr/local/bin/open-design-mcp`：`docker exec -i` 进容器运行 `node /app/apps/daemon/dist/cli.js mcp --daemon-url http://127.0.0.1:7456`，带 `OD_DATA_DIR=/app/.od`，与容器内 `od mcp install codex --print` 给出的配置一致。
  - 服务器上把 `open-design` 加进 Codex（`~/.codex/config.toml`）、Claude Code（`~/.claude.json`）、OpenCode（`~/.config/opencode/opencode.jsonc`）三个配置，改前各留 `*.bak-20261204-odmcp` 备份，差异只有新增的几行。
  - 验证：入口命令用 `mcp-probe.mjs` 握手成功，服务名 `open-design`，22 个工具，`list_projects` 返回 daemon 里的真实项目；`claude mcp list` 显示 `plane`、`playwright`、`open-design` 三个全部 Connected；stdin 关闭后入口 1 秒内以 rc=0 退出，容器内不留进程。
  - `codex mcp list`：`plane`、`playwright`、`open-design` 三个都是 enabled。核对期间宿主机的 Node 正由另一个会话迁到 nvm，`/usr/local/bin/node` 从 15:48 起大约一小时不可用，Codex 起不来，等那边恢复后才补上这项验证。本任务没有改动 Node。

### Design Intent (Why)

MCP 服务放进 daemon 所在的容器里跑，而不是把 7456 端口映射到宿主机：容器的 `/app/.od` 挂载自宿主机的 `/srv/od/data`，MCP 服务与 daemon 必须看到同一份数据目录，放在同一容器里最直接。另外这份 compose 设了 `OD_DISABLE_API_AUTH=1`，daemon 接口没有鉴权，映射出来等于把可写的项目接口暴露到宿主机网络。`docker exec` 只有能操作 Docker 的账号可用，和 Playwright MCP 的接法也一致。

显式传 `--daemon-url` 有两个作用：MCP 服务启动时跳过 IPC 发现；daemon 没起来时 `ensureMcpDaemonUrl` 不会尝试另拉一个实例（自动拉起需要设置 `OD_MCP_BOOTSTRAP_COMMAND`，显式地址把它关掉）。入口命令照抄 OD 安装器给出的参数，升级镜像后用同一条命令就能核对出差异。

### Change Stats

- **Files changed**：3（不含本记录）
- **Insertions**：49
- **Deletions**：7

| File | +Added | -Removed |
| --- | ---: | ---: |
| `mcp/host/bin/open-design-mcp` | 10 | 0 |
| `mcp/host/README.md` | 38 | 6 |
| `LINUX.md` | 1 | 1 |

### Files Modified

- `mcp/host/bin/open-design-mcp` — 新增 OpenDesign MCP 的宿主机入口，用 `docker exec -i` 把 stdio 接进 `od-open-design` 容器
- `mcp/host/README.md` — 标题与简介加入 OpenDesign，文件表新增一行，新增「OpenDesign」小节，三个 Agent 的配置片段和探测命令补上 `open-design`，工具数量说明更新
- `LINUX.md` — 「Agent 的 MCP」从两个 MCP 改为三个，并列出入口命令
