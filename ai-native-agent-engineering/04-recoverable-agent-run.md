---
title: "AI Native Agent 工程化实战——（4）：Agent Loop——一次 Agent Run 如何在任意故障点继续"
status: Draft
date: 2026-08-13
audience:
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - 后端研发
description: "从模型响应、工具任务和最终消息之间的故障窗口出发，逐步推导 Agent Run 为什么需要排队、执行、等待、取消中、收尾和终态，并解释 Event Log、Checkpoint、Inbox、Outbox 与幂等副作用如何让一次运行从正确位置继续。"
---

# AI Native Agent 工程化实战——（4）：Agent Loop——一次 Agent Run 如何在任意故障点继续

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第四篇，在可恢复 ToolTask 之上继续讨论整个 AgentRun：模型响应、工具结果、人工等待和最终消息之间的任意位置发生故障后，Agent Loop 如何辨认已完成事实并从正确位置继续。

用户仍然只在同一个 Chat 页面里提出需求：

> 今晚要发布 app-a，请帮我评估风险并形成上线方案。

后台 Agent 已经完成代码分析，又启动了一项 15 分钟的容量模拟。模拟成功以后，Tool Engine 把结果写入数据库；就在 Runtime 准备把结果交回模型的瞬间，所在容器被发布系统重启了。

几秒后新容器启动。它面临三个选择：

1. 从用户最初的问题重新执行；
2. 再提交一份容量模拟；
3. 识别出“容量模拟已经完成，但结果还没有进入下一次模型调用”，只继续未完成的后半步。

只有第三种是正确恢复。第一种会重复消耗模型和工具预算，第二种可能在外部系统制造重复任务；更隐蔽的是，如果旧任务包含发布、发消息或创建工单一类副作用，重做不只是浪费，而是生产事故。

上一篇把一次长工具调用提升成了可恢复的 ToolTask。但 ToolTask 可恢复，不等于整个 Agent 可恢复。一次 Agent 工作还包含模型调用、工具结果配对、上下文压缩、人工确认、最终消息提交和前端事件投递。故障可以发生在任意两步之间。

这就是 Agent Loop 要解决的问题。

> **可恢复不是“失败后再跑一遍”，而是先辨认哪些事实已经发生，再只执行尚未完成的动作。**

要做到这一点，Agent Loop 不能只是进程内的一段 `while` 循环。它需要成为一台由持久化事实驱动的状态机：每次推进都有事件，每个外部动作都有身份，每次暂停都有等待对象，每次恢复都有明确位置。

---

## 1. Run 不是一次 HTTP 请求，也不是一次模型响应

最简单的 Agent Loop 经常被写成下面这样：

```text
while 未得到最终回答:
  调用模型
  如果模型要求调用工具:
    执行工具并把结果放回消息
  否则:
    返回最终回答
```

这段逻辑在一个进程、一次请求和几个短工具内可以工作。进入生产环境后，它混合了七个生命周期不同的对象：

| 对象 | 它回答的问题 | 典型生命周期 |
|---|---|---|
| Conversation | 用户在哪一条连续历史里工作 | 跨多次用户请求、多个 Agent |
| AgentSession | 当前 Agent 私下记住了哪些 Provider Item、Tool Result 和压缩状态 | 跨多次 Run |
| AgentRun | 为了完成当前用户目标，这次执行整体进行到哪里 | 从接收触发到完成、失败或取消 |
| AgentStep | 哪一段状态变更已经形成稳定检查点 | 一次模型结果处理、一次等待注册或一次收尾提交 |
| ModelInvocation | 逻辑上为什么发起这次模型调用 | 一次期望的模型响应 |
| ModelAttempt | 这次网络发送或重试发生了什么 | 一个 Invocation 可以有多个 Attempt |
| ToolTask | 外部工具工作进行到哪里 | 可以跨 Worker、跨模型轮次运行 |

在 app-a 场景中，用户第一次发消息会创建一个 AgentRun。这个 Run 可以暂停 15 分钟等待容量任务，也可以等待用户第二天确认，但仍是同一个 Run；暂停只意味着暂时没有 Worker 占用它，不意味着创建新的聊天历史。Run 结束后，用户在原 Chat 里追问“把灰度比例改成 5%”，通常会创建一个新 Run，同时继续使用同一个 Conversation 和 AgentSession。

```text
Conversation conversation-88            用户看到的一条 Chat 历史
└── AgentSession session-release-7       Release Agent 的私有上下文
    ├── Run run-release-12               形成第一版上线方案
    │   ├── ModelInvocation model-31
    │   ├── ToolTask task-capacity-203
    │   └── ModelInvocation model-32
    └── Run run-release-13               用户修改灰度比例后的新一轮工作
```

AgentSession 回答“模型下一轮应该看到什么”，AgentRun 回答“这一轮工作下一步允许做什么”。二者会互相引用，但不能合并成一份无边界的消息数组。否则服务恢复时即使找回了历史消息，也不知道是否应该重新调用模型、继续等工具、发起取消，还是只把已经生成的最终消息投递给前端。

这里还需要区分 Run 与 Worker。Run 可以存在几十分钟；Worker 只在真正需要计算时短暂领取它。Run 等待长工具或人工输入时，不应该靠一条 HTTP 连接、一个线程或一台机器一直活着。

---

## 2. 模型 API Schema 描述的是局部生命周期，不是整个 Run

过去几年的模型 API 逐渐加入响应编号、状态、停止原因、工具调用、连续响应引用、用量、不完整原因、后台运行和流式事件序号。这些字段并不是装饰，它们说明一次模型生成本身也已经成为有生命周期的对象。

下面是一份对主流 API 共有语义的规范化表达：

```json
{
  "responseId": "resp_42",
  "status": "completed",
  "stopReason": "tool_use",
  "continuationRef": "resp_41",
  "output": [
    {
      "type": "tool_call",
      "callId": "call_capacity_lf01",
      "name": "run_capacity_simulation",
      "arguments": {
        "app": "app-a",
        "idc": "lf01"
      }
    }
  ],
  "usage": {
    "inputTokens": 18420,
    "outputTokens": 388
  },
  "incompleteReason": null,
  "lastStreamSequence": 127
}
```

