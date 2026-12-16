---
title: "AI Native Agent 工程化实战——（11）：One Chat Timeline——多个 Agent 工作，用户为什么只看见一条历史"
status: Draft
date: 2026-08-15
audience:
  - Web 前端研发
  - AI 平台研发
  - Agent 工程师
  - 架构师
  - 产品设计师
description: "从一个把所有 Agent Event 都画成聊天气泡的失败页面出发，设计以 Transcript、Activity、Artifact 和 Interaction 组成的单 Chat 时间线，解释多 Runtime 事件如何经过 UI Projection、Cursor、Snapshot/Delta 与 Frontend Session形成可恢复体验，并分析 CopilotKit、AG-UI 和 A2UI 可以直接复用与需要扩展的部分。"
---

# AI Native Agent 工程化实战——（11）：One Chat Timeline——多个 Agent 工作，用户为什么只看见一条历史

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第十一篇。上一篇把 Assignment、Runtime Binding、Interaction、AgentResult 和 Merge Decision 抽象成 Conversation Coordination Protocol；本文转向浏览器一侧：后端已经知道多个 Agent 正在做什么，前端怎样把这些并发、等待、失效和合并过程投影成一条用户能理解、刷新后还能恢复的 Chat 时间线？

还是 app-a 的发布场景。用户在一个 Chat 中提出：

> 今晚要发布 app-a，请帮我评估风险并形成上线方案。

后台随后发生了很多事情：

```text
Release Agent 开始分析
Capacity Agent 接到 Assignment
Alarm Agent 接到 Assignment
Capacity Agent 调用了 6 个工具
Alarm Agent 查了 18 条告警规则
用户把范围从 lf01 + lf02 改成只发 lf01
Capacity Agent 返回基于旧范围的 Result
Merge Executor 只接受 lf01 部分
Database Agent 请求用户确认是否包含连接池配置变更
用户回答“不包含”
Database Agent 恢复并返回 Artifact
Release Agent 根据已经合并的结果形成最终方案
```

如果把每个 Runtime Event 都直接画成聊天气泡，页面可能变成：

```text
Release Agent：我开始分析了。
Capacity Agent：我接到任务了。
Alarm Agent：我也开始了。
Capacity Agent：我正在查询监控。
Capacity Agent：lf02 容量满足。
用户：lf02 不发了。
System：上一条 lf02 结果已失效。
Database Agent：本次是否包含连接池配置变更？
Release Agent：请稍等，我还在等待其他 Agent。
Alarm Agent：我完成了。
Database Agent：我也完成了。
```

这不再是一条对话，而是一份分布式系统日志。用户需要自己判断哪个 Agent 的话还有效、哪个状态已经被替代、当前到底在等谁。

另一种极端，是后台无论运行多久，页面都只有一个转圈。用户不知道系统是在工作、等待输入、遇到故障，还是已经卡死。

真正的问题不是“怎样显示多个 Agent 头像”，而是：

> **怎样把复杂的后端协作状态投影成一条以用户目标为中心的前端时间线，让用户只在需要时看见必要过程，而且永远不需要切换到另一个 Agent 的历史记录？**

本文的核心结论是：

> **后端 Agent 可以并发，前端 Transcript 必须保持单线；并发过程进入 Activity，详细产物进入 Artifact，需要用户处理的内容进入 Interaction，只有合并后的有效结论才能进入 Message。**

---

## 1. 一个 Chat 不是一个消息数组，而是一个 View Projection

早期 Chat UI通常可以表示为：

```json
{
  "messages": [
    {
      "role": "user",
      "content": "你好"
    },
    {
      "role": "assistant",
      "content": "你好，有什么可以帮你？"
    }
  ]
}
```

单模型、单轮问答时，这个结构已经足够。进入 Agent系统后，一次用户输入可能对应几十个模型 Step、工具调用、后台任务、Handoff和人工等待。继续把所有内容塞进 `messages[]`，会同时混淆四类信息：

- 用户长期需要阅读的正式对话；
- 当前正在发生、完成后可以折叠的过程状态；
- 需要展开查看或下载的结构化产物；
- 必须等待用户回答才能继续的交互控制点。

所以前端看到的 Chat不应该是某个 Runtime AgentSession的镜像，而应该是 Backend Conversation和 Coordination Event经过安全、合并和展示策略生成的 **Chat View Projection**。

```mermaid
flowchart LR
    CE["Conversation Events<br/>用户消息、Decision、已确认 Fact"]
    CO["Coordination Events<br/>Assignment、Progress、Handoff"]
    ME["Merge Events<br/>接受、部分接受、陈旧、冲突"]
    IE["Interaction Events<br/>Pending、Answered、Expired"]
    AP["Artifact Metadata<br/>摘要、Grant、版本"]
    PR["UI Projector"]
    TV["Transcript"]
    AV["Activity"]
    FV["Artifact"]
    IV["Interaction"]

    CE --> PR
    CO --> PR
    ME --> PR
    IE --> PR
    AP --> PR
    PR --> TV
    PR --> AV
    PR --> FV
    PR --> IV
```

投影意味着同一个后端事件不一定产生一条新 UI记录：Progress可以原位更新 Activity；多个 Tool Event可以压缩成一句“正在检查告警覆盖”；陈旧 Result可以只留在审计详情中；Merge接受后才生成一条稳定 Message。

