---
title: "AI Native Agent 工程化实战——（9）：Runtime Binding——不同 Agent Runtime 如何参与同一场对话"
status: Draft
date: 2026-08-15
audience:
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - 后端研发
  - 基础设施研发
description: "从一个 Conversation 同时调用本地 Agent Framework、远程 LangGraph 和 A2A 专业 Agent 的场景出发，解释 Conversation、Assignment、Runtime Session 与 Remote Task 的所有权，设计 Runtime Binding、统一 Executor 合同、远程 Interrupt/Resume、嵌套编排及版本升级边界。"
---

# AI Native Agent 工程化实战——（9）：Runtime Binding——不同 Agent Runtime 如何参与同一场对话

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第九篇。上一篇通过 Branch Context、AgentResult 和 Merge Executor 解决多个 Agent 并发写回同一 Conversation 的问题；本文继续把 Agent 边界向外推：如果 Release Agent、Capacity Agent 和 Database Agent 分别运行在不同产品、语言和团队维护的 Runtime 中，外层怎样在不接管它们私有 AgentSession 的前提下，让它们继续参与同一条用户对话？

还是 app-a 的发布场景。随着平台能力增加，专业 Agent 不再都由一个团队、一个进程或一个框架维护：

```text
Release Agent
  运行在平台统一的 Microsoft Agent Framework Runtime

Capacity Agent
  运行在容量团队自己的 LangGraph Agent Server

Database Agent
  由数据库团队提供，通过 A2A 暴露为远程 Agent

Alarm Agent
  仍是平台进程中的本地 Agent
```

用户对此不应该有感知。他仍然在原 Chat 中说：

> 今晚要发布 app-a，继续帮我把方案补完整。

Ledger 发现当前 Conversation 缺少数据库风险评估，于是动态指派 Database Agent。远程 Agent 调查一半后又需要确认“本次是否包含连接池配置变更”，用户在原 Chat 回答“不包含”；几分钟后数据库结果回到平台，与容量、告警结论一起合并为最终发布方案。

如果只把 Database Agent 当成一个 HTTP 接口，这条链路很快会遇到问题：

```text
第一次请求超时，但远程任务其实已经创建，重试会不会重复执行？
远程返回 contextId 和 taskId，平台分别保存在哪里？
用户补充信息时，怎样确定应该恢复哪个远程任务？
远程 Runtime 重启后，谁负责恢复它的 Checkpoint？
数据库 Agent 内部又调用了三个子 Agent，外层需要保存它们的 Session 吗？
远程 Agent升级后，旧 Session 能不能由新版本继续？
远程结果完成，是否可以直接追加到用户 Chat？
```

这些问题说明，跨 Runtime 协作不只是“统一请求和响应 Schema”，而是一次分布式 Session 所有权设计。

本文的核心结论是：

> **Conversation 归平台所有，AgentSession 归对应 Runtime 所有；外层通过 Runtime Binding 保存关联关系，而不是复制、解析或接管 Runtime 的私有 Session。**

---

## 1. 接入不同 Runtime，首先要解决的不是协议，而是所有权

单 Runtime 系统中，Conversation、Workflow Checkpoint 和 AgentSession 可能由同一个框架一起保存。开发者调用一次 Handoff，框架已经知道目标 Agent、历史状态和下一步执行位置。只要所有 Agent 同进程、同版本、同发布周期，这种方式很高效。

当专业 Agent 来自不同团队后，隐含假设不再成立：

- LangGraph 的 Thread 和 Checkpoint 只能由它自己的 Graph State 正确解释；
- Agent Framework 的 Session 可能包含 Provider Response、Context Provider State 和 Workflow Checkpoint；
- 自研 Java Runtime 可能把 AgentSession 拆到关系库和任务队列；
- 一个通过 A2A 暴露的 Agent 甚至不公开自己使用了什么框架；
- 不同团队拥有不同的发布窗口、数据权限、保留周期和故障恢复方式。

外层平台如果要求所有远程 Runtime 把完整 Session 交出来，就会造成三种耦合。

**Schema 耦合。** 平台必须理解每个 Runtime 的消息、Tool Call、Checkpoint 和 Provider State，任何框架升级都可能破坏外层恢复。

**生命周期耦合。** 平台以为删除了 Session，远程 Task 可能仍在运行；远程团队清理了 Context，平台却仍把它标记为可恢复。

**权限耦合。** 专业 Runtime 的私有 Tool Result、Developer Message 和凭据可能被复制进一个更大范围的共享数据库。

相反，如果平台什么都不保存，只做一次无状态 HTTP 调用，又无法支撑多轮补充、长任务查询、取消、重试和断点恢复。

合理的边界不是“保存全部”或“什么都不保存”，而是：

```text
平台保存：
  这次执行属于哪条 Conversation、哪个 Assignment 和哪个 Branch
  调用了哪个 Agent、Runtime 和版本
  远端给出的不透明 Session/Task 引用
  平台已经送达、接收和合并到什么位置

Runtime 保存：
  Developer Message、模型历史和 Provider State
  Tool Call / Tool Result 配对
  内部 Workflow、Group Chat 和子 Agent 状态
  Checkpoint、重试位置和 Runtime 私有记忆
```

这与微服务调用保存一个订单号不同。远程 Agent 是一个有状态、可能暂停、可能请求用户输入、可能持续数小时的执行系统。平台保存的不是它的内部状态，而是跨边界继续协作所需的最小控制面。

---

## 2. 四类 ID 分别回答四个问题

跨 Runtime 最常见的错误，是把所有“会话编号”都命名为 `sessionId`，然后在不同系统间直接透传。实际上至少存在四类身份：

| 身份 | 回答的问题 | 权威所有者 |
|---|---|---|
| `conversationId` | 这是用户哪一条连续对话？ | Backend Conversation Context |
| `assignmentId` / `branchId` | 这次专业工作要完成什么，基于哪个版本？ | 外层 Coordinator / Ledger |
| `runtimeSessionRef` | 目标 Runtime 应该恢复哪份私有 AgentSession？ | 目标 Runtime，外层只保存引用 |
| `runtimeTaskRef` / `runtimeRunRef` | 这次运行或长任务执行到哪里？ | 目标 Runtime，外层跟踪调用 |

`conversationId` 的生命周期通常最长。用户可以隔天回到同一 Chat，平台仍然保留目标、决定、公开事实和 Artifact。

