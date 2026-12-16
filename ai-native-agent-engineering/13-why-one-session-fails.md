---
title: "AI Native Agent 工程化实战——（13）：Session Explosion——为什么“一个 Session”最终会失控"
status: Draft
date: 2026-08-15
audience:
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - Web 前后端研发
  - 技术管理者
description: "从一个最初只有messages数组的Chat Session出发，逐步加入Tool、Checkpoint、Compaction、多Agent、Frontend Cursor、Interaction和Effect，使用写冲突、错误恢复、权限泄漏、保留周期冲突与Runtime升级等故障，推导为什么一个Chat不等于一个共享可变Session，以及逻辑所有权拆分为什么应先于物理服务拆分。"
---

# AI Native Agent 工程化实战——（13）：Session Explosion——为什么“一个 Session”最终会失控

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第十三篇。上一篇从一张确认卡展开了 Interaction、Human Response、Runtime Checkpoint、Resume Delivery 和 Effect State。状态越来越多以后，一个很自然的实现是把它们全部放进同一个 `session` 对象：用户只有一个 Chat，后台也只保存一条 Session记录。本文不先给出拆分架构，而是让这条记录实际运行一段时间，看看它会在哪些地方失控。

最早的 app-a 助手只有一个聊天接口：

```json
{
  "sessionId": "session-app-a",
  "messages": [
    {
      "role": "user",
      "content": "今晚要发布 app-a，请帮我形成上线方案"
    },
    {
      "role": "assistant",
      "content": "好的，我开始分析"
    }
  ]
}
```

这个设计没有错。单模型、一问一答、进程内执行时，Session就是一组有序消息。用户再次进入页面，服务端加载 `messages[]`；用户发送新消息，模型读取历史并继续回答。

后来能力不断增加：

```text
模型开始调用工具
  -> 需要保存Tool Call和Tool Result

工具可能运行十几分钟
  -> 需要保存Run、Task和Checkpoint

上下文越来越长
  -> 需要保存Compaction Summary

Release、Capacity、Database Agent开始协作
  -> 需要保存多份私有AgentSession和Assignment

页面需要显示并发进度
  -> 需要保存Activity、Artifact、Cursor和Snapshot

用户需要确认和审批
  -> 需要保存Interaction、Response、Authorization和Effect
```

为了继续保持“一个Chat一个Session”，团队不断给原对象增加字段。半年后，它变成了：

```json
{
  "sessionId": "session-app-a",
  "sessionVersion": 842,
  "messages": [],
  "summary": {},
  "conversationFacts": {},
  "frontend": {
    "cursor": "cursor-1872",
    "projectionVersion": 37,
    "expandedActivityIds": [],
    "pendingCards": [],
    "activeStreams": []
  },
  "coordination": {
    "coordinationRunId": "coord-run-37",
    "goal": {},
    "assignments": [],
    "ledger": {},
    "branches": []
  },
  "agentSessions": {
    "release-agent": {
      "developerMessages": [],
      "providerItems": [],
      "toolCalls": [],
      "compaction": {},
      "checkpoint": {}
    },
    "capacity-agent": {
      "developerMessages": [],
      "providerItems": [],
      "toolCalls": [],
      "compaction": {},
      "checkpoint": {}
    }
  },
  "interactions": [],
  "effectProposals": [],
  "approvals": [],
  "auditEvents": []
}
```

问题不只是文档越来越大、数据库读写越来越慢。更根本的问题是：

> **这份对象里的字段已经不再属于同一个业务聚合。它们没有共同的权威写入者、版本、生命周期、权限、恢复方式和升级节奏，却被迫共享一条Session记录。**

本文把这种现象称为 **Session Explosion**，即“Session语义膨胀”：不是 Session数量变多，而是一个名字不断吸收彼此无关的状态，最终无法再回答“Session究竟代表什么”。

本文的核心结论是：

> **一个Chat是用户体验上的连续身份，不是后端的一份共享可变对象。多种状态可以共同使用同一个 `conversationId`，却不必共享同一份Schema、同一个版本号、同一把锁和同一个生命周期。**

---

## 1. “Session”这个词为什么越来越模糊

传统 Web应用中的 Session通常表示一次登录或浏览器访问状态：Cookie、当前用户、过期时间和少量页面偏好。

Chat产品又把 Session理解成一条对话历史：

```text
sessionId
  -> messages[]
```

Agent Runtime中的 Session则更接近模型和工具的执行上下文：

```text
Agent instructions
Provider messages/items
Tool Call与Tool Result配对
Compaction Summary
Provider continuation
Model usage
```

Workflow Runtime还会把 Session理解成一个可恢复执行现场：

```text
当前Node
待运行Task
Pending Interrupt
Checkpoint Sequence
重试与错误状态
```

进入多Agent Web应用后，团队口中的“Session”可能同时指：

| 说话的人 | 他说的Session可能是什么 |
| --- | --- |
| 产品经理 | 用户历史列表中的一条Chat |
| Web前端 | 当前Thread、消息、Activity、Pending UI和Cursor |
| 会话后端 | 用户目标、公开消息、Fact、Decision和Artifact关系 |
| 编排平台 | 本轮Goal、Assignment、Branch和Ledger状态 |
| Agent开发者 | 模型消息、Tool状态和Compaction上下文 |
| Runtime开发者 | Checkpoint、Interrupt和恢复位置 |
| 安全团队 | Interaction、审批人、授权作用域和审计链 |
| 工具平台 | Tool Task、Effect、幂等键和现实资源版本 |

只要大家都说“把它放进Session”，系统就暂时不需要讨论所有权。但当某个字段出问题时，也没人知道：

```text
应该由谁修复
谁有权修改
是否可以删除
应该恢复页面还是恢复执行
是否需要通知其他Agent
升级哪个组件时要迁移它
```

所以真正危险的不是使用了 Session这个词，而是把“使用同一个ID关联”误解成“必须使用同一个对象共同写入”。

---

## 2. Mega Session是怎样一步步长出来的

大 Session通常不是一次架构设计出来的，而是每次增加能力时最短路径的累积。

