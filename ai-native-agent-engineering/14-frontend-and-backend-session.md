---
title: "AI Native Agent 工程化实战——（14）：Session Architecture——Frontend Session、Backend Session与AgentSession怎样拆"
status: Draft
date: 2026-08-15
audience:
  - Web 前后端研发
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - 技术管理者
description: "在一个Chat、一条连续历史的产品体验下，拆分负责展示连续性的Frontend Session、负责业务连续性的Backend Conversation Context和负责执行连续性的Runtime AgentSession，给出完整JSON、ID映射、Context Projection、API/Event、恢复链路、CopilotKit与AG-UI接入边界，以及统一Runtime、严格分离和混合部署的取舍。"
---

# AI Native Agent 工程化实战——（14）：Session Architecture——Frontend Session、Backend Session与AgentSession怎样拆

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第十四篇。上一篇从写冲突、错误恢复、数据权限、保留周期和Runtime升级等故障出发，证明一个Mega Session最终会失控；本文进入解决方案：如果用户仍然只使用一个Chat，Frontend Session、Backend Session、Coordinator和Runtime AgentSession应该分别保存什么，又通过哪些ID、Command和Event形成一条连续体验？

还是 app-a 场景。用户在一个Chat中看到：

```text
用户：今晚要发布app-a，请帮我评估风险并形成上线方案。

正在形成发布方案
├── 变更分析：已完成
├── 容量评估：进行中
├── 告警覆盖：进行中
└── 数据库评估：等待用户确认

本次是否包含数据库连接池配置变更？
[包含] [不包含]
```

从页面看，这是一条历史；从后端看，至少有四种状态正在同时变化：

```text
Frontend Session
  保存页面当前怎样展示

Backend Session / Conversation Context
  保存这场对话已经共同承认了什么

Coordination State
  保存为了当前目标，哪些Agent正在做什么

Runtime AgentSession / Checkpoint
  保存某个Agent自己的模型与工具执行现场
```

如果把它们继续合在一起，第十三篇中的故障会重新出现；如果只在数据库层把它们拆成四张表，却允许各组件随意跨表修改，也没有真正建立边界。

本文给出的核心设计是：

> **Frontend Session负责展示连续性，Backend Session负责业务连续性，AgentSession负责执行连续性；Coordinator通过Assignment和Runtime Binding连接业务目标与执行现场。它们共享关联身份，不共享可变Session。**

其中需要先明确一个容易混淆的术语：

> **本文中的Backend Session只表示平台拥有的Conversation Context，不包含Agent Runtime私有的AgentSession和Checkpoint。**

---

## 1. 三种连续性决定三类Session

为什么要拆成这三层，不是因为“前端、后端、AI恰好是三个团队”，而是因为用户需要三种不同的连续性。

### 展示连续性

用户刷新页面、网络重连或换一台设备以后，仍然可以恢复：

- 历史列表中的同一条Chat；
- 已经稳定的Message；
- 当前Activity和并发子任务；
- Artifact预览和打开入口；
- Pending Interaction；
- 尚未结束的Text Stream；
- 已消费到哪个UI Event；
- 页面展开、选中和输入草稿等偏好。

这类状态回答的是“用户现在看到了什么”，由Frontend Session Host管理。

### 业务连续性

即使Release Runtime下线、Capacity AgentSession被清理，平台仍然必须知道：

- 用户的目标是发布app-a；
- 当前发布范围只有lf01；
- 灰度比例已经改为5%；
- 用户决定本次不修改连接池；
- 哪些容量和告警结论已经被接受；
- 最终发布方案是哪一版；
- 哪些Artifact与这场对话存在业务关系。

这类状态回答的是“参与者共同承认了什么”，由Backend Session中的Conversation Context管理。

### 执行连续性

某个Agent Worker重启后，需要知道：

- 当前Agent的Developer Message和版本；
- 模型已经返回哪些Provider Item；
- Tool Call与Tool Result如何配对；
- 哪个异步Tool Task仍在运行；
- Compaction覆盖了哪些历史；
- Provider Continuation是什么；
- Workflow停在哪个Node和Interrupt；
- 应该使用哪个Checkpoint继续。

这类状态回答的是“这个Agent怎样继续跑”，由对应Agent Runtime管理。

可以把三种连续性压缩成一句话：

```text
Frontend Session负责“怎么看”
Backend Session负责“共同承认了什么”
AgentSession负责“这个Agent怎么继续跑”
```

这三个问题都与同一条Chat有关，却没有必要使用同一种Schema、同一版本和同一恢复接口。

---

## 2. 先把几个相邻对象放在正确位置

完整系统不只有三类Session。为了避免后文再次把状态塞回Session，需要先明确相邻对象。

| 对象 | 权威回答的问题 | 默认Owner | 是否属于Backend Session |
| --- | --- | --- | --- |
| Browser View State | 当前标签页展开、滚动和草稿是什么 | Browser | 否 |
| Frontend Session | 这条Thread应该怎样显示和重放 | Frontend Session Host | 否 |
| Backend Session / Conversation Context | 这场对话共同承认了什么 | Conversation Host | 是 |
| Coordination Run | 当前Goal如何被分解和协调 | Coordinator | 否 |
| Runtime Binding | Assignment绑定到哪个Runtime Session | Coordinator | 否 |
| Interaction | 谁需要对什么作出什么回答 | Interaction Host | 否；公开Decision可进入Conversation |
| AgentSession | 某个Agent下一轮模型输入如何延续 | Agent Runtime | 否 |
| Runtime Checkpoint | 某次Invocation停在哪里 | Agent Runtime | 否 |
| Effect | 真实副作用是否已授权和执行 | Effect Executor | 否；结果可进入Conversation |
| Artifact Body | 大体量产物正文和版本 | Artifact Store | 否；Conversation只保存关系引用 |

这张表里最容易出现两个误区。

**Interaction Card不是Interaction本身。** Frontend Session保存卡片投影和 `pendingInteractionId`，Interaction Host保存回答者策略、有效期、Response和Resume状态。按钮变绿不能自行证明审批有效。

**Artifact Card不是Artifact正文。** Frontend Session保存预览；Conversation保存“该Artifact是已接受证据”的关系；Artifact Store保存正文、版本和ACL。

