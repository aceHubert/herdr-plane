## [2026-12-03 13:55] | Task: Herdr 原生面板（与 Web 控制台一致，状态更新走 WebSocket）

### Execution Context

- **Agent ID**：ZCode
- **Base Model**：GLM-5.4
- **Runtime**：macOS（darwin 25.6.0 arm64）、Bun 1.4.5、Herdr 0.1.18（gpui-shell 0.7.1）
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 把 Web 控制台做成 Herdr 的原生面板：界面和其余逻辑与网页保持一致，只是 HTML 变成本地 UI。列表查询继续走接口，状态更新从 SSE 换成 WebSocket（服务器部署可能走 https）。不要轮询兜底，连不上直接报错：server error 弹出配置框让用户配置本机或远程的地址，ws error 只显示错误信息；配置框里要有调用 healthz 的「测试连接」按钮。任务文档写在 `docs/` 下，代码写在 `src/mod/` 下（文件平铺，安装时新建目标目录整体复制）；用 TypeScript 写、安装时编译成 JS；标题不要重复；窗口内测试只用本机地址。

### Changes Overview

- **Scope**：新增 Herdr 面板 `src/mod/`（不进守护进程 bundle）、守护进程的 WebSocket 推送端点 `GET /api/ws`、编译安装与类型检查脚本、单元测试；Web 控制台和其余守护进程代码没有改动。
- **Key Actions**：
  - 守护进程：`src/web/status-ws.ts` 新增 `/api/ws`，推送规则与 SSE 相同（连上先推一帧，之后每秒对账、内容变化才推，15 秒心跳），在 `src/main.ts` 里接入 `Bun.serve` 的 `websocket` 选项。4 项测试用真实的 WebSocket 客户端覆盖首帧、变化才推、时钟变化不算内容变化、心跳、快照出错的那一轮跳过、断开后清理定时器。
  - 面板：与 `dashboard.html` 逐项对应——顶栏（并发池、更新于、连接指示）、筛选标签、11 列表格（会话树 / 阶段、合并审核一节、附注、运行时长进度条）、分页条、页脚，以及日志弹窗（按网页的条件每 5 秒刷新、贴底）、「报告 / 材料」弹窗、「复制 attach」、MR 链接。配色和字号照搬网页。
  - 取数：`reloadView()` 与网页相同，先 `GET /api/status` 再连 `ws(s)://…/api/ws`（查询串相同）；首屏、切筛选、翻页、改地址、「重试」都走它。没有轮询，也不自动重连。
  - 错误处理：连不上时探测 `<地址>/healthz`，不是 `ok` 算 server error（顶部提示原因并弹出连接设置框，一次失败只弹一次），是 `ok` 算 ws error（只显示接口或推送连接的错误信息）。运行时的 `fetch` 对连接被拒绝和主机名解析不了报同一句话，所以「测试连接」在 `fetch` 快速失败时再用 `net` 模块连一次 TCP 来区分。
  - 打开方式：命令面板里的「plane-herdr 控制台」以浮层窗口打开（带「关闭」按钮）；也可以开成标签页或固定在个人布局里，布局块的 `props` 可以预设筛选和页码。
  - 工具链：`bun run mods` 用 `tsc` 编译并安装，首次安装先在隐藏目录拼装完整再整体改名；`bun run check` 并入面板的类型检查（没装 Herdr 时跳过）；`typescript` 加入开发依赖。
  - 文档：README 的路由表、「Herdr 面板」小节、文件清单和常用命令，AGENTS.md 的项目结构与命令，执行计划，技术债清单。
  - 部署：用户确认后重新部署了守护进程。部署包在隔离的工作树里构建，只含已提交的代码加 `/api/ws`，与线上包逐行比对过（其余会话未提交的改动没有带进去）。旧包备份在 `~/bin/herdr_mac_daemon.js.bak.20261203153834`。重启了两次，第二次修正了「只有时钟变化时不推送」。
  - 验证结果：`bun run check` 通过；`bun run test` 162 项通过；仓库根目录的 `tsc --noEmit` 0 错误；`herdr-app check dist/herdr-mod` 通过，另用 4 个带样例数据的变体确认日志弹窗、报告弹窗和有数据时的面板都能构建。窗口内用本机地址实际跑过：对着线上守护进程，面板在「全部、每页 3 条」下的行、分页条、页脚与网页截图逐项一致；对着本机测试服务，带会话树和合并审核的复杂行按网页的方式显示；服务器正常但没有 `/api/ws` 时提示 404 不弹窗，服务器断开推送时报「连接已断开」，服务器连不上时自动弹出设置框；命令面板入口能打开和关闭；部署后面板右上角显示「实时」。部署后用 WebSocket 客户端实测线上的 `/api/ws`：连上先推一帧，17 秒内 3 个数据帧加 1 个心跳；网页控制台的 SSE、列表接口和页面不受影响。
  - 没有验证的部分：需要点击的操作（切换筛选、翻页、日志、复制 attach、报告、MR 链接）、日志弹窗的自动刷新与贴底、守护进程重启后的「重试」、窗口隐藏时暂停重绘、经反向代理的 https / wss、远程地址。已列入计划和技术债清单。

### Design Intent (Why)