### 第一阶段：只有聊天消息

```json
{
  "sessionId": "session-app-a",
  "messages": []
}
```

这个聚合有清晰不变量：消息按顺序追加，同一时刻只有一个请求处理。

### 第二阶段：加入模型和工具状态

```json
{
  "sessionId": "session-app-a",
  "messages": [],
  "toolCalls": [],
  "providerState": {},
  "tokenUsage": {}
}
```

此时 `messages[]`开始承担两种职责：用户历史和模型输入。

### 第三阶段：加入异步与恢复

```json
{
  "sessionId": "session-app-a",
  "messages": [],
  "run": {},
  "toolTasks": [],
  "checkpoint": {},
  "pendingInterrupt": null
}
```

Session不再只是数据，而是控制流所在位置。

### 第四阶段：加入多个Agent

```json
{
  "sessionId": "session-app-a",
  "messages": [],
  "currentAgent": "release-agent",
  "agents": {
    "release-agent": {},
    "capacity-agent": {},
    "database-agent": {}
  },
  "workflow": {}
}
```

一条记录开始被多个Runtime和Worker并发修改。

### 第五阶段：加入前端连续性

```json
{
  "sessionId": "session-app-a",
  "messages": [],
  "uiMessages": [],
  "activities": [],
  "artifacts": [],
  "cursor": "cursor-1872",
  "expandedNodes": []
}
```

页面偏好和业务事实开始共享事务与版本。

### 第六阶段：加入人机审批和真实副作用

```json
{
  "sessionId": "session-app-a",
  "messages": [],
  "pendingApprovals": [],
  "authorization": {},
  "effect": {},
  "audit": []
}
```

这时同一个对象已经同时承载展示状态、业务状态、执行状态和安全状态。

每一步单独看都很合理：增加两个字段比创建新的对象和接口更快。问题在于这些字段之间逐渐不存在能够由一个聚合根共同维护的不变量。

如果一次事务无法回答“这些字段为什么必须同时成功或同时失败”，它们就不应该仅仅因为都和同一个Chat有关而被放进同一个聚合。

---

## 3. 第一个故障：用户展开一个节点，Agent结果写不回来了

假设 Mega Session采用乐观锁：

```json
{
  "sessionId": "session-app-a",
  "sessionVersion": 41
}
```

19:30:00，Capacity Agent读取Session 41，开始查询两个机房的容量。这个任务需要30秒。

19:30:10，用户在页面展开“告警检查详情”。Frontend Session保存：

```json
{
  "expandedActivityIds": [
    "activity-alarm-94"
  ]
}
```

Mega Session因此从41更新到42。

19:30:30，Capacity Agent完成查询，准备写入：

```json
{
  "expectedSessionVersion": 41,
  "capacityResult": {
    "unit": "lf01",
    "safeGrayPercentage": 20
  }
}
```

数据库返回：

```text
VERSION_CONFLICT
expected = 41
actual   = 42
```

从一致性角度看，冲突检测完全正确；从业务角度看，这却是一场假冲突：用户展开一个页面节点与容量事实之间没有任何不变量。

团队通常有三种补救方式。

**方案一：重新读取整个Session并重试。**

Capacity Worker重新加载几十KB甚至几MB Session，将自己的结果合并进去。随着并发Agent增加，冲突和重试不断放大。

**方案二：对不同字段做Patch。**

Frontend只更新 `/frontend/expandedActivityIds`，Agent只更新 `/agents/capacity/result`。这减小了覆盖风险，却没有解决语义问题：整个对象仍然使用一个版本时会假冲突；取消全局版本时又无法保护跨字段不变量。

**方案三：给Session加一把悲观锁。**

Capacity Agent工作期间锁住Session。结果是用户不能提交新目标，Alarm Agent不能写进度，Pending审批也不能过期。

真正需要的是不同版本域：

```text
Frontend Projection Revision
  只保护页面投影顺序

Conversation Version
  只保护共享事实和用户决定

Capacity Branch Revision
  只保护容量分支结果
```

它们可以通过 `conversationId`关联，却不应该争抢同一个 `sessionVersion`。

---

## 4. 第二个故障：Agent压缩上下文，用户历史也被改写了

单Agent时期，`messages[]`看起来可以同时服务两种用途：

```text
用户打开Chat时展示
模型下一轮调用时输入
```

当历史超过模型预算，Runtime开始Compaction：

```text
56条旧消息 + Tool Result
  -> 一条Context Summary + 最近8条消息
```

如果Runtime直接改写共享 `messages[]`，用户刷新页面后会看到：

```text
原本56个聊天气泡
  -> “此前用户决定只发布lf01……”一条摘要
```

用户历史被模型上下文优化无意改写。

如果为了保护前端而禁止改写 `messages[]`，Runtime每次又只能加载全部历史，Compaction失去意义。

进一步考虑三个Agent：

```text
Release Agent需要发布约束和所有最终结论
Capacity Agent需要流量、机房和容量证据
Alarm Agent需要监控项、阈值和告警Owner
```

三者对“最近什么最重要”的判断不同，不可能共享一份Compaction Summary。

这说明同一场Chat至少存在三种“消息”：

### Display Message

用户长期阅读的前端展示对象，可以包含卡片、流状态和被替代标记。

### Conversation Message / Fact / Decision

多个Agent共同承认的公开业务语义，带版本、来源和权限。

### Runtime Item / Agent Context

特定Agent下一轮模型调用需要的Developer Message、Tool Result、Provider Item和有损摘要。

它们之间是投影关系，不是同一数组的不同字段：

```mermaid
flowchart LR
    C["Conversation Context<br/>目标、Fact、Decision、公共Message"]
    P["Context Projector<br/>权限、相关性、预算"]
    A1["Release Agent Context"]
    A2["Capacity Agent Context"]
    U["UI Projector"]
    F["Display Timeline"]

    C --> P
    P --> A1
    P --> A2
    C --> U
    U --> F
```

Agent Runtime可以丢弃并重建自己的Context Projection，不能因此删除用户历史；Frontend可以压缩Activity Delta，不能因此改变Conversation Fact。

