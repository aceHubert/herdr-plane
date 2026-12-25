# 主控 + Worker 执行架构（替换 review-worker 验收循环）

状态：2026-12-25 里程碑 1–4 均已完成，test-pr 端到端联调通过，计划已归档。

## 目标

- 每个工单绑定由一个**主控**会话负责：读需求、拆任务、派发 Worker、独立验收、Git 交付（提交、推送、建 MR）与 Plane 状态回写。主控不改业务代码。
- **Worker** 只在工单 worktree 内按分配范围执行 `read` / `write` / `verify` 任务，结果用 `[ORCH_RESULT]` 回报主控。单个工单下的 Worker 数量不设上限。
- 内置 `plane-default-worker`（通用）和 `plane-app-worker`（App 与模拟器隔离）两个 Worker 模板。用户自建模板文件即可加入可派发列表，无需改代码。
- 删除 `review-worker` 模板及其轮次、尝试、定时器、`select-reviewer` 协议。验收由主控完成，复杂任务可另派 `verify` 模式的 Worker。
- `merge-reviewer` 及独立审核与自动合并流程保持不变，模板改名为 `plane-merge-reviewer`。

## 范围

- 包含：主控模板、Worker 模板改写、模板发现与派发 CLI（`herdr-ctl dispatch`）、调度器启动与评论注入目标改为主控、验收记录简化、配置项调整、面板与文档同步、测试更新。
- 不包含：GitLab Webhook 的触发规则、独立合并审核的裁决和出口命令。联调追加范围包括 Plane Webhook 和巡检的入队条件、绑定命名及会话归属校验。

## 现状

| 环节 | 当前实现 |
| --- | --- |
| 启动 | `ensureBindingRepo` 按仓库目录特征设置 `is_app`，`dispatchWorking` 据此选 `plane-worker` / `app-worker` 和并发池（App 池默认 1），以 `buildDevPrompt` 作为首条任务启动开发主会话。 |
| 开发 | 主会话亲自开发、提交单个 commit。 |
| 验收 | 主会话 `hc run` 拉起 `review-worker` 子终端，经 `herdr-ctl review request/start-timer/verify/start-fix/record-commit/record-error/replace-attempt` 推进轮次，报告落盘 `artifacts/<id>/report-*.md`。 |
| MR 评论 | `buildMrReviewBatchPrompt` 注入主会话，按 `batch-scope`、`select-reviewer` 复用 reviewer 闭环。 |
| 交付 | `prepare-delivery` → `git push` → `herdr-ctl mr create` → `record-delivered`。 |

`review_protocol.ts`（2492 行）中有大量代码服务于 reviewer 轮次协议（请求、定时器、去重校验、替换尝试、选 reviewer）。`state.json` 的交付、批次、空闲窗口、续接记录和 `auto_review` 部分仍被 Bun 与 `merge-reviewer` 使用，需保留。

## 新架构

```text
Bun 调度器 ──hc run──▶ 主控 plane-main-40ea65（每工单一个，占一个并发槽）
                          │  hc run / hc send（label: plane_binding=<id>, orch=<job>, orch_access=<mode>）
                          ├─▶ w-write-6a938e     plane-default-worker write   （src/server/**）
                          ├─▶ w-write-0a512f     plane-app-worker write   （ios/**）
                          └─▶ w-verify-3e12d7    plane-default-worker verify  （复杂改动的独立复核，可选）
Worker ──hc send [ORCH_RESULT] job=… rev=… outcome=…──▶ 主控
```

### 角色与权限

| 角色 | 可以做 | 不可以做 |
| --- | --- | --- |
| 主控 | 读 Plane 工单并改状态；拆分与派发；只读检查和运行测试；验收；`git add/commit/amend/push`；`herdr-ctl review/mr` 交付命令；向 MR 回复 | 修改 worktree 内文件内容；切分支或重建 worktree |
| Worker `write` | 修改分配到的文件范围；运行构建与测试 | 提交、推送、写 Plane / GitLab；改动范围外的文件 |
| Worker `read` / `verify` | 只读分析；运行检查；给出带证据的结论 | 任何写入；替作者修复 |

Git 状态只有主控一个写入者，避免多个 Worker 并发操作同一 worktree 的 index。同一文件同一时刻只分给一个 `write` Worker，由主控在派发时声明文件归属。

### 模板与发现

