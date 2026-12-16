---
title: "AI Native Agent 工程化实战——（15）：Platform Architecture——一个Chat如何连接Conversation、Coordinator与多Runtime"
status: Draft
date: 2026-08-15
audience:
  - Web 前后端研发
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - 技术管理者
description: "把Frontend Session、Conversation Context、动态编排、Context Projection、Runtime Binding、AgentSession、Interaction和Effect收口为大型Web多Agent总体架构，并给出完整组件图、数据流转图、状态流转图、可靠性边界、可观测性、部署模式和迁移路径。"
---

# AI Native Agent 工程化实战——（15）：Platform Architecture——一个Chat如何连接Conversation、Coordinator与多Runtime

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第十五篇，也是前十四篇的架构收口。上一篇确定Frontend Session、Backend Conversation Context、Coordination State和Runtime AgentSession的所有权；本文进一步回答：这些对象怎样组成一套能部署、能接入多个研发团队、能在故障后恢复、还能长期治理的大型Web多Agent系统？

用户对系统的认识仍然很简单：

```text
打开一个Chat
  -> 提出app-a上线评估需求
  -> 看见多个专业方向正在工作
  -> 在原页面回答问题或批准方案
  -> 在同一条历史中得到最终结果
```

系统内部却可能发生：

```text
Release Agent继续当前工作
Capacity Agent与Alarm Agent并发分析
Database Agent因新证据被动态加入
某个Agent主动提出Handoff
Ledger发现遗漏后另行指派Agent
多个Runtime使用不同模型、框架和Session Store
用户回答被精确送回原Runtime Invocation
候选结果通过Merge后才进入公共Conversation
```

总体架构必须同时保持两件事：

> **对用户隐藏执行拓扑，对平台保留执行边界。**

隐藏拓扑意味着用户不需要寻找机器人、切换页面或重新交代背景；保留边界意味着Conversation、Coordinator、Runtime、Interaction、Effect和Frontend Projection不能因为“看起来是一条Chat”就共用一个万能Session。

本文的核心结论是：

> **大型多Agent平台需要统一的不是所有Agent的实现框架，而是Conversation、Assignment、Context Projection、Runtime Binding、AgentResult、Interaction、Effect和UI Projection之间的契约。**

---

## 1. 总体架构先满足八条不变量

在讨论部署几个服务以前，先定义不随技术选型变化的行为。

1. 用户在一次业务任务中始终使用同一个 `frontendThreadId` 和一条连续历史。
2. 后台动态增加、替换、并发或取消Agent，不创建新的用户Chat。
3. 一场业务对话只有一份权威Conversation Context，并使用单调递增的Conversation Version。
4. 不同Agent可以基于同一Conversation Version工作，但不共享可变AgentSession。
5. Agent Runtime只能产生候选Result、Handoff Proposal、Interaction Request和Effect Proposal，不能自行修改公共事实或获得业务授权。
6. 只有经过Merge并由Conversation Host提交的内容，才成为后续Agent共同依赖的Fact、Decision和Public Result。
7. 页面刷新只重建Frontend Projection，不得隐式重跑模型、工具或副作用。
8. Runtime、模型、Prompt或Checkpoint升级失败，不能使已经提交的用户历史一起消失。

这八条不变量把“一个Chat”从一句产品口号变成可测试的架构契约。

反过来，下面几条连接应被明确禁止：

```text
Browser直接读取Runtime Checkpoint
Runtime直接UPDATE Conversation表
Agent Tool Result直接变成稳定Chat气泡
Frontend按钮直接授权生产副作用
多个Runtime共写同一个AgentSession
页面重连重新提交原User Message
```

---

## 2. 六个平面组成总体架构

总体系统可以按权威职责分为六个平面，并由一组公共治理能力贯穿。

| 平面 | 回答的问题 | 主要组件 | 权威状态 |
| --- | --- | --- | --- |
| Experience Plane | 用户怎样继续看和操作 | Web Chat、Frontend Session Host、UI Projector | Thread、Display Entity、Cursor、Snapshot |
| Conversation Plane | 这场对话共同承认了什么 | Conversation Host、Artifact Store | Message、Fact、Decision、Public Result、Version |
| Coordination Plane | 当前目标应该由谁继续 | Coordinator、Ledger、Registry、Context Projector、Result Merger | Goal、Assignment、Branch、Binding、Merge Decision |
| Runtime Plane | 某个Agent怎样继续执行 | Runtime Adapter、Composite/Remote Runtime | AgentSession、Invocation、Checkpoint、ToolTask |
| Human & Effect Plane | 人怎样决策，副作用怎样获得授权 | Interaction Host、Effect Executor | Interaction、Response、Resume Delivery、Authorization、Effect Audit |
| Resource Plane | 模型、工具和真实系统怎样被调用 | Model Gateway、Tool Gateway、企业系统 | Model Attempt、Tool Invocation、资源状态 |

公共治理能力包括身份与租户、策略、配置版本、配额成本、事件总线和可观测性。它们不是第六个Mega Session，也不拥有上述业务对象。

### 2.1 总体架构图

图中实线主要表示Command或同步调用，虚线表示Event、Projection或治理关系。

