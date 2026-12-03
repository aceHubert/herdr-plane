# Herdr 原生面板：plane-herdr 控制台

## 目标

- Herdr 窗口里有一个和 Web 控制台界面、逻辑完全相同的原生面板：顶栏（并发池、更新于、连接指示）、筛选标签、
  11 列的工单表格（含会话树 / 阶段、合并审核一节、附注、运行时长进度条）、分页条、页脚，以及日志弹窗、
  「报告/材料」弹窗、「复制 attach」、MR 链接。
- 与网页的差别只有两处：
  - 列表查询照旧走 HTTP 接口 `GET /api/status`（首屏、切筛选、翻页）；状态更新从 SSE 换成 WebSocket `GET /api/ws`，
    这样服务器部署走 https 时也能用（`wss`）；
  - 没有轮询兜底。
- 连不上时的处理：
  - server error（用 `<地址>/healthz` 探测，服务器连不上）：自动弹出连接设置框，让用户配置本机或远程的地址；
  - ws error（服务器正常，接口或推送连接出问题）：只在面板顶部显示错误信息；
  - 两种情况都带「重试」「修改地址」。
- 连接设置框里的「测试连接」请求 `<地址>/healthz`，显示已连接或失败原因；「保存」后立即用新地址重新查询，并在 Herdr 重启后保留。

## 范围

- 包含：
  - 守护进程新增 `GET /api/ws`（`src/web/status-ws.ts`，接入 `src/main.ts`），推送规则与 SSE 相同。
  - `src/mod/`：面板的 mod 源码（TypeScript）。同一个 mod 的几种副本：队列面板、日志 / 报告弹窗、连接设置框。
  - `scripts/install-herdr-mods.ts`（`bun run mods`）、`scripts/check-herdr-mod.ts`、`scripts/herdr-mod-types.ts`：
    编译安装与类型检查，类型检查已并入 `bun run check`。
  - `tests/herdr-mod.test.ts`、`tests/status-ws.test.ts`。
  - `.gitignore`：忽略 `herdr-app types` 生成的 `.d.ts`。
  - AGENTS.md、README（路由表与「Herdr 面板」小节、文件清单、常用命令）、变更历史。
- 不包含：
  - 轮询兜底、自动重连（连不上就报错，由用户点「重试」）。
  - 网页控制台本身的改动（它继续用 SSE 和自己的轮询降级）。
  - 守护进程接口的鉴权；retry / clean 等写操作。

## 背景

- 相关代码与文档：
  - `src/web/dashboard.html`：面板照它实现，各处一一对应：`renderStats` → `stats()`，`rowHtml` → `row()`，
    `sessionTreeCellHtml` / `renderTreeNode` / `renderNodeStatus` / `autoReviewSectionHtml` → `treeCell()` /
    `nodeRows()` / `nodeStatus()` / `autoReviewSection()`，`renderPager` → `pager()`，`renderFooter` → `footer()`，
    `openLog` / `refreshLog` / `openReports` → `viewer.ts` 与 `api.ts` 的 `logText` / `reportsText`，
    `copyAttachCmd` → `copyAttach()`，`reloadView` → `reloadView()`。
  - `src/web/dashboard.ts`：`statusSnapshot()` 定义了 `/api/status` 的 JSON；`sseHandler` 是 SSE 的推送规则。
  - `~/.config/herdr-app/` 下的 `AGENTS.md`、`herdr.d.ts`、`gpui-kit.d.ts`：Herdr 自带的 mod 指南与 API，是 API 的唯一依据。
  - 参照 mod：`ci-dash`（定时取数的面板）、`agents`（一个 mod 用 `openOverlay` 打开自身、靠 `props` 切换内容）、
    `machine-add`（带输入框的对话框）、`spaces` / `tabs`（`ScrollHandle` 的用法）。