- 模板仍放在 `templates/herdr/`，由 `bun run templates`（`scripts/install-herdr-templates.ts`）渲染安装到 `~/.config/herdr-core/templates/`。
- 所有内置模板统一以 `plane-` 开头：新增 `plane-orchestrator.md`（主控）；`plane-worker.md` 改名 `plane-default-worker.md` 并改写为通用执行 Worker；`app-worker.md` 改名 `plane-app-worker.md` 并改写为 App 执行 Worker；`merge-reviewer.md` 改名 `plane-merge-reviewer.md`（正文只删 `review-worker` 提及）；删除 `review-worker.md`。自建模板名不限。
- Worker 模板在 frontmatter 的 `description` 开头声明 `plane-worker[read,write,verify] <职责与边界>`，写法同 orchestrator 技能的 `orchestrator[...]`。前缀不同，orchestrator 的 `dispatch.py list` 不会列出这些模板，`herdr-ctl dispatch list` 也只认 `plane-worker[...]`，两边互不干扰；没有前缀的其他模板不参与派发。
- 自建模板：放在 Git 忽略的 `templates/herdr/local/*.md`，同一安装脚本渲染；直接写进 `~/.config/herdr-core/templates/` 且带前缀的模板同样会被发现。新增 `templates/examples/custom-worker.md` 作为起点。
- 发现以 `hc templates --json` 实时结果为准。主控按任务涉及的端和模板职责描述选择模板，调度器不再预选 Worker 模板。

### 模板调度命令：`herdr-ctl dispatch`

主控只通过这条命令查找和启动 Worker，不直接 `hc run` 模板。程序不关心模板文件名，只看 `hc templates --json` 返回的 `description` 是否以 `plane-worker[<模式>]` 开头，所以内置、自建模板的名字都没有格式要求。行为移植自 orchestrator 技能的 `dispatch.py`，改写为 TypeScript 放进 `herdr-ctl`，守护进程部署不依赖技能安装路径，并能带上工单标签。

| 子命令 | 作用 |
| --- | --- |
| `herdr-ctl dispatch list` | 实时读取 `hc templates --json`，列出带 `plane-worker[...]` 前缀且没有加载错误的模板：`name`、允许模式、职责描述（JSON）。 |
| `herdr-ctl dispatch children` | 列出调用者（`$HC_TERMINAL_ID`，即主控）名下存活的直属 Worker：address、name、模板、`orch` job、`orch_access`、状态，供复用判断。 |
| `herdr-ctl dispatch run <template> <mode> --binding <id>` | 重新校验模板在 `list` 结果内且支持该模式；从标准输入读任务；拼接 Worker 协议，首行 `job=<job> rev=1 parent=<主控> role=<role> access=<mode> hc_delegate=no`；以 `hc run --bg --json --parent <主控> --cwd <worktree> --label plane_binding=<id> --label orch=<job> --label orch_access=<mode>` 启动；名称 `w-<mode>-<hash>`，每次独立生成，重名时重新抽取；返回 address、name、job 与 `first_message`。 |

- 续派、返修、复验不经过本命令，主控直接 `hc send <address>`，与 orchestrator 技能一致。主控模板写明首行格式：`job=<原 job> rev=<上一条已核实 [ORCH_RESULT] 的 rev + 1> parent=<主控> role=<原 role> access=<原 access> hc_delegate=no`，不得改变 access；rev 由主控按派发记录维护。Worker 协议要求只接受同一 job 的更高 rev，过期轮次直接忽略。
- `--binding` 用来取 worktree、ident 和标签，命令校验调用者就是该工单的主控终端（与 `work_bindings.hc_session` 一致），防止 Worker 自行派发。
- Worker 协议文本放在 `templates/protocol/worker-protocol.md`，以 Bun 文本导入随 `herdr-ctl` 和守护进程打包，由 `dispatch run` 附加，模板正文不必重复。
- Worker 不再下派（`hc_delegate=no`），层级固定两层，便于回收与展示。
- 总数和同时执行数都不设上限，也不提供上限配置。代码中不加计数校验，主控模板只要求按依赖拆分最少的独立任务。

### 主控工作流（首次交付）