```mermaid
flowchart TB
    U["用户：始终使用一个Chat页面"]

    subgraph EX["Experience Plane｜展示连续性"]
        WEB["Web Chat<br/>CopilotKit React"]
        BFF["Frontend Session Host / BFF"]
        FSS["Frontend Session Store<br/>Thread · UI Event · Snapshot · Cursor"]
        UIP["UI Projector<br/>Domain Event → AG-UI Event"]
    end

    subgraph CP["Conversation Plane｜业务连续性"]
        CH["Conversation Host"]
        BCS["Backend Session Store<br/>Conversation Context · Version<br/>Message · Fact · Decision"]
        ART["Artifact Store<br/>正文 · 版本 · ACL"]
    end

    subgraph OP["Coordination Plane｜动态协作"]
        CO["Coordinator / Orchestrator"]
        LEDGER["Goal Ledger<br/>验收条件 · Gap · Evidence · Budget"]
        REG["Agent Registry<br/>Capability · Runtime · Version · Policy"]
        CTX["Context Projector<br/>Conversation → Agent Context"]
        MERGE["Result Merger<br/>冲突检测 · 接受 · 部分接受"]
        BIND["Runtime Binding Registry<br/>Assignment → Opaque Runtime Session"]
    end

    subgraph HP["Human & Effect Plane｜人工与副作用"]
        IH["Interaction Host<br/>问题 · 回答者 · Response · Resume Delivery"]
        EE["Effect Executor<br/>授权 · 幂等执行 · 审计"]
    end

    subgraph RP["Runtime Plane｜执行连续性"]
        RGW["Runtime Adapter / Protocol Gateway"]

        subgraph CORE["Core Composite Runtime"]
            CR["Release / Capacity Agent Group"]
            CRS["AgentSession · Checkpoint<br/>ToolTask · Compaction"]
        end

        subgraph REMOTE1["Specialist Runtime A"]
            RA["Database Agent"]
            RAS["私有AgentSession<br/>私有Checkpoint"]
        end

        subgraph REMOTE2["Specialist Runtime B"]
            RB["Alarm Agent"]
            RBS["私有AgentSession<br/>私有Checkpoint"]
        end
    end

    subgraph RES["Resource Plane"]
        MODEL["Model Gateway"]
        TOOL["Tool / MCP Gateway"]
        SYS["代码库 · 监控 · 发布系统<br/>数据库 · 工单 · 审批系统"]
    end

    subgraph INFRA["Platform Governance"]
        BUS["Event Bus<br/>Outbox · Inbox · Replay"]
        AUTH["Identity · Tenant · Policy"]
        OBS["Trace · Log · Metric · Audit"]
        QUOTA["Quota · Budget · Cost"]
        CONFIG["Prompt · Model · Agent Version"]
    end

    U --> WEB
    WEB -->|"Command / Response"| BFF
    BFF --> FSS
    BFF -->|"Conversation Command"| CH

    CH --> BCS
    CH --> ART
    CH -.->|"Conversation Event"| BUS

    BUS -.-> CO
    CO --> LEDGER
    CO --> REG
    CO --> CTX
    CO --> MERGE
    CO --> BIND
    CO -->|"Runtime Command"| RGW

    CTX -->|"Context Projection"| RGW
    RGW --> CR
    RGW --> RA
    RGW --> RB

    CR --> CRS
    RA --> RAS
    RB --> RBS

    CR --> MODEL
    RA --> MODEL
    RB --> MODEL
    CR --> TOOL
    RA --> TOOL
    RB --> TOOL
    TOOL --> SYS

    CR -.->|"Progress · Result · Handoff Proposal"| RGW
    RA -.->|"Progress · Result · Interaction Request"| RGW
    RB -.->|"Progress · Result"| RGW
    RGW -.-> CO

    CO -->|"Interaction Command"| IH
    CO -->|"Effect Proposal"| EE
    IH -.->|"Interaction Event"| BUS
    IH -->|"Authorization"| EE
    EE --> SYS

    MERGE -->|"Commit with expectedVersion"| CH
    BUS -.-> UIP
    UIP -->|"AG-UI Projection"| BFF
    BFF --> WEB

    AUTH -.-> BFF
    AUTH -.-> CH
    AUTH -.-> CO
    AUTH -.-> IH
    AUTH -.-> EE
    OBS -.-> BFF
    OBS -.-> CO
    OBS -.-> RGW
    QUOTA -.-> CO
    CONFIG -.-> REG
```

这张图刻意没有画出“Browser直接连接每个专业Agent”。浏览器只连接产品自己的Frontend Session Host；后台Agent怎样变化，通过同一个Frontend Thread投影回来。

它也没有把Conversation Host画进Runtime。两者可以由同一平台团队部署，甚至可以物理共用数据库集群，但Conversation Context和AgentSession仍使用不同Schema、权限、版本和生命周期。

### 2.2 各平面的写入权

| 对象 | 唯一Writer | 其他组件怎样使用 |
| --- | --- | --- |
| Frontend Thread与Display Entity | Frontend Session Host / UI Projector | 浏览器按Cursor读取；后端不直接写UI表 |
| Conversation Context | Conversation Host | Coordinator通过Query读取，通过Command提交 |
| Coordination Run与Assignment | Coordinator | Runtime只上报Event，不能自行创建已接受Assignment |
| Runtime Binding | Coordinator / Binding Registry | Runtime Adapter解析；Conversation只保留业务引用 |
| AgentSession与Checkpoint | 对应Runtime | 平台只保存和回传Opaque Ref |
| Interaction与Response | Interaction Host | 前端提交Response；Runtime接收Resume Command |
| Merge Decision | Result Merger / Coordinator | Conversation Host按Decision提交公共事实 |
| Effect与Authorization | Effect Executor /授权服务 | Agent只能提出Proposal |
| Artifact正文 | Artifact Store | Conversation和Frontend保存关系或View引用 |

“唯一Writer”不意味着单实例。它表示同一领域规则只有一个权威入口，可以通过分片和多副本横向扩展，但不能由多个服务各自解释写入语义。

---

## 3. 数据面和控制面不能混在一次Run里

大型平台还需要区分数据面与控制面。

**数据面**处理一次具体用户任务：提交消息、构建Context Projection、执行Agent、调用工具、产生Result、合并Fact和投影UI。

**控制面**决定这些任务在什么规则下运行：Agent注册、能力目录、版本灰度、租户权限、预算、模型策略、Runtime健康度、Checkpoint兼容性和撤流。

例如Agent Registry不是一个简单的名称列表：

```json
{
  "agentId": "database-agent",
  "agentVersion": "7.3.1",
  "capabilities": [
    "DATABASE_CHANGE_REVIEW",
    "CONNECTION_POOL_ASSESSMENT"
  ],
  "runtimeEndpoint": "runtime://database-prod",
  "runtimeProtocol": "CCP_ADAPTER_V1",
  "supportedOperations": [
    "START",
    "OBSERVE",
    "RESUME",
    "CANCEL"
  ],
  "acceptedProjectionSchemas": [
    "context-projection.database.v2"
  ],
  "producedResultSchemas": [
    "database-assessment.v3"
  ],
  "checkpointCompatibility": "database-agent/7.x",
  "dataPolicy": {
    "allowedTenantClasses": [
      "INTERNAL"
    ],
    "requiredScopes": [
      "database.metadata.read"
    ]
  },
  "trafficPolicy": {
    "stableWeight": 90,
    "canaryWeight": 10,
    "maxConcurrentInvocations": 200
  }
}
```

Coordinator查询的是“谁具备能力且在当前租户、权限、预算和健康度下可用”，不是让LLM凭名称猜一个Endpoint。

Prompt、Model、Toolset和Agent版本也由控制面解析后固定到Runtime Binding。一次Invocation开始后不能因为Registry的默认版本变化而静默切换执行定义。

---

## 4. 一条ID链连接所有平面，但不合并它们

平台需要稳定关联，而不是一个ID走天下。

```text
frontendSessionId
  -> frontendThreadId
      -> conversationId
          -> coordinationRunId
              -> assignmentId
                  -> runtimeBindingId
                      -> runtimeSessionRef
                          -> runtimeInvocationId
                              -> modelAttemptId / toolTaskId

interactionId
  -> responseId
      -> resumeCommandId

agentResultId
  -> mergeDecisionId
      -> conversationEventId
          -> uiProjectionEventId
              -> uiCursor

effectProposalId
  -> authorizationId
      -> effectExecutionId
```