`assignmentId` 表示一次有明确验收条件的委派。Ledger 可能因为输入失效而重建 Assignment，也可能并发创建多个 Assignment；它们仍属于同一 Conversation。

`runtimeSessionRef` 用于私有上下文连续性。同一个 Capacity Agent 再次接管同一 Conversation 时，平台可以根据策略恢复原 AgentSession，也可以冷启动新 Session；无论哪种方式，都不能仅靠 `conversationId` 猜测。

`runtimeTaskRef` 表示某次执行。一个 Runtime Session 中可以先后运行多个 Task/Run，一次 Task 也可能经历工作中、等待输入、恢复和完成。

可以把它们的关系画成：

```text
Conversation conv-app-a
├── Assignment asg-capacity-81
│   ├── Branch branch-capacity-01
│   ├── Runtime Binding binding-capacity-03
│   │   └── Runtime Session Ref langgraph-thread-781
│   └── Runtime Invocation invocation-capacity-81-01
│       └── Runtime Run Ref langgraph-run-992
├── Assignment asg-database-93
│   ├── Branch branch-database-01
│   ├── Runtime Binding binding-database-04
│   │   └── Runtime Session Ref a2a-context-426
│   └── Runtime Invocation invocation-database-93-01
│       └── Runtime Task Ref a2a-task-842
└── Assignment asg-alarm-94
    └── Local AgentRun run-alarm-337
```

这里故意没有写：

```text
conversationId = A2A contextId = LangGraph thread_id = Agent Framework sessionId
```

这些 ID 可以建立映射，却不应该天然相等。

例如同一 Conversation 可能同时绑定三个专业 Runtime；同一远程 Runtime 也可能因为 Agent 版本升级而产生新 Session。远端还可能采用自己的过期和清理策略。把平台 `conversationId` 直接作为远端 Session 主键，不仅暴露内部身份，还会把租户隔离和生命周期绑死在远端实现上。

A2A 规范也把 `contextId` 定义为服务端可以生成、客户端应视为不透明的上下文关联标识；它可以关联多个 Task 和 Message，却不是调用方全局 Conversation 的权威定义。外层要做的是保存映射，并在每次使用时校验租户、Agent 和 Binding 所有权。

---

## 3. Runtime Binding：平台与私有 AgentSession 之间的关联合同

Runtime Binding 记录“这条 Conversation 中的这个 Agent，当前绑定到哪个 Runtime Session”。它不是 Session 内容本身。

```json
{
  "runtimeBindingId": "binding-database-04",
  "tenantId": "tenant-release-platform",
  "conversationId": "conv-app-a-20260815",
  "agent": {
    "agentId": "database-risk-agent",
    "agentVersion": "4.2.0",
    "capability": "database-release-risk"
  },
  "runtime": {
    "runtimeId": "database-agent-platform",
    "runtimeType": "REMOTE_A2A",
    "runtimeVersion": "2026.08.3",
    "endpointRef": "agent-registry://database-risk-agent/prod",
    "protocol": "A2A",
    "protocolVersion": "v1"
  },
  "session": {
    "ownership": "REMOTE_RUNTIME",
    "runtimeSessionRef": "a2a-context-426",
    "refEncoding": "OPAQUE",
    "createdByInvocationId": "invocation-database-93-01",
    "lastUsedAt": "2026-08-15T19:31:08.512+08:00",
    "expiresAt": "2026-08-22T19:31:08.512+08:00"
  },
  "compatibility": {
    "agentVersionPolicy": "PINNED",
    "runtimeVersionPolicy": "COMPATIBLE_PATCH",
    "projectionContractVersion": "context-projection-v3",
    "resultContractVersion": "agent-result-v2"
  },
  "security": {
    "credentialRef": "secret-ref://runtime/database-agent-prod",
    "delegationPolicyId": "delegation-db-risk-v5",
    "dataPolicyId": "projection-policy-db-v4"
  },
  "status": "ACTIVE",
  "createdAt": "2026-08-15T19:30:02.184+08:00",
  "updatedAt": "2026-08-15T19:31:08.512+08:00"
}
```

这份记录有几个容易被忽略的约束。

**远程引用必须是不透明值。** 外层可以把 `runtimeSessionRef` 交还给对应 Adapter，却不能解析其中字段、拼接新值或假设它永不过期。真正的远端 ID 可以加密保存，日志只记录哈希或内部代理 ID。

**绑定必须固定 Agent 身份和兼容策略。** `database-risk-agent@4.2.0` 的 Session 未必能由 `5.0.0` 恢复。升级不能只改 Registry 的最新指针，必须明确旧 Binding 继续固定版本、经过迁移，还是放弃私有 Session 后冷启动。

**凭据只保存引用。** Runtime Binding 记录使用哪条身份委派策略，不复制 Token 和 Cookie。实际凭据由调用时的安全组件根据租户、用户和目标 Runtime换取。

**Binding 的状态不等于 AgentRun 状态。** `ACTIVE` 只表示映射仍可使用；某次 Invocation 可能正在工作、等待输入或已经失败。一个 Binding 可以服务同一 Agent在这条 Conversation 中的多次 Assignment。

为了区分长期 Session 映射和单次执行，还需要 Runtime Invocation：

```json
{
  "runtimeInvocationId": "invocation-database-93-01",
  "runtimeBindingId": "binding-database-04",
  "conversationId": "conv-app-a-20260815",
  "assignmentId": "asg-database-93",
  "branchId": "branch-database-01",
  "attempt": 1,
  "idempotencyKey": "asg-database-93:attempt-1",
  "runtimeRefs": {
    "runtimeTaskRef": "a2a-task-842",
    "runtimeRunRef": null,
    "continuationRef": null
  },
  "delivery": {
    "lastOutboundCommandSeq": 1,
    "lastInboundEventSeq": 7,
    "lastAcknowledgedEventSeq": 7
  },
  "basedOn": {
    "conversationVersion": 21,
    "projectionId": "proj-database-v21-p2"
  },
  "status": "WAITING_INPUT",
  "waitingReason": "RUNTIME_INPUT_REQUIRED",
  "startedAt": "2026-08-15T19:30:02.184+08:00",
  "updatedAt": "2026-08-15T19:31:08.512+08:00"
}
```

