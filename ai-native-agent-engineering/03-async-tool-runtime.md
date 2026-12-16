---
title: "AI Native Agent 工程化实战——（3）：Tool Engine——工具为什么要从一次调用变成可恢复任务"
status: Reviewed
date: 2026-08-13
audience:
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - 后端研发
description: "从工具调用 API Schema 的演进出发，解释调用编号、并行调用、严格参数、参数流、工具搜索和后台响应分别解决了什么，以及为什么长时间工具仍需要被提升为可持久化、可恢复、可取消的任务。"
---

# AI Native Agent 工程化实战——（3）：Tool Engine——工具为什么要从一次调用变成可恢复任务

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第三篇，从 Agent 发出的一次 Tool Call 继续向下，解释为什么长时间工具必须脱离单次模型响应和 Worker 生命周期，成为可查询、可恢复、可取消的 ToolTask。

用户仍然只看到一个聊天页面，并在同一条历史记录里提出需求：

> 今晚要发布 app-a，请帮我评估风险并形成上线方案。

Agent 接下来可能做四件事：

| 工作 | 典型耗时 | 运行特点 |
|---|---:|---|
| 读取本次代码变更 | 20 秒 | 快速、只读、结果较小 |
| 查询当前监控水位 | 2 分钟 | 需要访问多个指标服务 |
| 运行容量模拟 | 15 分钟 | 有排队、计算和报告生成过程 |
| 核对告警覆盖 | 30 秒 | 可以与容量模拟同时进行 |

如果所有工具都是“发起请求后一直等到结果返回”，一次容量模拟会占住模型循环、Web 请求和 Worker 十几分钟。浏览器刷新、SSE 断线、服务发布或者 Worker 重启，都可能让系统不知道容量模拟究竟有没有开始、是否仍在运行、结果存在哪里。

最容易想到的修改是把函数声明成 `async`，或者延长 HTTP 超时时间。但它们只改变了进程如何等待，没有回答下面的问题：

- 任务已经进入外部计算集群，当前进程崩溃后由谁继续跟踪；
- 同一次模型调用被重放时，是否会重复提交一份容量模拟；
- 运行到 80% 时 Worker 失联，是继续等待、接管还是重新执行；
- 用户点击取消后，取消的是等待、后台计算，还是尚未发生的副作用；
- 结果已经生成但还没交给模型，恢复时应该继续交付还是重跑工具；
- 20 MB 的报告应该进入 AgentSession，还是只进入一份摘要和材料引用。

这些问题说明，长时间工具不能再只被看成一次函数调用。它需要被提升为一个有身份、有状态、有持久化记录、能够恢复的任务。

> **编程语言里的异步函数解决“线程要不要阻塞”；Agent Runtime 里的异步工具解决“工作能否跨越一次模型响应、一次 HTTP 请求和一个 Worker 的生命周期”。**

本文从大模型 API 的工具调用结构讲起。因为今天的 Tool Engine 并不是凭空设计出来的：调用编号、并行调用、严格参数、流式参数、工具搜索、嵌套调用和后台状态，都是过去几年真实故障逐步沉淀进 API Schema 的结果。理解这些字段解决了什么，也就能看清它们还没有解决什么。

---

## 1. 工具调用 Schema 为什么越来越像一份执行协议

早期的函数调用可以被简化成两个字段：模型说出要调用的函数名，并生成一份参数。

```json
{
  "name": "run_capacity_simulation",
  "arguments": {
    "app": "app-a",
    "trafficMultiplier": 1.6
  }
}
```

这足以完成演示，却不是一份可靠的执行协议。假设模型在同一轮同时查询两个机房，应用收到两份同名调用；两个结果以不同顺序返回，仅凭函数名无法判断结果属于哪次请求。于是主流模型 API 都引入了调用编号：模型发出的 Tool Call 带一个唯一 ID，应用返回 Tool Result 时必须带回对应 ID。

下面的 JSON 是对主流 API 共有语义的规范化表达，不是要求应用把某家接口原样复制为内部数据结构：

```json
{
  "type": "tool_call",
  "callId": "call_capacity_lf01",
  "name": "run_capacity_simulation",
  "arguments": {
    "app": "app-a",
    "idc": "lf01",
    "trafficMultiplier": 1.6
  }
}
```

```json
{
  "type": "tool_result",
  "callId": "call_capacity_lf01",
  "isError": false,
  "content": {
    "peakCpu": 0.72,
    "conclusion": "capacity_sufficient"
  }
}
```

OpenAI Responses API 把这组关系表达为 `function_call.call_id` 与 `function_call_output.call_id`；Claude Messages API 使用 `tool_use.id` 与 `tool_result.tool_use_id`。字段名不同，作用相同：建立一次调用和一次结果之间的因果关系。

拿 Responses API 的实际形状举例，一份函数调用同时有 Item 身份 `id` 和调用身份 `call_id`，应用回传结果时使用后者：

```json
{
  "id": "fc_12345",
  "type": "function_call",
  "call_id": "call_12345",
  "name": "run_capacity_simulation",
  "arguments": "{\"app\":\"app-a\",\"idc\":\"lf01\",\"trafficMultiplier\":1.6}"
}
```

```json
{
  "type": "function_call_output",
  "call_id": "call_12345",
  "output": "{\"peakCpu\":0.72,\"conclusion\":\"capacity_sufficient\"}"
}
```

`id` 标识响应中的这个输出 Item，`call_id` 才负责结果配对，二者不能混用。`arguments` 在传输层还是 JSON 编码字符串，Runtime 必须完成解析、Schema 校验和业务校验后再执行，不能把“长得像 JSON”当成已经安全。

