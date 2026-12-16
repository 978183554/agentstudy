# 多 Agent 编排系统设计

> 状态：设计稿 + 首版实现（O0–O5 已落地，见文末「实现状态」）。
> 本文只解决一个问题：**一台机器、一个工作区、一个对话窗口，怎么让多个编码任务并行推进而互不覆盖。**

---

## 0. 一句话

用户只面对一个对话窗口。窗口背后是一个**主控 Agent**：它拆任务、派给隔离在各自 worktree 里的
**执行子 Agent**；子 Agent 干完只交回「结论 + 可寻址证据 + 补丁 + 依赖版本」；一个**校验子 Agent**
跑确定性检查；通过后主控才把补丁应用到主工作区。做不了的冲突显式转人工。

用户不需要知道后台有几个 Agent。

---

## 1. 为什么做这层，以及不做什么

### 1.1 现有单 Agent 的能力与缺口

当前代码（S4 完成）已经具备：单会话事件日志、turn/step 主循环、工具（read_file / edit / run_command）、
统一截断、取消信号贯穿、错误变成喂回模型的信息。

一次只推进一个任务的场景下够用。但用户往往同时有几件互不相干的事：

| 问题 | 现状 | 期望 |
|---|---|---|
| 并行 | 一个会话同一时刻只能一个 turn（`turn.ts` 的 `running` Map） | 多个任务并行，且互不覆盖 |
| 验收 | 模型说"做完了" | 一条验收命令的退出码判定"做完没有" |
| 状态 | 在当前会话上下文里 | 任务账本可恢复、可解释 |

最危险的不是慢，是**静默覆盖**：两个会话同时改一个仓库，从各自视角看都成功了，
日志里也查不出来，最后工作区只剩一半改动。

### 1.2 不做的事（先划边界）

- **不解决"多个 Agent 同时写同一工作区"**——用 worktree 隔离让它不发生，而不是做个锁去协调。
- **不解决模型能力问题**。模型还是同一个模型，单任务的"做得对不对"不变。
- **不做多租户、多 Runtime、跨机器、协议标准化、多端前端投影**——单用户、单机、Web 界面。
- **不改内核**：不引入插件加载器、运行期注册发现或新依赖（`AGENTS.md` 硬约束 1）。
- **不追求自动合并冲突**：冲突做不了的，转人工是正确终态。

---

## 2. 角色

| 角色 | 是什么 | 能做什么 | 不能做什么 | 上下文里有什么 |
|---|---|---|---|---|
| **主控 Agent** | 一个特殊会话，唯一写入口 | 拆任务、派发、收结果、调用校验、应用补丁、问用户 | 不直接改文件、不跑命令 | 用户目标、任务账本、决策与墓碑、摘要索引 |
| **执行子 Agent（worker）** | 独立会话 + 独立 worktree | 读、改、跑测试；产出补丁与证据 | 不碰主工作区；不自批权限；不能自证"完成" | 任务说明 + 必要文件切片 |
| **校验子 Agent（verifier）** | 只读会话 | 跑验收命令、检查补丁可应用、比对依赖版本、检查写集 | 不读执行方的结论；不写文件 | 任务、补丁、证据、仓库状态 |
| **合并子 Agent（merger）** | 只读执行者 | 对写集相交的两份补丁给出合并提案 | 不裁决；提案必须经全量测试 | 两份补丁、共同基线、相关文件 |
| **用户** | 人 | 给目标、授权、做取舍 | — | — |

```text
                  ┌──────────────────────────────┐
   用户 ──────▶   │ 主控 Agent（唯一写入口）      │
                  │ 目标 / 任务表 / 决策 / 墓碑   │
                  │ 工具：编排类，不含 shell/edit │
                  └───────┬──────────────┬───────┘
                          │ 派发          │ 收结果
                          ▼              ▼
                ┌──────────────────┐  ┌──────────────────┐
                │ 执行子 Agent × N  │  │ 校验子 Agent      │
                │ 每个一个 worktree │  │ 只读，不看结论    │
                └──────────────────┘  └──────────────────┘
                          │ 写集相交
                          ▼
                ┌──────────────────┐
                │ 合并子 Agent      │
                │ 只出提案          │
                └──────────────────┘
```

