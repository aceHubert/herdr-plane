# plane-herdr：Plane + GitLab + herdr-core 调度系统（macOS / Linux · Bun）

给尚未开始的 Plane 工单打上 `agent-ready` 标签后，调度器为每个绑定启动一个主控。主控派发 Worker、验收并交付 GitLab MR，合并后由调度器检查关单条件并清理 worktree。
验收受阻时，本地提交和 worktree 会保留。补齐条件后用 `herdr-ctl resume <id>` 继续交付。已有 MR 也可评论 `@plane <修改意见>` 发起新一批返修。

**运行时为 Bun**，Webhook 服务使用 `Bun.serve` 原生路由，队列使用 `bun:sqlite`。

## 流转图

### 1. 事件链路（打标签到 Agent 跑起来）

```mermaid
flowchart TD
    T["Plane 工单打上 agent-ready 标签<br/>（单条可用 repo:frontend/test-pr 覆盖仓库）"]
    T -->|"① 投递 X-Plane-Signature"| W["Bun 守护进程 :8901<br/>POST /webhooks/plane"]
    W --> P["② 解析<br/>labels UUID/对象 → 名称<br/>action 兼容 created/updated<br/>仓库：repo: 标签 &gt; 项目 description 首个 repo: 声明 &gt; 项目名"]
    P --> S0{"状态分组为 backlog、unstarted 或 triage？"}
    S0 -->|是| Q["③ work_bindings 入队（防重）"]
    S0 -->|否或无法解析| SKIP["记录 plane-skip，跳过入队"]
    Q --> S["④ 检查并发槽<br/>MAX_CONCURRENT 默认 3 个工单"]
    S --> C["解析仓库并检测平台<br/>本机找不到时从 GitLab 克隆"]
    C --> D{"上游依赖已完结？"}
    D -->|否，留在 queued 待下轮复查| S
    D -->|是或查询失败| G{"调度器拉取远程主分支<br/>创建并校验工单 worktree"}
    G -->|失败| F["标记 failed，停止派发"]
    G -->|成功| H["⑤ 启动主控 plane-orchestrator<br/>核对路径与分支，读工单，置 In Progress"]
    H --> A["按文件归属派发 Worker<br/>只读分析、修改或独立复验"]
    A --> V{"主控检查差异、运行测试并登记验收"}
    V -->|可返修且未超限| A
    V -->|通过| M["⑥ 主控推送并建 GitLab MR<br/>Refs + Plane-Binding"]
    V -->|受阻| B["blocked<br/>保留本地提交，不推送、不建 MR"]

    style T fill:#e1f5ff
    style M fill:#fff3e0
```

### 2. 工单生命周期（work_bindings.status 状态机）

```mermaid
stateDiagram-v2
    [*] --> queued : Webhook 或巡检确认工单尚未开始

    queued --> queued : dep-wait（上游未完结，10s 轮询复查）
    queued --> working : 并发池有空位、上游已完结且工单 worktree 校验通过
    queued --> failed : 主分支探测或 worktree 准备失败
    queued --> closed : herdr-ctl stop 取消排队
    working --> mr_open : 首次绑定 MR 或返修交付完成
    mr_open --> working : @plane 修改意见聚合后派发，或独立审核打回
    working --> blocked : 首次交付或 MR 返修受阻，或 herdr-ctl stop
    mr_open --> blocked : herdr-ctl stop 停止正在执行的返修
    blocked --> working : herdr-ctl resume 或已有 MR 收到新修改意见
    blocked --> mr_open : 人工首次建 MR 并绑定
    blocked --> merged : 原 MR 合并
    blocked --> closed : 原 MR 关闭或 herdr-ctl clean
    blocked --> queued : herdr-ctl retry（清旧现场）

    mr_open --> merged : MR merge
    merged --> Done : 该工单全部绑定终结且无人工标记<br/>调 Plane API 置 Done

    working --> failed : 会话死亡且未提 MR
    working --> timeout : 有效执行超 MAX_WORKING_SECONDS<br/>或停摆超 STALL_MAX_SECONDS
    mr_open --> closed : MR 被 close / herdr-ctl clean

    failed --> queued : herdr-ctl retry（清旧现场）
    timeout --> queued : herdr-ctl retry

    note right of blocked
        阻止重复入队，不占并发槽，暂停执行计时
        空闲到期回收终端树，保留 worktree 与分支
    end note
```

### 人工停止工单

用 `herdr-ctl ls` 核对绑定 ID，再执行 `herdr-ctl stop <id> [--reason "..."]`。例如：

```bash
herdr-ctl stop 6 --reason "误触发重派"
```

- `queued` 直接取消排队，状态变为 `closed`，不会操作同名会话或工作树。
- `working` 先归档主控和 Worker 日志，再从子节点开始回收会话树。绑定进入 `blocked`，原因以 `manual_stop:` 开头。保留 worktree、暂存区、未提交改动、本地提交和验收资料。可用 `herdr-ctl resume <id>` 继续原任务或原评论批次。
- `blocked` 只回收剩余会话，保留原原因。`mr_open` 有活动返修批次或正在执行的主控、Worker 时按 `working` 处理，否则只回收空闲会话。独立合并审核不在主控树内。已有 MR 的新评论仍可触发返修。
- 已合并、关闭、失败或超时的绑定拒绝停止。回收失败或并发状态变化时命令报错，不覆盖绑定状态。用 `herdr-ctl ls` 和 `herdr-ctl reports <id>` 核对现场。

命令向标准输出写入 JSON，包含绑定 ID、原状态、新状态、已回收终端地址、工作树路径和 HEAD。标准错误记录 `[manual-stop]`，人工停止不发送 `delivery_blocked` 通知。

### 交付受阻时如何继续

主控在本地提交后登记验收报告。若只剩仓库内无法解决的问题、Worker 反复异常，或已用尽 `MAX_FIX_ROUNDS` 次返修仍未通过，主控停止推送。首次交付调用 `review block` 并在 Plane 留言，工单保持 `In Progress`。已有 MR 的批次调用 `review fail-mr-fix` 并在原 MR 回复原因，远端保留上次推送的内容。

调度器对账后将绑定置为 `blocked`、`needs_human=1`，触发 `delivery_blocked` 通知。用 `herdr-ctl ls` 找到绑定 ID。以下以绑定 6 为例，先查看报告，处理阻塞后再续接。

```bash
herdr-ctl reports 6
herdr-ctl resume 6 --note "测试设备已空闲，请补跑设备测试"
```

- `resume` 仅接受 `blocked` 绑定，`--note` 可省略。恢复会重置执行计时，优先唤醒存活且空闲的主控，否则按 `resume.json` 启动新主控。上下文包含本地 SHA、历史验收报告、阻塞原因与人工说明。
- 有 MR 时也可用 `@plane <修改意见>` 开启新批次，沿用本地提交，以最近可信的 PASS 为基线，缺少基线时检查整个 MR。通过后一并推送。合并和关闭事件仍会收口，有未推送提交时保留现场。
- 尚无 MR 时也可人工接手，在原 worktree 推送并建 MR，描述末行保留 `Plane-Binding: <id>`。若决定放弃或从头重做，先备份需要的本地改动，再用 `herdr-ctl clean <id>` 关闭或 `herdr-ctl retry <id>` 清理后重排。
- 收到 `blocked` 停摆通知时，先检查会话树。若 hc 终端状态为 `blocked`，用 `hc attach <会话>` 处理等待输入的提示。只有绑定进入 `blocked` 才使用上面的交付恢复命令。

### 3. 需求组织模式与状态流转（同需求 / 跨需求依赖 / 追加子项）

#### 3.1 同一个需求、多个步骤：父项 + Sub-work items

```mermaid
flowchart TD
    A["Plane：父 Work Item（需求本体）<br/>描述 / 引用 Pages 写清楚"] --> B["拆 Sub-work items 作为步骤清单"]
    B --> C{"打 agent-ready"}
    C -->|只打父项| D["派发一次<br/>一个 binding / worktree / 分支 / MR"]
    C -->|"子项❌绝对不打<br/>（否则各开分支各提 MR）"| X["会被当独立单派发<br/>——禁止"]
    D --> E["Agent 接单：Plane 父项 → In Progress"]
    E --> F["Agent 按序完成子项<br/>逐个 → Done（进度看板）"]
    F --> G["统一提交一个 MR"]
    G --> H["MR merge → daemon 自动关父项 → Done"]

    style X stroke-dasharray: 5 5
```

