## [2026-12-03 22:00] | Task: 测试机宿主 Agent 配置独立化并切换 cpapi2 网关

### Execution Context

- **Agent ID**：ZCode
- **Base Model**：zai-api/GLM-5.4
- **Runtime**：macOS 本机经 SSH 操作 `lejian_test_server`（CentOS 7，root）；plane-herdr 以 systemd 系统服务运行
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 继续服务器上的 Agent 配置：Claude 和 Codex 装在服务器上，但配置在 `/srv/od` 下（软链），给宿主配一份默认的；全部改用 `cpapi2` 网关；去掉 od 配置的软链，宿主与 od 互不干扰；在宿主安装 OpenCode v2。
>
> 追问：Claude 是需要更新吗？可以上报状态的呀。CLI 不需要备份，随时可以下载。把 node 升级成 22，很多包需要 22 起了。再查一下哪些是装给 od 的，逻辑应该反过来：宿主默认，od 来关联宿主。od 容器用的 cli-musl 里 Claude 也需要升级。把 mcprouter 中的 plane、playwright 配置到服务器的 agent。
>
> 追问（次日）：把 README 中 `--profile lj` 的说明去掉，这是 hc 的问题，Mac 上更新后已经解决了；如果 Linux 中还有问题，备注到 LINUX.md。
>
> 追问（次日，全流程联调）：只有 GitLab 的 webhook 不通了，在 Test PR 上创建一个 work item 验证一下全流程；先不管 GitLab MR，先把执行验证完。执行模型修改为 deepseek-v4.1-flash，review-worker 使用 glm-5.4，MR reviewer 恢复成 claude fable 5.2，暂不开 MR 自动评测。

### Changes Overview

