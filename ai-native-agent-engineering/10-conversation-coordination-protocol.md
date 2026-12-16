---
title: "AI Native Agent 工程化实战——（10）：Conversation Coordination Protocol——把多 Runtime 协作抽象成协议"
status: Draft
date: 2026-08-15
audience:
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - 分布式系统研发
  - 基础设施研发
description: "把前几篇形成的 Conversation、Assignment、Branch Context、Runtime Binding、Interaction、AgentResult 和 Merge Decision 抽象为一套与传输无关的多 Runtime Agent 协作协议，说明协议角色、对象、消息、状态、可靠性、安全与一致性测试，并与 A2A、IBM Agent Communication Protocol 和 Agent Network Protocol 比较边界。"
---

# AI Native Agent 工程化实战——（10）：Conversation Coordination Protocol——把多 Runtime 协作抽象成协议

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第十篇。上一篇通过 Runtime Binding 和统一 Executor Contract，让不同产品、语言和团队维护的 Agent Runtime 可以参与同一 Conversation；本文继续追问：当这些对象和操作逐渐稳定后，它们能不能不再只是某个平台的内部接口，而是被抽象成一套可由多个 Runtime 独立实现、可以做兼容测试的协作协议？

前几篇已经逐步形成一组看起来很像协议的对象：

```text
Conversation Context
Coordination Run
Assignment
Branch Context
Context Projection
Runtime Binding
Runtime Invocation
Interaction
AgentResult
Merge Decision
Effect Proposal
```

但拥有一批 JSON 还不等于拥有协议。

假设平台现在接入三个专业 Runtime：

```text
Capacity Runtime：使用 A2A Task，completed 表示远程调查结束
Database Runtime：使用自定义 HTTP，success 表示请求已接收
Alarm Runtime：本地执行，函数返回就产生一条 Assistant Message
```

三条链路单独看都能工作，组合起来却会出现语义漂移：

- 有的 Runtime把“接收任务”叫成功，有的把“结果产生”叫成功；
- 有的 Runtime在等待用户输入时保持 Task，有的直接结束并要求重新调用；
- 有的返回完整 AgentSession，有的只返回文本；
- 有的 Agent一完成就写 Chat，有的先经过 Result Merge；
- 有的取消表示“已经停止”，有的只表示“收到取消请求”；
- 有的重试会恢复原任务，有的会创建第二个任务。

这时候，平台缺少的不是第四个 Adapter，而是一个跨 Adapter的共同语义：参与者必须对身份、所有权、状态、命令、事件、顺序、幂等、错误和结果资格达成同样理解。

本文把这套语义暂称为 **Conversation Coordination Protocol**，中文可以叫“面向连续对话的 Agent 协作协议”。它的核心定位是：

> **现有协议可以让一次消息或任务到达另一个 Agent；Conversation Coordination Protocol 负责说明这次任务为什么产生、基于哪一版共享事实、属于哪份私有 Session、怎样回到原用户，以及结果在什么条件下有资格进入同一条 Conversation。**

---

## 1. 它不是“功能更多的 A2A”，而是一个协调语义层

如果从网络调用出发，很容易把目标定成“重新设计一个更完备的 Agent-to-Agent 协议”：再定义一套 Agent Card、HTTP Endpoint、Streaming、Authentication、Task和 Artifact。这样会把创新点分散在已经有人解决的问题上。

本文真正要补的是另一层：以用户 Conversation为中心，协调多个 Agent Runtime和多个结果。

```mermaid
flowchart TD
    U["用户 / 一个 Chat"]
    F["Frontend Session<br/>展示历史、Cursor、Pending UI"]
    C["Conversation Host<br/>一条权威 Conversation"]
    P["Conversation Coordination Protocol<br/>Assignment、Binding、Interaction、Result、Merge"]
    R1["Local Runtime"]
    R2["A2A Runtime"]
    R3["LangGraph / Agent Framework Runtime"]
    T["Tool / Data Systems"]

    U --> F --> C --> P
    P --> R1
    P --> R2
    P --> R3
    R1 --> T
    R2 --> T
    R3 --> T
```

协议位于 Conversation Host 与 Agent Runtime之间。浏览器不直接连接每个专业 Agent；专业 Runtime也不直接写用户历史。

这套协议与现有协议可以形成不同 Binding：

```text
浏览器到应用后端
  可以使用 AG-UI 或自定义前端事件协议

应用后端到远程 Agent
  可以使用 A2A、HTTP/SSE、消息队列或进程内调用

Agent到工具与数据源
  可以使用 MCP、Function Tool 或企业内部工具协议

Conversation协调语义
  由本文协议统一，并映射到上述不同传输
```

因此它不是要求 A2A、AG-UI或 MCP互相替代，也不是再写一篇三种协议的字段介绍。它定义的是现有协议之上仍然缺失的应用级一致性合同。

---

## 2. 什么情况下，一组内部接口才值得成为 Protocol

如果 Conversation Host、Coordinator和所有 Runtime都由同一个代码库实现，内部类型和函数已经足够。协议化会增加版本、兼容和治理成本。

只有当至少出现下面一种边界时，Protocol才真正有价值：

- 不同团队独立开发 Agent Runtime；
- 同一能力存在 Java、Python、.NET 等不同实现；
- Agent可以本地部署，也可以作为远程服务部署；
- Runtime需要独立发布、灰度、回滚和扩缩容；
- 外部合作方只愿暴露任务合同，不暴露内部 AgentSession；
- 平台希望更换 Runtime产品而不迁移用户 Conversation；
- 接入方需要一套 Conformance Test证明兼容，而不是靠联调口头确认。

一套真正的协议至少要规定：

```text
参与者与状态所有权
对象身份及其关联关系
允许发送的命令和事件
每类状态的合法迁移
消息顺序、重复、确认和重放语义
错误是否可重试以及由谁恢复
权限、数据和租户边界
版本协商与扩展机制
可被外部观察和测试的不变量
```

协议不应该规定：

```text
使用 MySQL、事件库还是对象存储
Ledger使用规则、LLM还是固定状态机
Runtime内部使用 LangGraph还是 Agent Framework
Prompt、模型、Tool和 Compaction如何实现
Reducer内部使用什么数据结构
前端卡片的颜色和布局
```

前一组决定独立实现能否互操作，后一组属于实现自由。把实现细节塞进协议，会让它变成一套必须整体采用的平台产品；只定义几个字段而不定义行为，又无法产生真正互操作。

---

## 3. 协议必须先写下六条不变量

协议 Schema可以不断演进，但下面六条原则一旦改变，系统含义就会改变。

### 一条 Conversation只有一个权威写入者

Agent Runtime可以提交 Result，不能直接修改 Conversation Head。所有公共 Fact、Decision和 Message必须由 Conversation Host或其授权 Merge Host顺序提交。

### AgentSession由对应 Runtime拥有

协议只携带不透明 `runtimeSessionRef`。Developer Message、Tool Call、Provider State、内部 Checkpoint和子 Agent历史不属于共享协议对象。

### Assignment基于不可变 Conversation Version

每次委派都绑定 `baseConversationVersion` 和 Branch。用户目标变化后，旧 Result不会靠到达时间覆盖新决定。

### Agent输出是候选，不是事实

Fact Candidate、Proposal、Artifact和公共消息候选只有经过验证与 Merge，才能成为共享 Conversation的一部分。

### 用户交互回到原 Conversation

远程 Runtime可以请求输入或授权，但 Pending Interaction由平台管理。用户永远在原 Chat回答，回答先成为 Conversation Event，再可靠地恢复目标 Runtime。