一个团队可以同时运营Frontend Session Host和Interaction Host，也可以把它们拆给Web平台组与安全审批组。无论物理组织怎样，二者仍是不同聚合。

---

## 3. Frontend Session具体保存什么

Frontend Session是面向用户体验的持久View。它不是浏览器内存的简单镜像，也不是Backend Conversation的复制品。

```json
{
  "frontendSessionId": "frontend-session-device-184",
  "principalId": "user-318",
  "activeFrontendThreadId": "frontend-thread-app-a-release",
  "thread": {
    "frontendThreadId": "frontend-thread-app-a-release",
    "conversationId": "conv-app-a-20260815",
    "title": "app-a发布方案",
    "status": "ACTIVE",
    "projectionVersion": 41,
    "lastAppliedCursor": "ui-cursor-00002118",
    "lastStableSnapshotId": "ui-snapshot-0000041"
  },
  "transcript": [
    {
      "displayMessageId": "display-message-101",
      "sourceRefs": {
        "conversationEventId": "conversation-event-201",
        "conversationVersion": 24
      },
      "role": "USER",
      "status": "STABLE",
      "revision": 1
    },
    {
      "displayMessageId": "display-message-102",
      "sourceRefs": {
        "mergeDecisionId": "merge-capacity-81-01",
        "conversationEventId": "conversation-event-208"
      },
      "role": "ASSISTANT",
      "status": "STABLE",
      "revision": 2
    }
  ],
  "activityGroups": [
    {
      "coordinationRunId": "coord-run-37",
      "activityIds": [
        "activity-release-97",
        "activity-capacity-81",
        "activity-database-93"
      ],
      "status": "WAITING_INPUT",
      "revision": 16
    }
  ],
  "artifactViews": [
    {
      "artifactViewId": "artifact-view-capacity-19",
      "artifactId": "artifact-capacity-19",
      "summary": "lf01当前容量支持5%灰度",
      "accessGrantRef": "artifact-grant://capacity-19/user-318",
      "status": "AVAILABLE",
      "revision": 3
    }
  ],
  "interactionViews": [
    {
      "interactionViewId": "interaction-view-database-02",
      "interactionId": "interaction-database-02",
      "kind": "CLARIFICATION",
      "status": "PENDING",
      "revision": 1
    }
  ],
  "activeStreams": [],
  "optimisticInputs": [],
  "uiState": {
    "expandedActivityIds": [
      "activity-capacity-81"
    ],
    "selectedArtifactId": null,
    "draft": ""
  },
  "updatedAt": "2026-08-15T19:42:10.400+08:00"
}
```

这份对象中又有两种状态。

**服务端可恢复的展示状态**包括Thread、Transcript、Activity、Artifact View、Interaction View、Cursor、Snapshot和Active Stream。它们决定刷新以后能否恢复同一页面。

**设备或浏览器偏好**包括展开项、当前选中对象、输入草稿和滚动位置。这些字段可以只存在本地，也可以跨设备同步，但不能改变业务事实。

Frontend Session明确不保存：

```text
Conversation Fact和Decision的权威值
审批是否合法的最终判断
Coordinator Ledger
Agent Developer Message
完整Tool Result
Provider Item与Continuation
Runtime Checkpoint
Effect Authorization
```

Frontend Session丢失时，最坏结果应该是页面需要重建或用户偏好丢失，不能导致Conversation事实和Agent执行现场一起消失。

---

## 4. Backend Session只保存Conversation Context

Backend Session是平台对这场业务对话的权威记录。它要跨Agent、跨Runtime、跨用户轮次存在，因此Schema不能绑定某个Provider或Agent Framework。

```json
{
  "conversationId": "conv-app-a-20260815",
  "tenantId": "tenant-sre",
  "version": 25,
  "status": "ACTIVE",
  "participants": [
    {
      "principalId": "user-318",
      "role": "OWNER",
      "joinedAtVersion": 1
    }
  ],
  "goal": {
    "goalId": "goal-release-app-a",
    "type": "RELEASE_PLANNING",
    "application": "app-a",
    "environment": "production",
    "status": "IN_PROGRESS"
  },
  "publicMessages": [
    {
      "messageId": "message-user-101",
      "role": "USER",
      "content": "今晚只发lf01，灰度改成5%，连接池配置先不动",
      "visibility": "PUBLIC",
      "committedAtVersion": 25,
      "source": {
        "principalId": "user-318",
        "clientMessageId": "client-message-tab7-001"
      }
    }
  ],
  "facts": [
    {
      "factId": "fact-release-units-08",
      "factKey": "release.units",
      "value": [
        "lf01"
      ],
      "status": "CONFIRMED",
      "evidenceRefs": [
        "conversation-event://decision-25"
      ],
      "validFromVersion": 25
    },
    {
      "factId": "fact-gray-percentage-04",
      "factKey": "release.grayPercentage",
      "value": 5,
      "status": "CONFIRMED",
      "evidenceRefs": [
        "conversation-event://decision-25"
      ],
      "validFromVersion": 25
    }
  ],
  "decisions": [
    {
      "decisionId": "decision-release-scope-88",
      "type": "RELEASE_SCOPE_CHANGED",
      "value": {
        "units": [
          "lf01"
        ],
        "grayPercentage": 5,
        "changePoolConfig": false
      },
      "decidedBy": "user-318",
      "committedAtVersion": 25
    }
  ],
  "artifactRelations": [
    {
      "artifactId": "artifact-capacity-19",
      "relation": "ACCEPTED_EVIDENCE",
      "sourceMergeDecisionId": "merge-capacity-81-01",
      "validFromVersion": 24
    }
  ],
  "publicResults": [
    {
      "resultId": "public-result-capacity-09",
      "summary": "lf01当前容量支持5%灰度",
      "sourceMergeDecisionId": "merge-capacity-81-01",
      "committedAtVersion": 24
    }
  ],
  "eventHead": {
    "eventId": "conversation-event-925",
    "version": 25
  },
  "createdAt": "2026-08-15T19:30:00+08:00",
  "updatedAt": "2026-08-15T19:42:10+08:00"
}
```

Conversation Context保存的是跨Agent仍有稳定意义的对象：

```text
用户公开消息
平台公开答复
Goal
Confirmed Fact
User/Policy Decision
已经接受的Result
Artifact业务关系
Conversation Version和Event Head
参与者与可见范围
```