### 2.1 主控的工具集必须收窄

"主控不执行具体任务"**不能靠提示词**。它手里只要还有 `run_command` / `edit`，迟早会自己动手——
绕过子 Agent、绕过校验、也绕过 worktree 隔离。

所以主控的工具集是静态白名单：

```text
spawn_task     派发一个任务（带 writeSet 与验收命令）
list_tasks     查账本
task_status    取某个任务状态（含 UNKNOWN / STALE）
submit_verdict 触发校验（或读校验结果）
apply_patch    应用已通过校验的补丁（唯一改主工作区的路径）
ask_user       采集用户决定（审批 / 取舍）
```

`run_command`、`edit` 不进主控工具表——主控只保留 **`read_file`（只读，用来了解现状和确定写集）**
加三个编排工具：`spawn_task`、`wait_tasks`、`list_tasks`。它们的 `ModelToolSpec` 也不进 worker 请求。
工具表顺序稳定是前缀缓存的前提（`AGENTS.md` 硬约束 5），收窄是设计决定，不是开关。

### 2.2 子 Agent 之间互不可见

子 Agent 只能和主控交互，看不到彼此。协调只发生在主控。这样"结果为什么被采用"只有一条链路可查。

---

## 3. 数据契约

四类数据，缺一不可。字段名以实现为准，但**语义不能省**。

### 3.1 Task（主控 → 子 Agent）

```json
{
  "taskId": "task-003",
  "goal": "修复 tests/test_auth.py 中 test_login_requires_auth 的偶发失败",
  "scope": {
    "writeSet": ["src/auth.py", "tests/test_auth.py"],
    "readOnly": ["pyproject.toml"]
  },
  "baseCommit": "a1b2c3d",
  "acceptance": {
    "command": "pytest tests/test_auth.py -x",
    "expectExit": 0
  },
  "deadline": "2026-12-16T20:00:00+08:00",
  "parentTaskId": null
}
```

- `writeSet` 是**硬约束**：子 Agent 改了以外的文件，校验直接失败（见 7.2）。
- `acceptance` 必须可自动执行。写不出验收命令的任务，说明还没想清楚"什么叫做完"。
- `baseCommit` 是隔离基线，也是补丁能否应用的依据。

### 3.2 AgentResult（子 Agent → 主控）

```json
{
  "taskId": "task-003",
  "status": "DONE",
  "conclusion": "verify_token 在 token 缺失时返回 None，而不是抛 401",
  "evidence": [
    {
      "kind": "command",
      "cmd": "pytest tests/test_auth.py -x",
      "exitCode": 1,
      "outputRef": "artifact://task-003/pytest-before.log"
    },
    { "kind": "file", "path": "src/auth.py", "line": 42, "version": "sha256:9f2c" }
  ],
  "patch": "--- a/src/auth.py\n+++ b/src/auth.py\n@@ ...",
  "assumptions": [
    { "kind": "file", "path": "src/models.py", "version": "sha256:7a1e" }
  ],
  "verification": { "command": "pytest tests/test_auth.py -x", "exitCode": 0 }
}
```

要点：

- **证据必须可寻址**：命令 + 退出码 + 输出位置，或文件 + 行号 + 版本。散文不算证据。
- **assumptions 是"我依赖过什么"**，用于检测陈旧读（见 7.2 第 3 项）。
- **patch 不直接应用**：子 Agent 只提交候选。
- `status` 只表示"子 Agent 认为完成了"，不等于任务完成（见 4）。

### 3.3 Verdict（校验子 Agent → 主控）

```json
{
  "taskId": "task-003",
  "verdict": "PASS",
  "checks": [
    { "name": "acceptance", "result": "PASS", "detail": "pytest exit 0" },
    { "name": "patch-applies", "result": "PASS" },
    { "name": "assumptions-valid", "result": "PASS" },
    { "name": "write-set-respected", "result": "PASS" }
  ],
  "reasons": []
}
```