其中 `runtimeSessionRef`和Provider Continuation是Opaque Reference。它们可以进入Trace关联和Runtime Binding，却不能进入公共Conversation正文，也不能返回浏览器。

### 4.1 统一事件信封

跨组件事件可以共享最小信封，但Payload仍按领域版本化：

```json
{
  "eventId": "event-01K2-9001",
  "eventType": "runtime.result_produced",
  "schemaVersion": "runtime-result-event.v2",
  "occurredAt": "2026-08-15T20:11:13.400+08:00",
  "producer": {
    "service": "database-runtime",
    "instance": "database-runtime-pod-17"
  },
  "tenantId": "tenant-sre",
  "traceId": "trace-app-a-001",
  "correlation": {
    "frontendThreadId": "frontend-thread-app-a-release",
    "conversationId": "conv-app-a-20260815",
    "coordinationRunId": "coord-run-37",
    "assignmentId": "asg-database-93",
    "runtimeBindingId": "binding-database-07",
    "runtimeInvocationId": "inv-database-05"
  },
  "causationId": "runtime-command-start-201",
  "idempotencyKey": "database-result:inv-database-05:1",
  "visibility": "COORDINATION_PRIVATE",
  "payload": {
    "agentResultId": "result-database-05",
    "baseConversationVersion": 27,
    "resultSchema": "database-assessment.v3",
    "artifactRefs": [
      "artifact://database-assessment-05"
    ]
  }
}
```

`traceId`用于诊断，不能代替幂等键；`eventId`用于去重，不能代替Conversation Version；`conversationId`用于业务关联，不能代替Runtime Session Ref。把这些字段压成一个 `sessionId`，故障恢复时就无法知道自己正在恢复哪种承诺。

---

## 5. app-a的完整数据流转

总体架构是否成立，要看一条用户消息能否穿过全部层次，又准确回到原Chat。下面的流程同时包含主动Handoff、Ledger动态指派、并发、人工回答、结果冲突和最终投影。

```mermaid
sequenceDiagram
    autonumber

    actor U as 用户
    participant FE as Web Chat
    participant FS as Frontend Session Host
    participant CH as Conversation Host
    participant CO as Coordinator
    participant REG as Agent Registry
    participant CP as Context Projector
    participant R1 as Release Runtime
    participant R2 as Capacity Runtime
    participant R3 as Database Runtime
    participant IH as Interaction Host
    participant EE as Effect Executor
    participant MG as Result Merger
    participant UI as UI Projector

    U->>FE: 在原Chat提交app-a发布需求
    FE->>FS: SubmitMessage(clientMessageId)
    FS->>FS: 保存Optimistic Message
    FS->>CH: AppendUserMessage(expectedVersion=v24)

    CH->>CH: 本地事务提交Message + v25 + Outbox
    CH-->>FS: conversation.committed(v25)
    FS-->>FE: User Message变为STABLE

    CH-->>CO: conversation.changed(v25)
    CO->>CO: 创建CoordinationRun和Goal Ledger
    CO->>REG: 查询发布分析能力
    REG-->>CO: Release Agent + Runtime Endpoint
    CO->>CP: BuildProjection(v25, release-agent)
    CP-->>CO: ContextProjection release-v25
    CO->>CO: 创建PENDING Runtime Binding
    CO->>R1: StartAssignment(projection, idempotencyKey)
    R1-->>CO: InvocationAccepted + opaque runtimeSessionRef
    CO->>CO: Binding置为ACTIVE并记录Invocation

    R1-->>CO: progress.updated
    CO-->>UI: Activity Projection
    UI-->>FS: AG-UI Activity Event
    FS-->>FE: 原Chat显示“变更分析进行中”

    alt Release Agent主动提出Handoff
        R1-->>CO: handoff.proposed(capability=capacity)
        CO->>REG: 校验能力、权限、预算与循环
    else Agent没有提出Handoff
        CO->>CO: Ledger发现容量与告警证据缺失
        CO->>REG: 查找Capacity与Alarm能力
    end

    par Capacity Agent并发评估
        CO->>CP: BuildProjection(v25, capacity-agent)
        CP-->>CO: Capacity Projection
        CO->>R2: StartAssignment
        R2-->>CO: capacity.progress
    and Release Agent继续当前工作
        CO->>R1: ContinueCurrentAssignment
        R1-->>CO: change.result
    end

    R2-->>CO: AgentResult(baseVersion=v25)
    CO->>MG: EvaluateResult(result, currentConversation)
    MG->>CH: CommitAcceptedResult(expectedVersion=v25)
    CH->>CH: 提交Fact、ArtifactRelation和v26
    CH-->>CO: conversation.committed(v26)

    CO->>CO: Ledger发现数据库变更信息不明确
    CO->>REG: 查询Database Agent
    CO->>CP: BuildProjection(v26, database-agent)
    CP-->>CO: Database Projection
    CO->>R3: StartAssignment

    R3-->>CO: interaction.requested
    CO->>IH: CreateInteraction(actor, expiry, revision)
    IH-->>UI: interaction.created
    UI-->>FS: AG-UI Interaction Event
    FS-->>FE: 原Chat显示确认卡

    U->>FE: 选择“不修改连接池”
    FE->>FS: SubmitInteractionResponse
    FS->>IH: Respond(interactionId, revision)
    IH->>IH: 校验身份、权限、版本和有效期
    IH->>CH: CommitDecision(expectedVersion=v26)
    CH->>CH: 提交Decision和v27
    IH-->>CO: interaction.response_accepted
    CO->>R3: Resume(invocationId, interruptRef)
    R3-->>CO: AgentResult(baseVersion=v27)

    CO->>MG: Merge database result
    alt Result可以完整接受
        MG->>CH: CommitAcceptedResult(expectedVersion=v27)
        CH->>CH: 提交Fact、Result、Artifact和v28
    else Result只能部分接受
        MG->>CH: CommitAcceptedPartialResult
        CO->>CO: Ledger保留未解决Gap
    else Result过期或冲突
        MG-->>CO: REJECTED_STALE / CONFLICT
        CO->>CO: 重新投影、重试或请求人工处理
    end

    opt 最终方案包含需要授权的真实副作用
        R1-->>CO: effect.proposed(resourceVersion, parameters)
        CO->>IH: CreateApprovalInteraction
        IH-->>UI: approval.created
        UI-->>FS: AG-UI Approval Event
        FS-->>FE: 原Chat显示审批卡
        U->>FE: 审核并批准当前Effect Revision
        FE->>FS: SubmitApprovalResponse
        FS->>IH: Respond(interactionId, revision)
        IH->>IH: 校验Actor、Scope、Expiry与资源版本
        IH->>EE: Execute(effectProposalId, authorizationRef)
        EE->>EE: 检查幂等键与执行前置条件
        EE-->>CO: effect.succeeded / precondition_failed
        CO->>CH: CommitEffectResult
    end

    CO->>CO: 检查全部验收条件
    alt 仍有缺口
        CO->>REG: 动态选择下一位Agent
    else Goal已经满足
        CO->>CH: CommitFinalPublicResult
        CH->>CH: 提交最终回答和Conversation Version
        CH-->>UI: conversation.result_committed
        UI-->>FS: AG-UI Message、Activity与Artifact Events
        FS-->>FE: 同一Chat显示最终方案
    end
```