字段名在不同 Provider 中并不相同，但进入 Agent Loop 后大致服务于相同流程：

| API 信号 | 它真正说明什么 | Agent Run 应怎样处理 |
|---|---|---|
| Response ID | 一次 Provider 响应的身份 | 记录到 ModelAttempt，供查询、取消和审计使用 |
| `queued` / `in_progress` 一类状态 | Provider 仍在生成这次响应 | 若采用后台模式，Run 进入等待 Provider 的状态；不能标记完成 |
| Tool Call / `tool_use` | 模型本轮停止生成，要求应用完成工具调用 | 先持久化调用，再创建或复用 ToolTask；Run 继续执行或等待工具 |
| `end_turn` / 最终文本 | Provider 认为本次生成可以结束 | 只是最终答案候选；Run 还要提交 Conversation 和前端事件 |
| `max_tokens` / incomplete | 本次生成因预算或窗口停止 | 根据策略继续生成、压缩上下文、降级或失败 |
| `refusal` | 模型正常返回了拒绝结果 | 由产品策略决定形成最终答复、换路径或请求人工，不是网络错误 |
| Continuation Reference | 下一次调用怎样延续 Provider 上下文 | 写入 AgentSession；不能代替企业自己的 Run Checkpoint |
| Usage | 这次响应消耗了多少模型资源 | 原子累计到 Run 预算，防止恢复后预算归零 |
| Stream Sequence | Provider 流中已经收到哪个事件 | 用于续接传输，不代表业务 Step 已经提交 |

以 OpenAI Responses API 为例，后台响应可以用 `background: true` 发起，并在 `queued` 或 `in_progress` 时继续查询；离开这两个状态后，Provider 响应才进入终态。后台流事件还带 `sequence_number`，连接断开后可以从游标继续接收。`previous_response_id` 则把前后两次响应串成连续上下文。它们分别解决模型生成、传输续接和 Provider 上下文延续问题，但都没有替应用提交最终 Conversation 消息。

Anthropic 的 `stop_reason` 同样只说明一次生成为什么停止。`tool_use` 表示轮到应用执行客户端工具，`pause_turn` 表示服务端工具循环需要应用把响应原样带回继续，`max_tokens` 表示输出被截断。一个成功的 HTTP 200 响应也可能要求 Agent Loop 继续，而不是宣布整个任务成功。

因此，三类状态必须分开：

```text
Provider Response Status  模型服务的一次生成是否仍在进行
ToolTask Status           一项外部工具工作是否仍在进行
AgentRun Status           当前用户目标还能做什么、正在等谁、是否已经对用户交付
```

模型响应完成后可能产生 Tool Call；ToolTask 完成后结果可能还没有写回 AgentSession；两者都完成后，最终消息也可能还没有进入用户所在的 Conversation。任何一个局部对象的 `completed` 都不能直接覆盖 AgentRun 的状态。

---

## 3. 不要先背状态枚举：让五次生产故障把状态一步步“逼”出来

如果只展示下面这行枚举，读者确实很难理解为什么需要这么多状态：

```text
QUEUED -> RUNNING -> WAITING -> FINALIZING -> COMPLETED
                       └-----> CANCELLING -> CANCELLED
```

更可靠的设计方法，是先假设系统只有 `RUNNING` 和 `DONE`，然后观察它在哪些故障下无法回答问题。只有当两个阶段允许的动作、负责的执行者或离开条件真的不同，才新增一个顶层状态。

**第一次故障：请求已经接收，却没有 Worker 执行。由此需要 `QUEUED`。**

10:00:00，网关接收用户消息并返回“已开始分析”。10:00:01，消息队列短暂拥塞，Run 还没有被任何 Worker 领取。监控页面却显示它是 `RUNNING`。

此时值班人员无法判断：

- 是调度器没有投递；
- 是 Worker 已经领取但卡在模型调用；
- 还是模型已结束、结果处理卡住。

用户此时点击取消，系统也不知道要不要向 Provider 或 Tool Engine 发取消请求，因为可能根本没有任何外部动作发生。

所以 `QUEUED` 不是“多一个好看的进度文案”，而是明确一项权限：**Run 已被可靠接收，但还没有执行者获得推进它的权利。** 进入 `QUEUED` 之前，必须已经持久化 `runId`、触发消息、配置版本、去重键和初始预算；离开它的唯一正常事件是某个 Worker 通过原子竞争取得租约，写入 `RUN_CLAIMED`，状态才变为 `RUNNING`。

这使平台可以分别统计排队耗时和执行耗时，也可以在没有副作用时直接取消排队任务。

**第二次故障：Worker 正在执行，但旧 Worker 失联后又活了过来。由此定义 `RUNNING` 的精确含义。**

10:00:05，Worker A 领取 Run，开始组装模型输入。10:00:20，它与数据库断开，租约过期。调度器把 Run 重新排队，Worker B 接管。10:00:22，Worker A 网络恢复，也尝试写入自己的模型结果。

如果 `RUNNING` 只表示一个布尔值，A 和 B 都会认为自己有权继续，可能各自调用模型、创建 ToolTask 并写 AgentSession。

因此，`RUNNING` 不能解释成“某些外部工作正在物理运行”，而应解释为：

> **当前恰好有一个持有效租约和最新隔离令牌的执行者，可以推进 Run 的控制状态。**

Run 记录至少保存 `leaseOwner`、`leaseExpiresAt` 和单调递增的 `fencingToken`。A 即使恢复，因为它持有旧令牌 17，也不能覆盖 B 使用令牌 18 提交的状态。租约过期后，协调器通过比较版本把 Run 从 `RUNNING` 重新置为 `QUEUED`；重新领取是一次新 Activation，但不是新 Run，也不是重新开始用户任务。

**第三次故障：15 分钟内没有 Worker 应该做事。由此需要 `WAITING`。**