- **Scope**：测试机宿主的 Node、Agent CLI 安装位置与配置、Agent 的 MCP（均在仓库外），以及 LINUX.md、README、`templates/README.md` 的说明和新增的 `mcp/host/` 部署文件。
- **Key Actions**：
  - 宿主：`~/.codex/config.toml`、`~/.claude/settings.json` 原为指向 `/srv/od` 的软链，改为宿主自己的文件（软链备份为 `*.od-link.bak.20261203-210351`）。Codex 的 provider 不写 `env_key`，用 `requires_openai_auth = true` 加 `~/.codex/auth.json`；Claude 的 `env` 写入 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_MODEL` 和 `IS_SANDBOX=1`。
  - od：`/srv/od/codex/config.toml`、`/srv/od/claude/settings.json` 原地改为 `cpapi2`（备份 `*.bak.20261203-210351`，属主、权限、SELinux 标签不变），容器未重启；`opendesign-lejian-ops.md` 同步了网关地址与「宿主与容器配置独立」的说明。
  - 网关：od 配置里的 key 在 `cpapi.mytijian.cn` 上 401，同一把 key 在 `cpapi2.mytijian.cn` 上 200，无需更换密钥。
  - 服务器 `.env`：`MERGE_REVIEW_TEMPLATE_COMMAND` 的模型 `claude-fable-5-2` 不在网关列表里，改为 `claude --model gpt-6.2-astra`，`bun run templates` 重新安装模板。
  - 宿主 Claude Code 由 2.1.197 升级到 2.1.335：安装包与官方 npm 仓库的 sha512 一致，在 CentOS 7 上可运行；旧版不留备份（CLI 可随时重新下载，用户要求）。od 容器用的 `/srv/od/cli-musl` 里的 Claude 也升到 2.1.335（按 od 运维文档的 alpine 容器步骤），挂载的是同一目录，容器内直接生效。
  - 宿主 Node 由 20.18.1 升到 22.23.5（CentOS 7 的 glibc 2.17 跑不了官方构建，用 unofficial-builds 的 glibc-217 变体；非官方构建站只有十几 KB/s，改从 npmmirror 镜像下载，sha256 与官方 `SHASUMS256.txt` 一致），装进宿主机默认前缀 `/usr/local`。
  - 依赖方向倒置：`/usr/local/bin/{claude,codex}` 原本指向 od 的 `/srv/od/cli`，`/usr/local/bin/{node,npm,npx}` 指向 od 的 `/opt/od-node`。现在 Claude、Codex 用宿主的 npm 装在 `/usr/local`，`/srv/od/cli` 与 `/opt/od-node` 改成指向 `/usr/local` 的链接，旧目录删除；容器用的 `/srv/od/cli-musl` 不动。
  - OpenCode v2.4.4（`linux-x64-baseline`，服务器 CPU 不支持 AVX2；安装包与官方 npm 仓库的 sha512 一致）装到 `~/.opencode/bin`，`/usr/local/bin/opencode` 指向它；`~/.config/opencode/opencode.jsonc` 定义 `lj` provider 与默认模型。
  - Claude 首次启动的三道引导（主题、安全提示、免确认警告）在 hc 终端里手动走完一次。
  - MCP：从 MCP Router 桌面应用的本地库取到两条定义。`plane` 是 `uvx plane-mcp-server stdio` 加 `PLANE_API_KEY`、`PLANE_WORKSPACE_SLUG`、`PLANE_BASE_URL`；`playwright` 是 `npx -y @executeautomation/playwright-mcp-server`。
  - Plane：宿主装 `uv`、托管的 Python 3.12.16（经 npmmirror 镜像）和 `plane-mcp-server` 0.3.7。入口 `/usr/local/bin/plane-mcp` 加载 `/etc/plane-mcp.env`（权限 600）后执行服务；`PLANE_WORKSPACE_SLUG` 由 Router 里的 `lejian` 改为 `lejian_test_server`。
  - Playwright：拉取 `mcr.microsoft.com/playwright:v1.57.0-noble`，在其上构建 `playwright-mcp-exec:1.0.12`，装包并把默认 `headless` 改为 `true`，加入 stdio 守护脚本。入口 `/usr/local/bin/playwright-mcp` 以 `docker run -i --rm --network host` 启动，容器的 `HOME` 设为与宿主同路径挂载的 `/srv/playwright-mcp`（属主 1001:1001）。
  - 三个 Agent 的配置都只引用两个入口命令：Codex `~/.codex/config.toml` 的 `[mcp_servers.*]`，Claude `~/.claude.json` 的 `mcpServers`，OpenCode `opencode.jsonc` 的 `mcp.servers`。
  - 验证：以 daemon 式环境（`env -i`，只用 systemd unit 的 PATH）经 hc 终端启动。Codex、Claude、OpenCode 各回复过一次 `OK`；Claude 2.1.335 与 Codex 的 hc 状态依次为 `idle → working → done`（2.1.197 为 `null`）。Codex 与 Claude 都实际调用了 `plane.project`（列出 Test PR、main）和 `playwright_navigate` 加 `playwright_get_visible_text`（`/healthz` 返回 `ok`）；OpenCode 界面显示两个 MCP 均已连接并发起过工具调用，最终回答被网关 502 过载打断。入口被 SIGKILL 或正常关闭后，Playwright 容器约 2 秒内自行退出。`curl -fsS http://127.0.0.1:8901/healthz` 返回 `ok`。测试终端、测试信任项与临时文件已清理。
  - 追问（`--profile lj` 说明）：Mac 与服务器上都是 hc 0.1.23。Mac 上 launchd 拉起的核心进程自身没有 `LJ_API_KEY`，但显式命令的终端里有；hc 内置手册写明 Linux 与 macOS 上核心启动时都会执行一次非交互登录 shell 捕获导出变量。服务器上用隔离的临时核心（独立 HOME、会话与运行目录）验证：`~/.bash_profile` 的导出能进终端，`~/.bashrc` 交互守卫之后的导出不能；核心启动后再改 profile，新终端仍是旧值，`hc server stop` 后重新拉起或 `kill -9` 后重起才拿到新值。生产核心由守护进程拉起后一直存活（守护进程重启不换），`/root/.bash_profile`、`.bashrc` 没有导出任何密钥，现有配置不受影响。验证后临时核心与文件已清理，生产核心、守护进程未受影响。
  - 文档：LINUX.md 新增「Agent CLI 在宿主机上的配置」和「Agent 的 MCP」；`templates/README.md` 补充 root 限制、状态上报和 OpenCode v2 配置说明；新增 `mcp/host/`（两个入口脚本、Dockerfile、守护脚本、env 示例、探测脚本、README）。
  - 文档（追问）：删掉 `README.md` 第三节 `--profile lj` 与 `LJ_API_KEY` 的那段说明；`templates/README.md` 的 `--profile` 说明去掉「launchd 启动的 herdr-core 不加载 login shell」括注，改为指向 LINUX.md；LINUX.md「Agent CLI 在宿主机上的配置」首段按实测结果改写（登录环境在核心启动时捕获，服务器上改 profile 要重启核心才生效）。
  - 全流程联调（均在仓库外）：核对服务器现状。Plane 的 webhook 已配置（`host.docker.internal:8901`）；GitLab 项目 `frontend/test-pr` 的 webhook 仍指向 Mac 上的守护进程（`derp.acehubert.top`，用的是 Mac 的令牌）。GitLab 拒绝内网地址的 webhook（接口返回 `Invalid url given`），服务器没有公网入口，按用户指示暂不处理。
  - 仓库访问：root 没有密钥，守护进程按 SSH 地址 clone 会失败。生成 ed25519 密钥并登记为 `frontend/test-pr` 的 Deploy Key（可推送），`ssh-keyscan` 的指纹与 Mac 已信任的一致后写入 `known_hosts`，设置 git 身份。
  - 首次拉起失败（`worker_spawn_failed`）：Codex 启动时弹出升级提示框（0.170.0 → 0.174.0），无人应答一直不就绪，守护进程在 60 秒后判失败。在 `~/.codex/config.toml` 加 `check_for_update = false`；已缓存的那次提示仍会弹，在终端里选一次「Skip until next version」后才消失。重试后 10 秒就绪。
  - 首轮用 gpt-6.2-sol 走到验收阶段时触发 1 小时的工单时限（`working_timeout`）。按用户要求改服务器 `.env` 的四个模板命令并 `bun run templates` 重新安装：开发模板用 `deepseek-v4.1-flash`，验收模板用 `glm-5.4`，合并审核恢复为 `claude-fable-5-2`，`AUTO_MERGE_ENABLED` 保持 0。`claude-fable-5-2` 不在网关的模型列表里（Messages 接口返回 400），因自动评测关闭，按用户意见暂不处理。
  - 重试后全链路通过：建单后 4 秒 Webhook 到达并入队，clone 后拉起会话，deepseek-v4.1-flash 完成提交 `feat(test-pr-1): 新增 Linux 宿主执行链路联调文档`（1 个文件），glm-5.4 验收 PASS，推送分支并经 `herdr-ctl mr create` 创建 MR !40，Plane 工单回帖，日志记 `[delivered]`。13:56:48 拉起，14:03:27 交付。
  - 修复 Claude Code 安装：上午验证时结束测试终端，打断了它的后台自动升级（2.1.335 → 2.1.336），`/usr/local/bin/claude` 链接缺失。核对官方源与 npmmirror 上两个包的 sha512 一致后用镜像补装；`~/.claude/settings.json` 的 `env` 加 `DISABLE_AUTOUPDATER=1`。2.1.336 在 hc 终端里上报 `working → done`。
  - 文档（全流程联调）：LINUX.md 补充仓库访问（Deploy Key）、关闭 CLI 的升级流程和「GitLab Webhook」一节；`templates/README.md` 补充 Codex 升级提示与 Claude Code 自动升级的处理。