`verdict` 三选一：`PASS` / `FAIL` / `NEED_HUMAN`。`FAIL` 必须带失败输出（可执行信息），
不能只写"校验失败"。

### 3.4 MergeProposal（合并子 Agent → 主控）

```json
{
  "conflictId": "merge-001",
  "tasks": ["task-003", "task-004"],
  "strategy": "three-way",
  "resultPatch": "...",
  "testCommand": "pytest -q",
  "testExit": 0
}
```

合并子 Agent 只出提案；是否接受由主控按"测试通过 + 可回退"判断（见 5.6）。

---

## 4. 任务生命周期

```text
QUEUED ──dispatch──▶ RUNNING ──result──▶ RETURNED ──verify──▶ VERIFYING
                        │                   │                   │
                        │                   │             ┌─────┴─────┐
                        │                   │             ▼           ▼
                        │                   │         ACCEPTED     FAILED
                        │                   │             │           │
                        │                   │        ┌────┴────┐      │
                        │                   │        ▼         ▼      │
                        │                   │      APPLIED   NEED_HUMAN│
                        │                   │        │              │
                        │                   │        ▼              ▼
                        │                   │       DONE          CLOSED
                        │                   │
                        ├── UNKNOWN（崩溃，没有 result）
                        └── CANCELLED
```

术语：

- **RETURNED** = 子 Agent 交回了结果，不等于任务完成。
- **ACCEPTED** = 校验通过；**APPLIED** = 补丁真正落到主工作区；**DONE** 才是终态。
- **FAILED** = 校验不通过（可退回 RUNNING 重试，重试次数有上限，默认 2）。
- **STALE** = 依赖版本变了，不能用（走 7.2 第 3 项，不重试，回到主控重新评估）。
- **UNKNOWN** = 子 Agent 会话中断且没有 result。**不自动重试**：副作用可能已经发生。
- **NEED_HUMAN** = 冲突或取舍。

三条规则：

1. **"子 Agent 说完成了"不等于完成。** 只有确定性校验通过才 ACCEPTED。
2. **状态是事件投影，不是内存状态**（`AGENTS.md` 硬约束 3）。
3. **每个状态迁移都要有可解释的理由**（reasonCode + 触发事件）。

---

## 5. 隔离与写入

### 5.1 为什么不是锁

锁只能阻止"同时写"，防不住"基于旧内容的正确改动"。A 读了 `verify_token` 返回 dict，
去改 `middleware.py`；B 同时把返回值改成对象。文本零冲突、补丁都能应用、测试可能全绿——
锁一点用都没有。

所以**单写入口 + 物理隔离 + 候选提交**：

```text
子 Agent 只能在自己的 worktree 里改
→ 交回 patch + writeSet
→ 主控校验后原子应用到主工作区
→ 主工作区任何时刻只有一个写者（主控）
```

### 5.2 worktree 生命周期

```text
任务派发 → git worktree add .worktrees/task-003 -b task/<id> <baseCommit>
任务运行 → 子 Agent cwd = 该 worktree；它看不到主工作区后续变化
任务结束 → git -C .worktrees/task-003 diff > patch
清理     → 任务 DONE/CLOSED 后移除 worktree 与临时分支
审计     → 被拒绝/冲突的 worktree 保留到用户确认后再清
```

注意：

- `.worktrees/` 必须在 `.gitignore` 里（或放仓库外），不能污染 `git status`。
- Windows 上 worktree 含中文路径小心编码问题（现有工具已按 UTF-8 处理）。
- 创建/删除 worktree 是 git 子进程调用，失败必须变成结构化错误，不能抛异常。

### 5.3 写集检查

```text
git -C <worktree> diff --name-only   （含未跟踪文件）
必须 ⊆ task.scope.writeSet
否则 verdict.write-set-respected = FAIL，不应用
```

另有两条：

- 子 Agent 必须在任务中声明"我改了什么"，与 git 实际变更对照；不一致也要报。
- 如果任务期间外部有人改了主工作区（比如用户自己），应用前先做一次 `git diff` 对齐。