### 副作用与分析结果分离

并发 Agent可以产生 Effect Proposal，不应在结果合并前各自执行发布、扩容或配置修改。高风险动作由受控 Effect Executor在权限和审批满足后执行。

这六条不变量比字段名更重要。例如未来把 `assignmentId` 改名为 `workId`，只要身份和生命周期不变，仍然兼容；如果允许远程 Agent直接追加 Conversation Message，即使 JSON完全没变，也已经破坏协议模型。

---

## 4. 协议中的参与者是逻辑角色，不是部署拓扑

协议可以定义六类参与者：

| 角色 | 保存或决定什么 | 不负责什么 |
|---|---|---|
| Conversation Host | Conversation Version、公共 Fact、Decision、Message、Artifact关系 | Runtime私有推理状态 |
| Coordinator | Ledger、Gap、Assignment、Agent选择和 Deadline | 专业 Runtime内部 Workflow |
| Agent Runtime | AgentSession、内部 Task/Run、Checkpoint、Tool执行 | 共享 Conversation最终写入 |
| Merge Host | Result校验、Read Set失效、领域 Reducer、Merge Decision | 重新执行模型推理 |
| Interaction Host | Pending Interaction、身份校验、过期与 Resume | 伪造用户 Decision |
| Effect Executor | 受控副作用、资源版本、幂等和执行结果 | 自行改变业务审批结论 |

角色可以合并部署：

```text
小型应用：
Conversation Host + Coordinator + Merge Host + Interaction Host
  运行在同一个 Backend服务

大型平台：
Conversation Host由会话数据组维护
Coordinator/Merge Host由 Agent平台组维护
Interaction Host由 Web会话组维护
专业 Runtime由各业务团队维护
```

协议只要求行为边界一致，不要求组织结构一致。

同一服务还可能同时承担不同方向的角色。例如专业 Database Runtime对外是 Agent Runtime，内部又是三个子 Agent的 Coordinator。只要外层 Assignment与内层工作单元不混用，嵌套协议也是允许的。

---

## 5. 核心对象不是平铺列表，而是一条因果链

协议的对象关系可以概括为：

```text
ConversationRef
  └── CoordinationRun
      └── Assignment
          ├── BranchContext
          │   └── ContextProjection
          ├── RuntimeBinding
          │   └── RuntimeInvocation
          │       ├── RuntimeEvent
          │       ├── Interaction
          │       └── AgentResult
          └── MergeDecision
              ├── ConversationEvents
              ├── Follow-up Assignment
              └── EffectProposal
```

每个对象解决不同生命周期的问题。

| 对象 | 主要含义 | 典型生命周期 |
|---|---|---|
| ConversationRef | 引用一条用户历史及其版本 | 跨多个 CoordinationRun长期存在 |
| CoordinationRun | 为完成一次用户目标启动的外层协调过程 | 从用户请求到目标满足或终止 |
| Assignment | 一次有目标和验收条件的专业委派 | 从创建到满足、失败或撤销 |
| BranchContext | Assignment开始工作的不可变基线 | 与 Assignment版本绑定 |
| ContextProjection | 面向目标 Agent编译的安全输入 | 可过期、可撤销、可重建 |
| RuntimeBinding | Conversation与私有 AgentSession的关联 | 可以跨多次 Invocation复用 |
| RuntimeInvocation | 一次 Task/Run和一次投递尝试 | 可等待、恢复、取消或失败 |
| Interaction | 远端对用户或系统输入的等待 | Pending、Answered、Expired、Revoked |
| AgentResult | Runtime产生的不可变候选结果 | 进入 Inbox后等待合并 |
| MergeDecision | Result在当前 Head下的处理结论 | 接受、部分接受、陈旧、冲突或人工 |

这些对象不能合并成一个巨大 `AgentTask`。例如 RuntimeInvocation完成后，AgentResult可能仍因 Conversation变化被拒绝；Interaction已经回答，Resume Command仍可能尚未投递；Assignment被撤销，远程 Runtime仍可能处于取消中。

协议需要保留这种复杂性，因为复杂性真实存在。隐藏它只会把竞态转移到字符串状态和日志里。

---

## 6. Core 对象的最小合同

第一版协议不必把所有历史内容都内嵌在一条消息中，但必须定义可以稳定引用的核心对象。

一次 Assignment可以表示为：

```json
{
  "schemaVersion": "assignment/v1",
  "assignmentId": "asg-database-93",
  "coordinationRunId": "coord-run-37",
  "conversationRef": {
    "conversationId": "conv-app-a-20260815",
    "baseVersion": 21
  },
  "branchRef": {
    "branchId": "branch-database-01",
    "baseConversationVersion": 21
  },
  "requiredCapability": "database-release-risk",
  "objective": "评估 app-a 本次发布的数据库风险",
  "acceptanceCriteria": [
    "确认 SQL 和表结构变更",
    "确认连接池与数据库容量影响",
    "形成带证据的回滚约束"
  ],
  "contextProjectionRef": {
    "projectionId": "proj-database-v21-p2",
    "manifestUri": "projection://conv-app-a/proj-database-v21-p2"
  },
  "outputContract": {
    "resultSchema": "agent-result/v2",
    "allowedDomains": [
      "database-risk-fact",
      "release-constraint-proposal",
      "evidence-artifact"
    ]
  },
  "deadline": "2026-08-15T20:00:00+08:00",
  "createdAt": "2026-08-15T19:30:00.001+08:00"
}
```

Context Projection不一定直接传完整正文，更适合传 Manifest与带权限的引用：

```json
{
  "schemaVersion": "context-projection/v1",
  "projectionId": "proj-database-v21-p2",
  "conversationId": "conv-app-a-20260815",
  "basedOnConversationVersion": 21,
  "readSet": [
    {
      "kind": "decision",
      "id": "decision-release-scope",
      "version": 4,
      "critical": true
    },
    {
      "kind": "artifact",
      "id": "artifact-code-impact-42",
      "version": 2,
      "critical": true
    }
  ],
  "artifactGrants": [
    {
      "artifactId": "artifact-code-impact-42",
      "sections": ["database-change"],
      "scope": "READ",
      "expiresAt": "2026-08-15T20:00:00+08:00"
    }
  ],
  "policyVersion": "projection-policy-db-v4",
  "expiresAt": "2026-08-15T20:00:00+08:00"
}
```

RuntimeBinding和 RuntimeInvocation沿用上一篇的分层：前者关联长期 AgentSession，后者关联一次运行。协议只规定引用、身份和兼容策略，不规定远端 Session Store。

AgentResult只携带候选对象和证据；MergeDecision只表达处理结果和原因。Result与 Decision分开，是协议能否支持多个 Agent并发的关键。

---

## 7. 所有对象通过统一 Message Envelope 传递

协议对象解决“是什么”，Envelope解决“这条消息为什么出现、属于谁、能否重放”。