1. 核对 worktree 路径、分支和起始提交；读 Plane 工单与引用 Pages，置 `In Progress`。
2. 拆分任务并声明文件归属，`dispatch children` 优先复用（`hc send` 续派），否则 `dispatch run` 新建；并行派发独立任务，有依赖的等上游结果后再派。
3. 结束当前轮次等待 `[ORCH_RESULT]`。收到后用 `hc get` / `hc read` 核实地址、job、rev。
4. 主控先形成单个本地提交，记录当前 HEAD 的完整 SHA，再审 `git diff origin/<trunk>`、运行仓库检查与测试。复杂改动另派 `verify` Worker（不得是作者）。不通过时把具体问题续派给原作者返修，最多 `MAX_FIX_ROUNDS` 轮。
5. 验收结论按现有机读格式（`## META / ## VERDICT / ## SUMMARY / ## ISSUES`，`Reviewer` 填主控终端 ID）写入 `<artifact_dir>/accept-r<n>.md`（批次为 `accept-<batch>-r<n>.md`，META 不含 Attempt），执行 `herdr-ctl review record-acceptance` 登记。
6. 同一轮次、SHA 和报告已登记 PASS 后，`prepare-delivery` → `git push` → `herdr-ctl mr create` → `record-delivered` → Plane 贴链接。保留空闲 Worker 供 MR 评论复用。
7. 验收无法通过（只剩仓库内修不了的阻塞，或返修达到 `MAX_FIX_ROUNDS` 仍不通过，或 Worker 反复异常）：按下一节「首次交付受阻」处理，**不推送、不建 MR**。

### 首次交付受阻

替换现在「`--verdict fail --needs-human` 仍推送并创建需人工审查 MR」的做法。

- **主控**：在本地形成单个提交（工作区保持干净），把阻塞原因、验证证据和人工处理条件写进验收报告，执行新命令 `herdr-ctl review block --dir <artifact_dir> --sha <SHA> --report <report_path> --reason "<原因>"`，再在 Plane 工单下评论阻塞原因与本机 worktree 路径（Plane 状态保持 `In Progress`），然后结束当前轮次。不执行 `git push`、`herdr-ctl mr create`。
- **`herdr-ctl review block`**：校验 HEAD 与 SHA 一致、工作区干净，向 `state.json` 写入 `phase=blocked`、SHA、报告与原因。
- **Bun**：对账发现 `phase=blocked` 后把绑定置为新状态 **`blocked`**（`needs_human=1`，`fail_reason` 取阻塞原因），发送新通知事件 `delivery_blocked`。随后按 `WORKER_IDLE_TIMEOUT_SECONDS` 保留主控供人工 `hc attach`，到期归档日志并回收主控与 Worker 树。
- **worktree 与分支只在本地**：`blocked` 加入 `ACTIVE_STATUSES`，所以同一工单重新打标签不会再入队、不会占用同一 worktree 路径；Git 回收、孤儿巡检和 `cleanupBindingWorkspace` 都跳过 `blocked`。`blocked` 不占并发槽，不计入 `MAX_WORKING_SECONDS`。
- **离开 `blocked`**：
  - 人工补齐条件后执行新命令 `herdr-ctl resume <id> [--note "<补充说明>"]`：状态回到 `working`，主控存活且空闲时用 `hc send` 续派，否则启动新主控并带上 `resume.json`（本地 SHA、历史验收报告、阻塞原因、人工说明），从本地提交接着验收和交付。
  - 人工自己接手：在该 worktree 推送分支并创建 MR，描述末行保留 `Plane-Binding: <id>`。现有 GitLab 绑定逻辑会把任何非 `merged`/`closed` 的绑定转为 `mr_open`，无需新代码。
  - 放弃：`herdr-ctl clean <id>` 转 `closed` 并回收 worktree；`herdr-ctl retry <id>` 清现场后重新排队。
- **面板与控制台**：新增 `blocked` 状态的计数、筛选和颜色，行内显示阻塞原因、本地 worktree 路径与 `herdr-ctl resume <id>` 复制按钮。

### MR 评论返修批次受阻

已有 MR 的评论返修批次，本批验收无法通过时同样转为 `blocked`，不推送。

- **主控**：保留本批本地提交与报告，执行 `herdr-ctl review fail-mr-fix`（沿用现有命令，`state.json` 记录批次失败），再用 `herdr-ctl mr comment` 在原 MR 下以 `[Agent]` 回复阻塞原因与人工处理条件，结束当前轮次。不执行 `git push`，原 MR 保持上一次推送的内容。
- **Bun**：对账发现批次失败后把绑定从 `working` 置为 `blocked`（`needs_human=1`），发送 `delivery_blocked` 通知，按空闲窗口保留并回收终端，worktree 与本地提交保留。
- **MR 评论可继续修改**：`blocked` 且有 `mr_iid` 的绑定继续接收 GitLab 事件。
  - 新的 `@plane <修改意见>` 照常入库、聚合，开启新批次：状态回到 `working`，主控存活就续派，已回收就按 `resume.json` 启动新主控。新批次在本地已有提交之上继续修改，差异基线沿用最近一次可信 `PASS`（没有则为整个 MR）。本批通过后一并推送原 MR，`finish-mr-fix` 后回到 `mr_open`，由人工评论触发的批次通过后解除 `needs_human`（与现有规则相同）。
  - 人工在 GitLab 合并或关闭 MR 时，照常走 `merged` / `closed` 收口，回收 worktree（有未推送提交时按现有规则保留现场）。
  - `@plane resume` 在 `blocked` 下不生效（本地有未推送提交，不满足恢复检查），日志 `[auto-review-resume]` 写明原因。改用 `@plane <修改意见>` 或 `herdr-ctl resume <id>`。
  - 自动合并只处理 `mr_open`，`blocked` 绑定不会被 `merge-reviewer` 接手。