### 5.4 应用补丁

主控的 `apply_patch` 是唯一写主工作区的路径：

```text
1. 校验 verdict == PASS
2. 主工作区干净（或基于 baseCommit 的预期变更）
3. git apply --check 通过
4. git apply（原子：成功则全部应用，失败则不变更）
5. 记录 task/apply 事件（含 commit 或 diff 摘要）
```

不能用 `edit` 逐文件重放——那会破坏"要么全应用要么不应用"的原子性。

### 5.5 写集相交

派发前检查：新任务的 `writeSet` 与在途任务相交？

- 相交 → 排队（不并发）；或交给主控决定"是否拆开写集"
- 不相交 → 允许并发

**写集相交不自动合并。** 这是默认拒绝并发的唯一理由，不是错。

### 5.6 合并提案

只发生在"两个任务都完成、写集相交、用户希望合并"时：

```text
1. 主控建临时 worktree，基于共同 base
2. 依次应用两份补丁（可能冲突）
3. 合并子 Agent 出 MergeProposal（带理由）
4. 应用提案 → 跑**全量测试**
5. 全绿 → ACCEPTED；失败 → 回退 worktree，转 NEED_HUMAN
```

合并子 Agent 只读、只出提案。**它不裁决"哪个方案对"**，只做文本冲突的消解和理由说明。

---

## 6. 上下文管理

现有代码里 `CompactionData` 已占位（`session/types.ts`），压缩在 M2 才实现。本层的设计要与它对齐：

### 6.1 三条约束（来自 `AGENTS.md`）

- 压缩**只能追加事件**，不能删除或改写历史（硬约束 4）。
- 事件日志是唯一真相源，上下文从日志投影（硬约束 3）。
- system prompt 是常量，易变信息作为消息进序列（硬约束 5）。

### 6.2 三级策略

```text
一级：确定性修剪（不调模型）
  旧的工具输出 → 一行摘要 + 指针（"已省略 N 字节，原文见 artifact://…"）
  仍超阈值才进二级
二级：分段摘要
  把一段历史压成摘要事件（带锚点：覆盖的 seq 区间、涉及文件、关键决定）
三级：换窗
  结构化事实 + 会话纲要 + 最近 N 轮
```

顺序不能反：先做无语义损失的规则修剪，再摘要，最后才重开窗口。

**摘要不压摘要**：分段的摘要固定在窗口头部，之后的摘要只压"摘要之后的新内容"。

### 6.3 按需加载

历史与账本可能很长。子 Agent 和主控拿到的不是全量：

```text
先给「分段摘要索引」：每段一行（标题 / 涉及文件 / 时间 / 结论）
模型判断哪几段相关 → 展开选中段
```

常驻、不参与筛选的东西（避免模型判断错导致丢约束）：

- 用户约束与否定约束（"不要改 CI 配置"）
- 已确认的决定
- 验收命令
- 当前任务目标

### 6.4 摘要合并与锚点

摘要累积到预算 → **同级合并**（相邻两段合一段），不是无限叠加。
合并时保留 `covers`（覆盖的 seq）和 `anchors`（文件/版本/commit），丢失的只是叙述，可追溯性不丢。

### 6.5 主控与子 Agent 的上下文差异

- 主控：目标 + 账本 + 决策/墓碑 + 摘要索引；**不装**子 Agent 的中间执行过程。
- 子 Agent：任务说明 + 必要的文件切片；**不装**其他任务的历史。
- 子 Agent 完成后返回的 AgentResult 进入主控上下文，但它的原始 transcript 留在自己的会话里。

---

## 7. 校验

### 7.1 四层

| 层 | 查什么 | 谁做 | 成本 |
|---|---|---|---|
| **1 结构** | 字段齐不齐、类型对不对、证据格式 | 代码（TypeScript 类型 + 运行时校验） | 微秒 |
| **2 确定性** | 验收命令、补丁可应用、依赖版本、写集 | 代码 + 跑命令 | 秒级 |
| **3 语义** | 结论是否被证据支持 | 模型（最后手段） | 一次调用 |
| **4 人工** | 业务取舍 | 人 | 分钟 |