```json
{
  "specVersion": "1.0",
  "messageId": "msg-01J5DB4D17A5KQZP2D2J",
  "messageType": "runtime.input_required",
  "occurredAt": "2026-08-15T19:31:08.512+08:00",
  "source": {
    "role": "AGENT_RUNTIME",
    "id": "database-agent-platform"
  },
  "target": {
    "role": "INTERACTION_HOST",
    "id": "release-platform-interaction"
  },
  "tenantId": "tenant-release-platform",
  "correlation": {
    "conversationId": "conv-app-a-20260815",
    "coordinationRunId": "coord-run-37",
    "assignmentId": "asg-database-93",
    "branchId": "branch-database-01",
    "runtimeBindingId": "binding-database-04",
    "runtimeInvocationId": "invocation-database-93-01"
  },
  "causationId": "cmd-start-db-93-01",
  "idempotencyKey": "remote-input-db-config-01",
  "sequence": 8,
  "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
  "profiles": [
    "urn:agent-coordination:core:v1",
    "urn:agent-coordination:human-interaction:v1"
  ],
  "extensions": [],
  "payload": {
    "requestId": "remote-input-db-config-01",
    "kind": "CLARIFICATION",
    "question": "本次是否包含数据库连接池配置变更？"
  }
}
```

Envelope中各字段也有行为约束。

`messageId` 标识一次不可变消息。发送方重发时必须使用相同值，不能每次网络重试都生成新 ID。

`idempotencyKey` 标识业务动作。例如 START响应丢失后重新发送，仍然使用同一个 Assignment Attempt Key。不同 Message可以表达同一个幂等动作，例如通过 HTTP和消息队列双通道补发。

`causationId` 指向直接原因。`runtime.input_required` 是由哪个 START或前一条 Resume触发，必须可以追溯。

`correlation` 把消息关联到 Conversation、Assignment和 Invocation，但这些 ID本身不是授权凭证。

`sequence` 只保证同一 RuntimeInvocation或协议 Stream内部的顺序。不同 Agent并发结果之间没有天然全局序号，最终顺序由 Conversation Host提交。

`profiles` 表明 Payload遵守哪些可选语义；Required Extension无法识别时，接收方必须拒绝，而不是忽略后继续执行高风险操作。

---

## 8. 协议消息分为命令、事件、提案和决定

如果所有消息都叫 `message`，调用双方很难判断谁有权改变状态。协议应通过 Message Type明确意图。

### 控制命令

由 Coordinator、Interaction Host或 Conversation Host发往 Runtime：

| Message Type | 含义 |
|---|---|
| `assignment.start` | 启动一次 Assignment Invocation |
| `invocation.resume` | 补充用户输入、授权或依赖结果 |
| `invocation.inspect` | 查询状态、Cursor或恢复信息 |
| `invocation.cancel` | 请求取消，但不宣称已经停止 |
| `result.collect` | 获取已经完成但尚未可靠交付的 Result |
| `binding.close` | 不再允许使用某个 Runtime Session映射 |

命令不是结果。收到 `invocation.cancel` 只会进入取消请求阶段，直到 Runtime发出 `invocation.cancelled` 或报告无法取消。

### Runtime 事件

由 Agent Runtime发往平台：

| Message Type | 含义 |
|---|---|
| `invocation.accepted` | Runtime接受命令，并给出 Binding/Task引用 |
| `invocation.progressed` | 可审计进度变化，不是公共事实 |
| `runtime.input_required` | 需要外部输入才能继续 |
| `runtime.auth_required` | 需要额外授权，不应直接索要用户凭据 |
| `runtime.artifact_updated` | 产生 Artifact或分块更新 |
| `runtime.result_produced` | 产生不可变 AgentResult |
| `invocation.failed` | 本次 Invocation失败 |
| `invocation.cancelled` | Runtime确认已经停止 |

### 协作提案

Agent可以建议改变协调计划，但不能自己制造外层权限：

```text
handoff.proposed
assignment.spawn_requested
human_intervention.requested
effect.proposed
```

例如 `handoff.proposed` 只包含目标 Capability、原因和 Evidence；Coordinator根据 Registry与 Policy决定是否创建新 Assignment，以及选择哪个 Runtime。

### 平台决定

由 Conversation、Merge或 Interaction角色发出：

```text
assignment.accepted
assignment.rejected
interaction.created
interaction.answered
interaction.expired
result.merge_decided
effect.authorized
effect.rejected
```

远程 Agent可以知道自己的 Result被部分接受或因输入陈旧而拒绝，但不能通过返回一个 `result.accepted` 自我授权。

---

## 9. 协议必须保留多套状态机，而不是造一个万能 `status`

一个常见简化方案是给整个协作对象定义：

```text
PENDING -> RUNNING -> SUCCESS / FAILED
```

它无法表达“远程运行完成，但结果过期”“用户已经回答，但 Resume尚未送达”“Assignment已撤销，但远端还没停止”。因此至少要区分四套状态。

### Assignment 状态回答：专业目标是否满足

```text
CREATED
  -> ASSIGNED
  -> IN_PROGRESS
  -> RESULT_RECEIVED
  -> SATISFIED / PARTIALLY_SATISFIED
  -> FAILED / CANCELLED / TARGET_REMOVED
```

如果用户取消 lf02，lf02 Capacity Assignment可以进入 `TARGET_REMOVED`，不能伪装成 Agent成功完成。

### RuntimeInvocation 状态回答：远程执行在哪里

```text
REQUESTED
  -> ACCEPTED
  -> RUNNING
  -> WAITING_INPUT / WAITING_AUTH / WAITING_DEPENDENCY
  -> RESULT_PRODUCED
  -> FAILED / CANCELLED / UNKNOWN_REMOTE_STATE
```

START超时但远端是否创建 Task不确定时，需要 `UNKNOWN_REMOTE_STATE`。直接标记 FAILED会诱导系统重试并产生第二次执行。

### Interaction 状态回答：用户输入是否仍有效

```text
PENDING
  -> ANSWERED
  -> DELIVERED
  -> CONSUMED

PENDING
  -> EXPIRED / REVOKED
```

用户回答完成不代表远端已经消费。目标在回答前发生变化时，Pending Interaction可以过期，不再恢复旧 Runtime Task。

### Merge 状态回答：Result能否成为共享事实

```text
PENDING
  -> ACCEPTED
  -> ACCEPTED_PARTIAL
  -> REJECTED_STALE
  -> CONFLICT
  -> NEED_HUMAN
```

因此下面四句话必须同时成立：

```text
Runtime Task completed
不等于 AgentResult accepted
不等于 Assignment satisfied
更不等于 Conversation目标完成
```

协议不要求所有参与者保存全部状态机。Runtime只需要拥有自己的 Invocation状态；Coordinator拥有 Assignment；Interaction Host拥有 Interaction；Merge Host拥有 Merge Decision。消息让不同角色观察必要投影。

---

## 10. 可靠性语义决定协议能不能用于生产

一套协议如果只描述正常请求和响应，真正接入多个 Runtime后仍然需要每个团队重新约定重试和恢复。

### 至少一次投递，而不是幻想 exactly-once

跨服务、队列和数据库很难提供端到端 Exactly Once。更现实的合同是：

```text
至少一次投递
+ 稳定 messageId
+ 稳定 idempotencyKey
+ 接收方 Inbox去重
+ 副作用使用业务幂等键
```

重复的 `assignment.start` 必须返回同一个逻辑 Invocation或明确的 Already Exists，不能重新创建 AgentRun。

### 顺序只在必要范围内保证

```text
同一 RuntimeInvocation：按 sequence排序并检测缺口
同一 Interaction：Answer版本单调递增
不同 Invocation：不保证到达顺序
Conversation提交：由 Conversation Host形成唯一版本顺序
```

Capacity和 Alarm结果谁先完成，不应决定谁覆盖谁。它们到达 Merge Host后按照当前 Conversation Head进行语义合并。

### ACK 必须分层

只返回 HTTP 200会混淆四种结果：