### 5.1 前端提交的是Command，不是直接启动某个Agent

Frontend Session Host先保存 `optimisticInput`，再向Conversation Host提交 `AppendUserMessage`。只有Conversation本地事务成功，User Message才成为稳定历史。

这个顺序避免两个错误：

- 浏览器超时重试造成两个Agent Run；
- Conversation写入失败，但页面永久显示一条后端从未承认的消息。

Conversation Commit Event驱动Coordinator，而不是浏览器同时调用Conversation API和Runtime API。这样重放同一个 `clientMessageId`只会得到原提交结果。

### 5.2 动态决策发生在每轮Ledger评估，不是预写Agent列表

Release Agent可以调用受控的Handoff Tool提出：

```json
{
  "proposalId": "handoff-proposal-77",
  "capability": "CAPACITY_ASSESSMENT",
  "reason": "发布范围变化，需要重新核验lf01资源水位",
  "evidenceRefs": [
    "conversation-fact://release-scope-v25"
  ]
}
```

这只是Proposal。Coordinator还要验证目标能力、租户权限、并发预算、重复Assignment和Handoff循环。

如果Agent没有提出Handoff，Ledger仍会根据Acceptance Criteria、Open Gap、Evidence有效期、进展和预算决定：

```text
CONTINUE_CURRENT
ASSIGN_NEXT
PARALLEL
REPLAN
NEED_HUMAN
SATISFIED
```

所以“Release → Capacity → Database”不是固定流程。同一句需求可能因为不涉及数据库而从不创建Database Assignment，也可能因为新Tool Result暴露数据库风险，执行到一半才动态加入。

### 5.3 多Agent共享Conversation Version，不共享模型输入

Capacity Agent和Release Agent都可以从v25开始，却得到不同Projection：

```text
Release Projection
  Goal + 变更摘要 + 发布范围 + 已确认容量Fact + 发布工具权限

Capacity Projection
  Goal + 应用拓扑 + 流量假设 + 资源证据引用 + 容量工具权限
```

Projection包含相同的 `conversationId/baseVersion`，但Developer Message、Tool Schema、Artifact Grant、历史裁剪和数据权限不同。

共享Context意味着共享经过治理的业务事实，不意味着广播所有Provider Item、Reasoning、Tool Result和凭据。

### 5.4 Runtime Result先进入Inbox，再决定能否进入Conversation

Runtime可靠保存AgentResult和Outbox后，可以把Invocation标记为 `RESULT_PRODUCED`。Coordinator的Inbox按 `agentResultId`去重，再交给Result Merger处理。

Merger至少检查：

- `baseConversationVersion`是否仍然适用；
- Result Schema和证据是否完整；
- Agent是否有资格产生这类结果；
- Fact是否与当前Conversation冲突；
- Artifact Grant能否传给后续参与者；
- 结果应该完整接受、部分接受、拒绝还是请求人工判断。

因此：

```text
Runtime Invocation完成
  != AgentResult被接受
  != Assignment目标满足
  != 整场Conversation目标完成
```

### 5.5 AG-UI承载最后一段，不承担业务合并

Conversation Commit、Assignment Progress和Interaction Event经过UI Projector转换为Frontend Entity：

```text
Public Message      -> Transcript
Assignment Progress -> Activity Tree
Artifact Relation   -> Artifact View
Interaction         -> Interaction Card
Text Delta          -> Active Stream
```

AG-UI适合承载这些事件、Snapshot和重放；投影规则、企业可见性和“什么可以成为稳定气泡”仍由平台定义。CopilotKit Thread可以保存可重放的前端事件历史，但不替代Conversation Context或各Runtime的Checkpoint。

---

## 6. 完整状态流转：系统没有一个万能Status

如果把整场协作只写成：

```text
PENDING -> RUNNING -> SUCCESS / FAILED
```

系统无法表达“用户已经回答但Resume尚未送达”“Runtime完成但Result被判过期”“Assignment取消但远端状态未知”“Conversation已经提交但UI投影落后”。

下面把主要状态机放在同一张图里。每个子图都有独立Owner，虚线只表示事件触发，不表示跨服务直接修改状态。