- 已知约束（Herdr 0.1.18、gpui-shell 0.7.1，2026-12-03 调研与实测）：
  1. Herdr mod 不能使用 HTML、CSS 或 web view，网页无法嵌入，界面要用 gpui-kit 重写。运行时没有 DOM 和 `setTimeout`：
     异步放 `cx.spawn`，定时用 `cx.timer`。
  2. 实时窗口里 mod 的网络和 `exec` 不受限（herdr-app v0.1.18 `src/mods.rs` 的 `capabilities_at()`：
     `NetworkGrant::Unrestricted`）。
  3. mod 的 `fetch` 要等整个响应结束才返回，没有流：实测请求 `/api/events` 4 秒不返回，10 秒后报
     `error decoding response body`，所以读不了 SSE。
  4. `net` 模块的 TCP 连接可以读 SSE（实测能读到分块传输的快照帧），但它是明文连接，不支持 TLS，https 地址用不了。
  5. `websocket` 模块可用：`WebSocket.connect(url | wss://…)` 返回的连接用 `read()` / `write()` / `close()`；
     同一时刻只能挂一个 `read()`，没有读在等时最多积压 8 条消息，对端关闭时 `read()` 报 `WebSocket closed by peer`；
     实时窗口里握手失败时报 `WebSocket handshake failed: HTTP error: 404 Not Found`。
  6. 运行时的 `fetch` 对「连接被拒绝」和「主机名解析不了」报的是同一句话（`error sending request for url`）。
     `net` 模块对前者明确报 `Connection refused`，对后者不会报拒绝（实测它直接算连上）。所以判定要用 `fetch` 加 `net` 探测。
  7. `herdr-app check` 走 shell 自带的检查器：默认拒绝网络，并且渲染完立即 reload，异步结果送不回脚本。
     `checking()` 为真时必须跳过网络、定时器和弹窗；联网和交互只能在窗口里人工核对。
  8. Herdr 一发现 `mods/` 下的新目录就决定是否把它停靠进当前布局，读不到 `mod.json` 时按默认的「停靠到右侧」处理。
     新 mod 必须一次性出现，否则会被擅自加进用户的布局。手工放临时 mod 时要先在别处拼装完整再整体移入。
  9. `InputState.new(...)` 要在 `init` 或事件处理函数里调用；`ScrollHandle.new()` 同理，创建后用 `track_scroll` 挂到滚动容器上。
  10. Herdr 会给面板所在的窗格画自己的标题（内容是 mod 名）。面板里再画一次标题就是重复的。
  11. `shared(key)` / `setShared` 是所有 mod 都能读的持久化状态；同一个 mod 的模块代码只有一份，各副本共用，
      面板和弹窗之间可以用模块级变量传递最新快照。

## 设计

### 目录与安装

```
src/mod/
  mod.json                      标题、放置方式（不自动停靠）、命令面板入口、浮层的默认尺寸
  main.ts                       入口：按 props 分派成面板、日志 / 报告弹窗、连接设置框
  panel.ts                      队列面板：取数、推送连接、错误处理、与网页相同的界面
  viewer.ts                     弹窗：日志（每 5 秒按条件刷新、贴底）与「报告 / 材料」
  settings.ts                   连接设置框：地址输入、测试连接、保存、恢复默认地址
  api.ts                        地址规范化、带超时的 HTTP 请求、接口与推送的类型、测试连接的判定、计时与时间格式
  state.ts                      保存的地址（shared）与最新快照（模块级）
  ui.ts                         与网页相同的配色和小部件：标签、徽标、按钮、提示条
  tsconfig.json                 类型检查（bun run check）
  tsconfig.build.json           编译到 dist/herdr-mod
src/web/status-ws.ts            守护进程的 /api/ws 端点
scripts/herdr-mod-types.ts      生成并复制类型定义（herdr-app types）
scripts/check-herdr-mod.ts      面板的类型检查，由 bun run check 调用
scripts/install-herdr-mods.ts   bun run mods：编译，再安装到 ~/.config/herdr-app/mods/plane-herdr/
```