模型发起容量模拟后，任务已经在计算集群运行。此时保留 Worker 和 HTTP 请求 15 分钟没有价值。更糟的是，若 Run 仍标记为 `RUNNING`，恢复程序可能误以为“模型步骤尚未完成”，再次调用模型或再次创建任务。

系统需要表达另一种事实：当前没有执行权丢失，也没有系统故障；Run 只是必须等一个明确的外部条件。因此引入 `WAITING`。

进入 `WAITING` 不能只写一个字符串。必须先持久化等待对象和可恢复条件。例如等待 ToolTask 之前，至少要保证下面这些事实已经提交：

```json
{
  "reason": "TOOL_TASK",
  "refs": [
    {
      "type": "toolTask",
      "id": "task-capacity-203",
      "deliveryId": "delivery-capacity-203-to-run-12"
    }
  ],
  "resumeEventTypes": [
    "TOOL_TASK_COMPLETED",
    "TOOL_TASK_FAILED",
    "TOOL_TASK_CANCELLED"
  ],
  "registeredAt": "2026-08-13T10:00:08+08:00"
}
```

这样即使 Worker 立即崩溃，新进程也知道在等谁。匹配的完成事件进入 Inbox 并去重后，Run 由 `WAITING` 回到 `QUEUED`，等待某个 Worker 重新领取；外部事件本身不直接把状态改成 `RUNNING`，因为事件消费者并不自动获得 AgentSession 的写入租约。

等待工具、等待用户、等待审批、等待后台模型响应、等待 Monitor 下一次检查和重试退避，是否都要做成顶层状态？通常不需要。它们允许的核心动作相同：不做新的推理，保存等待条件，由匹配事件唤醒。因此用一个 `WAITING` 加原因即可：

```text
WAITING(reason=TOOL_TASK)
WAITING(reason=USER_INPUT)
WAITING(reason=APPROVAL)
WAITING(reason=PROVIDER_RESPONSE)
WAITING(reason=MONITOR)
WAITING(reason=RETRY_BACKOFF)
```

原因字段服务于超时策略、权限和前端文案，不必造成状态爆炸。例如 `RETRYING` 往往只是 `WAITING(reason=RETRY_BACKOFF, notBefore=...)`；“用户暂停”也可以是 `WAITING(reason=USER_PAUSE)`。只有当允许的动作或离开规则不同，才值得升级为独立状态。

**第四次故障：用户点击取消时，外部工作可能已经完成。由此需要 `CANCELLING`。**

10:08:00，用户取消容量评估。Run 正在等 ToolTask，应用向计算平台发送取消命令。10:08:01，计算平台恰好完成任务并发出成功事件；10:08:02，取消接口返回“任务已经结束”。

如果点击按钮后立即把 Run 标记为 `CANCELLED`，成功事件到达时可能又把它唤醒；如果优先接受成功事件，用户明明已经取消，Agent 却可能继续调用模型和发布消息。

取消是一个过程，不是一个瞬间。`CANCELLING` 表示取消意图已经持久化、系统不再允许创建新的模型或工具动作，但仍在收敛已经发出的外部工作。进入该状态时，应在同一数据库事务中：

- 记录 `CANCEL_REQUESTED` 及发起人、原因和时间；
- 将仍可取消的 Provider Response、ToolTask 和 Monitor 取消命令写入 Outbox；
- 禁止后续 Worker 创建新副作用；
- 为无法立即取消的工作设定收敛截止时间和补偿策略。

迟到的 ToolTask 成功事件仍要进入事件日志，用于审计、资源清理或补偿，但它不能让 Run 从 `CANCELLING` 回到 `RUNNING`。只有活动动作全部确认结束，或取消策略在截止时间做出最终裁决后，Run 才进入 `CANCELLED`。

所以 `CANCEL_REQUESTED != CANCELLED`。二者之间的状态，正是用来容纳分布式系统里无法原子取消的现实。

**第五次故障：模型已经生成最终答案，用户却看不到。由此需要 `FINALIZING`。**

10:15:20，模型生成了完整上线方案。Runtime 把 Provider 响应存入 AgentSession，随后准备写 Conversation 的最终消息并通过前端事件流通知浏览器。就在两次写入之间，进程崩溃。

如果收到最终文本就把 Run 标记为 `COMPLETED`，恢复程序会认为工作已经结束，用户的 Chat 里却没有最终气泡；如果恢复程序重新调用模型，可能得到另一份方案，或者出现两条重复消息。

于是需要 `FINALIZING`：推理和工具工作已经结束，不再允许发起新的模型或工具动作，但对用户可见的结果、Artifact、用量和通知还没有全部可靠提交。进入 `FINALIZING` 前必须先保存最终答案草稿及其稳定 `messageId`；离开它时必须确保：

1. 最终公开消息已经写入原 Conversation；
2. Artifact 引用和 Run 结果已经关联；
3. 前端投递事件已经写入 Outbox；
4. 最终预算和结束原因已经提交。

浏览器是否恰好在线，不应该决定 Run 能否完成。只要公开消息已经提交，前端事件能够按事件编号重放，Run 就可以进入 `COMPLETED`；SSE 的一次瞬时发送成功不是业务完成条件。

最后才得到三个终态：

- `COMPLETED`：用户可见的最终结果已经可靠提交；结果可以是完整、部分完成或需要后续人工处理，具体质量由 `outcome` 描述；
- `FAILED`：没有剩余的合法自动恢复路径，例如不可重试错误、策略拒绝、预算耗尽且无法形成降级结果；
- `CANCELLED`：取消意图已经完成收敛，迟到事件只能记录，不能复活 Run。

现在再看状态图，含义已经不是一排名字，而是一组不同的执行权和承诺：

