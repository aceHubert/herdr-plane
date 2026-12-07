# 任务记录上的浏览器查看：把 Agent 的 Playwright 浏览器绑到工单

## 目标

- Web 控制台的工单记录上，某个 hc 终端一旦在执行中打开了 Playwright，这个终端的节点就出现「浏览器」入口；没有打开时不显示。
- 点开后是一个独立的画面页 `/browser/<binding>?terminal=<address>`：
  - 能看到这个浏览器当前打开的标签页（标题、地址），并切换标签页；
  - 能看到实时画面；
  - 点「接手操作」后可以在画面上点击、滚动、输入文字，操作结果就是 Agent 下一步看到的状态；点「结束接手」后回到仅查看。
- 入口脚本 `playwright-mcp` 在 hc 终端之外被调用时（手工探测、别的工具），容器不打标签，不出现在任何工单上，`playwright-mcp-debug` 照常能看到。
- 功能由 `BROWSER_VIEW_ENABLED=1` 开启，默认关闭；关闭时控制台、接口与现在完全一样。

## 范围

- 包含：
  - `mcp/host/bin/playwright-mcp`：给容器打标签 `herdr.terminal=<HC_TERMINAL_ID>`。
  - 守护进程新增 `src/browser_view.ts`：容器发现、调试端口、标签页列表、CDP 调用、接手租约。
  - 守护进程新增页面 `src/web/browser.html` 与路由（`/browser/:id`、`/api/browser/:id*`），`src/main.ts` 挂载。
  - `src/web/dashboard.ts` 的状态快照给每条工单带上 `browser_terminals`；`src/web/dashboard.html` 在会话树节点上加「浏览器」按钮。
  - `src/config.ts` 的开关；`tests/browser-view.test.ts`、`tests/dashboard.test.ts` 的补充用例。
  - 文档：README（路由表、控制台小节、环境变量）、LINUX.md（启用步骤与安全说明）、`mcp/host/README.md`（标签说明）、AGENTS.md（项目结构里补一行）、变更历史。
- 不包含：
  - 与 herdr-core 联动的暂停 / 继续。Agent 不会自动停下，接手前仍需人工让 Agent 停下。
  - Herdr 原生面板（`src/mod/`）里的入口。
  - 连续视频流（`Page.startScreencast` 加 WebSocket）。第一版用截图轮询。
  - 接口鉴权。守护进程仍只监听回环地址，经 SSH 隧道访问。
  - 在页面里执行任意 JS、改视口尺寸、改 User-Agent。

## 背景

- 相关文档与代码：
  - 已部署的基础：镜像 `playwright-mcp-exec:1.0.12` 里的 Chromium 以 `--remote-debugging-port=0` 启动，实际端口写在浏览器资料目录的 `DevToolsActivePort`；`playwright-mcp-debug` 用 `docker exec` 读取（`mcp/host/bin/playwright-mcp-debug`）。
  - `src/db.ts`：`work_bindings` 即控制台里的任务记录，`hc_session` 是主会话终端名。
  - `src/web/dashboard.ts` 的 `statusSnapshot`：每条工单带 `session_tree`、`auto_review_tree`，节点有 `address`。
  - `src/web/dashboard.html` 的 `renderTreeNode`：节点上已有「日志」「复制 attach」按钮，「浏览器」按钮放在同一处。
  - `src/hc.ts`：`buildSessionTree`、`flattenSessionTree`。
- 已核实的事实：
  - herdr-core 给每个终端设置环境变量 `HC_TERMINAL_ID`（终端地址，如 `t15`），终端里起的进程会继承；验收流程已经在用它（`templates/herdr/plane-worker.md`、`src/orchestrator.ts:255`）。
  - `hc ls --json` 的终端字段有 `address`、`cwd`、`state`，有父终端时带 `parent`；没有 PID。
  - 主会话的工作目录是 `repo_dir`（同一仓库的多张工单共用），验收子会话在 `worktree_path`。所以不能靠目录把容器对应到工单。
  - 守护进程在服务器上以 root 运行（systemd），能执行 `docker`；HTTP 默认监听 `127.0.0.1:8901`（`src/config.ts`）。
- 已知约束：
  - `docker ps`、`docker exec` 是同步子进程（`src/sh.ts` 的 `Bun.spawnSync`），会阻塞事件循环，只能按需调用并缓存。
  - 入口脚本在服务器上是 `/usr/local/bin/playwright-mcp`，改动后要重新 `install`。已在运行的容器没有标签，对应工单不显示入口，属可接受的过渡状态。
  - macOS 上没有 `/proc`，守护进程开发机也可能没有 Docker，发现功能要能在这种环境下静默停用。

## 风险