调用编号出现以后，一次模型响应才能安全地包含零个、一个或多个工具请求。并行调用相关配置也随之进入 API：应用可以允许模型一次提出多份独立调用，也可以限制为至多一份。这里要注意，Schema 表达的是“模型本轮提出了多个调用”，并不保证这些调用一定能安全并行。工具是否只读、是否争用资源、是否有顺序依赖、是否需要审批，仍由 Runtime 判断。

工具选择也从一条 Prompt 建议变成了请求中的显式控制项。应用可以让模型自主选择工具，要求本轮必须调用工具，强制某个指定工具，只允许一组经过筛选的工具，或者完全禁止工具。它解决的是“本轮允许模型提出什么动作”，仍不等于工具已经获得业务授权：即使请求把某个发布工具列为可选，真正执行前仍应校验操作者、环境、变更窗口和审批状态。

参数 Schema 也从“给模型看的提示”逐渐变成可验证合同。工具定义通常包含名称、描述和 JSON Schema 参数；严格模式进一步要求模型生成的参数符合这个结构。例如：

```json
{
  "type": "function",
  "name": "run_capacity_simulation",
  "description": "评估应用在目标流量下的容量水位",
  "strict": true,
  "parameters": {
    "type": "object",
    "properties": {
      "app": { "type": "string" },
      "idc": { "type": "string", "enum": ["lf01", "lf02"] },
      "trafficMultiplier": { "type": "number", "minimum": 1 }
    },
    "required": ["app", "idc", "trafficMultiplier"],
    "additionalProperties": false
  }
}
```

严格参数解决的是“形状是否正确”，不是“行为是否安全”。它不能确认 `app-a` 是否属于当前租户，不能判断用户有没有执行压测的权限，也不能阻止同一份参数被重复执行。Schema 校验之后，仍然需要身份校验、授权、业务规则、审批和幂等控制。

随后进入协议的还有参数流。模型生成一份很长的参数时，API 可以在参数尚未完整生成之前持续输出片段，前端也能更早显示“正在准备容量评估”。部分接口还允许更细粒度地提前发送工具输入。它降低了首个参数片段的等待时间，但片段在结束前可能不是合法 JSON，也可能在后续被补全。Runtime 可以提前做无副作用的准备工作，例如加载工具元数据或预热连接；不应根据半截参数提前创建订单、发布应用或启动一份不可撤销的计算。

随着一个 Agent 可用的工具越来越多，工具定义本身开始占用大量上下文。于是 Schema 又增加了延迟加载、工具搜索和命名空间：本轮只把可能相关的工具送给模型，其余工具在模型确有需要时再发现和加载。它解决的是“模型怎样找到工具、如何减少 Schema 占用”，不是“工具开始后怎样活过进程重启”。

最新一层增强开始描述更复杂的调用关系。模型可以在受控代码环境中循环、并发或聚合多个工具结果，API 输出中因此出现 `program`、`program_output` 和 `caller` 一类字段；子调用除了自己的 `call_id`，还要保留发起它的上层调用身份。以 Programmatic Tool Calling 为例，工具定义可以用 `allowed_callers` 声明允许模型直接调用、允许托管程序调用或两者都允许，程序还可以用 `output_schema` 约束最终聚合结果。应用回传客户端工具结果时，除了 `call_id` 还要原样带回 `caller`，Runtime 才能恢复正确的上层程序。这个变化很重要：Tool Call 已经不再只属于一条平铺的消息，而可能位于一棵调用树中。

把这些变化放在一起看，会得到一条清晰的演进线：

```text
函数名与参数
  -> 调用编号与结果配对
  -> 一轮多个调用与并行控制
  -> 严格参数与结构化结果
  -> 参数流与类型化事件
  -> 工具搜索与延迟加载
  -> 调用者身份与嵌套调用
  -> 运行状态、查询、取消与继续
```

每一个新增字段都在把“模型建议调用一个函数”推进成“模型和应用共同维护一段执行过程”。但对应用自己执行的工具而言，多数模型 API 仍然主要描述开始和结束：模型发出 Tool Call，应用最终交回 Tool Result。中间十几分钟怎样持久运行，仍然是 Runtime 的责任。

---

## 2. API 已经增强了哪些能力，又把哪些问题留给了 Runtime

工具调用 Schema 很容易给人一种错觉：既然 API 已经有状态、流式事件、后台模式和取消接口，应用是不是不再需要自己的任务系统？答案取决于这些字段描述的是谁的生命周期。

| API 增强 | 它直接解决的问题 | 它没有自动解决的问题 |
|---|---|---|
| `call_id` / `tool_use_id` | 调用与结果正确配对 | 幂等执行、租约、重试、结果只交付一次 |
| 多个 Tool Call / 并行开关 | 一轮表达多项工具需求 | 真实并发调度、资源限流、数据依赖和副作用冲突 |
| 严格参数 Schema | 参数结构可靠、减少解析失败 | 权限、业务语义、安全审批和重复副作用 |
| 参数增量事件 | 更早得到参数片段、降低可见延迟 | 未完成参数的合法性和提前执行的安全性 |
| 工具搜索 / 延迟加载 | 减少工具定义占用、按需发现 | 工具的运行、恢复和结果持久化 |
| Hosted Tool / Server Tool | 由模型服务执行其托管工具 | 客户自定义 Worker 的生存期和业务状态 |
| 嵌套 `caller` / Program | 表达调用树并减少模型往返 | 客户工具的持久任务、跨进程恢复和最终交付 |
| Background Response | 模型响应排队、后台生成、查询和取消 | 应用自己的容量模拟、发布任务或外部作业 |