它不保存：

```text
Frontend Activity展开状态
UI Cursor和Text Token Delta
Ledger的noProgressRounds
每个Assignment的临时进度
Runtime Session ID的内部格式
Developer Message
Tool Call与Tool Result
Provider Response ID
Compaction Summary
Workflow Node与Checkpoint
Interaction Resume投递状态
Effect执行重试细节
```

有些读者会问：既然Conversation Context保存Public Message，Frontend Session为什么还要保存Transcript？因为两者不是同一种对象。

```text
Conversation Message
  是业务语义和审计事实

Display Message
  是面向UI的投影，可以流式、折叠、替代和引用Activity
```

一条Conversation Result可以投影成一个Assistant气泡、一张Artifact卡和一个Activity完成状态；一次Text Stream也可能在稳定前只存在Frontend Projection，并未成为公共业务结论。

---

## 5. Coordination State连接Conversation与Runtime

Backend Session只回答“共同承认了什么”，不会保存所有调度细节。但动态多Agent系统还必须知道当前为了Goal做了哪些工作。

```json
{
  "coordinationRunId": "coord-run-37",
  "conversationRef": {
    "conversationId": "conv-app-a-20260815",
    "baseVersion": 25
  },
  "goal": {
    "goalId": "goal-release-app-a",
    "type": "FORM_RELEASE_PLAN",
    "acceptanceCriteria": [
      "CHANGE_IMPACT_READY",
      "CAPACITY_READY",
      "ALARM_COVERAGE_READY",
      "ROLLBACK_PLAN_READY"
    ]
  },
  "status": "WAITING_INPUT",
  "assignments": [
    {
      "assignmentId": "asg-release-97",
      "agentId": "release-agent",
      "status": "RUNNING",
      "branchId": "branch-release",
      "runtimeBindingId": "binding-release-04"
    },
    {
      "assignmentId": "asg-capacity-81",
      "agentId": "capacity-agent",
      "status": "RESULT_PRODUCED",
      "branchId": "branch-capacity",
      "runtimeBindingId": "binding-capacity-02"
    },
    {
      "assignmentId": "asg-database-93",
      "agentId": "database-agent",
      "status": "WAITING_INPUT",
      "branchId": "branch-database",
      "runtimeBindingId": "binding-database-07"
    }
  ],
  "ledger": {
    "satisfiedCriteria": [
      "CHANGE_IMPACT_READY",
      "CAPACITY_READY"
    ],
    "missingCriteria": [
      "ALARM_COVERAGE_READY",
      "ROLLBACK_PLAN_READY"
    ],
    "noProgressRounds": 0,
    "nextDecision": "WAIT_FOR_INPUT_AND_CONTINUE_PARALLEL_WORK"
  },
  "revision": 16
}
```

这些状态只服务“形成这一次发布方案”：

- 哪些验收条件仍缺失；
- 为什么动态指派Database Agent；
- 哪些分支可以并发；
- 哪个Assignment正在等待；
- 哪个Result尚未Merge；
- 是否需要重新规划或人工处理。

Coordination Run结束后，有长期价值的内容通过Merge进入Conversation Context；`noProgressRounds=0`、某次候选Agent被Policy拒绝等调度细节不需要成为用户永久历史。

---

## 6. Runtime Binding只保存关联，不复制AgentSession

Coordinator需要找到某个Assignment对应的Runtime，却不应该解析Runtime私有状态。Runtime Binding就是这层关联合同。

```json
{
  "runtimeBindingId": "binding-release-04",
  "tenantId": "tenant-sre",
  "conversationId": "conv-app-a-20260815",
  "coordinationRunId": "coord-run-37",
  "assignmentId": "asg-release-97",
  "branchId": "branch-release",
  "agent": {
    "agentId": "release-agent",
    "agentVersion": "12.4",
    "toolsetVersion": "release-tools-19"
  },
  "runtime": {
    "runtimeType": "openai-agents",
    "runtimeEndpoint": "runtime://release-prod",
    "runtimeVersion": "2.8.1"
  },
  "runtimeSessionRef": "opaque:release-agent-session-493",
  "latestRuntimeInvocationId": "inv-release-05",
  "lastDeliveredConversationVersion": 25,
  "checkpointCompatibility": {
    "agentDefinitionVersion": "12.4",
    "checkpointFormatVersion": "3"
  },
  "capabilities": [
    "STREAM",
    "INTERRUPT_RESUME",
    "CHECKPOINT",
    "CANCEL"
  ],
  "status": "ACTIVE"
}
```

`runtimeSessionRef`是Opaque Reference，即不透明引用：平台可以保存、传回原Runtime和用于审计关联，但不解析其中格式，也不把它当作用户Conversation ID。

Binding还要记录版本和能力，因为恢复旧Session时，平台需要知道：

```text
原Runtime是否仍存在
Agent版本是否兼容
该Runtime是否支持Resume和Cancel
最后向它投影了哪版Conversation
当前Invocation是否仍可恢复
```

Runtime Binding属于Coordinator或专门Binding Registry，不属于Backend Conversation Context。Conversation可以在Binding被清理后继续存在。

这里也对第六篇中的简化表述作一次收紧：为了先解释跨Runtime关联，第六篇曾把Runtime Binding放在“Backend Session侧”；经过后续对Coordinator和协议角色的拆分，本文把权威所有者进一步明确为Coordinator或Binding Registry。它可以与Conversation Context物理同库、由同一个Backend平台团队部署，但二者仍是不同聚合；Backend Session本身只保存Conversation Context。

---

## 7. AgentSession和Checkpoint由对应Runtime保存

Release Runtime内部可以保存：