---

## 5. 第三个故障：多个Agent共享一份可变Session

为了让三个Agent“看到同样上下文”，一个直觉方案是让它们共同追加同一份消息历史：

```text
messages[]
├── Release Agent模型输出
├── Capacity Agent Tool Call
├── Alarm Agent Tool Call
├── Capacity Tool Result
├── Database Agent Developer Message
└── Alarm Tool Result
```

这会出现比数据库冲突更严重的协议冲突。

**Tool Call与Tool Result可能错误配对。**

模型API通常要求Tool Result引用原 Tool Call ID，并按Provider规则进入后续输入。多个Agent并发追加时，一个Runtime可能读到另一个Runtime无法解释的 Tool ID。

**Developer Message可能互相污染。**

Release Agent的行为约束是形成上线方案；Capacity Agent的行为约束是只基于监控证据评估容量。共享Developer Message后，模型不知道哪一套规则适用于当前角色。

**Provider State不可跨产品解释。**

一个Agent可能使用Responses API Continuation，另一个使用Anthropic Content Block，第三个使用LangGraph Checkpoint。即使都能序列化成JSON，也没有共同恢复语义。

**Compaction会产生交叉影响。**

Capacity Agent为了节省Token压缩历史时，可能删除Release Agent尚未消费的Tool Result；Release Agent保留的发布细节又可能占满Alarm Agent的上下文预算。

**Runtime升级会变成全局迁移。**

Database Runtime升级自己的Checkpoint格式，理论上只影响Database AgentSession；在Mega Session中，整个用户Session都要随它迁移和回滚。

前面第六篇提出“一份Conversation Context + N份AgentSession”，不是为了增加对象数量，而是为了让每个Agent的模型协议保持自洽：

```text
共享用户目标、公开事实和决定
  !=
共享Developer Message、Tool Result和Provider State
```

---

## 6. 第四个故障：页面刷新变成了重新运行Agent

用户在Database Agent等待回答时刷新页面。Mega Session只有一个恢复接口：

```http
GET /sessions/session-app-a
```

服务端读到：

```json
{
  "lastUserMessage": "本次不包含连接池配置变更",
  "runStatus": "WAITING",
  "pendingInteraction": {},
  "checkpoint": {}
}
```

应用需要决定“恢复”是什么意思：

```text
恢复页面消息和Activity
恢复SSE Cursor之后的事件
恢复Pending Interaction卡片
恢复Runtime Checkpoint
重新发送最后一条User Message
重新启动整个Coordination Run
```

如果接口没有区分这些语义，最常见的错误是刷新后重发最后一条用户消息。于是：

```text
原Database Invocation仍在WAITING
+
新的Coordination Run再次创建Database Assignment
+
用户看到两张相同确认卡
+
两个Run都可能继续调用配置工具
```

正确恢复至少分为：

```text
View Recovery
  使用UI Cursor或Snapshot恢复页面，不产生业务Command

Conversation Recovery
  重放公开Event，恢复业务事实，不启动旧Runtime

Runtime Resume
  使用Checkpoint和Resume Command继续确定Invocation

Cold Rehydration
  旧AgentSession不可恢复时，基于当前Conversation创建新Invocation
```

刷新页面只授权第一种。它不能隐式获得恢复Agent或重复执行副作用的权限。

这也说明“是否可以重建”是区分状态的重要维度：Frontend Projection通常可以从后端Event重建；Conversation事实不能从浏览器缓存反推；Runtime Checkpoint丢失后只能降级为新执行，不能假装无损恢复。

---

## 7. 第五个故障：保留多久，没有一个统一答案

Mega Session常用一个TTL：最后活跃30天后删除。进入大型Agent应用后，这个规则同时作用于完全不同的数据。

| 状态 | 可能的保留需求 | 为什么 |
| --- | --- | --- |
| 输入框草稿、展开状态 | 小时或数天 | 只是使用便利，可丢失 |
| 高频UI Delta | 数小时或数天 | 可压缩成Snapshot |
| Chat展示历史 | 数月或按产品策略 | 用户需要回看 |
| Conversation Fact与Decision | 跟随业务Conversation | 多个Agent持续使用 |
| Coordination过程细节 | Run结束后短期保留 | 调试、成本和复盘 |
| AgentSession | Agent与Runtime版本可恢复期 | 依赖模型、Tool和Provider格式 |
| Runtime Checkpoint | Invocation完成后短期保留 | 主要用于故障恢复 |
| 原始Tool Result | 按数据等级和来源系统策略 | 可能包含敏感或大体量数据 |
| Pending Interaction | 直到回答、过期或撤销 | 决定控制流能否继续 |
| 审批与Effect审计 | 按合规和业务要求长期保留 | 需要证明谁授权了什么 |
| Artifact正文 | 按业务对象与ACL | 可能独立于Chat继续存在 |

统一保留30天会产生两种相反风险。

**为了恢复而过度保留。**

用户只想长期保存最终方案，系统却连Developer Message、完整Tool Result、Provider Continuation和过期Checkpoint一起保存，扩大敏感信息暴露面和迁移成本。

**为了清理而误删事实。**

Runtime Checkpoint完成后应该清理，团队删除整个Session，却连用户历史、审批记录和Artifact关系一起删除。

真正合理的保留策略应跟随状态的权威所有者和恢复目标，而不是跟随一个宽泛的Session ID。

即使所有数据暂时还在同一个MySQL集群，也应该使用不同表、分类、TTL Job和删除事件，避免一个 `DELETE FROM session`承担所有语义。

---

## 8. 第六个故障：知道Session ID，就看到了不该看的内容

用户有权打开 app-a Chat，不代表他有权读取与这场Chat相关的所有状态。

他通常可以看到：

```text
自己的消息
已发布的Assistant结论
有权限的Artifact摘要
需要自己处理的Interaction
```

他通常不应该看到：

```text
Agent Developer Message
模型私有Reasoning
未经Merge的候选Fact
其他用户的审批安全上下文
完整Tool Result中的主机、SQL和凭据
Provider Continuation
Runtime Checkpoint
Effect Executor使用的授权引用
```