也意味着前端显示对象和后端领域对象不是同一种 Schema。`DisplayMessage` 可以引用 Merge Decision，但它不是 Conversation Fact；`Activity` 可以显示 Assignment状态，但它不是 Runtime Checkpoint；`InteractionCard` 可以收集用户选择，但它自己没有审批权。

---

## 2. 一个 `threadId` 背后可以有很多 Runtime

用户口中的“一条历史”，在前端通常由一个 `threadId` 标识。多 Agent系统最重要的前端不变量是：专业 Agent切换不能改变这条身份。

```text
frontendThreadId
  用户侧一条 Chat

conversationId
  Backend Conversation Context

coordinationRunId
  为完成本轮用户目标启动的协调过程

assignmentId
  一次专业 Agent工作

runtimeBindingId / runtimeInvocationId
  某个 Runtime私有 Session和 Task/Run引用
```

它们之间的关系是：

```text
thread-app-a-release
└── conv-app-a-20260815
    ├── coord-run-37
    │   ├── asg-capacity-81
    │   │   └── LangGraph thread/run
    │   ├── asg-alarm-94
    │   │   └── Local Agent Framework session/run
    │   └── asg-database-93
    │       └── A2A context/task
    └── coord-run-41
        └── 第二天的发布复盘
```

浏览器只需要稳定的 `frontendThreadId` 和 `conversationId`。专业 Runtime的 Session/Task ID通过 Activity的 `sourceRefs` 供平台追踪，默认不出现在 URL、历史列表和用户操作中。

几个错误映射需要明确禁止：

```text
一个 Agent = 一个前端 Thread             错误
一次 Handoff = 创建一条新 Chat            错误
A2A contextId = frontendThreadId           错误
LangGraph thread_id = 用户全局 Conversation 错误
每次 AgentRun = 历史列表中的一项           错误
```

前端当然可以有多条用户 Conversation，例如用户主动新建“app-b发布方案”。但这个分组由用户目标和产品语义决定，不由后台当前选择了哪个 Agent决定。

---

## 3. 一条时间线需要四类内容

为了让页面既不沉默也不嘈杂，可以把 Chat View拆成 Transcript、Activity、Artifact和 Interaction四类对象。

### Transcript：用户长期阅读的正式历史

Transcript包含：

- 用户提出的目标、补充和决定；
- 已经合并并仍对当前目标有效的 Assistant结论；
- 必须长期可见的失败、取消与风险说明；
- 最终方案及其重要修订。

它不包含每次 Tool Call、模型重试、Agent内部 Handoff草案和未经 Merge的中间结论。

### Activity：当前工作如何推进

Activity回答：

```text
现在在做什么
有哪些并发子任务
谁在等待什么
哪些任务完成、失败或被目标变化取消
```

Activity适合原位更新、折叠和在 Coordination Run结束后压缩成摘要。

### Artifact：可以独立查看的产物

Artifact可能是报告、表格、Diff、监控清单或发布方案。Chat只保存摘要、预览和带权限的引用，详细内容按需加载。

### Interaction：必须由用户处理的控制点

Interaction包括澄清、选择、审批、授权和人工接管。它进入同一时间线，却拥有 Pending、Answered、Expired等独立状态，不能降级为一条普通 Assistant问句。

页面可以呈现为：

```text
用户：今晚发布 app-a，请帮我形成方案。

┌ 正在形成发布方案 ───────────────────────┐
│ ✓ 变更分析                              │
│ ✓ lf01 容量评估                         │
│ — lf02 容量评估：目标已取消              │
│ … 告警覆盖检查                          │
│ ! 数据库检查：等待补充信息               │
└─────────────────────────────────────────┘

┌ 需要确认 ──────────────────────────────┐
│ 本次是否包含数据库连接池配置变更？       │
│ [包含] [不包含]                         │
└─────────────────────────────────────────┘

用户：不包含。

Assistant：
lf01容量和数据库风险评估已经完成……

[查看容量报告] [查看告警清单] [打开发布方案]
```

这四类对象可以混排在一条时间线，却不能混成一个消息类型。

---

## 4. Activity Tree 承载并发，Transcript保持串行

多个 Agent同时工作，最自然的显示对象不是多个头像交替说话，而是一棵围绕用户目标的 Activity Tree。

```text
形成 app-a 发布方案
├── 变更分析
│   └── 已完成
├── 容量评估
│   ├── lf01：已完成
│   └── lf02：目标已取消
├── 告警覆盖检查
│   └── 进行中
└── 数据库风险检查
    └── 等待用户输入
```

一个 Activity节点可以这样保存：

```json
{
  "activityId": "activity-database-93",
  "threadId": "thread-app-a-release",
  "conversationId": "conv-app-a-20260815",
  "coordinationRunId": "coord-run-37",
  "assignmentId": "asg-database-93",
  "parentActivityId": "activity-release-plan-37",
  "title": "数据库风险评估",
  "status": "WAITING_INPUT",
  "summary": "需要确认是否包含连接池配置变更",
  "progress": {
    "completedSteps": 2,
    "totalSteps": 3
  },
  "sourceRefs": {
    "runtimeBindingId": "binding-database-04",
    "runtimeInvocationId": "invocation-database-93-01"
  },
  "revision": 8,
  "updatedAt": "2026-08-15T19:31:08.512+08:00"
}
```

`status` 不是为了给页面换一种颜色，而是为了表达真实差异。