```mermaid
flowchart TB
    subgraph F["Frontend Projection｜Frontend Session Host"]
        F0 -->|"Conversation Commit"| F2["STABLE"]
        F0 -->|"提交失败"| F3["FAILED"]
        F1 -->|"Message Snapshot"| F2
        F2 -->|"新Revision替代"| F4["SUPERSEDED"]
    end

    subgraph C["Conversation｜Conversation Host"]
        C0["ACTIVE vN"] -->|"提交Message / Fact / Decision"| C1["ACTIVE vN+1"]
        C1 -->|"归档"| C2["ARCHIVED"]
        C0 -->|"删除请求"| C3["DELETING"]
        C1 -->|"删除请求"| C3
        C2 -->|"删除请求"| C3
        C3 -->|"各Owner完成处理"| C4["DELETED"]
    end

    subgraph G["CoordinationRun｜Coordinator"]
        G0["CREATED"] --> G1["EVALUATING"]
        G1 -->|"创建Assignment"| G2["EXECUTING"]
        G2 -->|"需要人工决定"| G3["WAITING_INPUT"]
        G3 -->|"有效回答已提交"| G2
        G2 -->|"收到AgentResult"| G4["MERGING"]
        G4 -->|"Conversation已提交"| G1
        G1 -->|"假设失效或无进展"| G5["REPLANNING"]
        G5 -->|"新Plan Version"| G2
        G1 -->|"全部条件闭环"| G6["SATISFIED"]
        G1 -->|"形成可信降级结果"| G7["PARTIALLY_SATISFIED"]
        G1 -->|"无合法推进路径"| G8["FAILED"]
        G0 -->|"取消"| G9["CANCELLING"]
        G1 -->|"取消"| G9
        G2 -->|"取消"| G9
        G3 -->|"取消"| G9
        G9 -->|"Assignments已收敛"| G10["CANCELLED"]
    end

    subgraph A["Assignment｜Coordinator"]
        A0["CREATED"] --> A1["ASSIGNED"]
        A1 --> A2["IN_PROGRESS"]
        A2 --> A3["RESULT_RECEIVED"]
        A3 -->|"Merge Accepted"| A4["SATISFIED"]
        A3 -->|"Merge Partial"| A5["PARTIALLY_SATISFIED"]
        A3 -->|"Result过期，需要重试"| A2
        A3 -->|"Result拒绝且无法恢复"| A6
        A0 -->|"取消"| A7["CANCELLED"]
        A1 -->|"启动失败"| A6["FAILED"]
        A2 -->|"不可恢复错误"| A6
        A1 -->|"取消收敛"| A7
        A2 -->|"取消收敛"| A7
        A2 -->|"用户目标移除"| A8["TARGET_REMOVED"]
    end

    subgraph R["RuntimeInvocation｜平台观察"]
        R0["REQUESTED"] --> R1["ACCEPTED"]
        R0 -->|"启动结果不确定"| R9["UNKNOWN_REMOTE_STATE"]
        R1 --> R2["RUNNING"]
        R2 --> R3["WAITING_INPUT"]
        R2 --> R4["WAITING_AUTH"]
        R2 --> R5["WAITING_DEPENDENCY"]
        R3 -->|"Resume Consumed"| R2
        R4 -->|"Authorization Consumed"| R2
        R5 -->|"Dependency Event"| R2
        R2 --> R6["RESULT_PRODUCED"]
        R1 --> R7["FAILED"]
        R2 --> R7
        R1 -->|"取消"| R10["CANCELLING"]
        R2 -->|"取消"| R10
        R3 -->|"取消"| R10
        R4 -->|"取消"| R10
        R5 -->|"取消"| R10
        R10 -->|"远端动作收敛"| R8["CANCELLED"]
        R9 -->|"查询确认已创建"| R1
        R9 -->|"查询确认失败"| R7
    end

    subgraph H["Interaction / Response / Resume｜Interaction Host"]
        H0["Interaction PENDING"] --> H1["Response RECEIVED"]
        H0 -->|"超时或目标撤销"| H6["EXPIRED / REVOKED"]
        H1 -->|"校验通过"| H2["Response ACCEPTED"]
        H1 -->|"校验失败"| H7["REJECTED_INVALID<br/>UNAUTHORIZED / STALE"]
        H2 --> H3["Resume PENDING"]
        H3 -->|"投递成功"| H4["Resume DELIVERED"]
        H3 -->|"失败后重试"| H3
        H4 -->|"Runtime ACK"| H5["Resume CONSUMED"]
    end

    subgraph M["Result Merge｜Result Merger"]
        M0["PENDING"] --> M1["ACCEPTED"]
        M0 --> M2["ACCEPTED_PARTIAL"]
        M0 --> M3["REJECTED_STALE"]
        M0 --> M4["CONFLICT"]
        M0 --> M5["NEED_HUMAN"]
    end

    subgraph E["Effect｜Effect Executor"]
        E0["PROPOSED"] --> E1["AUTHORIZED"]
        E0 --> E7["REJECTED"]
        E1 --> E2["EXECUTING"]
        E1 --> E6["AUTHORIZATION_REVOKED"]
        E2 --> E3["SUCCEEDED"]
        E2 --> E4["FAILED"]
        E2 --> E5["PRECONDITION_FAILED"]
    end

    C0 -.->|"User Message Committed"| G0
    G1 -.->|"Create Assignment"| A0
    A1 -.->|"Start Runtime"| R0
    R3 -.->|"Interaction Requested"| H0
    H5 -.->|"Resume Command"| R2
    R6 -.->|"AgentResult"| A3
    A3 -.->|"Merge Evaluation"| M0
    M1 -.->|"Commit Result"| C1
    M2 -.->|"Commit Partial Result"| C1
    M4 -.->|"Replan"| G5
    M5 -.->|"Create Interaction"| H0
    H2 -.->|"Authorized Action"| E1
    C1 -.->|"UI Projection Event"| F2
    A4 -.->|"Ledger Re-evaluate"| G1
    A5 -.->|"Ledger Re-evaluate"| G1
```

### 6.1 状态属于对象，不属于页面上的一行文案

在同一时刻，系统完全可能是：

```text
Frontend Interaction View = ANSWERED
Interaction Response       = ACCEPTED
Resume Delivery            = RETRYING
Runtime Invocation          = WAITING_INPUT
Assignment                  = IN_PROGRESS
Coordination Run            = WAITING_INPUT
Conversation                = ACTIVE v27
```

用户看见“已回答，正在恢复任务”，比一个含义不明的全局 `RUNNING`更准确。

### 6.2 Runtime内部仍有自己的AgentRun状态机

平台观察到的RuntimeInvocation不是Runtime内部Checkpoint。Runtime内部仍可使用：

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> RUNNING: Worker取得租约
    RUNNING --> WAITING: 等待条件已持久化
    WAITING --> QUEUED: 匹配事件进入Inbox
    RUNNING --> FINALIZING: AgentResult草稿已保存
    FINALIZING --> COMPLETED: Result与Runtime Outbox已提交
    QUEUED --> CANCELLING: 收到取消意图
    RUNNING --> CANCELLING: 收到取消意图
    WAITING --> CANCELLING: 收到取消意图
    CANCELLING --> CANCELLED: 活动动作已收敛
    QUEUED --> FAILED: 无合法恢复路径
    RUNNING --> FAILED: 无合法恢复路径
    WAITING --> FAILED: 无合法恢复路径
```

第四篇在单体边界中把 `FINALIZING`解释为“最终结果可靠写入用户Conversation”。拆成多Runtime以后，同一承诺被分成两段：专业Runtime的 `FINALIZING`保证AgentResult和Runtime Outbox可靠提交；Coordinator与Conversation Host继续保证Merge Decision和Public Result可靠提交。职责拆开了，“不能在结果可靠交付前宣布完成”的原则没有变化。

### 6.3 跨Owner迁移必须由事件触发

一次合法的跨层迁移是：

```text
当前状态
  + 输入事件
  + Version/权限/幂等守卫
  + 本地事务写入新状态与Outbox
  -> 下一Owner消费Inbox
```

它不是：

```text
Runtime事务中顺便修改Assignment、Conversation和Frontend三张表
```

这样某一段失败时，系统能准确知道已经完成到哪里，并从最近的持久边界继续。

---

## 7. 不做跨系统大事务，仍要避免半状态

Conversation、Coordinator、Frontend Session和专业Runtime可能分属不同服务、数据库甚至网络区域。平台不能为每个Token和Tool Call建立一个全局数据库事务。

这里采用的基本模式是：

```text
Owner本地事务
  业务状态 + Domain Event Outbox

下游Owner
  Inbox去重 + 状态迁移 + 自己的Outbox