- **代码改动点**：下列按 `status = 'mr_open'` 过滤的位置要同时接受 `status = 'blocked' AND mr_iid IS NOT NULL`：评论入库与聚合派发（`src/orchestrator.ts` 的 `reconcileAndDispatchMrOpen`，约 821 行）、GitLab 主动拉取（`src/gitlab.ts` 约 952、991 行）、MR 合并与关闭处理、`src/sync.ts` 的对账查询。`src/auto-review-resume.ts` 保持只认 `mr_open`。

两种受阻的区别只在有没有 MR：首次交付受阻没有 MR，只能用 `herdr-ctl resume`、人工建 MR 或 `clean`/`retry` 离开；评论批次受阻有 MR，还可以继续用 MR 评论驱动返修。

### MR 评论批次与续接

- Bun 把评论批次注入主控（原逻辑注入 `plane-worker`，只换目标会话和提示词）。主控续派原 Worker 返修，验收后追加提交、推送原 MR、`[Agent]` 回复，执行 `finish-mr-fix`；不通过则 `fail-mr-fix`，不推送，绑定转 `blocked`（见「MR 评论返修批次受阻」）。
- `batch-scope` 的 `reuse_pass` 判断保留（仅回复无代码改动时跳过验收）。
- 空闲窗口到期时 Bun 回收主控及整棵 Worker 树（`cleanupBindingTerminals` 已按子树回收）。后续评论启动新主控，提示中带 `resume.json` 记录的 MR、SHA 与历史验收报告。
- `merge-reviewer` 的 `request-changes` 同样注入主控，不改其模板与判定。

### `review_protocol.ts` 与 CLI 取舍

| 保留 | 删除 | 新增 |
| --- | --- | --- |
| `state.json` 读写、`prepare-delivery`（只接受已登记 PASS，移除 `--verdict` 和 `--needs-human`）、`record-delivered`、批次 `start/finish/fail`、`batch-scope`、`inspect`、空闲窗口、续接记录、`auto_review` 全部、报告解析与日志归档 | `request`、`start-timer`、`timer-worker`、`verify`、`start-fix`、`record-commit`、`record-error`、`replace-attempt`、`select-reviewer`、`cleanup-reviewer` 及对应状态字段 | `record-acceptance`：校验报告 META 与当前 HEAD、轮次，写入 `state.json`，供 `prepare-delivery`、`batch-scope` 和面板读取；`block`：登记首次交付受阻 |

`inspect` 改为按「已派发 Worker 与 rev、最后一次验收记录、HEAD」给出续接动作。

### 去掉 is_app 与模拟器并行

现在调度器按仓库目录特征把工单判为 App（`is_app=1`）或普通仓，据此选择 `app-worker` / `plane-worker`，App 工单走并发 1 的独立池，收尾时才回收模拟器。新架构去掉这层判断：一个工单可能同时涉及多端，选哪个 Worker 由主控按任务决定，模拟器可以并行（多台已有设备各自持锁使用）。

