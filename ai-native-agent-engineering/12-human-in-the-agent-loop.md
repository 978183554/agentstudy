---
title: "AI Native Agent 工程化实战——（12）：Interrupt/Resume——人怎样安全地进入 Agent Loop"
status: Draft
date: 2026-08-15
audience:
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - Web 前后端研发
  - 安全与审批系统研发
description: "从一张已经过期却仍可点击的发布确认卡出发，解释普通聊天消息、结构化 Interaction、Runtime Interrupt 和 Resume 的区别，设计绑定执行版本、操作摘要、审批身份与恢复位置的人机协作控制流，并说明 LangGraph、Microsoft Agent Framework、OpenAI Agents SDK 与 A2A 可以复用和需要平台补齐的部分。"
---

# AI Native Agent 工程化实战——（12）：Interrupt/Resume——人怎样安全地进入 Agent Loop

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第十二篇。上一篇把多个 Runtime 的 Message、Activity、Artifact 和 Interaction 投影到一条 One Chat Timeline；本文继续追问：用户在这条时间线中点下“批准”、选择一个选项或补充一项信息后，平台怎样确认他回答的是哪一个问题、授权的是哪一个版本的操作，又怎样准确恢复那一次已经暂停的 Agent 执行？

还是 app-a 的发布场景。Release Agent 已经生成了一份上线方案：

```text
发布时间：22:00
灰度比例：10%
发布范围：lf01 + lf02
配置变更：修改数据库连接池参数
回滚方式：恢复旧版本和旧配置
```

原 Chat 中出现一张确认卡：

```text
┌ 生产变更审批 ────────────────────────────┐
│ 22:00 开始 10% 灰度，并修改连接池配置    │
│                                           │
│ [批准执行]  [驳回]                        │
└───────────────────────────────────────────┘
```

用户没有马上操作。半小时后，他继续在同一个 Chat 中补充：

> 今晚只发 lf01，灰度改成 5%，连接池配置先不动。

平台根据新要求重新形成了方案。可是用户的另一个浏览器标签页里，还保留着旧确认卡。他在那里点下了“批准执行”。

如果前端只提交：

```json
{
  "approved": true
}
```

后端应该批准什么？

- 批准旧方案，可能发布已经被用户取消的 lf02；
- 把这个 `true` 套到当前最新方案，等于用旧授权批准了用户从未看过的新参数；
- 只把它追加成一条 User Message，正在等待的 Release Agent 未必知道该由谁恢复；
- 重新启动一个 Agent，让它阅读“已批准”，又可能丢失原 Tool Call、Checkpoint 和审批目标。

从界面看，用户只是点了一个按钮；从执行系统看，这已经是一条跨 Frontend Session、Conversation、Coordinator、Runtime 和 Effect Executor 的分布式控制流。

本文的核心结论是：

> **人不是向模型随意补发了一条消息，而是针对一个确定版本的等待点提交了一项经过身份验证的决策；平台验证这项决策仍然有效后，再把它转换成幂等的 Resume Command，送回产生 Interrupt 的那一次 Runtime Invocation。**

---

## 1. Assistant 提问和 Interrupt 看起来相似，生命周期完全不同

下面两句话都可能出现在 Assistant 气泡里：

```text
本次是否包含数据库连接池配置变更？

是否批准执行生产环境发布？
```

但它们不能只被理解为两条自然语言。

普通 Assistant 提问通常只是一次对话内容。用户回复后，应用把新消息加入模型输入，下一轮 Agent Run 可以根据上下文继续。即使前一个 Run 已经结束，也不一定有问题。

Interrupt 的含义则是：

```text
某个执行尚未结束
  + 它在一个确定位置暂停
  + 暂停状态已经持久化
  + 外部必须提供符合契约的输入
  + 输入必须回到这个暂停位置
  + 恢复后继续原来的控制流
```

所以 Interrupt 至少需要回答五个问题：

1. 是谁发起的等待；
2. 等待发生在哪一次执行；
3. 用户需要回答什么 Schema；
4. 谁有权回答，回答在什么条件下有效；
5. 回答后应该恢复谁，而不是重新运行谁。

一个普通问句可以只有 `messageId`。一个可恢复的 Interrupt 还需要 Runtime 侧的暂停身份、平台侧的 Interaction 身份、Conversation 版本和恢复策略。

这也是为什么“把按钮点击转换成一条 User Message”只适合非常简单的补充信息，不足以承载审批、高风险操作和多 Agent 并发等待。

---

## 2. Human-in-the-loop 不等于 Approval

Human-in-the-loop 常被直接翻译成“人工审批”，但人在 Agent Loop 中承担的不止一种角色。

| Interaction 类型 | app-a 示例 | 人提供的是什么 | 恢复前的关键校验 |
| --- | --- | --- | --- |
| `CLARIFICATION` | “本次是否修改连接池？” | 事实或缺失条件 | 回答者是否有资格提供该事实 |
| `SELECTION` | “选择 5% 还是 10% 灰度？” | 业务偏好 | 选项是否仍适用于当前方案 |
| `REVIEW_EDIT` | “请修改灰度步骤” | 对候选产物的修订 | 修订后是否形成了新版本 |
| `APPROVAL` | “是否允许执行生产发布？” | 对确定副作用的授权 | 身份、作用域、操作摘要、资源版本、有效期 |
| `AUTHENTICATION` | “请完成生产权限认证” | 新的身份或凭证状态 | 认证结果是否来自可信认证方 |
| `MANUAL_TAKEOVER` | “转人工执行发布” | 执行控制权转移 | 自动化是否已经停止或冻结 |

它们虽然都可以投影成卡片，但不能共用一个只有 `question` 和 `answer` 的后端对象。

### 补充信息不是授权

用户回答“本次不改连接池”，可以成为新的 Conversation Decision，供后续多个 Agent 使用。它改变的是共享事实。

### 选择不是副作用执行

用户选择“5% 灰度”，只是确定方案参数。Release Agent 还需要重新计算发布批次、观察窗口和回滚阈值，选择本身不等于授权执行。

### 审批必须绑定审批对象

用户批准的是“在特定应用、环境和版本上，以确定参数执行某项操作”，不是抽象地批准某个工具名，更不是在接下来所有 Run 中永久允许 `deploy.production`。

### 认证不是把密钥交给 Agent

认证流程可以让 Effect Executor 获得短期授权引用，但密码、Cookie、Token 和 MFA 结果不能作为普通 Resume Payload 进入 AgentSession。

### 人工接管是所有权变化

用户选择人工接管后，平台应冻结或取消原自动执行权。否则人工正在操作，Agent 也在继续重试，两个执行者可能同时修改生产环境。

所以 Interaction 的 `kind` 不是 UI 样式字段，而是决定验证、持久化、恢复和审计语义的领域字段。

---

## 3. 一次等待跨越六个所有者

前几篇已经把多 Agent 平台拆成不同状态所有者。人进入 Loop 时，这些所有者不会重新合并成一个“大 Session”。