```mermaid
stateDiagram-v2
    [*] --> QUEUED: Run及触发信息已持久化
    QUEUED --> RUNNING: Worker取得租约
    RUNNING --> QUEUED: 租约过期并完成隔离
    RUNNING --> WAITING: 等待条件已持久化
    WAITING --> QUEUED: 匹配事件进入Inbox
    RUNNING --> FINALIZING: 最终答案草稿已持久化
    FINALIZING --> COMPLETED: 公开消息与Outbox已提交
    QUEUED --> CANCELLING: 收到取消意图
    RUNNING --> CANCELLING: 收到取消意图
    WAITING --> CANCELLING: 收到取消意图
    CANCELLING --> CANCELLED: 活动动作已收敛
    QUEUED --> FAILED: 无合法恢复路径
    RUNNING --> FAILED: 无合法恢复路径
    WAITING --> FAILED: 等待超时且无降级路径
```

判断是否需要新增状态，可以使用一个简单标准：

> **如果两个阶段允许的下一步动作、持有执行权的角色和离开条件完全相同，它们应是同一状态的不同原因；只要其中一项不同，才考虑拆成不同状态。**

这就是为什么 `TOOL_WAITING`、`USER_WAITING` 通常可以合并，而 `FINALIZING` 不能并入 `RUNNING`：前者都在等待外部事件，后者已经禁止继续推理，只允许完成提交。

---

## 4. 有状态名称还不够：每次迁移都必须有事件、守卫和原子写入

生产状态机最危险的写法是任意代码都可以执行 `run.status = ...`。这样状态名虽然齐全，却无法解释是谁、基于什么事实、在提交哪些数据以后改变了状态。

一条可恢复的迁移至少包含四部分：

```text
当前状态 + 输入事件 + 前置守卫 + 本地原子写入 -> 下一状态
```

app-a 的关键迁移可以写成下面这张表：

| 当前状态 | 输入事件 | 守卫条件 | 同一事务必须写入 | 下一状态 |
|---|---|---|---|---|
| `QUEUED` | `RUN_CLAIMED` | Run 版本未变化；没有有效租约 | 租约、隔离令牌、Activation ID、事件 | `RUNNING` |
| `RUNNING` | `MODEL_TOOL_CALLS_RECORDED` | ModelAttempt 结果完整；Call ID 未处理 | AgentSession Item、ToolInvocation、Outbox 创建命令、Checkpoint | `WAITING` 或继续 `RUNNING` |
| `RUNNING` | `WAIT_REGISTERED` | 等待对象已存在；恢复事件类型明确 | Wait 条件、超时、事件、释放租约 | `WAITING` |
| `WAITING` | `TOOL_TASK_COMPLETED` | `taskId` 匹配；Inbox 事件未消费；Run 非终态 | Inbox 去重记录、结果引用、`RUN_RESUME_QUEUED` | `QUEUED` |
| `WAITING` | `USER_INPUT_RECEIVED` | `interruptId` 和审批人匹配；未过期 | 用户输入、审批审计、Inbox 去重记录 | `QUEUED` |
| `RUNNING` | `FINAL_OUTPUT_RECORDED` | 没有未决必需 Tool Call；输出通过策略检查 | 最终草稿、稳定 messageId、用量、Checkpoint | `FINALIZING` |
| `FINALIZING` | `CONVERSATION_MESSAGE_COMMITTED` | messageId 尚未提交或内容哈希相同 | Conversation 消息、Run 结果、Frontend Outbox | `COMPLETED` |
| 任意非终态 | `CANCEL_REQUESTED` | 操作者有权限；取消请求未处理 | 取消意图、取消 Outbox、截止时间 | `CANCELLING` |
| `CANCELLING` | `TOOL_TASK_COMPLETED` | 迟到事件未记录 | 迟到结果、清理或补偿命令；不允许唤醒 | `CANCELLING` |
| `CANCELLING` | `CANCEL_SETTLED` | 所有活动动作已终止、忽略或交给补偿 | 最终取消结果、审计信息 | `CANCELLED` |

“同一事务必须写入”只指平台自己能原子控制的数据库记录。数据库不可能与模型服务、计算平台和浏览器做一个真正的分布式事务。需要发往外部的命令先写入 Outbox，事务提交后由投递器至少一次发送；外部返回的事件先进入 Inbox 去重，再驱动下一次状态迁移。

下面是一份处于工具等待阶段的 Run 投影。它不是要求所有系统必须使用同一个表，而是展示恢复程序真正需要回答的问题：

```json
{
  "schemaVersion": "agent-run.v1",
  "runId": "run-release-12",
  "conversationId": "conversation-88",
  "agentSessionId": "session-release-7",
  "trigger": {
    "type": "USER_MESSAGE",
    "messageId": "msg-user-301",
    "dedupeKey": "chat-88:client-request-991"
  },
  "status": "WAITING",
  "outcome": null,
  "wait": {
    "reason": "TOOL_TASK",
    "refs": [
      {
        "type": "toolTask",
        "id": "task-capacity-203",
        "deliveryId": "delivery-capacity-203-to-run-12"
      }
    ],
    "resumeEventTypes": [
      "TOOL_TASK_COMPLETED",
      "TOOL_TASK_FAILED",
      "TOOL_TASK_CANCELLED"
    ],
    "deadline": "2026-08-13T10:20:00+08:00"
  },
  "lease": null,
  "checkpoint": {
    "stepSequence": 17,
    "lastEventSequence": 71,
    "agentSessionRevision": 42,
    "contextVersion": 9
  },
  "provider": {
    "lastResponseId": "resp_42",
    "pendingCallIds": ["call_capacity_lf01"]
  },
  "pendingActions": [
    {
      "actionId": "action-deliver-capacity-result",
      "type": "DELIVER_TOOL_RESULT_TO_AGENT",
      "state": "BLOCKED",
      "blockedBy": "task-capacity-203"
    }
  ],
  "budgets": {
    "deadline": "2026-08-13T10:30:00+08:00",
    "modelCallsUsed": 1,
    "modelCallsLimit": 8,
    "toolTasksUsed": 1,
    "toolTasksLimit": 12,
    "tokenUsage": 18808
  },
  "finalization": null,
  "version": 18
}
```

这里最重要的字段不是 `status` 本身，而是它旁边的证据：`WAITING` 必须能指出等待谁，`RUNNING` 必须能指出谁持有执行权，`FINALIZING` 必须能指出哪条消息待提交，终态必须能指出为什么结束。没有证据的状态只是标签，不能用于恢复。

