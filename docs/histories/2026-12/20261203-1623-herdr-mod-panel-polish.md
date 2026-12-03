## [2026-12-03 16:25] | Task: 优化 Herdr 面板横向滚动、列宽、浮层左上角标题与关闭图标按钮

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon
- **Runtime**：macOS（arm64）、Bun 1.4.5、Herdr 0.1.18
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 1. 排查 Herdr 面板右侧显示不完整且缺少横向滚动条的问题，调整表格宽度与横向滚动容器。
> 2. 以浮层弹出打开时，在顶栏左上角补上标题（不会与默认标签页/窗格标题重复）。
> 3. 将关闭按钮替换为 `✕` 图标按钮。
> 4. 补充 `keys.json` 快捷键打开面板的说明（并在本机 `~/.config/herdr-app/keys.json` 绑定 `cmd-shift-t`）。

### Changes Overview

- **Scope**：Herdr 原生面板 `src/mod/`（`panel.ts`、`ui.ts`、`viewer.ts`）及配套文档（`README.md`、`docs/exec-plans/active/herdr-mod-dashboard.md`）。
- **Key Actions**：
  - `src/mod/panel.ts`：
    - 调整固定列宽（含加宽操作列至 104px、取消「时间」列内部 `min_w(90)` 溢出），使 `TABLE_MIN_W` 降至 `1180px`（与网页 `min-width: 1180px` 一致），在默认 `1240px` 浮层中完整展示表格右边框与左右 18px 留白。
    - 将整页容器 `ph-main` 改为纵向滚动（`overflow_y_scrollbar()`），并给表格外框嵌套独立横向滚动容器 `ph-table-scroll`（`overflow_x_scrollbar()`），对齐网页 `.table-wrap`。
    - 以浮层打开（`Boolean(overlay)`）时在顶栏左上角显示 `◈ plane-herdr 控制台`，标签页/布局块模式保持不重复显示。
  - `src/mod/ui.ts`、`src/mod/panel.ts`、`src/mod/viewer.ts`：新增 `closeButton`（24×24 方形 `✕` 图标按钮，悬停高亮），替换浮层面板和日志/报告弹窗右上角的文字「关闭」按钮。
  - `src/mod/viewer.ts`：补全正文容器的纵向滚动能力（`overflow_y_scroll()` + 常驻可见 `Scrollbar.vertical(...).mode("always")`），修复此前仅有 `track_scroll` 却无法滚动且无滚动条的问题，同时仅日志弹窗自动贴底、报告弹窗从顶部展示。
  - `src/mod/keys.json`、`src/mod/panel.ts`：新增推荐快捷键配置（`global` 与 `mod:plane-herdr` 下均绑定 `cmd-shift-t` 到 `mod.open:plane-herdr`），并给面板挂上 `focus_handle`，保证焦点在终端或面板内时按 `Cmd+Shift+T` 均可直接关闭弹窗。
  - `README.md`、`docs/exec-plans/completed/herdr-mod-dashboard.md`、`docs/exec-plans/tech-debt-tracker.md`：更新最小宽度说明（`1180` 像素）、横向滚动与浮层标题描述，在 `README.md` 补充交给 Herdr Agent 安装面板与合并 `src/mod/keys.json` 的提示词；通过真实工单 `TPR-20`（`#16` / MR `!39`）走完 `working → mr_open → auto_review → merged` 全链路并由用户确认窗口验收通过后，将执行计划归档至 `completed/`，技术债精简为仅余外部部署场景（`https / wss` 反代与远程守护进程地址）。
  - `src/mod/api.ts`、`tsconfig.json`：`api.ts` 改为最小结构类型 `TimerHost` 解除对 `gpui-kit` 的类型依赖，根 `tsconfig.json` 排除 `src/mod`（仍保留 `src/mod/*.d.ts` 在 `src/mod/` 下并由 `.gitignore` 忽略，避免清理 `dist/` 时误删开发期类型提示）。
  - 验证结果：`bun run check` 通过，根 `tsc --noEmit -p tsconfig.json` 0 错误，`tsc --noEmit -p src/mod/tsconfig.json` 0 错误，`bun run test` 162/162 通过，`bun run mods` 编译安装成功，`herdr-app check dist/herdr-mod` 通过（`check passed`）。

### Design Intent (Why)

- 原先 `TABLE_MIN_W` 为 `1230px`，而默认浮层 `1240px` 扣除 `px(18)` 两侧留白后可用宽仅 `1204px`，且「时间」列内部 `min_w(90)` 超过内容区宽度，导致默认浮层下表格右侧天然溢出被裁切。将最小宽收齐到网页同款的 `1180px` 后，默认窗口即可完整展示。
- 此前将双向 `overflow_scrollbar()` 挂在带左右 `px(18)` 的整页容器上，不仅横向滚动时会拖跑筛选栏与页脚，也会丢失右内边距；改为纵向整页滚 + 表格容器独立横向滚动后，与网页版行为保持一致。
- 浮层窗口没有 Herdr 默认窗格/标签页标题栏，补上左上角「◈ plane-herdr 控制台」不会造成标题重复；右上角使用与 Herdr 原生风格一致的 `✕` 图标按钮更紧凑清晰。

### Change Stats

- **Files changed**：9（不含本记录）
- **Insertions**：97
- **Deletions**：54

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/mod/panel.ts` | 29 | 16 |
| `src/mod/ui.ts` | 10 | 0 |
| `src/mod/keys.json` | 8 | 0 |
| `src/mod/viewer.ts` | 12 | 9 |
| `src/mod/api.ts` | 7 | 2 |
| `tsconfig.json` | 1 | 1 |
| `README.md` | 15 | 11 |
| `docs/exec-plans/completed/herdr-mod-dashboard.md` | 14 | 14 |
| `docs/exec-plans/tech-debt-tracker.md` | 1 | 1 |

### Files Modified

- `src/mod/panel.ts` — 调整列宽至 `TABLE_MIN_W = 1180`、修复时间列 `min_w` 溢出、拆分表格独立横向滚动容器、浮层模式左上角补上标题、右上角改用 `closeButton`、挂载 `focus_handle`。
- `src/mod/ui.ts` — 新增方形 `✕` 图标关闭按钮 `closeButton`。
- `src/mod/keys.json` — 新增可合并的默认快捷键配置（`global` 与 `mod:plane-herdr` 均绑定 `cmd-shift-t` → `mod.open:plane-herdr`）。
- `src/mod/viewer.ts` — 日志/报告弹窗右上角关闭按钮改用 `closeButton`，修复正文缺少 `overflow_y_scroll()` 导致无法滚动且无滚动条的问题，并配置常驻可见纵向滚动条。
- `src/mod/api.ts` — `timerOf` 改用结构类型 `TimerHost`，解除对 `gpui-kit` 类型的依赖。
- `tsconfig.json` — `exclude` 增加 `src/mod`（由 `src/mod/tsconfig.json` 独立检查）。
- `README.md` — 补充交给 Herdr Agent 安装面板及合并 `src/mod/keys.json` 的提示词，更新表格宽度与横向滚动描述。
- `docs/exec-plans/completed/herdr-mod-dashboard.md` — 从 `active/` 归档至 `completed/`，补记 `TPR-20` 真实全链路与窗口内人工验收结果。
- `docs/exec-plans/tech-debt-tracker.md` — 更新 `herdr-mod-dashboard` 技术债条目，仅保留尚未实测的 `https / wss` 反代与远程守护进程场景。
