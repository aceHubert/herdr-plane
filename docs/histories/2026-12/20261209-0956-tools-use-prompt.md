## [2026-12-09 09:56] | Task: Herdr 模板按机器注入工具调用说明（TOOLS_USE_PROMPT）

### Execution Context

- **Agent ID**：ZCode
- **Base Model**：zai-api/GLM-5.4
- **Runtime**：macOS / Bun
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 添加一个 TOOLS-USE-PROMPT 来补充不同机器上调用工具的不同说明，例如本机优先使用 apifox-cli 和 od cli 连接远程，而 lejian_test_server 是优先使用 MCP 的，Linux 执行 CLI 不稳定。
>
> 追问（任务进行中）：作为 Herdr template 更新进去就好啦。
>
> 追问（任务进行中）：不用判断，通过环境变量配置就好了。
>
> 追问（任务进行中）：默认为空。
>
> 追问（任务进行中）：把 odr-cli --help 使用配置在 .env 中，解释 odr-cli 是 od 的别名，不允许直接调用 od。
>
> 追问（任务进行中）：.env.example 不要修改，不要把实际配置写成 example。
>
> 追问（任务进行中）：启动命令按角色配置为 3 个环境变量，不与模板一对一：合并成一个表格来做说明。

### Changes Overview

- **Scope**：模板渲染与安装（`src/herdr-templates.ts`、`scripts/install-herdr-templates.ts`）、四份 Herdr 角色模板、文档（`README.md`、`install.sh` 注释）及单元测试。
- **Key Actions**：
  - `src/herdr-templates.ts`：新增 `TOOLS_USE_PROMPT_ENV_KEY` 与 `resolveToolsUsePrompt`（去首尾空白，未配置返回空串）。`renderHerdrTemplate` 增加第三个参数 `toolsUsePrompt`，默认空串；正文里独占一行的 `{{TOOLS_USE_PROMPT}}` 在有值时换成说明内容并保留前后空行，为空时连同其后一个空行一起剔除。行内出现的同名文本与其他正文不动。
  - `scripts/install-herdr-templates.ts`：从合并后的配置（进程环境变量 > `.env.local` > `.env`）读取 `TOOLS_USE_PROMPT` 传给渲染。未配置时不报错也不提示。
  - 四份模板（`plane-worker`、`app-worker`、`review-worker`、`merge-reviewer`）在开场说明之后、第一个小节之前各加一行 `{{TOOLS_USE_PROMPT}}`。
  - `.env.example` 没有改动：使用方要求不要把各机器的实际配置写进示例文件。
  - 文档：`README.md` 第三节「Agent 启动配置」里，3 个启动命令变量的列表与 `TOOLS_USE_PROMPT`（默认空，未配置不报错）合成一张表，其余正文没有另加说明；`install.sh` 头部注释补一行。
  - 上一个任务（提交 `0fd5278`）补的说明文字一并收拢，只改措辞：`README.md` 第七节的 `MAX_WORKING_SECONDS`、`STALL_RELEASE_SEC`、`STALL_MAX_SECONDS` 三行各缩成一句；`docs/database.md` 把停摆那段并进 `stalled_seconds`、`stall_since` 两列的说明；`docs/notify.md` 把停摆那段并成一句，接在原有段落后面。
  - 本机 `.env`（Git 忽略）：在 `MERGE_REVIEWER_COMMAND` 之后写入本机的值。Apifox 优先用 `apifox` CLI；OpenDesign 用 `odr-cli`，它是 `od` 的别名，用法见 `odr-cli --help`，帮助里写的 `od` 一律写成 `odr-cli`，不允许直接调用 `od`；两项都是 CLI 确实不可用时才改用对应的 MCP。
  - 验证：`bun x tsc --noEmit -p .`、`bun run check` 均退出 0；`bun run test` 191 通过、1 跳过（只在 Linux 上运行的 systemd 校验）、0 失败，改动前为 189 通过。写入本机 `.env` 之前，用它渲染到临时目录，四份产物与 `~/.config/herdr-core/templates/` 下已安装的模板用 `cmp` 比对逐字节一致；写入后再渲染，四份模板各出现一次说明，没有残留占位符。`odr-cli --help` 在登录 shell 里退出 0，输出的用法以 `od` 为命令名。最后几次只改了 Markdown 与本机 `.env`，没有重跑测试。
  - 没有做的事：没有运行 `bun run templates`，本机已安装的模板没有变化；服务器上的 `.env` 与模板没有同步。

### Design Intent (Why)

模板不判断机器。同一份模板会装到多台机器上，机器之间的差异放进各机器自己的 `.env`，和启动命令用同一套「`{{变量}}` 占位、安装时替换」的机制与同一套优先级，不引入第二个配置来源，也不用在模板里写主机名。