```mermaid
flowchart LR
    U["用户 / 原 Chat"]
    F["Frontend Session Host<br/>Pending Card、Cursor、View"]
    I["Interaction Host<br/>请求、身份策略、回答、有效期"]
    C["Conversation Host<br/>共享事实、用户决定、版本"]
    O["Coordinator<br/>Assignment、等待原因、取消"]
    R["Agent Runtime<br/>AgentSession、Checkpoint、Interrupt"]
    E["Effect Executor<br/>副作用、资源版本、幂等"]

    U --> F
    F --> I
    I --> C
    I --> O
    O --> R
    R --> O
    O --> E
    E --> C
    C --> F
```

每一层保存的内容不同：

| 所有者 | 等待期间保存什么 | 不应该拥有什么 |
| --- | --- | --- |
| Frontend Session Host | Interaction 卡片投影、Pending/Answered 显示状态、UI Cursor | 审批是否合法的最终判断、Runtime Checkpoint |
| Interaction Host | Interaction、回答 Schema、审批人策略、有效期、Response、Resume Outbox | 模型私有消息、完整 AgentSession |
| Conversation Host | 用户公开消息、已经接受的 Decision、Conversation Version | Provider Continuation、Tool 调用栈 |
| Coordinator | Assignment、Runtime Binding、Invocation 状态、等待原因、分支关系 | Runtime 内部 Node State |
| Agent Runtime | 私有 AgentSession、Workflow Checkpoint、Interrupt Ref、恢复值消费状态 | 企业 Conversation 的最终事实、前端历史列表 |
| Effect Executor | Effect Proposal、授权状态、资源版本、幂等执行结果 | 把模型输出直接当作授权 |

从用户视角，它们共同维持一条 Chat；从工程视角，它们是生命周期和权限完全不同的状态。

这条边界尤其重要：Runtime 的 Checkpoint 证明“程序可以从哪里继续”，Interaction 的审批记录证明“哪个人对什么操作作出了什么决定”。前者不能替代后者。

---

## 4. 用户究竟回答了哪一次执行

一次动态多 Agent 协作中，可能同时存在多个等待：

```text
Conversation conv-app-a
└── Coordination Run coord-37
    ├── Assignment asg-capacity-81
    │   └── Runtime Invocation inv-capacity-01
    │       └── Interrupt：确认扩容数量
    ├── Assignment asg-database-93
    │   └── Runtime Invocation inv-database-02
    │       └── Interrupt：补充连接池变更范围
    └── Assignment asg-release-97
        └── Runtime Invocation inv-release-05
            └── Interrupt：审批生产发布
```

所以需要一条稳定的身份链：

```text
conversationId
  -> coordinationRunId
  -> assignmentId / branchId
  -> runtimeBindingId
  -> runtimeInvocationId
  -> interruptRef
  -> interactionId
  -> interactionResponseId
  -> resumeCommandId
```

它们不能互相替代：

- `conversationId` 表示用户的一条连续业务对话，范围太大，无法定位暂停点；
- `assignmentId` 表示一次专业任务，但一次任务内可能多次等待；
- `runtimeInvocationId` 表示一次执行，但一次执行可能并发产生多个 Interrupt；
- `interruptRef` 是 Runtime 内部恢复身份，不应该直接暴露给浏览器；
- `interactionId` 是平台给用户操作的稳定身份；
- `interactionResponseId` 用于审计并去重人的回答；
- `resumeCommandId` 用于在不可靠网络中幂等投递恢复命令。

浏览器通常只需要提交 `interactionId`、`interactionRevision`、回答内容和客户端幂等键。Interaction Host 根据服务端记录解析 Runtime Binding 和 Interrupt Ref。这样用户不能通过篡改前端请求，随意指定另一个 Runtime Checkpoint。

---

## 5. Interaction Request 是控制信封，不是 Prompt 原文

以旧版发布方案的审批为例，平台侧 Interaction 可以表示为：

```json
{
  "interactionId": "int-release-20260815-001",
  "interactionRevision": 1,
  "tenantId": "tenant-sre",
  "conversationRef": {
    "conversationId": "conv-app-a-release",
    "requestedAtVersion": 24
  },
  "coordinationRunId": "coord-run-37",
  "assignmentId": "asg-release-97",
  "source": {
    "runtimeBindingId": "binding-release-04",
    "runtimeInvocationId": "inv-release-05",
    "interruptRef": "opaque:runtime-interrupt-9x3"
  },
  "kind": "APPROVAL",
  "prompt": {
    "title": "确认执行 app-a 生产灰度",
    "summary": "22:00 开始 10% 灰度，范围为 lf01 + lf02，并修改连接池配置",
    "riskSummary": "涉及生产发布和在线配置变更"
  },
  "responseSchema": {
    "type": "object",
    "required": ["decision"],
    "properties": {
      "decision": {
        "type": "string",
        "enum": ["APPROVE", "REJECT"]
      },
      "reason": {
        "type": "string",
        "maxLength": 500
      }
    }
  },
  "requiredActor": {
    "roles": ["release-owner", "sre-oncall"],
    "approvalCount": 2,
    "separationOfDuties": true,
    "scopes": ["app-a:production:deploy"]
  },
  "approvalTarget": {
    "effectProposalId": "effect-release-301",
    "operation": "deploy.production",
    "normalizedArguments": {
      "application": "app-a",
      "environment": "production",
      "units": ["lf01", "lf02"],
      "grayPercentage": 10,
      "changePoolConfig": true
    },
    "argumentsDigest": "sha256:plan-v1-digest",
    "resourceVersions": {
      "releasePlan": "plan-7",
      "applicationConfig": "config-103"
    },
    "riskLevel": "HIGH",
    "evidenceRefs": [
      "artifact://change-impact-11",
      "artifact://capacity-report-19",
      "artifact://rollback-plan-07"
    ]
  },
  "validity": {
    "notBefore": "2026-08-15T19:30:00+08:00",
    "expiresAt": "2026-08-15T22:00:00+08:00",
    "invalidateWhen": [
      "APPROVAL_TARGET_CHANGED",
      "ASSIGNMENT_CANCELLED",
      "RESOURCE_VERSION_CHANGED",
      "ACTOR_SCOPE_REVOKED"
    ]
  },
  "resumePolicy": {
    "sameRuntimeInvocation": true,
    "allowColdRestart": false,
    "delivery": "AT_LEAST_ONCE"
  },
  "status": "PENDING",
  "createdAt": "2026-08-15T19:30:00+08:00"
}
```

这个对象看起来比一句“是否批准”复杂很多，因为它必须在几小时后仍能独立回答：

```text
用户当时看到了什么
谁可以回答
几个人回答才算完成
批准的具体操作是什么
审批基于哪些证据和资源版本
什么时候自动失效
回答应该恢复哪个执行
```

其中 `prompt` 是给人阅读的展示信息，`approvalTarget` 才是机器验证的审批对象。不能只对自然语言计算哈希，因为同一句话可能隐藏不同参数，同一组参数也可能使用不同文案。平台应该对经过 Schema 规范化的操作名称、参数、目标资源和关键版本计算 `argumentsDigest`。