这样，同一 Session 上的第二次增量调查会创建新的 Invocation，但不必创建新的 Binding。反过来，如果旧 Session 不兼容，可以创建新 Binding，同时保留旧 Binding 供审计和迟到结果匹配。

---

## 4. Local、Remote 与 Composite 的差别应该留在 Executor Adapter 内部

Ledger 的职责是判断当前 Gap 需要什么能力，不应该知道某个 Agent 的 Python 类名、A2A URL 或 LangGraph Thread API。否则动态编排很快会变成框架判断：

```text
if agent == capacity:
    call_langgraph(...)
elif agent == database:
    call_a2a(...)
elif agent == alarm:
    call_agent_framework(...)
```

更稳定的做法是让 Registry 返回 Agent Descriptor，由 Executor Adapter 屏蔽运行位置：

```json
{
  "agentId": "database-risk-agent",
  "agentVersion": "4.2.0",
  "capabilities": [
    "database-release-risk",
    "database-capacity-check"
  ],
  "executor": {
    "kind": "REMOTE",
    "adapter": "A2A",
    "endpointRef": "agent-registry://database-risk-agent/prod"
  },
  "contracts": {
    "acceptedProjectionVersions": ["context-projection-v3"],
    "producedResultVersions": ["agent-result-v2"]
  },
  "runtimeFeatures": {
    "streaming": true,
    "inputRequired": true,
    "cancellation": true,
    "durableTask": true,
    "sessionResume": true
  },
  "policy": {
    "allowedDataClasses": ["INTERNAL", "CONFIDENTIAL_DB_METADATA"],
    "requiredDelegationScopes": ["database:read-risk-evidence"]
  }
}
```

平台内部可以有三类 Executor。

### Local Executor

Agent 与外层运行在同一 Runtime 或同一受控进程。Adapter 可以直接调用 Agent Framework Agent、Workflow 或自研 Harness，但仍然要产生 Runtime Binding 和 Invocation 身份，避免本地路径绕过幂等、权限、Result Contract 和 Merge Executor。

“本地”只代表调用优化，不代表可以共享整个 Conversation 可变对象。Agent 仍然接收 Context Projection，仍然返回 AgentResult。

### Remote Executor

Agent 由独立服务托管。Adapter 负责协议转换、认证、Task 创建、流式事件、续接、取消和结果归一化。远端可以使用 A2A、LangGraph Agent Server API 或企业自定义协议；上层不应被协议差异污染。

### Composite Executor

一个能力在外层看起来是单个 Executor，内部却可能是完整 Multi-Agent Runtime。例如 Database Agent内部可以使用 Magentic-One 风格 Group Chat、Supervisor、Handoff Tool 或固定 Workflow。它对外只承诺一个 Assignment 的执行合同。

Composite 不一定是远程的。本地 Runtime也可以托管复杂 Group Chat；远程 A2A Agent也可能内部只是一次模型调用。`Local/Remote` 描述部署和所有权边界，`Single/Composite` 描述内部执行结构，两者是两个维度。

```text
                   Single Agent       Composite Runtime
Local              本地 Alarm Agent   本地 Group Chat
Remote             远程专业 Agent     远程多 Agent 服务
```

这层抽象带来的关键效果是：Ledger 动态选择的是能力和执行合同，不是框架。Agent从 Local 迁到 Remote，或从 Agent Framework迁到 LangGraph，只要合同兼容，Conversation 和前端历史都不需要迁移。

---

## 5. 统一 Executor 合同：统一控制面，不统一内部运行方式

外层对所有 Executor 至少需要五类命令：

```text
start      启动一个 Assignment
resume     为等待中的 Invocation 补充输入或授权
inspect    查询当前状态或在断线后恢复游标
cancel     请求取消尚未完成的工作
collect    获取已经完成但尚未可靠交付的结果
```

启动命令不能只传一段 Prompt。它需要明确身份、版本和成功条件：

```json
{
  "commandId": "cmd-start-db-93-01",
  "commandType": "START",
  "idempotencyKey": "asg-database-93:attempt-1",
  "conversationRef": {
    "conversationId": "conv-app-a-20260815",
    "conversationVersion": 21
  },
  "assignment": {
    "assignmentId": "asg-database-93",
    "branchId": "branch-database-01",
    "objective": "评估 app-a 本次发布的数据库风险",
    "acceptanceCriteria": [
      "确认 SQL 与表结构变更",
      "确认连接池和数据库容量影响",
      "给出可验证的回滚约束"
    ],
    "deadline": "2026-08-15T20:00:00+08:00"
  },
  "contextProjection": {
    "projectionId": "proj-database-v21-p2",
    "manifestRef": "projection://conv-app-a/proj-database-v21-p2"
  },
  "replyContract": {
    "resultSchema": "agent-result-v2",
    "eventSchema": "runtime-event-v2"
  }
}
```

Executor Adapter 把它转换成目标 Runtime 能理解的输入。A2A Adapter 可能生成 Message/Task，LangGraph Adapter 可能创建或恢复 Thread 并启动 Run，本地 Agent Framework Adapter 可能创建 Session 后调用 Agent。转换方式不同，平台语义相同。

反向事件也要归一化：

```text
RuntimeAccepted        远端确认命令，并返回 Session/Task 引用
RuntimeProgressed      有可审计的进度变化，但不代表公共事实
RuntimeInputRequired   需要用户或系统补充输入
RuntimeArtifactUpdated 产生 Artifact 或分块更新
RuntimeResultProduced  产生可交给 Merge Executor 的 AgentResult
RuntimeFailed          本次 Invocation 失败
RuntimeCancelled       Runtime 确认停止
```

这些事件不是直接显示给用户的聊天消息。`RuntimeProgressed` 需要经过展示策略才能变成“正在检查数据库连接池”；`RuntimeResultProduced` 必须经过第八篇的 Merge Executor，才能成为 Conversation Fact 和公共消息；远端声明 `completed` 只代表它的 Task 完成，不代表整条用户需求已经完成。

统一合同还需要能力协商。若远端不支持可靠取消，平台不能把 `cancel` 返回 200 就当成已经停止；若远端不支持恢复，用户补充输入后可能只能创建新 Assignment；若远端只返回文本，平台需要把它限制为 Evidence Artifact 或低可信候选，不能伪装成完整的结构化 Result。