- 源码是 TypeScript，安装时编译成 JS；相对导入写 `.js` 后缀。
- 类型定义由本机的 Herdr 生成，不进仓库。没装 Herdr 时 `bun run check` 跳过类型检查，`bun run mods` 报错退出。
- 首次安装先在隐藏目录里拼装完整再整体改名（背景 8）；更新时逐个替换并备份旧文件。

### 取数与推送

- `reloadView()` 与网页相同：先 `GET /api/status?page=&pageSize=&status=`（`all` 不带 status），再连
  `ws(s)://…/api/ws` 加同样的查询串。首屏、切筛选（页码回到 1）、翻页、改地址、「重试」都走它。
- 页码和每页条数以返回的快照为准，与网页相同。
- 推送连接连上后守护进程先推一帧，之后每秒对账、内容变化才推（比较时去掉 `serverNow`，与 `sseHandler` 相同），每 15 秒发一帧 `: ping`。面板一直挂着 `read()`，
  40 秒没收到任何帧就当连接已死，主动断开并按 `failed()` 报告。
- 没有轮询，也不自动重连。

### 连不上时

`failed()` 先探测 `<地址>/healthz`（3 秒超时）：

| 探测结果 | 分类 | 面板的表现 |
| --- | --- | --- |
| 不是 `ok`（连接被拒绝、超时、主机名解析不了、返回异常） | server error | 顶部红色提示条「连不上 <地址>：<原因>」，自动弹出连接设置框（一次失败只弹一次） |
| 是 `ok` | ws error | 顶部红色提示条「状态推送失败：<接口或推送连接的错误信息>」，不弹窗 |

- 接口和推送同时失败只探测一次。右上角的连接指示在两种情况下都显示「离线」。
- 「测试连接」的判定（背景 6）：`fetch` 超过 3 秒算超时；`fetch` 很快失败时再用 `net` 连一次 TCP，
  明确报拒绝才算连接被拒绝；主机名（不是 IP）没报拒绝算解析不了；IP 地址没报拒绝则原样报告 `fetch` 的错误。

### 界面

- 配色、字号、圆角照搬网页，不跟 Herdr 主题走。
- 顶栏：并发池、`更新于 N 秒前`、连接指示（连接中 / 实时 / 离线）、「设置」；以浮层打开时左上角显示「◈ plane-herdr 控制台」、右上角多一个「关闭」。
  在标签页或布局块里不在面板内重复画标题（背景 10）。
- 主体是一个整页纵向滚动区：筛选标签、表格、分页条、页脚。表格最窄 1180 像素（与网页一致），外层表格容器独立横向滚动。
  原生滚动区没有吸顶，表头跟着内容一起滚。
- 每秒重绘一次，刷新运行时长、相对时间、空闲保留倒计时、「更新于 N 秒前」、守护进程已运行时长。

### 打开方式

- 命令面板里的「plane-herdr 控制台」（`mod.json` 的 `palette`，执行 `mod.open`）：以 1240×780 的浮层窗口打开，
  再执行一次或点「关闭」收起。
- 标签页：`herdr-app do tab.new '{"name":"plane-herdr","mod":"plane-herdr"}'`。
- 固定在个人布局里：`{ "type": "block", "content": { "mod": "plane-herdr" } }`，可带
  `"props": { "status": "all", "page": 1, "pageSize": 50 }` 预设初始视图（对应网页的地址栏参数）。

## 风险

- 守护进程在 2026-12-03 15:40 已带上 `/api/ws`。别的环境如果部署的是旧版守护进程，面板仍能用：列表照常显示，顶部提示推送连接 404，右上角「离线」。
- 没有自动重连：守护进程重启后推送连接断开，面板显示「连接已断开」，要点「重试」。
- Herdr mod API 随版本变化，`herdr-app update` 后面板可能失效。类型定义由本机的 Herdr 生成，API 变化会直接体现为编译错误。
  回滚：删除 `~/.config/herdr-app/mods/plane-herdr`，并从布局里移除对应块。
- `herdr-app check` 验证不了联网和交互；需要在窗口里点击的行为见「验证方式」。
- https 地址依赖反向代理转发 `Upgrade` / `Connection` 头。
- 远程地址暴露：API 无鉴权，只用内网或 tailnet 地址。