| ACK | 表示什么 | 不表示什么 |
|---|---|---|
| `RECEIVED` | 消息已经可靠进入 Inbox | Runtime已执行 |
| `APPLIED` | 命令已经改变目标状态 | Agent已经完成 |
| `RESULT_PRODUCED` | Runtime产生 Result | Conversation已经接受 |
| `MERGED` | Result已经产生 Merge Decision | 整条用户目标已经完成 |

客户端超时后可以通过 Message ID或 Idempotency Key查询 ACK层次，而不是猜测是否应该重试。

### Streaming不是状态存储

SSE、WebSocket或 Token Stream断开不应让 Task消失。协议至少要求一种恢复方式：

- 按 Event Cursor重放；
- 查询 Invocation当前状态；
- Collect最终 Result；
- 由持久 Webhook/消息队列补发关键事件。

纯文本 Token Delta可以在断线时丢弃或重新生成显示摘要，但 Interaction、Artifact、Result和状态迁移必须可恢复。

### Deadline和 Cancel分开

Deadline到达是 Coordinator不再等待的业务决定；Cancel是发送给 Runtime的控制请求；Cancelled是 Runtime确认停止。三者不能由同一个布尔字段表示。

---

## 11. Context和 Result Profile负责共享事实的进出边界

Core Protocol只规定 Assignment、Binding、Invocation和基础事件，还不足以保证多个 Agent使用相同 Context。这个能力应该作为独立 Profile定义。

### Context Projection Profile

至少规定：

```text
Projection ID和来源 Conversation Version
Read Set与 Critical标记
Artifact Grant和有效期
数据等级与目标 Audience
被替代、撤销和过期项的 Tombstone
目标 Agent允许提出的 Write Domain
```

它不规定模型 Prompt如何排列，也不要求 Runtime使用相同 Role Schema。Runtime Adapter可以把 Projection编译成 OpenAI、Anthropic或本地模型需要的输入。

### Result Merge Profile

至少规定：

```text
AgentResult身份和基线
Fact Candidate、Proposal、Artifact、Public Message Candidate
Evidence Ref和 Provenance
接受、部分接受、陈旧拒绝、冲突与人工处理
被接受对象与最终 Conversation Event的关联
```

一个 Result示例：

```json
{
  "schemaVersion": "agent-result/v2",
  "agentResultId": "result-database-93-01",
  "assignmentId": "asg-database-93",
  "branchId": "branch-database-01",
  "runtimeInvocationId": "invocation-database-93-01",
  "basedOnConversationVersion": 21,
  "basedOnProjectionId": "proj-database-v21-p2",
  "factCandidates": [
    {
      "candidateId": "fact-db-schema-change-none",
      "subject": "app-a/database",
      "predicate": "contains_schema_change",
      "value": false,
      "evidenceRefs": ["artifact-db-review-77#schema"]
    }
  ],
  "proposals": [
    {
      "proposalId": "proposal-db-rollback-threshold",
      "kind": "release-constraint",
      "field": "dbConnectionFailureRate",
      "operator": "less_than",
      "value": 0.01
    }
  ],
  "artifacts": [
    {
      "artifactId": "artifact-db-review-77",
      "checksum": "sha256:91a4...0bc2"
    }
  ]
}
```

对应 Merge Decision：

```json
{
  "schemaVersion": "merge-decision/v1",
  "mergeDecisionId": "merge-database-93-01",
  "agentResultId": "result-database-93-01",
  "evaluatedConversationVersion": 23,
  "action": "ACCEPT_PARTIAL",
  "acceptedItems": [
    {
      "sourceId": "fact-db-schema-change-none",
      "targetEventId": "evt-fact-db-schema-change-none"
    }
  ],
  "rejectedItems": [
    {
      "sourceId": "proposal-db-rollback-threshold",
      "reason": "CONFLICTS_WITH_NEWER_DATABASE_POLICY"
    }
  ],
  "followUps": [
    {
      "kind": "NEED_HUMAN",
      "reason": "ROLLBACK_THRESHOLD_REQUIRES_RELEASE_OWNER_DECISION"
    }
  ]
}
```

Protocol只规定 Decision必须可解释、可关联、可幂等；具体如何比较 Evidence、怎样实现领域 Reducer，仍由 Merge Host负责。

---

## 12. Human Interaction和 Effect应该是两个独立 Profile

用户输入和真实副作用都比普通 Runtime Event更敏感，不适合塞进一个自由格式 Message。

### Human Interaction Profile

至少覆盖：

```text
Clarification     补充事实
Selection         在多个可行方案中选择
Approval          对受控动作授权
Authentication    完成额外身份流程
Manual Takeover   交给人工处理
```

一个 Runtime只能请求 Interaction，不能自己宣称用户已经批准：

```json
{
  "schemaVersion": "interaction-request/v1",
  "interactionId": "interaction-db-config-01",
  "conversationId": "conv-app-a-20260815",
  "assignmentId": "asg-database-93",
  "runtimeInvocationId": "invocation-database-93-01",
  "kind": "CLARIFICATION",
  "question": "本次是否包含数据库连接池配置变更？",
  "responseSchema": {
    "type": "object",
    "properties": {
      "includesPoolConfigChange": {
        "type": "boolean"
      }
    },
    "required": ["includesPoolConfigChange"]
  },
  "requiredActor": {
    "type": "CONVERSATION_USER"
  },
  "expiresAt": "2026-08-15T20:00:00+08:00"
}
```

Interaction Host负责把它展示在原 Chat，验证回答者、当前版本和有效期，再发送 `invocation.resume`。浏览器不需要知道远程 Task ID。

### Effect Profile

Agent分析和真实动作必须分开：

```text
Effect Proposal
  -> Policy Check
  -> Required Approval
  -> Resource Version Check
  -> Effect Execution
  -> Effect Result
```

Effect Proposal至少包含目标资源、动作、期望资源版本、风险等级、业务幂等键和补偿策略。Runtime Result被 Merge接受，也不等于 Effect自动执行。

这使多个 Agent可以并发提出发布或扩容建议，却只有一个经过授权的 Effect Executor修改真实系统。

---

## 13. 安全模型不能把 ID 当作权限

跨团队协议最危险的误区，是认为知道 `conversationId`、`contextId` 或 `taskId` 就可以 Resume和 Inspect。

每一条命令都需要重新验证：

```text
调用方身份和租户
目标 Runtime Audience
允许的 Delegation Scope
Binding与 Tenant/Conversation的所有权
Artifact的数据等级和 Grant
Interaction要求的 Actor角色
命令有效期、Nonce和重放状态
```

Envelope可以携带安全声明引用，但不应该复制浏览器 Token：

```json
{
  "delegation": {
    "issuer": "release-platform",
    "subject": "user-318",
    "tenantId": "tenant-release-platform",
    "audience": "database-agent-platform",
    "scopes": [
      "agent:database-risk:invoke",
      "artifact:database-change:read"
    ],
    "credentialRef": "token-exchange://delegation/01J5DB9",
    "expiresAt": "2026-08-15T20:00:00+08:00"
  }
}
```

几个必须写进规范的安全规则是：

- Runtime Session Ref和 Task Ref必须按不透明敏感标识处理；
- Inspect、Resume、Cancel、Collect都要鉴权，不能只有 START鉴权；
- Artifact URL必须有 Scope、Audience和 TTL；
- Agent返回的 Text、Data和 Artifact都是不可信输入；
- Result中的 Approval、User Decision或权限声明不能直接被平台信任；
- 日志和 Trace不得记录完整凭据、私有 Prompt和敏感 Artifact正文；
- 租户身份必须来自可信认证上下文，不能相信 Payload自报。