如果API返回整个Session再让前端隐藏，敏感数据已经到达浏览器。CSS不显示、React不渲染都不是权限控制。

如果在一个Mega Schema上为每个字段增加权限表达式，任何新增字段都可能因为忘记标记而默认暴露。导出、备份、调试接口和日志也必须重复实现同一套字段过滤。

更麻烦的是，不同状态的授权主体不同：

```text
Conversation Message
  按Conversation参与者授权

Artifact正文
  按Artifact Grant和数据等级授权

Interaction
  按requiredActor、角色和Scope授权

AgentSession
  按Runtime运维与调试权限授权

Effect Audit
  按安全、审计和业务Owner授权
```

所以安全边界不能只写成：

```text
canReadSession(user, sessionId)
```

它需要按资源类型独立判定。知道 `conversationId`可以帮助定位相关资源，但不授予读取所有资源的能力。

---

## 9. 第七个故障：Runtime升级变成整个Chat系统升级

Release Runtime从Agent v12升级到v13，发生了以下变化：

```text
Developer Message更新
Tool Schema增加必填字段
Provider模型切换
Checkpoint State重命名
Compaction Summary格式变化
```

如果AgentSession和用户Conversation使用同一个Schema，平台只有两个选择。

**原地迁移所有历史Session。**

即使一条Conversation当前没有Release Agent运行，也要迁移它内部的Release Checkpoint。Capacity、Alarm等无关Agent也被拖入升级窗口。

**新旧Runtime同时理解整个Session。**

每个Runtime都要兼容Frontend字段、Conversation字段、其他Agent私有状态和安全字段。所谓“Runtime可替换”变成所有产品共享一份内部数据库协议。

如果Runtime私有状态由对应Runtime拥有，升级影响可以缩小为：

```text
旧Runtime继续恢复兼容Checkpoint
或
使用显式迁移器转换自己的AgentSession
或
旧AgentSession失效，基于稳定Conversation冷启动新Session
```

用户Chat仍能打开，因为公开历史不依赖某个Runtime能否加载旧Checkpoint。最多是某个未完成任务无法无损继续，平台显示“已基于当前对话重新开始分析”，而不是整条历史不可用。

这也是运行时剥离的最低条件：平台可以保存不透明 `runtimeSessionRef`和版本Binding，却不能要求所有Runtime把私有Checkpoint塞进一个平台Session Schema。

---

## 10. 一个 `sessionVersion` 为什么无法表达六种一致性

到这里可以看到，Mega Session最难解决的不是字段数量，而是版本语义。

一次 app-a协作可能同时处于：

```json
{
  "frontendProjectionVersion": 37,
  "lastAppliedUiCursor": "cursor-1872",
  "conversationVersion": 25,
  "coordinationRevision": 9,
  "capacityBranchBaseVersion": 24,
  "capacityBranchRevision": 4,
  "releaseRuntimeCheckpointSequence": 31,
  "databaseRuntimeCheckpointSequence": 18,
  "interactionRevision": 2,
  "effectProposalRevision": 3,
  "applicationConfigVersion": 103
}
```

这些版本分别回答不同问题。

| 版本 | 保护什么 | 哪些变化不应该让它前进 |
| --- | --- | --- |
| UI Projection Version | 前端展示实体是否按顺序更新 | Agent内部Checkpoint |
| UI Cursor | 浏览器消费到哪条展示Event | Conversation中未投影的内部事实 |
| Conversation Version | 共享Fact、Decision和公共Message顺序 | 用户展开节点、模型重试 |
| Coordination Revision | Goal、Assignment和分支计划 | 前端滚动位置 |
| Branch Base Version | Agent结果基于哪版共享事实 | 其他无关分支进度 |
| Runtime Checkpoint Sequence | 某Invocation执行到哪一步 | 用户历史标题修改 |
| Interaction Revision | 用户看到的问题是否仍是当前版本 | 无关Activity进度 |
| Effect Resource Version | 现实对象是否还是审批时状态 | 页面刷新和Agent Token输出 |

它们不是同一条全局时间线。

例如：

```text
Frontend Projection从37到38
  不代表Conversation产生新事实

Release Checkpoint从31到32
  不代表用户看到了新消息

Conversation从25到26
  不一定让所有Interaction失效

Application Config从103到104
  可能让审批失效，却不要求重写Chat历史
```

一个 `sessionVersion=842`无法说明“842是因为什么变化”。如果所有写入都让它前进，就制造大量假冲突；如果不同字段绕过版本检查，又无法阻止旧Agent覆盖新目标。

所以版本必须跟随不变量和单写者边界，而不是跟随“都属于一个用户Session”的表面关系。

---

## 11. 同样的问题也会出现在ID上

为了简单，团队可能让所有层共享同一个 `sessionId`：

```text
前端threadId
= conversationId
= coordinationRunId
= LangGraph thread_id
= A2A contextId
= AgentSession ID
```

这样初期映射最少，但会很快遇到问题。

**一个Conversation可以有多次Coordination Run。**

用户今天形成上线方案，明天继续做发布复盘。它们属于一条Chat，却是两个不同目标执行。

**一个Coordination Run可以创建多个AgentSession。**

Release、Capacity和Database Runtime都需要自己的私有上下文。

**一个AgentSession可以有多次Runtime Invocation。**

同一个专业Agent可能多轮接管、失败重试或升级后创建新Binding。

**一个Frontend Thread可以跨设备和页面会话。**

浏览器实例、输入框草稿和展开状态不应该决定Backend Conversation身份。

**外部Runtime ID的命名和安全域不同。**

A2A `contextId`由远程Agent Server管理，LangGraph `thread_id`定位它自己的Checkpoint。把平台 `conversationId`原样暴露给外部Runtime，会混淆租户、生命周期和访问控制。

更稳定的关系是：

```text
frontendThreadId
  -> conversationId
      -> coordinationRunId
          -> assignmentId
              -> runtimeBindingId
                  -> opaque runtimeSessionRef
                  -> runtimeInvocationId
```