Database Activity显示 `WAITING_INPUT`，用户才知道系统不是卡住，而是在等自己。lf02显示 `TARGET_REMOVED`，才能说明任务没继续是因为目标变化，而不是“Agent已完成”。远程 Runtime失联但状态未知时，页面可以显示“正在确认远程执行状态”，不能立刻显示失败并诱导用户重复发起。

Activity还需要更新策略：

- 高频 Tool Progress按时间窗口合并，避免每秒刷新；
- 相同 `activityId` 使用 `revision` 原位更新；
- 子任务很多时默认折叠，只显示完成数、等待数和异常数；
- Coordination Run结束后压缩为一行摘要，保留展开审计入口；
- 用户可见状态来自外层 Assignment，不直接照搬 Runtime内部 Node名称。

例如 `node_17_retry_3` 对开发者有用，对用户应该被投影为“正在重新查询容量监控”。

---

## 5. Coordination Event 到 UI对象必须有明确映射

UI Projector不能采用“收到什么就显示什么”的通用规则。每类后端事件需要明确目标对象和可见策略。

| 后端事件 | 默认前端行为 | 为什么 |
|---|---|---|
| `assignment.start` | 创建或更新 Activity子项 | 表示专业工作开始，不是正式回答 |
| `invocation.accepted` | Activity进入 Running | 远端已接受，不代表完成 |
| `invocation.progressed` | 节流后更新 Activity摘要 | 原始事件过多且可能含内部细节 |
| `handoff.proposed` | 默认不展示 | Agent建议尚未被 Coordinator接受 |
| Handoff被接受并创建 Assignment | 增加 Activity子项 | 此时才是实际计划变化 |
| `runtime.artifact_updated` | 更新 Artifact预览或生成入口 | Artifact可以分块到达 |
| `runtime.input_required` | 创建 Pending Interaction | 需要用户动作，刷新后仍必须存在 |
| `runtime.result_produced` | 不直接生成 Message | Result只是候选，可能过期或冲突 |
| `result.merge_decided/ACCEPTED` | 生成稳定 Message/Artifact | 内容已经获得共享写入资格 |
| `ACCEPT_PARTIAL` | 只展示接受部分并解释目标变化 | 不能把被拒绝部分一起公开 |
| `REJECTED_STALE` | 更新 Activity；默认不形成结论 | 旧结果不能污染 Transcript |
| `invocation.failed` | 对应 Activity显示失败或重试 | 单个 Agent失败不一定代表整体失败 |
| `TARGET_REMOVED` | Activity显示“目标已取消” | 不能虚增任务成功率 |
| `interaction.answered` | Interaction原位变为已回答 | 避免重复卡片 |
| `effect.authorized/executed` | 更新受控操作卡和结果 | 副作用状态必须长期可审计 |

映射还要区分 Visibility：

```text
PUBLIC
  所有 Conversation参与者可见

REQUESTER_ONLY
  只有发起者或有权限的审批人可见

AUDIT_ONLY
  普通用户不展示，调试和审计可查

EPHEMERAL
  在线时可见，不进入长期 Transcript
```

Visibility必须由服务端 Policy决定，不能相信 Runtime Event自报。专业 Agent认为“值得展示”的 Tool Result，仍可能包含用户无权读取的数据。

---

## 6. 多 Agent Token不能交叉写入主气泡

单 Agent Chat习惯把模型 Token直接流到 Assistant气泡。多 Agent并发时，这种做法会产生竞态：

```text
Capacity Agent正在输出：“lf02容量满足……”
用户已经输入：“lf02不发了。”
Alarm Agent同时输出另一段文本
Merge Executor随后拒绝Capacity的lf02结论
```

如果文字已经进入稳定 Transcript，系统只能再发一条“刚才说错了”，用户历史会越来越难读。

因此需要区分三类流：

```text
Runtime Token Stream
  Runtime内部模型输出，只属于私有 AgentSession

Activity Stream
  受控的过程摘要，可以并发更新和被替代

Public Message Stream
  面向用户的正式回答，只使用已经接受的共享事实
```

默认策略应该是：专业 Runtime Token不直接进入主气泡；Runtime发送结构化 Progress，或者由平台生成安全摘要；当 Merge完成后，由 Coordinator、Finalizer或 Public Message Producer生成正式 Assistant内容。

如果产品确实希望展示早期预览，需要满足三个条件：

1. 明确标记为“临时结果”，不能与稳定 Message使用相同视觉语义；
2. 使用稳定 Entity ID原位更新或撤销，不能只会追加；
3. 预览内容也要经过权限和敏感信息过滤。

Reasoning也遵循相同边界。前端可以展示“正在比较容量与数据库约束”这类 Reasoning Summary，不能泄漏模型私有 Chain-of-Thought、Developer Message和隐藏 Tool Result。

---

## 7. Display Message需要状态，是因为流式与现实世界都可能变化

普通聊天消息一旦发送就不再变化。Agent消息却可能经历生成、稳定、替代和恢复。

用户在文本只收到一半时刷新页面，需要区分 `STREAMING` 和 `STABLE`；一个临时预览后来被用户新决定推翻，需要 `SUPERSEDED`；流中断但后端仍在恢复，需要 `INTERRUPTED`，不能当作完整结论。