```json
{
  "agentSession": {
    "agentSessionId": "release-agent-session-493",
    "agent": {
      "agentId": "release-agent",
      "agentVersion": "12.4",
      "toolsetVersion": "release-tools-19"
    },
    "sourceContext": {
      "conversationId": "conv-app-a-20260815",
      "lastProjectedConversationVersion": 25,
      "contextProjectionId": "projection-release-v25"
    },
    "modelContext": {
      "model": "provider/model-version",
      "developerItems": [],
      "providerItems": [],
      "reasoningItems": [],
      "continuationRef": "opaque:provider-continuation"
    },
    "toolState": {
      "toolCalls": [],
      "pendingToolTaskRefs": [],
      "consumedToolResults": []
    },
    "compaction": {
      "summaryVersion": 4,
      "coveredItemSequence": 86,
      "summaryItemRef": "runtime-item://summary-04"
    }
  },
  "invocation": {
    "runtimeInvocationId": "inv-release-05",
    "status": "WAITING_INPUT",
    "runSequence": 31,
    "checkpointRef": "checkpoint-release-31",
    "interruptRefs": [
      "interrupt-release-9x3"
    ]
  },
  "checkpoint": {
    "checkpointId": "checkpoint-release-31",
    "formatVersion": "3",
    "next": [
      "approval_node"
    ],
    "pendingTasks": [],
    "createdAt": "2026-08-15T19:41:00+08:00"
  }
}
```

这个JSON只是Release Runtime内部的规范化示例，不是平台要求所有Runtime实现的统一Schema。

Capacity Runtime可以使用LangGraph Thread和Checkpoint；Database Runtime可以使用Microsoft Agent Framework AgentSession和Workflow Checkpoint；远程Agent可以只暴露A2A `contextId/taskId`。平台通过Adapter把它们映射到统一的Start、Observe、Inspect、Resume和Cancel行为。

AgentSession与Checkpoint属于同一个Runtime边界，却仍有不同生命周期：AgentSession可能跨多次Run保留模型上下文；Checkpoint定位某次Invocation的执行位置。一个AgentSession可以有多次Invocation，一个Invocation也可能产生多个Checkpoint。

Runtime私有状态明确不进入：

```text
Frontend Thread历史
Backend Conversation Schema
Context Projection协议
公共Artifact正文
Interaction Response API
```

这样Runtime才能独立升级、迁移、扩缩容和清理自己的存储。

---

## 8. 一条Chat的ID链应该怎样排列

前几篇多次使用Thread、Conversation和Runtime Session。本篇把映射顺序固定下来：

```text
frontendSessionId
  -> activeFrontendThreadId
      -> conversationId
          -> coordinationRunId
              -> assignmentId
                  -> runtimeBindingId
                      -> opaque runtimeSessionRef
                      -> runtimeInvocationId
```

每个ID回答不同问题。

| ID | 范围 | 示例 |
| --- | --- | --- |
| `frontendSessionId` | 某用户、设备或Web会话的展示状态 | `frontend-session-device-184` |
| `frontendThreadId` | 用户历史列表中的一条Chat | `frontend-thread-app-a-release` |
| `conversationId` | Backend中一条权威Conversation | `conv-app-a-20260815` |
| `coordinationRunId` | 为一个Goal启动的一轮协作 | `coord-run-37` |
| `assignmentId` | 指派给一个Agent的工作 | `asg-capacity-81` |
| `runtimeBindingId` | 平台与Runtime私有Session的绑定 | `binding-capacity-02` |
| `runtimeSessionRef` | 原Runtime管理的私有Session引用 | `opaque:capacity-thread-902` |
| `runtimeInvocationId` | 一次Start/Resume形成的执行 | `inv-capacity-11` |

特别需要避免只写一个模糊的 `threadId`。

```text
frontendThreadId
  是用户产品中的一条Chat

langGraphThreadId
  是LangGraph Checkpointer的恢复指针

a2aContextId
  是远程Agent Server管理的上下文身份
```

三者可以通过Binding关联，但默认不应该字节级相同。即使某个Adapter早期选择复用同一个UUID，也要在Schema中使用带领域前缀的字段，保留未来一对多映射和独立生命周期。

---

## 9. “多个Agent使用同一个Context”到底是什么意思

Session分开后，一个常见担心是：不同Agent还能不能共享同一场对话？

可以，但共享的是同一份权威Conversation Context，不是同一份可变AgentSession。

```mermaid
flowchart LR
    C["Conversation Context v25<br/>Goal、Fact、Decision、Artifact关系"]
    P1["Release Context Projector"]
    P2["Capacity Context Projector"]
    P3["Database Context Projector"]
    A1["Release AgentSession"]
    A2["Capacity AgentSession"]
    A3["Database AgentSession"]

    C --> P1 --> A1
    C --> P2 --> A2
    C --> P3 --> A3
```

Capacity Agent收到的Context Projection可以是：

```json
{
  "contextProjectionId": "projection-capacity-v25",
  "source": {
    "conversationId": "conv-app-a-20260815",
    "conversationVersion": 25,
    "assignmentId": "asg-capacity-81"
  },
  "goal": {
    "type": "CAPACITY_ASSESSMENT",
    "question": "评估lf01是否支持本次5%灰度"
  },
  "facts": {
    "application": "app-a",
    "environment": "production",
    "units": [
      "lf01"
    ],
    "grayPercentage": 5
  },
  "decisions": {
    "changePoolConfig": false
  },
  "artifactRefs": [
    "artifact://traffic-forecast-11"
  ],
  "permissions": {
    "dataScopes": [
      "app-a:capacity:read"
    ]
  },
  "issuedAt": "2026-08-15T19:42:12+08:00"
}
```

Release、Capacity和Database Projection都可以来自Conversation v25，却不必包含相同字段。Context Projector根据Assignment目标、Agent Capability、用户权限、数据等级和Token预算过滤。

Agent完成后也不直接修改Conversation：

```text
AgentSession产生AgentResult
  -> Coordinator/Merge检查baseConversationVersion
  -> 接受、部分接受、拒绝过期或要求冲突处理
  -> Conversation Host顺序提交Fact/Decision/Public Result
```

因此“共享Context”的准确表达是：

> **多个Agent基于同一个Conversation Version的受控投影工作，并通过Result Merge回到同一个Conversation。**

---

## 10. 用户发送一条消息时，三层Session怎样协作

用户在原Chat输入：

> 今晚只发lf01，灰度改成5%，连接池配置先不动。

完整链路是：