- **调度**：`dispatchWorking`、`reconcileAndDispatchMrOpen` 与面板只用一个并发池 `MAX_CONCURRENT`。原来用 `is_app IS NULL` 表示「仓库尚未解析」，改为每次派发前调用 `ensureBindingRepo`（现有逻辑已在派发前调用一次），解析失败照旧置 `failed`。
- **端提示**：`detectAppPlatforms` 保留，只写 `platform_hint`（如 `iOS/Android`、`Flutter-App`、`General`），作为主控首条任务里的「仓库检测到的端」和面板展示，不参与调度。
- **不再新建模拟器**：Worker 不创建临时模拟器，只使用本机已有的模拟器和设备。临时模拟器回收失败会残留占用大量磁盘，而且每次新建都会丢失登录等应用状态。`cleanupTempSimulators` 及各处调用随之删除；旧版本残留的 `ci-<ident>` 模拟器由人工用 `xcrun simctl delete` 清理一次。
- **`plane-app-worker` 模板新增「设备锁 + 占用即阻塞」规则**，各端统一：
  - **可用设备**：iOS 用 `xcrun simctl list devices` 中已有的模拟器（按 UDID），Android 用已有 AVD（按 AVD 名）或已连接设备（按 serial），HarmonyOS 用 `hdc list targets` 中的目标，真机按 serial。不新建、不删除、不擦除（`simctl erase`、`-wipe-data`）设备，Android 也不用 `-read-only`，保证登录状态保留。
  - **取锁**：使用前执行 `mkdir ~/.local/share/herdr-queue/device-locks/<平台>-<设备标识>`（原子操作），在目录内写入 binding、Worker 终端 ID 和是否由本 Worker 启动。锁已存在时用 `hc get` 核对持有者终端，仍存活即视为占用；持有者已不存在可清除后重取。
  - **使用**：只操作已持锁的设备，所有命令显式指定设备（`-destination id=<UDID>`、`adb -s <serial>`、`hdc -t <target>`）。设备未启动时可以启动（iOS `simctl boot`，Android 不带 `-read-only` 启动对应 AVD）。
  - **释放**：测试结束（无论成败）时，本 Worker 启动的设备正常关机（`simctl shutdown`、`adb -s <serial> emu kill`），状态保留在设备里；原本已在运行的设备保持运行。最后删除锁目录。Bun 回收工单时一并删除该工单遗留的锁。
  - **占用或不可用**：没有可取锁的设备、目标平台没有可用设备，或启动失败时，不等待、不动别人持有的设备、不新建设备、不修改机器环境。先完成不依赖设备的构建和单测，再输出 `[ORCH_RESULT] outcome=blocked`，结论写明 `device_busy` 或 `device_unavailable`、平台、尝试过的设备和已完成的检查。
- **主控处理**：收到设备阻塞后按「只剩仓库内修不了的阻塞」处理，不重复派发同一设备测试，直接走受阻流程，绑定转 `blocked`（首次交付执行 `review block`，评论批次执行 `fail-mr-fix`）。阻塞原因写入报告和 Plane / MR 回复。设备空闲后人工执行 `herdr-ctl resume <id>`，主控只需重派设备测试并重新验收。
- **涉及文件**：`src/repo.ts`、`src/orchestrator.ts`、`src/patrol.ts`、`src/cleanup.ts`、`bin/herdr-ctl.ts`（`ls` 的 app 列、删除 `clean` 里的模拟器回收）、`src/web/dashboard.ts` 与 `dashboard.html`（并发池显示一个池，平台列只显示 `platform_hint`）、`src/mod/panel.ts` 与 `src/mod/api.ts`、`src/config.ts`、`.env.example`、`README.md` 流转图里的「app 池并发 1」。

### 配置

| 配置 | 变化 |
| --- | --- |
| `ORCHESTRATOR_TEMPLATE` | 代码常量，固定为 `plane-orchestrator`，忽略同名环境变量 |
| `ORCHESTRATOR_COMMAND` | 新增，主控 `plane-orchestrator` 使用 |
| `WORKER_COMMAND` | 替换 `EXECUTION_WORKER_COMMAND`，内置 `plane-default-worker` 与 `plane-app-worker` 使用；自建模板可引用 `{{WORKER_COMMAND}}`、`{{ORCHESTRATOR_COMMAND}}` 或写死命令 |
| `MERGE_REVIEWER_COMMAND` | 不变，`plane-merge-reviewer` 使用 |
| `DEFAULT_TEMPLATE` / `APP_TEMPLATE` | 删除。调度器不再按仓库类型预选模板，主控通过 `herdr-ctl dispatch list` 自选 |
| `MAX_APP_CONCURRENT` / `MAX_GENERAL_CONCURRENT` | 合并为 `MAX_CONCURRENT`（默认 3），限制同时 `working` 的工单数，不做旧名兼容 |
| `MERGE_REVIEW_TEMPLATE` | 代码常量，固定为 `plane-merge-reviewer`，忽略同名环境变量 |
| `MAX_REVIEW_ROUNDS` | 改名 `MAX_FIX_ROUNDS`，不做旧名兼容 |
| `EXECUTION_WORKER_COMMAND`、`REVIEW_TEMPLATE`、`REVIEW_WORKER_COMMAND`、`MAX_REVIEW_SECONDS`、`MAX_REVIEW_ERRORS` | 删除，不做旧名兼容；模板里仍引用 `{{EXECUTION_WORKER_COMMAND}}` 时安装脚本按「不支持的变量」报错中止 |

`COMMAND_ENV_KEYS` 改为 `ORCHESTRATOR_COMMAND`、`WORKER_COMMAND`、`MERGE_REVIEWER_COMMAND` 三项。