```json
{
  "displayMessageId": "display-msg-db-result-01",
  "threadId": "thread-app-a-release",
  "conversationId": "conv-app-a-20260815",
  "role": "assistant",
  "kind": "PUBLIC_RESULT",
  "status": "STABLE",
  "content": "数据库检查已完成，本次不包含连接池配置变更。",
  "sourceRefs": {
    "mergeDecisionId": "merge-database-93-01",
    "conversationEventIds": [
      "evt-fact-db-schema-change-none"
    ]
  },
  "revision": 3,
  "createdAt": "2026-08-15T19:35:28.004+08:00",
  "updatedAt": "2026-08-15T19:35:29.217+08:00"
}
```

正式 Message最好能追溯到 Merge Decision或 Conversation Event，而不是只记录 `producedByAgent=database-agent`。Agent只是产生候选内容，最终有效性来自当前 Conversation下的合并决定。

几个显示规则可以减少历史噪声：

- `STREAMING` 内容只保存在当前流槽位，完成后转成稳定 Message；
- `INTERRUPTED` 允许使用同一 Message ID恢复，不新增第二个半截气泡；
- `SUPERSEDED` 默认折叠旧内容，显示“已被后续决定替代”及来源；
- `FAILED` 只用于无法恢复的公共消息生成失败，不代替 Assignment失败；
- 用户 Message一旦服务端接受就不可由 Agent修改，纠正通过新 Message或 Decision完成。

---

## 8. Interaction Card不是带按钮的 Assistant Message

Database Agent问“是否包含连接池配置变更”，表面上像一个普通问题。如果把它只存成 Assistant Message，刷新后前端不知道：

```text
这个问题是否仍然等待回答
谁有权回答
是否已经过期
回答应该恢复哪个 Runtime Task
用户重复点击会不会执行两次
发布范围变化后这个问题是否仍然有效
```

所以前端需要一个带稳定身份的 Interaction Projection：

```json
{
  "interactionId": "interaction-db-config-01",
  "threadId": "thread-app-a-release",
  "conversationId": "conv-app-a-20260815",
  "coordinationRunId": "coord-run-37",
  "assignmentId": "asg-database-93",
  "kind": "CLARIFICATION",
  "title": "确认数据库变更范围",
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
  "status": "PENDING",
  "requiredActor": {
    "type": "CONVERSATION_USER"
  },
  "expiresAt": "2026-08-15T20:00:00+08:00",
  "revision": 1
}
```

前端按钮只是提交 Interaction Response的方式，没有权力直接把状态改成 Approved。用户点击后可以先进入 `SUBMITTING`，收到服务端 ACK后变成 `ANSWERED`；如果服务端返回 `INTERACTION_EXPIRED`，卡片显示过期和原因，而不是继续调用远程 Agent。

一个 Conversation可以同时有多个 Pending Interaction，但页面应突出阻塞当前主目标的事项，并清楚标出作用范围。例如“是否包含连接池配置变更”只影响 Database Assignment，“是否批准发布”影响整个 Coordination Run。

本文只讨论它怎样显示和恢复。Interaction后台怎样验证 Actor、提交 Conversation Event并精确 Resume原 Runtime，将在下一篇 Human in the Agent Loop中展开。

---

## 9. Artifact不是一条超长 Tool Result

容量报告可能有 2 MB，告警清单可能包含几百条规则。把它们作为 Markdown全文插入 Chat会让时间线难以阅读，也会把权限和版本混入消息正文。

Artifact Projection应该保存摘要、类型、版本、状态和读取能力：

```json
{
  "artifactViewId": "artifact-view-capacity-901",
  "artifactId": "artifact-capacity-report-901",
  "threadId": "thread-app-a-release",
  "conversationId": "conv-app-a-20260815",
  "title": "app-a 容量评估报告",
  "mediaType": "application/vnd.company.capacity-report+json",
  "status": "AVAILABLE",
  "summary": "lf01 当前容量满足本次灰度要求；lf02 已从发布范围移除。",
  "preview": {
    "kind": "CAPACITY_SUMMARY",
    "safeGrayRatio": 20,
    "unit": "percent"
  },
  "sourceRefs": {
    "assignmentId": "asg-capacity-81",
    "mergeDecisionId": "merge-capacity-81-01"
  },
  "access": {
    "grantRef": "artifact-grant://capacity-901/user-318",
    "expiresAt": "2026-08-16T19:00:00+08:00"
  },
  "revision": 2
}
```

Artifact可能先以 `GENERATING` 出现，分块更新摘要，最终进入 `AVAILABLE`。Grant被撤销时，卡片仍可保留标题和审计信息，但打开正文必须重新鉴权。

Chat中的 Artifact卡片也不能天然执行副作用。“打开发布方案”和“执行发布”是不同能力；后者必须通过受控 Interaction和 Effect流程。

---

## 10. UI Projection Event需要自己的 Cursor和 Revision

多个 Runtime Event到达顺序不稳定，不能让浏览器直接用各 Runtime时间戳排序。UI Projector需要生成一条面向前端的有序事件流。

```json
{
  "eventId": "ui-event-00001872",
  "cursor": "cursor-00001872",
  "threadId": "thread-app-a-release",
  "conversationId": "conv-app-a-20260815",
  "projectionVersion": 37,
  "eventType": "ACTIVITY_UPSERT",
  "entity": {
    "entityType": "ACTIVITY",
    "entityId": "activity-database-93",
    "revision": 8
  },
  "sourceRefs": {
    "backendEventIds": [
      "runtime-event-db-008"
    ],
    "assignmentId": "asg-database-93"
  },
  "visibility": "PUBLIC",
  "occurredAt": "2026-08-15T19:31:08.600+08:00",
  "payload": {
    "status": "WAITING_INPUT",
    "summary": "需要确认是否包含连接池配置变更"
  }
}
```