顺序：**便宜的在前，贵的在后**。结构不对不跑测试；测试不过不叫模型。

### 7.2 四类确定性检查

```text
acceptance          跑 task.acceptance.command，看退出码
patch-applies       在干净 worktree 上 git apply --check
assumptions-valid   result.assumptions 里每个文件 hash 与当前比对；不等 → STALE
write-set-respected git diff --name-only ⊆ task.scope.writeSet
```

`assumptions-valid` 就是"陈旧读"检测：

```text
子 Agent 声明：我依赖 src/models.py @ sha256:9f2c
校验时读当前：src/models.py 现在是 sha256:8b3f
→ STALE，退回原任务，不应用
```

### 7.3 校验方的独立性

- 校验子 Agent **不读执行方的 `conclusion`**。输入只有任务、证据、补丁、仓库状态。
- 若用模型做第 3 层，问法要防锚定：

```text
× 错：这是结论和证据，请判断它对不对
✓ 对：以下是 diff 和验证结果，请只回答"这些证据支持哪些结论"
```

- 校验本身有副作用（跑测试写缓存）→ 在**临时 worktree** 里跑，不污染主工作区。

### 7.4 结果处置

```text
结构失败    → 退回，不通知用户
确定性失败  → 退回，附失败输出（让子 Agent 自己改）
语义不成立  → 退回，标"结论与证据不符"
取舍        → NEED_HUMAN，附提案 + 证据 + 差异
```

### 7.5 值得盯的指标

```text
一次退回后自愈率    校验失败后下一轮就通过的占比
STALE 率           依赖变更导致的拒绝占比（高了说明任务太长或粒度太大）
人工转交率         多少任务最终需要人决定
平均校验耗时       以及失败原因是哪一类
```

---

## 8. 工具执行记录与流式

### 8.1 每次调用一条记录

现有 `tool/result` 已有 `callId`、`blocks`、`isError`、`code`、`durationMs`（`session/types.ts`）。
本层扩展：

```json
{
  "callId": "call_01",
  "name": "run_command",
  "command": ["pytest", "tests/test_auth.py", "-x"],
  "cwd": ".../.worktrees/task-003",
  "exitCode": 1,
  "durationMs": 2400,
  "outputBytes": 81233,
  "truncated": true,
  "spillRef": "artifact://task-003/pytest.log"
}
```

模型看到的是**截断后的预览**，磁盘上保留全量 + 元数据。两者分离：
上下文压缩可以把预览压掉，但记录永远在（回答"它到底跑过什么"）。

### 8.2 流式工具调用

工具调用的参数是分片到达的：

- 按 `call_id` 累积参数片段，**不看 JSON 能不能解析**；
- 只在 `done` 事件（或等价信号）到达后才组装、执行；
- EOF 时若没有收到 done，判**不完整**，不执行。

现有 DeepSeek 适配层已经按 `index` 组装 tool_call 参数（见 `S3-DESIGN.md`）；本层沿用同一条纪律，
并把"不完整"显式变成错误结果。

---

## 9. 权限边界

### 9.1 默认只读 + 逐次授权

- 默认 `read-only`（`AGENTS.md` 硬约束 6），写必须显式开启。
- 升权单向：`read-only → workspace-write → full`，且**只对当次调用生效**。没有"永久允许"。
- 审批无人应答 → 拒绝（`approval/decision` 已有 `scope: 'once' | 'session'`；本层不扩大 scope）。

### 9.2 审批绑定版本

审批请求不只是"要不要执行这条命令"，还要带：

```json
{
  "requestId": "appr-017",
  "taskId": "task-003",
  "writeSet": ["src/auth.py"],
  "targetVersions": { "src/auth.py": "sha256:9f2c" },
  "command": ["pytest", "tests/test_auth.py", "-x"]
}
```

若用户点"允许"时目标文件版本已变 → 判过期，重新发起审批。避免"批的是一件事，执行的是另一件事"。