所以“协议接通”只是第一步。Registry 必须把 Runtime 真实支持的能力暴露给调度策略，而不是让 Adapter 用空实现假装支持。

---

## 6. 统一 Runtime、严格分离与混合模式，差异最终体现在哪里

大型组织通常会在两个方向之间拉扯：平台希望统一 Agent Runtime，业务团队希望保留自己的框架和发布节奏。这不是单纯的技术偏好，而是所有权和故障边界选择。

### 统一 Runtime 基建

所有 Agent 使用同一套 Agent Framework、Checkpoint、Session Store、Workflow 和发布基建。原生 Handoff、Concurrent Workflow 和可观测性最容易复用。

它适合：

- Agent 由同一平台团队维护；
- 数据权限与发布流程接近；
- 希望快速复用统一工具、Memory 和评测；
- 可以接受框架升级由中央统一推动。

代价是专业团队必须适配统一语言和框架，Runtime 故障与升级影响面更大。一个复杂专业 Agent若需要特殊依赖或独立算力，也可能难以嵌入。

### 严格分离 Runtime

每个团队拥有自己的 Agent Runtime、AgentSession、Checkpoint、工具和发布周期，外层只通过标准合同委派。

它适合：

- Agent 跨组织、跨语言或跨网络边界；
- 专业领域已有成熟运行系统；
- 数据不能离开专业域；
- 需要独立扩缩容、灰度和故障隔离。

代价是外层必须建设 Registry、Runtime Binding、协议 Adapter、远程恢复、兼容测试和更完整的身份委派。框架原生 Handoff 不能跨边界自动保存全部状态。

### 混合模式

通用 Agent、简单 Workflow 和平台自有能力运行在统一 Runtime；数据库、容量、代码分析等独立专业 Agent作为 Remote Executor 接入。

这通常更贴近现实。它允许平台保留高频路径的开发效率，同时让具有独立数据和运行要求的团队自治。但混合模式不能靠两套临时代码长期维持，Local 和 Remote 必须经过相同 Assignment、Projection、Result 和 Merge Contract，否则本地 Agent 会逐渐获得绕过权限和一致性的“特权路径”。

给架构决策者看的真正问题不是“要不要微服务化 Agent”，而是：

| 决策问题 | 倾向统一 Runtime | 倾向分离 Runtime |
|---|---|---|
| 是否需要共享 Runtime 内部 Workflow 和 Checkpoint | 是 | 否，只共享结果合同 |
| Agent 是否同一团队维护 | 是 | 否 |
| 是否要求独立发布和故障隔离 | 较弱 | 强 |
| 是否存在 Java、Python、.NET 等异构栈 | 少 | 多 |
| 专业数据能否进入平台 Runtime | 可以 | 不能或不应 |
| 框架升级能否统一安排 | 可以 | 各自独立 |
| 调用是否跨信任域 | 否 | 是 |

即使选择统一 Runtime，也建议保留 Runtime Binding 和标准 Result Contract。这样未来拆出专业 Agent时，不必迁移用户 Conversation；反过来，严格分离也不代表所有 Agent都必须远程化，小能力可以继续使用 Local Executor。

---

## 7. 跨 Runtime 的动态指派仍然由 Ledger 决定

引入 Remote Executor 后，不能退回到“预先配置好一条跨服务调用链”。第五篇定义的动态编排仍然有效：当前 Agent可以通过 `handoff_to_database_agent` 提出委派，未主动 Handoff 时，Ledger也可以根据 Gap 和进展决定下一步。

不同的是，候选 Agent选择需要多考虑一层 Runtime 条件：

```text
能力是否匹配
目标 Agent/Runtime 是否健康
是否支持所需的长任务、输入请求和取消
当前用户是否有权委派给该信任域
Projection 中的数据等级是否允许跨边界
当前 Agent 版本能否接收所需 Contract
是否已有可复用且仍兼容的 Runtime Binding
成本、延迟与剩余时间预算是否允许
```

一个动态决策可以保存为：

```json
{
  "decisionId": "ledger-decision-118",
  "conversationId": "conv-app-a-20260815",
  "basedOnConversationVersion": 21,
  "action": "ASSIGN_NEXT",
  "requiredCapability": "database-release-risk",
  "selectedAgent": {
    "agentId": "database-risk-agent",
    "agentVersion": "4.2.0",
    "executorKind": "REMOTE",
    "runtimeId": "database-agent-platform"
  },
  "bindingDecision": {
    "action": "CREATE_NEW_BINDING",
    "reason": "NO_COMPATIBLE_BINDING_FOR_AGENT_VERSION"
  },
  "alternatives": [
    {
      "agentId": "general-release-agent",
      "rejectedReason": "INSUFFICIENT_DATABASE_EVIDENCE_ACCESS"
    }
  ],
  "policyVersion": "agent-selection-policy-v9"
}
```

如果远程 Runtime 不健康，Ledger可以选择备用 Agent、等待恢复、降级为只读检查或请求人工处理，但不能静默把专业任务交给一个没有数据权限的通用 Agent。

Handoff Tool 也只是建议，不应携带任意 Endpoint 和凭据。源 Agent提交目标 Capability、原因、已有 Evidence 和成功条件；Registry与 Policy 决定真正调用哪个 Runtime。这避免 Prompt Injection 把平台诱导到未注册地址，也允许专业 Agent迁移时保持 Handoff 语义不变。

---

## 8. 远程 `input-required` 怎样回到用户原来的 Chat

远程 Agent需要用户补充信息，是检验跨 Runtime 设计是否完整的最好场景。

Database Agent调查到一半，无法判断一次配置 Diff 是否属于本次发布，于是远端 Task进入等待输入，并返回：

```json
{
  "eventId": "runtime-event-db-008",
  "runtimeInvocationId": "invocation-database-93-01",
  "sequence": 8,
  "type": "RUNTIME_INPUT_REQUIRED",
  "runtimeState": "input-required",
  "request": {
    "requestId": "remote-input-db-config-01",
    "prompt": "本次发布是否包含数据库连接池配置变更？",
    "responseSchema": {
      "type": "object",
      "properties": {
        "includesPoolConfigChange": {
          "type": "boolean"
        }
      },
      "required": ["includesPoolConfigChange"]
    }
  }
}
```