这些ID共同描述一场用户体验，却各自拥有唯一性、权限和生命周期。

用户仍然只记住一个Chat URL。映射复杂性留在平台内部，不应该转嫁成多个历史记录。

---

## 12. 不要先问“拆成几个服务”，先问七个问题

发现Mega Session以后，很容易直接画微服务架构图。更可靠的方法是对每类状态逐项提问。

**谁拥有最终解释权。**

用户是否批准生产发布，应由Interaction与审批策略解释；Runtime日志中出现“用户同意”不能成为权威事实。

**谁可以写。**

Frontend可以更新展开状态，不能修改Conversation Fact；Agent Runtime可以更新自己的Checkpoint，不能直接把候选结论写成公共事实。

**生命周期是什么。**

状态跟随浏览器、Chat、Coordination Run、Agent版本、Interaction还是现实业务资源？

**是否可以重建。**

Frontend Projection可以从Event重建；Runtime Checkpoint通常不能从Assistant最终文本反向重建；审批记录不能从模型总结中恢复。

**一致性范围是什么。**

哪些字段必须在同一事务成功？Conversation Fact和它的Version需要原子提交；用户展开节点不需要和Capacity Result同一事务。

**权限和敏感等级是什么。**

状态是否允许发送给浏览器、其他Agent、普通运维人员或外部Runtime？

**谁负责升级和迁移。**

Frontend组件升级、Conversation Schema升级、Agent Tool Schema升级和Provider SDK升级，是否应该共享一次发布窗口？

把这七个答案写出来以后，边界通常会自然出现。

| 状态 | 权威所有者 | 主要写入者 | 生命周期 | 是否可重建 | 典型恢复方式 |
| --- | --- | --- | --- | --- | --- |
| Browser View State | 浏览器或Frontend Session | 当前用户界面 | 页面、设备或登录会话 | 可以 | 本地状态或偏好同步 |
| Frontend Projection | Frontend Session Host | UI Projector | 一条Chat的展示周期 | 可以 | Snapshot + UI Cursor |
| Conversation Context | Conversation Host | 用户命令、Merge Host | 业务Conversation | 不应依赖前端重建 | Conversation Event Replay |
| Coordination State | Coordinator | Ledger、Workflow | 一次Goal执行 | 部分可以 | Assignment与Checkpoint恢复 |
| Interaction | Interaction Host | Runtime请求、用户Response | 等待周期加审计周期 | 不能由UI卡片反推 | Response + Resume Outbox |
| AgentSession | 对应Agent Runtime | Agent Loop | Agent与Runtime版本周期 | 可冷启动但非无损 | Runtime原生Session恢复 |
| Runtime Checkpoint | 对应Agent Runtime | Workflow Executor | Runtime Invocation | 通常不能无损重建 | Checkpoint Resume |
| Effect State | Effect Executor | 受控工具和业务系统 | 现实副作用周期 | 以业务系统为准 | 幂等查询、补偿或人工确认 |
| Audit Record | 审计系统 | 各权威系统事件 | 合规周期 | 不能从业务快照替代 | 不可变日志与归档 |

这张表不是最终微服务列表。它只是说明哪些状态不应该继续共享同一份可变Session语义。

---

## 13. 开源产品已经在分别管理这些状态

“一条Chat背后有多种状态”并不是本文凭空创造的复杂度。不同开源Runtime和前端产品已经分别暴露了这些对象，只是它们没有替企业应用完成全部映射。

### LangGraph：Thread下保存的是Graph Checkpoint