`work_bindings.template` 记录主控模板。数据库结构不变，`is_app` 列保留但不再读写（与此前处理 `review_rounds` 的方式一致，不删列）。

### 其余受影响位置

- `src/db.ts`：`ACTIVE_STATUSES` 加入 `blocked`（`src/web/dashboard.ts` 里的同名常量一并改）；新增 `herdr-ctl resume`；`src/config.ts` 的 `NOTIFY_EVENT_NAMES` 与默认事件加入 `delivery_blocked`，新增 `templates/notify/delivery_blocked.md`。现有 `blocked` 通知事件表示终端等待输入，含义不同，保持不变。
- `src/patrol.ts`、`src/cleanup.ts`：按 `plane_binding` 标签识别绑定终端，孤儿回收不凭名称判定归属；工单收尾时删除本工单遗留的设备锁，删除临时模拟器回收逻辑。
- `src/mr-notify.ts`：去掉 reviewer 相关字段，通知文案改为主控验收结论。
- `src/web/`、`src/mod/`：会话树标出主控与 Worker 的模板、模式、rev；报告弹窗显示 `accept-*.md`。
- 模板改名涉及 `src/config.ts` 中的固定模板名、`src/herdr-templates.ts` 与 `bin/herdr-ctl.ts` 的注释和帮助文本、`src/mr-notify.ts` 文案、`.env.example`、`README.md`、`LINUX.md`，以及断言模板名的测试（`tests/herdr-templates.test.ts`、`tests/config.test.ts`、`tests/repo.test.ts`、`tests/auto-merge-dashboard.test.ts`）。其余测试里 `work_bindings.template` 的固定值 `"plane-worker"` 只是夹具数据，随新架构改为 `plane-orchestrator`。`review_notes.author = "merge-reviewer"`（`src/orchestrator.ts` 约 1153 行）是评论作者标识，不是模板名，保持不变，避免影响已有记录的匹配。
- `templates/herdr/merge-reviewer.md`（改名后）第 7、24、44 行与 `src/orchestrator.ts` 中 merge-reviewer 首条任务（约 1654、1661 行）：删除对 `review-worker` 的提及。
- `README.md`、`.env.example`、`AGENTS.md`、`docs/database.md`：流转图与配置说明。

## 风险

- **同一 worktree 多个写入者**：靠主控声明文件归属；Worker 只改分配范围，主控验收时用 `git status` 核对超范围改动，发现即打回。
- **设备争用**：并行度受本机已有设备数量限制，Worker 拿不到设备时报阻塞，工单转 `blocked` 等人工恢复，不会自动排队重试。若阻塞频繁，后续可在主控模板里加「同平台设备测试串行派发」的提示。
- **本机资源**：去掉 App 池后多个 App 工单可同时编译和启动模拟器，CPU、内存压力上升，靠 `MAX_CONCURRENT` 控制。
- **验收独立性下降**：原先由另一模型的 reviewer 交叉复核。缓解：`.env.example` 中 `ORCHESTRATOR_COMMAND` 与 `WORKER_COMMAND` 示例使用不同模型；复杂改动派 `verify` Worker；`merge-reviewer` 零信任闸门不变。
- **Worker 不设上限带来的资源与费用**：工单级 `MAX_WORKING_SECONDS` 按会话树计时，不随 Worker 数放大，但 token 与本机 CPU 会增加。按决定不设上限，由主控按任务拆分控制规模。
- **在途工单**：不做兼容，旧 `herdr-ctl review` 子命令直接删除。上线前由人工处理在途工单、移除 `.env` 和 `.env.local` 中的旧模板名配置并清理旧模板文件。回滚：恢复旧模板与旧版 `dist/index.js`，`state.json` 新增字段被旧版忽略。

## 里程碑

1. **模板与派发 CLI**：主控模板、两个 Worker 模板、`templates/examples/custom-worker.md`（不安装）、`templates/herdr/local/` 支持；`herdr-ctl dispatch list/children/run`；`ORCHESTRATOR_COMMAND` / `WORKER_COMMAND`。验收：`bun run templates` 安装后 `herdr-ctl dispatch list` 列出内置与自建模板，`run` 产生带标签的子终端。
2. **调度接入**：`dispatchWorking` 启动主控；首轮提示与 MR 批次提示改写；评论与 `request-changes` 注入主控；`record-acceptance`。验收：单测覆盖提示词、注入目标、验收记录校验。
3. **删除 reviewer 协议**：删 `review-worker.md`、相关 CLI 子命令与状态字段，巡检、通知、面板改造，配置弃用提示。验收：`bun run check`、`bun run test` 通过，`grep -rn review-worker src bin templates scripts` 无结果。
4. **端到端**：按 README 联调清单给测试工单打 `agent-ready`，核对主控启动、多 Worker 派发、验收记录、MR 绑定、受阻工单进入 `blocked` 且远端无分支无 MR、`herdr-ctl resume` 续接后正常交付、评论批次受阻转 `blocked` 且原 MR 未被推送、`blocked` 下新 `@plane` 评论能开启新批次并在通过后推送、`@plane` 评论返修复用 Worker、空闲回收整树、`AUTO_MERGE_ENABLED=1` 下 `merge-reviewer` 照常工作。

