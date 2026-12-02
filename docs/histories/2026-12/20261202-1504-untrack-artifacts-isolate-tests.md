## [2026-12-02 15:04] | Task: 测试产物 `artifacts/` 移出版本控制并隔离 `ARTIFACTS_ROOT`

### 执行上下文

- **Agent**：ZCode
- **模型**：zai-api/GLM-5.4
- **运行环境**：macOS、Bun 1.4.5
- **Git 作者**：hubert <hubert@lejian.com>
- **分支**：`main`

### 用户诉求

> `artifacts/` 不需要签入，是不是就不会产生「测试改写受版本控制文件」这条技术债。只要修改后不影响仓库变更即可。

### 变更摘要

- 根因：`tests/_helpers.ts` 的 `runIsolated` 以仓库根为 cwd 启动子进程，用例普遍使用 `QUEUE_DB=":memory:"`；`src/config.ts` 中 `ARTIFACTS_ROOT` 默认取 `QUEUE_DB` 同级的 `artifacts`，而 `path.dirname(":memory:")` 为 `.`，默认值退化成相对路径 `artifacts/`。`tests/mr-notify.test.ts` 因此把 `state.json`、`resume-context.json` 写进 `<仓库>/artifacts/binding-1/`，首次提交把这两个测试产物一并带入。生产 daemon 使用 `~/.local/share/herdr-queue/artifacts`，不涉及仓库目录。
- `tests/_helpers.ts`：`runIsolated` 在 `QUEUE_DB` 为 `:memory:` 且调用方未提及 `ARTIFACTS_ROOT` 时，默认指到临时 HOME 下的 `artifacts`。`tests/config.test.ts` 不使用 `:memory:`，其对默认值推导的断言不受影响。
- `.gitignore` 新增 `artifacts/`；删除仓库内 `artifacts/binding-1/` 的两个文件。
- `docs/exec-plans/tech-debt-tracker.md`：移除 `20261201-2123-remove-webhook-tunnel-docs.md` 记录新增的对应条目（该条目尚未提交，移除后此文件与 HEAD 一致）。
- 验证：`bun run check` 两个入口打包通过；全量 `bun run test` 115 项通过；全量与 `tests/mr-notify.test.ts` 单跑后 `artifacts/` 均未重新生成，工作区不再出现无关改动。
- 提交备注：本任务开始时索引里已有另一任务（webhook 过滤）的暂存改动，本任务的改动均为未暂存状态。技术债清单在索引中仍是含该条目的版本，提交前对其执行 `git add` 即可抵消为无变更。

### 设计意图

只把目录移出版本控制能消掉「工作区变脏」的表现，测试仍会往仓库目录里写文件；在测试辅助函数里收口默认路径才是根因修复。按 `:memory:` 条件注入而不是无条件注入，是为了不改动 `config.test.ts` 对默认值推导的断言，也不改变生产配置的语义。

### 变更统计

- **文件数**：5
- **新增行数**：7
- **删除行数**：69

| 文件 | 新增 | 删除 |
| --- | ---: | ---: |
| `.gitignore` | 2 | 0 |
| `artifacts/binding-1/resume-context.json` | 0 | 16 |
| `artifacts/binding-1/state.json` | 0 | 52 |
| `docs/exec-plans/tech-debt-tracker.md` | 0 | 1 |
| `tests/_helpers.ts` | 5 | 0 |

### 修改文件

- `tests/_helpers.ts` — `runIsolated` 为 `:memory:` 队列的用例提供临时 `ARTIFACTS_ROOT`。
- `.gitignore`、`artifacts/binding-1/*` — 测试产物移出版本控制并忽略。
- `docs/exec-plans/tech-debt-tracker.md` — 移除已处理的技术债条目。