## 里程碑

1. 骨架与安装通路（已完成）。
2. 守护进程 `/api/ws` 端点（已完成，已部署）。
3. 取数与推送、错误规则、连接设置框（已完成）。
4. 界面照网页重做、弹窗、命令面板入口与快捷键（已完成）。
5. 窗口内人工验收与细节打磨（已完成）：通过 `TPR-20`（`#16` / MR `!39`）真实全链路验收，修复日志/报告弹窗缺少滚动条与表格裁边问题；仅保留外部部署场景（`https / wss` 反代与远程守护进程地址）记入技术债清单。

## 验证方式

- 命令：
  - `bun run check`、`bun run test`：全部通过（含面板的类型检查）。
  - 仓库根目录的 `tsc --noEmit -p tsconfig.json`：0 错误（覆盖 `src`、`bin`、`scripts`、`tests`）。
  - `herdr-app check dist/herdr-mod`：`check passed`。
- 行为检查（「已验证」指 2026-12-03 在 Herdr 0.1.18 的窗口里用本机地址实际跑过）：

| 场景 | 预期 | 状态 |
| --- | --- | --- |
| 列表查询 | 打开面板后用 `GET /api/status` 取到列表 | 已验证（对着线上守护进程） |
| 与网页一致 | 同样的筛选和页码下，行、分页条、页脚与网页相同 | 已验证（「全部、每页 3 条」与网页截图逐项比对） |
| 会话树等复杂行 | 子终端、状态标签、阶段、合并审核、附注、进度条按网页的方式显示 | 已验证（对着本机测试服务的样例数据） |
| 状态推送 | 连上 `/api/ws` 后随推送更新，右上角「实时」 | 已验证（对着本机测试服务，以及部署后的线上守护进程） |
| 线上 `/api/ws` | 连上先推一帧；内容变化才再推；15 秒心跳 | 已验证（部署后用 WebSocket 客户端实测：17 秒内 3 个数据帧加 1 个心跳） |
| 部署后网页控制台 | SSE、列表接口、页面都正常 | 已验证 |
| 服务器正常、没有 `/api/ws` | 顶部提示 `WebSocket handshake failed: HTTP error: 404 Not Found`，不弹窗 | 已验证（线上守护进程目前就是这样） |
| 服务器断开推送 | 顶部提示「连接已断开」 | 已验证（对着本机测试服务） |
| 服务器连不上 | 顶部提示原因，自动弹出连接设置框 | 已验证 |
| 测试连接 | 「已连接」与「连接被拒绝」两种结果 | 已验证 |
| 保存地址 | 保存后面板用新地址重新查询 | 已验证 |
| 命令面板与快捷键入口 | 命令面板或 `Cmd+Shift+T` 以悬浮窗口打开/收起（含浮层左上角标题与 `✕` 关闭按钮） | 已验证（窗口内实测） |
| 日志 / 报告弹窗的渲染与滚动 | 能构建出正文、标题和按钮，支持纵向滚动与常驻滚动条 | 已验证（窗口内实测 `TPR-20`） |
| 守护进程重启后 | 面板报「连接已断开」，点「重试」恢复 | 已验证（用户确认） |
| https / wss | 经反向代理的 https 地址能查询和推送 | 延后（记入技术债清单） |
| 远程守护进程 | 填另一台机器的地址后正常显示 | 延后（按要求本轮只测本机，记入技术债清单） |
| 窗口隐藏 | 隐藏 Herdr 窗口时暂停每秒重绘，恢复后继续 | 已验证（用户确认） |
| 需要点击的操作 | 切换筛选、翻页、点 MR 号、点「日志」「复制 attach」「报告/材料」、弹窗的刷新与 `✕` 关闭、「恢复默认地址」 | 已验证（窗口内实测 `TPR-20`） |
| 日志弹窗的自动刷新 | 工单处理中每 5 秒刷新并贴到底部 | 已验证（窗口内实测 `TPR-20`） |

## 进度记录