### 9.3 路径与沙箱

- 路径校验：规范化 + **真实路径**（realpath / dev+ino 兜底），防 `../` 与符号链接绕过。
- 沙箱模式与审批策略分开建模（已经在 `types.ts` 里有 `SandboxMode`；M1 落实现）。
- 沙箱不可用 → 拒绝执行（fail-closed），不降级到裸跑。
- 子 Agent 的权限从任务继承（不超过主控授予的范围），不能自升。

---

## 10. 任务账本与恢复

### 10.1 账本是事件日志的投影

`AGENTS.md` 硬约束 3：会话事件日志是唯一真相源。所以任务账本不是第二份数据库，
而是主会话日志里 `task/*` 事件的投影。

主会话里新增事件类型（`session/types.ts` 的 `EventDataMap`）：

```text
task/create        { taskId, goal, scope, acceptance, baseCommit }
task/dispatch      { taskId, childSessionId, worktreePath }
task/result        { taskId, result }
task/verdict       { taskId, verdict }
task/apply         { taskId, applied, diffRef }
task/close         { taskId, status, reason }
task/tombstone     { taskId, reason, supersededBy? }
```

（字段细节以实现为准；形状冻结后只增不改。）

### 10.2 墓碑

被拒绝、被替代的结论不能直接丢：

```json
{ "taskId": "task-003", "verdict": "REJECTED", "reasonCode": "STALE",
  "reason": "src/models.py 已变更", "evidence": ["sha256:9f2c→8b3f"] }
```

作用：防止上下文压缩后模型把旧结论重新提出来；也支持事后问"为什么没采用它"。

### 10.3 恢复

```text
重启 → 重放主会话日志 → 重建任务表
  对每个 RUNNING 任务：
    - 有 result → 继续校验
    - 无 result → 标 UNKNOWN，不自动重试
    - 检查 worktree 是否还在；子进程是否残留
```

**未知结果不自动重试**：命令可能已经写了文件、已经跑了迁移。恢复时先让校验方看 worktree 状态，
由主控决定重派还是让用户处理。

### 10.4 幂等

- `taskId` 是幂等键：同一 taskId 的 result 重复投递只处理一次。
- 主控的 `apply_patch` 幂等：已应用过的补丁重复提交不产生二次变更。
- 事件追加失败 → 不继续（fail-closed）。

---

## 11. 与现有十层的关系

| 层 | 目录 | 本次新增 / 改动 | 阶段 |
|---|---|---|---|
| 编排层 | `src/orchestrate/` | 子 Agent 调度、任务状态机、worktree 协作者 | O0–O4 |
| 记忆层 | `src/session/` | 新事件类型 `task/*`、任务表投影 | O0 起 |
| 提示词层 | `src/prompt/` | 主控 prompt（编排指令）+ 子 Agent prompt（任务模板）；各自常量 | O0 |
| 模型接入层 | `src/llm/` | 不改；复用现有 DeepSeek 适配与流式解析 | — |
| 工具层 | `src/tools/` | 主控工具集收窄为编排类；新增 `spawn_task` 等 | O0 |
| 权限层 | `src/policy/` | M1 落地：模式 / 审批 / 路径边界；本层消费 | M1 → O2 |
| 执行层 | `src/exec/` | M1 落地：进程组与取消；本层加 worktree 管理 | M1 → O1 |
| 扩展层 | `src/extend/` | 不改（M3 才做 MCP / skills / hooks） | — |
| 存储层 | `src/storage/` | 账本走事件日志；worktree 路径与 artifact 落盘 | O1 |
| 交互层 | `web/` + `src/surface/` | 任务列表视图（只读展示；M1 之后可做） | O3 之后 |

### 约束对照