---

## 5. 任意两次写入之间都可能崩溃，因此需要五类持久化角色

把 Agent Loop 写成状态机以后，还要面对一个更实际的问题：状态改变与外部动作不会恰好同时发生。下面每一行都是独立的故障窗口：

| 已经发生 | 尚未发生 | 盲目重试的后果 | 恢复依据 |
|---|---|---|---|
| Run 已创建 | Worker 尚未领取 | 重复创建 Run | Trigger Dedupe Key + Run 记录 |
| ModelInvocation 意图已保存 | Provider 是否收到请求未知 | 可能生成两份响应 | Invocation/Attempt、请求哈希、Provider 查询能力 |
| Provider 响应已返回 | 响应尚未持久化 | 丢失模型输出或重复调用 | Response ID、完整响应存档 |
| Tool Call 已持久化 | ToolTask 尚未创建 | 丢失工具动作或重复创建 | Call ID + Outbox Action ID |
| ToolTask 已成功 | Tool Result 尚未进入 AgentSession | 重跑已经完成的工具 | Task Result + Delivery ID |
| Tool Result 已进入 Session | 下一次模型调用尚未发出 | 重复插入结果或重复调用 | Session Revision + ModelInvocation ID |
| 最终答案已保存 | Conversation 消息尚未提交 | Run 显示成功但用户看不到 | Final Draft + Stable Message ID |
| Conversation 消息已提交 | SSE 尚未发给浏览器 | 重复生成或重复气泡 | Frontend Outbox + Event Cursor |

这些故障窗口共同推导出五种逻辑角色。它们物理上可以在同一个数据库，也可以由不同服务管理，但职责不能混淆。

**Event Log 保存已经发生的事实。**

事件是只追加的，例如 `RUN_CREATED`、`RUN_CLAIMED`、`MODEL_RESPONSE_RECORDED`、`TOOL_TASK_LINKED`、`WAIT_REGISTERED`、`RUN_RESUME_QUEUED` 和 `FINAL_MESSAGE_COMMITTED`。它让平台知道一个状态为什么出现，也为审计、恢复和问题复盘提供依据。

**Checkpoint 保存某一事件位置的快速快照。**

如果每次恢复都从第一个事件重算，长 Run 会越来越慢。Checkpoint 把事件折叠成当前 Run 投影、AgentSession Revision、预算和待处理动作，并记录 `lastEventSequence`。恢复时先载入快照，再应用其后的少量事件。

**Outbox 保存已经决定、尚待可靠发送的外部动作。**

创建 ToolTask、取消 Provider Response、提交前端事件都属于 Outbox Action。业务事务只承诺“发送意图已持久化”；投递器可以重复发送，接收方用 Action ID 或业务幂等键去重。

**Inbox 保存已经到达、尚待或已经完成消费的外部事件。**

ToolTask 完成、用户审批、Monitor 到期和 Webhook 都先进入 Inbox。相同事件重复到达时只驱动一次状态迁移；事件与当前 `wait.refs` 不匹配时保留审计记录，但不能唤醒错误的 Run。

**AgentSession 保存模型继续工作需要的私有上下文。**

Provider 原始 Item、Tool Call 与 Tool Result 的配对、Continuation Reference、Compaction 结果和 Developer 配置属于 AgentSession。Run Checkpoint 可以引用它的 Revision，但不应把所有上下文复制一份。反过来，AgentSession 中出现一条 Tool Result，也不能替代 Run 的状态迁移和预算记录。

一个本地事务可能同时完成下面四件事：

```text
追加 RUN_WAIT_REGISTERED 事件
  + 更新 Run Projection 为 WAITING
  + 写入 Checkpoint 游标
  + 写入 ToolTask 订阅或 Outbox 命令
```

如果 AgentSession 与 Run 状态由不同存储管理，就不能假装它们原子提交。需要使用稳定 Revision、Outbox/Inbox 和可重复协调协议。例如先把 Tool Result 以 `deliveryId` 写入 AgentSession；写成功后再提交 `TOOL_RESULT_DELIVERED`。恢复程序可以查询同一 `deliveryId` 是否已经存在，从而跨存储完成对账。

还有一个无法被数据库完全消除的窗口：请求已经从网络发出，但客户端在收到 Provider Response ID 之前超时。应用无法仅凭本地记录判断 Provider 是“没有收到”还是“已经执行但响应丢失”。正确做法是先保存 ModelInvocation 和请求哈希；若已获得可查询的 Response ID，就查询原响应；若 Provider 支持该操作的幂等键，就复用同一键；否则把这次 Attempt 标记为 `UNKNOWN`，由风险策略决定是否发起新 Attempt，而不是假装它一定没执行。

> **Exactly-once 不是靠一个状态字段得到的。平台能做的是把本地决策可靠落库、把每个外部动作赋予稳定身份，再用查询、去重和对账把实际效果收敛到 effectively-once。**

---

## 6. 恢复、事件重放和用户重跑是三种不同操作

“从 Checkpoint 继续”经常被统称为 Replay，但工程上至少要区分三件事：

| 操作 | 目的 | 是否复用已发生结果 | 是否允许重新产生副作用 | Run ID |
|---|---|---:|---:|---|
| 崩溃恢复 | 继续原任务 | 是 | 只执行未完成动作 | 不变 |
| 事件重放 | 重建投影、审计或排错 | 是，只读取历史事实 | 不允许 | 不变或只读副本 |
| 用户重跑 / 时间旅行 | 从旧位置探索另一条路径 | 旧位置以前复用，之后可能重做 | 必须重新经过权限和幂等策略 | 新 Run，记录 parentRunId |

崩溃恢复的基本算法不是重新进入 `while`，而是：

```text
1. 通过版本比较和隔离令牌领取 QUEUED Run
2. 读取最近 Checkpoint
3. 应用 Checkpoint 之后的 Event Log
4. 对账所有 pendingActions 与 Provider、ToolTask、AgentSession 的现状
5. 复用已经持久化的模型响应、工具结果和最终草稿
6. 补投仍在 Outbox 中的命令
7. 只执行第一个没有完成证据的 Step
```