状态分工：**父项管生命周期**（In Progress → daemon 合并后置 Done），**子项管进度**（Agent 逐项勾）。
Plane 无父子状态级联：Agent 漏勾会留下「父 Done / 子 Todo」脏状态，不影响调度（子项无标签不触发），人工补勾即可。

#### 3.2 不同需求、有先后依赖：Blocked by

```mermaid
flowchart LR
    A["单 B 打 agent-ready<br/>（可与 A 同时打）"] --> C{"调度器派发前查询上游依赖"}
    C -->|上游未完结| W["[dep-wait] 留在队列<br/>POLL 轮询复查"]
    C -->|上游已完成 / 查询失败| D["正常派发"]
    E["单 A：正常跑 → MR 合并<br/>→ Plane 自动关单"] -->|放行| C
```

依赖链下 B 从**合并后的新 main** 开独立分支（已含 A 的成果），各有各的 MR 与回滚能力。
> 若查询失败，调度器会记录警告并放行，请人工确认上游依赖。

#### 3.3 追加 Sub-work items：按父项所处阶段处理

| 父项阶段 | 操作 | 原理 |
|---|---|---|
| 主控还在跑（working） | `hc send plane-xxx "追加子项 X，读取并一并完成"` | 给主控补充指令 |
| MR 已提未合并（mr_open） | 在 MR 评论 `@plane 追加子项 X` | 唤醒主控回同一 worktree |
| 交付受阻（blocked） | 补齐条件后执行 `herdr-ctl resume <id> --note "追加子项 X"` | 从本地提交继续 |
| 已合并关单（merged/Done） | 先摘掉 agent-ready，把父项改为 backlog 或 unstarted 分组，再打标签 | 旧绑定已终结，新绑定从最新主分支开始，使用新的分支和工作树 |

> 注意：追加子项本身**不触发任何 webhook**（改的是子项、父项标签未变）——已关单后追加必须走手动重触发。

### 4. 独立审核与自动合并流转（可选，`AUTO_MERGE_ENABLED=1`）

> 默认关闭（`AUTO_MERGE_ENABLED=0`）。开启后，只有 `mr_open` 绑定可进入独立审核，默认模板为 `plane-merge-reviewer`。完整设计见执行计划 [`docs/exec-plans/completed/auto-merge-review-agent.md`](docs/exec-plans/completed/auto-merge-review-agent.md)。

```mermaid
flowchart TD
    O["MR 进入 mr_open<br/>（首次交付或返修重推）"] --> SW{"AUTO_MERGE_ENABLED=1<br/>且 needs_human=0？"}
    SW -->|"否"| MAN["保持现状：等待人工处理"]
    SW -->|"是"| WAIT["统一延时窗口（默认 5 分钟）<br/>与 GitLab CI 并行计时"]

    WAIT -->|"期间收到 @plane 修改意见"| FIX_H["原工作树返修并重新验收"]
    FIX_H -->|"验收通过并完成返修"| O
    FIX_H -->|"返修受阻"| BLOCK["blocked，保留本地提交"]
    BLOCK -->|"herdr-ctl resume 或新修改意见"| FIX_H
    WAIT -->|"期间人工 Merge / Close"| END_H["立即收口：清理终端与 worktree<br/>（合并后自动关 Plane 单）"]

    WAIT -->|"满延时且无待处理评论"| GATE{"拉起前 GitLab 门禁<br/>非 Draft / 无冲突 / 无人类新发言<br/>CI 成功（或无 CI 过宽限）"}
    GATE -->|"已 merged / closed"| END_H
    GATE -->|"CI 运行中 / 宽限期内"| WAIT
    GATE -->|"Draft / 人工已评论或有未解决讨论"| PAUSE["让位人工：暂停自动审合"]
    GATE -->|"合并冲突 / CI 失败"| NH["标 needs_human=1<br/>发通知交人工介入"]

    GATE -->|"同仓串行"| SYNC{"源分支已包含最新目标分支？"}
    SYNC -->|"否"| UPDATE["临时工作树合入目标分支<br/>复核 MR 后推送源分支，快进工单工作树"]
    UPDATE -->|"新 SHA 重新等待 CI 和延时"| WAIT
    UPDATE -->|"合入、推送或快进失败"| NH
    SYNC -->|"是，且 GitLab 确认可合并"| MRV["独立拉起 plane-merge-reviewer<br/>（顶级终端 mr-verify-245983 · 独立模型 · 零信任）<br/>根据 MR、代码与亲自运行的检查裁决"]

    MRV -.->|"运行中途人工 Merge / Close<br/>（Webhook 实时 + 轮询兜底）"| KILL["立即归档日志并 hc kill 审核 Agent<br/>走既有 merged / closed 收口"]

    MRV --> DEC{"独立审核裁决<br/>（herdr-ctl mr · GITLAB_MERGE_TOKEN）"}
    DEC -->|"通过并合并"| MERGE["二次校验无新人工评论且 SHA 一致<br/>发审核摘要评论 + 原子合并 MR"]
    MERGE -->|"GitLab 确认已合并"| DONE["回收终端与工单 worktree<br/>检查 Plane 关单条件"]
    MERGE -->|"失败或结果未确认"| NH

    DEC -->|"打回修改"| CHK{"已达最大审核轮次上限？"}
    CHK -->|"未达上限"| REWORK["发打回评论留痕<br/>注入返修意见唤醒主控"]
    REWORK -->|"改完重推回到 mr_open"| O
    REWORK -->|"返修受阻"| BLOCK
    CHK -->|"已达上限"| NH

    DEC -->|"高风险 / 超时 / 异常"| NH
    NH -->|"@plane 提出修改意见"| FIX_H
    MAN -->|"@plane 提出修改意见"| FIX_H
    NH -->|"人工处理后申请恢复"| RESUME["核对开关、原 MR、最新提交和工作树"]
    MAN -->|"@plane resume 或 CLI 恢复"| RESUME
    RESUME -->|"检查通过"| WAIT
    RESUME -->|"条件未满足"| MAN

    style O fill:#e1f5ff
    style MRV fill:#ede7f6
    style DONE fill:#e8f5e9
    style NH fill:#fff3e0
    style KILL fill:#ffebee
```

核心约束：
- **完全零信任与独立模型**。独立审核在顶级终端（`mr-verify-<hash>`）运行，不继承主控会话树，不读取 artifacts 中的验收结论。
- **审核前同步**。调度机需要具备向工单源分支推送的 Git 权限和创建合并提交的身份配置。审核前会拉取最新目标分支和源分支，核对工单工作树、分支和提交。若目标分支有新提交，调度器在临时工作树合入并正常推送到 MR 源分支，再等待新 SHA 的门禁通过。冲突或同步失败会转人工，保留工单工作树供排查。
- **合并后回收**。确认 MR 已合并后，调度器核对工作树归属并执行 Git 回收。巡检会重试遗留的已合并工作树，即使终端已回收。存在未提交改动、未跟踪文件、工作树锁或目录已被另一工单复用时会保留现场。
- **统一延时与人工优先**：每次回到 `mr_open` 均重新等待 `AUTO_MERGE_DELAY_SEC`（默认 5 分钟，与 CI 并行计时）；中途人工评论则让位，人工 `merged`/`closed` 则立即 `hc kill` 运行中的审核 Agent。
- **按角色分 Token**。主控通过 `herdr-ctl mr create`、`herdr-ctl mr comment` 使用 `GITLAB_TOKEN` 创建 MR 与回复 MR 评论。独立审核通过 `herdr-ctl mr merge|request-changes|escalate` 使用 `GITLAB_MERGE_TOKEN`（单角色部署留空时回退 `GITLAB_TOKEN`），避免明文密钥进入 Agent Prompt。

#### 人工介入后恢复独立审核