平台不能把这段远程 JSON 直接塞进 Chat，也不能让浏览器直接连接 Database Runtime。它要把远端请求转换成平台拥有的 Interaction：

```json
{
  "interactionId": "interaction-db-config-01",
  "conversationId": "conv-app-a-20260815",
  "conversationVersion": 21,
  "assignmentId": "asg-database-93",
  "runtimeInvocationId": "invocation-database-93-01",
  "sourceRequestRef": "remote-input-db-config-01",
  "kind": "CLARIFICATION",
  "title": "确认数据库变更范围",
  "question": "本次发布是否包含数据库连接池配置变更？",
  "responseSchema": {
    "type": "object",
    "properties": {
      "includesPoolConfigChange": {
        "type": "boolean"
      }
    },
    "required": ["includesPoolConfigChange"]
  },
  "status": "PENDING",
  "expiresAt": "2026-08-15T20:00:00+08:00"
}
```

用户在原 Chat 中回答“不包含”。平台先校验：回答者是否属于当前 Conversation、Interaction 是否仍未过期、用户是否有权回答、期间发布目标是否已经变化。验证通过后，产生 Conversation Event，并向对应 Runtime Invocation 发送 Resume Command：

```json
{
  "commandId": "cmd-resume-db-93-01",
  "commandType": "RESUME",
  "idempotencyKey": "interaction-db-config-01:accepted:v1",
  "runtimeBindingId": "binding-database-04",
  "runtimeInvocationId": "invocation-database-93-01",
  "runtimeRefs": {
    "runtimeSessionRef": "a2a-context-426",
    "runtimeTaskRef": "a2a-task-842"
  },
  "interactionResponse": {
    "interactionId": "interaction-db-config-01",
    "response": {
      "includesPoolConfigChange": false
    },
    "answeredBy": "user-318",
    "answeredAt": "2026-08-15T19:33:25.033+08:00"
  }
}
```

Adapter 再把 Resume Command 转成目标协议的续接消息。A2A 场景可以使用原来的 `contextId` 和 `taskId`；LangGraph场景可能恢复对应 Thread/Run 或 Interrupt；Agent Framework本地路径则恢复自己的 Session/Workflow。外层只依赖统一语义，不假设三者内部状态机完全相同。

这里有三个重要边界：

1. 远程 `input-required` 是 Runtime Task 状态，平台 Interaction 是用户交互对象，两者通过引用映射但不是同一个对象；
2. 用户回答首先进入权威 Conversation，再通过 Outbox可靠地送往远端，不能只存在远程 Session；
3. 远程恢复成功不代表这份回答永远有效，最终 AgentResult仍要基于 Branch和当前 Head合并。

---

## 9. app-a：一次跨 Runtime 接力的完整时间线

把前面的对象放回一个真实流程中，用户只经历一条 Chat，后台却跨越三个状态系统。

```mermaid
sequenceDiagram
    actor U as 用户 / 原 Chat
    participant C as Conversation + Ledger
    participant E as Remote Executor Adapter
    participant D as Database Runtime
    participant M as Merge Executor

    U->>C: 继续补全 app-a 发布方案
    C->>C: v21：识别数据库风险 Gap
    C->>E: START Assignment + Projection
    E->>D: 创建/恢复远程 Session，启动 Task
    D-->>E: Accepted(contextRef, taskRef)
    E-->>C: 保存 Binding 与 Invocation
    D-->>E: input-required
    E-->>C: RuntimeInputRequired
    C-->>U: 原 Chat 展示“是否包含连接池配置变更？”
    U->>C: 不包含
    C->>C: v22：记录用户回答
    C->>E: RESUME + InteractionResponse
    E->>D: 使用原 Session/Task 继续
    D-->>E: Artifact + Result
    E-->>C: RuntimeResultProduced
    C->>M: AgentResult + Branch + 当前 Head
    M->>M: Read Set、权限、领域 Reducer
    M-->>C: v23：接受数据库风险 Fact/Proposal
    C-->>U: 原 Chat 展示合并后的数据库结论
```

### v21：Ledger 动态选择远程专业 Agent

Ledger 不是因为流程图规定“下一步必须数据库检查”，而是因为当前验收条件仍有数据库 Gap，且 Registry显示 Database Agent有足够证据访问权限。它创建 Assignment、Branch和 Context Projection。

### 远端接受：先保存引用，再等待结果

START 可能立即返回一个长任务，也可能开始流式输出。平台一旦拿到远端 Session/Task 引用，就原子保存 Runtime Binding、Invocation 和命令投递状态。不能只放在处理请求的内存里。

### v22：用户回答先成为 Conversation 的事实

用户“不包含连接池配置变更”不只是给 Database Runtime的一条临时消息，它会影响最终发布范围，因此先写入 Conversation Decision/Clarification Event。远端只是这个答案的消费者之一。

### 远端完成：先进入 Result Inbox

Database Runtime返回 Artifact和 AgentResult。Remote Executor Adapter 验证协议与身份，补充 `runtimeBindingId`、`runtimeInvocationId` 和接收序号，然后把结果交给 Result Inbox。它不能直接追加 Assistant Message。

### v23：Merge Executor 决定什么能进入共享对话

若用户回答后又修改了发布目标，Result可能部分失效。第八篇的 Merge Executor根据 Result 基线、Read Set 和当前 Head决定接受、部分接受或重新指派。只有合并后的公共消息进入原 Chat。

整条链路中，Database Runtime从未拥有平台 Conversation；平台也从未拥有 Database Agent的 Developer Message和 Tool Call。双方通过 Projection、Binding、Invocation、Interaction和 Result形成闭环。

---

## 10. 远程 Agent 内部还有多个 Agent，外层要不要展开

Database Runtime 对外叫“Database Risk Agent”，内部可能包含：

```text
SQL Change Agent
Capacity Agent
Rollback Agent
Ledger / Supervisor
handoff_to_xxx 工具
并发 Workflow 和 Runtime Checkpoint
```

这与外层 Ledger并不冲突，前提是双方编排范围清楚。

默认情况下，外层把整个 Database Runtime视为一个 Composite Executor：

```text
外层负责：
  为什么需要数据库风险能力
  传递什么 Context Projection
  用户交互和跨领域结果合并
  整体 Deadline、取消与业务验收

内层负责：
  选择 SQL、容量或回滚子 Agent
  内部 Handoff、Group Chat 和并发调度
  私有 AgentSession、Checkpoint 与工具执行
  汇总符合 Result Contract 的专业结果
```