```

这不是严格意义的Exactly Once。网络仍然可能重复投递；平台依靠稳定身份、状态查询、幂等Command和副作用去重，达到业务上的Effectively Once。

### 7.1 关键原子边界

| Owner | 同一事务必须提交 | 事务外发生 |
| --- | --- | --- |
| Conversation Host | Message/Fact/Decision、Version、Conversation Event Outbox | Coordinator和UI消费事件 |
| Coordinator | Assignment/Merge Decision、Revision、Runtime Command Outbox | Runtime启动、取消和恢复 |
| Runtime | AgentSession Item、Checkpoint、AgentResult、Runtime Event Outbox | Result投递给Coordinator |
| Interaction Host | Response、校验结果、Resume Outbox | Runtime消费Resume |
| Effect Executor | Effect状态、业务幂等键、审计Event | 调用真实目标系统 |
| UI Projector | Display Entity、Revision、Cursor | WebSocket/SSE实时推送 |

### 7.2 八个最值得演练的崩溃窗口

| 崩溃窗口 | 页面表现 | 恢复依据 |
| --- | --- | --- |
| User Message已提交，Coordinator未消费 | 消息稳定，Activity稍后出现 | Conversation Outbox重投 |
| Runtime已创建，Start ACK丢失 | Activity显示“正在确认执行状态” | `idempotencyKey`查询原Invocation，进入 `UNKNOWN_REMOTE_STATE`而非盲重试 |
| Tool Task完成，Runtime Worker崩溃 | Activity保持等待 | Runtime Inbox和Checkpoint恢复 |
| Runtime Result已保存，事件未送达 | 不展示正式结论 | Runtime Outbox重投同一 `agentResultId` |
| Merge已决定，Conversation Commit超时 | 显示“正在合并” | 查询 `mergeDecisionId`对应Command结果后重试 |
| Conversation已提交，UI Projection失败 | 刷新后仍可恢复业务结果 | Conversation Event重放并重建Frontend Snapshot |
| 用户Response已接受，Resume发送失败 | 卡片显示“已回答，正在恢复” | Resume Delivery持续重试同一Command |
| Effect请求超时、执行结果未知 | 不再次盲目执行 | 按业务幂等键查询目标系统，必要时进入人工对账 |

### 7.3 重放不能等于重跑

系统有四种容易混淆的“重新开始”：

```text
UI Replay
  重新投影已发生的事件，不执行Agent

Runtime Resume
  从原Checkpoint继续，不重建业务目标

Cold Rehydration
  原Session不可用，基于当前Conversation创建新AgentSession

Business Retry
  明确创建新Attempt，保留与旧Attempt的因果关系
```

任何自动恢复都必须记录自己属于哪一种。页面刷新只能触发UI Replay；不能因为SSE断开就隐式进入Business Retry。

---

## 8. 安全边界：Runtime是执行者，不是信任中心

多Runtime平台扩大了接入范围，也扩大了潜在数据泄漏和副作用风险。Runtime输出、模型文本和Tool Result都应被视为不可信输入。

### 8.1 Context Projection同时是数据最小化边界

Context Projector根据下面几类策略生成投影：

```text
Conversation参与者与租户
Agent Capability与Data Scope
Assignment目标
Artifact ACL和临时Grant
字段敏感级别
用途与保留周期
```

Database Agent不因为参与同一Conversation就自动获得Release Agent的全部代码、Capacity Agent的原始监控结果或用户凭据。

### 8.2 身份不能从模型Payload继承

所有Command都携带由平台验证的Actor Context：

```json
{
  "principalId": "user-318",
  "tenantId": "tenant-sre",
  "delegationChain": [
    "user-318",
    "coordinator-prod",
    "database-runtime"
  ],
  "scopes": [
    "database.metadata.read"
  ],
  "authorizationRef": "authz://short-lived/901",
  "expiresAt": "2026-08-15T20:30:00+08:00"
}
```

Runtime不能通过输出 `principalId=admin`提升权限；浏览器也不能自行声明tenant和审批人身份。

### 8.3 Interaction与Effect必须分开

用户点击“批准”只产生经过验证的Response和Authorization，Effect Executor执行前还要检查：

- Authorization是否绑定当前Effect Proposal和资源版本；
- 操作者是否满足角色、人数和MFA要求；
- Effect参数是否在批准后发生变化；
- 目标系统当前状态是否仍满足Precondition；
- 业务幂等键是否已经成功执行过。

这使“生成发布方案”和“真正执行发布”拥有不同安全等级。Agent可以提议，平台负责授权，Effect Executor负责落地。

### 8.4 发送给前端的事件需要Visibility Gate

Runtime Tool Event可以包含SQL、日志片段、内部路径或敏感参数。UI Projector只允许：

```text
PUBLIC
USER_VISIBLE_REDACTED
ARTIFACT_REFERENCE
```

进入Frontend Session。`RUNTIME_PRIVATE`、`COORDINATION_PRIVATE`和原始Provider Item不得因为AG-UI支持自定义Event就直接透传。

---

## 9. 可观测性：一条Trace要贯穿多种业务身份

分层以后排障不能只搜一个 `sessionId`。平台需要同时保留分布式Trace和稳定领域ID。

```text
traceId
└── frontendThreadId
    └── conversationId + conversationVersion
        └── coordinationRunId
            ├── assignmentId: release
            │   └── runtimeInvocationId
            │       ├── modelAttemptId
            │       └── toolTaskId
            ├── assignmentId: capacity
            │   └── runtimeInvocationId
            └── interactionId
                └── resumeCommandId

agentResultId
  -> mergeDecisionId
      -> conversationEventId
          -> uiProjectionEventId