这条 Event的 `cursor` 是 Frontend Projection顺序，不是 A2A Task Event序号，也不是 Conversation Version。三者分别回答：

```text
UI Cursor
  浏览器已经应用到哪条展示事件

Conversation Version
  共享领域事实提交到哪个版本

Runtime Event Sequence
  某个专业 Runtime事件是否完整和有序
```

`entityId + revision` 用于原位更新。即使 Event因至少一次投递重复到达，浏览器也不会产生第二张 Activity卡。若旧 Revision晚到，直接忽略；若 Revision跳跃且缺失关键 Delta，客户端请求对应 Snapshot。

常见 UI Event可以保持小集合：

```text
VIEW_SNAPSHOT
DISPLAY_MESSAGE_UPSERT
DISPLAY_MESSAGE_REMOVE
ACTIVITY_UPSERT
ARTIFACT_UPSERT
INTERACTION_UPSERT
STREAM_OPEN
STREAM_APPEND
STREAM_CLOSE
NOTIFICATION_UPSERT
```

具体传输可以映射为 AG-UI标准事件或应用 Custom/Activity Event，核心是 Projection语义由服务端拥有。

---

## 11. Frontend Session保存展示连续性，不保存 Agent真相

Frontend Session逻辑上可以表示为：

```json
{
  "frontendSessionId": "frontend-session-184",
  "threadId": "thread-app-a-release",
  "conversationId": "conv-app-a-20260815",
  "projectionVersion": 37,
  "lastAppliedCursor": "cursor-00001872",
  "transcript": [
    {
      "displayMessageId": "display-msg-db-result-01",
      "revision": 3,
      "status": "STABLE"
    }
  ],
  "activityGroups": [
    {
      "coordinationRunId": "coord-run-37",
      "activityIds": [
        "activity-capacity-81",
        "activity-alarm-94",
        "activity-database-93"
      ]
    }
  ],
  "artifactRefs": [
    "artifact-view-capacity-901"
  ],
  "pendingInteractionIds": [
    "interaction-db-config-01"
  ],
  "activeStreams": [],
  "optimisticInputs": [],
  "uiState": {
    "expandedActivityIds": [
      "activity-database-93"
    ],
    "selectedArtifactId": null
  },
  "updatedAt": "2026-08-15T19:31:08.600+08:00"
}
```

这里包含两类状态。

**服务端可恢复的展示状态：** Transcript、Activity、Artifact、Pending Interaction、Cursor和正在生成的 Stream。这些状态决定刷新后用户能否回到相同页面。

**浏览器偏好状态：** 哪些 Activity展开、当前选中哪个 Artifact、输入框草稿等。它们可以只保存在浏览器，也可以跨设备同步，不应影响后端业务事实。

Frontend Session不保存：

```text
Agent Developer Message
Provider continuation与 Reasoning原文
完整 Tool Result
Runtime Checkpoint
Conversation领域事实的权威版本
审批权限的最终判断
```

第十四篇会进一步讨论 Frontend Session Host和 Backend Conversation Context为什么可能由两个团队管理。本文只需要确认：它们是两个不同投影，前端 Session丢失时可以从 Backend事件重建；Backend Conversation不能依赖某个浏览器是否保存了 Activity展开状态。

---

## 12. 刷新、断线和重连不能重新运行 Agent

用户在 Database Agent等待输入时刷新页面。一个错误实现会重新发送最近一条 User Message，导致外层再创建一次 Coordination Run，远程再创建一个 Database Task。

正确恢复流程是：

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Frontend Session Host
    participant P as UI Projection Store
    participant C as Conversation / Coordination

    B->>S: connect(threadId, lastAppliedCursor)
    S->>P: 查询Cursor之后的UI Events
    alt Cursor仍在保留窗口
        P-->>S: 返回Delta Events
        S-->>B: 重放并继续实时Stream
    else Cursor已过期或检测到缺口
        P-->>S: 返回最新View Snapshot
        S-->>B: 替换本地View并从新Cursor继续
    end
    Note over C: 不创建新AgentRun，不重发用户输入