以后台响应为例。OpenAI Responses API 的 `background: true` 会让一次**模型生成**进入后台，响应拥有 `id` 和 `status`；客户端可以在 `queued`、`in_progress` 期间查询，必要时取消。Anthropic 的服务端工具也有自己的暂停和继续语义。这些变化说明模型调用本身已经长到不能永远绑定一条 HTTP 连接，因而需要显式状态机。

但如果模型调用的是企业自定义的 `run_capacity_simulation`，实际工作发生在企业的任务队列、Kubernetes Job 或计算平台里，模型服务看不到它的 Worker、租约、心跳和报告文件。模型的 Background Response 不会自动接管这份计算。两者的关系是：

```text
模型后台响应：Provider 负责模型计算的生命周期
工具后台任务：应用 / Agent Runtime 负责业务工作的生命周期
```

同理，程序化工具调用可以让模型在托管代码环境中编排多个短工具，减少每一步都重新调用模型的往返，并在托管环境内聚合中间结果；但客户端函数仍要由应用执行，而且托管代码环境不是企业长任务的持久 Worker。它适合有边界、可预测、可快速收敛的工具密集阶段，不等于容量模拟平台或发布平台的任务系统。

因此，Schema 的演进给 Runtime 留下了一条很有价值的设计线索：如果一个对象需要查询、取消、继续和恢复，它就不应再只用一个布尔值 `running` 表示，而应该拥有显式身份和生命周期。

---

## 3. 四个经常混淆的概念：异步函数、工具任务、Monitor 和子 Agent

“异步”在不同层次上指向完全不同的问题。

| 概念 | 核心能力 | 是否独立推理 | 是否天然持久化 | app-a 示例 |
|---|---|---:|---:|---|
| 异步函数 | 当前线程等待 I/O 时可以处理其他协程 | 否 | 否 | 异步请求监控接口 |
| 异步工具任务 | 工作脱离当前模型轮次和 Worker，之后可查询、恢复、取消 | 否 | 应该是 | 15 分钟容量模拟 |
| Monitor | 按事件或周期反复观察外部状态，直到满足停止条件 | 可选 | 应该是 | 监控灰度发布，稳定 10 分钟后结束 |
| 子 Agent | 拥有自己的模型循环、工具选择和任务判断 | 是 | 取决于其 Runtime | 容量 Agent 判断证据是否充分并决定补查什么 |

Python 的 `async def`、Java 的 `CompletableFuture` 或 JavaScript 的 `Promise`，首先是进程内的并发抽象。进程还活着时，它们能提高 I/O 利用率；进程崩溃后，内存中的 Future 通常不会自动在另一台机器恢复。

异步工具任务没有独立的“思考”。它接收一份确定输入，执行容量计算，生成进度、结果或错误。任务系统负责让它跨进程运行，并不需要为它再调用一个大模型。

Monitor 也是一种异步任务实现，但它通常不亲自完成被观察的工作。容量模拟任务负责“做完一次计算”，Monitor 负责“每隔一段时间查看灰度发布和错误率，直到连续稳定 10 分钟或者超过回滚阈值”。它保存的是观察目标、检查方式、下一次检查时间、最近观察结果和停止条件。一次检查仍然可以是普通短工具；Monitor 把多次检查组织成一个跨模型轮次的持久任务。

子 Agent 则需要根据中间信息作决策。例如 Capacity Agent 先查两个机房的 CPU，发现 lf02 的弹性池数据过旧，于是决定再查最近三次扩容记录；它不是一份预先确定的计算任务，而是另一个 Agent Loop。把这种工作做成普通工具，会把动态判断硬编码进函数；把单纯的容量计算包装成子 Agent，又会增加模型成本、上下文和不可确定性。

判断标准不是“耗时是否超过一分钟”，而是工作是否需要在执行过程中继续推理：

```text
输入确定，过程主要由程序执行
  -> Tool；如果会跨生命周期，则提升为 Tool Task

需要持续观察外部状态，直到条件成立
  -> Monitor；每次观察可以调用短 Tool，也可以由事件直接唤醒

执行过程中要观察、判断、选择下一工具、调整计划
  -> Agent / 子 Agent
```

一份 30 分钟的视频转码通常仍是工具任务；等待转码结束可以用事件订阅或 Monitor；一份 20 秒但需要阅读多份证据、判断是否继续调查的工作，可能适合 Agent。持续时间决定是否要脱离当前请求，观察模式决定是否需要 Monitor，推理需求决定它是不是 Agent。

---

## 4. 从两点协议扩展为五个可恢复对象

模型 API 看到的是 Tool Call 和 Tool Result 两个端点。Tool Engine 要可靠承载中间过程，一次调用进入异步执行路径后，至少应在内部区分五个对象：

| 对象 | 表示什么 | 典型标识 |
|---|---|---|
| ToolInvocation | 模型提出的一次逻辑调用 | `toolInvocationId`，关联 Provider `call_id` |
| ToolTask | 为这次调用创建的持久任务 | `toolTaskId` |
| ToolAttempt | 某个 Worker 的一次执行尝试 | `attemptId` |
| ToolResult | 任务形成的规范化结论或错误 | `toolResultId` |
| Artifact | 报告、日志、文件等大材料 | `artifactId` / `resultRef` |

这五个对象不能压成一个 `tool_calls` 数组元素，因为它们的生命周期不同。

一次 ToolInvocation 只应该代表模型的一个意图。Runtime 重试模型响应或恢复 AgentSession 时，仍然要识别出这是同一份意图。短工具可以在当前执行器内直接完成，不一定建立持久 ToolTask；一旦进入异步路径，一次 ToolTask 可以经历多次 ToolAttempt：Worker A 执行到一半失联，租约过期后由 Worker B 接管；这不是模型又调用了一次工具。ToolResult 表示最终可交付结论，Artifact 则承载不适合直接放进模型上下文的大对象。