### Design Intent (Why)

hc 终端的环境来自 herdr-core 进程（实测传给 `hc run` 的变量不会进入终端），核心的环境是它启动时从一次非交互登录 shell 捕获的导出，之后不再刷新。服务器上的核心由守护进程拉起后长期存活，`~/.bash_profile` 里后补的变量要重启核心才生效，重启又会波及全部 hc 终端，所以宿主的 CLI 配置自带密钥仍是稳妥做法。第一轮写的「hc 终端拿不到登录 shell 的环境变量」不准确，追问时实测后已更正，Mac 上的 `--profile lj` 说明随之删除。宿主与容器共用同一份配置文件时，`src/trust.ts` 追加的信任项会写进 od 的目录，按用户要求拆成互不干扰的两份。

调度器对 `merge-reviewer` 的完成判定依赖 hc 状态变为 `done`（`src/orchestrator.ts:1148`）。服务器原有的 Claude Code 2.1.197 不上报状态，第一轮据此把 `merge-reviewer` 改成了 Codex。用户指出 Claude 可以上报状态后复核，确认是版本问题：2.1.322 和 2.1.335 的二进制含 OSC 7501，2.1.197 没有；升级后实测 `idle → working → done`，于是改回 Claude，只把不存在的模型名换掉。OpenCode v2 上报 `working → idle`，仍不满足。