```mermaid
sequenceDiagram
    participant U as User
    participant F as Frontend Session Host
    participant C as Conversation Host
    participant O as Coordinator
    participant R as Agent Runtime

    U->>F: SubmitMessage(frontendThreadId, clientMessageId)
    F->>F: 保存Optimistic Input=SUBMITTING
    F->>C: AppendUserMessage(conversationId, expectedVersion, clientMessageId)
    C->>C: 原子提交Message、Decision、Version=25与Outbox
    C-->>F: conversation.message.committed(v25)
    F->>F: Display Message变为STABLE
    C-->>O: conversation.version_advanced(v25)
    O->>O: 重评Goal、Assignment与旧Interaction
    O->>R: Start/Resume(Context Projection v25)
    R->>R: 更新自己的AgentSession与Checkpoint
    R-->>O: Progress / AgentResult
    O->>C: CommitAcceptedResult(expectedConversationVersion)
    C-->>F: conversation.result_committed
    F-->>U: 原Chat更新Activity和正式结论
```

这里存在三个不同的“成功”。

```text
Frontend Accepted
  BFF已经接收客户端请求，可以显示发送中

Conversation Committed
  User Message和Decision已经成为权威事实

Runtime Consumed
  某个Agent已经得到新Context Projection并开始处理
```

前端不能在第一个成功时就显示“所有Agent已经接受新范围”；Conversation提交也不代表每个旧Runtime已经停止。Coordinator需要根据v25撤销旧Assignment、旧Interaction和旧Effect，再给仍需继续的Agent投影Delta。

`clientMessageId`用于跨重试去重。即使浏览器因超时重复提交，Conversation Host也只生成一个Message和一个Version变化。

---

## 11. Runtime Result为什么不能直接变成Chat气泡

Capacity Runtime基于Conversation v24工作。用户随后把发布范围从lf01+lf02改成只发lf01，Conversation已经进入v25。Capacity Result晚到：

```json
{
  "agentResultId": "agent-result-capacity-81-01",
  "assignmentId": "asg-capacity-81",
  "baseConversationVersion": 24,
  "facts": [
    {
      "factKey": "capacity.lf01.safeGrayPercentage",
      "value": 20
    },
    {
      "factKey": "capacity.lf02.safeGrayPercentage",
      "value": 10
    }
  ]
}
```

Frontend Session如果直接消费Runtime Result，会立即显示“lf02支持10%灰度”，与用户新目标冲突。

正确链路是：

```text
Runtime Result
  只是候选结果

Merge Decision
  接受lf01部分
  拒绝已经移出目标的lf02部分

Conversation Commit
  只提交仍有效的lf01 Fact

UI Projection
  生成“lf01容量评估完成，lf02目标已取消”
```

所以Frontend Session的稳定Assistant Message必须引用Conversation Event或Merge Decision；未Merge的Runtime Token和Result最多进入可撤销Activity Preview，不能默认进入长期Transcript。

---

## 12. Interaction怎样跨三层Session

Database Runtime需要确认是否包含连接池变更。它先保存Checkpoint，再发出Interrupt。

```text
Runtime AgentSession / Checkpoint
  保存“我停在哪里”

Interaction Host
  保存“谁需要回答什么、何时失效”

Frontend Session
  保存“卡片怎样显示”

Conversation Context
  回答被接受后，按需保存公开Decision
```

可以用同一个 `interactionId`关联，但四层对象不同：

| 层 | 保存内容 |
| --- | --- |
| Runtime | `interruptRef`、Checkpoint和等待中的Invocation |
| Interaction Host | Interaction Request、Response Schema、Required Actor、Revision、Response、Resume Delivery |
| Frontend Session | 标题、选项、PENDING/ANSWERED投影、卡片Revision |
| Conversation | “本次不修改连接池”这一条公开Decision |

用户点击“不包含”后：

```text
Frontend提交interactionId + response
  -> Interaction Host校验身份、版本和有效期
  -> Conversation提交公开Decision v26
  -> Resume Outbox投递原runtimeInvocationId
  -> Runtime从原Checkpoint继续
  -> Frontend卡片原位变为ANSWERED
```

Frontend Session不能直接把卡片改成已批准；Conversation也不保存Runtime `interruptRef`的内部结构；Runtime不能自行伪造用户Decision。

---

## 13. 页面刷新和Runtime恢复是两条完全不同的链路

### 页面刷新

```mermaid
sequenceDiagram
    participant B as Browser
    participant F as Frontend Session Host
    participant P as UI Projection Store

    B->>F: Connect(frontendThreadId, lastAppliedCursor)
    F->>P: Load events after cursor
    alt Cursor仍在保留窗口
        P-->>F: Delta Events
        F-->>B: Replay Delta并连接Live Stream
    else Cursor过期或Revision缺失
        P-->>F: Latest View Snapshot
        F-->>B: Replace View并从新Cursor继续
    end
```

这条链路不创建Coordination Run、不调用Agent、不重发User Message，也不消费Runtime Checkpoint。

### Runtime恢复

```text
Coordinator读取Runtime Binding
  -> 定位runtimeSessionRef和runtimeInvocationId
  -> Runtime加载Checkpoint
  -> 幂等消费Resume Command或重试事件
  -> AgentSession继续模型与工具循环
```

如果Runtime Session已被清理，平台只能明确降级：

```text
读取当前Conversation Context
  -> 构建新Context Projection
  -> 创建新AgentSession和Invocation
  -> 标记COLD_REHYDRATION
```

冷重建可以恢复业务目标，却无法恢复旧Provider Continuation、私有Reasoning和Tool调用栈。系统不能因为最终用户体验仍在同一个Chat，就声称“原Session完整恢复”。

---

## 14. Frontend Session Host、Conversation Host和Runtime的接口

逻辑拆分要变成稳定Contract，不能只靠开发约定“不要乱写表”。

### Frontend Session Host面向浏览器

```text
GET  /threads
POST /threads
GET  /threads/{frontendThreadId}/snapshot
GET  /threads/{frontendThreadId}/events?afterCursor=...
POST /threads/{frontendThreadId}/messages
POST /interactions/{interactionId}/responses
```

它处理：用户身份、Thread列表、UI Snapshot、Cursor重放、Client Message去重、WebSocket/SSE连接和Frontend Projection。

### Conversation Host提供业务会话Command与Query

```text
AppendUserMessage
CommitDecision
CommitAcceptedResult
AttachArtifactRelation
ReadConversation
ReadConversationEvents
BuildContextProjection
```

所有写Command携带：

```text
conversationId
expectedConversationVersion
idempotencyKey
actorContext
commandPayload
```

Conversation Host是Version和公共事实的唯一提交者。

### Coordinator管理协作