---

## 6. Approval Target 需要 Action Digest，也需要 Resource Version

只绑定 Tool Call ID 仍然不够。

假设 `toolCallId=call-17` 对应：

```json
{
  "tool": "deploy.production",
  "arguments": {
    "application": "app-a",
    "grayPercentage": 10
  }
}
```

等待期间，Agent 或用户把参数修改成 5%。如果系统原地更新同一个 Tool Call，而审批记录仍只引用 `call-17`，旧批准就可能落到新参数上。

所以审批至少要绑定：

```text
Operation Identity
  deploy.production

Normalized Arguments
  排序、默认值展开、单位统一后的参数

Arguments Digest
  对确定操作内容的不可变摘要

Resource Identity and Version
  app-a、production、releasePlan=7、config=103
```

为什么还要资源版本？因为参数没变，现实世界也可能变了。

用户批准时 app-a 运行的是 `v5.2.0`，配置版本是 103。执行前，另一个发布流程已经把应用升级到 `v5.2.1`、配置改成 104。此时相同的“回滚到旧配置”可能已经指向不同对象。

因此执行前应该重新检查：

```text
当前资源版本 == 审批所见资源版本
```

不满足时，Effect 进入 `PRECONDITION_FAILED`，重新分析并申请新批准，而不是让 Agent自行解释“应该差不多”。

这可以理解为审批的 Read Set：人做决定时依赖了哪些事实和资源版本。Conversation 后来出现新消息，不一定全部导致审批失效；只有与这个 Read Set 或 Approval Target 相关的变化才需要撤销或重新确认。

---

## 7. Human Response 是经过验证的领域决定

用户点击按钮后，浏览器提交的请求可以是：

```json
{
  "interactionId": "int-release-20260815-001",
  "interactionRevision": 1,
  "clientResponseId": "client-response-tab7-001",
  "observedConversationVersion": 24,
  "answer": {
    "decision": "APPROVE",
    "reason": "同意按当前方案灰度"
  }
}
```

服务端不能把这段 JSON 直接转交 Runtime。它要先从认证上下文中补齐并验证：

```json
{
  "interactionResponseId": "response-release-501",
  "interactionId": "int-release-20260815-001",
  "interactionRevision": 1,
  "clientResponseId": "client-response-tab7-001",
  "answeredBy": {
    "principalId": "user-318",
    "tenantId": "tenant-sre",
    "rolesAtDecision": ["release-owner"],
    "scopesAtDecision": ["app-a:production:deploy"],
    "authenticationContextRef": "auth-context://mfa-778"
  },
  "answer": {
    "decision": "APPROVE",
    "reason": "同意按当前方案灰度"
  },
  "observedConversationVersion": 24,
  "validation": {
    "status": "ACCEPTED",
    "validatedArgumentsDigest": "sha256:plan-v1-digest",
    "validatedResourceVersions": {
      "releasePlan": "plan-7",
      "applicationConfig": "config-103"
    }
  },
  "submittedAt": "2026-08-15T19:41:12.102+08:00"
}
```

服务端验证顺序至少包括：

1. Interaction 属于当前租户和 Conversation；
2. `interactionRevision` 仍是用户看到的版本；
3. Interaction 仍处于 `PENDING`，没有过期、撤销或被其他响应完成；
4. 当前身份满足角色、Scope、双人审批和职责分离要求；
5. 回答符合 `responseSchema`；
6. Assignment 和 Runtime Invocation 仍允许恢复；
7. Approval Target 的操作摘要没有变化；
8. 高风险操作依赖的资源版本仍满足策略；
9. `clientResponseId` 没有被用于另一个请求；
10. 记录决策时使用服务端时间，而不是浏览器时间。

普通 Clarification 可以在验证后提交为 Conversation Decision。Approval 则除了记录 Conversation 中“谁批准了什么”，还要生成受限的授权结果，供 Resume 和 Effect Executor 使用。

浏览器中的绿色“已批准”只是一种 View Projection。它没有权威性；服务端成功提交 Response 后，Frontend Session 才通过新的 UI Event 把卡片更新为已回答。

---

## 8. Resume Command 只负责恢复，不应该成为万能消息

Interaction Response 被接受后，平台生成一条面向 Runtime Adapter 的命令：

```json
{
  "resumeCommandId": "resume-release-701",
  "idempotencyKey": "resume:int-release-20260815-001:revision-1",
  "conversationId": "conv-app-a-release",
  "coordinationRunId": "coord-run-37",
  "assignmentId": "asg-release-97",
  "runtimeBindingId": "binding-release-04",
  "runtimeInvocationId": "inv-release-05",
  "interruptRef": "opaque:runtime-interrupt-9x3",
  "interactionId": "int-release-20260815-001",
  "interactionResponseId": "response-release-501",
  "resumePayload": {
    "kind": "APPROVAL_DECISION",
    "decision": "APPROVE",
    "effectProposalId": "effect-release-301",
    "argumentsDigest": "sha256:plan-v1-digest",
    "authorizationRef": "authorization://effect-release-301/grant-18"
  },
  "runtimeCompatibility": {
    "runtimeType": "openai-agents",
    "agentDefinitionVersion": "release-agent-12.4",
    "checkpointFormatVersion": "3"
  },
  "createdAt": "2026-08-15T19:41:12.200+08:00"
}
```

Resume Command 的职责很窄：

```text
把已经验证的回答
送回已经确定的暂停点
并保证重复投递不会重复消费
```

它不负责重新决定审批是否合法，也不允许 Runtime收到一个 `APPROVE` 后修改 Tool 参数再继续执行。Runtime恢复后仍应检查 `effectProposalId` 和 `argumentsDigest`，Effect Executor在真正产生副作用前还要检查授权和资源前置条件。

`authorizationRef` 是 Tool Bridge与 Effect Executor之间使用的服务端能力引用，不应该被序列化成模型可见的 Tool Message、Prompt或普通 AgentSession内容。模型只需要知道“审批已通过，可以继续尝试受控操作”；真正能否执行仍由服务端引用和策略决定。

不同 Runtime Adapter 可以把同一条平台命令映射为不同原生操作：

| Runtime | Resume Adapter 的映射 |
| --- | --- |
| LangGraph | 使用原 `thread_id` 和 `Command(resume=...)` 恢复对应 Interrupt |
| Microsoft Agent Framework | 为原 `RequestInfoEvent` 创建 Response，或在恢复 Checkpoint时传入 `responses` |
| OpenAI Agents SDK | 在原 `RunState` 上批准或拒绝对应 Interruption，恢复原顶层 Agent Run |
| A2A Remote Agent | 向原 `taskId/contextId` 发送后续 Message，使 `INPUT_REQUIRED` 或 `AUTH_REQUIRED` Task继续 |
| 自研 Runtime | 调用版本化的 `resume(runtimeInvocationId, interruptRef, payload)` 接口 |

平台协议统一的是“恢复哪次执行、回答什么、怎样去重”，不是强迫所有 Runtime使用同一种 Checkpoint格式。

---