它们之间的关系可以写成：

```text
Provider call_id
      │
      ▼
ToolInvocation ──0:1──> ToolTask ──1:N──> ToolAttempt
                              │
                              ├──0:1──> ToolResult
                              └──0:N──> Artifact
```

一个实际的 ToolTask 记录可能如下：

```json
{
  "toolTaskId": "task_capacity_203",
  "toolInvocationId": "inv_capacity_lf01_19",
  "providerCallRef": {
    "provider": "openai",
    "callId": "call_capacity_lf01"
  },
  "tool": {
    "name": "run_capacity_simulation",
    "version": "3.2.1"
  },
  "input": {
    "app": "app-a",
    "idc": "lf01",
    "trafficMultiplier": 1.6
  },
  "inputHash": "sha256:5d0...",
  "idempotencyKey": "conversation-88:run-12:call_capacity_lf01",
  "status": "RUNNING",
  "createdAt": "2026-08-13T10:00:00Z",
  "deadlineAt": "2026-08-13T10:30:00Z",
  "progress": {
    "percent": 62,
    "phase": "simulate_peak_traffic",
    "message": "正在模拟 1.6 倍峰值流量"
  },
  "lease": {
    "owner": "capacity-worker-7",
    "expiresAt": "2026-08-13T10:08:30Z",
    "lastHeartbeatAt": "2026-08-13T10:08:10Z"
  },
  "attempts": [
    {
      "attemptId": "attempt-1",
      "worker": "capacity-worker-7",
      "status": "RUNNING",
      "startedAt": "2026-08-13T10:00:03Z"
    }
  ],
  "result": null,
  "delivery": {
    "status": "NOT_READY",
    "agentSessionId": "agent-session-release-12"
  },
  "version": 17
}
```

这里最重要的不是字段名，而是四组不能互相替代的标识：

- Provider `call_id` 用来把最终结果投影回正确的模型调用；
- `toolTaskId` 用来查询、取消和观察后台任务；
- `attemptId` 用来区分 Worker 重试，不能把每次重试都回送给模型；
- `idempotencyKey` 用来抑制同一业务意图的重复副作用。

`call_id` 不是幂等键。它通常在一次模型调用链中唯一，却不一定能阻止应用因为超时重放而在外部系统重复创建任务。幂等键必须进入真正产生副作用的下游系统，或者由 Tool Engine 保存“该键已经对应哪个外部作业”。

---

## 5. Agent 等待长工具的三种协议，以及 Monitor 如何组合它们

Tool Task 创建以后，Agent 如何得到结果？生产系统通常在三种方式之间选择。

**第一种是透明等待。** Runtime 保存当前 Agent Run 和 AgentSession，暂停模型循环；后台任务完成后，Runtime 生成唯一的 Tool Result，再用原 `call_id` 继续模型请求。对模型来说，这仍然是普通工具调用，只是等待发生在持久化系统中。

```text
模型 Tool Call
  -> Runtime 持久化 ToolInvocation 和 ToolTask
  -> 暂停 Run，释放 HTTP 请求和 Worker
  -> Task 完成并写入 ToolResult
  -> Runtime 用原 call_id 继续 Agent Run
```

这个方案最符合现有模型 API 的一调用一结果语义，适合“拿到结果前模型也没有别的事可做”的场景。它的代价是容量模拟运行期间，Agent 不会继续核对告警。

**第二种是显式任务句柄。** 工具先返回“任务已接受”和 `toolTaskId`，关闭原来的 Tool Call；模型随后调用 `get_tool_task`、`cancel_tool_task` 等独立工具管理任务。Coding Agent 中常见的后台终端就是这种模式：启动命令先返回进程或任务 ID，后续用另一工具轮询输出或继续写入。

```json
{
  "accepted": true,
  "toolTaskId": "task_capacity_203",
  "status": "RUNNING",
  "pollAfterMs": 5000
}
```

句柄让模型能在等待期间继续调查其他方向，但如果模型每隔几秒主动轮询，会消耗模型轮次、令牌和工具配额，还容易形成“查一下，还没好，再查一下”的空循环。因此轮询适合作为兼容和兜底机制，不应成为唯一的完成通知方式。

**第三种是 Runtime 唤醒。** 工具也先返回任务句柄，Agent 可以继续处理其他工作。当 Task 完成时，Tool Engine 发布可信内部事件，由 Runtime 唤醒原 Run 或创建一个有明确原因的后续 Run，并把完成事件投影进 Agent 的当前工作上下文。

```json
{
  "type": "tool_task_completed",
  "eventId": "event-7281",
  "toolTaskId": "task_capacity_203",
  "toolInvocationId": "inv_capacity_lf01_19",
  "resultRef": "artifact://capacity-report/report-889",
  "summary": {
    "peakCpu": 0.72,
    "conclusion": "capacity_sufficient"
  },
  "deliveryId": "delivery-task_capacity_203-agent-session-release-12",
  "occurredAt": "2026-08-13T10:14:52Z"
}
```

这个事件不能伪装成一条用户消息，否则模型可能误以为“用户说容量充足”。它也不能作为同一个 `call_id` 的第二份 Tool Result：如果原调用已经用“任务已接受”完成，再交一份结果会破坏一调用一结果关系。正确做法有两种：

1. 原 Tool Call 一直保持待完成，任务结束时交付唯一 Tool Result；
2. 原 Tool Call 以任务句柄完成，最终结果作为 Runtime 的可信事件，或者通过一次新的 `get_tool_task` 调用获取。

