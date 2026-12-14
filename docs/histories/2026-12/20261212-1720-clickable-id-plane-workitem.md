## [2026-12-12 17:20] | Task: 队列 #id 支持点击打开 Plane Work Item

### Execution Context

- **Agent ID**：Antigravity、Codex
- **Base Model**：Gemini 4 Neon、GPT-6
- **Runtime**：macOS 本地开发、测试与 Herdr mod 安装（`bun run check`、`bun test`、`bun run mods`）
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 支持点击队列编号打开 Plane 工单。排查当前 App 编号仍为灰色的问题，更新实际连接的远端服务。

### Changes Overview

- **Scope**：Web 控制台、Herdr 面板、跨服务链接校验、使用文档及远端守护进程部署。
- **Key Actions**：
  - 在 `src/web/dashboard.ts` 的 `statusSnapshot` 中补查 `wb.plane_project_id` 与 `wb.work_item_id`，按 `PLANE_URL` 与 workspace slug 拼接 `work_url` 下发给前端与 Herdr 面板（缺失字段时返回 `null`）。
  - 面板支持点击编号打开 HTTP(S) 链接，悬停显示操作或缺少链接的原因。仅当旧服务缺少字段时，按服务地址、绑定 ID、工单标识、工作区和创建时间匹配可选本机映射，未将实际映射提交到仓库。
  - 在 `src/web/dashboard.html` 将 `#id` 单元格在有 `work_url` 时渲染为 `<a class="mr-link" target="_blank" rel="noopener">`。
  - 更新本机面板，备份后替换远端单文件守护进程并重启。健康检查通过，HTTP 和 WebSocket 返回的 7 条工单链接均与只读查询一致。实际点击本机面板的首条编号，在 Chrome 中打开了对应的 Plane 工单。
  - `bun run check`、TypeScript 校验、`herdr-app check dist/herdr-mod` 通过。全量测试 247 项通过、0 项失败，macOS 跳过 1 项 systemd 校验。

### Design Intent (Why)

队列列表中 `!mr` 已支持一键跳转 GitLab，但查看对应 Plane Work Item 仍需手动查找。复用 `work_bindings` 已有字段与 `src/mr-notify.ts` 一致的 URL 拼接规则即可零迁移支持 `#id` 直达 Plane 工单页。

### Change Stats

- **Files changed**：7
- **Insertions**：142
- **Deletions**：5

| File | +Added | -Removed |
| --- | ---: | ---: |
| `README.md` | 4 | 0 |
| `src/web/dashboard.ts` | 8 | 1 |
| `src/mod/api.ts` | 1 | 0 |
| `src/mod/panel.ts` | 42 | 2 |
| `src/web/dashboard.html` | 4 | 1 |
| `tests/dashboard.test.ts` | 33 | 0 |
| `tests/herdr-mod-switch.test.ts` | 50 | 1 |

### Files Modified

- `README.md` — 打开工单、排障与旧服务本机映射说明
- `src/web/dashboard.ts` — 查询 `plane_project_id`/`work_item_id` 并拼接下发 `work_url`
- `src/mod/api.ts` — `Binding` 类型补充 `work_url` 字段
- `src/mod/panel.ts` — Herdr 面板 `#id` 单元格支持点击通过 `cx.open_url` 打开 Plane Work Item
- `src/web/dashboard.html` — Web 控制台 `#id` 单元格支持点击新标签页打开 Plane Work Item
- `tests/dashboard.test.ts` — 新增 `work_url` 拼接与空字段回退测试
- `tests/herdr-mod-switch.test.ts` — 验证点击、服务切换、旧版映射、失效地址和身份不符时的处理
