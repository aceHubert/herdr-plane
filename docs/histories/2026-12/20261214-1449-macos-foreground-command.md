## [2026-12-14 14:49] | Task: macOS 前台登录会话启动脚本与文档

### Execution Context

- **Agent ID**：Antigravity
- **Base Model**：Gemini 4 Neon (Medium)
- **Runtime**：macOS (zsh)
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 讨论 macOS 前台运行方案以缩小自动执行与人工操作的环境/权限差异，新增 `.command` 启动脚本并在 `README.md` 中补充使用说明。

### Changes Overview

- **Scope**：macOS 前台启动脚本与安装使用文档
- **Key Actions**：
  - 新增根目录可执行脚本 `start-plane-herdr.command`，自动定位仓库路径与用户登录 Shell，检测并提示后台 LaunchAgent 冲突，在前台 `Aqua` 会话拉起 `herdr-core`，将守护进程托管至 Herdr 持久终端 `herdr-daemon`，并等待 `/healthz` 就绪（修复 macOS Bash 3.2 下变量紧接全角中文标点需使用 `${VAR}` 花括号的问题）。
  - 在 `README.md` 的「文件清单」与「一、安装」中补充 macOS 前台会话启动方式、登录项配置、日志排查、SSH 注意事项及 shell 函数迁移说明。
  - 验证：`chmod +x start-plane-herdr.command` 与 `bash -n start-plane-herdr.command` 语法校验通过。

### Design Intent (Why)

在需要运行模拟器、Keychain 或浏览器验收的 Mac 桌面开发机上，LaunchAgent 后台进程与前台登录终端存在环境变量与 macOS TCC 隐私权限差异。通过 `.command` 脚本在桌面登录会话拉起 `herdr-core` 并托管 `herdr-daemon`，既保证自动执行与人工终端操作完全同环境、同权限，又支持关闭 Terminal 窗口后常驻，并可通过系统「登录项」实现开机自动前台启动。

### Change Stats

- **Files changed**：2
- **Insertions**：94
- **Deletions**：0

| File | +Added | -Removed |
| --- | ---: | ---: |
| `start-plane-herdr.command` | 74 | 0 |
| `README.md` | 20 | 0 |

### Files Modified

- `start-plane-herdr.command` — 新增 macOS 前台登录会话启动脚本（双击或加入系统登录项运行）
- `README.md` — 在文件清单与安装章节补充 macOS 前台会话启动及登录项配置说明