- Herdr mod 不能嵌入 HTML 和 web view，所以界面用 gpui-kit 按网页重写；数据复用守护进程现有的接口。
- 状态更新用 WebSocket 而不是 SSE：实测 mod 的 `fetch` 要等整个响应结束才返回，读不了 SSE；`net` 模块的 TCP 连接能读，但不支持 TLS，服务器部署走 https 时用不了。`websocket` 模块支持 `wss`。守护进程为此新增了规则与 SSE 相同的 `/api/ws`。
- 列表查询继续走 HTTP 接口，与网页一致，首屏、切筛选和翻页不依赖推送连接。
- 不做轮询兜底：守护进程里的变化靠推送到达，连不上时明确报错，由用户决定重试或改地址。
- 用 `/healthz` 区分 server error 和 ws error：两者的处理不同（弹配置框 / 只显示信息），而运行时的错误文本不足以区分连接被拒绝和主机名解析不了。
- 源码用 TypeScript：类型检查进了 `bun run check`，Herdr 升级带来的 API 变化会直接体现为编译错误。类型定义由本机 Herdr 生成、不进仓库（类型文件头写明提交的只会是过期版本）。
- 面板里不重复画标题：Herdr 已经给窗格画了标题。
- 实施中的事故及复原：为采集运行时的报错文本，临时往 Herdr 的 `mods/` 目录放了两个探针 mod，`main.js` 先落盘、`mod.json` 后落盘，Herdr 在两者之间扫到了半成品，按默认规则把探针停靠进了用户的个人布局 `herdr-t3` 并写入了布局文件。已把这两个块从布局文件里删除，删除探针目录，`herdr-app status` 的 `errors` 恢复为空；安装脚本的首次安装流程改成了隐藏目录拼装后整体改名，之后放置临时 mod 都先在别处拼装完整再整体移入。
- 方向变更：第一版按我的建议用每 3 秒轮询，用户并未确认；之后按用户的要求依次改为只用 WebSocket、列表恢复走接口、不做兜底、界面照网页重做。过程和取舍记在执行计划的决策记录里。

### Change Stats

- **Files changed**：25（不含本记录）
- **Insertions**：2718
- **Deletions**：4

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/mod/panel.ts` | 638 | 0 |
| `src/mod/api.ts` | 559 | 0 |
| `src/mod/ui.ts` | 160 | 0 |
| `src/mod/viewer.ts` | 141 | 0 |
| `src/mod/settings.ts` | 118 | 0 |
| `src/mod/state.ts` | 33 | 0 |
| `src/mod/main.ts` | 45 | 0 |
| `src/mod/mod.json` | 8 | 0 |
| `src/mod/tsconfig.json` | 23 | 0 |
| `src/mod/tsconfig.build.json` | 9 | 0 |
| `src/web/status-ws.ts` | 74 | 0 |
| `scripts/install-herdr-mods.ts` | 115 | 0 |
| `scripts/herdr-mod-types.ts` | 41 | 0 |
| `scripts/check-herdr-mod.ts` | 11 | 0 |
| `tests/herdr-mod.test.ts` | 302 | 0 |
| `tests/status-ws.test.ts` | 135 | 0 |
| `docs/exec-plans/active/herdr-mod-dashboard.md` | 211 | 0 |
| `src/main.ts` | 5 | 0 |
| `README.md` | 35 | 1 |
| `AGENTS.md` | 3 | 1 |
| `docs/exec-plans/tech-debt-tracker.md` | 1 | 0 |
| `package.json` | 5 | 2 |
| `bun.lock` | 43 | 0 |
| `.gitignore` | 3 | 0 |

### Files Modified

- `src/web/status-ws.ts` — `/api/ws` 端点：按查询串对账推送（比较时去掉 `serverNow`），心跳，断开时清理。
- `src/main.ts` — 接入 `/api/ws` 路由与 `websocket` 选项（5 行）。
- `src/mod/main.ts` — mod 入口：按 props 分派成面板、日志 / 报告弹窗、连接设置框。
- `src/mod/panel.ts` — 队列面板：HTTP 列表查询、WebSocket 推送、错误分类、与网页相同的界面。
- `src/mod/viewer.ts` — 日志与「报告 / 材料」弹窗，按网页的条件自动刷新并贴底。
- `src/mod/settings.ts` — 连接设置框：地址输入、测试连接、保存、恢复默认地址。
- `src/mod/api.ts` — 地址规范化、带超时的请求、接口与推送的类型、测试连接的判定、日志与报告正文、计时与时间格式。
- `src/mod/state.ts` — 保存的地址（`shared`）和最新快照（模块级）。
- `src/mod/ui.ts` — 与网页相同的配色和小部件。
- `src/mod/mod.json` — 标题、不自动停靠、命令面板入口、浮层默认尺寸。
- `src/mod/tsconfig.json`、`src/mod/tsconfig.build.json` — 类型检查与编译配置。
- `scripts/install-herdr-mods.ts` — `bun run mods`：编译并安装，首次安装原子出现。
- `scripts/herdr-mod-types.ts`、`scripts/check-herdr-mod.ts` — 类型定义的准备与类型检查。
- `tests/herdr-mod.test.ts`、`tests/status-ws.test.ts` — 面板的纯逻辑与推送端点的测试。
- `package.json` — 新增 `mods`、`mods:check` 脚本，`check` 末尾加类型检查，`typescript` 开发依赖。
- `bun.lock`、`.gitignore` — 随依赖更新；忽略 `src/mod/*.d.ts`。
- `README.md`、`AGENTS.md` — 路由表、面板说明、打开方式、项目结构与命令。
- `docs/exec-plans/active/herdr-mod-dashboard.md`、`docs/exec-plans/tech-debt-tracker.md` — 执行计划与遗留事项。
