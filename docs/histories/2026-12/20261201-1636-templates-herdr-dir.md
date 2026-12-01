## [2026-12-01 16:36] | Task: Herdr 角色模板移至 templates/herdr

### 执行上下文

- **Agent**：Kiro
- **模型**：claude-opus-5.5
- **运行环境**：macOS、Bun 1.4.5
- **Git 作者**：hubert <hubert@lejian.com>
- **分支**：`main`

### 用户诉求

> 先把现有的 templates 下的文件移到 templates/herdr 下去，安装时 copy 要处理。

### 变更摘要

- `git mv` 将 `plane-worker.md`、`app-worker.md`、`review-worker.md` 移至 `templates/herdr/`，内容不变。为后续通知模板 `templates/notify/` 腾出位置。
- `install.sh` 由逐个列出三个文件改为遍历 `templates/herdr/*.md`，按原文件名安装到 `~/.config/herdr-core/templates/`，备份规则不变。之后新增角色模板无需改安装脚本。
- README 安装清单与 Agent 启动配置、AGENTS.md 项目结构中的路径同步更新。
- 验证：`bash -n install.sh` 通过；以临时 HOME 运行完整 `./install.sh`，三个模板安装到位且与仓库文件一致，预置的旧 `plane-worker.md` 生成 `.bak.<时间戳>` 备份。未对本机真实 HOME 重装，已安装模板内容未变化。

### 设计意图

`templates/` 按用途分子目录，Herdr 角色模板与即将加入的通知模板分开管理与安装。

### 变更统计

- **文件数**：7
- **新增行数**：8
- **删除行数**：10

| 文件 | 新增 | 删除 |
| --- | ---: | ---: |
| `templates/herdr/plane-worker.md` | 重命名 | — |
| `templates/herdr/app-worker.md` | 重命名 | — |
| `templates/herdr/review-worker.md` | 重命名 | — |
| `install.sh` | 4 | 4 |
| `README.md` | 3 | 5 |
| `AGENTS.md` | 1 | 1 |

### 修改文件

- `templates/herdr/` — 角色模板新位置。
- `install.sh`、`README.md`、`AGENTS.md` — 安装与路径说明。