```text
StartCoordinationRun
CreateAssignment
BindRuntime
AcceptRuntimeEvent
MergeAgentResult
Replan
RequestInteraction
CancelAssignment
```

Coordinator不能直接修改Runtime Checkpoint，也不能绕过Conversation Host提交公共Fact。

### Runtime Adapter统一执行行为

```text
start(Assignment, ContextProjection, IdempotencyKey)
observe(RuntimeInvocationId, Cursor)
inspect(RuntimeInvocationId)
resume(RuntimeInvocationId, InterruptRef, Payload, IdempotencyKey)
cancel(RuntimeInvocationId, Reason, IdempotencyKey)
```

不同Runtime保留自己的Session Schema，Adapter只统一外部可观察行为。

---

## 15. 不使用分布式事务，怎样避免半状态

Frontend Session、Conversation和Runtime如果属于不同服务，不可能为每次Token、消息和Tool Call建立一个跨系统数据库事务。可靠性来自各Owner的本地原子提交和幂等Event。

### 用户消息提交

```text
Frontend Session
  保存Optimistic Input=SUBMITTING

Conversation Host本地事务
  Message + Decision + Conversation Version + Outbox Event

Frontend消费Event
  Optimistic Input -> STABLE Display Message
```

Conversation提交失败时，Frontend显示发送失败或允许重试，不能保留一个伪造的稳定User Message。

### Agent Result提交

```text
Runtime本地事务
  AgentResult + Runtime Event Outbox

Coordinator本地事务
  Merge Decision + Conversation Command Outbox

Conversation本地事务
  Accepted Fact/Result + Version + UI/Event Outbox
```

任何Event重复投递，都按稳定 `eventId`、`agentResultId`、`mergeDecisionId`和`idempotencyKey`去重。

### Interaction回答

```text
Interaction Host本地事务
  Human Response + Validation Result + Resume Outbox

Conversation Host
  按需提交公开Decision

Runtime
  幂等消费Resume Command
```

用户回答已经保存但Runtime尚未恢复时，页面可以准确显示“已回答，正在恢复任务”，而不是要求所有服务同时成功后才返回。

### UI Projection

不同后端Event到达顺序可能不同，UI Projector生成自己的 `uiCursor + entityRevision`。Frontend不会按各Runtime的本地时间戳直接排序，也不会因为重复Event生成第二个气泡。

---

## 16. CopilotKit和AG-UI应该放在哪一层

CopilotKit和AG-UI可以大幅减少Frontend Session能力建设，但它们不替代Backend Conversation和Runtime AgentSession。