其中第 4 步决定了恢复质量。假设 Checkpoint 写着“待创建容量任务”，而 Tool Engine 已经存在相同 `actionId` 的 `task-capacity-203`，恢复程序应该补写关联事件，而不是再创建一个任务；假设 Session 中已经存在相同 `deliveryId` 的 Tool Result，就应该把 Pending Action 标成已完成，而不是再次插入。

事件重放则必须是纯计算：读取事件，重建 Run Projection，不调用模型、不访问发布平台、不发消息。它用于验证“同一组事实能否得到同一状态”。

用户主动从旧检查点重跑是另一种产品能力。模型调用本身具有非确定性，外部数据也已经变化，所以旧 Checkpoint 之后的步骤可能得到不同结果。此时应该创建新的 `runId` 和 `parentRunId`，明确显示这是一条新分支，并重新校验发布权限、审批有效期和外部副作用策略。

主流工作流框架已经提供了部分基础。LangGraph 的 Checkpointer 会在执行步骤保存状态，并能从最近成功的步骤恢复；同一 Superstep 中已经成功的并行写入可以作为 Pending Writes 保留。但其时间旅行文档也明确说明：从旧 Checkpoint Replay 时，后续节点会重新执行，其中包括 LLM 调用、API 请求和 Interrupt。它因此要求把非确定性和副作用封装进可 Checkpoint 的 Task，并继续保证幂等。

Microsoft Agent Framework 的 `WorkflowCheckpoint` 保存 Workflow 消息、Shared State、待处理 Request Info、迭代次数和版本，使工作流可以暂停和继续。这证明 Checkpoint 是 Runtime 的事实标准能力，但应用仍要决定哪些外部动作已经发生、如何去重以及何时才算对用户交付完成。

更通用的 Durable Execution 系统也遵循相同原则。Temporal 把“进程崩溃、网络故障或基础设施中断后从离开位置继续”作为核心能力。Agent Runtime 可以复用这类工作流基建，也可以自建 Event Log 和 Checkpoint；无论底层产品是什么，模型调用和外部工具都必须被包装成有身份、可对账的动作。

框架能帮忙保存执行位置，但它不会自动知道“这条发布命令能不能再发一次”。恢复协议最终必须由业务动作的身份和不变量兜底。

---

## 7. 回到 app-a：一次崩溃到底如何从正确位置继续

下面把开头的故障展开。用户从头到尾仍停留在 `conversation-88`，没有切换到另一条历史。

```text
10:00:00  用户发送需求
          本地事务：写用户消息、创建 run-release-12、写 RUN_CREATED
          Run = QUEUED

10:00:01  Worker A 以 fencingToken=17 领取 Run
          写 RUN_CLAIMED
          Run = RUNNING

10:00:04  模型返回 Tool Call：run_capacity_simulation
          Runtime 先保存完整 Provider Response、callId 和 Usage
          再写 ToolInvocation 与 action-create-capacity-203

10:00:05  Outbox 投递创建命令
          Tool Engine 以 actionId 去重，返回 task-capacity-203
          Runtime 保存等待对象并释放租约
          Run = WAITING(reason=TOOL_TASK)

10:14:52  Tool Engine 保存结果与报告 Artifact
          发布 TOOL_TASK_COMPLETED(eventId=tool-event-889)

10:14:53  Inbox 以 eventId 去重并核对 wait.refs
          保存结果引用，写 RUN_RESUME_QUEUED
          Run = QUEUED

10:14:54  Worker B 以 fencingToken=18 领取 Run
          把 Tool Result 以 deliveryId 写入 AgentSession Revision 43
          写 TOOL_RESULT_DELIVERED

10:14:55  Worker B 所在容器被重启
          此时：工具已经完成，结果已经进入 Session，下一次模型调用尚未发出

10:15:10  租约协调器确认旧租约失效，把 Run 重新排队
          Worker C 以 fencingToken=19 领取 Run

10:15:11  Worker C 对账：
          - task-capacity-203 = SUCCEEDED，不重跑工具
          - deliveryId 已存在于 Session Revision 43，不重复插入结果
          - modelInvocation-32 尚无已发送 Attempt，可以调用模型

10:15:20  模型生成最终上线方案
          Runtime 保存 Provider Response、最终草稿和稳定 messageId
          Run = FINALIZING

10:15:21  本地事务：
          - 把 msg-assistant-422 写入 conversation-88
          - 写入 frontend-event-1024 到 Outbox
          - 写 FINAL_MESSAGE_COMMITTED
          Run = COMPLETED

10:15:22  SSE 连接恰好断开
          Frontend Outbox 保留事件；页面重连后从 cursor=1023 拉取 1024
          用户在原 Chat 看到唯一一条最终方案
```

这条时间线中真正使恢复成立的，不是 Worker C “足够聪明”，而是每一个已发生事实都有稳定身份：

```json
{
  "eventId": "run-event-72",
  "eventSequence": 72,
  "eventType": "TOOL_RESULT_DELIVERED",
  "runId": "run-release-12",
  "stepId": "step-18",
  "causationId": "tool-event-889",
  "correlationId": "conversation-88",
  "payload": {
    "toolTaskId": "task-capacity-203",
    "callId": "call_capacity_lf01",
    "deliveryId": "delivery-capacity-203-to-run-12",
    "agentSessionRevision": 43,
    "artifactId": "artifact-capacity-report-55"
  },
  "occurredAt": "2026-08-13T10:14:54+08:00"
}
```

`eventId` 用来识别事件本身，`causationId` 指向导致它发生的上游事件，`correlationId` 把它放回用户的同一个 Conversation，`deliveryId` 则保证结果只向这个 AgentSession 逻辑交付一次。它们不能只用一个模糊的 `requestId` 代替。

用户看到的仍然很简单：

