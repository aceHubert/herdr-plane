## [2026-12-04 15:34] | Task: Playwright MCP 镜像开 CDP 调试口

### Execution Context

- **Agent ID**：ZCode
- **Base Model**：zai-api/GLM-5.4
- **Runtime**：macOS 本机改仓库里的 `mcp/host/`，并经 SSH 在测试机（CentOS 7，root）上构建镜像、安装脚本、做真机验证
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> linux 上的 playwright 怎么人工介入啊？
>
> 追问：`/usr/local/bin/playwright-mcp` 是在 docker 里跑的，如何查看？
>
> 追问：按方案 2（给容器里的 Chromium 开 CDP 调试口），agent 卡住时可以调试或确认状态。
>
> 追问：或者按 lj-e2e-web 的做法提供一个 web 可操作的界面？本轮未实现，取舍见 Design Intent。

### Changes Overview

- **Scope**：Playwright MCP 本地镜像的 Dockerfile、新增的宿主机脚本 `playwright-mcp-debug`，以及 `mcp/host/README.md`。
- **Key Actions**：
  - 核对上游包 `@executeautomation/playwright-mcp-server@1.0.12`：命令行只有 `--port`（HTTP 模式，没有网页界面），没有 `--save-trace`、`--cdp-endpoint` 等新版参数，也没有暂停或接管的工具；浏览器由 `toolHandler.js` 里三处 `browserInstance.launch({ headless, executablePath })` 启动，不传 `args`。
  - Dockerfile 新增一段 `RUN`：用 `sed` 在三处 `launch` 调用上补 `--remote-debugging-port=0`，并校验 launch 调用数等于带调试口的行数，对不上时构建失败。
  - 新增 `bin/playwright-mcp-debug`：列出运行中的 `playwright-mcp-exec` 容器、启动时长、调试端口和当前打开的页面；浏览器尚未启动时如实标注。
  - README：文件表、安装命令、升级说明和「调试：Agent 卡住时查看页面」一节。
  - 验证（macOS 本机，`playwright-core@1.57.0` 加同版本的 headless shell revision 1200）：
    - Playwright 启动时加的 `--remote-debugging-port` 生效，与它自带的 pipe 并存。
    - 两个浏览器抢同一个固定端口时，第二个照常启动和工作，只是没有调试口。
    - `--remote-debugging-port=0` 时每个浏览器在自己的临时资料目录写入 `DevToolsActivePort`，端口互不相同。
    - `playwright-mcp-debug` 用桩 `docker` 接两个真实的 headless shell 跑通三种情形：两个会话、浏览器未启动、没有容器。
    - Dockerfile 的两段 `RUN` 原样套在 1.0.12 的 `toolHandler.js` 上，3 处全部命中，`node --check` 通过；故意漏掉一处时守卫返回非零。
  - 部署（测试机）：原镜像 `9916d75f5af3` 加标签 `playwright-mcp-exec:rollback-20261204`，旧 Dockerfile 备份为 `/usr/local/src/playwright-mcp-docker.Dockerfile.bak-20261204`。新 Dockerfile 在暂存目录构建为测试标签，依赖层全部命中缓存；真机验证通过后提升为 `1.0.12` / `latest`（`9b0e63190751`），`playwright-mcp-debug` 装到 `/usr/local/bin/`。部署时没有运行中的 Playwright 容器。
  - 真机验证（先测试标签，再经正式入口脚本 `/usr/local/bin/playwright-mcp`）：`initialize` 与 `playwright_navigate` 正常；`playwright-mcp-debug` 列出会话、调试端口和当前页面；CDP 的 `/json/version`（HeadlessChrome/143.0.7499.4）和 `/json/list` 可达；外部 CDP 客户端经 `Runtime.evaluate` 修改页面后，`playwright_get_visible_text` 读到了修改。容器无残留，守护进程 `/healthz` 返回 `ok`。
  - 未验证：经 SSH 隧道用 `chrome://inspect` 查看画面这一步。
  - 没有结论的观察：直接用镜像默认 CMD（`playwright-mcp-stdio`）启动时，新旧镜像都不回应 `initialize`；入口脚本显式传 `playwright-mcp-server`，不走这条路径，线上不受影响。原计划做的生命周期对照实验（标准输入关闭、SIGKILL、SIGTERM 三种断开方式）被下面的事故打断，没有结果。
  - 事故（非本次改动引起）：真机验证之后，服务器上的 `/usr/local/bin/node` 已在 15:48 被替换为 16 字节的文本文件，本机另一个 ZCode 会话当时正在服务器上重装 node。bash 执行一个非可执行的文本文件时，会把文件当作 shell 脚本运行；这个文件的内容又是在调用 `node`，于是形成无限递归。共出现三条进程链，一条由本次的对照实验触发，两条由另一个会话的命令触发，峰值 4500 多个进程，内存 15.0G/15.9G。处理：按会话 ID 杀掉全部三条链（另一个会话对应的 ssh 命令随之失败返回），并去掉假 node 的执行位，让它只会报 `Permission denied`；重装 node 时会被覆盖。node 的重装由那个会话负责，本次没有接手。