- **人与 Agent 同时操作同一个页面。** 接手期间 Agent 若继续调用工具，两边互相覆盖。缓解：默认仅查看，输入必须显式点「接手」；接手带空闲 5 分钟自动到期的租约，同一浏览器同一时间只有一个人能输入；页面顶部常驻提示「Agent 不会自动暂停」。回滚：关闭开关。
- **接口能操作 Agent 的浏览器。** 控制台原本只读，现在多出写接口。缓解：开关默认关闭；README 写明只有在控制台不对外暴露或前置代理有鉴权时才开启；每个请求都校验标签页属于该工单对应的容器。
- **阻塞事件循环。** 快照每秒对账一次，不能每次都调 `docker`。缓解：容器列表缓存 5 秒、单次调用限时 3 秒；调试端口与标签页只在打开画面页时查询并缓存 2 秒；Docker 不可用时整体停用并每 30 秒重试一次。
- **入口脚本的环境探测失败。** 若 Agent CLI 没有把 `HC_TERMINAL_ID` 传给 MCP 子进程，入口脚本沿 `/proc` 父进程链向上找；仍找不到就不打标签，功能对该会话不生效，不影响 MCP 本身。
- **截图轮询的开销。** 每个查看者每 500 毫秒一次 `Page.captureScreenshot`，浏览器进程约多占一个核的几个百分点。缓解：画面页不可见时停止轮询；同一浏览器最多两个查看者。
- **依赖镜像内的目录名。** 端口查找依赖 Playwright 1.57 的临时资料目录前缀 `playwright_chromiumdev_profile-`。升级 MCP 包时同步修改，已在 `mcp/host/README.md` 的升级说明里。

## 里程碑

1. **前置核实**：入口脚本加标签并安装到服务器后，用一个真实会话打开 Playwright，确认 `docker ps --filter label=herdr.terminal` 能列出该容器，标签值等于会话树里对应节点的 `address`。验收：主会话与验收子会话各核对一次。
2. **发现与入口（只读）**：
   - `src/browser_view.ts` 的容器发现、端口与标签页查询，带缓存与依赖注入；
   - `statusSnapshot` 输出 `browser_terminals`（工单下有浏览器的终端地址列表）；
   - `dashboard.html` 会话树节点上的「浏览器」按钮；
   - `/browser/:id` 第一版：容器、端口、标签页列表，以及 `ssh -L` 加 `chrome://inspect` 的查看说明。
   - 验收：单测覆盖标签解析、终端到工单的归属、关闭开关时字段为空；服务器上对应工单出现按钮，`GET /api/browser/<id>` 返回容器、端口与标签页。
3. **实时画面**：画面页按 500 毫秒轮询截图，支持切换标签页，页面不可见时停止。验收：经 SSH 隧道打开画面页，看到 Agent 导航后的页面；切换标签页后画面随之变化；`top` 中浏览器进程的 CPU 占用可接受。
4. **接手操作**：租约、鼠标（点击、拖动、滚动）、键盘、文本输入（走 `Input.insertText`，支持中文输入法）。验收：在画面页点击一个测试页的链接，`playwright-mcp-debug` 显示地址已变；未点「接手」时输入接口返回拒绝。
5. **文档与部署**：README、LINUX.md、`mcp/host/README.md`、AGENTS.md、变更历史；服务器安装新的入口脚本与守护进程，开启开关。验收：按 LINUX.md 的步骤在一台干净的环境里走通。

## 验证方式

- 命令：
  - `bun run check`：守护进程与 CLI 打包通过，面板类型检查通过。
  - `bun run test`：全部通过，新增 `tests/browser-view.test.ts`。
  - 服务器上 `curl -fsS http://127.0.0.1:8901/healthz` 返回 `ok`。
- 行为检查：
  - 开关关闭：`GET /api/status` 的工单对象没有 `browser_terminals` 或为空数组；`GET /browser/1` 返回 404。
  - 开关开启、无会话使用浏览器：工单无「浏览器」按钮。
  - 会话打开浏览器后 5 秒内：对应终端节点出现按钮；会话结束、容器退出后按钮消失。
  - 用 `mcp-probe.mjs` 直接调用入口脚本（不在 hc 终端里）：容器无标签，任何工单都不出现入口。

## 进度记录

- [ ] 2026-12-04：计划写完，等待确认后开始里程碑 1。

## 决策记录

- 2026-12-04：**用工单对应的 hc 终端做映射键，由入口脚本把 `HC_TERMINAL_ID` 写成容器标签。** 备选是守护进程扫描 `/proc` 或按工作目录匹配：`hc` 不提供终端的 PID，主会话目录又是同仓库共用，两者都不能唯一对应工单。标签方案多改一个入口脚本，换来确定的归属，并且 `docker ps --filter label=` 一次调用就能拿到全部。
- 2026-12-04：**第一版用截图轮询，不做连续视频流。** 目的是「卡住时看状态、偶尔点几下」，两帧每秒足够；轮询只需要现有的同步与 HTTP 手段，WebSocket 中继、帧确认和背压留到确有需要时再加。
- 2026-12-04：**画面页做成独立页面而不是控制台弹窗。** 弹窗宽度有限且与日志、报告弹窗的状态机纠缠；独立页在新标签页打开，可用整屏，生命周期独立。
- 2026-12-04：**开关默认关闭。** 守护进程本身没有鉴权，新增的写接口只有在回环访问或前置鉴权的前提下才安全。
- 2026-12-04：**接手操作纳入第一版，但必须显式开启并带租约。** 用户要的是「web 可操作」，仅查看不满足；租约避免两个人同时输入，也让误操作有明确的起止。