如果协议支持扩展，涉及授权、审批和 Effect的扩展应默认 `mustUnderstand=true`。接收方不认识时必须拒绝，而不是忽略安全字段继续执行。

---

## 14. Core + Profile比一次冻结全部能力更容易演进

第一版就把 Context、Merge、HITL、Effect、Memory和评测全部定义进 Core，会让任何小 Agent都无法接入。更适合的结构是一个小 Core加多个 Profile。

### Core Protocol

```text
Envelope
Participant Role
ConversationRef
Assignment
RuntimeBinding
RuntimeInvocation
基础 Command/Event
幂等、顺序、ACK、错误和版本协商
```

### 可选 Profile

```text
Context Projection Profile
Result Merge Profile
Human Interaction Profile
Effect Execution Profile
Artifact Streaming Profile
Nested Coordination Profile
```

Runtime通过 Descriptor声明能力：

```json
{
  "protocol": "conversation-coordination",
  "coreVersions": ["1.0"],
  "supportedProfiles": [
    "urn:agent-coordination:context-projection:v1",
    "urn:agent-coordination:result-merge:v1",
    "urn:agent-coordination:human-interaction:v1"
  ],
  "features": {
    "streaming": true,
    "durableInvocation": true,
    "sessionResume": true,
    "inputRequired": true,
    "cancellation": true,
    "eventReplay": true,
    "nestedCoordination": false
  },
  "contracts": {
    "acceptedProjectionSchemas": ["context-projection/v1"],
    "producedResultSchemas": ["agent-result/v2"]
  }
}
```

Coordinator在创建 Assignment前做 Capability Negotiation。需要用户审批的 Assignment不能发送给不支持 Human Interaction Profile的 Runtime；需要可靠取消的高成本任务，也不能因为 Adapter有一个空 `cancel()` 方法就宣称兼容。

版本策略建议分三层：

```text
specVersion        Envelope和 Core语义版本
schemaVersion      单个对象 Schema版本
profile URI        可选能力及其版本
```

兼容升级可以新增可选字段；改变状态含义、所有权或默认安全行为需要新的 Major Version。接收方可以忽略未知可选字段，但不能忽略未知 Required Profile和 `mustUnderstand` Extension。

---

## 15. 传输层应该做 Binding，而不是被写死进 Core

同一 Coordination Message可以有多种传输方式。

### In-Process Binding

本地 Agent通过函数或内存队列调用。它仍然使用相同 Message ID、Assignment、Result和 Merge合同，只省略网络序列化。这样本地 Runtime迁到远程时，不需要重写业务语义。

### HTTP + SSE/Webhook Binding

HTTP用于命令与查询，SSE用于在线流式事件，Webhook或消息队列用于长任务可靠通知。规范需要定义状态码与协议 Error的映射，但 HTTP超时不能自动解释为业务失败。

### Message Queue Binding

适合高并发和长任务。Message Key可以使用 RuntimeInvocation ID保持局部顺序，Inbox/Outbox提供至少一次投递。Conversation最终顺序仍由 Conversation Host决定。

### A2A Binding