[LangGraph Persistence](https://docs.langchain.com/oss/python/langgraph/persistence)把Graph State在每个执行Step保存为Checkpoint，并按 `thread_id`组织。一个 State Snapshot包含State Value、下一步Node、Task、Checkpoint ID、父Checkpoint和Step元数据；它支持故障恢复、Interrupt、Replay和Time Travel。

这是一份非常有价值的Runtime执行状态，但它不应自动成为企业Conversation的唯一事实源。Replay旧Checkpoint会重新执行之后的Node、模型调用和Interrupt，这和“用户打开一条历史消息”显然不是同一种操作。

LangGraph还区分Thread级Checkpoint和跨Thread的Store：前者保存某条执行线程的短期状态，后者保存跨Thread可访问的长期信息。这已经说明“所有记忆都放在同一个Thread State”并不是它的唯一模型。

### OpenAI Agents SDK：Session和RunState不是一回事

[OpenAI Agents SDK Sessions](https://openai.github.io/openai-agents-python/sessions/)用于跨多次Agent Run维护对话历史：Run前读取历史，Run后追加新Item。

当Run因审批暂停时，[RunState](https://openai.github.io/openai-agents-python/ref/run_state/)则保存继续这一次中断运行所需的模型响应、生成Item、Context、Usage和Interruption。恢复时仍可以传入同一个Session，让对话历史继续写入原存储。

也就是说，同一个SDK已经区分：

```text
Session
  多轮对话历史

RunState
  某次暂停Run的可序列化恢复现场
```

它们可以协同使用，却不是一个对象。

### Microsoft Agent Framework：不同Agent不共享同一个AgentSession

[Microsoft Agent Framework AgentSession](https://learn.microsoft.com/en-us/agent-framework/concepts/agents/conversations/session)被定义为跨Agent Run使用的对话状态容器。

更值得注意的是，[Handoff Orchestration](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/handoff)明确说明：参与Agent不共享同一个Session Instance，因为不同Agent类型可能有不同的 `AgentSession`实现，共享实例会导致上下文处理不一致。Orchestrator通过广播允许共享的用户和Agent消息保持上下文同步，而Tool相关内容不会广播给其他参与者。

Agent Framework还单独提供Workflow Checkpoint；[Durable Extension](https://learn.microsoft.com/en-us/agent-framework/hosting/azure-functions)分别描述持久Agent Session与Checkpoint Workflow/Orchestration进度。它再次验证：Agent对话上下文和多步工作流恢复状态虽然相关，却有不同的恢复职责。

### A2A：Context和Task是两个身份

[A2A Specification](https://a2a-protocol.org/latest/specification/)使用 `contextId`把相关Message和Task关联为连续上下文，用 `taskId`标识一次具体远程任务。同一个Context可以包含多个Task；Task进入Input Required后，客户端使用相同 `taskId/contextId`继续该任务。

所以A2A `contextId`不能既充当平台全局Conversation，又充当每次Runtime Invocation。外层仍需要保存自己的Conversation到Remote Task Binding。

### CopilotKit：可见Thread和原生Agent持久化可以并存

[CopilotKit Thread & History Lifecycle](https://docs.copilotkit.ai/deepagents/threads-lifecycle)使用稳定 `threadId`恢复用户可见的消息和事件历史，同时明确区分CopilotKit Thread的客户端生命周期与底层Agent框架自己的持久化边界。

[Rich Threads](https://docs.copilotkit.ai/agent-spec/threads)进一步保存消息、Generative UI、Tool Activity、State和Live Run连续性，并允许应用继续保留原生Agent存储。这个设计证明前端Thread可以负责丰富体验的重放，同时底层Runtime仍有自己的持久状态。

这些产品共同说明：

```text
Thread
Session
RunState
Checkpoint
Task
Context
```

不能只按名字对齐。接入平台前必须先问每个对象保存什么、由谁拥有、用于恢复什么。

同样要避免越界声称：目前没有一个上述项目开箱即用地同时提供本文完整的Frontend Session、企业Conversation Context、跨Runtime Coordinator、Interaction Host、Result Merge和Effect治理。它们提供的是可以组合的局部证据和实现能力。

---

## 14. 逻辑拆分不等于马上拆微服务

听到“Session应该拆分”，管理者最先担心的往往是：是不是又要增加五个服务、五套数据库和五个团队？

拆分至少有三个不同层次。

### 第一层：Schema和聚合拆分

不再使用一个Mega Session JSON，不再让无关状态共享全局 `sessionVersion`。

物理上仍可以位于同一个数据库：

```text
frontend_projection
conversation
coordination_run
interaction
runtime_binding
effect
```

AgentSession和Checkpoint如果Runtime本身支持持久化，则优先留在Runtime Store；如果早期仍由同一应用托管，也使用独立Schema和Port。

### 第二层：写入所有权拆分

即使在同一个进程中，也规定：

```text
Frontend Projector不能直接UPDATE Conversation
Coordinator不能直接改Runtime Checkpoint
Agent Runtime不能直接写公共Fact
浏览器不能直接把Interaction改成Approved
```

组件通过Application Port、Command和Event协作。单写者边界先于网络边界。

### 第三层：物理服务和团队拆分

当团队、SLO、扩缩容、数据等级或发布节奏已经明显不同时，再拆成独立服务和存储。例如Frontend Session需要高连接数与事件重放，Runtime需要GPU/模型调用和长任务Worker，Conversation需要稳定事务与长期数据治理。

三种实现可以比较为：

| 方案 | 部署方式 | 优点 | 主要风险 |
| --- | --- | --- | --- |
| Mega Session | 一个对象、共同写入 | 原型最快 | 权限、并发、恢复和升级互相耦合 |
| 逻辑拆分、物理同置 | 独立Schema/Owner，同进程或同库 | 成本可控，边界清晰，可渐进迁移 | 需要防止代码绕过Port直接联表写入 |
| 逻辑与物理都拆分 | 独立服务、Store和SLO | 团队与Runtime可独立演进 | 分布式一致性、运维和协议治理成本更高 |

对大型应用，逻辑拆分是基线；是否立刻物理拆分是组织和规模决策。

“同一个MySQL”不等于“同一个Session”。反过来，部署了多个微服务也不等于真正拆分：如果五个服务仍然共同更新一张Session表，耦合只是在网络后面继续存在。

---

## 15. 用户为什么仍然只有一个Chat

后台对象变多，不应该让用户看到多个历史记录。

用户侧唯一稳定身份仍然可以是：

```text
thread-app-a-release
```

它映射到一条Backend Conversation：

```text
thread-app-a-release
  -> conv-app-a-20260815
```

这条Conversation背后可以先后或并发出现：

```text
coord-run-37
├── asg-release-97
│   └── release-runtime/session-493/invocation-05
├── asg-capacity-81
│   └── capacity-runtime/thread-902/task-11
└── asg-database-93
    └── database-a2a/context-17/task-29
```

Frontend Session只订阅与 `threadId + conversationId`相关的UI Projection Event：

```text
Public Message
Activity
Artifact View
Interaction Card
Effect Status
```

专业Runtime的Session ID不进入历史列表，也不要求用户切换页面。Agent Handoff只是Activity和Assignment变化，不是创建新Chat。

所以：

```text
One Chat
  = 一个稳定的用户目标和展示入口
  + 一条可连续读取的公共历史
  + 对后台多种状态的统一投影

One Chat
  != 一个数据库Row
  != 一个messages数组
  != 一个Runtime thread_id
  != 所有Agent共用一个AgentSession
```

真正保证用户连续体验的是稳定映射、事件投影和恢复协议，而不是后端对象数量越少越好。

---

## 16. 怎样审计现有Session是不是已经失控

面对已有Session表，不需要立刻重写。先把每个字段做一次所有权盘点。

一个审计记录可以写成：

```json
{
  "fieldPath": "$.agentSessions.releaseAgent.checkpoint",
  "classification": "RUNTIME_PRIVATE",
  "authoritativeOwner": "release-runtime",
  "writers": [
    "release-runtime-worker"
  ],
  "readers": [
    "release-runtime-worker",
    "runtime-debugger"
  ],
  "lifecycle": "RUNTIME_INVOCATION",
  "retention": "7d-after-terminal",
  "rebuildability": "NOT_LOSSLESS",
  "sensitivity": "RESTRICTED",
  "versionDomain": "release-checkpoint-sequence",
  "recoveryOperation": "RUNTIME_RESUME",
  "targetBoundary": "AGENT_SESSION_STORE"
}
```

至少检查十个问题：

1. 这个字段描述展示、业务事实、协调、执行、授权还是审计；
2. 谁是最终解释者；
3. 当前有多少组件可以直接写它；
4. 哪些读取者其实不应该访问；
5. 它跟随浏览器、Conversation、Run、Agent版本还是业务资源；
6. 丢失后能否从权威Event重建；
7. 更新它应该让哪个Version前进；
8. 更新它是否真的需要和其他字段同一事务；
9. 哪个组件升级时要迁移它；
10. 删除它是否会破坏历史、恢复、审批或合规。

然后为字段归类：

```text
VIEW
CONVERSATION
COORDINATION
INTERACTION
RUNTIME_PRIVATE
EFFECT
AUDIT
```

可以优先寻找几个高风险信号：

```text
同一个字段被三个以上服务写入
前端Patch会增加Conversation Version
Runtime Checkpoint出现在用户查询API
Compaction会修改前端历史
页面刷新会创建新Agent Run
删除Chat会同步删除审批审计
一个Runtime升级要求迁移全部用户Session
只知道sessionId就能读取Tool原始结果
不同Agent共用Provider Message和Tool Call数组
```

出现其中任意一项，都说明Session已经不只是一个便利容器，而是在隐藏领域边界。

---

## 17. 迁移不需要一次切开所有数据

对现有Mega Session，可以采用渐进方式。

1. **停止继续增加无所有权字段。**

所有新字段必须声明 Classification、Owner、Version Domain和Retention。即使暂时仍存于同一表，也不能继续共用模糊语义。

2. **建立稳定身份映射。**

显式引入：

```text
frontendSessionId
conversationId
coordinationRunId
assignmentId
runtimeBindingId
runtimeSessionRef
```

先把“同一个ID到处复用”拆开。

3. **把Runtime私有状态变成不透明引用。**

平台不再读取和修改Provider State、Developer Message与Checkpoint，只通过Runtime Adapter执行Start、Inspect、Resume和Cancel。

4. **把Frontend View改成可重建投影。**

Chat页面读取Frontend Snapshot和Cursor；Frontend Session丢失时，从Conversation、Coordination和Interaction Event重建，而不是读取AgentSession。

5. **为Conversation建立单写者版本。**

用户Message、Decision、已确认Fact和合并结果由Conversation Host顺序提交。Agent Result先进入Proposal/Merge，不直接Patch大Session。

6. **拆开Retention和权限。**

Checkpoint、Tool原始结果、UI Delta、Conversation历史和审批审计分别应用自己的清理与访问策略。

7. **根据组织需要再物理搬迁。**

只有当现有部署无法满足独立扩缩容、SLO、数据隔离或团队发布时，才把已经形成逻辑边界的组件迁移到独立服务。

这种顺序可以避免“大爆炸式重写”：先让旧系统停止制造新的跨层依赖，再逐步替换读写路径。

---

## 18. 什么情况下一个Session仍然足够

本文不是说所有Agent应用都必须建立六套存储。

下面的应用继续使用一份Session完全合理：

```text
单用户或内部Demo
只有一个Agent和一个Runtime
一问一答，没有长时间异步任务
没有并发Agent
没有高风险副作用和审批
页面刷新允许重新开始
历史不需要长期治理
不存在跨团队和跨租户权限
```

这类系统的共同不变量确实可以是：

```text
同一个请求串行处理
同一份消息同时服务展示和模型输入
整个Session一起创建和删除
进程内状态丢失可以接受
```

真正的拆分触发点不是“消息达到多少条”，而是出现以下任意结构性变化：

| 触发点 | 为什么需要新边界 |
| --- | --- |
| 多个权威写入者 | 无法由一个聚合维护一致性 |
| 不同生命周期 | 无法使用同一TTL和删除语义 |
| 不同恢复操作 | 页面恢复、Conversation重放和Runtime Resume不能混用 |
| 不同权限范围 | Session级ACL过粗 |
| 多Agent并发 | 共享可变Context产生协议和写入冲突 |
| 多Runtime接入 | 私有State和升级格式不同 |
| Human-in-the-loop | 回答、恢复和Effect需要长期可靠关联 |
| 真实副作用 | 必须使用资源版本、授权和业务幂等 |

如果这些需求尚未出现，保持简单比提前搭建平台更重要；一旦出现，就应该优先建立逻辑所有权，而不是继续给Session增加字段和条件判断。

---

## 19. 怎样验证拆分解决了真实问题

架构验证不能只看表是否拆开，还要验证故障是否被隔离。

| 场景 | 应满足的不变量 |
| --- | --- |
| 用户展开Activity节点 | Frontend Revision前进，Conversation Version不变 |
| Agent执行Compaction | AgentSession变化，Chat Display History不被改写 |
| Capacity与Alarm并发完成 | 各自写Branch/Result，不争抢同一Session锁 |
| 用户刷新页面 | 恢复View，不创建Coordination Run或Agent Run |
| Frontend Session数据丢失 | 可以重建页面，不丢失Conversation事实 |
| Release Runtime下线 | 用户仍能读取Chat和已合并结果 |
| Runtime Checkpoint过期 | 明确降级为Cold Rehydration，不假装原Run恢复 |
| 用户无Artifact权限 | 即使能打开Chat，也无法读取Artifact正文 |
| 审批过期 | Interaction失效，不影响无关Conversation消息 |
| 删除UI偏好 | 不删除Conversation、AgentSession和审计记录 |
| Runtime升级私有Schema | 不要求迁移Frontend Session和其他Runtime Session |
| Conversation目标变化 | 只使相关Branch、Interaction和Effect失效 |
| 同库部署 | 仍通过Owner Port写入，禁止跨聚合直接UPDATE |

可以关注以下指标：

```text
mega_session_payload_bytes
cross_owner_session_write_count
unrelated_session_version_conflict_count
session_write_retry_rate
frontend_action_caused_conversation_conflict_count
page_refresh_started_run_count
runtime_checkpoint_exposed_to_frontend_count
compaction_changed_display_history_count
runtime_upgrade_cross_domain_migration_count
orphan_frontend_projection_count
orphan_runtime_binding_count
retention_policy_conflict_count
```

理想状态不是所有指标都变成零。例如Frontend Projection可能暂时找不到Runtime进度，需要进入可解释的 `UNKNOWN`并重建；真正应为零的是越权读取、刷新重复Run、Compaction改写用户历史和无关版本冲突。

---

## 20. app-a：一个页面背后的状态怎样各自变化

最后用同一条时间线观察拆分后的效果，但暂不决定每一层由哪个物理服务部署。

### T1：用户提交发布目标

用户看到：

> 今晚要发布 app-a，请帮我评估风险并形成上线方案。

状态变化：

```text
Frontend Projection
  增加一条User Display Message

Conversation Context
  提交User Message和Goal，Version 10 -> 11

Coordination State
  创建coord-run-37

Release Runtime
  创建release-agent-session-493
```

四层有关联，但不需要共同修改一条Session Row。

### T2：动态指派容量和数据库Agent

用户仍在原Chat看到一个Activity Group。

```text
Coordination State
  创建两个Assignment

Capacity Runtime
  创建自己的AgentSession和Checkpoint

Database Runtime
  创建自己的AgentSession或Remote Task

Frontend Projection
  增加两个Activity子项
```

没有为专业Agent创建新历史记录。

### T3：用户展开容量详情

```text
Frontend Session
  expandedActivityIds更新

其他状态
  全部不变
```

Capacity Agent结果不会因此产生版本冲突。

### T4：Capacity Agent执行Compaction

```text
Capacity AgentSession
  更新自己的Context Summary和Checkpoint

Conversation Context
  不变

Frontend历史
  不变
```

模型优化不再改变用户历史。

### T5：Database Agent等待用户确认

```text
Database Runtime
  保存Checkpoint和Interrupt

Interaction Host
  创建PENDING Interaction

Frontend Projection
  显示确认卡
```

用户刷新页面时，只恢复确认卡；回答后才发送精确Resume Command。

### T6：用户修改发布范围

```text
Conversation Context
  提交Decision，Version 24 -> 25

Coordinator
  重新评估相关Assignment

Interaction
  只撤销依赖旧范围的问题

Frontend Projection
  原位更新Activity和卡片
```

无关的告警检查和UI展开状态可以继续存在。

### T7：最终方案形成

用户看到一条稳定Assistant结论和几个Artifact入口。专业Agent的Checkpoint按Runtime策略清理，Conversation保留公开决定，审批与Effect按审计策略保留，Frontend高频Delta压缩成Snapshot。

用户始终只有一个Chat；后台状态不再被迫一起创建、一起锁定、一起升级和一起删除。

---

## 21. 第十三篇只证明“为什么分”，第十四篇回答“怎样分”

本文还没有决定：

```text
Frontend Session具体保存哪些JSON
Backend Session是否只保存Conversation Context
Coordination State是否独立部署
Interaction由前端平台组还是会话后端组维护
Runtime Binding存在哪个服务
一个Conversation如何映射多个AgentSession
三个团队之间使用哪些API和Event
```

这些是下一篇的任务。

本文只建立几个判断：

1. 用户只有一个Chat，不代表后台只有一个Session对象；
2. Display Message、Conversation Fact和Agent Context是不同投影；
3. UI、Conversation、Coordination、Interaction、Runtime和Effect需要不同版本域；
4. AgentSession和Checkpoint应该由对应Runtime解释，平台通过Binding引用；
5. 逻辑所有权拆分是基线，物理服务拆分是后续组织决策；
6. 同库部署可以保持边界，多服务部署也可能继续共享错误的Mega Session；
7. 真正需要统一的是ID映射、Command、Event和恢复协议，不是一个万能Session Schema。

第十四篇将基于这些结论，正式拆开Frontend Session、Backend Conversation Context和Runtime AgentSession，给出每一层具体保存的JSON、API、Event、恢复链路和团队责任边界。

---

## 结语

从 `messages[]`开始设计Session没有问题。问题出现在系统已经拥有多个写入者、多个Runtime、多个生命周期和多个恢复动作以后，仍然试图让所有状态共享一个对象。

Mega Session表面上减少了对象数量，实际上把复杂度转移到了：

```text
越来越大的Schema
越来越粗的权限
越来越频繁的写冲突
越来越危险的恢复入口
越来越困难的Runtime升级
越来越无法解释的删除策略
```

判断一组状态是否属于同一个Session，不应该问“它们是不是来自同一个Chat”，而应该问：

```text
它们是否由同一个Owner解释
是否必须在同一事务提交
是否共享相同版本语义
是否一起恢复
是否一起授权
是否一起升级
是否一起删除
```

只要答案不同，就应该先拆开逻辑所有权。

最终需要保留的核心认识是：

> **一条Chat是多个状态系统共同形成的产品投影。它需要一个稳定的Conversation身份和连续历史，但不需要所有组件共同修改一条Session记录。**

后台拆开，前台仍然连续；正是因为状态各自拥有明确边界，用户才不用在多个Agent历史之间切换，也不会因为一个Runtime升级或一个页面刷新而失去整场对话。

---

## 参考资料

- [LangGraph：Persistence](https://docs.langchain.com/oss/python/langgraph/persistence)
- [OpenAI Agents SDK：Sessions](https://openai.github.io/openai-agents-python/sessions/)
- [OpenAI Agents SDK：RunState](https://openai.github.io/openai-agents-python/ref/run_state/)
- [Microsoft Agent Framework：AgentSession](https://learn.microsoft.com/en-us/agent-framework/concepts/agents/conversations/session)
- [Microsoft Agent Framework：Handoff Orchestration](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/handoff)
- [Microsoft Agent Framework：Durable Extension](https://learn.microsoft.com/en-us/agent-framework/hosting/azure-functions)
- [A2A Protocol Specification](https://a2a-protocol.org/latest/specification/)
- [CopilotKit：Thread & History Lifecycle](https://docs.copilotkit.ai/deepagents/threads-lifecycle)
- [CopilotKit：Rich Threads](https://docs.copilotkit.ai/agent-spec/threads)