如果外层把内部每个子 Agent也注册为 Assignment，同时内层 Supervisor还在调度同一批 Agent，就会发生双重编排：外层认为 SQL Agent已取消，内层却再次 Handoff给它；两个 Ledger分别判断任务已完成；成本和循环预算也被重复计算。

只有在下面几种情况下，内部子任务才应该提升为外层 Assignment：

- 需要在用户进度中独立展示，并允许单独取消；
- 需要用户或跨团队审批；
- 需要与另一个 Runtime的结果发生领域合并；
- 需要单独的租户授权、SLO、成本归属和审计；
- 内层 Runtime明确把子任务委派回外层，而不是自己执行。

提升时也不是把内部 Session复制出来，而是创建一个新的外层 Assignment和 Runtime Binding。原 Composite Runtime可以等待该 Assignment的结构化结果，类似父任务等待外部依赖。

因此“Runtime 剥离”不意味着平台禁止高级 Workflow。Magentic-One风格 Group Chat、自定义 Ledger和 `handoff_to_xxx` Tool都可以保留在专业 Runtime内部；外层只要求它们不要越过 Assignment、Interaction、Effect和 Result Contract。

---

## 11. 跨边界传递的是 Projection 和 Result，不是完整历史

不同 Runtime协作时，很容易为了“让远端理解上下文”再次退回复制完整 Chat。第七篇的 Context Projection正是为了避免这种做法。

Remote Executor接收的内容应该分成：

```text
Assignment
  目标、成功条件、Deadline、允许的输出领域

Context Projection
  当前用户目标、有效决定、必要事实、Artifact Grant、Evidence Ref

Delegation Identity
  租户、调用主体、授权范围、数据等级、审计 Trace

Runtime Contract
  输入/输出 Schema、流式能力、取消和续接要求
```

不应该跨边界传递：

- 源 Agent 的 Developer Message；
- 源 Runtime 的完整 Tool Call/Tool Result；
- Provider continuation、Reasoning和私有 Compaction摘要；
- 浏览器 Cookie、原始用户 Token和源 Runtime凭据；
- 不属于目标 Agent权限范围的 Conversation内容。

目标 Runtime把 Projection适配成自己的模型输入，并可以继续使用自己的 Context Provider、RAG、Memory和工具。它完成后返回 Fact Candidate、Proposal、Artifact和公共消息候选，而不是修改后的 Conversation快照。

这一进一出形成了跨 Runtime 的稳定“腰部”：

```text
Conversation Context
    -> Context Projection
        -> Runtime Adapter
            -> 私有 AgentSession / Workflow
        <- AgentResult
    <- Merge Executor
Conversation Events
```

只要这个腰部稳定，专业 Runtime可以独立更换模型、框架、Checkpoint存储和内部多 Agent策略。平台不需要为了 LangGraph升级迁移 Conversation，也不需要为了 Conversation压缩改写远程 AgentSession。

协议并不能自动完成 Projection。A2A Message可以承载 Text、Data或 Artifact引用，LangGraph Run Input也可以接收结构化 State，但“哪些内容应该传、谁有权读、哪个版本有效”仍由平台 Context Compiler决定。

同样，协议返回 `completed` 和 Artifact，也不能自动完成 Result Merge。远端不知道用户是否在另一个 Runtime运行期间修改了目标，最终共享事实仍由平台判断。

---

## 12. 故障、取消和升级怎样不破坏 Conversation

跨 Runtime后，失败不再只是一次函数异常。不同故障点需要不同恢复动作。

### 12.1 START 超时，但远端 Task 已创建

调用方没有收到响应，不能换一个随机请求再次启动。START Command必须携带稳定 `idempotencyKey`；Remote Runtime或 Adapter要能按它查询已经创建的 Task。若协议本身没有业务幂等字段，可以由企业扩展、代理网关或调用记录实现。

恢复目标是找回 `runtimeTaskRef`，不是重新运行 Agent。如果远端无法查询且副作用风险高，平台应进入 `UNKNOWN_REMOTE_STATE` 并人工或补偿确认，而不是盲目重试。

### 12.2 进度流断开

流式连接只是传输，不是状态权威。Invocation保存最后接收和确认的事件序号；重连后使用 Cursor、Task查询或 Collect补齐。无法重放的纯 Token Delta可以丢弃，但 Task状态、Interaction、Artifact和最终 Result必须可恢复。

### 12.3 Cancel 与 Complete 同时发生

平台发送 Cancel时，远端可能刚完成。`CANCEL_REQUESTED`不等于 `CANCELLED`。晚到 Result仍进入 Inbox，但 Merge Executor要结合 Assignment当前状态决定：结果是否仍可复用、应标记为迟到，还是必须拒绝。不能让网络到达顺序替业务做决定。

### 12.4 Runtime Session 已过期

远端返回 Session Not Found时，平台不能伪造相同 ID。它可以：

```text
若 Assignment尚未执行：创建新 Binding并从当前 Projection冷启动
若有已保存 Artifact：复用证据，创建增量 Assignment
若等待用户审批：保留平台 Interaction，重建远端执行后再恢复
若副作用状态未知：停止自动重建，先核对真实资源
```

Conversation不会因此丢失，因为用户目标和公共事实不在远程 Session中。丢失的是专业 Runtime的私有推理连续性，代价可能是重新计算，而不是让用户换一条 Chat。

### 12.5 Agent或 Runtime升级

假设 Binding固定 `database-risk-agent@4.2.0`，Registry最新版本已经是 `5.0.0`。常见策略有三种：

| 策略 | 行为 | 风险 |
|---|---|---|
| Pin | 旧 Binding继续由旧版本恢复，完成后再淘汰 | 需要保留旧运行环境 |
| Migrate | Runtime提供明确 Session迁移器和兼容校验 | 实现成本高，必须可回滚 |
| Cold Start | 新版本创建新 Binding，从当前 Conversation Projection开始 | 丢失私有中间状态，但边界最清晰 |

不能只修改 Binding里的版本号。旧 Checkpoint能否由新代码解释，必须由 Runtime Owner声明和验证。外层只记录迁移结果、原 Binding和新 Binding的关系。

### 12.6 远程 Runtime整体不可用