```text
[Release Agent] 正在分析 app-a 变更
[任务] 容量模拟运行中 · 可取消
[任务] 容量模拟完成 · 峰值 CPU 72% · 查看报告
[Release Agent] 已形成灰度、监控和回滚方案
```

容器重启、租约接管和事件对账属于 Runtime 内部事实，不需要变成四个聊天气泡。一个 Chat 的连续体验，依靠的恰恰是后台把运行状态与公开消息分开保存：执行可以多次暂停和接管，公开历史仍只保留对用户有意义的进展与结论。

---

## 8. 取消、迟到事件、预算和强制收敛都必须进入 Run

可恢复并不只意味着“最终一定成功”。系统还必须能可靠停止，否则一个不断调用工具和模型的 Agent 只是持久化得更好的无限循环。

**取消要先冻结新动作，再处理已经发出的动作。**

Run 进入 `CANCELLING` 后，调度器应拒绝新的 ModelInvocation 和 ToolTask。对于已发出的工作分别执行：支持取消的发送取消命令；无法取消但只读的允许后台完成并丢弃结果；有外部副作用的进入对账或补偿流程。迟到结果写日志，但终态守卫保证它不能复活 Run。

如果最终公开消息已经提交，Run 已经是 `COMPLETED`，用户随后点击“停止”不能把历史改成 `CANCELLED`。它只能取消同一 Conversation 中仍运行的 Monitor，或创建一个新 Run 执行撤销动作。终态不可逆，是避免迟到事件改写历史的基本不变量。

**预算必须随着事实单调累计。**

模型调用次数、ToolTask 数量、总令牌、成本、墙上时钟截止时间和无进展次数都应进入 Event Log 与 Checkpoint。恢复时不能把计数器重置，否则一次反复崩溃的 Run 可以绕过所有限额。

```json
{
  "budgets": {
    "deadline": "2026-08-13T10:30:00+08:00",
    "modelCalls": { "used": 6, "limit": 8 },
    "toolTasks": { "used": 9, "limit": 12 },
    "tokens": { "used": 88210, "limit": 100000 },
    "noProgressSteps": { "current": 2, "limit": 3 },
    "reservedFinalizerCalls": 1
  }
}
```

一次 Provider 请求超时且是否执行未知时，也不能简单当作零消耗。可以把 Attempt 标记为 `UNKNOWN`，在成本账本中保存未知或估算值，并占用一次尝试额度。工程上的目标不是让数字看起来精确，而是不让不确定性变成无限重试入口。

**强制收敛不是等模型自己说“我完成了”。**

Run 可以在以下任一条件触发 Finalizer：

- 已达到模型调用或工具预算；
- 连续多步没有新增事实、Artifact 或待办闭环；
- 重复出现相同工具名与参数哈希；
- 超过总截止时间；
- 当前证据已经满足验收条件；
- 策略要求转人工处理。

Finalizer 不应再次开放全部工具，否则“收尾”可能变成新循环。比较稳妥的做法是为它预留一次模型预算，只允许读取现有证据，输出完整结果、部分结果或“需要人工处理”的结构化结论。如果模型预算已经耗尽，还应有确定性的降级模板，把已完成项、失败项、风险和 Artifact 引用提交给用户。

`COMPLETED` 表示平台已经把最终结果可靠交付，不代表业务一定全部成功。可以用 `outcome` 区分：

```json
{
  "status": "COMPLETED",
  "outcome": {
    "type": "PARTIAL",
    "reason": "CAPACITY_DATA_STALE",
    "completedItems": ["code_impact", "alarm_coverage"],
    "unresolvedItems": ["lf02_capacity"],
    "requiresHuman": true
  }
}
```

如果系统已经能诚实地向用户提交部分结果，就没有必要再增加 `PARTIALLY_COMPLETED` 顶层状态；它与完整结果拥有相同的交付承诺和后续权限。相反，如果系统连一份可信的降级结果都无法形成，才进入 `FAILED`。

---

## 9. 并发可以发生在工具层，但 AgentSession 需要单写者

一个 Run 可以同时启动代码分析、容量模拟和告警核对，三个 ToolTask 也可以由不同 Worker 并发执行。但它们不应各自直接修改同一份 AgentSession。

ToolTask 完成事件可以并发进入 Inbox；Run Coordinator 按事件顺序和当前 Session Revision 合并结果。只有持最新 AgentRun 租约和隔离令牌的 Worker，才能提交下一版 AgentSession。这样可以避免两个并发工具结果分别基于 Revision 42 写入 Revision 43，后写入者覆盖先写入者。

```text
ToolTask A 完成 ─┐
                 ├─> Inbox ─> Run Coordinator ─> AgentSession Revision 43, 44
ToolTask B 完成 ─┘                         单写者 + CAS + fencing token
```

单写者不意味着所有工作串行。耗时的外部任务仍然并发，只有对“模型下一轮看到什么、Run 下一步做什么”的最终提交串行化。这个临界区通常很短，却显著降低恢复和上下文一致性的复杂度。

不同层次还应使用不同幂等身份：

| 层次 | 推荐身份 | 防止什么重复 |
|---|---|---|
| 用户请求 | Client Request ID / Trigger Dedupe Key | 浏览器重试创建两个 Run |
| Run 事件 | Event ID + Event Sequence | 重复事件迁移两次状态 |
| 外部命令 | Action ID | Outbox 重投创建两个外部动作 |
| ToolTask | Tool Business Idempotency Key | 工具真正执行两份副作用 |
| Tool Result 交付 | Delivery ID | 同一结果两次写入 AgentSession |
| 模型调用 | ModelInvocation ID + Attempt ID | 把逻辑调用和网络重试混为一谈 |
| 最终消息 | Stable Message ID + Content Hash | Chat 出现两个最终气泡 |

它们的范围不同。拿 `call_id` 同时充当 Run ID、任务幂等键和前端消息 ID，看似简单，实际上会在重跑、分支和多个结果交付时失去语义。