- [x] 2026-12-03：完成可行性调研并创建计划。
- [x] 2026-12-03：第一版（JavaScript，轮询取数，窄栏界面）实现并在窗口里验证。
- [x] 2026-12-03：按用户要求改成 TypeScript，安装时编译；类型检查并入 `bun run check`。
- [x] 2026-12-03：修复安装脚本首次安装的竞态；实施中误入个人布局的两个临时 mod 已删除，布局文件已复原。
- [x] 2026-12-03：改为只用 WebSocket；按用户要求补上 server error / ws error 的区分。
- [x] 2026-12-03：实测 SSE（`fetch` 不支持流式，`net` 模块可以读）；用户决定用 WebSocket（服务器部署可能走 https）。
- [x] 2026-12-03：定稿：列表走 HTTP 接口，状态更新走 WebSocket；界面和其余逻辑照网页重做；去掉重复的标题；加命令面板入口。
- [x] 2026-12-03 15:40：用户确认后重新部署守护进程。部署包在隔离的工作树里构建，只含已提交的代码加 `/api/ws`，与线上包逐行比对过；旧包备份在 `~/bin/herdr_mac_daemon.js.bak.20261203153834`。重启了两次，第二次修正了「只有时钟变化时不推送」。
- [x] 2026-12-03 17:08：完成窗口内人工验收（通过测试工单 `TPR-20` / `#16` / MR `!39` 走完 `working → mr_open → auto_review → merged` 全链路），期间修复表格 1180px 宽度与独立横向滚动、浮层左上角标题、关闭按钮 `✕`、`src/mod/keys.json` 快捷键 toggle 及日志/报告弹窗缺失纵向滚动条问题，计划移至 `completed/`。

## 决策记录

- 2026-12-03：做成 Herdr 原生 mod，不嵌入网页。mod 不能用 HTML 和 web view，界面用 gpui-kit 重写，数据复用现有的 `/api/*`。
- 2026-12-03：源码用 TypeScript，安装时编译成 JS（用户提出）。JavaScript 版的类型检查只能在仓库外临时跑，
  而那一次就查出 3 个真实的类型错误；改成 TypeScript 后类型检查进了 `bun run check`。类型定义由本机 Herdr 生成、不进仓库。
- 2026-12-03：面板、弹窗、连接设置框做成一个 mod，靠 `props` 分派（参照自带的 `agents` mod）。
- 2026-12-03：新 mod 一次性出现（背景 8）。
- 2026-12-03：状态更新用 WebSocket，不用轮询（用户决定）。第一版曾用每 3 秒轮询 `/api/status`，那是我的建议，用户没有确认过。
- 2026-12-03：不做轮询兜底，也不自动重连，连不上直接报错（用户决定）。
- 2026-12-03：列表查询继续走 HTTP 接口 `/api/status`，只有状态更新从 SSE 换成 WebSocket（用户决定）。
- 2026-12-03：连不上时分 server error 和 ws error：前者弹出连接设置框，后者只显示错误信息（用户决定）。
  「是不是服务器连不上」用 `/healthz` 探测来分。
- 2026-12-03：先实测了 SSE 是否可用：`fetch` 不支持流式；`net` 模块能读，但不支持 TLS。因为服务器部署可能走 https，
  用户决定用 WebSocket（`websocket` 模块支持 `wss`）。
- 2026-12-03：界面和其余逻辑照网页控制台一一对应，只保留上面两处差别（用户决定）。为此去掉了第一版自己加的
  「进入会话」按钮，补上了网页有的日志弹窗、报告弹窗、复制 attach、分页和完整的会话树。
- 2026-12-03：面板里不重复画标题（用户提出）。Herdr 已经给窗格画了标题。
- 2026-12-03：「测试连接」的判定用「`fetch` + `net` 探测」（背景 6）。
- 2026-12-03：地址存在 `shared` 而不是 `localStorage`；最新快照用模块级变量在面板和弹窗之间共享。
- 2026-12-03：窗口内验证只用本机地址（用户要求）。
