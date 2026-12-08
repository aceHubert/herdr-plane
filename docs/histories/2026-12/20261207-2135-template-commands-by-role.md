## [2026-12-07 21:35] | Task: Herdr 模板启动命令改为按角色配置的 3 个变量

### Execution Context

- **Agent ID**：ZCode
- **Base Model**：zai-api/GLM-5.4
- **Runtime**：macOS / Bun
- **Git User**：hubert <hubert@lejian.com>
- **Branch**：main

### User Query

> 把环境变量中配置的 command 重构，不按 template 一对一，plane-worker 和 app-worker 合并为 execution-worker-command，另外 2 个保持 review-worker-command 和 merge-reviewer-command。
>
> 追问（任务进行中）：3 个变量都传给模板，便于后期自定义模板时自定义选择。
>
> 追问（任务进行中）：使用 envsubst 替换可以吗？

### Changes Overview

- **Scope**：模板渲染与安装脚本（`src/herdr-templates.ts`、`scripts/install-herdr-templates.ts`）、配置与示例（`src/config.ts`、`.env.example`）、角色模板（`templates/herdr/*.md`）、文档（`README.md`、`templates/README.md`、`install.sh` 注释）及单元测试（`tests/herdr-templates.test.ts`、`tests/config.test.ts`）。
- **Key Actions**：
  - 启动命令由 4 个 `*_TEMPLATE_COMMAND` 改为 3 个：`EXECUTION_WORKER_COMMAND`（`plane-worker` 与 `app-worker` 共用）、`REVIEW_WORKER_COMMAND`、`MERGE_REVIEWER_COMMAND`。选择模板名的 `DEFAULT_TEMPLATE` 等 4 个 `*_TEMPLATE` 不变。
  - `src/herdr-templates.ts`：删除按模板名的映射（`ROLE_PAIRS`、`TEMPLATE_COMMAND_ENV_MAP`、`resolveTemplateCommandEnvKey`、`resolveRequiredTemplateCommand`）。新增 `COMMAND_ENV_KEYS`、`resolveRequiredCommand`（校验单个变量）、`readTemplateCommand`（只读 frontmatter 内的 `command`，不会误取正文里同名的行）和 `resolveTemplateCommand`（把 `command` 里的 `{{变量名}}` 替换成环境变量里的启动命令）。
  - `scripts/install-herdr-templates.ts`：所有模板统一走 `resolveTemplateCommand`，原先「未登记的模板原样安装」分支并入同一流程；报错带上模板文件名，提示语列出 3 个变量名。
  - 4 份模板的 `command:` 占位符改为新变量名；`.env.example`、两份 README 与 `install.sh` 注释同步。
  - 本机 `.env`（Git 忽略，值未改）：`DEFAULT_TEMPLATE_COMMAND` 改名为 `EXECUTION_WORKER_COMMAND`；`APP_TEMPLATE_COMMAND` 的值与它完全相同，删除；另外两个键改名。
  - 验证：`tsc --noEmit` 与 `bun run check` 退出 0；`bun run test` 184 通过、0 失败、1 跳过（跳过的是只在 Linux 上运行的 systemd 校验），共 185 例，模板测试由 3 例增至 7 例。用本机 `.env` 渲染到临时目录，与 `~/.config/herdr-core/templates/` 下 4 份已安装模板用 `cmp` 比对，逐字节一致。改 `.env` 之前用旧键名运行安装脚本：退出 1，逐个模板报出缺失的变量，没有写出文件。

### Design Intent (Why)

`plane-worker` 与 `app-worker` 都是执行角色，两份模板各占一个启动命令变量并没有多出表达力，合成一个 `EXECUTION_WORKER_COMMAND`；另两个变量改用与模板相同的名字，去掉 `TEMPLATE` 这一层。

追问要求 3 个变量对每份模板开放、由自定义模板自己选。原来的「模板名 → 变量」映射表做不到这一点：新模板必须先登记才认得。改成模板在自己的 `command` 里写占位符，安装脚本只负责替换和校验，以后新增模板不需要改脚本。不写占位符的 `command` 仍原样安装，和原先对额外模板的处理一致；占位符也可以和别的参数组合。

校验按「模板实际引用到的变量」做，没有改成预先要求 3 个变量全部配置。原实现只校验源目录里实际存在的模板，用 `--src` 只装一部分模板时行为保持不变。

没有保留旧键名的兼容。被去掉的正是那套映射，留兼容等于再维护一张旧表。仍用旧键名的 `.env` 运行安装脚本时会逐个模板报出缺哪个变量并中止，已安装的模板不受影响，守护进程运行时不读这些变量，无需重启。

没有采用 `envsubst`。本机实测：它只认 `$VAR` 和 `${VAR}`，不认模板现在用的 `{{VAR}}`；变量缺失时替换为空串且退出 0，缺失校验仍然要写在 TypeScript 里；不限定变量名时会连正文里的 `$HOME` 一起替换。它也不随 macOS 提供（本机那份来自 Homebrew 的 gettext），会让只依赖 bun 的 `install.sh` 多一个外部依赖。它能替代的只有一行 `String.replace`。

### Change Stats

- **Files changed**：13（不含本记录）
- **Insertions**：308
- **Deletions**：200

| File | +Added | -Removed |
| --- | ---: | ---: |
| `src/herdr-templates.ts` | 63 | 38 |
| `scripts/install-herdr-templates.ts` | 16 | 21 |
| `src/config.ts` | 5 | 4 |
| `templates/herdr/plane-worker.md` | 1 | 1 |
| `templates/herdr/app-worker.md` | 1 | 1 |
| `templates/herdr/review-worker.md` | 1 | 1 |
| `templates/herdr/merge-reviewer.md` | 1 | 1 |
| `.env.example` | 9 | 6 |
| `README.md` | 9 | 6 |
| `templates/README.md` | 8 | 7 |
| `install.sh` | 4 | 3 |
| `tests/herdr-templates.test.ts` | 182 | 107 |
| `tests/config.test.ts` | 8 | 4 |

统计以任务开始时的工作区为基准，不含任务开始前已有的未提交改动（`install.sh` 只计入两处注释的变化）。

### Files Modified

- `src/herdr-templates.ts` — 启动命令变量清单、单变量校验、读取 frontmatter 的 command、按占位符解析启动命令
- `scripts/install-herdr-templates.ts` — 所有模板按占位符解析后渲染，报错带模板文件名
- `src/config.ts` — 导出 3 个启动命令常量，替换原 4 个
- `templates/herdr/plane-worker.md`、`app-worker.md` — `command:` 改为 `{{EXECUTION_WORKER_COMMAND}}`
- `templates/herdr/review-worker.md` — `command:` 改为 `{{REVIEW_WORKER_COMMAND}}`
- `templates/herdr/merge-reviewer.md` — `command:` 改为 `{{MERGE_REVIEWER_COMMAND}}`
- `.env.example` — 4 个命令键合并为 3 个，补充占位符说明
- `README.md` — 第三节改为 3 个变量及占位符用法
- `templates/README.md` — 同步变量清单与自定义模板的写法
- `install.sh` — 两处注释改为新变量名
- `tests/herdr-templates.test.ts` — 重写：内置模板取各自的变量、自定义模板任选变量、字面 command、不支持与缺失的报错、安装失败不留半成品、优先级与备份
- `tests/config.test.ts` — 导出脚本改为 3 个常量，补充默认值与去空白的断言