## 9. 一次可靠的 Interrupt/Resume 怎样落库和投递

完整流程可以表示为：

```mermaid
sequenceDiagram
    participant R as Agent Runtime
    participant O as Coordinator
    participant I as Interaction Host
    participant P as UI Projector / Frontend Session
    participant U as User
    participant E as Effect Executor

    R->>R: 保存AgentSession与Checkpoint
    R->>O: runtime.input_required(interruptRef)
    O->>I: CreateInteraction(runtime refs, policy, target)
    I->>I: 原子保存Interaction与UI Outbox
    I-->>P: interaction.opened
    P-->>U: 原Chat显示Pending Card

    U->>I: SubmitResponse(interactionId, revision, answer)
    I->>I: 身份、版本、摘要、有效期与幂等校验
    I->>I: 原子保存Response与Resume Outbox
    I-->>P: interaction.answered
    I->>O: ResumeRequested(resumeCommandId)
    O->>R: Resume(original invocation, interruptRef, payload)
    R->>R: 幂等消费Response并恢复原执行

    R->>E: Execute(effectProposalId, authorizationRef)
    E->>E: 再检资源版本与幂等键
    E-->>O: EffectResult
    O-->>P: Activity / Result / Effect Projection
    P-->>U: 原卡片更新，原Chat继续输出结果
```

几个关键提交边界需要单独说明。

### Runtime 先保存暂停状态，再宣布等待

如果 Runtime先发出 `input_required`，随后保存 Checkpoint失败，用户会看到一张永远无法恢复的卡片。

正确顺序是 Runtime先持久化 AgentSession和 Checkpoint，再以稳定 `interruptRef` 发出事件。事件重复发送时，Interaction Host按 Runtime身份去重。

### Interaction 与 UI Outbox 一起提交

Interaction已经存在但 UI Event发布失败，Outbox可以重试。不能因为消息队列短暂失败，就让 Runtime一直等待一张用户永远看不到的卡。

### Response 与 Resume Outbox 一起提交

用户回答一旦被接受，就先成为持久事实，再异步可靠地投递 Resume。网络失败时重复投递同一个 `resumeCommandId`，而不是要求用户再点一次。

### Effect执行使用独立幂等键

Resume被重复投递，不应重复执行发布。Effect Executor按 `effectProposalId + authorizationRevision` 或业务幂等键拒绝第二次副作用。

这里通常只能实现业务意义上的 effectively-once：底层网络仍可能至少一次投递，但稳定身份、状态查询和幂等效果让最终只产生一次有效业务结果。

---

## 10. 为什么不能只给 Run 加一个 `WAITING_HUMAN` 状态

状态多不是为了把架构画得复杂，而是现实中每一步都可能独立成功或失败。

假设用户已经点击批准：

```text
Interaction Response 已保存
UI 已显示“已批准”
Resume消息发送超时
Runtime仍停在原Checkpoint
Effect尚未执行
```

如果只有一个统一状态，系统应该标记为 `APPROVED`、`WAITING`、`FAILED` 还是 `RUNNING`？每一个答案都只描述了部分事实。

因此更适合保留几组正交状态。

### Interaction状态

```text
PENDING
  -> ANSWERED
  -> EXPIRED
  -> REVOKED
  -> CANCELLED
```

它回答：用户还能不能处理这张请求。

上一篇协议总览为了表达端到端进度，把 `ANSWERED -> DELIVERED -> CONSUMED`画在一条粗粒度 Interaction状态线上。深入到实现后，这三步必须拆成 Interaction、Response和 Resume Delivery三个聚合；否则“用户已经回答，但恢复消息尚未送达”仍然无法单独重试和观测。

### Response处理状态

```text
RECEIVED
  -> VALIDATED
  -> ACCEPTED
  -> REJECTED_INVALID
  -> REJECTED_UNAUTHORIZED
  -> REJECTED_STALE
```

它回答：这次提交是否成为有效决定。审计系统可以保留越权和过期提交，而不把它们算作合法回答。

### Resume Delivery状态

```text
PENDING
  -> DELIVERED
  -> CONSUMED
  -> RETRYING
  -> FAILED_PERMANENTLY
```

它回答：有效回答是否已经到达并被原 Runtime消费。

### Runtime Invocation状态

```text
RUNNING
  -> WAITING(reason=HUMAN_INPUT)
  -> RUNNING
  -> COMPLETED | FAILED | CANCELLED
```

它回答：Agent执行本身走到哪里。

### Effect状态

```text
PROPOSED
  -> AUTHORIZED
  -> EXECUTING
  -> SUCCEEDED
  -> FAILED
  -> PRECONDITION_FAILED
  -> AUTHORIZATION_REVOKED
```

它回答：现实世界的副作用是否已经得到授权和执行。

一次用户点击可能导致：

```text
Interaction = ANSWERED
Response = ACCEPTED
Resume Delivery = RETRYING
Runtime Invocation = WAITING
Effect = AUTHORIZED
```

这不是矛盾，而是一次可以继续恢复的中间状态。前端可以准确显示：

> 审批已通过，正在恢复发布任务，尚未执行生产变更。

而不是只显示一个容易误导的“已完成”。

---

## 11. Conversation 前进了，不代表所有 Interaction 都失效

旧卡片问题很容易让人选择一个过度保守的规则：

```text
currentConversationVersion != requestedAtVersion
  -> 所有Interaction全部失效
```

这样虽然安全，却会让并发 Agent几乎无法工作。

Capacity Agent询问“预计峰值 QPS是多少”，用户随后和 Alarm Agent讨论了一条无关告警。Conversation从 v24前进到 v27，容量问题仍然可以回答。

真正应该比较的是 Interaction依赖的 Read Set：

```json
{
  "readSet": {
    "conversationFacts": [
      {
        "factKey": "release.application",
        "version": 11
      },
      {
        "factKey": "release.units",
        "version": 8
      },
      {
        "factKey": "release.grayPercentage",
        "version": 4
      }
    ],
    "resources": {
      "releasePlan": "plan-7",
      "applicationConfig": "config-103"
    }
  }
}
```

可以建立分级策略：

| 变化 | Clarification | Selection | Approval |
| --- | --- | --- | --- |
| 无关 Conversation消息 | 通常仍有效 | 通常仍有效 | 通常仍有效 |
| 回答对象被删除 | 撤销 | 撤销 | 撤销 |
| 方案展示文字修正，参数不变 | 通常仍有效 | 视策略 | 低风险可保留，高风险重新确认 |
| 操作参数变化 | 重新提问或重算 | 旧选择失效 | 必须撤销旧审批 |
| 目标资源版本变化 | 视问题而定 | 重新计算选项 | 执行前失败关闭 |
| Assignment取消 | 撤销 | 撤销 | 撤销授权 |
| 审批人Scope被回收 | 不一定影响事实 | 不一定影响选择 | 撤销未消费授权或阻止执行 |

当 app-a从 `10% + lf01/lf02 + 修改连接池` 变为 `5% + lf01 + 不改连接池` 时，Approval Target和 Digest都改变。旧卡片应立即投影为：

