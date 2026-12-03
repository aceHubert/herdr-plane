## [2026-12-03 20:04] | Task: 同步测试机 Plane 部署配置

### Execution Context

- **Agent ID**：Kiro CLI
- **Base Model**：claude-opus-5.5
- **Runtime**：macOS 本机；Plane 与 plane-herdr 同在 `lejian_test_server`（CentOS 7，Docker 26.1.4）
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 在测试机上接通 `lejian_test_server` workspace（Webhook、API Token、标签、Test PR 项目），修复创建项目时「Failed to upload cover image」，并把服务器上的配置同步回仓库。

### Changes Overview

- **Scope**：`server-deploy/` 部署文件与 README 的 Plane 后台配置说明。
- **Key Actions**：
  - `docker-compose.yml`：`plane-aio` 增加 `extra_hosts: host.docker.internal:host-gateway`，并只读挂载 `Caddyfile`。
  - 新增 `Caddyfile`：在镜像自带配置上增加 `/plane-app`、`/plane-app/*` 转发到 `rustfs:9000`。
  - `plane-override.env.example`：增加 `WEBHOOK_ALLOWED_HOSTS=host.docker.internal` 与 `USE_MINIO=1`，说明各自解决的问题。
  - `nginx-plane.conf`：`Host $host` 改为 `Host $http_host`，保留端口。
  - README「四、Plane 后台配置」：社区版只能在页面建个人 Token，workspace 机器人 Token 需在 Django shell 创建且不能跨 workspace；同机部署时 Webhook 用 `host.docker.internal`；重启命令改为 `bun run start`。
  - 测试机验证：Plane 的 Webhook 校验接受 `http://host.docker.internal:8901/...`；预签名上传经 Nginx → Caddy → rustfs 返回 204，读取返回 200，测试对象已删除。

### Design Intent (Why)

Plane 拒绝与自身访问地址同主机的 Webhook，同机部署只能换一个受信任的主机名，`host.docker.internal` 还不依赖宿主机内网 IP。上传失败是因为 `USE_MINIO=0` 时预签名地址指向浏览器解析不了的 `rustfs:9000`；改为经 Plane 自己的入口转发，对外只有一个端口，也不用给存储桶配 CORS。签名包含 Host，所以宿主 Nginx 必须保留 `:8900`。

### Change Stats

- **Files changed**：5
- **Insertions**：83
- **Deletions**：10

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md`（本任务部分） | 8 | 4 |
| `server-deploy/Caddyfile` | 53 | 0 |
| `server-deploy/docker-compose.yml` | 5 | 0 |
| `server-deploy/nginx-plane.conf` | 1 | 1 |
| `server-deploy/plane-override.env.example` | 16 | 5 |

### Files Modified

- `server-deploy/Caddyfile` — Plane 容器内 Caddy 配置，增加存储桶转发
- `server-deploy/docker-compose.yml` — `extra_hosts` 与 Caddyfile 挂载
- `server-deploy/plane-override.env.example` — Webhook 主机名白名单与 `USE_MINIO`
- `server-deploy/nginx-plane.conf` — 转发时保留 Host 端口
- `README.md` — Plane API Token 与同机 Webhook 说明