## 验证方式

- `bun run check`、`bun run test` 全部通过。
- `curl -fsS http://127.0.0.1:8901/healthz` 返回 `ok`。
- `hc ls --label plane_binding=<id>` 能列出该工单全部 Worker；回收后为空。

## 待确认

无。

## 进度记录

- [x] 2026-12-25 按已确认的派发、验收和恢复契约完成里程碑 1–3 的代码部分。
- [x] 里程碑 1 已在临时目录验证模板渲染和 local/ 安装，使用隔离队列和模拟 hc 验证派发。已核对本机 hc 字段，`ls --all --json` 缺少标签时由 `get --json` 补查。
- [x] 里程碑 2 已覆盖主控提示与单一并发池、验收登记、交付受阻、人工续接、原 MR 评论返修和失败回滚。
- [x] 里程碑 3 已移除旧验收流程，同步巡检、设备锁、通知和面板。构建与类型检查通过，`bun run test` 共 260 项通过、1 项跳过、0 项失败。本机未安装 `systemd-analyze`。
- [x] 2026-12-25 已安装本机模板。针对联调中主控误用工具默认工作区的问题，在首次开发、评论返修、独立审核打回、空闲回收后重启及受阻续接提示中统一写明绑定对应的 Plane 工作区 slug。已验证配置别名和工作区缺失场景。全量测试 263 项通过、1 项跳过、0 项失败，重装并重启后健康检查返回 `ok`。
- [x] 2026-12-25 新增 `herdr-ctl stop <id> [--reason "..."]`。排队绑定直接关闭，执行中的绑定先归档、回收主控和 Worker，再转为可续接的 `blocked`。保留工作树和本地修改，不发交付受阻通知。全量测试 271 项通过、1 项跳过、0 项失败。重装后实测停止绑定 19，确认本地提交和远端分支均未变化。
- [x] 2026-12-25 Webhook 和巡检共用入队白名单。已验证状态 ID 回查、解析失败、同编号重新入队、新旧绑定重试、MR 匹配、工作树回收和会话归属。构建及类型检查通过，全量测试 274 项通过、1 项跳过、0 项失败。重装并重启后健康检查返回 `ok`，旧绑定 19 仍为 `blocked`，分支、工作树和主控名未变。
- [x] 2026-12-25 更新主控、Worker 和独立审核的会话命名。已验证旧会话兼容、长编号、跨绑定标签隔离、存活及已退出终端重名、两端会话树省略重复模式。构建与类型检查通过，276 项测试通过、1 项跳过、0 项失败。已安装面板、守护进程和 CLI，重启后健康检查返回 `ok`。
- [x] 2026-12-25 改为独立随机后缀，取消序号与按绑定字段推算名称。已验证连续冲突、旧绑定、重试、续接、工作树回收和审核归属。构建与类型检查通过，277 项测试通过、1 项跳过、0 项失败。已重装守护进程及 CLI，重启后健康检查返回 `ok`。
- [x] 2026-12-25 独立合并审核改用 `mr-verify-<hash>`。保留历史审核终端的识别和回收，确认不会误收 `w-verify-` Worker。构建与类型检查通过，278 项测试通过、1 项跳过、0 项失败。已重装守护进程和 CLI，重启后健康检查返回 `ok`。
- [x] 2026-12-25 里程碑 4 已由主控确认 test-pr 端到端联调通过。提交前复核 `bun run check` 通过，`bun run test` 共 278 项通过、1 项跳过、0 项失败。跳过项为本机缺少 `systemd-analyze` 的 Linux 服务校验。

## 决策记录

- 已确认：仅 `backlog`、`unstarted`、`triage` 允许新入队。无法确定状态分组时记录 `[plane-skip]`，不得派发。
- 已确认：使用 `crypto.randomBytes(3)` 独立生成六位小写十六进制后缀。分支和工作树共用一份，主控另取一份。入队时一次性写入，已有绑定、重试、续接和空闲回收后重启都保留库中原值。
- 已确认：主控为 `plane-main-<hash>`。Worker 每次派发独立生成 `w-<mode>-<hash>`，job 与名称一致。独立审核每次启动独立生成 `mr-verify-<hash>`。按 `hc ls --all --json` 实际名称判重，连续 5 次冲突则报错，不追加序号。会话归属按 `plane_binding` 标签核对。