```text
已失效：发布范围和配置变更内容已经调整
```

用户点击旧标签页中的按钮时，服务端返回 `INTERACTION_SUPERSEDED`，并指向新 Interaction。不能悄悄把旧回答应用到新卡片。

---

## 12. 多 Agent 并发等待时，人不是一个全局锁

同一个 Coordination Run中，三个 Agent可以同时需要人类输入：

```text
Capacity Agent
  等待选择扩容2台还是4台

Database Agent
  等待确认是否修改连接池

Release Agent
  等待最终生产审批
```

错误做法是给整个 Conversation增加一个全局 `WAITING_USER`：用户回答其中一项后，无法判断另两项是否也应恢复；所有 Agent互相阻塞，前端也只能显示一句含糊的“等待用户”。

更合适的关系是：

```text
Conversation继续可写
Coordination Run包含多个Assignment
每个Runtime Invocation可以有0到N个Interrupt
每个Interrupt映射一个稳定Interaction
每个Interaction独立回答、过期、撤销和恢复
```

前端仍然在原 Chat 中展示，但可以按用户目标归组：

```text
形成 app-a 发布方案
├── 容量评估：等待选择       [2台] [4台]
├── 数据库评估：等待补充     [修改] [不修改]
└── 发布执行：尚未具备审批条件
```

最终生产 Approval 不应在证据尚未齐全时提前变成可批准状态。它可以先显示为 `BLOCKED_BY_DEPENDENCY`，直到容量和数据库分支合并、Effect Proposal稳定后再进入 `PENDING`。

并发 Interaction还要区分两种关系：

### 多个独立问题

每个回答只恢复自己的 Interrupt。LangGraph等 Runtime也允许并行分支产生多个 Interrupt，并通过 Interrupt ID与不同恢复值配对。

### 一个问题需要多人批准

这是一个 Approval Interaction下的 Quorum，而不是三个相互独立的问题。例如生产高风险变更需要 Release Owner和 SRE分别批准。前两次 Response都进入同一个 Approval集合，达到人数和职责分离条件后才生成授权。

如果一名用户同时拥有两个角色，`separationOfDuties=true` 时也只能贡献一份有效批准。

---

## 13. 嵌套 Agent 的 Interrupt 应该向外冒泡

多 Agent协作不一定都由外层 Coordinator直接调用。Release Agent可能把 Capacity Agent作为 Tool使用，Capacity Agent又调用一个需要审批的扩容 Tool：

```text
Top-level Release Run
└── Capacity Agent as Tool
    └── scale_out Tool
        └── Interrupt
```

平台不应该跳过外层 Runtime，直接找到 Capacity Agent的内部 Session并恢复。这样会破坏 Runtime自己的调用栈、聚合状态和异常处理。

正确抽象是：

```text
内部Interrupt
  -> 由Runtime向外层Run暴露为Pending Interruption
  -> 平台创建Interaction
  -> 人的Response回到外层Runtime Invocation
  -> Runtime再把恢复值路由到内部调用
```