```

OpenTelemetry的生成式AI语义约定可用于模型、Agent和Tool Span的基础字段；本文这些Conversation、Assignment、Merge和Interaction身份仍是平台领域属性，不能等待某个通用标准替业务定义。

### 9.1 不同平面需要不同SLO

| 平面 | 用户承诺 | 关键指标 |
| --- | --- | --- |
| Experience | 刷新后恢复原Chat，提交动作不重复 | `ui_replay_success_rate`、`frontend_projection_lag`、`duplicate_display_entity_count` |
| Conversation | 已确认事实可靠、版本提交可用 | `conversation_commit_availability`、`commit_latency`、`version_conflict_rate` |
| Coordination | 合法任务能被指派并最终收敛 | `assignment_dispatch_latency`、`orphan_assignment_count`、`goal_time_to_satisfied` |
| Runtime | Invocation可启动、观察、恢复和取消 | `runtime_start_acceptance`、`resume_success_rate`、`unknown_remote_state_count` |
| Interaction | 用户回答不会丢失或重复消费 | `pending_interaction_age`、`resume_delivery_lag`、`stale_response_rejection_rate` |
| Effect | 已授权副作用最多产生一次有效业务结果 | `effect_dedup_hit_count`、`unknown_effect_state_count`、`precondition_failure_rate` |

不能用“最终回答平均耗时”一个指标覆盖所有平面。排队慢、模型慢、工具慢、等待用户和UI投影慢需要不同Owner处理。

### 9.2 成本也按Assignment归属

模型Token、Tool调用、Artifact存储和远程Runtime费用至少关联：

```text
tenantId
conversationId
coordinationRunId
assignmentId
agentId + agentVersion
runtimeInvocationId
modelAttemptId / toolTaskId
```

Ledger的Budget不是只限制Token，还应包含最大并发Agent数、Tool成本、总墙钟时间、人工等待期限和Effect风险等级。否则动态编排很容易把“多找几个Agent看看”变成无界成本。

---

## 10. 版本灰度：不能只记录用了哪个模型

一次结果由多种版本共同决定：

| 版本 | 影响 |
| --- | --- |
| Conversation Schema Version | 公共事实能否被新旧服务理解 |
| Context Projection Schema | Runtime接收到哪些字段和语义 |
| Agent Definition Version | Developer Message、能力和输出Contract |
| Prompt Version | Agent行为和证据门槛 |
| Model Version | 推理与工具调用行为 |
| Toolset Version | 可调用工具和参数Schema |
| Runtime Adapter Version | Start/Observe/Resume/Cancel映射 |
| Checkpoint Format Version | 原Invocation能否恢复 |
| UI Profile Version | Event怎样投影为组件 |

Runtime Binding在创建时固定关键版本。灰度流量按租户、Agent、Capability或新Assignment分配，不能把正在等待用户回答的旧Checkpoint中途切到不兼容版本。

升级策略分三类：

```text
Forward Compatible
  新Runtime能直接恢复旧Checkpoint

Drain and Replace
  旧版本继续处理存量Binding，新版本只接新Assignment

Cold Rehydration
  明确放弃私有执行现场，从当前Conversation重新创建Assignment
```

Cold Rehydration必须出现在Trace和用户可理解的Activity中，不能伪装成原Invocation无损恢复。

---

## 11. 统一Runtime、严格分离和混合模式

逻辑架构确定后，物理部署仍有三种选择。

| 模式 | 物理形态 | 优势 | 主要代价 |
| --- | --- | --- | --- |
| 统一Runtime | Coordinator和专业Agent运行在统一框架、存储和发布体系 | 原生Group Chat、Handoff、Checkpoint复用最多 | 平台成为升级和故障中心，团队自治较弱 |
| 严格分离 | Conversation、Coordinator和各Runtime分权部署 | 隔离、替换和跨团队接入能力最强 | Adapter、一致性、恢复和排障成本最高 |
| 混合模式 | 核心Agent形成Composite Runtime，跨团队Agent远程接入 | 核心路径效率与长期开放性兼顾 | 必须同时治理内部与跨Runtime边界 |

本文建议大型组织以混合模式作为目标能力：

```text
同团队、同安全域、强耦合协作
  -> Composite Runtime内部使用原生Workflow、Group Chat或Magentic模式

跨团队、跨安全域、独立发布节奏
  -> 使用Runtime Binding、Context Projection和AgentResult Contract