[CopilotKit Thread & History Lifecycle](https://docs.copilotkit.ai/deepagents/threads-lifecycle)明确区分两层持久化：CopilotKit Thread保存可重放的AG-UI事件历史，Agent框架原生Persistence保存内部State和Checkpoint。Thread的rename、archive和delete不会自动操作LangGraph等原生Store，除非应用显式桥接。

[CopilotKit Rich Threads](https://docs.copilotkit.ai/agent-spec/threads)可以恢复Message、Generative UI、Multimodal Input、Tool Activity、State和Live Run，并提供Thread列表、实时同步和生命周期能力。这与本文Frontend Session的展示连续性高度接近。

[AG-UI Serialization](https://docs.ag-ui.com/concepts/serialization)提供事件流序列化、恢复、分支和压缩：Text Message Chunk可以合并为Message Snapshot，连续State Delta可以压缩为State Snapshot。这适合实现Frontend Event Log和Snapshot。

但接入本文架构时要增加一个限制：

> **只有经过可见性过滤和业务投影的事件才能进入Rich Thread。Runtime支持Tool Event，不代表所有私有Tool Result都应该发送给浏览器。**

能力边界可以表示为：

| 能力 | CopilotKit / AG-UI可直接复用 | 平台仍需实现 |
| --- | --- | --- |
| Thread与历史 | 稳定Thread、历史重放、列表和生命周期 | `frontendThreadId -> conversationId`映射和企业租户策略 |
| Message Streaming | Text Event与Snapshot | 只让Merge后的正式结论进入稳定Transcript |
| Tool/Activity展示 | Tool Activity、State和自定义Renderer | 脱敏、Visibility、跨Runtime Activity聚合 |
| Generative UI | 组件渲染和交互 | 组件白名单、Artifact ACL、副作用授权 |
| HITL | Interrupt/HITL UI Hook和Action回传 | Interaction Actor、有效期、Revision和Resume路由 |
| State同步 | State Snapshot/Delta | 只同步View State，不替代Conversation Fact |
| 断线恢复 | Event Replay与Live Run重连 | 企业Cursor窗口、跨Run Snapshot和缺口检测 |
| 并发控制 | Thread Event锁和同步 | Conversation Version、Branch和Result Merge |
| Runtime接入 | AG-UI Agent连接 | 多Runtime Binding、Context Projection和AgentResult Contract |

因此推荐关系是：

```text
Browser + CopilotKit React
  -> Frontend Session Host / BFF
      -> AG-UI Event Stream
      -> Conversation / Coordination / Interaction UI Projection

Backend Conversation Host
  独立保存Conversation Context

Agent Runtime
  独立保存AgentSession和Checkpoint
```

CopilotKit文档允许把同一个 `threadId`传给框架Checkpointer，也允许建立映射。在单Runtime应用中直接复用ID很方便；在多Runtime平台中，建议保留独立 `frontendThreadId`和多个Opaque Runtime Ref，避免一个前端Thread ID被误认为所有Runtime的全局Session主键。

---

## 17. 三种部署模式怎样选择

逻辑边界明确以后，物理部署仍有三种选择。

### 统一Runtime基建

所有Agent统一使用同一个Runtime产品、语言、Checkpoint基础设施和发布节奏。Conversation Context、Coordination Checkpoint和AgentSession可以物理同置，原生Handoff、Concurrent和Group Chat最容易使用。

但即使物理同置，也应保持：

```text
Conversation Schema != AgentSession Schema
Conversation Version != Runtime Checkpoint Sequence
Conversation Retention != AgentSession Retention
Frontend Projection != Runtime Event Log
```

否则未来更换模型、拆出专业Runtime或独立建设Web Session时，仍要迁移所有用户历史。

### 严格分离

Conversation Host独立保存Conversation Context，各专业Runtime拥有自己的AgentSession和Checkpoint。平台只通过Runtime Binding、Context Projection、AgentResult、Interaction和Resume协议协作。

它适用于：

- 不同团队独立开发专业Agent；
- 同时存在Java、Python、.NET等技术栈；
- Agent Framework、LangGraph、自研Runtime和A2A服务共存；
- 各Runtime需要独立升级、扩缩容和故障隔离；
- 用户历史不能依赖某个Runtime可用性。

代价是需要建设Coordinator、Adapter、可靠Event、Result Merge和兼容测试。

### 混合模式

核心Release、Capacity等Agent使用统一Runtime，充分复用原生Workflow；外部专业团队通过Remote Runtime Binding参与同一Conversation。

```text
Conversation Host
  -> Core Composite Runtime
      -> 内部原生Handoff / Group Chat
  -> Remote Database Runtime
  -> Remote Alarm Runtime
```

外层仍把Core Composite Runtime当作一个Runtime Binding。内部Agent可以共享该Runtime允许共享的Workflow State，但不能因此让外部Runtime或Frontend直接读取其私有Checkpoint。

| 模式 | 建设成本 | Runtime自治 | 原生编排复用 | 长期替换能力 |
| --- | --- | --- | --- | --- |
| 统一Runtime | 低到中 | 低 | 高 | 中，取决于是否保持逻辑边界 |
| 严格分离 | 高 | 高 | 单Runtime内部高，跨Runtime需协议 | 高 |
| 混合模式 | 中 | 中到高 | 核心路径高 | 高，适合渐进迁移 |

大型企业通常不必一次走到严格分离。更重要的是从第一天保留Conversation Owner、Runtime Binding和Opaque Session边界，让物理拆分成为可选动作。

---

## 18. 两个会话团队和多个Runtime团队怎样协作

现实中Frontend Session与Backend Session很可能由两个团队管理，这正是本文要支持的组织边界。

| 角色/团队 | 负责 | 不负责 |
| --- | --- | --- |
| Frontend Session团队 | Thread、History Drawer、Display Message、Activity、Cursor、Snapshot、AG-UI、WebSocket | Conversation Fact、Merge资格、Runtime Checkpoint |
| Backend Conversation团队 | Conversation Version、Public Message、Fact、Decision、Artifact关系、参与者与保留策略 | 页面展开状态、Agent私有消息 |
| Coordination平台团队 | Goal、Assignment、Branch、Ledger、Merge、Runtime Binding | 解释Provider State、直接渲染UI |
| Agent Runtime团队 | AgentSession、Model Loop、Tool Loop、Compaction、Checkpoint、Interrupt | 直接写用户公共历史、签发企业审批 |
| Interaction/Effect团队 | Required Actor、Response、Authorization、真实副作用、审计 | 让前端按钮或模型文本直接成为授权 |

组织边界不要求每个角色都是独立团队。Web平台组可以同时维护Frontend Session Host和Interaction Host，但应使用两个Schema和权限模型；AI平台组可以同时维护Coordinator和统一Runtime，但不应允许Runtime直接UPDATE Conversation表。

跨团队Contract至少需要：

```text
版本化Schema
幂等Command
Event ID与Causation ID
错误与重试语义
权限与租户上下文
兼容窗口和废弃策略
契约测试与回放样例
SLO和责任归属
```

如果接口只传一段自由JSON或让多个团队共享数据库表，组织上已经分组，系统边界仍然没有成立。

---

## 19. 独立生命周期与删除语义

Session拆分以后，删除动作也必须明确Scope。

```text
Clear Browser Preference
  清理草稿、滚动和展开状态

Archive Frontend Thread
  从历史列表隐藏或归档展示入口

Delete Conversation
  按业务和合规策略删除或匿名化公共Conversation

Expire AgentSession
  删除Runtime私有上下文，未来只能冷重建

Delete Checkpoint
  终止无损Resume能力，不等于删除Conversation

Revoke Artifact Grant
  禁止正文读取，仍可保留审计关系

Retain Approval Audit
  即使Conversation正文按策略删除，审批审计仍按合规规则处理
```

Frontend Thread的rename、archive和delete不能默认级联到Runtime Store；Runtime Session TTL到期也不能让用户历史消失。

跨Owner删除应使用显式Command和Deletion Event，例如：

```json
{
  "deletionRequestId": "deletion-9001",
  "scope": "CONVERSATION",
  "conversationId": "conv-app-a-20260815",
  "requestedBy": "user-318",
  "policy": "USER_REQUEST_WITH_AUDIT_RETENTION",
  "targets": [
    "FRONTEND_PROJECTIONS",
    "CONVERSATION_CONTENT",
    "RUNTIME_BINDINGS"
  ],
  "excludedByPolicy": [
    "APPROVAL_AUDIT",
    "EFFECT_AUDIT"
  ]
}
```

每个Owner独立执行并回报结果。不能使用数据库级联删除把安全和生命周期决策隐藏在外键后面。

---

## 20. app-a完整时间线：用户看到什么，各层保存什么

| 时刻 | 用户看到什么 | Frontend Session | Backend Session | Coordinator | Agent Runtime |
| --- | --- | --- | --- | --- | --- |
| 19:30提交需求 | 一条User Message和“正在分析” | Optimistic Message、Activity、Cursor | 提交Goal和User Message，v10→v11 | 创建coord-run-37和Release Assignment | 创建Release AgentSession |
| 19:33动态指派容量 | 原Chat增加“容量评估”Activity | 更新Activity Tree，不切Thread | Conversation事实不因指派而变化 | 创建Capacity Assignment和Binding | 创建Capacity AgentSession |
| 19:36并发查询 | 两个Activity持续更新 | 节流后的Progress Projection | 不保存每次Tool Progress | 跟踪Invocation状态 | 保存Tool Call、Task和Checkpoint |
| 19:39容量完成 | “容量结果待汇总” | Activity进入Result Produced | 尚未提交候选Fact | Merge Capacity Result | 保存AgentResult |
| 19:40结果被接受 | “lf01支持5%灰度” | 生成稳定Message和Artifact View | 提交Fact与Artifact关系，v23→v24 | 保存Merge Decision | Runtime状态不再是事实源 |
| 19:42用户改范围 | 新User Message，旧lf02状态取消 | Message稳定、Activity原位更新 | 提交Decision，v24→v25 | 重评Assignment并撤销相关旧结果 | 各Runtime接收Delta或取消 |
| 19:44数据库提问 | 原Chat出现确认卡 | 保存Interaction View=PENDING | 暂无新Decision | Assignment进入WAITING_INPUT | Database Runtime保存Interrupt和Checkpoint |
| 19:45用户回答 | 卡片变为已回答 | 提交Response后更新View | 提交“不改连接池”Decision，v25→v26 | 发送Resume Command | 恢复原Database Invocation |
| 19:48最终方案 | 一个正式回答和多个Artifact入口 | 折叠Activity，保持同一Thread | 提交Final Public Result，v27 | Goal进入SATISFIED | 各Runtime按策略完成或清理Session |

这个表同时说明：

```text
用户看到一个Chat
  不等于Frontend Session保存所有真相

所有Agent使用同一Conversation
  不等于共享一份AgentSession

Runtime产生结果
  不等于结果已经进入用户历史
```

---

## 21. 怎样验证Session分层真的成立

### 展示与业务隔离

- 用户展开Activity只增加Frontend Revision，不增加Conversation Version；
- Text Stream压缩不修改Conversation Fact；
- Frontend Session丢失可以重建页面；
- 重复UI Event不会产生第二个Display Entity；
- Cursor过期使用Snapshot，不重发用户消息。

### Conversation与Runtime隔离

- Runtime下线时用户仍能打开历史和已合并Artifact；
- Agent执行Compaction不会改写Public Message；
- Runtime Session过期后明确Cold Rehydration；
- Runtime升级Checkpoint Schema不迁移Frontend Session；
- 未Merge的AgentResult不能进入Conversation和稳定Transcript。

### 多Agent与Context

- 多个Agent基于同一个Conversation Version获得不同Context Projection；
- Handoff不改变 `frontendThreadId`和`conversationId`；
- Capacity和Database Agent拥有不同AgentSession；
- 旧baseVersion结果只能被部分接受、拒绝或重新验证；
- 一个Runtime不能读取另一个Runtime的Developer Message和Tool Result。

### Interaction和Effect

- Frontend卡片状态不能直接授权副作用；
- Interaction Response重复提交只产生一次有效Decision和Resume；
- 页面刷新不消费Interrupt；
- Effect执行失败不会回滚已经提交的Frontend Cursor；
- 审批和执行可通过ID链追溯到Conversation、Assignment和Runtime Invocation。

### 权限与生命周期

- 有权读取Chat的用户不一定能读取Artifact正文；
- Frontend API永不返回Runtime Checkpoint和Provider State；
- 删除UI偏好不删除Conversation和AgentSession；
- Runtime TTL不删除用户历史；
- Conversation删除按策略触发各Owner处理，不直接级联清空审批审计。

线上指标可以包括：

```text
frontend_projection_lag
ui_snapshot_rebuild_success_rate
conversation_commit_conflict_rate
context_projection_build_latency
runtime_binding_resolution_failure_rate
cold_rehydration_count
unmerged_result_exposed_count
runtime_private_state_exposed_to_frontend_count
handoff_changed_frontend_thread_count
page_refresh_started_runtime_count
cross_owner_direct_write_violation_count
deletion_propagation_lag
```

其中下面几项应该长期为零：

```text
unmerged_result_exposed_count
runtime_private_state_exposed_to_frontend_count
handoff_changed_frontend_thread_count
page_refresh_started_runtime_count
cross_owner_direct_write_violation_count
```

---

## 22. 本篇与最终总体架构的边界

本文已经确定：

```text
Frontend Session保存哪些View状态
Backend Session为什么只保存Conversation Context
Coordination State和Runtime Binding为什么独立
AgentSession和Checkpoint为什么归Runtime
一个Chat怎样映射到多个AgentSession
三层如何通过Command、Event和Projection协作
不同团队怎样拥有不同状态
统一、分离和混合Runtime模式怎样选择
```

但还没有展开：

```text
这些服务部署几个集群
Registry与Capability Discovery怎样实现
模型和Prompt如何灰度
跨Runtime Trace怎样贯通
每层SLO怎样分配
限流、成本和配额怎样治理
从现有单Agent应用怎样分期迁移
管理层需要决定哪些统一基建
```

这些将在第十五篇的大型Web多Agent总体架构中收口。

---

## 结语

用户说“一条Session”，通常表达的是“请不要让我切换多个Chat和重复说明背景”。这是一项产品要求，不是一项数据库设计要求。

真正支撑这个体验的是三种连续性：

```text
Frontend Session
  让用户刷新以后继续看

Backend Session / Conversation Context
  让所有Agent继续基于共同事实工作

Runtime AgentSession / Checkpoint
  让某个Agent在故障后继续执行
```

三者之间通过：

```text
稳定ID映射
Conversation Version
Context Projection
Assignment与Runtime Binding
AgentResult与Merge Decision
Interaction与Resume Command
UI Event与Cursor
```

形成一条完整链路。

最终需要保留的核心认识是：

> **Frontend Session保存用户怎样继续看，Backend Session保存所有Agent共同承认了什么，AgentSession保存某个Agent怎样继续跑。三者分开，研发团队才能独立演进；通过同一个Conversation和Frontend Thread重新汇合，用户才始终只需要一个Chat页面和一条连续历史记录。**

---

## 参考资料

- [CopilotKit：Thread & History Lifecycle](https://docs.copilotkit.ai/deepagents/threads-lifecycle)
- [CopilotKit：Rich Threads](https://docs.copilotkit.ai/agent-spec/threads)
- [AG-UI：Events](https://docs.ag-ui.com/concepts/events)
- [AG-UI：Serialization](https://docs.ag-ui.com/concepts/serialization)
- [LangGraph：Persistence](https://docs.langchain.com/oss/python/langgraph/persistence)
- [OpenAI Agents SDK：Sessions](https://openai.github.io/openai-agents-python/sessions/)
- [OpenAI Agents SDK：RunState](https://openai.github.io/openai-agents-python/ref/run_state/)
- [Microsoft Agent Framework：AgentSession](https://learn.microsoft.com/en-us/agent-framework/concepts/agents/conversations/session)
- [Microsoft Agent Framework：Handoff Orchestration](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/handoff)
- [A2A Protocol Specification](https://a2a-protocol.org/latest/specification/)