```

恢复需要几个不变量：

- `eventId` 去重，重连补发不会创建重复卡片；
- Cursor单调递增，客户端知道自己是否缺 Event；
- Snapshot完整替换 View，Delta只应用于匹配的 Revision；
- 未完成 Text Stream使用相同 Message ID续接或标记 Interrupted；
- Pending Interaction从服务端恢复，不能只存在 React组件内存；
- Artifact分块恢复时校验 Chunk和最终 Checksum；
- 页面刷新只恢复 View，不触发 Coordination Command。

UI Event不必永久保存每个 Token。类似 Agent Context Compaction，Frontend Projection也可以压缩：已经结束的 Text Stream合并为 Message Snapshot，多次 Activity Delta合并为最终 Activity Snapshot，旧进度细节转入审计存储。

但压缩不能删除仍 Pending的 Interaction、未确认的用户输入和正在执行的 Effect状态。

---

## 13. 多标签页和重复发送也属于前端一致性问题

用户可能在两个浏览器标签页打开同一 Chat，也可能网络卡顿后连续点击发送。Frontend Session需要稳定的 Client Message ID和提交状态。

```json
{
  "clientMessageId": "client-msg-01J5E2",
  "threadId": "thread-app-a-release",
  "conversationId": "conv-app-a-20260815",
  "content": "本次不包含连接池配置变更",
  "replyToInteractionId": "interaction-db-config-01",
  "clientInstanceId": "browser-tab-7f2a",
  "status": "SUBMITTING",
  "createdAt": "2026-08-15T19:33:25.001+08:00"
}
```

服务端按 `clientMessageId` 和 Interaction幂等键去重。一个标签页提交成功后，另一个标签页通过 UI Event看到 Interaction已经 Answered，按钮立即失效。

Optimistic UI只能乐观显示“正在发送”，不能乐观显示“审批已通过”或“远程 Agent已恢复”。服务端拒绝过期回答时，用户消息可以保留为失败输入并提供重新操作，但不能进入正式 Conversation Decision。

如果两个普通 User Message确实并发到达，Conversation Host为它们分配明确版本顺序；Coordinator根据当前 Head判断是否合并为一次 Run、排队处理还是要求用户澄清。浏览器时间戳不能决定业务顺序。

---

## 14. AG-UI可以承载事件，但不能替应用决定投影

[AG-UI Event规范](https://docs.ag-ui.com/concepts/events)已经提供了一组与本文非常接近的前端原语：

```text
RUN_STARTED / RUN_FINISHED / RUN_ERROR
TEXT_MESSAGE_START / CONTENT / END
TOOL_CALL_START / ARGS / END / RESULT
STATE_SNAPSHOT / STATE_DELTA
MESSAGES_SNAPSHOT
ACTIVITY_SNAPSHOT / ACTIVITY_DELTA
REASONING相关事件
RAW / CUSTOM
```

其中：

- Text Message事件可以承载稳定 Assistant Message的流式生成；
- `MESSAGES_SNAPSHOT` 可以在初始化或断线后恢复 Transcript；
- State Snapshot/Delta适合同步前端所需的共享 View State；
- Activity Snapshot/Delta可以使用稳定 `messageId` 和 JSON Patch原位更新结构化活动；
- Run事件可以标识一次前端交互的生命周期；
- Tool和 Reasoning事件可以用于受控过程展示或调试。

AG-UI还提供 [Serialization与 Compaction](https://docs.ag-ui.com/concepts/serialization)思路：流式 Message可以压缩为 Snapshot，连续 State Delta可以合并，Run可以通过 `parentRunId` 形成分支。这证明“事件流 + 快照 + 压缩”适合构建可恢复 Agent UI。

但 AG-UI不会自动知道企业应用中的：

```text
哪个Runtime Event已经经过Merge
哪个Assignment属于当前Coordination Run
用户取消lf02后哪个Activity应该TARGET_REMOVED
哪个Artifact Grant已经撤销
一个input-required要求谁回答以及是否过期
多个Runtime Run怎样汇聚成一个前端threadId
```

这些语义必须由 UI Projector和 Frontend Session Host补充。AG-UI是 Agent与用户界面之间的事件语言，不是 Backend Conversation和多 Runtime Merge的事实源。

一个推荐映射是：

| Chat View对象 | AG-UI承载方式 |
|---|---|
| Stable Transcript Message | `TEXT_MESSAGE_*` / `MESSAGES_SNAPSHOT` |
| Activity Tree | `ACTIVITY_SNAPSHOT` / `ACTIVITY_DELTA` |
| 简单共享View State | `STATE_SNAPSHOT` / `STATE_DELTA` |
| Artifact Card | Activity或受控 Custom Event + Artifact API |
| Interaction Card | Activity/Custom Event +应用 Interaction Profile |
| Runtime内部Tool调试 | `TOOL_CALL_*`，默认折叠或隐藏 |
| Reasoning Summary | `REASONING_*`，只发送可公开摘要 |
| 断线恢复 | Messages/State/Activity Snapshot +应用Cursor |

这里“应用 Cursor”很重要。AG-UI Event可以描述一次 Run Stream，企业 Frontend Session还需要跨多次 Run、多 Runtime和长时间离线的持久 Cursor与授权恢复策略。

---

## 15. CopilotKit可以直接提供什么，平台还要补什么

[CopilotKit](https://github.com/CopilotKit/CopilotKit)已经提供 Chat UI、流式 Message、Tool Rendering、Frontend Tool、Shared State、Generative UI、Human-in-the-loop和 Thread相关能力，并以 AG-UI连接前端与 Agent Runtime。当前 `useAgent` 等 API允许应用读取和更新前端 Agent状态，Thread能力也可以承载多轮历史。

这些能力可以大幅减少 UI组件和协议 Client的基础开发，但不等于开箱即用地拥有本文的多 Runtime Conversation Projection。

| 能力 | CopilotKit/AG-UI可直接提供 | 本文场景需要扩展 |
|---|---|---|
| 单 Agent文本流 | Chat组件、Message Streaming | 只让Merge后的Public Message进入主流 |
| Tool展示 | Tool Call事件与自定义渲染 | Tool可见性、脱敏和跨Runtime聚合策略 |
| Activity | Activity Snapshot/Delta和Renderer | CoordinationRun/Assignment/Branch/Merge Activity Schema |
| Thread | Thread标识、历史与切换能力 | 一个用户Conversation固定一个Thread，不为专业Agent建Thread |
| Shared State | State Snapshot/Delta、React状态绑定 | 只同步View State，不能替代Backend Conversation事实 |
| HITL | 前端组件、Action/Tool回传 | Interaction身份、有效期、幂等、权限和Resume路由 |
| Generative UI | 预定义组件、声明式或开放UI渲染 | Component白名单、Artifact ACL和副作用授权 |
| History恢复 | Message Snapshot和Thread能力 | Activity、Artifact、Interaction的完整View Snapshot |
| Streaming重连 | AG-UI Stream和客户端状态 | 长任务Cursor、跨Run Replay、重复Event去重 |
| Multi-Agent | 可以连接和呈现多个Agent事件 | 多Runtime Event先在Session Host汇聚成一个Thread |

因此推荐的部署关系是：

```text
Browser + CopilotKit React UI
  只连接 Frontend Session Host / BFF

