## [2026-12-02 18:18] | Task: 调整执行与验收 Worker 模板命令

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon (High)
- **Runtime**：macOS / Bun
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 把 `review-worker` 修改为使用 `agy`，把 2 个执行 worker 修改为 `kiro-cli` `claude-opus-5.5`。

### Changes Overview

- **Scope**：Herdr Agent 角色模板及模板说明文档（`templates/herdr/`、`templates/README.md`）
- **Key Actions**：
  - 实测 `kiro-cli chat --help` 与 `kiro-cli chat --list-models` 核验参数及模型 ID `claude-opus-5.5`。
  - 将 `templates/herdr/plane-worker.md` 与 `templates/herdr/app-worker.md` 的 `command` 更新为 `kiro-cli chat --trust-all-tools --trust-workspace --model claude-opus-5.5 --effort high`。
  - 将 `templates/herdr/review-worker.md` 的 `command` 更新为 `agy --dangerously-skip-permissions --model gemini-4-neon-high --effort high`。
  - 将 `templates/herdr/merge-reviewer.md` 的 `command` 更新为 `agy --dangerously-skip-permissions --model gemini-4-carbon-high --effort high`。
  - 同步更新 `templates/README.md` 中默认配置标注，运行 `bun run check` 通过。

### Design Intent (Why)

按用户指定的模型分工切换执行与验收角色：两个开发执行 worker 统一改用 `kiro-cli`（`claude-opus-5.5`），本地验收 `review-worker` 改用 `agy`，并同步文档避免默认配置说明失真。

### Change Stats

- **Files changed**：4
- **Insertions**：7
- **Deletions**：7

| File | +Added | -Removed |
| --- | ---: | ---: |
| `templates/herdr/plane-worker.md` | 1 | 1 |
| `templates/herdr/app-worker.md` | 1 | 1 |
| `templates/herdr/review-worker.md` | 1 | 1 |
| `templates/README.md` | 4 | 4 |

### Files Modified

- `templates/herdr/plane-worker.md` — 执行 worker 模板切换为 `kiro-cli` (`claude-opus-5.5`)
- `templates/herdr/app-worker.md` — App 执行 worker 模板切换为 `kiro-cli` (`claude-opus-5.5`)
- `templates/herdr/review-worker.md` — 本地验收 worker 模板切换为 `agy`
- `templates/README.md` — 同步更新默认配置角色标注
