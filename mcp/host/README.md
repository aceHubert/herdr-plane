# 宿主机上的 Agent MCP：Plane 与 Playwright

把 MCP Router 项目里的 `plane`、`playwright` 两个 MCP 搬到 Linux 宿主机，供守护进程拉起的 Agent（Codex、Claude Code、OpenCode）使用。两个 MCP 都以宿主机命令的形式提供（stdio），各 Agent 的配置只引用命令，不保存密钥。

## 文件

| 文件 | 安装到 | 作用 |
|---|---|---|
| `bin/plane-mcp` | `/usr/local/bin/plane-mcp` | 加载 `/etc/plane-mcp.env` 后执行 `plane-mcp-server stdio` |
| `bin/playwright-mcp` | `/usr/local/bin/playwright-mcp` | 用 `docker run -i --rm` 启动本地镜像，把 stdio 接进容器 |
| `playwright-mcp/Dockerfile`、`playwright-mcp/playwright-mcp-stdio` | `/usr/local/src/playwright-mcp-docker/` | 构建本地镜像 `playwright-mcp-exec:<版本>` |
| `plane-mcp.env.example` | `/etc/plane-mcp.env`（权限 600） | Plane 的密钥、workspace、地址 |
| `mcp-probe.mjs` | 任意位置 | 探测 stdio MCP：列出工具，可再调用一次 |

## Plane

`plane-mcp-server` 要求 Python ≥ 3.11，用 `uv` 装成宿主命令。`uv` 托管的 Python 默认从 GitHub 下载，不通时用 `UV_PYTHON_INSTALL_MIRROR`：

```bash
pip3 install uv
export UV_PYTHON_INSTALL_MIRROR=https://registry.npmmirror.com/-/binary/python-build-standalone \
       UV_PYTHON_INSTALL_DIR=/usr/local/share/uv/python \
       UV_TOOL_DIR=/usr/local/share/uv/tools UV_TOOL_BIN_DIR=/usr/local/bin
uv python install 3.12
uv tool install --python "$(uv python find 3.12)" plane-mcp-server==0.3.7
install -m 755 bin/plane-mcp /usr/local/bin/plane-mcp
# 按 plane-mcp.env.example 写 /etc/plane-mcp.env，权限 600
```

`PLANE_WORKSPACE_SLUG` 要与守护进程处理的 workspace 一致。不同 workspace 可能有编号前缀相同的工单（例如都有 `TPR-1`），指错了 Agent 会查到、改到别的 workspace 的工单。

## Playwright

`@executeautomation/playwright-mcp-server` 依赖的 Chromium 要求比 CentOS 7（glibc 2.17）更新的 glibc，只能放在容器里。基础镜像自带与包内 Playwright 版本一致的浏览器：

```bash
mkdir -p /usr/local/src/playwright-mcp-docker && cp playwright-mcp/* /usr/local/src/playwright-mcp-docker/
docker build -t playwright-mcp-exec:1.0.12 -t playwright-mcp-exec:latest /usr/local/src/playwright-mcp-docker
# 输出目录：宿主与容器同路径挂载，属主为镜像内用户 pwuser 的 uid:gid
mkdir -p /srv/playwright-mcp && chown 1001:1001 /srv/playwright-mcp && chmod 755 /srv/playwright-mcp
install -m 755 bin/playwright-mcp /usr/local/bin/playwright-mcp
```

镜像和入口脚本处理了三件上游不管的事：

- **默认无界面**。上游默认以有界面模式启动浏览器，且把启动失败一律当成「浏览器没装」去联网下载，在容器里会卡住。镜像里把默认值改成无界面，调用方仍可显式传 `headless`。
- **客户端断开即退出**。上游服务在标准输入关闭后不会自行退出，浏览器一直开着，`--rm` 也就不生效。守护脚本 `playwright-mcp-stdio` 在读到 EOF 后结束服务，否则每次 `hc kill` 会话都会留下一个 Chromium 容器。
- **文件落在宿主**。截图、PDF、日志默认写在容器内用户的 `~/Downloads`。入口脚本把容器的 `HOME` 设为 `/srv/playwright-mcp` 并挂载到宿主同路径，工具报出的路径在宿主上原样可用。

升级 MCP 包时同步基础镜像的标签，保持与包依赖的 `playwright`、`@playwright/browser-*` 版本一致。

## 接到 Agent

| Agent | 配置位置 |
|---|---|
| Codex | `~/.codex/config.toml` |
| Claude Code | `~/.claude.json` 的 `mcpServers` |
| OpenCode v2 | `~/.config/opencode/opencode.jsonc` 的 `mcp.servers` |

Codex：

```toml
[mcp_servers.plane]
command = "/usr/local/bin/plane-mcp"
args = ["stdio"]
startup_timeout_sec = 60.0
tool_timeout_sec = 120.0

[mcp_servers.playwright]
command = "/usr/local/bin/playwright-mcp"
args = []
startup_timeout_sec = 90.0
tool_timeout_sec = 180.0
```

Claude Code（`~/.claude.json` 顶层）：

```json
{
  "mcpServers": {
    "plane": { "type": "stdio", "command": "/usr/local/bin/plane-mcp", "args": ["stdio"] },
    "playwright": { "type": "stdio", "command": "/usr/local/bin/playwright-mcp", "args": [] }
  }
}
```

OpenCode v2（`~/.config/opencode/opencode.jsonc`）：

```jsonc
{
  "mcp": {
    "servers": {
      "plane": { "type": "local", "command": ["/usr/local/bin/plane-mcp", "stdio"] },
      "playwright": { "type": "local", "command": ["/usr/local/bin/playwright-mcp"] }
    }
  }
}
```

改完配置后核对：`codex mcp list`、`claude mcp list`，OpenCode 的界面底部会显示 `2 MCP`。也可以直接探测两个入口命令：

```bash
node mcp-probe.mjs --call project '{"action":"list"}' -- /usr/local/bin/plane-mcp stdio
node mcp-probe.mjs --call playwright_navigate '{"url":"http://127.0.0.1:8901/healthz"}' -- /usr/local/bin/playwright-mcp
```

## 注意

- 两个 MCP 各带 33 个工具，每个 Agent 会话都会加载，占用上下文。
- Codex 启动时要等 MCP 就绪，此时直接 `hc send` 可能返回 `still starting`；用模板启动时 hc 会等就绪再发首条任务。
- Playwright 容器使用 `--network host`，浏览器能访问宿主机能访问的地址。