对于发布、扣费、发通知等外部系统，Runtime 最终依赖的是业务幂等键或业务状态对账。如果外部接口既不接受幂等键，也不能查询结果，平台最多只能做到至少一次发送并暴露不确定状态，不能承诺 exactly-once。文章和架构评审应该把这种边界明确写出来，而不是用“已经有 Checkpoint”掩盖它。

---

## 10. 不变量和故障注入，比正常流程测试更能证明可恢复

可恢复执行不能只测试“从开始顺利跑到结束”。更有效的方法是先写出任何时候都必须成立的不变量，再在每两个持久化动作之间主动杀掉 Worker。

核心不变量至少包括：

1. 一个非终态 Run 同时至多有一个有效隔离令牌持有者；
2. `WAITING` 必须有可查询的等待对象、恢复事件和截止策略；
3. `CANCELLING` 之后不能创建新的 ModelInvocation 或 ToolTask；
4. 每个 Provider Tool Call 最多有一次逻辑 Tool Result 交付；
5. 每个 `COMPLETED` Run 必须能找到原 Conversation 中的稳定最终消息；
6. 任何终态都不能被迟到事件重新变为非终态；
7. 预算计数在重试和恢复中只能增加，不能回退；
8. Event Log 重放必须得到与当前 Projection 相同的状态；
9. 重复投递同一 Inbox Event 或 Outbox Action，业务效果不变；
10. 恢复时已经有完成证据的 Step 不得再次执行外部副作用。

故障注入要覆盖真正危险的窗口：

```text
创建 Run 后、入队前杀进程
取得租约后、调用模型前杀进程
Provider 返回后、保存响应前断网
保存 Tool Call 后、创建 ToolTask 前杀进程
ToolTask 成功后、交付 Tool Result 前杀进程
交付 Tool Result 后、调用下一次模型前杀进程
保存最终草稿后、写 Conversation 前杀进程
写 Conversation 后、发送前端事件前杀进程
取消命令发送时，同时注入 ToolTask 成功事件
旧 Worker 租约过期后，让它带旧 fencingToken 恢复写入
```

每个用例都不只检查最终状态，还要检查外部任务数量、模型调用数量、AgentSession Item、公开消息数量、预算和事件因果链。一次 Run 最后“看起来成功”，不代表它没有在后台重复发布两次。

可以给 Run 建立下面几类运行指标：排队时长、活跃执行时长、各类等待时长、租约接管次数、未知 ModelAttempt 数、重复 Inbox 事件数、Outbox 积压、Finalizing 时长、迟到事件数和每个终态原因。这些指标与状态设计一一对应，也再次说明状态并不是前端展示需要，而是调度、恢复和 SLO 的测量边界。

---

## 11. 本篇结论：Agent Loop 是一份可验证的恢复协议

一次生产级 Agent Run 的核心，不是循环调用模型直到它不再返回 Tool Call，而是维护下面这份协议：

```text
已发生事实进入 Event Log
当前恢复位置进入 Checkpoint
模型继续所需内容进入 AgentSession
外部命令先进入 Outbox
外部完成事件先进入 Inbox
每个副作用有稳定身份和对账方式
每次状态迁移都有事件、守卫和原子写入
```

`QUEUED`、`RUNNING`、`WAITING`、`CANCELLING`、`FINALIZING` 和三个终态，并不是为了把状态机画得复杂。它们分别回答了六个在生产故障中无法回避的问题：有没有执行者、谁有执行权、正在等什么、取消是否已经收敛、用户结果是否已经提交、终态能否被改写。

当这些问题有了持久化答案，用户才能一直停留在同一个 Chat：浏览器可以断线，Worker 可以发布，长工具可以运行十几分钟，人工确认可以隔天返回，最终结果仍会准确落入原来的历史记录。

本篇仍然只讨论单 Agent。下一篇会在这个可靠执行单元之上引入多 Agent 动态编排。届时问题不再只是“一个 Agent 下一步做什么”，而是：

> **当前 Agent 是否应该继续、主动 Handoff，还是由 Ledger 根据证据动态选择另一个 Agent、并发调查或请求人工处理？**

只有每个 AgentRun 自身能够暂停、恢复、取消和对账，多 Agent 编排才不会把一个可恢复问题放大成多个不可恢复问题。

---

## 参考资料

本文按可恢复执行的共同问题组织，不按框架逐项介绍功能。API 字段和框架能力随版本变化，链接检视日期为 2026 年 8 月 13 日；文中的规范化 JSON 用于解释共有抽象，不是某家接口可直接提交的请求。

**模型响应与继续语义**

- OpenAI Developers, [Background Mode](https://developers.openai.com/api/docs/guides/background)
- OpenAI Developers, [Conversation State](https://developers.openai.com/api/docs/guides/conversation-state)
- OpenAI Developers, [Function Calling](https://developers.openai.com/api/docs/guides/function-calling)
- Anthropic, [Handling Stop Reasons](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons)
- Anthropic, [How Tool Use Works](https://platform.claude.com/docs/en/agents-and-tools/tool-use/how-tool-use-works)

**Checkpoint、恢复与 Durable Execution**

- LangGraph, [Persistence](https://docs.langchain.com/oss/python/langgraph/persistence)
- LangGraph, [Functional API](https://docs.langchain.com/oss/python/langgraph/functional-api)
- LangGraph, [Time Travel](https://docs.langchain.com/oss/python/langgraph/use-time-travel)
- Microsoft Agent Framework, [WorkflowCheckpoint Class](https://learn.microsoft.com/en-us/python/api/agent-framework-core/agent_framework.workflowcheckpoint?view=agent-framework-python-latest)
- Microsoft Agent Framework, [Workflows](https://learn.microsoft.com/en-us/agent-framework/workflows/)
- Temporal, [Platform Documentation](https://docs.temporal.io/)

这些框架和平台证明 Checkpoint、暂停恢复、事件历史与 Durable Execution 已经是长流程系统的共同能力；本文进一步强调的是 Agent 特有的边界：Provider Response、ToolTask、AgentSession、Conversation 消息和前端投递分别有自己的生命周期，必须用应用级事件、幂等身份和对账规则把它们连接起来。