[A2A Protocol](https://a2a-protocol.org/latest/specification/)已经定义 Agent发现、Message、Task、`contextId`、Artifact、流式状态和 `input-required` 等远程执行语义。没有必要重新发明这些传输对象。

可以定义一份 A2A Coordination Profile映射：

| Coordination Protocol | A2A Binding |
|---|---|
| RuntimeBinding的远端 Session Ref | `contextId` |
| RuntimeInvocation的 Task Ref | `taskId` |
| Assignment | Message中的 Data Part或 Required Extension |
| Context Projection | Data Part、Artifact Ref或 Extension |
| Runtime Progress | Task Status Update |
| Interaction Request | `input-required` + Interaction Profile |
| AgentResult | Artifact/Data Part + Result Profile |
| MergeDecision | 后续 Message、Task或平台回执扩展 |

这里是映射，不是等同：平台 `conversationId` 仍然不能直接等于 A2A `contextId`；A2A Task `completed` 也不等于 Result已经 Merge。

[Microsoft Agent Framework的 A2A Hosting](https://learn.microsoft.com/en-us/agent-framework/hosting/self-hosting/a2a)已经展示了两种 Session Mapping方式：直接使用 A2A Context作为 Framework Session，以及由应用自己选择 Session Key并控制 Task Transition、事件、Artifact和输出转换。这正好说明 Binding层应该由宿主拥有，而不是写死在协议 Core中。

至于浏览器侧，Conversation Host最终产生的 Conversation Event可以再投影成 AG-UI或自定义前端事件；专业 Runtime内部调用工具可以继续使用 MCP。第十篇不再分别介绍它们的全部字段，因为它们不是本文协议要重新定义的部分。

---

## 16. A2A、IBM ACP、ANP 与本文协议分别补哪一层

只与 A2A 比较，会让人误以为业界所有 Agent Protocol 都围绕 `Task + contextId + Artifact` 展开。实际上，IBM Agent Communication Protocol 和 Agent Network Protocol代表了另外两种重要路线：前者从 HTTP Agent Service的 Session与 Run出发，后者从开放 Agent Network的身份、发现和协议协商出发。

把四者放在一起后，可以更准确地判断本文协议究竟是“更完备”，还是只在某个问题域里更深入。

### 16.1 A2A：以远程 Task互操作为中心

[A2A Protocol](https://a2a-protocol.org/latest/specification/)的核心对象是 Agent Card、Message、Task、Part、Artifact和 `contextId`。它解决的是：一个客户端怎样发现远程 Agent，怎样发送输入，怎样观察一个长任务的 working、input-required、auth-required、completed、failed或 canceled状态，以及怎样接收流式 Artifact。

它与本文协议的重合点是：

```text
A2A contextId
  可以映射为 RuntimeBinding中的 runtimeSessionRef

A2A taskId
  可以映射为 RuntimeInvocation中的 runtimeTaskRef

A2A input-required
  可以触发 Human Interaction Profile

A2A Artifact / Data Part
  可以承载 Context Projection或 AgentResult
```

A2A选择把远程 Agent内部 Memory、Tool和 Framework视为不透明实现，这与“AgentSession归 Runtime所有”的原则一致。

但 A2A是远程 Agent服务视角的任务协议，它不会自动知道：

- 这个 Task来自哪条企业 Conversation的哪个 Gap；
- Capacity和 Database两个 Task是否基于相同 Conversation Version；
- 用户中途改变发布范围后，旧 Result的哪些部分仍然有效；
- Task Artifact是证据、建议还是用户已经确认的事实；
- 多个 Runtime结果怎样通过 Reducer提交成一条权威历史；
- `completed` 之后是 Assignment满足、部分满足还是仍需人工决策。

因此，A2A适合作为本文协议的 Remote Binding，但不能单独替代 Conversation Coordination Core和 Result Merge Profile。

### 16.2 IBM Agent Communication Protocol：以 Agent Service、Session和 Run为中心

IBM Research与 BeeAI推动的 [Agent Communication Protocol](https://research.ibm.com/projects/agent-communication-protocol) 采用轻量、HTTP-native的路线，希望不同框架和语言实现的 Agent都能通过统一 REST API被发现和运行。它支持多模态 Message、同步、异步和 SSE Streaming，也支持长任务与 Session连续性。

从其归档的 [OpenAPI 0.2.0规范](https://github.com/i-am-bee/acp/blob/main/docs/spec/openapi.yaml)看，ACP不只有一个 `sendMessage` 接口，而是给出了相当完整的 Agent Service形态：

```text
GET  /agents
  列出可用 Agent

GET  /agents/{name}
  获取 Agent Manifest

POST /runs
  创建一次 Run，可选择 sync、async或 stream

GET  /runs/{run_id}
  查询 Run

POST /runs/{run_id}
  恢复 awaiting Run

POST /runs/{run_id}/cancel
  请求取消

GET  /runs/{run_id}/events
  获取 Run Event

GET  /session/{session_id}
  获取 Session引用及其 History/State URI
```

ACP的 Run状态包括：

```text
created
in-progress
awaiting
cancelling
cancelled
completed
failed
```

其中 `awaiting + await_request + resume` 已经表达了远程 Agent暂停并等待调用方补充输入的控制流；Session对象还可以通过 URI引用分布式 History与 State。这些设计与本文第九篇提出的 Runtime Binding、Runtime Invocation、Inspect、Resume、Cancel和 Event Replay高度相似。

如果为 ACP实现一份 Binding，可以进行如下映射：

| Conversation Coordination Protocol | IBM ACP 0.2 |
|---|---|
| Agent Descriptor | Agent Manifest |
| `runtimeSessionRef` | `session_id` |
| `runtimeInvocationRef` | `run_id` |
| `assignment.start` | `POST /runs` |
| `runtime.input_required` | Run进入 `awaiting`并携带 `await_request` |
| `invocation.resume` | Resume Run与 `await_resume` |
| `invocation.cancel` | Cancel Run |
| Runtime Event | Run Events / SSE Event |
| 原始 Result Payload | Run Output Message |

这说明 Session/Run分离不是本文凭空制造的概念。ACP已经验证：同一个 Agent Session可以承载多次运行，一次运行也需要独立查询、等待、恢复和取消。

但 ACP的边界仍然是“一台 Agent Server怎样管理自己的 Agent和 Run”。其 Session、Run和 Output没有规定平台级 Conversation Version、Assignment验收条件、Branch Read Set和 Merge Decision。Run Output到达后是否成为用户事实，仍由调用方决定。

还必须说明 ACP的当前状态：IBM Research和原仓库均已声明 ACP并入 Linux Foundation下的 A2A；`i-am-bee/acp` 仓库已经归档，原团队提供迁移到 A2A的路径。因此本文把 ACP当作重要的历史设计和实现证据，而不是建议再选择一套已经停止独立演进的基础协议。

ACP留给本文协议的两个直接启发是：

1. Core Binding不能只定义一次 Task提交，还要把 Run查询、等待、恢复、取消与事件回放当成同等重要的能力；
2. `Session` 和 `Run` 的连续性应由 Runtime拥有，平台通过 Binding引用，而不是把远端状态复制回 Conversation。

### 16.3 Agent Network Protocol：以开放 Agentic Web为中心

[Agent Network Protocol](https://github.com/agent-network-protocol/AgentNetworkProtocol)的目标比 A2A、ACP和本文协议都更宽。它不是从某个企业 Conversation或某个 Agent Server出发，而是试图定义 Agent如何在开放网络中建立身份、被发现、描述能力、选择通信接口并安全交换消息。

其公开规范采用分层结构：

```text
DID:WBA
  Web域名与去中心化 Agent身份、认证

Agent Description Protocol
  描述 Agent、Owner、信息资源、Interface和安全配置

Agent Discovery Protocol
  从开放网络发现 Agent Description

Core Binding
  基于 JSON-RPC 2.0的统一 meta/auth/body消息结构

DID-based Messaging
  点对点消息服务与端到端加密通信

Agent Communication Meta-Protocol
  协商 Interface、Profile、Schema、Content Type、安全配置和执行模式
```

[ANP Core Binding](https://agent-network-protocol.com/specs/message/core-binding)要求使用受保护的传输，约束 JSON-RPC Request/Response语义，并使用 `params.meta`、`params.auth`、`params.body` 分隔协议元数据、认证信息和业务内容。它还明确：会改变持久状态或需要幂等确认的控制操作不能使用无需响应的 Notification。

这与本文 Message Envelope、安全 Delegation和“控制命令必须得到分层 ACK”的方向接近，但 ANP解决的是更通用的网络互操作约束。

[ANP Agent Communication Meta-Protocol](https://agent-network-protocol.com/specs/communication.html)更值得注意。它允许两个 Agent根据调用意图、运行时能力和安全要求，动态选择：

```text
使用哪个 Interface
使用哪个 Protocol/Profile
使用哪个输入输出 Schema
使用哪种 Content Type
使用哪个 Security Profile
采用同步、异步还是其他 Execution Mode
```

其推荐过程是：

```text
Agent Discovery
  -> Agent Description
  -> 获取运行时 Capability
  -> anp.negotiate
  -> 选定 Interface / Profile / Security / Schema
  -> 执行具体业务交互
```

这与本文第十四节的 Core + Profile和 Capability Negotiation非常接近。但 ANP Meta-Protocol也明确把“具体业务接口的 Request、Response和 State Machine”列为非目标。换句话说，ANP可以帮助两个陌生 Agent协商“是否支持 Conversation Coordination v1、Result Merge Profile和 Human Interaction Profile”，却不会替这些 Profile定义 Assignment、Branch和 Merge语义。

一种组合方式可以是：

```text
ANP负责：
  开放网络身份
  Agent发现与描述
  安全通信
  Protocol/Profile协商

Conversation Coordination Protocol负责：
  Assignment和 Branch
  Runtime Binding和 Invocation
  Interaction
  AgentResult和 Merge Decision
  企业 Conversation的一致性
```

例如 Database Agent首先通过 ANP Description声明自己支持：

```text
urn:agent-coordination:core:v1
urn:agent-coordination:context-projection:v1
urn:agent-coordination:result-merge:v1
```

Coordinator通过 `anp.get_capabilities` 或 `anp.negotiate` 确认当前版本、Schema和安全 Profile，随后再使用选中的 A2A、ANP JSON-RPC或企业 HTTP Binding发送 `assignment.start`。

这不是要求系统必须同时采用 ANP和 A2A，而是说明二者与本文协议处在不同抽象维度：ANP更擅长回答“开放网络中对方是谁、在哪里、支持什么、怎样安全协商”；本文协议更擅长回答“协商完成后，这次协作怎样围绕同一 Conversation正确运行”。

ANP当前的公开规范以 1.1发布线为主，DID:WBA、Agent Description、Discovery和 Messaging等部分已经发布；本文引用的 Meta-Protocol仍明确标记为 Draft。它适合用来验证本文在身份、Profile和 Binding分层上的方向，但生产选型仍需固定具体规范与 Profile版本，不能只依赖不断变化的 Latest页面。

### 16.4 四套协议不是按“功能数量”从少到多排列

如果只比较字段数量，很容易得出“本文协议比 A2A、ACP、ANP都更完整”的结论。更准确的比较应该按问题域展开：

| 维度 | A2A | IBM ACP 0.2 | ANP | Conversation Coordination Protocol |
|---|---|---|---|---|
| 核心视角 | 远程 Agent Task互操作 | HTTP Agent Service的 Session与 Run | 开放 Agent Network | 一条 Conversation中的多 Runtime协作 |
| Agent发现 | Agent Card | Agent List与 Manifest | Description + Discovery | 默认复用 Registry或外部发现协议 |
| 网络身份 | Security Scheme/宿主认证 | HTTP宿主策略 | DID:WBA与安全 Profile | 企业租户、Delegation、Binding所有权，可绑定外部身份 |
| 协议协商 | Card Capability与 Extension | Manifest与固定 REST合同 | Meta-Protocol动态选择 Interface/Profile/Schema | Core/Profile协商，可借用 ANP或 Registry |
| 长任务 | Task | Run | 由选中的业务 Interface定义 | RuntimeInvocation |
| 私有连续性 | `contextId` | `session_id` + History/State URI | 由具体 Profile/Interface定义 | RuntimeBinding + 不透明 Session Ref |
| 等待与恢复 | input-required/auth-required | awaiting + resume | 由业务 Profile定义 | Interaction + Resume + Conversation Version |
| 结果载体 | Message/Artifact | Run Output/Event | 由 Interface/Profile定义 | Fact Candidate、Proposal、Artifact、Result |
| 用户 Conversation权威版本 | 不定义 | 不定义 | 不定义具体业务 Conversation | Core语义 |
| Branch Read Set | 不定义 | 不定义 | 不定义 | Context Projection Profile |
| 并发结果语义合并 | 不定义 | 不定义 | 不定义 | Result Merge Profile |
| 副作用授权 | 应用实现 | 应用实现 | 可由应用 Profile定义 | Effect Profile |
| 当前定位 | 活跃的远程 Agent互操作标准 | 已归档并并入 A2A的重要历史实现 | 活跃演进的 Agentic Web协议族 | 本文提出的应用级协调协议 |

这张表反映的是互补关系：

- 相比 A2A，本文协议在 Conversation版本、一致性和多结果合并上更深入；
- 相比 ACP，本文协议把 Session/Run进一步放入 Assignment、Branch和 Merge因果链；
- 相比 ANP，本文协议在企业协作状态机上更深入，但在开放网络身份、发现、加密消息和动态协议协商上明显更窄；
- 相比本文协议，A2A拥有更成熟的通用远程 Task生态，ANP拥有更广的开放 Agent Network目标，ACP则留下了可直接参考的 REST Session/Run实现。

因此，本文协议不应该宣称自己是“统一其他协议的超级协议”。更合理的定位是：

> **它是一套面向企业连续 Conversation的一致性与协作 Profile；可以运行在 A2A、ANP Core Binding、HTTP或消息队列之上，也可以使用 ANP完成身份发现与 Profile协商。**

从工程实现看，建议保留三类独立适配层：

```text
Discovery / Trust Adapter
  对接企业 Registry、A2A Agent Card或 ANP Description/DID

Execution Binding Adapter
  对接 A2A Task、历史 ACP Run模型、ANP JSON-RPC或自定义 HTTP

Coordination Semantic Adapter
  统一 Assignment、Projection、Interaction、Result和 Merge
```

这样既不会把企业 Conversation语义绑死到某个远程传输，也不会重复建设 ANP已经覆盖的开放网络身份和协议协商。

---

## 17. app-a：用协议消息走完一次远程协作

用户仍然在一个 Chat中说：

> 继续补全 app-a 发布方案。

Conversation当前是 v21，Ledger发现缺少数据库风险评估。

### 第一步：Coordinator发出 `assignment.start`

```text
messageId        msg-start-db-01
messageType      assignment.start
conversation     conv-app-a @ v21
assignment       asg-database-93
branch           branch-database-01
projection       proj-database-v21-p2
idempotencyKey   asg-database-93:attempt-1
```

Remote Runtime接收后可靠落 Inbox，创建或恢复私有 Session，再返回 `invocation.accepted`。其中远程 `contextId` 和 `taskId` 通过 Binding映射保存。

### 第二步：Runtime发出 `runtime.input_required`

Database Agent需要确认连接池配置是否属于本次范围。Interaction Host校验请求并创建 Pending Interaction，Frontend Session把它投影成原 Chat中的确认卡。

用户回答“不包含”。平台先提交 Conversation v22，再发送 `invocation.resume`。如果 Resume网络超时，使用同一 Interaction Response版本和 Idempotency Key重发，不会让远端消费两次。

### 第三步：Runtime发出 Artifact和 Result

Runtime先发送 `runtime.artifact_updated`，再发送 `runtime.result_produced`。Result进入 Inbox；`RESULT_PRODUCED` ACK只确认候选结果已经可靠接收。

### 第四步：Merge Host在当前 v22上判断

Merge Host发现数据库事实仍然有效，但一个回滚阈值 Proposal与 v22后新增的业务策略冲突，于是生成 `ACCEPT_PARTIAL`。Conversation Host原子提交接受的 Fact与公共消息，Head进入 v23。

### 第五步：把 Merge结果反馈给 Runtime和 Ledger

`result.merge_decided` 告诉 Database Runtime哪些对象被接受；Ledger根据 Follow-up决定请求用户选择回滚阈值，而不是误认为 Database Task `completed` 就代表整个方案完成。

```mermaid
sequenceDiagram
    actor U as 用户 / 原 Chat
    participant H as Conversation + Coordinator
    participant R as Agent Runtime
    participant I as Interaction Host
    participant M as Merge Host

    U->>H: 继续补全发布方案
    H->>R: assignment.start
    R-->>H: invocation.accepted
    R-->>I: runtime.input_required
    I-->>U: 原 Chat展示 Interaction
    U->>H: 不包含连接池配置变更
    H->>H: Conversation v22
    H->>R: invocation.resume
    R-->>H: runtime.artifact_updated
    R-->>M: runtime.result_produced
    M->>H: result.merge_decided / ACCEPT_PARTIAL
    H->>H: Conversation v23
    H-->>U: 展示已合并结论
```

整个过程中，Runtime没有看到完整 Conversation数据库，浏览器没有连接远程 Task，平台也没有读取 Runtime私有 AgentSession。协议传递的是跨所有权边界所需的控制与语义对象。

---

## 18. 错误合同必须告诉接收方“谁应该做什么”

只返回 `500 Internal Error`，调用方不知道该重试、重建 Binding、重新编译 Projection还是找用户。

建议统一 Error Envelope：

```json
{
  "schemaVersion": "protocol-error/v1",
  "errorId": "error-db-session-01",
  "code": "RUNTIME_SESSION_NOT_FOUND",
  "category": "RUNTIME_STATE",
  "message": "The referenced runtime session no longer exists.",
  "retryable": false,
  "owner": "COORDINATOR",
  "recommendedAction": "CREATE_NEW_BINDING_WITH_CURRENT_PROJECTION",
  "correlation": {
    "assignmentId": "asg-database-93",
    "runtimeBindingId": "binding-database-04",
    "runtimeInvocationId": "invocation-database-93-01"
  },
  "details": {
    "runtimeSessionRefHash": "sha256:82f1...773a"
  }
}
```

核心错误至少包括：

| Error Code | 含义 | 典型处理 |
|---|---|---|
| `CONTRACT_VERSION_UNSUPPORTED` | Runtime不支持请求合同 | 重新协商或选择其他 Runtime |
| `REQUIRED_PROFILE_UNSUPPORTED` | 缺少必要 Profile | 不得降级忽略 |
| `RUNTIME_SESSION_NOT_FOUND` | 私有 Session已清理 | 新建 Binding或人工核对副作用 |
| `REMOTE_STATE_UNKNOWN` | 不确定 Task是否创建/完成 | Inspect/Collect，避免盲目重试 |
| `CONTEXT_PROJECTION_EXPIRED` | Projection或 Grant过期 | 基于当前 Conversation重建 |
| `INTERACTION_EXPIRED` | 用户回答已失效 | 创建新 Interaction或取消任务 |
| `UNAUTHORIZED_DELEGATION` | 委派身份或 Scope不合法 | 拒绝并审计，不自动重试 |
| `RESULT_SCHEMA_INVALID` | Result不符合合同 | 隔离结果，不能进入 Merge |
| `CANCEL_NOT_CONFIRMED` | 只收到取消请求，未确认停止 | 保持取消中并继续 Inspect |

`retryable=true` 也不意味着调用方可以无限重试。Protocol Error要与 Assignment Deadline、预算和熔断策略共同决定下一步。

---

## 19. Conformance Test Kit才是协议真正落地的标志

只发布 Markdown和 JSON Schema，很难保证不同团队对状态理解一致。协议仓库应该同时提供可执行的兼容测试。

### Schema Conformance

验证必填字段、枚举、格式、扩展和版本协商。但通过 Schema只说明“长得对”，不说明行为对。

### State Transition Conformance

验证：

```text
未 Accepted的 Invocation不能直接 Resume
Completed之后不能重新变回 Running
Cancel Requested不能伪装成 Cancelled
过期 Interaction Response不能被 Runtime消费
Result Produced不能直接生成 Conversation Message
```

### Delivery Conformance

测试重复、乱序、丢包和恢复：

| 测试 | 预期行为 |
|---|---|
| 相同 START发送两次 | 只有一个逻辑 Invocation |
| `sequence=8` 重复投递 | 消费一次，ACK可重复返回 |
| 先收到 `sequence=9` | 检测缺口并重放或 Inspect |
| 流断开后重新 Collect | 返回同一个不可变 Result |
| Result ACK丢失 | Runtime重发不会重复 Merge |
| Cancel和 Result并发到达 | 结果资格由 Assignment/Merge状态决定 |

### Security Conformance

验证跨租户 ID重放、过期 Token、错误 Audience、越权 Artifact Grant、伪造 Approval、未知 Required Extension和日志脱敏。

### Semantic Golden Cases

提供 app-a一类可复现 Case：用户在 Agent运行期间修改 Scope，Runtime返回旧范围 Result。合格实现必须部分接受或拒绝陈旧项，不能因为网络到达顺序覆盖用户 Decision。

最终交付物应该包括：

```text
规范文档与规范性术语
JSON Schema / Protobuf定义
状态迁移表
OpenAPI / AsyncAPI或 A2A Profile
Reference Adapter
Conformance Test Kit
Golden Trace与失败注入用例
版本兼容矩阵
```

没有 Contract Test的“统一协议”，最终往往仍然依赖每次接入人工联调。

---

## 20. 怎样从内部合同逐步演进成协议

不建议一开始就宣布一个全新行业标准。更稳妥的路径分四步。

### 第一步：先统一内部 Canonical Model

让 Local Agent、A2A Agent、LangGraph Agent都转换为同一 Assignment、RuntimeEvent、AgentResult和 MergeDecision。验证这套模型能否支撑真实 app-a链路。

### 第二步：冻结 Core并建立 Test Kit

先冻结身份、所有权、幂等、状态和错误语义。Context、HITL和 Effect以 Profile迭代，避免 Core无限膨胀。

### 第三步：提供多种 Binding

至少实现 In-Process和一个 Remote Binding。若组织已经使用 A2A，优先提供 A2A Profile，不重新发明 Agent Card、Task和 Streaming。

### 第四步：让第二个团队独立实现

协议是否真正成立，要看另一个团队能否只根据规范和 Test Kit完成 Runtime接入，而不是把第一个实现的源码复制过去。第二个独立实现暴露的歧义，比内部评审更有价值。

在这个过程中要避免两个极端：

```text
过早标准化
  字段很多，真实行为没有验证，后续兼容包袱沉重

永远内部化
  每个 Adapter继续拥有私有语义，Runtime无法替换和独立演进
```

先从已被前几篇真实问题“逼出来”的对象开始，协议会比从空白架构图设计更可靠。

---

## 21. 结语：这是一套协作控制协议，不是 Agent聊天格式

回顾前几篇的演进：

```text
AgentSession解决单 Agent怎样继续
Conversation Context解决多个 Agent共享什么
Context Projection解决一次委派带走什么
Branch与 Merge解决并发结果怎样写回
Runtime Binding解决不同 Runtime谁拥有 Session
Conversation Coordination Protocol把这些边界变成可互操作合同
```

这套协议的中心不是 Agent发了多少条消息，而是一条用户 Conversation如何在多个独立 Runtime参与后仍然保持一致、连续和可恢复。

它比普通 Agent通信多定义了四类关键语义：

- **任务来源。** Assignment来自哪条 Conversation、哪个版本和哪项未满足目标；
- **状态所有权。** Conversation、AgentSession、Interaction和 Task分别由谁保存；
- **结果资格。** AgentRun完成后，哪些候选内容可以成为共享事实；
- **用户连续性。** 远程 Agent请求输入、发生故障或切换 Runtime时，用户仍然停留在原 Chat。

传输层可以复用 A2A、HTTP或消息队列；开放网络身份、发现和 Profile协商可以借鉴或复用 ANP；IBM ACP留下的 Session/Run模型可以作为 Runtime Binding实现参考；前端可以使用 AG-UI，工具可以使用 MCP。真正需要统一的是这些实现背后的 Conversation协调语义。

到这里，后端已经能够解释多个 Agent正在做什么、怎样恢复、结果怎样合并。下一篇将转向用户看见的那一层：同一个 Chat页面如何把主回答、专业 Agent活动、并发进度、Artifact、Handoff和 Pending Interaction组织成一条不混乱、可重放的前端时间线。

---

## 参考资料

- [A2A Protocol Specification](https://a2a-protocol.org/latest/specification/)
- [A2A Protocol Definitions](https://a2a-protocol.org/latest/definitions/)
- [A2A Protocol：What’s New in v1.0](https://a2a-protocol.org/latest/whats-new-v1/)
- [Microsoft Agent Framework：A2A Integration](https://learn.microsoft.com/en-us/agent-framework/integrations/a2a)
- [Microsoft Agent Framework：Self-host A2A agents](https://learn.microsoft.com/en-us/agent-framework/hosting/self-hosting/a2a)
- [Microsoft Agent Framework：Agent-to-Agent](https://learn.microsoft.com/en-us/agent-framework/journey/agent-to-agent)
- [LangGraph：Use threads](https://docs.langchain.com/langsmith/use-threads)
- [LangGraph：RemoteGraph](https://docs.langchain.com/langsmith/use-remote-graph)
- [IBM Research：Agent Communication Protocol](https://research.ibm.com/projects/agent-communication-protocol)
- [IBM/BeeAI ACP：Archived Repository](https://github.com/i-am-bee/acp)
- [IBM/BeeAI ACP：OpenAPI 0.2.0](https://github.com/i-am-bee/acp/blob/main/docs/spec/openapi.yaml)
- [Agent Network Protocol：Specification Index](https://github.com/agent-network-protocol/AgentNetworkProtocol#protocol-specification-index)
- [Agent Network Protocol：Core Binding](https://agent-network-protocol.com/specs/message/core-binding)
- [Agent Network Protocol：Agent Communication Meta-Protocol](https://agent-network-protocol.com/specs/communication.html)
- [Agent Network Protocol：GitHub Repository](https://github.com/agent-network-protocol/AgentNetworkProtocol)