Ledger可以根据 Deadline、风险和 Registry健康状态选择：等待恢复、选择兼容备用 Agent、降级为人工流程，或者继续其他不依赖的 Assignment。故障不能导致 Frontend切换到另一个 Chat；原 Conversation记录当前哪些 Gap尚未解决以及为什么。

这些场景共同说明，Runtime Binding的价值不是“能找到 URL”，而是让每一次恢复都有可验证的对象、所有者和决策依据。

---

## 13. 安全与可观测性也不能透传了事

跨团队调用会穿过新的信任边界。一个可工作的 Adapter不等于一个可上线的 Adapter。

### 身份委派

远程 Runtime应该知道请求来自哪个受信平台主体、代表哪个租户和用户、允许访问什么能力；但不应直接收到用户浏览器 Token。平台通过短期服务凭据、Token Exchange或签名 Delegation Claim完成最小授权。

远端返回的 `contextId`、`taskId` 不能成为越权读取入口。每次 Inspect、Resume、Cancel和 Collect都要同时校验当前租户、Binding所有权和调用主体。Microsoft Agent Framework的 A2A Host文档也特别提醒：生产宿主必须从可信身份推导租户和主体，并授权 Task、Context、Continuation和 Cancellation ID。

### 数据边界

Context Projection在跨 Runtime前再次执行数据策略。Artifact URL不能是永久公开地址，应使用受 Scope、TTL和调用身份限制的 Grant。目标 Runtime后续调用 Artifact API时仍由服务端鉴权，不能因为拿到一次 Projection就继承源 Agent全部权限。

### Prompt 与结果信任

远程 Agent返回的文本、Data Part和 Artifact都属于不可信输入。Adapter验证传输 Schema，Result Validator验证业务 Schema、Evidence和能力范围，Merge Executor验证当前 Conversation。三层校验解决不同问题。

### Trace 关联

平台需要统一 Trace，但不能要求所有 Runtime共享同一个内部 Span模型。跨边界至少传播：

```text
traceId
conversationId 的脱敏关联值
assignmentId
runtimeBindingId
runtimeInvocationId
commandId / eventId
```

远端可以在自己的 Trace系统中继续派生 Span，返回 Trace Link而不是完整日志。这样既能定位一次 Assignment跨越了哪些服务，又不会把私有 Prompt和 Tool Result复制到中央日志。

线上指标至少包括：

```text
runtime_start_accept_latency
runtime_invocation_duration
runtime_input_required_duration
runtime_event_replay_count
runtime_unknown_state_count
runtime_session_not_found_rate
runtime_cancel_ack_latency
runtime_contract_validation_failure_rate
runtime_result_merge_accept_rate
runtime_version_migration_failure_rate
```

只监控远程 HTTP成功率是不够的。HTTP 200可能只是 Task已接收，真正结果尚未完成；HTTP超时也可能对应已经成功创建的 Task。

---

## 14. 公开实现已经验证了哪些边界

目前没有一个开源框架自动拥有本文定义的企业 Conversation、多个异构 Runtime Session和 Merge Executor，但公开实现已经分别验证了关键机制。

### A2A：远程 Context 与 Task 是两个层次