实际系统通常采用组合策略：预计几秒内结束的工具透明等待；预计几十秒到数小时的工作返回句柄并由 Runtime 唤醒；模型主动轮询只做降级路径。任务耗时可以根据历史分位数、队列长度和本次输入动态判断，而不是只靠工具定义中的固定开关。

这个组合还解释了“Agent 如何在容量模拟期间继续查告警”：模型可以在同一轮提出多个独立 Tool Call，Runtime 并发执行短工具；或者长工具先返回任务句柄，模型进入下一轮处理其他证据。等容量结果完成，Runtime 再把可信事件送回同一个 AgentSession。用户不需要新建聊天，也不需要切到一条“容量 Agent 的历史记录”。

Codex 的 Monitor 概念可以放在这套组合里理解。它不是第四种 Provider Tool Result 协议，而是一种由调度器驱动的 Runtime 唤醒：当前 Run 结束或暂停后，Monitor 仍保存检查计划；到了下一检查时间，调度器重新进入原 Chat，执行一次短检查；条件未满足则计算下次检查时间，条件满足、失败或需要人工时再唤醒 Agent 和用户。

OpenAI 官方文档把这种能力归入 Chat 内的 Scheduled Task：它可以在已有 Chat 中反复检查长时间操作，轮询 GitHub、Slack 或其他连接源，并继续使用该 Chat 已有的上下文。文档还要求任务 Prompt 说明每次运行要做什么、什么变化值得报告、何时停止或请求用户输入。这说明 Monitor 保存的不是一句“稍后再看”，而是一份可以重复执行的观察合同。

```json
{
  "monitorId": "monitor_release_app_a_27",
  "conversationId": "conversation-88",
  "agentSessionRef": "agent-session-release-12",
  "target": {
    "type": "release",
    "releaseId": "release-app-a-20260813"
  },
  "status": "WAITING_NEXT_CHECK",
  "checkPolicy": {
    "mode": "INTERVAL",
    "intervalMs": 60000,
    "nextCheckAt": "2026-08-13T10:18:00Z",
    "maxDurationMs": 3600000,
    "backoff": "FIXED"
  },
  "stopConditions": [
    "errorRate > 0.005",
    "stableDuration >= 10m",
    "releaseStatus in [FAILED, CANCELLED]"
  ],
  "lastObservation": {
    "releaseStatus": "GRAY_RUNNING",
    "errorRate": 0.0012,
    "stableDurationSeconds": 180,
    "observedAt": "2026-08-13T10:17:00Z"
  },
  "unchangedChecks": 3,
  "notificationPolicy": "ON_MEANINGFUL_CHANGE_OR_TERMINAL",
  "delivery": {
    "lastEventId": "monitor-event-106",
    "status": "QUIET"
  }
}
```

Monitor 与普通模型轮询的关键区别，是“什么时候再检查”不由模型靠反复 Tool Call 占着执行循环决定，而由持久化调度器决定。连续三次没有变化时，Runtime 可以保持安静，不产生聊天气泡；达到错误率阈值时，它发布高优先级事件；稳定满 10 分钟时，它发布完成事件并停止调度。这样既保持同一个 Chat 的上下文，又不会用模型令牌模拟 `sleep(60)`。

如果外部系统能可靠发送 Webhook，Monitor 应优先订阅事件，并用低频轮询做漏消息兜底；只有外部系统没有推送能力时，才完全依赖周期检查。无论采用哪种触发方式，一次 Monitor Run 都应该有独立的 `checkAttemptId`，重复唤醒要去重，停止条件要版本化，用户修改回滚阈值后必须明确从哪个检查开始生效。

Codex 的另一层实现也体现了相同思想：后台终端拥有进程句柄，退出观察器在 PTY 结束后汇总输出并发出 `ExecCommandEnd` 事件。这个观察器是进程内、事件驱动的 Monitor；Chat 内 Scheduled Task 则是跨 Run、按计划重新进入上下文的 Monitor。两者耐久范围不同，但都把“Agent 自己反复问结束了吗”转换成“Runtime 在状态变化或检查时间到来时唤醒 Agent”。

---

## 6. MCP Tasks 说明长任务语义正在进入开放协议

当长工具跨出单个 Runtime，进入远程工具服务，仅靠企业内部的 `ToolTask` 表还不够。客户端和服务端需要约定：这次 `tools/call` 返回的是最终结果，还是一张稍后取结果的任务凭证。

MCP 的 Tasks 能力正是这一方向的公开实践。截至 2026 年 8 月 13 日，它属于官方扩展 `io.modelcontextprotocol/tasks`，仍在独立演进；2025 年实验版中的任务接口已经在 2026 版本候选中被重新设计，因此不应把当前字段当作永不变化的稳定核心协议。

当前扩展允许 MCP Server 对一次 `tools/call` 返回 `resultType: "task"`，而不是立即返回最终 Tool Result。简化后的任务句柄如下：

```json
{
  "resultType": "task",
  "taskId": "786512e2-9e0d-44bd-8f29-789f320fe840",
  "status": "working",
  "statusMessage": "容量模拟正在运行",
  "createdAt": "2026-08-13T10:00:00Z",
  "lastUpdatedAt": "2026-08-13T10:08:10Z",
  "ttlMs": 3600000,
  "pollIntervalMs": 5000
}
```

客户端随后通过 `tasks/get` 查看状态，通过 `tasks/update` 提交任务执行中需要的新输入，通过 `tasks/cancel` 请求取消。任务状态不仅有 `working`、`completed`、`failed` 和 `cancelled`，还有 `input_required`：一个运行很久的工具也可能在中途要求确认或补充参数。

