## [2026-12-01 21:23] | Task: 移除 webhook 隧道方案及网络拓扑描述

### 执行上下文

- **Agent**：ZCode
- **模型**：zai-api/GLM-5.4
- **运行环境**：macOS、Bun 1.4.5
- **Git 作者**：hubert <hubert@lejian.com>
- **分支**：`main`

### 用户诉求

> 早期的隧道方案是因为本机不在公网才加的，与本项目无关；网络可达性属于部署环境的问题。把隧道的描述全部去掉。

### 变更摘要

- 删除 `launchd/com.herdr.plane-tunnel.plist.disabled`（Mac 侧 SSH 反向隧道）和只为它服务的 `server-deploy/nginx-plane-webhook.conf`（服务器侧 nginx 桥接），`launchd/` 目录随之移除；`AGENTS.md` 去掉对 `launchd/` 的说明。
- `server-deploy/docker-compose.yml` 删除注释仍在描述隧道、且会被镜像内置空值覆盖的 `WEBHOOK_ALLOWED_IPS: "127.0.0.1/32"`。
- `server-deploy/plane-override.env.example` 改为通用说明：daemon 地址是私网 IP 时才按 IP 放行，默认留空。
- README：流转图、路由表、文件清单、安装第 4 步、Plane/GitLab 后台配置和 `PORT` 说明统一写成「Plane/GitLab 的服务器需能访问 `<daemon 入口>`（`HOST:PORT`）」，不再出现 SSH 隧道、Funnel、tailnet 地址或中继转发；控制台的访问方式与安全上下文说明改为通用措辞；前置条件去掉 tailscale。
- `.env.example`、`install.sh` 的收尾提示、`src/main.ts` 头注释同步去掉隧道与 Funnel 的描述。
- 验证：`bun run check` 两个入口打包通过；`bun run test` 112 项通过。
- 发现 `tests/mr-notify.test.ts` 单跑即会改写受版本控制的 `artifacts/binding-1/*.json`（仅 `updated_at` 时间戳），已记入技术债清单，本次未改，测试后已还原这两个文件。

### 设计意图

daemon 只需要声明自己监听 `HOST:PORT` 并提供 `/webhooks/*` 接口；Plane 与 GitLab 能否访问到这个地址取决于部署环境，不属于项目本身。把具体拓扑写进文档会随环境变化而过时，这次要删的 SSH 桥接方案就是早已停用的遗留。被删的两个文件均未参与构建与安装，`tests/`、`src/`、`scripts/` 中没有任何引用。

### 变更统计

- **文件数**：10
- **新增行数**：31
- **删除行数**：83

| 文件 | 新增 | 删除 |
| --- | ---: | ---: |
| `.env.example` | 2 | 2 |
| `AGENTS.md` | 1 | 1 |
| `README.md` | 20 | 22 |
| `docs/exec-plans/tech-debt-tracker.md` | 1 | 0 |
| `install.sh` | 2 | 2 |
| `launchd/com.herdr.plane-tunnel.plist.disabled` | 0 | 32 |
| `server-deploy/docker-compose.yml` | 0 | 2 |
| `server-deploy/nginx-plane-webhook.conf` | 0 | 19 |
| `server-deploy/plane-override.env.example` | 4 | 2 |
| `src/main.ts` | 1 | 1 |

### 修改文件

- `launchd/com.herdr.plane-tunnel.plist.disabled`、`server-deploy/nginx-plane-webhook.conf` — 删除停用的 SSH 桥接方案。
- `README.md`、`.env.example`、`install.sh`、`src/main.ts`、`AGENTS.md` — webhook 入口改为只描述 daemon 的监听地址，去掉隧道、Funnel 与网络拓扑描述。
- `server-deploy/docker-compose.yml`、`server-deploy/plane-override.env.example` — Plane 侧 SSRF 白名单改为通用说明。
- `docs/exec-plans/tech-debt-tracker.md` — 记录测试改写受版本控制 artifacts 的问题。