Frontend Session Host
  保存 Thread View、Cursor和Pending UI
  输出 AG-UI Event

Coordination-to-UI Projector
  把 Conversation/Assignment/Merge/Interaction Event
  转成 Message、Activity、Artifact和Interaction View

Backend Conversation + Coordinator
  管理共享事实和多个Runtime
```

浏览器不应该随着 Agent切换去连接多个 Runtime URL。否则它不仅要管理多套鉴权和断线恢复，还会在客户端承担 Result Merge前的可见性判断。

CopilotKit当前的 Thread和重连能力仍需结合具体部署版本验证。开源组件负责前端交互并不自动等于企业已经拥有长期持久化、跨副本 Cursor和完整会话数据治理。

---

## 16. A2UI适合描述卡片，不适合拥有Session

[CopilotKit Generative UI示例](https://github.com/CopilotKit/generative-ui)把 Generative UI分成受控组件、声明式 UI和开放 UI。A2UI属于声明式 UI：Agent返回结构化 Surface、Component和 Data Model，前端使用自己的 Renderer和 Theme渲染。

在本文架构中，A2UI适合放在 Artifact或 Interaction内部：

```text
AG-UI
  传递Run、Message、Activity、State和用户动作

A2UI
  描述一张表单、列表、卡片或结果面板

Frontend Session
  决定这张UI属于哪条Chat、哪个Interaction、当前是否Pending

Interaction / Effect Host
  决定提交是否有效、是否授权以及下一步恢复谁