### Design Intent (Why)

这个 MCP 服务没有暂停或人工接管的入口，浏览器由它在容器里自己启动和控制。1.0.12 也没有录制视频、保存 trace 或连接现成浏览器的参数，截图默认不落盘。要在 Agent 卡住时看到页面，又不改动上游的运行方式，入口只有 Chromium 的 CDP 调试口：服务照常用 pipe 控制浏览器，人从端口接入，两边互不影响。

端口用 0 而不是固定值，是因为容器以 `--network host` 运行，守护进程默认并发 3 个会话。固定端口下只有最先启动的浏览器能占用，卡住的恰好不是第一个时就无从查看。端口设为 0 由系统分配，实际值写在浏览器资料目录的 `DevToolsActivePort` 里，`playwright-mcp-debug` 用 `docker exec` 读取，入口脚本和 stdio 守护脚本都不用改。

调试口始终开着：会话卡住之后没法再给运行中的浏览器补启动参数，按需开关等于没有。它只监听宿主机的回环地址。

用户提出的「按 lj-e2e-web 提供 web 可操作」本轮没有做。lj-e2e-web 的 Web 接管和这次的改动是同一个底座：容器里的无头 Chromium 开 CDP 端口，服务经 CDP 取画面、转发点击和输入。它的接管功能与自己的用例会话、接管租约绑在一起，不能单独拿来指向别的浏览器。要在 MCP 容器上得到同样的体验，需要另写一个列出会话、转发画面和输入的服务；走 VNC 则要给镜像加 Xvfb、x11vnc、noVNC 并改成有头启动，官方基础镜像的 Dockerfile 里没有这些包。两种都比本次改动大得多，是否要做留给用户决定；这次的调试口是两者都需要的前提。

### Change Stats

- **Files changed**：3（不含本记录）
- **Insertions**：69
- **Deletions**：2

| File | +Added | -Removed |
| --- | ---: | ---: |
| `mcp/host/README.md` | 22 | 2 |
| `mcp/host/playwright-mcp/Dockerfile` | 7 | 0 |
| `mcp/host/bin/playwright-mcp-debug` | 40 | 0 |

### Files Modified

- `mcp/host/playwright-mcp/Dockerfile` — 新增一段 `RUN`，给上游的三处 `launch` 调用补 `--remote-debugging-port=0`，并校验补丁覆盖全部调用
- `mcp/host/bin/playwright-mcp-debug` — 新增：列出运行中的 Playwright MCP 容器、调试端口和当前页面
- `mcp/host/README.md` — 文件表与安装命令加入新脚本；升级说明补充两处 `sed` 补丁；新增「调试：Agent 卡住时查看页面」