[OpenAI Agents SDK 的 HITL文档](https://openai.github.io/openai-agents-python/human_in_the_loop/)明确采用这种做法：Handoff或嵌套 `Agent.as_tool()`内部产生的审批仍然暴露在外层 Run的 `interruptions` 中，应用在外层 `RunState` 上批准或拒绝，并恢复原顶层 Agent。

这个实现细节支持了前文的一个重要边界：平台负责恢复 Runtime Binding，Runtime负责恢复自己的内部 Agent调用关系。

---

## 14. 驳回、编辑、取消和人工接管不是同一种失败

### 驳回应该成为结构化结果

用户驳回“执行生产发布”，不代表 Agent Runtime故障。它可以作为 Tool Result或 Interaction Result回到原 Run：

```json
{
  "kind": "APPROVAL_DECISION",
  "decision": "REJECT",
  "reasonCode": "ROLLBACK_EVIDENCE_MISSING",
  "reason": "缺少回滚演练记录，请补充后重新申请"
}
```

Agent可以根据理由补充证据、生成新 Effect Proposal，再创建新的 Interaction。

平台还要检测无进展循环：如果 Agent不修改方案就反复申请同一 Digest的审批，Coordinator应停止自动循环并请求重新规划或人工处理。

### 编辑会生成新对象

用户把灰度比例从10%编辑为5%时，不应原地修改已批准或待批准的 Effect：

```text
effect-v1 / digest-v1 -> SUPERSEDED
effect-v2 / digest-v2 -> PROPOSED
approval-v2           -> PENDING
```

这让审计记录能够说明人看到了哪版内容，也防止“先批准、后改参数”。

### 取消有不同作用域

```text
Cancel Interaction
  不再等待这个问题，但不一定取消整个Assignment

Cancel Assignment
  停止某个专业Agent任务，并撤销它产生的Pending Interaction

Cancel Coordination Run
  停止本轮目标的全部未完成分支

Cancel Effect
  阻止尚未开始的副作用，或对进行中的副作用发起取消
```

它们不能都映射成一条 `cancel=true`。

### 人工接管要建立执行锁

转人工后，平台至少要记录：

```text
takeoverOwner
takeoverStartedAt
automationLease = REVOKED
lastKnownRuntimeState
manualActions / evidence
returnToAutomationPolicy
```

人工完成或交回控制时，Agent不能直接从旧 Checkpoint继续假设世界没有变化。Coordinator应基于人工产生的结果创建新的 Context Projection，必要时启动新 Invocation，而不是复用旧副作用授权。

---

## 15. Interrupt 前后的副作用为什么必须幂等

开发者可能直觉地认为：程序从 Interrupt下一行继续，所以前面的代码不会重跑。不同 Runtime并不一定提供这种语义。

[LangGraph Interrupt文档](https://docs.langchain.com/oss/python/langgraph/interrupts)说明，图需要持久 Checkpointer和稳定 `thread_id`；恢复时使用相同 `thread_id`以及 `Command(resume=...)`。更重要的是，恢复会从包含 `interrupt()` 的 Node开头重新执行，因此 Interrupt之前的副作用必须幂等。

例如下面的逻辑存在风险：

```python
audit_id = create_external_audit_record(plan)
approved = interrupt({"auditId": audit_id, "plan": plan})

if approved:
    execute_release(plan)
```

恢复时如果 Node重新运行，`create_external_audit_record` 可能再次创建一条记录。

安全做法包括：

```text
把副作用放到Interrupt之后

或

使用稳定effectProposalId作为幂等键

或

在单独Node中提交副作用并保存结果，再进入Approval Node
```

同理，恢复调用本身也必须幂等。客户端超时只代表没有收到响应，不代表 Runtime没有消费 Resume。重试时必须查询或提交相同 `resumeCommandId`，不能生成第二份授权和第二个 Run。

---

## 16. 长时间等待意味着要给暂停状态做版本管理

一次审批可能等待几分钟，也可能跨越周末。等待期间会发生：

- Agent Prompt升级；
- Tool Schema增加或删除字段；
- Runtime SDK升级；
- 模型切换；
- Provider Continuation过期；
- Checkpoint序列化格式变化；
- Agent Registry将该版本下线；
- 运行时所需凭证轮换。

所以 Runtime Binding除了 `runtimeSessionRef`，还要记录恢复兼容信息：

```json
{
  "runtimeBindingId": "binding-release-04",
  "runtimeType": "openai-agents",
  "runtimeVersion": "2.8.1",
  "agentDefinitionId": "release-agent",
  "agentDefinitionVersion": "12.4",
  "toolsetVersion": "release-tools-19",
  "checkpointFormatVersion": "3",
  "runtimeSessionRef": "opaque:session-493",
  "runtimeStateRef": "opaque:run-state-928"
}
```

[OpenAI Agents SDK文档](https://openai.github.io/openai-agents-python/human_in_the_loop/)把 `RunState`设计成可序列化的持久运行状态，并建议为长时间 Pending的工作同时保存 Agent定义或 SDK版本标记，以便恢复时路由到兼容代码。文档还提醒，序列化状态可能包含应用 Context、Tool Input、Trace元数据和 SDK运行信息，因此应该把它当作敏感持久数据，而不是随意交给浏览器。

恢复策略可以分成三类：

```text
COMPATIBLE_RESUME
  原版本仍可运行，直接恢复

EXPLICIT_MIGRATION
  有经过测试的Checkpoint迁移器，转换后恢复

REVALIDATE_AND_RESTART
  旧状态无法安全恢复，撤销旧Interaction和授权，基于当前Conversation重新执行
```

第三种情况不能伪装成“继续原 Run”。新 Invocation必须有新身份，旧审批是否还能复用由 Approval Target和策略重新判断；高风险Effect通常要求重新审批。

---

## 17. 现有 Runtime 已经实现了什么共性

主流 Runtime的 API名称不同，但围绕人机等待已经出现稳定的共同模式：

```text
声明一个暂停点
  -> 持久化Runtime内部状态
  -> 暴露Pending Request
  -> 外部提供与Request配对的Response
  -> 恢复原执行
```

### LangGraph：Interrupt + Checkpointer + Thread ID

[LangGraph Interrupt](https://docs.langchain.com/oss/python/langgraph/interrupts)允许在 Node中动态调用 `interrupt()`，用 Checkpointer保存图状态，通过相同 `thread_id`和 `Command(resume=...)`恢复。并行分支可以产生多个带 ID的 Interrupt，恢复时将不同 ID映射到不同值。

它证明 Runtime需要稳定暂停身份和持久状态；它不负责判断企业中的用户是否有权批准 app-a生产发布。

### Microsoft Agent Framework：Request/Response + Checkpoint

[Microsoft Agent Framework Human-in-the-loop](https://learn.microsoft.com/en-us/agent-framework/workflows/human-in-the-loop)使用 `RequestPort`或 `request_info()`产生 `RequestInfoEvent`，收到外部 Response后自动路由回发起请求的 Executor。Checkpoint会一并保存 Pending Request，恢复时可以重新发出请求，也可以带着 `checkpoint_id`和 `responses`继续运行。

Tool Approval可以复用同一套 Request/Response机制；而 Sequential、Concurrent和 Group Chat等编排并不会天然在任意位置等待自由文本输入，需要显式增加 RequestPort或自定义 Workflow。这个差异说明“Runtime支持 HITL”不等于“任何 Workflow都会自动拥有完整的人机控制流”。

### OpenAI Agents SDK：Interruption + RunState

[OpenAI Agents SDK Human-in-the-loop](https://openai.github.io/openai-agents-python/human_in_the_loop/)让 Tool通过 `needs_approval`声明审批要求。Run暂停后，Pending Tool Call出现在 `interruptions`中；应用把结果转换为 `RunState`，对具体 Interruption执行 `approve`或 `reject`，再恢复原顶层 Agent。

审批默认绑定具体 Call ID；也可以在同一个 Run范围内做“后续总是批准/驳回”的粘性决定。平台若使用类似能力，必须继续限制 Tool身份、Runtime Binding、Run和用户Scope，不能把一次局部信任升级为跨 Conversation的永久授权。

### A2A：远程 Task 的 Input Required

[A2A规范](https://a2a-protocol.org/latest/specification/)为远程 Task定义了 `TASK_STATE_INPUT_REQUIRED`和 `TASK_STATE_AUTH_REQUIRED`等中断状态；处于 Input Required时，调用方可以使用相同 `taskId/contextId`发送后续 Message并继续原 Task。

它适合成为 Remote Runtime Binding：告诉外层平台远程任务仍未完成并需要输入。但 A2A Task状态本身不等于平台 Interaction。规范也明确说明，`TASK_STATE_AUTH_REQUIRED`只表示还需要授权，并不定义该授权的作用域、表示方式、有效期和撤销语义。这些企业审批语义，以及 Action Digest、Conversation Version、Frontend Thread和跨多个 Runtime的统一等待列表，仍需要平台层补充。

---

## 18. 可以复用 Runtime 的暂停能力，平台仍要补一层 Interaction

把上面的共性放在一起，可以得到清晰的能力边界：

| 能力 | Runtime通常可以提供 | Conversation平台需要补充 |
| --- | --- | --- |
| 暂停执行 | Interrupt、Request、Interruption、Task State | 统一识别不同Runtime的等待原因 |
| 保存内部状态 | Checkpoint、RunState、AgentSession | 记录Binding、版本和存储责任人 |
| 定位恢复点 | thread ID、request ID、call ID、task ID | 生成稳定Interaction并隐藏内部引用 |
| 接收恢复值 | Resume Command或Response | 验证回答Schema、身份、权限和有效期 |
| Tool审批 | 针对一次Tool Call暂停 | 绑定企业Effect、资源版本和风险策略 |
| 多个Pending请求 | Runtime内按ID区分 | 在同一Conversation中跨Runtime归组展示 |
| 驳回后继续 | 返回拒绝结果给Agent | 防止重复申请和越权升级 |
| 恢复原Run | Runtime内部控制流 | 保证Conversation、Assignment和Merge仍有效 |
| 审计 | Runtime Log或Trace | 保存谁在何时基于什么证据批准了什么 |

因此推荐的接入契约不是让 Runtime把完整 Checkpoint上交平台，而是让 Adapter实现一个小而稳定的接口：

```text
start(Assignment, ContextProjection) -> RuntimeInvocation

observe(runtimeInvocationId, cursor) -> RuntimeEventStream

resume(runtimeInvocationId, interruptRef, payload, idempotencyKey)
  -> ResumeReceipt

cancel(runtimeInvocationId, reason, idempotencyKey)
  -> CancelReceipt

inspect(runtimeInvocationId)
  -> InvocationStatus
```

Runtime继续拥有 AgentSession和Checkpoint。平台保存不透明 Reference、Interaction和业务审计。这样既能复用不同开源 Runtime的原生恢复能力，也不需要把企业审批安全寄托在某个框架的内存对象上。

---

## 19. 几个最容易漏掉的崩溃窗口

### Checkpoint已保存，Interaction Event没有到达

Runtime处于等待，但平台没有卡片。

解决方式：Interrupt Event使用稳定身份写入 Runtime Outbox；Coordinator和 Interaction Host按 `runtimeInvocationId + interruptRef`去重消费。这里的 Outbox指“业务状态与待发布事件在同一事务中保存，再由后台持续投递”的可靠消息模式。未确认事件持续重发。

### Interaction已创建，UI Event丢失

后端在等人，用户却看不到问题。

解决方式：Interaction与 UI Projection Outbox原子提交；Frontend Session重连时从 Pending Interaction Snapshot恢复，而不是只依赖实时 SSE。

### 用户回答已保存，Resume发送失败

用户不应再次审批。

解决方式：Response和 Resume Outbox原子提交；后台重试相同 `resumeCommandId`，页面显示“已回答，正在恢复任务”。

### Runtime已消费Resume，ACK丢失

Interaction Host会重复投递。

解决方式：Runtime保存已消费的 `resumeCommandId`和结果。重复请求返回同一 Receipt，不再次推进状态或执行 Tool。

### Runtime恢复后崩溃，Effect状态未知

不能直接重跑发布。

解决方式：Effect Executor保存稳定业务幂等键和可查询状态。Runtime恢复后先查询 Effect，而不是再次调用。

### 两个审批人同时提交最后一票

两个请求都认为自己让Quorum从1变成2。

解决方式：按 Interaction Revision或 Approval Aggregate Version做比较并交换（CAS）；只有一个事务生成 Authorization，另一个提交被记录但不重复生成授权。

### 过期与回答同时发生

定时器准备把 Interaction标为 `EXPIRED`，用户同时提交。

解决方式：由服务端事务根据统一时间和当前 Revision决胜。最终只能从 `PENDING`转移到一个终态。

### 用户取消目标后旧回答到达

解决方式：Interaction先因 Assignment取消进入 `REVOKED`。后到回答记录为 `REJECTED_STALE`，不能恢复旧 Run。

### Runtime状态已经无法加载

不能创建一个新 Run并把旧 Resume Payload注入进去假装恢复。

解决方式：Interaction进入 `RECOVERY_REQUIRED`或被撤销；Coordinator基于当前 Conversation重新指派，重新验证 Effect和Approval。

---

## 20. 安全边界：批准按钮不能成为远程代码执行接口

人进入 Agent Loop会把自然语言系统连接到真实副作用，因此安全规则应失败关闭。

### Runtime输出是不可信提案

Agent可以建议调用 `deploy.production`，但服务端必须验证 Tool Schema、目标资源、Agent Capability和用户Scope。模型不能通过自然语言自行声明“该操作已经获得批准”。

### Interaction UI只渲染白名单字段

审批标题、目标资源、风险级别和按钮语义来自服务端 Contract。Agent生成的 Markdown和 A2UI可以展示补充材料，但不能覆盖审批对象、隐藏参数或把“预览”按钮伪装成“执行”。

### 回答者身份来自服务端

浏览器不能提交 `approvedBy`、角色或租户。它们来自当前登录身份和重新授权上下文。

### 凭证使用引用，不进入AgentSession

MFA或生产授权完成后，Resume Payload只携带短期 `authorizationRef`。Effect Executor使用该引用换取受限能力，Agent看不到原始Token。

### 审批作用域要尽可能小

安全作用域可以表达为：

```text
principal
  + operation
  + resource
  + argumentsDigest
  + runtimeInvocation
  + expiresAt
  + maxUses=1
```

所谓“本次Run中始终允许某Tool”，也应该限制在确定 Runtime Binding、Tool Identity和 Conversation内。高风险生产操作通常不应使用跨 Call的永久批准。

### 审批和执行都要可追踪

一条审计链应能从现实副作用反查：

```text
effectExecutionId
  -> authorizationRef
  -> interactionResponseId
  -> interactionId
  -> effectProposalId / argumentsDigest
  -> assignmentId
  -> runtimeInvocationId
  -> conversationId / version
  -> evidenceRefs
```

这样出现问题时，才能回答“谁基于哪版方案批准了哪个Agent提出的哪次操作”，而不是只看到一条“用户说可以”。

---

## 21. app-a：旧审批怎样被安全地拒绝

现在重新走一遍开头的场景。

### T1：v24形成旧方案

Release Agent基于 Conversation v24生成：

```text
effect-release-301
digest = plan-v1-digest
10%灰度
lf01 + lf02
修改连接池配置
```

Runtime保存 Checkpoint并产生 Interrupt。Interaction Host创建 `int-release-001/revision=1`。Frontend Session在原 Chat显示审批卡。

### T2：用户在原Chat改变目标

用户输入：

> 今晚只发lf01，灰度改成5%，连接池配置先不动。

Conversation进入 v25。Coordinator取消旧 Effect Proposal，Release Agent形成：

```text
effect-release-302
digest = plan-v2-digest
5%灰度
仅lf01
不修改连接池配置
```

旧 Interaction因 `APPROVAL_TARGET_CHANGED`进入 `REVOKED`，新方案产生 `int-release-002`。

当前标签页中，旧卡片原位变为：

```text
该方案已被后续修改替代
[查看新方案]
```

### T3：用户在旧标签页点击批准

旧标签页提交：

```text
interactionId = int-release-001
interactionRevision = 1
decision = APPROVE
```

服务端发现 Interaction已 `REVOKED`，返回：

```json
{
  "code": "INTERACTION_SUPERSEDED",
  "message": "原方案的发布范围和配置内容已变化，请确认新方案",
  "currentInteractionId": "int-release-002"
}
```

这次点击会保留为一次 Stale Response审计，但不会生成 Resume Command，更不会产生生产授权。

### T4：用户查看并批准新方案

用户在原 Chat打开新卡片，看到5%、仅lf01、不改配置的Diff。Release Owner和 SRE分别批准，Quorum满足。

Interaction Host保存 Responses并生成一次性 Authorization，再向新方案对应的原 Runtime Invocation投递 Resume。

### T5：Runtime恢复，Effect再次校验

Release Runtime恢复后返回待执行 Effect。Effect Executor检查：

```text
argumentsDigest == plan-v2-digest
currentReleasePlanVersion == plan-8
currentApplicationConfig == config-103
authorization.maxUses > 0
authorization.notExpired
```

检查通过才执行生产发布。执行结果写回 Coordinator和 Conversation，Frontend Session在同一条时间线更新：

```text
生产审批：已通过，2/2
灰度发布：进行中，5%
配置变更：本次不执行
发布范围：lf01
```

用户没有进入 Release Agent的私有页面，没有寻找新的聊天历史，也不需要知道底层 Runtime使用的是 LangGraph、Agent Framework还是远程 A2A Task。

---

## 22. 怎样测试 Human-in-the-loop 不是“看起来能点”

测试重点不是按钮有没有渲染，而是身份、版本、恢复和副作用不变量。

| 场景 | 预期行为 |
| --- | --- |
| 同一Response重复提交 | 只产生一个有效Response和一个Resume Command |
| Resume投递后ACK丢失 | 重试返回同一消费结果，不重复执行Effect |
| 两个标签页同时回答 | 只有第一个合法状态迁移成功，另一个看到最新状态 |
| Interaction到期时提交 | 由服务端事务决定唯一终态，不存在既Expired又Accepted |
| 无审批Scope用户点击批准 | 保存安全审计，返回Forbidden，不恢复Runtime |
| Conversation出现无关消息 | Interaction保持有效 |
| Approval Target参数变化 | 旧Interaction撤销，旧批准不能复用 |
| 资源版本在批准后变化 | Effect执行前失败关闭，要求重新评估 |
| Assignment被取消 | 所有所属Pending Interaction撤销 |
| Runtime Checkpoint恢复后重发Request | 使用稳定Interrupt身份恢复原Interaction，不生成重复卡片 |
| Runtime版本不兼容 | 不冷启动冒充Resume，进入迁移或重新执行流程 |
| LangGraph Node恢复后重跑Interrupt前代码 | 外部副作用按幂等键只发生一次 |
| 嵌套Agent产生Interrupt | 平台恢复外层Runtime Invocation，由Runtime路由到嵌套Agent |
| 多个并发Interrupt | 每个Response只恢复对应暂停点 |
| 双人审批并发到达 | 只生成一个Authorization，满足职责分离 |
| 用户编辑待审批参数 | 创建新Effect和新Interaction，不修改旧审批目标 |
| Agent被驳回后原样重试 | No-progress策略停止循环或请求人工重新规划 |
| 页面刷新 | Pending Interaction恢复，不重发User Message、不新建Agent Run |
| Handoff到备用Agent | 原Chat不变，旧Interaction撤销，新Assignment按需发起新Interaction |

还可以做属性测试：随机打乱 Interrupt Event、Conversation Update、Response、Expire Timer、Cancel和 Resume ACK的到达顺序，只要输入事实相同，最终系统必须收敛到合法状态，而且未获得有效授权的 Effect执行次数始终为零。

线上指标可以包括：

```text
interaction_pending_duration
interaction_expired_rate
interaction_revoked_rate
stale_response_blocked_count
unauthorized_response_blocked_count
approval_to_resume_latency
resume_delivery_retry_count
resume_duplicate_suppressed_count
runtime_checkpoint_recovery_failure_rate
approval_to_effect_latency
effect_precondition_failed_count
approval_digest_mismatch_blocked_count
human_rejection_reproposal_loop_count
```

监控还要能发现“孤儿等待”：Runtime处于 `WAITING(HUMAN_INPUT)`，但没有对应 PENDING Interaction；或者 Interaction处于 PENDING，却找不到可恢复的 Runtime Invocation。这两种都需要自动告警和修复任务。

---

## 23. 几个需要平台提前决定的取舍

### Interaction是否由Runtime直接创建

Runtime可以提出 Interaction Request，但最终对象应该由平台 Interaction Host验证并签发。否则每个Runtime会各自定义审批权限、过期语义和前端Schema。

### 回答是否全部写入Conversation

不是。用户公开补充、选择和业务决定可以成为 Conversation Event；认证凭证、越权尝试、内部审批签名和 Runtime Resume细节只进入各自安全存储。Conversation只保存对后续协作有意义且允许共享的结果。

### 是否允许恢复到新Runtime版本

低风险 Clarification可以在兼容迁移后恢复；高风险 Approval应优先固定 Runtime/Agent版本。无法证明兼容时，重新投影当前Conversation并重新审批比“尽量恢复”更安全。

### 是否允许 Always Approve

可以作为受控策略存在，但必须缩小到确定租户、用户、Tool身份、资源范围、Runtime Binding、Run和有效期。生产发布、删除、资金、权限修改等高风险操作通常禁止粘性批准。

### Conversation变化是否全部撤销审批

不建议。使用 Read Set、Approval Target和风险策略判断相关变化，既避免旧批准错误复用，也避免无关对话让所有并发任务反复确认。

---

## 24. 从一张确认卡，已经看到多少种 Session

到这里，用户仍然只看到一个 Chat，但一次“批准执行”背后已经存在：

```text
Frontend Session
  保存卡片投影、Cursor、Pending/Answered显示状态

Conversation Context
  保存用户目标、方案版本、公开Decision和Effect结果

Coordination State
  保存Assignment、Branch、Runtime Binding和等待原因

Interaction State
  保存问题、回答Schema、审批人策略、Response和有效期

AgentSession / Runtime Checkpoint
  保存模型消息、Tool状态、内部Workflow和恢复点

Effect State
  保存操作提案、授权、资源版本和执行结果
```

如果把这些都塞进一个名叫 `session` 的 JSON，短期看起来查询方便，长期会立刻遇到：

- 浏览器刷新为什么能读到 Provider私有状态；
- Agent Runtime升级为什么要迁移前端历史；
- Conversation消息更新为什么和审批Response抢同一把锁；
- Frontend Session清理为什么会删除长期审计；
- 一个Agent的Checkpoint为什么阻塞另一个Agent写共享事实；
- 安全团队如何只读取审批记录而不读取模型私有上下文；
- 用户删除本地UI偏好时为什么影响正在等待的Runtime。

所以 Human-in-the-loop不只是给 Agent Loop增加一个状态，也在继续证明：用户口中的“一场对话”是产品体验，后端必须由多个有明确所有权和生命周期的 Session/State共同支撑。

下一篇将从这些状态的保留周期、并发方式、权限范围和恢复目标出发，继续解释为什么“一个 Session”最终会失控，以及怎样先按逻辑所有权拆开，再讨论物理部署和团队边界。

---

## 结语

让用户在 Agent执行中点一次“批准”并不难；困难的是保证这次批准：

```text
回答了正确的问题
来自有权限的人
针对用户真正看过的版本
只授权确定的操作
在有效期内仍满足现实资源条件
回到原来的暂停执行
网络重试不会重复消费
执行结果仍回到同一个Chat
```

因此，一套可生产使用的人机协作机制至少需要三种互相独立的对象：

```text
Interrupt
  Runtime内部“我停在哪里”

Interaction
  平台层“谁需要对什么作出什么决定”

Resume Command
  经过验证后“把哪个回答送回哪次执行”
```

最终应该记住的不是某个框架的函数名，而是这条不变量：

> **人类回答先成为一项绑定版本、身份和作用域的可信决定，之后才有资格成为 Agent Runtime 的恢复输入。**

这条边界守住了，后端可以动态更换专业 Agent、并发产生多个等待、接入不同 Runtime；用户依然只需要留在原来的 Chat 中，看到一条连续、可理解、可恢复的历史。

---

## 参考资料

- [LangGraph：Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)
- [Microsoft Agent Framework：Human-in-the-loop](https://learn.microsoft.com/en-us/agent-framework/workflows/human-in-the-loop)
- [OpenAI Agents SDK：Human-in-the-loop](https://openai.github.io/openai-agents-python/human_in_the_loop/)
- [A2A Protocol Specification](https://a2a-protocol.org/latest/specification/)
