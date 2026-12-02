## [2026-12-02 14:56] | Task: 新增 PLANE_WEBHOOK_FILTER 本地 Webhook 筛选

### Execution Context

- **Agent ID**：ZCode
- **Base Model**：zai-api/GLM-5.4
- **Runtime**：macOS（darwin 25.6.0 arm64）、Bun 1.4.5
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：`main`

### User Query

> Plane 社区版的 Webhook 只能配置在 workspace 上，项目多了之后推送给 daemon 的事件太多。希望把云版 Webhook 的 Filters（项目、标签、PQL 等）搬到 daemon 本地，用一个 `PLANE_WEBHOOK_FILTER` 配置来筛选；当前只需要按项目过滤。

### Changes Overview

- **Scope**：配置层（`src/config.ts`）、Plane Webhook 入口（`src/webhooks.ts`）、兜底巡检（`src/patrol.ts`）
- **Key Actions**：
  - 新增 `PLANE_WEBHOOK_FILTER`：JSON 对象，维度之间 AND、维度内多值 OR，不写的维度不限制；目前支持 `projects`（项目 UUID 数组）。留空不限制；非法 JSON、非对象、未知维度、类型错误都在导入时抛错，避免筛选被静默忽略后处理了全部项目。
  - Webhook 入口：`processPlane` 在查询标签之前调用 `matchWebhookFilter`，未通过的工单直接丢弃（省一次标签 API 调用）；`LOG_RAW_PAYLOAD=1` 时记一行 `[plane-skip]`。
  - 兜底巡检：`patrolOnce` 跳过未通过筛选的项目，不再拉取其状态与工单列表。
  - `.env.example`、README「二、Workspace 配置」新增「Webhook 筛选」说明（含查项目 UUID 的命令）；README「四、Plane 后台配置」删去「建议顺手加内置过滤 Label = agent-ready」，社区版没有该功能。
  - 测试：`tests/config.test.ts`（解析与 `matchWebhookFilter`，含 5 种非法配置）、`tests/webhooks.test.ts`（未通过不入队且不查标签，通过的对所有 workspace 生效）、`tests/patrol.test.ts`（巡检不拉未通过项目）。临时让 `matchWebhookFilter` 恒真做反向验证，这 3 个用例均失败，随后还原并比对文件一致。
  - 验证：`bun run check` 三个入口打包通过；`bun run test` 115 项通过（原 112 + 新增 3）。测试会改写受版本控制的 `artifacts/binding-1/*.json`（已记入技术债清单），跑完已还原。
  - 未做：运行中的 LaunchAgent 仍是旧 bundle，需重跑 `./install.sh` 再 `bun run start`；`.env` 未改。

### Design Intent (Why)

社区版 Plane 的 Webhook 只能建在 workspace 级，没有按项目、标签或 PQL 的筛选，整个 workspace 的事件都会投递，筛选只能移到 daemon 本地。核对 `master` 源码：`Webhook` 模型只有事件类型布尔开关，前端表单只有 All / Individual events 两档；`ProjectWebhook` 模型只有定义，没有读写逻辑。

筛选必须在 Webhook 与巡检两个入口同时生效，否则巡检每小时会把 Webhook 丢弃的工单补入队。配置错误选择启动即失败而不是放行全部：静默失效的后果是给不打算处理的项目派单。

筛选用全局 JSON 对象而不是按 workspace 配置：项目 UUID 全局唯一，结构也与云版 Filters 的多维度一致，后续加维度只需扩展解析与匹配函数。中途曾按 workspace 实现 `projects` 白名单（`PLANE_PROJECTS`），用户提出统一为 `PLANE_WEBHOOK_FILTER` 后已全部替换，不保留第二套写法。`TARGET_LABEL` 仍是派单触发条件，筛选只在其基础上收窄。

### Change Stats

- **Files changed**：8
- **Insertions**：269
- **Deletions**：8

| File | +Added | -Removed |
| --- | ---: | ---: |
| `.env.example` | 6 | 0 |
| `README.md` | 24 | 1 |
| `src/config.ts` | 32 | 0 |
| `src/patrol.ts` | 13 | 5 |
| `src/webhooks.ts` | 14 | 2 |
| `tests/config.test.ts` | 47 | 0 |
| `tests/patrol.test.ts` | 61 | 0 |
| `tests/webhooks.test.ts` | 72 | 0 |

统计以任务开始时的文件内容为基准，不含工作区里已有的无关改动。

### Files Modified

- `src/config.ts` — 解析 `PLANE_WEBHOOK_FILTER`，提供 `matchWebhookFilter`。
- `src/webhooks.ts` — 未通过筛选的工单在标签查询前丢弃。
- `src/patrol.ts` — 巡检跳过未通过筛选的项目。
- `.env.example`、`README.md` — 新配置说明，修正社区版内置过滤的错误描述。
- `tests/config.test.ts`、`tests/webhooks.test.ts`、`tests/patrol.test.ts` — 筛选的解析与两个入口的行为用例。