安装位置遵循用户定的原则：宿主机是默认安装，od 只做关联。原来宿主的 `claude`、`codex`、`node` 都是软链到 od 的目录，od 一动宿主就跟着变；倒过来之后升级宿主机的 Node 和 CLI 对两边同时生效，od 的运维路径（`/srv/od/cli`、`/opt/od-node`）保持可用。

两个 MCP 都包成宿主机入口命令，密钥只放 `/etc/plane-mcp.env` 一处，三个 Agent 的配置里不出现密钥，换 key 或换 workspace 时不用改 Agent 配置。Plane MCP 的 workspace 改成 `lejian_test_server`，是因为同一把密钥两个 workspace 都能访问，而两边都有编号前缀为 TPR 的项目；按 Router 原值指向 `lejian` 的话，服务器上的 Agent 按工单编号查询时会查到主 workspace 的同号工单。

Playwright 的 Chromium 要求比 CentOS 7 更新的 glibc，只能放进官方 Playwright 镜像。上游有三处在无人值守的容器里会出问题，都在镜像或入口脚本里处理：默认有界面启动且把启动失败当成浏览器未安装去联网下载；客户端断开后服务不退出，每次 `hc kill` 会话都会留下一个 Chromium 容器；截图和 PDF 默认写在容器内，容器退出即丢失。

全流程联调暴露的问题都来自「无人值守」这一点。Codex 的升级提示框需要人按键，直接造成 `worker_spawn_failed`；Claude Code 的后台升级在会话运行中改写安装目录，与会话的生命周期冲突。两者都改为手动升级并写进 LINUX.md。执行模型的响应速度决定任务能否在工单时限内完成：同一张工单用 gpt-6.2-sol 一小时没走完，换成 deepseek-v4.1-flash 与 glm-5.4 后不到 7 分钟交付。GitLab 的事件进不了内网服务器，需要用户先决定公网入口，这一步没有改动。

### Change Stats

- **Files changed**：10（不含本记录）
- **Insertions**：281
- **Deletions**：5

| File | +Added | -Removed |
| --- | ---: | ---: |
| `LINUX.md` | 37 | 1 |
| `README.md` | 0 | 2 |
| `templates/README.md` | 24 | 2 |
| `mcp/host/README.md` | 111 | 0 |
| `mcp/host/mcp-probe.mjs` | 48 | 0 |
| `mcp/host/playwright-mcp/Dockerfile` | 21 | 0 |
| `mcp/host/playwright-mcp/playwright-mcp-stdio` | 14 | 0 |
| `mcp/host/bin/playwright-mcp` | 13 | 0 |
| `mcp/host/plane-mcp.env.example` | 8 | 0 |
| `mcp/host/bin/plane-mcp` | 5 | 0 |

### Files Modified

- `LINUX.md` — 新增宿主机 Agent CLI 配置说明（环境变量来源、Codex / Claude / OpenCode 配置位置、root 下的 Claude 限制、hc 状态上报）、关闭 CLI 升级流程、Agent 的 MCP 说明、仓库访问（Deploy Key）和 GitLab Webhook
- `README.md` — 第三节去掉 `--profile lj` 与 `LJ_API_KEY` 的说明（hc 0.1.23 的终端能拿到登录 shell 的导出）
- `templates/README.md` — Claude 的 root 限制与状态上报说明，OpenCode v2 自定义网关配置示例，Codex `--profile` 说明改为指向 LINUX.md，Codex 升级提示与 Claude Code 自动升级的处理
- `mcp/host/README.md` — Plane 与 Playwright MCP 在宿主机上的安装步骤、Agent 配置写法和注意事项
- `mcp/host/bin/plane-mcp`、`mcp/host/bin/playwright-mcp` — 两个 MCP 的宿主机入口命令
- `mcp/host/playwright-mcp/Dockerfile`、`mcp/host/playwright-mcp/playwright-mcp-stdio` — Playwright MCP 本地镜像及其 stdio 守护脚本
- `mcp/host/plane-mcp.env.example` — Plane MCP 环境变量示例
- `mcp/host/mcp-probe.mjs` — stdio MCP 探测脚本