服务端还可以通过 `notifications/tasks` 推送完整任务状态，客户端既可以订阅通知，也可以保留轮询作为恢复和降级手段。取消接口返回的只是“已经收到取消意图”，不是“工作已经停止”的证明；任务随后可能变成 `cancelled`，也可能因为副作用已完成而进入其他终态。

这里还有一个容易被内部状态机误读的细节：MCP Task 的 `failed` 专门表示 JSON-RPC 协议执行失败；如果工具正常完成调用流程，但返回了 `isError: true` 的业务工具结果，Task 状态仍是 `completed`，错误内容位于 `result` 中。因此适配层不能把远端 `completed` 直接翻译成内部“业务成功”，必须同时解释最终 Tool Result。

这个 Schema 很有代表性。只要协议要支持长时间工作，就会自然长出几类字段：

```text
稳定句柄 taskId
+ 当前状态 status
+ 进度或状态说明 statusMessage
+ 创建和更新时间
+ 建议查询间隔 pollIntervalMs
+ 清理边界 ttlMs
+ 中途输入 input_required
+ 最终 result / error
+ 查询、更新和取消方法
```

扩展还要求服务端在任务已经持久创建、能够被重新查询之前，不得把任务句柄返回给客户端。这条要求击中了异步工具最危险的窗口：如果先回复“已接受”，再异步写数据库，进程恰好在两者之间崩溃，客户端拿到的是一张永远查不到的空凭证。

不过 MCP Tasks 解决的是 Runtime 与远程 Tool Server 之间的**线协议**。它不会替企业内部决定 Worker 怎样续租、失败后何时接管、下游副作用如何幂等、大报告存在哪里、完成结果怎样准确唤醒某个 AgentSession。开放协议和内部任务引擎应该映射，而不是互相冒充：

```text
MCP taskId / status / result
              │ 适配
              ▼
内部 ToolTask / Attempt / Lease / Artifact / Delivery
```

这也为不同 Agent Runtime 复用同一套工具基建提供了现实路径：Runtime 不需要共享彼此的 AgentSession，只要共同实现版本化的工具调用与任务协议，就可以调用同一批长任务工具。

---

## 7. 可恢复任务的状态机，重点不在 RUNNING 而在边界状态

一个只有 `PENDING`、`RUNNING`、`SUCCESS`、`FAILED` 的任务表很快会不够用。Agent 系统至少要表达排队、执行、等待输入、取消中、结果待交付和交付完成。

```mermaid
stateDiagram-v2
    [*] --> ACCEPTED
    ACCEPTED --> QUEUED
    QUEUED --> RUNNING
    RUNNING --> WAITING_INPUT
    WAITING_INPUT --> RUNNING
    RUNNING --> SUCCEEDED
    RUNNING --> RETRY_WAIT
    RETRY_WAIT --> QUEUED
    ACCEPTED --> CANCELLING
    QUEUED --> CANCELLING
    RUNNING --> CANCELLING
    WAITING_INPUT --> CANCELLING
    CANCELLING --> CANCELLED
    CANCELLING --> SUCCEEDED: 副作用已经完成
    RUNNING --> FAILED
    SUCCEEDED --> DELIVERED
    FAILED --> DELIVERED
    CANCELLED --> DELIVERED
```

`ACCEPTED` 和 `QUEUED` 分开，能区分“任务记录已可靠创建”与“已经成功投递到执行队列”。`WAITING_INPUT` 表示后台任务还活着，但需要用户审批或系统补充信息。`CANCELLING` 单独存在，是因为取消通常只是一项请求：消息可能已发送、变更可能已开始，外部系统未必能立刻停止。

`SUCCEEDED` 也不是整个链路的结束。它只表示工具工作已经成功；结果可能还没有写入 AgentSession，Agent Run 可能还没有被唤醒。上一篇已经区分“工具成功”和“模型看到结果”，Tool Engine 应用 `DELIVERED` 或独立 `delivery.status` 保存这条边界。

Worker 的可靠接管通常依赖租约与心跳。Worker 领取任务后只拥有一段有限时间的执行权，需要定期续租；租约过期时，调度器才能判断原 Worker 可能已经失联。即使如此，也不能假定原 Worker 一定停止——网络分区可能让两个 Worker 同时认为自己有权完成任务。因此最终写入应带任务版本或 fencing token，下游副作用仍要使用幂等键。

所谓“Exactly Once”在跨数据库、消息队列和外部 API 的系统里通常无法凭一句配置得到。更现实的目标是业务上的 effectively-once：

- ToolInvocation 和幂等键先于副作用持久化；
- 下游创建接口接受幂等键，重复请求返回同一个外部作业；
- 没有原生幂等能力时，执行前查找已有外部记录；
- Worker 重试只新增 ToolAttempt，不新建 ToolInvocation；
- 完成事件可以至少一次投递，但 AgentSession 按 `deliveryId` 去重；
- 同一个 Provider `call_id` 最终只产生一份权威 Tool Result。

LangGraph 的 Task 与 Checkpoint 体现了同样的原则：任务结果写入检查点后，恢复流程可以复用已经完成的结果；带副作用的 API 调用应放在可检查点的任务中，并自行设计幂等，因为一个开始但未完成记录的任务仍可能在恢复时重新执行。框架能提供恢复边界，不能替下游业务系统创造 Exactly Once。

---

## 8. 大结果不能因为工具完成，就全部塞回 AgentSession

容量模拟最终可能生成 20 MB 报告。把它完整写进 Tool Result，会同时造成三个问题：AgentSession 膨胀、下一轮模型上下文被日志占满、页面事件重放变慢。