- 已确认：`git commit/amend/push` 与 MR 交付由主控执行（沿用现在 `plane-worker` 主会话承担的职责），Worker 不提交、不推送。
- 已确认（暂定）：Worker 的总数和同时执行的任务数都不设上限，不加配置项，主控模板也不写并发数约束，由主控按任务依赖决定并行度。orchestrator 技能的「默认最多同时执行 3 个」只是提示词约束，本方案暂不采用，后续需要时再加到主控模板里。
- 已确认：自建模板放在 `templates/herdr/local/*.md`，加入 `.gitignore`，由 `scripts/install-herdr-templates.ts` 与内置模板一起渲染安装；`templates/examples/custom-worker.md` 作为起点随仓库提交。
- 已确认：`merge-reviewer` 模板与首条任务里删除所有 `review-worker` 字样（它本来不知道 review-worker 是谁）。零信任规则保留为不点名的写法：结论只来自 MR、worktree 代码和亲自运行的检查，不读取 artifacts 中的验收结论，合并摘要只写自己的审核结论。
- 已确认：在途工单不做兼容处理，由人工在上线前准备。
- 已确认：所有内置模板名以 `plane-` 开头（`plane-orchestrator`、`plane-default-worker`、`plane-app-worker`、`plane-merge-reviewer`），避免与 `~/.config/herdr-core/templates/` 中其他来源的模板重名。安装脚本不删除旧名模板文件，由人工清理。
- 已确认：主控与独立合并审核的命令、协议和报告格式与代码直接关联，模板名固定为 `plane-orchestrator` 和 `plane-merge-reviewer`。可以修改 `templates/herdr/` 下对应文件的提示词并重新安装，不支持改用另建的模板。自建 Worker 的发现和派发规则保持不变。
- 已确认：内置通用 Worker 模板名为 `plane-default-worker`（原 `plane-worker`）。`description` 里的派发标识仍是 `plane-worker[read,write,verify]`，表示「可被主控派发的 Worker」，与模板名无关。
- 已确认：启动命令变量改为 `ORCHESTRATOR_COMMAND`（主控）和 `WORKER_COMMAND`（Worker），`MERGE_REVIEWER_COMMAND` 不变；`EXECUTION_WORKER_COMMAND` 与 `REVIEW_WORKER_COMMAND` 删除，不做兼容，人工上线前更新 `.env`。
- 已确认：首次交付受阻时不再推送和创建需人工审查的 MR，绑定进入新状态 `blocked`，提交与 worktree 留在本地，由 `herdr-ctl resume`、人工建 MR 或 `clean`/`retry` 离开该状态。
- 已确认：已有 MR 的评论返修批次受阻时也转为 `blocked`，不推送；该状态下 MR 评论仍可触发新批次继续修改，合并与关闭事件照常收口，`@plane resume` 不生效。
- 已确认：`herdr-ctl dispatch` 只提供 `list`、`children`、`run`；续派、返修、复验由主控直接 `hc send`，首行与 rev 规则写在主控模板里。
- 已确认：自建模板名不做要求。程序只通过 `herdr-ctl dispatch list` 按 `description` 前缀发现可用模板，主控只通过 `herdr-ctl dispatch` 调度 Worker。
- 已确认：去掉 `is_app` 判断与 App 并发池，合并为 `MAX_CONCURRENT`；删除 `DEFAULT_TEMPLATE`、`APP_TEMPLATE`，Worker 模板由主控选择；Worker 不新建模拟器，只用本机已有设备并按设备加锁，遇到设备占用或不可用时报 `blocked`，工单按受阻流程转 `blocked`。
- 已确认：Worker 可用设备不限定范围，本机已有的模拟器、AVD 和设备都可取锁使用。
- 已确认：可派发模板用 `description` 前缀 `plane-worker[read,write,verify]` 标识，与 `orchestrator[...]` 等其他模板互不冲突。
- 每工单一个主控，而非全局单主控：保留现有绑定、并发池、空闲回收与日志归档的边界，上下文互不污染。
- 派发逻辑内置为 `herdr-ctl dispatch`（`list` / `children` / `run`），而非直接调用 orchestrator 技能的 `dispatch.py`：守护进程部署不依赖技能安装路径，且能附加工单标签。