以下恢复独立审核的操作要求 `AUTO_MERGE_ENABLED=1` 且绑定为 `mr_open`。绑定为 `blocked` 时，`@plane resume` 和 `herdr-ctl mr resume` 均不生效，请先按[交付受阻时如何继续](#交付受阻时如何继续)处理本地提交。

- **需要 Agent 返修时**，在原 MR 评论 `@plane 请修复登录失败时的空白页，并补充回归测试`。主控派发 Worker 在原工作树修改和复测。由人工评论触发的返修批次通过有效验收并完成交付后，调度器自动解除人工标记，重新安排独立审核。
- **人工已处理完问题时**，将修复推到原 MR 源分支，解决相关讨论，再用个人账号新发一条评论，全文只写 `@plane resume`。若已确认无需修改代码，也可以对原提交恢复审核。若 `REVIEW_TRIGGER_KEYWORD=@bot`，则写 `@bot resume`。触发词设为空时仍使用 `@plane resume`。
- **也可以在负责该 MR 的调度机上恢复**。用 `herdr-ctl ls` 查找本机队列的绑定 ID。以绑定 ID `6` 为例，先用 `herdr-ctl reports 6` 查看报告，再执行 `herdr-ctl mr resume --binding 6`。成功时返回 `"action": "resumed"`。绑定 ID 和 GitLab 的 MR 编号可能不同。

**恢复前的检查**。原 MR 必须仍处于打开状态且已退出草稿，项目和分支与绑定一致。工单工作树须干净，当前提交与 MR 最新 SHA 相同或可以快进到该提交。先处理待办返修意见、未解决的讨论、合并冲突和失败的 CI，等正在执行的返修或审核结束。

评论恢复沿用 MR 的评论权限，不额外校验 GitLab 项目角色。系统评论、GitLab 标记为机器人发送的评论、编辑旧评论和重复投递同一评论 ID 都不会触发新的审核。已进入等待的 MR 重复执行恢复命令时会保留原计时。如果提交指令时任务仍在执行或检查失败，处理完原因后请新发一条恢复评论，或重新执行 CLI 命令。

**恢复成功后**，原 MR、工单分支、工作树、验收结论和审核历史都会保留。解除人工标记后会重开独立审核轮次，从 `waiting` 重新计时（`AUTO_MERGE_DELAY_SEC` 默认 300 秒）。调度器会检查最新 SHA、人工评论和 CI，按需将最新目标分支合入源分支。当前提交通过检查后才会启动 `plane-merge-reviewer`，审核通过后仍须执行合并前复核。

可用 `herdr-ctl reports 6` 核对 `needs_human=0`、独立审核状态和当前 SHA。首次交付的失败报告仍会显示。评论恢复未生效时，在调度机日志中搜索 `[auto-review-resume]` 查看检查结果。

`herdr-ctl retry <id>` 用于清理旧现场、解除 MR 绑定并重新排队。继续处理原 MR 时请使用上述恢复流程。

## HTTP 路由（Bun.serve 原生 routes）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | Web 控制台（只读实时面板，见下节） |
| GET | `/healthz` | 健康检查（`curl http://127.0.0.1:8901/healthz` 返回 `ok`） |
| GET | `/api/status` | 状态快照 JSON（绑定、计数、并发池；curl 排障可直接用） |
| GET | `/api/events` | SSE：状态有变化时推送快照（15s 心跳；前端断流自动降级轮询） |
| GET | `/api/ws` | WebSocket：推送规则同 SSE（连上先推一帧，之后内容变化才推，15s 心跳），给 Herdr 面板用；查询串同 `/api/status` |
| GET | `/api/log/:id` | 该绑定 hc 会话最近 200 行日志（去 ANSI 转义） |
| POST | `/webhooks/plane` | 单/多 workspace 通用：验签时逐个尝试所有已配密钥 |
| POST | `/webhooks/plane/workspaces/:key` | 按 workspace 精确验签：`key` 为 slug 或配置里的 UUID |
| POST | `/webhooks/gitlab` | GitLab Merge Request Hook / Note Hook（`X-Gitlab-Token`） |

## Web 控制台（只读实时面板）

守护进程同端口内置控制台：浏览器打开 `http://127.0.0.1:8901/`（其他机器用 Mac 的内网 IP）。

- **实时刷新**：`/api/events` SSE 推送，内容有变化才推一帧（运行时长/倒计时由前端本地走秒）；
  SSE 断流 10s 后自动降级为 3s 轮询 `/api/status`，右上角指示灯区分 实时/轮询/离线。
- **并发池**。工单池显示占用数和 `MAX_CONCURRENT`。同一工单的主控和 Worker 共用一个名额，交付受阻或已释放槽位的工单不占名额。开启自动合并时另显示审核池。暂时无法获取占用时显示「—」。
- **仓库平台**。调度器根据仓库目录和构建文件给出平台提示（`platform_hint`），供主控选择 Worker。未检测到移动端工程特征时显示「通用」（`General`），排队时的默认值显示为「—」。
- **工作树**。在「会话树 / 阶段」列查看并复制调度机上的 worktree 路径。排队时标注「计划」，服务返回回收记录时标注「已回收」。路径来自工单记录，目录可能已不存在。筛选 `blocked` 还可查看阻塞原因并复制 `herdr-ctl resume <id>`。
- **会话状态**。每个终端占一行，Worker 标题只显示任务名（如 `w-write-3fa9c1`），不再重复展示模式。悬停在标题上只显示模板名。点击根会话名称可折叠或展开子会话，括号内是直属子会话数。终端状态来自每轮的 `hc ls` / `hc get` 快照，
  页脚显示快照时间（随 10s 调度轮询刷新）。
- **日志弹窗**：点「日志」调 `/api/log/:id`（即 `hc read <会话> --lines 200`，已去 ANSI），
  运行中的任务每 5s 自动刷新并滚到底部。
- **一键接管**：working 且会话存活的行有「复制 attach」按钮，点击复制
  `hc attach <会话>`（`blocked` 需人工的行同样用此命令进入处理），粘贴到终端即可接管；
  浏览器处于非安全上下文（明文 http 的非本机地址）时自动回退 `execCommand` 复制。
- **只读无鉴权**：不含任何密钥，但会展示仓库/工单信息与 Agent 终端输出——仅限本机 / 内网
  访问，勿公网暴露；retry / clean 等写操作请用 `herdr-ctl`。
- 页面 `src/web/dashboard.html` 经 Bun text import 打进 bundle（部署仍是单文件），改动后重跑
  `./install.sh` 再 `launchctl kickstart -k gui/$(id -u)/com.herdr.mac-daemon` 生效。

## Herdr 面板（原生 mod）

`src/mod/` 是 Web 控制台的原生版本：界面和逻辑与网页相同（顶栏、筛选标签、工单表格、会话树、分页、
日志与报告弹窗、复制 attach），只是画在 Herdr 窗口里，不占浏览器标签。

### 安装

守护进程和 Mod 分开安装。升级到统一工单池后，若面板仍显示「App 池」「普通池」或「识别中」，请在运行 Herdr 的机器上执行 `bun run mods` 更新面板。

> 执行 `bun run mods` 编译并安装到 `~/.config/herdr-app/mods/plane-herdr/`，将 `src/mod/keys.json` 合并到 `~/.config/herdr-app/keys.json`（若键位冲突先询问我替换），最后运行 `herdr-app check dist/herdr-mod` 验证。

### 使用与说明

- **实时更新**：
  - 状态更新走 WebSocket（`/api/ws`），网页走 SSE；
  - 没有轮询兜底。守护进程需要带上 `/api/ws`，也就是部署本仓库当前的 `src/main.ts`。
- **打开 Plane 工单**。在面板或 Web 控制台点击金色的 `#ID` 可打开对应工单。面板里灰色的编号可悬停查看原因。
  - 如果当前服务没有返回 `work_url`，请在面板右上角核对服务名称，再更新对应调度机的守护进程。各服务的编号独立。
  - 如果返回的是 `null`，请核对该服务的 Plane 地址、工作区、项目和工单信息。
  - 暂时无法更新旧服务时，面板可从本机 `~/.config/herdr-app/data/plane-herdr/work-links.json` 读取已核实的历史链接。JSON 以服务完整地址为键，值为包含 `id`、`ident`、`ws`、`created_at` 和 `work_url` 的记录数组。仅当接口缺少该字段且工单身份完全一致时使用。重新打开面板会重读文件，新工单不会自动加入。
- **打开方式**：
  - 快捷键：按上一步绑定的快捷键（如 `Cmd+Option+T`）以居中对话框打开，再按一次收起；
  - 点击对话框外的空白区域或按 `Esc` 可关闭最上层对话框，适用于控制台、服务设置、日志和报告。标签页和固定布局中的控制台保持打开。
  - 点击控制台右上角的 `↗ keep`，将当前筛选和分页保留到新标签页。任一工作区已有控制台标签页时，按钮显示 `↗ go to`，点击跳到已有控制台并保留其视图。
  - 命令面板：呼出 Herdr 命令面板（默认 `Cmd+Shift+P`），执行「plane-herdr 控制台」打开，再执行一次或点右上角 `✕` 收起；
  - 开成一个标签页：`herdr-app do tab.new '{"name":"plane-herdr","mod":"plane-herdr"}'`；
  - 固定在个人布局里：加一块 `{ "type": "block", "content": { "mod": "plane-herdr" } }`。会话节点的状态、日志和复制按钮显示在同一行。
    空间不足时，拖动表格底部的横向滚动条即可查看右侧列；
  - 布局块可以带 props 预设初始视图，对应网页的地址栏参数：`"props": { "status": "all", "page": 1, "pageSize": 50 }`。
- **添加与切换服务**：点击面板右上角的「服务 · 当前名称」打开「服务设置」。点「添加服务」，填写地址和可选名称，
  点「保存并启用」。下次点目标服务旁的「切换」即可查看它的队列。重启 Herdr 会恢复上次选择，升级前保存的地址会自动出现在列表里。
  - 可以编辑或删除已有服务。删除当前服务后会切到列表中的第一项，最后一项会保留。
  - 普通面板共享当前选择。布局块若显式配置了 `props.url`，会固定连接该地址。已打开的日志和报告始终从原服务读取。
  - 地址接受 `host`、`host:port` 或完整的 HTTP(S) 地址，路径会被忽略。编辑时可点「测试连接」检查 `/healthz`。
- **连不上时**：先用 `<地址>/healthz` 分清是哪一层的问题。服务器连不上（连接被拒绝、超时、主机名解析不了）
  算 server error，自动弹出「服务设置」供编辑地址或切换服务；服务器正常、只是接口或推送连接出问题
  算 ws error，只在面板顶部显示错误信息。两种情况都带「重试」「服务设置」。守护进程版本旧、没有 `/api/ws` 时
  列表照常显示，顶部提示 `WebSocket handshake failed: HTTP error: 404 Not Found`。
- **https**：地址是 `https://` 时列表走 https、推送走 `wss://`，反向代理需要转发 `Upgrade` 和 `Connection` 头
  （`server-deploy/nginx-plane.conf` 里给 Plane 的配置就是这种写法）。
- **远程地址**：API 没有鉴权，只用内网或 tailnet 地址，不要暴露到公网；守护进程要被其他机器访问时，
  `.env` 的 `HOST` 设为 `0.0.0.0` 或内网 IP（见「安装」）。
- **开发与校验**：类型定义由本机 Herdr 生成，不进仓库；`bun run check` 会做类型检查，没装 Herdr 的机器上
  跳过这一步。`herdr-app check dist/herdr-mod` 只能验证加载和首屏渲染：它默认拒绝网络，也不等异步结果，
  联网和交互要在窗口里人工核对。

## 文件清单

> 带 🔑 的文件含真实密钥，已进 `.gitignore`，仓库只提交对应 `.example` 模板；
> 全新 clone 后先 `cp xxx.example xxx` 填值再运行 `./install.sh`。


| 文件 | 安装到 |
|---|---|
| `src/`（入口 `src/main.ts`，`bun build` 打包） | `~/bin/herdr_mac_daemon.js` 单文件 bundle（改码后重跑 `./install.sh` 即生效） |
| `bin/herdr-ctl.ts` | `~/bin/herdr-ctl.js` 与启动脚本 `~/bin/herdr-ctl`，禁用 Bun 自动加载工作目录的配置 |
| `templates/herdr/*.md` 与可选的 `templates/herdr/local/*.md` | 渲染到 `~/.config/herdr-core/templates/` 下同名文件 |
| `templates/protocol/worker-protocol.md` | 作为文本打包，派发时附在 Worker 首条任务中，不作为 Herdr 模板安装 |
| `templates/examples/custom-worker.md` | 仅供复制自建模板，不安装 |
| `templates/notify/*.md`（各事件的通知模板） | 打包到守护进程，可在 `~/.config/plane-herdr/notify/<event>.md` 逐项覆盖 |
| `.env.example` | 固定路径 `~/.config/plane-herdr/.env` 优先，其次为仓库根 `.env`。可用同目录 `.env.local` 覆盖 |
| `scripts/gen-service.ts` 生成 | macOS：`~/Library/LaunchAgents/com.herdr.mac-daemon.plist`；Linux：`~/.config/plane-herdr/plane-herdr.service`（含 Bun 路径、`PATH`、`HOME`、`HERDR_ENV_FILE` 和可选的 `XDG_CONFIG_HOME`） |
| `start-plane-herdr.command` | macOS 前台登录会话启动脚本（双击或加入系统「登录项」，将守护进程托管至 Herdr 持久终端 `herdr-daemon`） |
| `src/mod/`（Herdr 面板，TypeScript，`bun run mods` 编译） | `~/.config/herdr-app/mods/plane-herdr/`（不进守护进程 bundle） |

`src/` 模块划分（依赖单向无环：基础设施 → 外部系统访问层 → 调度域 → HTTP 层 → `src/main.ts` 入口；`bin/` 只放 herdr-ctl CLI）：

```
src/config.ts        环境变量与常量（唯一配置来源）      src/plane.ts        Plane API 客户端 + 元数据缓存 + 关单
src/log.ts           日志                               src/dependencies.ts 依赖门控（Blocked by 暂缓派发）
src/sh.ts            子进程封装                         src/gitlab.ts       GitLab API + MR/Note 事件处理
src/wake.ts          调度循环毫秒级唤醒                 src/repo.ts         仓库搜索/clone/平台检测 + 仓库名解析
src/db.ts            SQLite 队列（work_bindings 等）    src/enqueue.ts      入队（webhook 与巡检共用）
src/hc.ts            hc（herdr-core）CLI 封装           src/orchestrator.ts 调度循环 / Review 唤醒 / reaper
src/cleanup.ts       worktree/会话树/设备锁回收         src/patrol.ts       兜底巡检（webhook 掉线补漏）
src/dispatch.ts      Worker 发现与派发                  src/review_protocol.ts  验收、批次、续接与独立审核记录
src/worktree.ts      拉取远程主分支、创建并校验工单 worktree
src/merge-target.ts  独立审核前合入最新目标分支并推送工单分支
src/auto-review-resume.ts  人工处理后的审核恢复与返修完成对账
src/trust.ts         各 Agent CLI 目录信任预置          src/webhooks.ts     Plane/GitLab Webhook 验签与处理
src/web/             Web 控制台（/ 与 /api/*）
src/env-file.ts      .env 解析与加载                    src/launchd.ts      LaunchAgent plist 渲染
                                                        src/systemd.ts      systemd unit 渲染（Linux）
src/notify.ts        多渠道消息发送                     src/mr-notify.ts    工单/MR 状态多渠道通知（见 docs/notify.md）
src/mod/             Herdr 面板（TypeScript，bun run mods 编译安装）
```

常用命令（见 `package.json`）：`bun run dev`（前台 --watch 开发）、`bun run check`（构建校验）、
`bun run start`（启动服务）、`bun run stop`（停止服务）、`bun run restart`（重启服务）、`bun run status`（服务状态）、`bun run logs`（跟踪日志）、`bun run ls`（队列）、
`bun run mods`（编译并安装 Herdr 面板）、`bun run uninstall-local`（卸载本机服务与产物，加 `--purge` 一并清理队列数据）。

## 前置条件

- **Bun**：本机已装（`bun 1.4.5`，位于 nvm node bin 下）。若换机/丢失：
  `curl -fsSL https://bun.sh/install | bash` 或 `npm i -g bun`
- 已安装 hc（herdr-core）≥ 0.1.22 和所选 Agent CLI。

## 一、安装

**配置位置二选一**。安装脚本、模板渲染脚本和 Mac 前台启动器优先选固定路径，缺失时使用仓库根目录的 `.env`。两处都有文件时安装脚本会提醒。配置和备份始终保留在原处，卸载（包括 `--purge`）也会保留。

- **开发机**可在仓库根目录执行 `cp .env.example .env` 和 `chmod 600 .env`。文件已由 Git 忽略。`./install.sh` 将它的绝对路径写入 LaunchAgent plist 或 systemd unit，`herdr-ctl` 在其他目录也能通过服务文件找到它。尚未生成服务文件时，可用 `HERDR_ENV_FILE="$PWD/.env" bun run dev` 调试。
- **服务器或前台启动的 Mac** 推荐使用 `~/.config/plane-herdr/.env`。设置了 `XDG_CONFIG_HOME` 时，固定配置和自定义通知模板位于 `$XDG_CONFIG_HOME/plane-herdr/`。前台运行且没有服务文件时，使用仓库配置需要在调用 CLI 的终端显式指定 `HERDR_ENV_FILE`。

**首次使用固定路径**。已有配置可直接跳到安装步骤。新建配置时请填写真实地址、密钥和各角色的启动命令，详见「Agent 启动配置」。

```bash
dir="${XDG_CONFIG_HOME:-$HOME/.config}/plane-herdr"
mkdir -p -m 700 "$dir"
cp -n .env.example "$dir/.env"
chmod 600 "$dir/.env"
vi "$dir/.env"
```

**可选的手动迁移**。需要从仓库切换到固定路径时，在仓库根目录执行以下命令。目标已有同名文件时先人工核对，避免覆盖。

```bash
dir="${XDG_CONFIG_HOME:-$HOME/.config}/plane-herdr"
mkdir -p -m 700 "$dir"
if [ ! -e "$dir/.env" ] && [ ! -e "$dir/.env.local" ]; then
  mv .env "$dir/.env" && chmod 600 "$dir/.env"
  if [ -f .env.local ]; then
    mv .env.local "$dir/.env.local" && chmod 600 "$dir/.env.local"
  fi
fi
```

**安装或升级**。macOS 上配置路径改变后需要重新加载 plist。Linux 见 [LINUX.md](LINUX.md)。

```bash
./install.sh          # 打包 daemon bundle 到 ~/bin、安装模板、生成 LaunchAgent plist 并校验，不启动服务
bun run stop && bun run start
```

> Webhook 来自其他机器，`.env` 的 `HOST` 不能保持默认的 `127.0.0.1`，改为 `0.0.0.0` 或 Mac 的内网 IP，
> 否则拒收（症状：Plane webhook_logs 投递失败）。改端口需同步 Plane/GitLab 后台的 Webhook 地址。

然后手动完成：

1. **编辑 `.env`**。把所有 `CHANGEME` 换成真实地址与密钥。生成的 plist `PATH` 已包含 bun、hc 所在目录及常用 bin 目录，Agent CLI 在其他目录时用 `EXTRA_PATH` 追加，再重跑 `./install.sh`。
2. **防休眠**：`sudo pmset -c sleep 0`（插电不休眠，防漏 Webhook、防中断模拟器）。
3. **核对服务**。
   验证：`launchctl print gui/$(id -u)/com.herdr.mac-daemon | grep state` 为 running，
   `tail -f ~/Library/Logs/herdr-mac-daemon.log` 出现 `[ready]`。
4. **Webhook 入口**：Plane 与 GitLab 的服务器都要能访问 daemon 的 `HOST:PORT`，后台填写的地址形如
   `http://<Mac 地址>:8901/webhooks/...`（下文记作 `<daemon 入口>`）。Mac 不在公网时如何让它可达
   属于部署环境问题，不在本文范围。

Linux 无界面服务器的安装与运维见 [LINUX.md](LINUX.md)。

### macOS 前台会话启动（可选，替代 LaunchAgent）

在需要运行 iOS/Android/鸿蒙模拟器、Keychain 或浏览器验收的 Mac 桌面机上，后台 LaunchAgent 与前台终端在环境变量和 macOS 隐私权限（TCC）上可能存在差异。可用仓库根目录的 [`start-plane-herdr.command`](start-plane-herdr.command) 直接在前台桌面登录会话运行，保证自动执行与人工终端操作环境一致：

1. **停用后台 LaunchAgent**（如之前启用过，避免双实例抢端口）：
   ```bash
   bun run stop
   rm -f ~/Library/LaunchAgents/com.herdr.mac-daemon.plist
   ```
2. **启动服务**：
   - 在 Finder 中双击 `start-plane-herdr.command`，或在终端执行 `open ./start-plane-herdr.command`。
   - 脚本会在当前前台 `Aqua` 会话确保 `herdr-core` 运行，并通过当前用户的登录 Shell 将守护进程托管到名为 `herdr-daemon` 的 Herdr 持久终端。就绪后弹出的 Terminal 窗口可直接关闭，不影响服务常驻。
3. **开机自动前台启动**：
   - 在 macOS「系统设置 → 通用 → 登录项（登录时打开）」点击 `+` 添加 `start-plane-herdr.command`（无人值守机器可配合「用户与群组 → 自动登录」）。
4. **日常查看与注意事项**：
   - 查看日志：`hc read herdr-daemon --lines 100`；交互接管：`hc attach herdr-daemon`；重启：`hc kill herdr-daemon && open ./start-plane-herdr.command`。
   - 远程机若已在前台运行 `herdr-core`，SSH 连入后可直接用 `hc run` 托管 `herdr-daemon`，但**不要在 SSH 会话中重启 `herdr-core`**（否则会退回非图形会话触发 Keychain `-25308`，见 [`docs/macos-herdr-keychain.md`](docs/macos-herdr-keychain.md)）。
   - 依赖 `~/.bash_profile` / `~/.zshrc` 中 shell 函数或别名的工具（如 `odr-cli`），Agent 子进程（`bash -c` / `zsh -c`）不会继承函数，应改为 `~/.local/bin/` 下的可执行脚本。

## 二、Workspace 配置（单/多）

### 单 workspace（默认）

`.env` 里 `PLANE_WORKSPACES` 留空，用三件套：

```bash
PLANE_URL=https://plane.你的域名.com
PLANE_WORKSPACE=你的workspace-slug
PLANE_API_KEY=plane_api_你的密钥
PLANE_WEBHOOK_SECRET=plane_wh_你的密钥
```

### 多 workspace

改用 `PLANE_WORKSPACES`（JSON，键为 workspace slug；`id` 可选填 Plane workspace UUID）。在 `.env` 中写成一行并用单引号包裹：

```bash
PLANE_WORKSPACES='{"team-a":{"secret":"plane_wh_a","api_key":"plane_api_a","id":"uuid-a"},"team-b":{"secret":"plane_wh_b","api_key":"plane_api_b"}}'
```

- `PLANE_URL` 全局共用（所有 workspace 必须在同一 Plane 实例上）。
- 每个 workspace 在 Plane 后台各建一条 Webhook（各自的 Secret key 填进对应项）。
- Payload URL 两种填法都行（`<daemon 入口>` 即「一、安装」第 4 步的地址）：
  - **推荐**：`<daemon 入口>/webhooks/plane/workspaces/<slug或uuid>`（精确匹配密钥）
  - 或全部填裸 `<daemon 入口>/webhooks/plane`（daemon 按密钥自动识别归属）
- 绑定表会记录每条 Work Item 的 workspace，关单时自动用对应 workspace 的 API Key。

### Webhook 筛选（可选）

社区版 Plane 的 Webhook 只能建在 workspace 级且没有筛选，workspace 内所有项目的事件都会投递。
`PLANE_WEBHOOK_FILTER` 把云版 Webhook 的 Filters 搬到 daemon 本地：JSON 对象，维度之间 AND、维度内多值 OR，
不写的维度不限制。配置后 Webhook 收到未通过筛选的工单直接忽略（不再查询标签），兜底巡检也只扫通过筛选的项目。

```bash
# 只处理这两个项目的工单（值为项目 UUID）
PLANE_WEBHOOK_FILTER='{"projects":["<项目UUID>","<项目UUID>"]}'
```

目前支持 `projects` 一个维度，写其他维度 daemon 启动时会报错。`TARGET_LABEL` 仍是派单的触发条件，筛选只在其基础上
进一步收窄。

项目 UUID 即项目页地址 `/projects/<uuid>/` 中间那段，也可以用 API 列出：

```bash
curl -s -H "X-API-Key: $PLANE_API_KEY" \
  "$PLANE_URL/api/v1/workspaces/$PLANE_WORKSPACE/projects/?per_page=100" \
  | python3 -c 'import json,sys; [print(p["id"], p["name"]) for p in json.load(sys.stdin)["results"]]'
```

## 三、Agent 启动配置

Plane Webhook 和兜底巡检只允许 `backlog`、`unstarted`、`triage`（项目启用时）分组的工单入队。判断以状态分组为准。若事件只有状态 ID 或对象缺少分组，调度器查询该项目的状态表。`started`、`completed`、`cancelled`、未知分组以及解析失败的工单都会跳过，日志 `[plane-skip]` 记录状态名称和分组，名称缺失时使用 ID 或 `unknown`。此规则只影响新入队，不中止已有绑定。

新工单派发时，调度器先解析仓库，再从 `origin` 拉取目标主分支，以本次拉取的提交创建工单分支和 worktree，校验通过后才在该目录启动主控。拉取、创建或校验失败时，工单标记为 `failed`，主控不会启动。MR 评论返修沿用原 worktree。

以下 `<hash>` 均为 `crypto.randomBytes(3)` 生成的六位小写十六进制随机值。只有同一绑定的分支和工作树共用一个后缀。

- 分支为 `feat/<ident>-<hash>`，工作树为 `WORKSPACE_ROOT/.worktrees/<repo>/<ident>-<hash>`。
- 主控名为 `plane-main-<hash>`，入队时独立生成并保存。例如分支为 `feat/demo-7-beaaef`，主控为 `plane-main-40ea65`。`retry`、`resume` 和空闲回收后重启继续使用库中的分支、路径和主控名。
- 每次派发 Worker 都独立生成 `w-<mode>-<hash>`，模式为 `read`、`write` 或 `verify`，`job` 与名称一致。例如同时派发两个写入任务，名称可以是 `w-write-6a938e` 和 `w-write-0a512f`。
- 独立审核每次启动时生成 `mr-verify-<hash>`，例如 `mr-verify-245983`。Worker 和审核都会避开本绑定的分支、主控和 `hc ls --all --json` 中已有终端的后缀，包括已退出但尚未移除的终端。连续 5 次冲突则报错，不追加序号。
- 旧绑定和已有终端不改名。`hc ls --label plane_binding=<id>` 可查看新启动的绑定会话，不能通过后缀推断归属。

遇到 `worktree_prepare_failed:fetch`，检查调度机的远端访问权限和主分支是否存在，恢复后执行 `herdr-ctl retry <id>`。若是 `worktree_prepare_failed:conflict`，先核对同名分支和目录的归属。准备失败后，`retry` 和 `clean` 都会保留现场，需要先处理冲突再重试。

**旧版本升级**。先完结或人工接管在途工单。新版不兼容旧验收命令、启动变量与分池配置。对照 [`.env.example`](.env.example) 更新各机器的 `.env` 和 `.env.local`，检查自建模板的命令占位符，运行 `./install.sh` 同步守护进程、CLI、协议和模板，再按「一、安装」重新加载服务。安装脚本保留旧名模板，确认无会话依赖后由人工清理。旧版遗留的 `ci-<ident>` 临时模拟器同样需要人工核实处理。

四个 Herdr 模板的正文与具体 Agent CLI 解耦，启动命令统一通过 `.env`（或 `.env.local`）的环境变量注入，**切换模型或参数不会修改仓库内的 `templates/herdr/*.md`（零 Git 变更）**。[Herdr 模板格式](https://github.com/herdrdev/herdr-core/blob/master/docs/templates.md)

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ORCHESTRATOR_COMMAND` | 必填 | 工单主控 `plane-orchestrator`，示例使用 Codex |
| `WORKER_COMMAND` | 必填 | 通用 `plane-default-worker` 与 App `plane-app-worker` 共用，示例使用 agy |
| `MERGE_REVIEWER_COMMAND` | 必填 | 独立合并审核模板 `plane-merge-reviewer` |
| `TOOLS_USE_PROMPT` | 空 | 各模板正文 `{{TOOLS_USE_PROMPT}}` 处的工具调用说明，按机器配置优先用 CLI 还是 MCP；未配置不报错 |

三个变量对每份模板都可用：模板在自己的 frontmatter `command` 里用 `{{变量名}}` 声明取哪一个，安装时替换。以后新增自定义模板时，在 `command` 里按需任选其中一个即可，不用改安装脚本。

仓库模板本身不写死默认命令，安装时模板引用的变量缺失或非法会直接报错；推荐示例见 [`.env.example`](.env.example)。

使用 `kiro-cli` 且 `command` 带 `--trust-all-tools` 时，Kiro CLI 交互式启动会先弹出默认选中 `No, exit` 的警告框，`hc run --bg` 派发时无人应答，会话会一直停在这一步。先在本机执行一次 `kiro-cli settings chat.disableTrustAllConfirmation true`（写入 `~/.kiro/settings/cli.json`，对本机所有 Kiro 会话生效），此后启动不再弹出。各 CLI 的免确认参数见 [`templates/README.md`](templates/README.md)。

`./install.sh` 与 `bun run templates` 会按 `已有环境变量 > .env.local > .env` 渲染模板并安装到 `~/.config/herdr-core/templates/`（内容变化时自动备份旧文件）。修改 `.env` 中上述启动命令后运行 `bun run templates` 即可同步，新启动的会话会采用更新后的命令。运行 `hc templates` 查看已安装的模板。

### 自建和派发 Worker

将 [自建示例](templates/examples/custom-worker.md) 复制到 Git 忽略的 `templates/herdr/local/`，修改文件名、模板名与职责说明，避免与内置模板重名。执行 `bun run templates` 后，用 `herdr-ctl dispatch list` 检查结果。直接安装到 Herdr 模板目录的自建模板也能被发现。

发现规则只看 `hc templates --json` 的加载结果。无加载错误且 `description` 以 `plane-worker[read,write,verify] ` 开头、后接职责描述的模板才可派发。方括号里可只写支持的模式，以英文逗号分隔，不加空格。模板名不要求指定前缀。

| 主控命令 | 用途 |
| --- | --- |
| `herdr-ctl dispatch list` | 返回可用模板的 `name`、`modes`、`description` |
| `herdr-ctl dispatch children` | 列出存活的直属终端，含地址、模板、job、access 与状态 |
| `herdr-ctl dispatch run <模板> <模式> --binding <id>` | 仅绑定主控可调用。从标准输入读任务，校验模板和模式，在同一 worktree 启动 Worker，检查返回的 `first_message.sent` |

主控按依赖和文件归属派发任务。每个文件同一时间只有一个写入者。Worker 的 `read`、`write`、`verify` 分别用于只读分析、限定范围修改和独立复核。复核者不能是作者。Worker 不下派、不提交、不推送、不写 Plane 或 GitLab。主控核实 `[ORCH_RESULT]` 后，用 `hc send` 向可复用的原 Worker 续派，保留 job 和权限，rev 递增。工单下的 Worker 数量和并发均不设上限。

主控只读检查业务文件，负责操作 Git 索引、提交和交付。首次交付先形成本地单提交，验收后将 `accept-r<轮次>.md` 写入 `ARTIFACTS_ROOT/<id>/`，用 `herdr-ctl review record-acceptance` 登记与 HEAD 一致的 SHA。只有对应轮次、提交和报告已登记 PASS，才能执行 `prepare-delivery`，随后推送、创建 MR 并 `record-delivered`。评论批次用 `accept-<批次>-r<轮次>.md`，仅回复且 `batch-scope` 返回 `reuse_pass` 时可沿用已有通过记录。详见[主控模板](templates/herdr/plane-orchestrator.md)。

### App 设备与并行

平台检测只给主控和面板提供提示。App Worker 使用本机已有模拟器、AVD 或真机，不创建、删除或擦除设备。使用前按平台和设备标识原子取锁，测试结束仅关闭由自己启动的设备并释放锁。守护进程回收工单时按 `owner` 中的 `binding` 清理残留锁。锁目录位于队列数据库同级的 `device-locks/`，默认 `~/.local/share/herdr-queue/device-locks/`。自定义 `QUEUE_DB` 时需确保 Worker 与守护进程使用相同锁目录。

设备占用或不可用时，Worker 先完成其余检查，再回报 `device_busy` 或 `device_unavailable`。主控按交付受阻处理，设备可用后用 `herdr-ctl resume <id>` 补跑并重新验收。

## 四、Plane 后台配置

1. **API Token**：每个 workspace 各配一个，填入 `PLANE_WORKSPACES` 对应项（或单 workspace 的 `PLANE_API_KEY`）。
   社区版页面上只能建个人 Token（Profile Settings → API tokens），操作会记在本人名下。
   要让操作记在 workspace 的机器人账号（`bot_user_...`，类型 `WORKSPACE_SEED`）名下，需在 Plane 容器的
   Django shell 里用 `APIToken.objects.create(user=<该 workspace 的机器人>, workspace=<workspace>, label="plane-herdr-daemon")` 创建。
   这种 Token 只能访问所属 workspace，不能跨 workspace 共用。
2. **Webhook**：每个 workspace 的 Workspace Settings → Webhooks → Add webhook：
   - URL：`<daemon 入口>/webhooks/plane/workspaces/<slug或uuid>`
     （多 workspace 必须用带 key 的路径或各配裸路径；单 workspace 两种都行）
   - daemon 地址是私网 IP 时，Plane 的 SSRF 防护会拦截投递，需按 IP 放行；daemon 与 Plane 同机时，
     Webhook 不能与 Plane 用同一个主机名，改填 `http://host.docker.internal:8901/...` 并放行该主机名
     （见 `server-deploy/plane-override.env.example`）
   - Events 勾选 **Work items**（创建与更新）
   - 社区版没有按项目或标签的筛选，workspace 内所有工单事件都会投递；只处理部分项目时配置
     `PLANE_WEBHOOK_FILTER`（见「二、Workspace 配置」）
   - Secret key（`plane_wh_...`）填回 `.env` 并 `bun run restart`
3. **命名约定**：仓库解析优先级为 `repo:xxx` 标签（单条覆盖）→ 项目 description 中首个
   `repo:group/name` 声明（项目级默认，推荐写在这里，新单只打 agent-ready）→ Plane Project 名。
   取到的末段必须与 GitLab 仓库 Path 完全一致（仅 `a-z 0-9 . _ -`），否则 clone 不到。
4. **新项目授权**：Plane 的项目权限不继承 workspace 角色，守护进程的机器人账号必须是项目成员才能读写工单，
   否则处理该项目工单会 403。机器人账号在网页的成员管理里不显示，MCP 的 `add_to_project` 在 v1.5.x 上也不可用。
   新建项目后由项目管理员在仓库目录下执行一次 [`scripts/plane-add-bot.ts`](scripts/plane-add-bot.ts)：

   ```bash
   config="${XDG_CONFIG_HOME:-$HOME/.config}/plane-herdr/.env"
   [ -f "$config" ] || config="$PWD/.env"
   bun --env-file="$config" scripts/plane-add-bot.ts --api-key <管理员令牌> <项目标识或 UUID>
   bun --env-file="$config" scripts/plane-add-bot.ts --api-key <管理员令牌> --workspace <slug> <项目标识或 UUID>    # 配置了多个 workspace 时
   ```

   这是给管理员的独立工具，不属于守护进程。令牌是项目管理员本人的个人访问令牌，只在命令里传入
   （`--api-key -` 时从标准输入读），不从环境变量读取。Plane 地址与 workspace 复用环境变量 `PLANE_URL`、
   `PLANE_WORKSPACE`（上例通过 `--env-file` 传入配置文件，`PLANE_WORKSPACES` 只配一个时取它，配了多个时必须用
   `--workspace` 指定），也可以用 `--url`、`--workspace` 覆盖。
   `--all` 处理 workspace 内全部未归档项目，`--dry-run` 只检查不修改，已在项目里的自动跳过。
   默认授予项目管理员角色，与已有项目一致，`--role member|guest` 可收紧。

## 五、GitLab 后台配置

1. **开发角色 PAT**：Preferences → Access Tokens，建一个带 `api` 权限的 Token 填入 `GITLAB_TOKEN`，
   用于搜索 clone URL、查询项目、创建 MR 和 MR 状态对账。单角色部署只需这一个 Token。
2. **审核角色 PAT（可选）**：分角色部署时，为审核账号建一个带 `api` 权限的 Token 填入
   `GITLAB_MERGE_TOKEN`，仅用于独立审核的 MR 查询、评论和合并；留空时回退 `GITLAB_TOKEN`。
3. **SSH 免密**：终端跑一次 `ssh -T git@你的GitLab域名` 把主机指纹写入 known_hosts，
   且私钥已入 Keychain（`ssh-add --apple-use-keychain ~/.ssh/id_ed25519`）——
   launchd 后台 clone 无人点确认。
4. **Webhook**：群组（推荐）或各仓库 Settings → Webhooks：
   - URL：`<daemon 入口>/webhooks/gitlab`
   - Secret token：`openssl rand -hex 20` 生成，填入 `.env` 的 `GITLAB_WEBHOOK_TOKEN`
   - Trigger 勾选 **Merge request events** 与 **Comments**
   - 若私有化 GitLab 需回调内网地址，管理员在 Admin → Settings → Network →
     Outbound requests 允许。

## 六、端到端联调清单

1. `LOG_RAW_PAYLOAD=1` 默认开启：第一次真实 Webhook 会把原始 payload 打进
   `~/Library/Logs/herdr-mac-daemon.log`。**先核对其中的 `labels` / `sequence_id` /
   `project` 字段形态**（Plane v2 的 labels 是 UUID 数组，daemon 自动做 UUID→名称映射，
   映射失败会打 `[warn]`，对照日志修正）。
2. 在 Plane 给一条处于 `backlog` 或 `unstarted` 分组的测试 Work Item 打 `agent-ready` → 日志依次出现
   `[enqueue] ws=...` →（本地无仓库时）`[clone]` → `[spawn]`。
3. 用 `hc ls` 和 `git worktree list` 核对工作树与分支后缀一致、主控后缀独立。安排两项独立修改，用 `hc ls --label plane_binding=<id>` 核对绑定终端和父子关系，在面板查看 job，另用 `dispatch children` 核对 access。另用远端不可达的隔离仓库确认准备失败时未启动主控，主仓保持原状。
4. 用 `herdr-ctl reports <id>` 核对验收报告及 PASS 对应的提交，用 `herdr-ctl ls` 核对原 MR 绑定。评论 `@plane 请补充回归测试`，确认原工作树和可复用 Worker 被续派。
5. 让另一条测试工单缺少必要验证条件，确认首次交付进入 `blocked`、本地提交保留、远端无分支和 MR。等空闲窗口结束，确认终端树已回收、日志仍可读。补齐条件后用 `herdr-ctl resume <id> --note "已补齐验证条件"` 验证新主控续接并交付。
6. 在已有 MR 的测试绑定上让返修受阻，核对远端 SHA 未变、`@plane resume` 无效。补齐条件后发新 `@plane` 修改意见，确认从 `blocked` 回到 `working`，验收通过后一并推送原 MR，回到 `mr_open`。
7. 开启 `AUTO_MERGE_ENABLED=1` 时，核对独立审核只接手 `mr_open`。在需人工审查的测试 MR 上处理问题后单独评论 `@plane resume` 或运行 `herdr-ctl mr resume --binding <id>`，核对原 MR、等待状态与待审 SHA。
8. 分别合并、关闭测试 MR，核对 `merged` / `closed`、工作树回收和 Plane 关单条件。单独检查有未推送提交的受阻工单在合并或关闭时保留现场。
9. 在可放弃的测试绑定上分别验证 `herdr-ctl log <id>`、`retry <id>`、`clean <id>`。

> 冒烟已通过（本仓库开发期实测）：healthz、裸路径 try-all 验签、workspace 路径按 UUID
> 精确验签、错密钥 401、GitLab 错 token 401、未知路径 404、双 workspace 入队字段、
> 仓库缺失时标 failed 的失败回收。

## 七、环境变量调参（.env）

完整配置及注释见 [`.env.example`](.env.example)。新增或调整 [`src/config.ts`](src/config.ts) 的环境变量时，同步更新该示例。

守护进程与 `herdr-ctl` 先用显式指定的 `HERDR_ENV_FILE`，否则查找 `${XDG_CONFIG_HOME:-$HOME/.config}/plane-herdr/.env`，固定配置缺失时读取 plist 或 systemd unit 的 `HERDR_ENV_FILE`。不会按当前工作目录查找配置。键值优先级为已有环境变量 > 同目录 `.env.local` > `.env`。固定配置文件权限应为 0600，权限不符会提醒，启动继续。

修改配置后执行 `bun run restart`。启动命令变更还需执行 `bun run templates`。如果配置路径、Bun 路径或 `EXTRA_PATH` 改变，重跑 `./install.sh`，macOS 需执行 `bun run stop && bun run start` 重新加载 plist，Linux 的 `bun run restart` 会先执行 `systemctl daemon-reload`。

| 变量 | 默认 | 说明 |
|---|---|---|
| `PLANE_WORKSPACES` | 空 | 多 workspace JSON；设置后忽略单值三件套 |
| `PLANE_URL` | 必填 | Plane 实例地址（全 workspace 共用） |
| `PLANE_WORKSPACE` / `PLANE_API_KEY` / `PLANE_WEBHOOK_SECRET` | 单值回退 | `PLANE_WORKSPACES` 为空时生效 |
| `SEARCH_ROOTS` | 空 | 额外的仓库搜索根目录，用冒号分隔，例如 `~/Desktop/lejian:~/Desktop/projects` |
| `SEARCH_MAX_DEPTH` | 3 | 搜索最大下钻深度（遇 `.git` 即停不进仓库内部，跳过 node_modules 等目录，命中取最浅） |
| `ORCHESTRATOR_COMMAND` | 必填 | 新工单与续接使用的主控启动命令。模板名固定为 [plane-orchestrator](templates/herdr/plane-orchestrator.md)，可在原文件中修改提示词 |
| `MAX_CONCURRENT` | 3 | 所有平台共用的工单并发上限，首次开发与 MR 返修共用，受阻绑定不占槽 |
| `MAX_FIX_ROUNDS` | 2 | 首次交付或每个评论批次最多返修次数，不含初验 |
| `MAX_WORKING_SECONDS` | 10800 | 工单执行时限（秒，含返修），只计有 Agent 处于 `working` 的时间，停摆期间暂停 |
| `STALL_RELEASE_SEC` | 300 | 停摆多久后该工单不再占用并发槽（秒），恢复工作后重新占用；`0` 表示立即释放 |
| `STALL_MAX_SECONDS` | 21600 | 单次停摆多久后按超时收口（秒），需长于额度限制的恢复窗口；`0` 表示不因停摆收口 |
| `WORKER_IDLE_TIMEOUT_SECONDS` | 900 | 交付或受阻后主控与 Worker 树的空闲保留时间（秒），`0` 表示立即回收 |
| `BOOT_GRACE_SEC` | 30 | 启动宽限期，防误判死亡 |
| `REVIEW_TRIGGER_KEYWORD` | @plane | MR 返修评论触发词。整条评论为 `<触发词> resume` 时申请恢复独立审核。留空时普通评论都能触发返修，恢复指令仍为 `@plane resume` |
| `REVIEW_DEBOUNCE_SEC` | 15 | 连续多条评论的聚合窗口 |
| `TARGET_LABEL` | agent-ready | 触发标签 |
| `PATROL_INTERVAL_MIN` | 60 | 兜底巡检间隔（分钟），负数关闭，`0` 使用默认值 |
| `POLL_INTERVAL` | 10 | 空闲时槽位巡检间隔（秒） |
| `GITLAB_GROUP` | 空 | 所有仓库同一群组时填写，免去 API 搜索 |
| `GITLAB_POLL_INTERVAL_SEC` | 0 | GitLab 活跃 MR 主动拉取间隔（秒）；`0` 关闭（默认），Webhook 进不到内网时设为正整数（如 `30`）定时拉取合并/关闭状态与评论，无活跃 MR 时 0 请求 |
| `GITLAB_TOKEN` | 空 | 开发角色 PAT，需 `api` 权限：仓库/项目查询、创建 MR、MR 对账；单角色部署也用于审核合并 |
| `GITLAB_MERGE_TOKEN` | 空 | 审核角色 PAT，需 `api` 权限：独立审核查询、评论与合并；留空回退 `GITLAB_TOKEN` |
| `AUTO_MERGE_ENABLED` | 0 | 纯全局独立审核/自动合并开关；`1` 启用，默认关闭 |
| `MERGE_REVIEWER_COMMAND` | 必填 | 独立合并审核启动命令。模板名固定为 [plane-merge-reviewer](templates/herdr/plane-merge-reviewer.md)，可在原文件中修改提示词 |
| `AUTO_MERGE_DELAY_SEC` | 300 | 每次进入 `mr_open` 的统一人工处理延时，与 CI 并行计时 |
| `AUTO_MERGE_MAX_ROUNDS` | 2 | 独立审核轮次上限（含首次），超限转人工 |
| `AUTO_MERGE_REVIEW_TIMEOUT_SEC` | 900 | 单次独立审核超时 |
| `AUTO_MERGE_CI_GRACE_SEC` | 15 | `head_pipeline` 为空时的创建宽限，超过视为无 CI |
| `MAX_MERGE_REVIEW_CONCURRENT` | 1 | 全局独立审核并发上限，且同仓库串行 |
| `AUTO_MERGE_DELETE_SOURCE_BRANCH` | 1 | `herdr-ctl mr merge` 是否删除远端源分支 |
| `LOG_RAW_PAYLOAD` | 1 | 联调期记录原始 payload，稳定后改 0 |
| `FEISHU_WEBHOOK`、`DINGDING_WEBHOOK`、`WEIXIN_WEBHOOK`、`TELEGRAM_*`、`EMAIL_*`、`PUSHPLUS_TOKEN`、`SERVERPUSHKEY` | 空 | 通知渠道凭据；配置了哪个就向哪个发送工单与 MR 状态通知，可多选，见 [通知说明](docs/notify.md) |
| `NOTIFY_EVENTS` | `delivered,delivery_blocked,fix_done,fix_needs_human,failed,blocked,auto_merge_needs_human` | `delivery_blocked` 表示交付受阻，`blocked` 表示终端停摆，另可选 `merged`、`closed` |
| `EXTRA_PATH` | 空 | 生成 plist 或 systemd unit 时追加到 `PATH` 最前面的目录，冒号分隔 |
| `PORT` | 8901 | 本地监听端口（改端口需同步 Plane/GitLab 后台的 Webhook 地址） |

## 八、已知限制与后续增强

- **本地仓库搜索以 `.git` remote 为准**（remote URL 末段 === 仓库名即可命中，本地目录名可不同；
  worktree 的 `.git` 文件或未配 remote 时退回目录名精确匹配）。遇 `.git` 即停止下钻——仓库内嵌套的
  submodule/vendor 不算主仓；多命中取路径最浅并打 `[search]` 日志。
  命中的已有工作副本直接复用（本地分支/stash 都在），
  worktree 仍统一建在 `WORKSPACE_ROOT/.worktrees/` 下。匹配只缓存命中结果——手动 clone 新仓库后
  无需重启 daemon 即可被发现。
- **一个 Work Item 只绑一个仓库**（取第一个 `repo:` 标签，否则项目 description 首个
  `repo:` 声明，再否则 Project 名）。
  跨仓联调请拆成两条 Work Item；如需 fanout 可在 `enqueueWorkBinding` 里展开多个绑定。
- **内网无 Webhook 或掉线推送兜底**：
  - **GitLab 侧**：默认依赖 `/webhooks/gitlab` 推送（`GITLAB_POLL_INTERVAL_SEC=0`，不发额外请求）。如果 GitLab 推送进不到内网，在 `.env` 开启 `GITLAB_POLL_INTERVAL_SEC=30`（或 `60`），守护进程只针对本地 SQLite 中带 `mr_iid` 的活跃绑定定时拉取 MR 状态（合并/关闭自动收口）和 `@plane` 评论（按 `gitlab_note_id` 幂等去重入库），无活跃 MR 时 0 请求；与 Webhook 并存时也不会重复触发。
  - **Plane 侧**：启动 15 秒后首次巡检，此后每 `PATROL_INTERVAL_MIN` 分钟一轮（默认 60）。只补入带 `agent-ready`、**从未有过绑定**且分组为 `backlog`、`unstarted` 或 `triage` 的工单。派发时仍检查上游依赖。
  - 手动补救：`herdr-ctl sync`（或 `bun run sync`）立即对账一次。
- 旧版 Plane CE 的 API 路径可能是 `issues` 而非 `work-items`：关单函数已做 404 回退，
  日志会标注实际使用的路径。
- `hc` 终端名限 32 位小写字母、数字、点、下划线和连字符。新终端通过 `plane_binding` 标签标明归属。旧终端没有标签时按已登记的终端地址、完整名称和父子关系核对。
- 多个 **Plane 实例**（不同域名）暂不支持：`PLANE_URL` 只有一份；需要时把实例地址
  下沉到 `PLANE_WORKSPACES` 每项即可扩展。