更合理的结果分层是：

```json
{
  "toolResultId": "result-capacity-889",
  "toolTaskId": "task_capacity_203",
  "status": "SUCCEEDED",
  "summary": {
    "peakCpu": 0.72,
    "peakMemory": 0.68,
    "bottleneck": "none",
    "conclusion": "capacity_sufficient"
  },
  "artifact": {
    "artifactId": "report-889",
    "uri": "artifact://capacity-report/report-889",
    "mediaType": "application/json",
    "sha256": "0180...",
    "sizeBytes": 20971520,
    "expiresAt": "2026-09-12T10:14:52Z"
  }
}
```

Agent 默认拿到经过 Schema 约束的结论、关键数值和材料引用。只有需要复核某个区间时，才通过带范围的读取工具取回相关片段。用户页面可以展示一张“容量评估完成”的活动卡片和报告链接，但前端展示卡片、AgentSession 中的 Tool Result、对象存储里的完整 Artifact 是三个不同对象。

这和上一篇的上下文压缩直接相连：Compaction 不应该反复总结一份本来就不该进入上下文的超大报告。Tool Engine 在结果产生时就提高信号密度，上下文引擎才有可能长期维持稳定工作区。

“大结果只完整交付一次”也不能简单理解为第一次把 20 MB 放进模型、之后才用摘要。更好的含义是：完整对象只写入材料存储一次，AgentSession 从一开始就保存稳定引用和可计算摘要；若某个模型轮次确实读取过片段，记录它读取的范围和材料版本，后续压缩时仍能追溯证据。

---

## 9. 回到同一个 Chat：一次长工具任务的完整运行过程

现在重新看 app-a 场景。用户始终停留在原来的 Chat 页面，后台可以经历多次模型调用、工具并发、暂停和唤醒。

```text
10:00:00  用户：今晚发布 app-a，请评估风险并形成上线方案

10:00:03  Agent 一轮提出三项调用：
          - 查询代码影响
          - 启动容量模拟
          - 核对告警覆盖

10:00:04  Tool Engine：
          - 两个短工具并行执行
          - 容量模拟持久化为 task_capacity_203
          - 返回任务句柄，Agent 继续工作

10:00:35  Agent：代码变更影响支付下单接口；告警覆盖缺少 lf02 实例水位
          页面展示进度，但不创建新会话

10:02:10  Agent 补查 lf02 告警规则并形成待办

10:14:52  容量模拟完成：峰值 CPU 72%
          Tool Engine 写入结果和 Artifact，发布完成事件

10:14:53  Runtime 按 agentSessionId 和 deliveryId 唤醒原 Agent
          Agent 读取容量摘要，并把报告引用作为证据

10:15:20  Agent 在原 Chat 输出上线方案，等待用户确认回滚阈值

10:16:00  用户确认方案并要求继续关注灰度结果
          Runtime 在原 Chat 创建 Monitor：每分钟检查一次

10:17~25  Monitor 周期查询发布状态和错误率
          状态无实质变化，只更新内部 Observation，不制造九条聊天消息

10:26:00  灰度连续稳定 10 分钟
          Monitor 满足停止条件，发布完成事件并停止后续调度

10:26:05  Agent 在原 Chat 告知用户：灰度稳定，监控任务已结束
```

在这个过程里，用户看到的可以是：

```text
[Release Agent] 正在分析 app-a 变更
[任务] 容量模拟运行中 62% · 可取消
[Release Agent] 已发现 lf02 告警覆盖缺口
[任务] 容量模拟完成 · 峰值 CPU 72% · 查看报告
[Release Agent] 已形成灰度、监控和回滚方案
[Monitor] 正在观察灰度 · 错误率 0.12% · 连续稳定 3 分钟
[Monitor] 灰度已连续稳定 10 分钟 · 监控结束
```

这些是前端投影，不是把每次 Worker 心跳和每次 Monitor 检查都变成聊天气泡。页面也不应把后台任务当成新的历史会话。一个 Conversation 仍然保存用户目标、公开进展、最终结论和材料；负责执行的 Agent Runtime 在自己的 AgentSession 中保存 Provider Call、ToolInvocation、任务句柄、恢复位置和完成事件；Tool Engine 保存 Task、Attempt、Lease 和 Artifact；Monitor Scheduler 保存检查策略、下一次唤醒、Observation 与停止条件，并通过 Conversation 和 AgentSession 引用回到原 Chat。

本文仍处在单 Agent 范围内。这里的“继续查告警”是同一个 Agent 在长工具等待期间处理另一项工作，不是预先规定必须切换到 Alarm Agent。后续多 Agent 文章会进一步讨论何时由当前 Agent 主动 Handoff，何时由 Ledger 根据进展动态指派另一个专业 Agent。

---

## 10. 生产设计的检查清单与边界

一套可用的 Tool Engine，至少应该能明确回答下面的问题：

1. 哪些工具可以在当前请求内等待，哪些会创建持久 ToolTask？
2. ToolInvocation 是否在副作用发生前持久化？
3. Provider `call_id`、`toolTaskId`、`attemptId` 和幂等键是否分开？
4. Worker 失联后依据什么接管，如何防止旧 Worker 越权提交结果？
5. 用户取消时，状态是“已请求取消”还是“已确认取消”？
6. 任务中途需要补充输入或审批时，如何进入 `WAITING_INPUT`？
7. 工具成功但 Agent 尚未收到结果时，恢复流程从哪里继续？
8. 完成事件重复投递时，如何保证只唤醒和交付一次？
9. 大结果是否从一开始就外置为 Artifact，而不是先污染上下文？
10. Session 关闭、Run 超时和用户离开页面时，任务是继续、取消还是转为无人值守？
11. 任务、材料和日志分别保留多久，谁有权限查询和取消？
12. 不同 Runtime 是否可以通过同一版本化协议使用这套 Tool Engine？
13. Monitor 的检查周期、退避、停止条件、无变化静默和通知策略由谁保存？
14. Webhook 与轮询同时存在时，怎样去重并避免停止后的迟到事件重新唤醒 Agent？