```

例如 Database Agent可以生成一张包含数据库实例、配置变更类型和风险偏好的 A2UI表单。但表单组件发出的 Action只能成为 Interaction Response，不能直接执行发布或写入审批结果。

对高风险审批，优先使用平台预定义、版本化的 UI组件：按钮文案、风险说明、目标资源和审批作用域都由服务端 Contract确定。A2UI可以负责布局和数据展示，不能让模型通过自由生成 Schema扩大权限。

所以 A2UI不是 Frontend Session方案，也不是 AG-UI替代品。它只是单个 UI Surface的描述格式。

---

## 17. app-a：同一页面怎样随后台事件演进

把完整过程放在一条用户时间线上。

### T1：用户提出目标

Transcript增加一条稳定 User Message：

> 今晚发布 app-a，请帮我评估风险并形成上线方案。

Frontend创建一个 `coord-run-37` Activity Group，显示“正在形成发布方案”。此时还没有任何专业 Agent气泡。

### T2：Ledger动态决定并发检查

Capacity和 Alarm两个 Assignment开始。Activity Group原位增加两个子项：

```text
容量评估   进行中
告警检查   进行中
```

内部 Tool Call默认不进入 Transcript，只在展开详情时显示经过脱敏的“已查询容量监控”“已读取核心告警规则”。

### T3：用户改变发布范围

用户在原 Chat输入：

> 今晚先只发 lf01，lf02不发。

这条 User Message进入 Transcript。UI Projector收到新的 Conversation Decision后，把 lf02 Activity原位更新为 `TARGET_REMOVED`。

### T4：Capacity Result返回

`runtime.result_produced` 不生成气泡。Merge Executor只接受 lf01结果后：

```text
lf01容量评估   已完成
lf02容量评估   目标已取消
```

Transcript出现一条基于已接受内容的简洁消息：

> lf01容量评估已完成；lf02已按你刚才的决定移出发布范围。

### T5：Database Agent请求输入

Database Activity进入 `WAITING_INPUT`。同一时间线出现 Interaction Card：

```text
本次是否包含数据库连接池配置变更？
[包含] [不包含]
```

用户选择“不包含”。卡片变为“已回答”，Database Activity恢复 Running。整个过程没有跳转到 Database Agent页面。

### T6：Artifact完成

容量报告、告警清单和数据库检查报告逐步进入 Artifact区域。默认只显示摘要；用户可以在当前 Chat打开侧边预览，关闭后仍回到同一滚动位置。

### T7：形成最终方案

当 Ledger确认验收条件满足，Finalizer基于当前 Conversation生成最终 Public Message和发布方案 Artifact。之前的 Activity Group折叠成：

```text
发布方案已形成：4项检查完成，1项目标取消，1次用户确认
```

用户历史最终仍然清晰：目标、范围变化、必要确认、已接受结论和最终方案。Agent数量和 Runtime差异只存在于可展开过程里。

---

## 18. 前端安全不只是防止 XSS

Agent UI同时面对内容安全、数据权限和操作授权。

### 不信任 Runtime返回的 UI

Runtime传来的 Markdown、URL、Component Name和 JSON Patch都需要校验。受控组件只允许白名单类型和属性；开放 HTML/iframe必须使用 Sandbox、CSP和独立 Origin，不能访问主页面 Cookie与 DOM。

### 不把 Tool Result默认公开

Tool Result可能包含主机 IP、客户数据、SQL、Token或内部错误栈。前端只接收服务端生成的 View Projection和有权限的 Artifact摘要。

### 不让UI按钮拥有业务权限

“批准发布”按钮只是发送 `interactionId + response`。服务端重新校验审批人、版本、Scope和有效期。修改浏览器请求不能绕过权限。

### 不展示私有 Reasoning

Reasoning Event只承载可公开摘要。隐藏 Chain-of-Thought、Developer Message和 Provider State不能因为 AG-UI有对应事件类型就自动发送。

### 防止跨线程对象混用

每个 Display Entity和 UI Event都校验 `tenantId/threadId/conversationId` 所有权。知道 Artifact ID或 Interaction ID不等于有权访问。

---

## 19. 怎样测试“一条 Chat”真的连续

UI测试不能只截图判断页面好看，还要验证身份、顺序、恢复和权限不变量。

| 场景 | 预期行为 |
|---|---|
| Capacity与 Alarm并发运行 | 一个Activity Group并发更新，不产生两个Thread |
| Handoff到Database Agent | 原 `threadId` 不变，只增加Activity子项 |
| Result尚未Merge | Transcript中没有正式结论 |
| 用户改变Scope后旧Result到达 | 只显示接受部分，旧范围不进入主消息 |
| Text Stream中间断线 | 使用相同Message ID恢复或标记Interrupted |
| 相同UI Event重复到达 | Entity只更新一次 |
| Activity Delta缺少前序Revision | 请求Snapshot，不盲目应用Patch |
| Cursor过期 | 使用完整View Snapshot恢复 |
| 页面刷新 | 不创建新CoordinationRun或AgentRun |
| 相同Interaction重复点击 | 服务端只接受一次，所有标签页同步Answered |
| Interaction已过期 | 卡片显示过期，不Resume旧Task |
| Artifact Grant撤销 | 保留审计卡片，正文读取被拒绝 |
| Runtime失败后选择备用Agent | 原Activity解释重试/切换，Thread不变 |
| 两个浏览器标签页发送消息 | 以Client Message ID去重并按服务端版本排序 |
| Agent返回未授权A2UI组件 | Renderer拒绝并记录安全事件 |

还需要属性测试：随机打乱多个 Runtime Event的到达顺序，只要后端最终领域状态相同，Chat View也应收敛到相同 Snapshot。UI结果不能依赖 Capacity一定比 Alarm先完成。

线上指标可以包括：

```text
frontend_projection_lag
ui_event_replay_count
ui_snapshot_fallback_rate
duplicate_ui_event_suppressed_count
interaction_pending_duration
stale_interaction_submit_rate
stream_resume_success_rate
activity_noise_compression_ratio
public_message_superseded_rate
thread_switch_caused_by_handoff_count
```

最后一个指标应该长期为零：专业 Agent Handoff不能导致用户 Thread切换。

---

## 20. 结语：用户历史是共享 Conversation的前端投影

多 Agent前端最容易走向两个极端：把所有后台事件都变成气泡，或者隐藏所有过程只显示一个转圈。One Chat Timeline提供了中间路径：

```text
Transcript
  保存用户长期需要阅读的连续对话

Activity
  展示并发任务、等待、失败和目标变化

Artifact
  承载可独立查看的详细产物

Interaction
  承载必须由用户完成的控制点
```

这套 View不等于 Runtime消息历史。多个 Agent可以使用不同框架、不同 AgentSession和不同远程 Task，但它们都映射到同一个前端 `threadId` 和 Backend `conversationId`。用户不需要理解谁在使用 LangGraph、Agent Framework还是 A2A，也不需要手工搬运结论。

CopilotKit可以提供 Chat、Thread、Generative UI和 Human-in-the-loop组件，AG-UI可以承载 Message、State、Activity和 Run Event，A2UI可以描述局部声明式 UI；平台仍然需要 UI Projector、Frontend Session Host、Merge感知的公开消息策略和企业级 Cursor/权限恢复。

最重要的一条规则是：

> **用户历史不是所有 Agent历史的拼接，而是共享 Conversation经过权限、合并和展示策略之后形成的前端投影。**

本文已经让 Pending Interaction在页面刷新后仍然存在，但还没有展开它如何控制后端执行。下一篇将进入 Human in the Agent Loop：Interaction为什么不是一张普通按钮卡，用户回答怎样精确恢复产生等待的 Assignment、Runtime Invocation和 AgentSession，以及审批过期、重复提交、越权和取消应如何处理。

---

## 参考资料

- [AG-UI：Events](https://docs.ag-ui.com/concepts/events)
- [AG-UI：Messages](https://docs.ag-ui.com/concepts/messages)
- [AG-UI：Serialization](https://docs.ag-ui.com/concepts/serialization)
- [AG-UI：Core Architecture](https://docs.ag-ui.com/concepts/architecture)
- [AG-UI Protocol：GitHub Repository](https://github.com/ag-ui-protocol/ag-ui)
- [CopilotKit：GitHub Repository](https://github.com/CopilotKit/CopilotKit)
- [CopilotKit：Thread & History Lifecycle](https://docs.copilotkit.ai/deepagents/threads-lifecycle)
- [CopilotKit：Generative UI Examples](https://github.com/CopilotKit/generative-ui)