| `AGENTS.md` 硬约束 | 本设计如何满足 |
|---|---|
| 1 集成式，非插件 | 角色与工具编译期静态；没有运行期注册发现 |
| 2 只有 `main.ts` 可 import 各层 | 新模块通过构造函数传参接入 `main.ts` |
| 3 事件日志唯一真相源 | 任务表 = `task/*` 事件投影；不建平行数组 |
| 4 压缩只追加事件 | 6.2 的压缩事件沿用 `compaction` 形状，只追加 |
| 5 system prompt 常量 | 主控/子 Agent prompt 分开且稳定；任务内容作为消息 |
| 6 默认只读 | 9.1；子 Agent 权限继承 |
| 7 工具返回数据，渲染纯函数 | AgentResult / Verdict 都是规范化数据 |
| 8 一个 turn 一个取消信号 | 任务取消 → 子 Agent turn 取消 → 子进程回收 |

---

## 12. 落地顺序

在 S5（M0）完成、M1 可用、M2（压缩 + 子 agent）之后，按 O0–O5 逐段做。
**不要跳步**：每段都有验收，前一阶段没绿不写下一阶段。

| 阶段 | 做什么 | 验收 |
|---|---|---|
| **O0** | 主控 + 单个执行子 Agent，串行；无 worktree（在临时目录复制一份工作区） | 一个任务端到端跑通；AgentResult 可被解析；验收命令能判 PASS/FAIL |
| **O1** | 每任务一个 worktree；子 Agent 只交 patch；主控应用 | 主工作区在应用前不变；补丁可 `git apply --check` |
| **O2** | 校验子 Agent + 四类确定性检查 + Verdict | 验收失败/写集越界/依赖变更都会被拒 |
| **O3** | 任务账本事件 + 恢复 + UNKNOWN + 墓碑 | kill -9 重启后状态一致；重复投递幂等 |
| **O4** | 并行 + 写集相交排队 + 合并提案 | 三个互不相交任务并行；相交任务串行或转人工 |
| **O5** | 上下文按需加载（摘要索引 + 展开） | 约束/决定常驻，过程可筛；token 降 XX%（待实测） |

**O0 必须足够薄**：先只做"主控 + 串行单子 Agent + 确定性校验"，跑通一个真实任务再谈并行。

---

## 13. 验收用例（不变量）

```text
[隔离]  子 Agent 只交 patch；应用前主工作区不变
[写集]  改 writeSet 之外的文件 → 校验失败，不应用
[并发]  两个任务写集相交 → 不并发派发（排队或转人工）
[陈旧]  依赖文件在运行期间被改 → verdict STALE，不应用
[验收]  验收命令失败 → verdict FAIL，附失败输出
[独立]  校验方输入不含 execution conclusion（结构性断言）
[幂等]  同一 taskId 的 result 重复投递 → 只处理一次
[恢复]  kill -9 后重启：RUNNING 且无 result → UNKNOWN，不自动重试
[并发]  三个写集不相交任务并行 → 三份补丁均可应用，结果与顺序无关
[合并]  合并提案测试失败 → 自动回退，转 NEED_HUMAN
[权限]  升权只作用于当次调用；沙箱不可用 → 拒绝执行
[回放]  日志重放得到与运行时一致的任务表
```

---

## 14. 已知风险与限制

- **小任务更慢**：主控分发 + 校验 + worktree 创建都有开销。适合独立、耗时大于 ~10 分钟的任务；
  一个改错别字的任务走编排不划算。
- **协调开销**：主控的分发与整合是串行的；N 个任务并行时 Amdahl 上限仍在。
- **worktree 成本**：磁盘占用与 git 子进程调用；大量小任务时不经济。
- **子 Agent 上下文不足**：它只拿到任务说明 + 文件切片，可能比单 Agent 更容易做错。
- **安全面扩大**：子 Agent 会读外部内容（文件、日志），可能被 prompt injection 影响；
  writeSet 与权限继承是边界，不是万能。
- **与已有方案的关系**：DeepSeek `Super-agent` 是团队场景、事件驱动、产出 PR、失败静默；
  本设计是单人场景、单对话入口、本地 worktree、失败可见——结构相似，取舍相反。

---

## 15. 与 `ai-native-agent-engineering` 的对应