[A2A Protocol Specification](https://a2a-protocol.org/latest/specification/)把 `contextId` 用于关联多个相关 Task和 Message，把 `taskId` 用于标识一个有状态工作单元；Task可以经历 working、input-required、auth-required、completed、failed和 canceled等状态，并通过流式更新或异步机制交付状态与 Artifact。

这与本文“Runtime Binding关联远程 Session、Runtime Invocation关联一次 Task”的方向一致。A2A还要求服务端生成的 `contextId` 被客户端视为不透明值，说明调用方不应该解析远程 Session身份。

差异在于：A2A Context仍是远端 Agent视角的上下文分组，不是平台跨所有 Agent的 Conversation Context；协议也不定义 Branch Read Set、Result领域 Reducer和用户历史的单写者。

### Microsoft Agent Framework：Session Mapping可以由 Adapter或应用拥有

[Microsoft Agent Framework A2A Integration](https://learn.microsoft.com/en-us/agent-framework/integrations/a2a)可以把远程 A2A Agent包装成 Framework Agent，也可以把 Framework Agent暴露为 A2A服务。其 Provider会在 Framework Session中保存 A2A `context_id` 和 Task ID，以便后续消息保持连续性。

[Self-host A2A agents](https://learn.microsoft.com/en-us/agent-framework/hosting/self-hosting/a2a)进一步提供两种层次：一个较直接的 Executor把 A2A Context映射为 Agent Framework Session；应用自主管理的 Host则允许自己选择 Session Key，控制 Task Transition、事件队列、Artifact边界和输出转换。这证明“协议 Context怎样映射到 Runtime Session”本身就是宿主策略，而不是协议自动解决的事实。

文档同时指出，默认内存 Task Store不适合多副本生产环境，多租户宿主需要可靠的 Task/Session Store和所有权解析。这与本文 Runtime Binding、安全映射和持久 Invocation的要求一致。

### LangGraph：Thread、Run和远程 Graph保持自己的状态所有权

[LangGraph Threads](https://docs.langchain.com/langsmith/use-threads)把 Thread描述为跨多个 Run保存 Graph State和对话历史的持久容器；Run把 Assistant与 Thread组合起来执行。[RemoteGraph](https://docs.langchain.com/langsmith/use-remote-graph)允许客户端通过近似本地 Graph的接口调用已部署 Graph，并在 Thread级别保存状态。

这说明一个远程 Runtime可以拥有自己的 Thread/Run和 Checkpoint，调用方不需要复制内部 State。映射到本文，LangGraph `thread_id` 可以作为某类 `runtimeSessionRef`，Run ID可以作为 `runtimeRunRef`，但这只是 Adapter映射，不是要求所有 Runtime使用 LangGraph概念。

### 共性与本文补充层

把这些实现放在一起，可以看到共同结构：

```text
远程 Agent有自己的 Session/Context
一次执行有独立 Task/Run身份
长任务可以流式更新、等待输入、继续或取消
调用方通过不透明引用恢复远程工作
Adapter负责协议对象与 Runtime对象转换
```

本文在它们之上补充的是大型 Web 多 Agent应用需要的外层语义：

```text
一个用户 Conversation如何关联多个远程 Session
动态 Assignment如何选择 Runtime和版本
Context Projection怎样跨权限边界
用户输入怎样先回到权威 Conversation再恢复远端
AgentResult怎样与其他 Runtime结果合并
Session过期、升级和迟到结果怎样不破坏原 Chat
```

因此，公开项目是实现证据，不是完整替代品。它们证明“不同 Agent Runtime通过标准调用参与协作”是可行的；平台仍然要拥有跨 Runtime的 Conversation和协调语义。

---

## 15. 跨 Runtime 合同应该怎样测试

只用一个 Mock Server返回固定文本，无法验证 Session连续性和恢复。测试应围绕四组不变量展开。

### 所有权不变量

```text
删除或重建 Runtime Session不删除 Conversation
远端不能直接修改 Conversation Head
平台不能读取 Runtime私有 Checkpoint
一个租户不能使用另一个租户的 Binding/Task Ref
```

### 交付不变量

```text
同一 START Command重复发送只创建一个逻辑 Invocation
同一 Runtime Event重复到达只处理一次
断线重连后，关键状态、Interaction、Artifact和 Result不丢失
Result完成只进入 Inbox，不直接生成公共消息
```

### 恢复不变量

```text
input-required恢复到原 Runtime Task
Session Not Found触发明确的冷启动或人工处理
Cancel/Complete竞态不由网络顺序决定
Agent升级不静默读取不兼容 Checkpoint
```

### 动态编排不变量

```text
Agent选择基于 Capability和 Policy，不基于硬编码框架分支
Remote Runtime不可用时，Ledger能继续其他独立 Assignment
Composite Runtime内部子 Agent默认不被外层重复调度
更换 Executor实现不改变 conversationId和用户历史
```

具体测试矩阵可以包括：

| 场景 | 预期行为 |
|---|---|
| START响应丢失，远端实际已创建 Task | 按幂等键找回 Task，不创建第二次执行 |
| 相同 `contextId` 被另一个租户伪造使用 | Adapter在访问远端前拒绝 |
| Runtime发出两次相同 input-required | 只创建一个 Pending Interaction |
| 用户重复提交同一回答 | 只产生一次 Conversation Event和 Resume Command |
| 用户回答前目标已经撤销 | Interaction过期，不再恢复旧 Task |
| 事件流在 Artifact中间断开 | 按 Cursor或 Collect补齐，不生成损坏 Artifact |
| Result完成后 Cancel确认才到达 | Result按当前 Assignment状态进入合并或迟到处理 |
| 旧 Agent版本下存在活跃 Binding | Registry升级不自动改写 Binding版本 |
| Runtime返回合同外字段或越权 Approval | Result Validator拒绝提升为领域对象 |
| Local Executor迁移为 A2A Remote Executor | 原 Conversation不变，新 Assignment创建新 Binding |

还需要 Contract Test Kit。每个 Runtime Adapter接入时，用同一套用例验证 Start、Resume、Inspect、Cancel、Collect、幂等、乱序、重复、超时和权限，而不是只验证一次 happy path。

评估不仅看远程 Agent答得是否正确，还要看跨边界造成的损失：Projection是否遗漏必要信息，Adapter是否错误丢弃 Artifact，Session重建后任务成功率下降多少，版本迁移是否让旧结果失去可追溯性。

---

## 16. 结语：协议连接 Runtime，Binding 连接 Conversation 与私有 Session

不同 Runtime参与同一对话，不要求它们共享同一份 Session，更不要求所有团队使用同一个 Agent Framework。

一个稳定的跨 Runtime模型可以压缩为：

```text
Conversation Context保存用户的一条权威历史
Ledger创建动态 Assignment和 Branch
Context Projection提供最小、受权、带版本的输入
Runtime Binding关联 Conversation与不透明 AgentSession
Runtime Invocation关联 Assignment与一次 Task/Run
Executor Adapter统一 Start、Resume、Inspect、Cancel和 Collect
AgentResult经过 Merge Executor后才写回 Conversation
```

统一 Runtime和严格分离不是非此即彼。原生 Handoff、Concurrent Workflow、Magentic-One式 Group Chat和 `handoff_to_xxx` Tool都可以在一个 Runtime内部发挥作用；跨边界后，再通过 Runtime Binding与统一合同参与外层 Conversation。混合模式既保留框架内部效率，也保留专业团队的运行自治。

对用户而言，这些边界仍然不可见。他不会因为 Capacity Agent使用 LangGraph、Database Agent使用 Agent Framework或 A2A而切换历史记录；所有澄清、确认和最终结果都回到原 Chat。Runtime可以替换，私有 Session可以失效并重建，用户 Conversation仍然连续。

本文解决了“谁保存 Session、怎样恢复远程任务”，但目前的 Assignment、Runtime Binding、Interaction、AgentResult和 Merge Decision仍然只是平台内部合同。如果容量、数据库和告警团队都要独立实现 Runtime Adapter，它们还需要对消息身份、状态迁移、幂等、顺序、错误、安全和版本协商形成共同理解。

下一篇会把前几篇逐步形成的对象抽象为一套 Conversation Coordination Protocol：它不重新发明 Agent发现和网络传输，而是定义不同 Runtime围绕同一条用户 Conversation协作所需的控制语义，并讨论如何复用 A2A作为远程 Binding。

---

## 参考资料

- [A2A Protocol Specification](https://a2a-protocol.org/latest/specification/)
- [A2A Protocol Definitions](https://a2a-protocol.org/latest/definitions/)
- [Microsoft Agent Framework：A2A Integration](https://learn.microsoft.com/en-us/agent-framework/integrations/a2a)
- [Microsoft Agent Framework：Self-host A2A agents](https://learn.microsoft.com/en-us/agent-framework/hosting/self-hosting/a2a)
- [Microsoft Agent Framework：A2A Agent](https://learn.microsoft.com/en-us/agent-framework/agents/providers/agent-to-agent)
- [Microsoft Agent Framework：Agent-to-Agent](https://learn.microsoft.com/en-us/agent-framework/journey/agent-to-agent)
- [LangGraph：Use threads](https://docs.langchain.com/langsmith/use-threads)
- [LangGraph：RemoteGraph](https://docs.langchain.com/langsmith/use-remote-graph)
- [LangGraph：Agent Server](https://docs.langchain.com/langsmith/agent-server)