工具还需要声明自己的运行属性，调度器不能只看函数名猜测：

```json
{
  "name": "run_capacity_simulation",
  "executionPolicy": {
    "expectedDuration": "LONG",
    "supportsCancellation": true,
    "supportsProgress": true,
    "mayRequireInput": false,
    "sideEffect": "EXTERNAL_JOB_CREATE",
    "retryPolicy": "SAFE_WITH_IDEMPOTENCY_KEY",
    "resultMode": "SUMMARY_AND_ARTIFACT"
  }
}
```

这类字段是企业 Tool Registry 的执行元数据，不必全部暴露给模型。模型需要知道工具能做什么、需要什么参数和会返回什么；Runtime 还要知道怎样执行、是否可以并行、如何取消、是否需要审批和怎样恢复。把两类 Schema 分开，才能避免把内部调度细节浪费在模型上下文里。

本文也有明确边界。Tool Engine 负责把一次工具工作变成可靠执行单元；它并不负责恢复整个 Agent Run。任务完成后，Agent 当时进行到哪一步、还有哪些工具待处理、模型响应是否已经提交、时间和工具预算还剩多少，属于 Agent Loop 与 Checkpoint 的问题。

这正是下一篇要解决的内容：

> **当故障发生在任意两个模型调用、工具调用和人工等待之间，一次 Agent Run 如何从正确位置恢复，而不是从头重演？**

---

## 参考资料与源码索引

本文按工具调用协议的共同演进和工程问题组织，不按厂商逐项介绍产品。API 字段随版本变化，链接检视日期为 2026 年 8 月 13 日；示例中标注为“规范化表达”的 JSON 用于说明共有抽象，不是某家接口的可直接提交请求。

**模型 API 的工具调用与生命周期**

- OpenAI Developers, [Function Calling](https://developers.openai.com/api/docs/guides/function-calling)
- OpenAI Developers, [Background Mode](https://developers.openai.com/api/docs/guides/background)
- OpenAI Developers, [Tool Search](https://developers.openai.com/api/docs/guides/tools-tool-search)
- OpenAI Developers, [Programmatic Tool Calling](https://developers.openai.com/api/docs/guides/tools-programmatic-tool-calling)
- Anthropic, [How Tool Use Works](https://platform.claude.com/docs/en/agents-and-tools/tool-use/how-tool-use-works)
- Anthropic, [Parallel Tool Use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/parallel-tool-use)
- Anthropic, [Fine-grained Tool Streaming](https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming)
- Anthropic, [Server Tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools)
- Anthropic, [Handling Stop Reasons](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons)

**开放任务协议与可恢复执行**

- Model Context Protocol, [The 2026-07-28 Specification Release Candidate](https://blog.modelcontextprotocol.io/posts/2026-07-28-release-candidate/)
- MCP Tasks Extension, [Tasks Specification Draft](https://tasks.extensions.modelcontextprotocol.io/specification/draft/tasks)
- MCP Tasks Extension, [SEP-2663: Tasks Extension](https://tasks.extensions.modelcontextprotocol.io/seps/2663-tasks-extension)
- LangGraph, [Functional API：Task、Checkpoint 与 Idempotency](https://docs.langchain.com/oss/python/langgraph/functional-api)
- LangGraph, [Persistence](https://docs.langchain.com/oss/python/langgraph/persistence)

**Coding Agent 的后台任务行为与固定提交源码**

- OpenAI, [Codex 与 ChatGPT：Scheduled Tasks](https://learn.chatgpt.com/docs/automations)
- OpenAI, [Codex 与 ChatGPT：Long-running Work](https://learn.chatgpt.com/docs/long-running-work)
- Anthropic, [Claude Code：Background Bash Commands](https://code.claude.com/docs/en/interactive-mode#background-bash-commands)
- Anthropic, [Claude Code：Scheduled Tasks Limitations](https://code.claude.com/docs/en/scheduled-tasks#limitations)
- Codex：[`exec_command.rs`](https://github.com/openai/codex/blob/363427b5e3fe1b6d7499e6bc47651f62a5a3b1d2/codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs)、[`write_stdin.rs`](https://github.com/openai/codex/blob/363427b5e3fe1b6d7499e6bc47651f62a5a3b1d2/codex-rs/core/src/tools/handlers/unified_exec/write_stdin.rs)、[`process_manager.rs`](https://github.com/openai/codex/blob/363427b5e3fe1b6d7499e6bc47651f62a5a3b1d2/codex-rs/core/src/unified_exec/process_manager.rs)、[`async_watcher.rs`](https://github.com/openai/codex/blob/363427b5e3fe1b6d7499e6bc47651f62a5a3b1d2/codex-rs/core/src/unified_exec/async_watcher.rs)

这些 Coding Agent 例子证明“启动后返回句柄、再查询或继续”的交互方式已经非常常见，但不等于它们的本地后台进程都具备企业任务系统的持久性。Claude Code 官方文档明确说明部分后台 Bash 与监控任务不会在恢复时重建；因此本文只把它们作为句柄模式的实现证据，不据此声称具备跨进程、跨主机的可靠任务语义。