| 本文 | 来源章节 |
|---|---|
| 角色与 Thread/Turn/Item 拆分 | 第 6、7 章（Conversation Context / Context Projection） |
| AgentResult 候选化、写集、依赖假设 | 第 8 章 §2–§4 |
| 陈旧读（assumptions / readSet） | 第 8 章 §3 |
| 部分接受 / 冲突 / NEED_HUMAN | 第 8 章 §5、§7 |
| 原子提交 / 单写入口 | 第 8 章 §8 |
| 暂停 / 审批 / 交互 | 第 12 章 |
| 人工决定的状态机 | 第 13、14 章 |
| 一致性验收用例 | 第 10 章 §19 |

**与源材料的差异**：源材料面向多租户平台，假设有中心化 Conversation Host 与多 Runtime。
本设计服务单机单用户，所以去掉了多 Runtime、协议、前端投影、分布式合并（CAS/Outbox），
只保留"单写入口 + 候选 + 版本校验 + 人工终态"这条主线。

---

## 附：一句话总结

> 用户以为是"用一个助手"，实际是在指挥一个团队——而他永远不需要知道团队里有多少人。

而这套设计唯一的底线是：**子 Agent 不直接写主工作区；完成由能跑的验收命令判定；做不了就转人工。**

---

## 实现状态

首版代码已写入 `src/orchestrate/`、`src/tools/orchestrate.ts`、`src/session/{types,projection}.ts`、
`src/surface/server.ts` 与 `web/src/TaskPanel.tsx`。

### 已实现

- **角色**：主控 Agent（`MASTER_SYSTEM_PROMPT`，工具 = `read_file` + `spawn_task` / `wait_tasks` / `list_tasks` /
  `read_history` / `update_todos`）；执行子 Agent（`WORKER_SYSTEM_PROMPT`，工具 = `read_file` / `edit` /
  `run_command` / `read_history`）。
- **隔离**：每个任务一个 `git worktree`，位于 `<store.root>/worktrees/<masterSessionId>/`；任务结束自动清理。
  要求主控工作区是 git 仓库根目录（不支持时明确报 `TASK_FAILED`）。
- **单写入口**：worker 只改 worktree；主控用 `git diff` 得到补丁，校验通过后 `git apply` 到主工作区。
- **权限**：默认只读；主控会话必须先在界面上切到「可写工作区」才能派发写任务（`sandbox/mode` 事件）。
  worker 子会话继承主控的权限模式，文件边界是它的 worktree；可写模式下命令执行需要用户审批
  （请求写到主会话日志，界面顶部出现审批卡片；`approval/decision` 落盘后才继续）。
- **确定性校验**：`write-set-respected`（改出写集拒绝）、`assumptions-valid`（依赖文件被改 → STALE）、
  `patch-applies`、`acceptance`（退出码）、`worker-completed`。
- **任务账本**：`task/create`、`task/dispatch`、`task/result`、`task/verdict`、`task/apply`、`task/close`
  六种事件，投影到 `SessionState.tasks`；界面顶部有任务面板。
- **并发**：`spawn_task` 立即返回，可连续派发互不重叠的任务；写集相交被拒绝（`TASK_CONFLICT`）。
- **取消**：主控 turn 的取消信号传播到 worker turn 与子进程；被取消的任务记 `CANCELLED`。
- **恢复**：编排器创建时把上次未到终态的任务标 `UNKNOWN`，不自动重试。
- **上下文**：追加式压缩（`compaction` 事件，摘要不压摘要）；摘要带 fromSeq/toSeq，
  `read_history` 工具可按区间展开原文（O5）。

### 尚未实现

- 合并子 Agent 与 `NEED_HUMAN` 路径：当前写集相交直接拒绝，不做合并提案。
- 语义校验层（证据-结论一致性）：当前全部靠确定性检查收口。
- 审批只按 requestId / target 绑定（同会话总是允许匹配同一 target）；按任务 baseCommit 的版本绑定尚未做。
- worker 的 fork / 可继续（DSH/CC 的两种高级形态）。
- 子会话流在界面上的展开查看（目前任务面板只显示摘要）。

验收：`npm run verify:orchestration`（十条，不调用模型，全部通过）。