默认为空，这是使用方的要求。未配置时的渲染结果与改动前逐字相同，已有的 `.env` 不需要改，服务器下次部署不会因为缺这个变量而失败，现有 Agent 的行为也不会悄悄改变。

占位符要求独占一行。模板正文里有需要原样保留的 `{{...}}`（例如 command 的写法示例），替换用整行锚定的正则而不是对正文做全局替换，行内出现的 `{{TOOLS_USE_PROMPT}}` 也不会被替换。

推荐值用双引号包起来、换行写成 `\n`。实测 dotenv 18 的 `parse` 对双引号值展开 `\n`，对不加引号的值不展开；反引号、`#`、`$` 在双引号值里都原样保留。安装脚本用的是 `dotenv.parse`，不做变量展开，说明文字里出现 `$` 不会被改写。

占位符加进了四份模板而不只是执行角色。每个会话只加载自己那一份模板，验收与合并审核角色在服务器上同样不该去用不稳定的 CLI。

说明文字由各机器自己配置，仓库里不放推荐值。使用方要求不要把实际配置写进 `.env.example`，曾加在那里和 `templates/README.md` 里的几版都已去掉，两个文件最终没有改动；本机的值只在本机 `.env` 里，服务器的值要在那台机器的 `.env` 里配。曾建议服务器的说明写明「没有对应 MCP 时才用 CLI，只做只读查询，失败不重试」，因为 `mcp/host/README.md` 里服务器只有三个 MCP、没有 Apifox 的；这只是建议，没有写进仓库。

`od` 只能通过别名 `odr-cli` 调用，这是使用方的要求。本机 `~/.bash_profile` 里 `odr-cli` 是一个 shell 函数，带上远程 daemon 的地址再执行 `od` CLI；`odr-cli --help` 输出的用法仍以 `od` 为命令名，所以说明里除了「`odr-cli` 是 `od` 的别名」，还要求把帮助里的 `od` 都写成 `odr-cli`。

文档按使用方的要求从简，写成表格，不另起段落解释。这个变量的说明前后改了四次位置和形式：先在 `README.md` 第三节加一段，再改成第七节配置表里的一行，`templates/README.md` 里也先后写过一段和一张表；使用方最后定在 `README.md` 第三节，并要求和 3 个启动命令变量合成一张表，其余几处都已去掉，`templates/README.md` 最终没有改动。`LINUX.md`「Agent 的 MCP」末尾曾加一句，被使用方去掉，这个文件最终没有改动。同样的要求适用于上一个任务里补的说明文字，本次一并收拢，含义没有变。

### Change Stats

- **Files changed**：11（不含本记录）
- **Insertions**：115
- **Deletions**：18

| File | +Added | -Removed |
| --- | ---: | ---: |
| `tests/herdr-templates.test.ts` | 70 | 0 |
| `src/herdr-templates.ts` | 19 | 2 |
| `README.md` | 10 | 7 |
| `scripts/install-herdr-templates.ts` | 4 | 2 |
| `docs/database.md` | 2 | 4 |
| `templates/herdr/plane-worker.md` | 2 | 0 |
| `templates/herdr/app-worker.md` | 2 | 0 |
| `templates/herdr/review-worker.md` | 2 | 0 |
| `templates/herdr/merge-reviewer.md` | 2 | 0 |
| `docs/notify.md` | 1 | 3 |
| `install.sh` | 1 | 0 |

统计以任务开始后的提交 `0fd5278` 为基准（任务进行中上一个任务被提交），即 `git diff --numstat` 的未暂存部分。本机 `.env` 不在统计内。

### Files Modified

- `src/herdr-templates.ts` — 工具调用说明的环境变量名与读取函数；渲染时处理正文里独占一行的占位符
- `scripts/install-herdr-templates.ts` — 读取 `TOOLS_USE_PROMPT` 并传给渲染
- `templates/herdr/plane-worker.md`、`app-worker.md`、`review-worker.md`、`merge-reviewer.md` — 开场说明之后加一行 `{{TOOLS_USE_PROMPT}}`
- `README.md` — 第三节「Agent 启动配置」里 3 个启动命令变量的列表与 `TOOLS_USE_PROMPT` 合成一张表；第七节里上一个任务加的三行各缩成一句
- `docs/database.md` — 停摆那段并进 `stalled_seconds`、`stall_since` 两列的说明
- `docs/notify.md` — 停摆那段并成一句，接在原有段落后面
- `install.sh` — 头部注释补充 `TOOLS_USE_PROMPT`
- `tests/herdr-templates.test.ts` — 新增：占位符替换与剔除、特殊字符原样保留、文件末尾的占位符、四份内置模板各有一处；安装级用例覆盖未配置与配置两种结果