```

对外层Coordinator来说，Composite Runtime仍是一个Runtime参与者。其内部可以保存多个AgentSession和Workflow Checkpoint，但不能要求Frontend或其他Runtime解析内部状态。

### 11.1 P0不必部署十几个微服务

逻辑Owner不等于立即拆成同等数量的进程。第一阶段可以采用：

```text
Deployable 1：Web BFF + Frontend Session Host + UI Projector
Deployable 2：Conversation Host + Artifact关系服务
Deployable 3：Coordinator + Registry + Binding + Interaction
Deployable 4：Core Composite Runtime
Deployable N：独立Specialist Runtime
Shared Infra：Event Bus、Object Store、Observability、Identity
```

Interaction与Effect在高风险场景出现后再独立部署；Artifact正文可从一开始进入对象存储。即使同进程，模块仍通过应用接口而不是共享ORM对象跨边界写入。

### 11.2 需要统一与允许自治的边界

必须统一：

- Conversation、Assignment、Interaction、AgentResult和Effect的稳定身份；
- Runtime Start/Observe/Resume/Cancel行为；
- Context Projection与Result Schema版本规则；
- 身份、租户、权限、审计和Trace传播；
- 幂等、取消、错误、Unknown State和兼容窗口；
- AG-UI企业Profile及前端可见性规则。

允许Runtime团队自治：

- 使用Agent Framework、LangGraph、OpenAI Agents SDK或自研Runtime；
- 内部Agent数量和Workflow形式；
- 私有AgentSession、Checkpoint和Compaction实现；
- 模型选择与内部Tool Loop；
- 在满足SLO和Contract前提下的扩缩容方式。

平台开放性不是“什么都不管”，而是把必须统一的跨边界语义收紧，把边界内实现留给Owner。

---

## 12. 从单Agent Web应用分四期迁移

一次性重做前端、Conversation、Coordinator和Runtime风险很高。迁移顺序应该先建立稳定身份，再逐步剥离执行状态。

### 第一期：先让一个Chat拥有稳定Conversation

```text
建立frontendThreadId -> conversationId映射
User Message通过Conversation Command提交
公共Message拥有Version和Event
页面刷新不重跑Agent
```

此时仍可以只有一个Runtime。验收标准是：Runtime重启不影响已提交历史，重复提交同一Client Message不会产生第二个Run。

### 第二期：拆出Frontend Projection和可靠事件

```text
引入UI Event Cursor与Snapshot
Transcript、Activity、Artifact、Interaction分型
后端Event通过UI Projector进入AG-UI
实现断线重放与多标签页去重
```

验收标准是：关闭页面再打开，能恢复原Activity和Pending Interaction；重连不会新增Assignment。

### 第三期：把单Agent Run提升为Coordination Run

```text
引入Goal Ledger、Assignment和Acceptance Criteria
Agent Handoff变为Proposal
结果通过Merge写回Conversation
支持两个只读Branch并发
```

验收标准是：下一位Agent由运行时证据决定，不依赖预写的固定顺序；未Merge Result不能进入稳定Transcript。

### 第四期：开放Remote Runtime与企业治理

```text
引入Registry、Runtime Binding和Opaque Session Ref
实现Start / Observe / Resume / Cancel Adapter
拆分Interaction、Effect和Authorization
增加版本灰度、配额、SLO、审计与故障演练
```

验收标准是：新增一种Runtime产品不修改Conversation Schema和Chat页面；一个Remote Runtime下线只影响其Assignment，原Conversation仍可读取和继续。

迁移过程中最重要的不是先支持多少Agent，而是每一期都保持：

> **用户历史已经成为业务事实，不能再依赖某个Runtime内存是否还活着。**

---

## 13. 怎样验证总体架构不只是一张图

### 13.1 Contract测试

每个Runtime Adapter都运行同一组Conformance Test：

- 相同Start幂等键返回同一Invocation；
- Observe Cursor可以续读且不会漏掉终态；
- Resume重复投递只消费一次有效Response；
- Cancel ACK丢失后可以查询最终状态；
- Result包含稳定ID、baseVersion、Schema和Evidence；
- Runtime私有字段不会出现在公共Event；
- 不支持的能力明确返回Capability Error。

### 13.2 架构不变量测试

| 场景 | 必须成立 |
| --- | --- |
| Handoff或动态指派 | `frontendThreadId`和`conversationId`不变 |
| 两个Agent并发完成 | 只有Merge Owner能增加Conversation Version |
| Runtime清理AgentSession | 历史Message、Fact和Artifact关系仍可读取 |
| 页面刷新十次 | Agent模型和Tool执行次数不增加 |
| 未授权Runtime返回Effect Proposal | Effect执行次数为零 |
| 旧Result在Conversation变化后到达 | 进入Partial、Stale、Conflict或Human分支，不覆盖新事实 |
| Resume ACK丢失 | Interaction不要求用户再次回答，Effect不重复 |
| UI Projector停机后恢复 | 从Event Head重建相同Frontend Snapshot |

### 13.3 故障注入

生产前至少演练：

```text
随机重复和乱序Event
在每个本地事务提交后杀死进程
Runtime START超时但远端已创建Invocation
Conversation CAS冲突
Checkpoint版本不兼容
Artifact授权在执行中被撤销
用户回答与Interaction过期同时发生
Effect成功但网络返回超时
UI Cursor超出保留窗口
```

只测试“最终能回答”不足以证明架构成立。还要断言没有重复副作用、没有私有状态泄漏、没有错误历史分叉，并且每次恢复都能通过ID链解释。

### 13.4 应长期为零的指标

```text
handoff_changed_frontend_thread_count
runtime_private_state_exposed_to_frontend_count
runtime_direct_conversation_write_count
unmerged_result_exposed_count
page_refresh_started_runtime_count
unauthorized_effect_execution_count
duplicate_effect_success_count
cross_owner_direct_write_violation_count
```

---

## 14. 这套架构真正需要作出的决策

第十五篇不是要求一次性采购或建设全部组件。真正需要提前达成一致的是以下边界。

### 决策一：Conversation是不是独立业务事实源

如果答案是否定的，用户历史仍寄生在某个Runtime中，后续的多Runtime开放只是接口包装。

### 决策二：公司是否要求统一Runtime

统一Runtime和严格分离都能实现一个Chat。选择影响的是团队自治、数据隔离、原生Workflow复用、升级成本和故障半径，不是用户页面数量。

### 决策三：跨Runtime统一到什么程度

建议统一可观察行为和业务Contract，不统一内部Checkpoint Schema。要求所有Runtime暴露内部Session格式，看似方便排障，实际会重新形成供应商和版本耦合。

### 决策四：谁有权把Agent Result变成公共事实

这个权力应属于Conversation与Merge边界，不属于产生Result的Agent。否则每个专业团队都能改写后续Agent共同依赖的事实。

### 决策五：高风险Effect是否纳入统一授权面

如果发布、删除、权限变更和配置修改由各Agent自行实现审批，平台无法形成一致审计和撤销语义。

### 决策六：Frontend Session是否是一项独立平台能力

当多个产品都需要Thread列表、历史重放、Activity、Artifact和Interaction时，统一Frontend Session Host可以降低重复建设；但它仍不应成为Backend Conversation或Runtime Checkpoint的Owner。

---

## 15. 本文与行业实践篇的边界

本文完成了从微观AgentSession到宏观平台架构的推导：

```text
模型API Item
  -> AgentSession
  -> 可恢复AgentRun
  -> 动态多Agent协调
  -> Conversation Context与Context Projection
  -> 并发Branch与Result Merge
  -> 跨Runtime Binding与协作协议
  -> 一个Chat的Frontend Projection
  -> Interaction / Resume / Effect
  -> Session职责拆分
  -> 大型Web多Agent总体架构
```

但“逻辑上成立”还不是“行业已经这样做”的证据。下一篇将分别研究大型企业生产系统、商业平台和开源项目，判断哪些组件已经被实践验证、哪些只是本文为了大型组织进一步抽象出的边界。

---

## 结语

用户真正要求的“一条Session”，通常不是让所有程序共写一个对象，而是：

```text
不要让我切换机器人
不要让我寻找另一条历史
不要让我重复交代背景
不要因为后台重启丢掉已经确认的结论
```

满足这个体验，需要后台保留清晰的多层状态：

```text
Frontend Session
  保存用户怎样继续看

Conversation Context
  保存参与者共同承认了什么

Coordination State
  保存当前目标应该由谁继续

Runtime AgentSession
  保存某个Agent怎样继续执行

Interaction与Effect
  保存人怎样决策、现实副作用怎样被授权和执行
```

它们通过稳定ID、版本化Command、可靠Event、Context Projection、Runtime Binding、AgentResult和Merge Decision重新汇合，最终投影到同一个Chat。

因此，第十五篇最终要保留的不是某张组件图，而是一个架构判断：

> **一个Chat是一种稳定的产品体验；一个Conversation是一份共享业务事实；一次多Agent协作是一组可恢复的Assignment；一个Runtime只拥有自己的执行现场。把这四件事分清，平台才能同时获得连续体验、动态协作和长期可替换性。**

---

## 参考资料

- [CopilotKit：Thread & History Lifecycle](https://docs.copilotkit.ai/deepagents/threads-lifecycle)
- [CopilotKit：Rich Threads](https://docs.copilotkit.ai/agent-spec/threads)
- [AG-UI：Events](https://docs.ag-ui.com/concepts/events)
- [AG-UI：Serialization](https://docs.ag-ui.com/concepts/serialization)
- [A2A Protocol Specification](https://a2a-protocol.org/latest/specification/)
- [LangGraph：Persistence](https://docs.langchain.com/oss/python/langgraph/persistence)
- [OpenAI Agents SDK：Sessions](https://openai.github.io/openai-agents-python/sessions/)
- [OpenAI Agents SDK：Tracing](https://openai.github.io/openai-agents-python/tracing/)
- [Microsoft Agent Framework：AgentSession](https://learn.microsoft.com/en-us/agent-framework/concepts/agents/conversations/session)
- [Microsoft Agent Framework：Handoff Orchestration](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/handoff)
- [Microsoft Research：Magentic-One](https://www.microsoft.com/en-us/research/articles/magentic-one-a-generalist-multi-agent-system-for-solving-complex-tasks/)
- [OpenTelemetry：Generative AI Semantic Conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/)
- [AWS Prescriptive Guidance：Transactional Outbox Pattern](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)
- [Google SRE Workbook：Implementing SLOs](https://sre.google/workbook/implementing-slos/)
