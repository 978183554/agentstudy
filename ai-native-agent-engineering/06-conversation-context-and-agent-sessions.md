---
title: "AI Native Agent 工程化实战——（6）：Conversation Context——一个 Chat 为什么需要多份 AgentSession"
status: Draft
date: 2026-08-15
audience:
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - Web 前后端研发
description: "从一个 Chat 内多个专业 Agent 接力的场景出发，解释用户可见 Conversation、Backend Session 中的 Conversation Context、Coordination Ledger 与 Runtime 私有 AgentSession 为什么必须分开，以及 Agent 首次加入、再次接管和跨 Runtime 运行时如何共享事实而不共享可变 Session。"
---

# AI Native Agent 工程化实战——（6）：Conversation Context——一个 Chat 为什么需要多份 AgentSession

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第六篇。上一篇解决“根据任务进展，下一位 Agent 是谁”；本文继续解决另一个更容易混淆的问题：这些 Agent 都服务于同一个 Chat，是否意味着它们应该共用一份消息历史和 AgentSession？

答案是否定的。

用户在页面上只看到一条历史：

```text
用户：今晚要发布 app-a，请帮我评估风险并形成上线方案。
系统：正在分析变更范围……
系统：已发现流量放大风险，正在补充容量证据。
系统：请确认灰度回滚阈值。
用户：选择 TP99 超过 200ms 持续 3 分钟时回滚。
系统：已形成最终上线方案……
```

后台实际先后运行了 Release Agent、Dependency Agent 和 Capacity Agent。它们可能使用不同模型、不同 Developer Message、不同工具，甚至运行在三个不同的 Agent Runtime 中。

如果把“用户只有一个 Chat”理解成“后台也只能有一个 Session”，系统很快会遇到冲突：Capacity Agent 为什么要继承 Release Agent 的工具调用？Release Agent 的 Provider Response ID 能否交给另一个模型继续？两个 Agent 的 Developer Message 谁覆盖谁？跨 Runtime 时，又由谁解释另一套框架的 Checkpoint？

正确模型不是一份 Session 包办所有状态，而是：

```text
一个用户可见的 Conversation
  -> Backend Session 保存一份权威 Conversation Context
  -> 每个 Agent Runtime 保存自己的 AgentSession
  -> Context Projection 把需要共享的事实投影给目标 Agent
  -> AgentResult 把经过校验的结果写回 Conversation Context
```

因此，本文最核心的一句话是：

> **多个 Agent 共享的是同一场对话的目标、事实、决定和公开结果，不是共享同一个可变 `messages[]`，更不是共享同一份 AgentSession。**

---

## 1. 三种看起来简单的设计，为什么都会出问题

先不急着画正确架构。假设我们只有一个 Chat 页面，现在要让三个 Agent 参与，最容易出现三种实现。

### 1.1 所有 Agent 共同读写一份 `messages[]`

第一种实现把 Chat 历史直接当作所有 Agent 的模型输入：

```text
messages[]
├── user: 发布 app-a
├── developer: 你是 Release Agent
├── assistant: call query_code_change
├── tool: code diff
├── developer: 你是 Capacity Agent
├── assistant: call query_capacity
└── tool: capacity result
```

这份数组同时承担了用户历史、Agent 指令、Provider 协议状态和工具调用现场。它会产生至少四类冲突。

**第一类是角色冲突。** Release Agent 的 Developer Message 要求生成灰度和回滚方案，Capacity Agent 的 Developer Message 要求只依据容量证据判断水位。把两份指令放进同一个模型历史，后加入的指令可能覆盖前者，也可能让模型混合两个角色。

**第二类是协议冲突。** Tool Call 与 Tool Result 通常通过 `callId` 配对，部分 Provider 还要求它们在历史中的顺序和结构保持完整。Capacity Runtime 删除、重排或不认识 Release Runtime 的 Tool Item，下一次模型调用就可能因为配对不完整而失败。

**第三类是所有权冲突。** 两个 Agent 并发向同一个数组追加消息时，谁来决定顺序？如果两个分支都从版本 12 开始，一个写出版本 13A，另一个写出 13B，简单的最后写入覆盖会丢掉另一条结果。

**第四类是安全冲突。** 原始工具结果中可能包含只有 Release Agent 有权读取的代码、凭据引用或审批信息。共享 `messages[]` 相当于默认所有 Agent 具有相同权限。

这类设计可以完成同一 Runtime 内、同一信任边界下的简单 Group Chat，却很难成为跨团队、跨 Runtime 的平台事实源。

### 1.2 每切换一个 Agent，就创建一条新的 Chat 历史

第二种实现反过来做隔离：

```text
Chat 1：用户 <-> Release Agent
Chat 2：用户 <-> Dependency Agent
Chat 3：用户 <-> Capacity Agent
```

AgentSession 确实不再冲突，但代价全部转嫁给用户：用户要在多个历史记录之间寻找当前进度，重复解释 app-a、发布时间和变更范围，再把 Capacity Agent 的结论手工搬回 Release Agent。

更严重的是，平台失去了一个权威目标。Chat 1 中用户说“今晚只发 lf01”，Chat 3 仍可能基于旧信息评估两个机房。每个历史都局部正确，整体却没有一致的用户决定。

这正是本文要避免的体验：**后台可以有多个 AgentSession，前台不能因此裂成多个 Conversation。**

### 1.3 给每个 Agent 复制一份完整 Chat 历史

第三种实现试图兼顾两者：用户仍有一个 Chat，但每次调用 Agent 时都复制完整历史。

它比前两种合理，却仍有三个隐患：

1. **过量。** Capacity Agent 只需要发布目标、流量预测和相关证据，没有必要读取此前所有代码 Diff 和闲聊；
2. **泄漏。** 完整历史中可能包含目标 Agent 无权读取的工具结果和用户数据；
3. **过期。** 一份复制出来的历史没有版本身份，Agent 工作期间用户可能已经改变发布范围。

因此，“复制完整历史”只能作为很小场景的初始实现，不能成为 Context 传递的最终语义。真正需要共享的不是所有消息，而是一份有身份、有版本、有权限边界的 Conversation Context。

---

## 2. “共享同一个 Context”到底是什么意思

团队讨论多 Agent 时，经常会说：

> 不同 Agent 要使用相同的 Context。

这句话方向正确，但如果不继续定义，很容易被实现成“共享一个 Prompt”或“共享一个 Provider Thread”。更准确的含义应该是：所有 Agent 的工作都以同一个 Conversation 为业务事实源。

它们共享以下身份与语义：

```text
同一个 conversationId
+ 同一个用户目标及其最新版本
+ 同一组已经确认的用户决定
+ 同一组有来源、有时效的公开事实
+ 同一组允许共享的 Artifact
+ 同一套 Conversation Version 顺序
```

它们不需要共享以下运行现场：

```text
相同的模型 Prompt
相同的 Developer Message
相同的 Provider Message / Item 数组
相同的 Tool Call / Tool Result
相同的 Provider Response ID
相同的 Compaction Summary
相同的 AgentSession
```

可以把它理解为多个研发人员共同处理一张发布单。大家看到的是同一个发布目标、同一份已确认风险和同一组负责人决定；但每个人不需要共享自己的 IDE 进程、终端历史、临时草稿和访问凭据。

```mermaid
flowchart TD
    C["Conversation Context v18<br/>目标、决定、公开事实、Artifact"]
    C --> PR["Release Context Projection"]
    C --> PC["Capacity Context Projection"]
    C --> PA["Alarm Context Projection"]
    PR --> SR["Release AgentSession"]
    PC --> SC["Capacity AgentSession"]
    PA --> SA["Alarm AgentSession"]
    SR --> RR["Release AgentResult"]
    SC --> RC["Capacity AgentResult"]
    SA --> RA["Alarm AgentResult"]
    RR --> V["校验、授权与 Reducer"]
    RC --> V
    RA --> V
    V --> C
```

图中的三个 Context Projection 都来自 Conversation Context v18，却不必字节级相同。Release Agent 可以看到完整发布约束，Capacity Agent 只看到应用、机房、预估流量和容量证据，Alarm Agent 看到指标、阈值和责任人。

所以“相同 Context”真正要求的是：

- 所有 Agent 能追溯到同一个权威来源和版本；
- 相同 Fact ID 在不同 Agent 眼中具有相同业务含义；
- 用户的新决定能让旧投影失效；
- Agent 只能看到自己有权读取的部分；
- Agent 返回的结果必须经过平台校验才能成为新的共享事实。

它并不要求所有 Agent 看到完全相同的信息。恰恰相反，在权限正确的系统中，不同 Agent 的可见范围本来就可能不同。

---

## 3. 一场多 Agent 对话里，至少存在四类状态

到这里可以把用户看到的 Chat、第五篇的 Ledger 和第一篇的 AgentSession 放在同一张表中。

| 状态对象 | 它回答的问题 | 保存的主要内容 | 权威拥有者 | 生命周期 |
|---|---|---|---|---|
| Frontend Session | 页面当前展示到哪里、有哪些待交互控件 | `conversationId`、事件游标、草稿、展开状态、Pending UI | Web 前端或 BFF | 页面、设备或登录会话 |
| Conversation Context | 这条长期对话中，用户目标、决定和公开事实是什么 | 用户消息、公开答复、Decision、Fact、Artifact、版本 | Backend Session | 一条 Chat，可跨多次任务 |
| Coordination Ledger | 当前目标还缺什么、由谁处理、是否完成 | Acceptance Criteria、Gap、Assignment、进展、预算 | Multi-Agent Harness | 一次 CoordinationRun |
| AgentSession | 某个 Agent 下一轮如何继续自己的模型和工具循环 | Developer 配置、Provider Item、Tool 状态、Compaction、Continuation | 对应 Agent Runtime | 一个 Agent 的连续运行上下文 |

它们都可能被某些产品称为 Session、Thread 或 State，但概念上不能因为名称相同就合并。

**Frontend Session 不是业务事实源。** 浏览器记得用户展开了哪张容量卡片、SSE 已消费到哪个 Cursor。刷新页面后，这些状态可以重新计算或恢复；它不能决定“用户已经批准回滚阈值”，否则换设备登录就可能丢失业务决定。

**Conversation Context 不是模型消息数组。** 它保存对用户和平台有意义的长期事实。它需要独立于某个 Agent、某个模型和某种 Provider Schema，才能在 Runtime 替换后继续存在。

**Coordination Ledger 不是永久聊天记录。** 它为“形成本次上线方案”维护缺口和指派。任务完成后，有价值的结论可以提升到 Conversation Context；`noProgressRounds=2`、某次候选 Agent 被 Policy 拒绝等内部调度状态没有必要成为用户永久历史。

**AgentSession 不是 Conversation Context 的副本。** 它是一份私有执行现场。即使用户暂时没有看到新消息，AgentSession 也可能已经增加两轮模型 Item、三个 Tool Result 和一次 Compaction Checkpoint。

四者之间的关系可以概括为：

```text
Frontend Session 负责“怎么看”
Conversation Context 负责“共同承认了什么”
Coordination Ledger 负责“当前还缺什么”
AgentSession 负责“某个 Agent 怎么继续跑”
```

---

## 4. 这不是孤立设计：公开项目分别验证了四种分离关系

“一份 Conversation Context + N 份 AgentSession”并不是某个开源框架已经定义好的统一标准。目前也没有发现一个公开项目同时具备 Frontend Session、独立 Backend Conversation、跨 Runtime 动态指派和每个 Runtime 自有 AgentSession。

但它也不是凭空创造的架构。AutoGen、LangGraph、Claude Code、Anthropic Research、A2A 和 Letta 已经分别把其中不同的分离关系做进了产品或开源实现：

| 公开项目 | 共享的外层状态 | 隔离的内层状态 | Agent 之间怎样传递 | 与本文方案的主要差异 |
|---|---|---|---|---|
| AutoGen GroupChat | GroupChat Manager 的 `message_thread` | 每个参与 Agent 的 `model_context` / `llm_messages` | 公开消息发布给参与者 | Team State 通常作为同一 Runtime 的嵌套状态整体保存 |
| LangGraph Subgraph | Parent Graph State | Subgraph State、私有消息历史和 Checkpoint Namespace | Wrapper 映射父子 State | Parent State 默认仍是 Runtime State，不是独立 Backend Conversation |
| Claude Code Subagent | 用户所在的主 Conversation | 每个 Subagent 的独立 Context Window | 委派 Prompt 进入，最终结果返回 | 普通 Subagent 通常是一次性上下文，不是长期 AgentSession |
| Anthropic Research System | Lead Agent 的任务计划和综合上下文 | 每个研究 Subagent 的独立 Context Window | Subagent 返回压缩后的研究结果 | 公开资料重点是一次研究任务，不是 Web Session 持久化 |
| A2A Protocol | `contextId` 关联相关 Task 与 Message | 远端 Agent 的 Memory、Tool 和 Runtime State 保持不透明 | Message、Task、Artifact 与状态事件 | 不定义平台 Conversation Context，也不规定远端 AgentSession Schema |
| Letta | 可挂载到多个 Agent 的 Shared Memory Block | 每个 Agent 自己的身份、消息历史和其他 Memory | 共享 Block 或 Archive | Shared Memory 不等于带版本和证据校验的 Conversation 事实源 |

这些项目验证的是同一个方向上的不同切面。把它们放在一起看，比寻找一个“与本文完全同构”的产品更有说服力。

### 4.1 AutoGen 与 LangGraph：共享协调状态和 Agent 私有状态可以同时存在

AutoGen 是目前最容易从公开状态结构中看到这种分离的例子。它的 [Managing State](https://microsoft.github.io/autogen/dev/user-guide/agentchat-user-guide/tutorial/state.html) 文档展示了 Team State 的实际序列化结果：GroupChat Manager 保存一份 `message_thread`，每个参与 Agent 又保存自己的 `AssistantAgentState.llm_messages`。

把示例裁剪成结构关系，大致是：

```json
{
  "type": "TeamState",
  "agent_states": {
    "group_chat_manager": {
      "message_thread": [
        {"source": "user", "content": "评估 app-a 发布"},
        {"source": "release_agent", "content": "发现容量风险"}
      ],
      "current_turn": 2
    },
    "release_agent": {
      "agent_state": {
        "type": "AssistantAgentState",
        "llm_messages": [
          {"source": "user", "content": "评估 app-a 发布"},
          {"source": "release_agent", "content": "..."}
        ]
      },
      "message_buffer": []
    },
    "capacity_agent": {
      "agent_state": {
        "type": "AssistantAgentState",
        "llm_messages": []
      },
      "message_buffer": []
    }
  }
}
```

这里已经存在两个不同事实：GroupChat Manager 知道团队对话进行到哪里；每个 Agent 保存自己用于模型调用的 Context。AutoGen 的 [GroupChat API](https://microsoft.github.io/autogen/stable/reference/python/autogen_agentchat.teams.html)还明确说明，团队保存状态时会分别调用每个 Participant 和 GroupChat Manager 的 `save_state()`。

这与本文的逻辑分层很接近：共享对话状态不需要等于参与者私有模型状态。但 AutoGen 默认把它们包在同一个 Team State 中，通常由同一个 Runtime 一起保存和恢复。它证明了“逻辑上必须分开”，没有直接解决 Backend Session 与多个独立 Runtime 的物理所有权问题。

LangGraph 提供了另一种实现方式。[Subgraph 文档](https://docs.langchain.com/oss/python/langgraph/use-subgraphs)明确把“每个 Agent 保留私有消息历史”列为 Parent Graph 与 Subgraph 使用不同 State Schema 的常见场景。Parent 调用 Subgraph 时，通过 Wrapper 把外层 State 转换为子图输入，再把子图输出转换回 Parent State：

```text
Parent Graph State
  -> parent_to_capacity_input()
  -> Capacity Subgraph 私有 State / Checkpoint
  -> capacity_output_to_parent_patch()
  -> Parent Graph State
```

这两个转换函数在语义上分别对应本文的 Context Projection 和 AgentResult Reducer。Subgraph 还可以选择每次委派新建状态，或者通过 `checkpointer=True` 在同一个 Thread 内保留自己的跨调用状态；不同 Subgraph 或不同 Invocation 使用独立 Checkpoint Namespace，避免直接共写一份消息历史。

LangGraph 的边界也很清楚：Parent Graph State 和 Subgraph Checkpoint 默认仍属于同一个 Graph Runtime，Parent 的 `thread_id` 不会自动成为大型 Web 产品的 Backend Conversation。如果需要跨团队、跨 Runtime，仍要把 Parent State 外移或在外面增加 Conversation Host。

### 4.2 Claude Code 与 Anthropic Research：用户留在主对话，子 Agent 使用独立 Context

如果要向不关心持久化表结构的人解释这种设计，Claude Code 的产品行为更直观。它的 [Subagent 文档](https://code.claude.com/docs/en/sub-agents)明确说明：普通 Subagent 从新的隔离 Context Window 开始，不继承父 Conversation 的完整历史和 Tool Result；主 Agent 通过委派 Prompt 传递必要任务，Subagent 完成后把结果返回主 Conversation。

```text
用户所在的主 Conversation
  -> 委派：只发送目标、相关文件和约束
  -> Subagent 独立读取大量文件、日志和工具结果
  -> 返回一份最终结果
  -> 主 Conversation 继续
```

从用户体验看，这已经非常接近本文希望达到的效果：用户没有被带到新的历史记录中，大量子任务上下文也没有塞回主对话。它同时说明“Context Projection”不必等于复制完整聊天历史。

差异在于，Claude Code 普通 Subagent 主要是一次性委派。它有独立 Context Window，但不一定在下次被调用时恢复同一个长期 AgentSession。因此它验证了 Context 隔离和结果回传，没有完整验证本文的 `runtimeSessionRef + Warm Resume`。

Anthropic 公开的[多 Agent Research System](https://www.anthropic.com/engineering/multi-agent-research-system)采用类似结构：Lead Agent 规划研究方向，多个 Subagent 在各自独立 Context Window 中并行搜索，最后只把压缩后的重要发现交回 Lead Agent。官方文章把独立 Context Window 视为扩展并行推理容量和隔离探索轨迹的重要原因。

这项生产实践进一步验证了：共享目标不要求共享全部推理历史；专业 Agent 可以在自己的上下文中消耗大量 Token，外层只接收压缩结果。它公开的重点仍然是研究任务的推理架构，而不是长期 Web Conversation、Frontend Session 和故障恢复 Schema。

### 4.3 A2A：共享的是协议 Context，远端 Runtime 内部必须保持不透明

前面几个项目主要发生在同一个产品或 Runtime 内。跨 Runtime 场景中，与本文 Runtime Binding 最接近的公开标准是 [A2A Protocol](https://github.com/a2aproject/A2A/blob/main/docs/specification.md)。

A2A 明确区分：

```text
contextId  逻辑关联一组相关 Task 和 Message
taskId     标识一次有状态、可持续更新的工作
Artifact   表达任务形成的输出
内部状态   远端 Agent 的 Memory、Tool 和实现细节，对调用方保持不透明
```

这与“平台只保存 `runtimeSessionRef`，不解释远端 AgentSession”非常接近。但 A2A 的 `contextId` 是远端 Agent Server 的上下文身份，不应该不加转换地当作平台的全局 `conversationId`。

同一个用户 Conversation 调用两个远端 Agent 时，更合理的关系是：

```json
{
  "conversationId": "conversation-88",
  "runtimeBindings": [
    {
      "agentId": "release-agent",
      "runtimeId": "release-a2a-server",
      "remoteContextId": "a2a-context-release-7"
    },
    {
      "agentId": "capacity-agent",
      "runtimeId": "capacity-a2a-server",
      "remoteContextId": "a2a-context-capacity-9"
    }
  ]
}
```

这样既保留用户侧统一 Conversation，也尊重不同远端 Agent 对自己 Context 的所有权。A2A 可以承载 Message、Task、Artifact、状态更新和长任务交互，但它没有规定：平台怎样保存一条用户 Chat、哪些远端结论能提升为 Confirmed Fact、多个远端 Context 如何合并为同一 Conversation。这部分仍需要 Backend Session 和 Multi-Agent Harness。

### 4.4 Letta、Agent Framework 与 ADK：消息历史、共享 Memory 和运行状态正在继续分层

Letta 从 Memory 角度验证了另一种分离。[Letta Memory Block 文档](https://docs.letta.com/guides/core-concepts/memory/memory-blocks)允许一个独立 Block 同时挂载给多个 Agent；Block 更新后，所有挂载它的 Agent 都能看到新内容，而每个 Agent 仍保留自己的 Persona、其他 Memory 和消息历史。

```text
Shared Memory Block：app-a 已确认事实
├── Release Agent 私有历史和 Persona
├── Capacity Agent 私有历史和 Persona
└── Alarm Agent 私有历史和 Persona
```

这与“共享 Fact + 私有 AgentSession”的方向一致，但 Shared Memory 仍不能直接等同于 Conversation Context。多个 Agent 直接修改同一个 Block 时，默认缺少本文要求的 Conversation Version、证据引用、Fact Candidate 校验和单写者 Reducer。Letta 证明共享知识可以独立于 Agent 历史存在；企业 Conversation 仍需要在其上增加业务一致性规则。

Microsoft Agent Framework 和 Google ADK 则从基础状态模型上提供了补充证据。Agent Framework 把 `AgentSession` 定义为跨 Agent Run 使用的状态容器，并提醒把同一 Session 复用于不同 Agent 配置或 Provider 可能产生无效上下文。[自托管文档](https://learn.microsoft.com/en-us/agent-framework/hosting/self-hosting)进一步把 `SessionStore` 与 `HistoryProvider` 描述为可分离的持久化部分；Durable Extension 还分别持久化 Agent Session 和 Workflow Checkpoint。

Google ADK 的[对话上下文文档](https://adk.dev/sessions/)则区分 Session、State 和 Memory：Session 表示当前交互线程并包含事件历史，State 保存当前 Session 的动态数据，Memory 用于跨 Session 的可搜索信息。它们没有直接给出本文的跨 Runtime Conversation Host，却共同说明“消息历史、运行状态和更长生命周期的共享信息”已经不再被当作一份简单数组处理。

综合这些公开实现，可以得到一条更可靠的证据链：

```text
AutoGen / LangGraph
  -> 证明共享协调状态可以和参与 Agent 的私有状态分开

Claude Code / Anthropic Research
  -> 证明主对话可以只向子 Agent 投影任务，并只接收压缩结果

A2A
  -> 证明跨 Runtime 协作不应要求访问远端内部 Session、Memory 和 Tool

Letta
  -> 证明共享知识可以独立于每个 Agent 的私有历史存在

Agent Framework / ADK
  -> 证明 Session、History、Checkpoint、State 和 Memory 正在按生命周期拆分
```

因此本文方案真正新增的，不是“Agent 之间要隔离上下文”这个判断，而是把已经被分别验证的模式组合成大型 Web 应用所需的完整所有权结构：

```text
一个 Frontend Chat
+ 一份 Backend Conversation Context
+ N 个 Runtime Binding
+ N 份 Runtime 私有 AgentSession
+ Context Projection
+ 经过校验的 AgentResult / Artifact 回写
```

这些公开项目也共同暴露了目前仍然缺少的那一层：很少有 Agent Runtime 原生提供独立于自身 Checkpoint、同时面向 Web 用户、前端事件、跨 Runtime 权限和长期业务事实的 Backend Conversation Host。它通常仍然需要由应用平台建设。

---

## 5. Backend Session 保存的 Conversation Context 长什么样

Conversation Context 不是一段不断追加的纯文本。它至少需要同时保存对话身份、用户可见历史、结构化决定、已确认事实、Artifact 引用和版本信息。

下面是 app-a 场景在用户确认回滚阈值后的 Backend Session 示例：

```json
{
  "backendSessionId": "backend-session-88",
  "tenantId": "tenant-sre",
  "userId": "user-2048",
  "conversationContext": {
    "conversationId": "conversation-88",
    "version": 18,
    "title": "app-a 8 月 15 日发布评估",
    "status": "ACTIVE",
    "currentGoal": {
      "goalId": "goal-release-20260815",
      "description": "评估 app-a 今晚发布风险并形成可执行上线方案",
      "createdFromMessageId": "msg-user-101"
    },
    "timeline": [
      {
        "eventId": "event-101",
        "type": "USER_MESSAGE",
        "messageId": "msg-user-101",
        "contentRef": "content://messages/msg-user-101",
        "visibleToUser": true
      },
      {
        "eventId": "event-114",
        "type": "AGENT_ACTIVITY",
        "activity": "正在补充两个机房的容量证据",
        "visibleToUser": true
      },
      {
        "eventId": "event-129",
        "type": "USER_DECISION",
        "decisionId": "decision-rollback-threshold",
        "visibleToUser": true
      }
    ],
    "decisions": [
      {
        "decisionId": "decision-rollback-threshold",
        "question": "TP99 超过 200ms 持续多久时回滚？",
        "answer": "3 分钟",
        "decidedBy": "user-2048",
        "decidedAt": "2026-08-15T19:49:20+08:00",
        "supersedes": null
      }
    ],
    "confirmedFacts": [
      {
        "factId": "fact-expected-peak-qps",
        "subject": "app-a.expected_peak_qps",
        "value": 16800,
        "unit": "qps",
        "evidenceRefs": ["artifact://dependency/da-91"],
        "validUntil": "2026-08-15T23:00:00+08:00"
      },
      {
        "factId": "fact-capacity-headroom",
        "subject": "app-a.capacity_headroom",
        "value": 0.28,
        "unit": "ratio",
        "evidenceRefs": ["artifact://capacity/ca-27"],
        "validUntil": "2026-08-15T22:30:00+08:00"
      }
    ],
    "artifacts": [
      {
        "artifactId": "ca-27",
        "type": "capacity_assessment.v1",
        "uri": "artifact://capacity/ca-27",
        "classification": "INTERNAL",
        "producedByAssignmentId": "assign-capacity-13"
      }
    ],
    "activeCoordinationRunId": "coord-88-01",
    "createdAt": "2026-08-15T19:30:00+08:00",
    "updatedAt": "2026-08-15T19:49:20+08:00"
  },
  "eventCursor": 129,
  "retentionPolicy": "release-conversation-180d"
}
```

这份数据刻意没有保存以下内容：

- Release Agent 的完整 Developer Message；
- Capacity Agent 查询指标时的所有原始 Tool Result；
- 某家 Provider 的 Response ID 和内部 Item；
- 模型未验证的草稿、推测和私有推理；
- Runtime 如何压缩自己的历史；
- Worker 租约和某次 Model Attempt 的网络错误。

不是因为这些信息不重要，而是因为它们分别属于 AgentSession、ToolTask、AgentRun 或审计存储。Conversation Context 只保留跨 Agent、跨 Runtime、跨用户轮次仍具有稳定业务含义的内容。

`version=18` 也不是数据库行的普通更新时间。每次影响共享语义的提交都产生新版本，例如新增用户决定、确认 Fact、撤销 Artifact 或改变 Goal。Agent 接受 Context Projection 时必须知道它基于哪个版本，平台才能判断它返回结果时前提是否已经过期。

---

## 6. Runtime 私有的 AgentSession 又保存什么

第一篇已经沿着模型 API Schema 解释过 AgentSession。进入多 Agent 场景后，需要新增的不是更多 Provider 字段，而是明确这些字段不能自动越过 Runtime 边界。

下面用一份规范化 JSON 表达 Release Runtime 内部的 AgentSession。它不是平台要求所有 Runtime 实现的统一物理 Schema，而是为了说明内容归属：

```json
{
  "agentSessionId": "release-session-7",
  "agentId": "release-agent",
  "agentVersion": "release-agent@12",
  "modelProfile": "reasoning-medium",
  "developerConfigRef": "agent-config://release-agent/12",
  "providerState": {
    "serviceSessionId": "provider-thread-r-771",
    "continuationRef": "provider-response-42",
    "opaqueStateRef": "runtime-blob://release/session-7/provider-state"
  },
  "history": {
    "historyProviderRef": "history://release/session-7",
    "lastProviderItemSequence": 83,
    "compactionCheckpointRef": "compaction://release/session-7/cp-4"
  },
  "toolState": {
    "lastCallSequence": 17,
    "pendingToolTaskIds": [],
    "deliveredToolResultIds": ["tool-result-code-impact-204"]
  },
  "runState": {
    "lastAgentRunId": "run-release-12",
    "lastCheckpointRef": "checkpoint://release/run-12/step-19"
  },
  "privateMetadata": {
    "draftPlanRef": "runtime-blob://release/session-7/draft-8"
  }
}
```

Capacity Runtime 有自己的 Session：

```json
{
  "agentSessionId": "capacity-session-9",
  "agentId": "capacity-agent",
  "agentVersion": "capacity-agent@5",
  "modelProfile": "tool-heavy",
  "developerConfigRef": "agent-config://capacity-agent/5",
  "providerState": {
    "serviceSessionId": null,
    "continuationRef": null,
    "opaqueStateRef": "runtime-blob://capacity/session-9/provider-state"
  },
  "history": {
    "historyProviderRef": "history://capacity/session-9",
    "lastProviderItemSequence": 26,
    "compactionCheckpointRef": null
  },
  "toolState": {
    "lastCallSequence": 8,
    "pendingToolTaskIds": [],
    "deliveredToolResultIds": [
      "tool-result-lf01-81",
      "tool-result-lf02-82"
    ]
  },
  "runState": {
    "lastAgentRunId": "run-capacity-27",
    "lastCheckpointRef": "checkpoint://capacity/run-27/step-11"
  }
}
```

两份 Session 关联同一个 `conversation-88`，但关联关系没有通过复用 AgentSession 建立，而是由平台保存的 Runtime Binding 建立，后文会给出 JSON。

模型 API 中常见字段进入多 Agent 架构后的归属大致如下：

| 模型或 Runtime 状态 | 默认归属 | 为什么不直接进入 Conversation Context |
|---|---|---|
| Developer Message / Agent Instructions | AgentSession 或 Agent 配置 | 属于专业角色的私有行为约束，可能相互冲突 |
| Provider Response / Thread ID | AgentSession | 只对特定 Provider、模型和历史有效 |
| Tool Call ID / Tool Result 配对 | AgentSession、ToolTask | 用于恢复执行协议，不等于用户认可的事实 |
| Stop Reason / Incomplete Reason | ModelInvocation、AgentSession | 描述某次模型生成为何停止 |
| Usage / Token Budget | AgentRun、AgentSession | 服务运行控制和成本核算，不是聊天事实 |
| Compaction Summary | AgentSession | 是为某个 Agent 继续推理生成的有损投影 |
| Reasoning Summary | AgentSession；必要时转为审计摘要 | 不能默认当作跨 Agent 事实传播 |
| 最终公开答复 | 通过校验后进入 Conversation Context | 对用户可见并具有长期对话意义 |
| 结构化 AgentResult | 先进入 Assignment Inbox | 仍需 Schema、权限、证据和版本校验 |

这张表并不意味着所有工具结果永远不能共享。Capacity Agent 生成的 `capacity_assessment.v1` 可以成为公开 Artifact；但原始监控接口响应、临时查询错误和模型如何解释它们，仍留在 Capacity Runtime。共享的是经过定义和校验的业务结果，不是整个执行现场。

---

## 7. Agent 第一次加入 Conversation 时，实际收到什么

19:30，用户提交 app-a 发布需求。Router 首先选择 Release Agent。Backend Session 此时已经把用户消息提交为 Conversation v10，Multi-Agent Harness 创建 Assignment：

```json
{
  "assignmentId": "assign-release-01",
  "conversationId": "conversation-88",
  "coordinationRunId": "coord-88-01",
  "agentCapability": "release.assessment",
  "objective": "识别 app-a 变更影响并形成发布评估入口结论",
  "basedOnConversationVersion": 10,
  "expectedResultSchema": "release_impact.v1"
}
```

Release Agent 第一次参与这场对话时，不存在可恢复 Session。平台和 Runtime 依次完成：

```text
1. Registry 根据 Capability 解析目标 Agent 和 Runtime
2. Backend Session 基于 Conversation v10 生成 Context Projection
3. Policy 去掉目标 Agent 无权访问的内容
4. Runtime 创建 release-session-7
5. Runtime 加载 release-agent@12 的 Developer 配置和工具
6. Runtime 把 Assignment Objective 与 Context Projection 注入新 Session
7. 创建 AgentRun 并开始模型、工具循环
8. 保存 Runtime Binding 和 lastDeliveredConversationVersion=10
```

随后 Release Agent 发现预计流量可能放大，提出 Capacity Handoff。Policy 批准后创建 `assign-capacity-13`。Capacity Agent 第一次加入时收到的不是 Release Agent 的完整消息数组，而是一份有边界的 Context Projection：

```json
{
  "projectionId": "projection-capacity-v13-01",
  "sourceConversationId": "conversation-88",
  "sourceConversationVersion": 13,
  "targetAgentCapability": "capacity.assessment",
  "assignment": {
    "assignmentId": "assign-capacity-13",
    "objective": "评估预计峰值 QPS 增长 40% 后两个机房的容量水位",
    "successCriteria": [
      "覆盖 lf01 和 lf02",
      "给出峰值 CPU、TP99 与实例冗余",
      "标注证据时间窗口"
    ]
  },
  "conversation": {
    "goal": "评估 app-a 今晚发布风险并形成上线方案",
    "userConstraints": [
      "发布时间为 22:00",
      "不得在缺少回滚方案时全量发布"
    ],
    "relevantDecisions": []
  },
  "facts": [
    {
      "factId": "fact-expected-peak-qps",
      "value": 16800,
      "unit": "qps",
      "evidenceRefs": ["artifact://dependency/da-91"]
    }
  ],
  "artifactRefs": [
    {
      "uri": "artifact://dependency/da-91",
      "allowedOperations": ["READ_SUMMARY", "READ_METRICS"]
    }
  ],
  "excludedCategories": [
    "release-agent-developer-instructions",
    "raw-code-tool-results",
    "provider-continuation-state"
  ]
}
```

`excludedCategories` 在真实请求中不一定需要传给模型，但在审计记录中很有价值：它能说明平台不仅“忘了传某些内容”，而是依据明确策略排除了它们。

Capacity Runtime 用这份投影创建自己的 `capacity-session-9`。从此它可以多轮调用容量工具、等待异步任务和压缩自己的历史，而不污染 Release AgentSession。

这里先只定义投影的概念边界。如何按数据分级、Agent Capability、最近消息、Artifact 和 RAG 生成投影，是下一篇的主题。

---

## 8. Agent 再次接管时，既不能失忆，也不应该重放全部历史

19:49，用户确认回滚阈值后，Multi-Agent Harness 决定让 Release Agent 生成最终方案。此时 `release-session-7` 已经存在，但它上次看到的是 Conversation v13，当前 Conversation 已经推进到 v18。

最简单的两种恢复方式都不理想：

- 只恢复旧 AgentSession：Release Agent 不知道容量结论和用户新决定；
- 清空旧 Session，重放完整 Conversation：它会丢掉私有工具现场，也会重复消耗上下文和模型预算。

更合理的方式是“私有 Session 恢复 + Conversation Delta 同步”：

```text
1. 通过 Runtime Binding 找到 release-session-7
2. Runtime 恢复自己的 Provider State、Tool 状态和 Compaction Checkpoint
3. Backend Session 读取 lastDeliveredConversationVersion=13
4. 计算 Conversation v14-v18 中对 Release Agent 可见的变化
5. 形成不可由模型伪造的 System-managed Context Delta
6. Runtime 把 Delta 注入 AgentSession 的新一轮输入
7. Agent 基于原有私有上下文和最新共享事实继续运行
8. 成功提交后，把 lastDeliveredConversationVersion 更新为 18
```

Context Delta 可以写成：

```json
{
  "type": "CONVERSATION_CONTEXT_DELTA",
  "conversationId": "conversation-88",
  "fromExclusiveVersion": 13,
  "toInclusiveVersion": 18,
  "changes": [
    {
      "type": "FACT_CONFIRMED",
      "factId": "fact-capacity-headroom",
      "value": 0.28,
      "unit": "ratio",
      "artifactRef": "artifact://capacity/ca-27"
    },
    {
      "type": "USER_DECISION_RECORDED",
      "decisionId": "decision-rollback-threshold",
      "answer": "TP99 超过 200ms 持续 3 分钟时回滚"
    },
    {
      "type": "ASSIGNMENT_COMPLETED",
      "assignmentId": "assign-capacity-13",
      "resultRef": "artifact://capacity/ca-27"
    }
  ],
  "integrity": {
    "generatedBy": "backend-session-host",
    "projectionPolicyVersion": "release-projection@6"
  }
}
```

这个 Delta 不是普通 User Message。Runtime 应将它标记为平台生成的上下文更新，避免用户或工具通过伪造文本声称“某项审批已完成”。

如果 AgentSession 已因保留期被清理，也不意味着 Conversation 丢失。平台可以创建新的 Release AgentSession，以当前 Conversation Context、相关 Artifact 和必要历史摘要重新冷启动；只是无法再继续旧 Provider 的私有推理轨迹。这种降级应该被记录为 `COLD_REHYDRATION`，而不是假装原 Session 被完整恢复。

---

## 9. AgentResult 如何从私有 Session 进入共享 Conversation

如果平台只控制读取，却允许 Agent 任意写 Conversation，隔离仍然没有意义。模型输出和工具结果都属于不可信输入，必须经过一条“提议—校验—提交”的路径。

Capacity Agent 完成后返回：

```json
{
  "agentResultId": "agent-result-capacity-27",
  "assignmentId": "assign-capacity-13",
  "agentId": "capacity-agent",
  "basedOnConversationVersion": 13,
  "resultSchema": "capacity_assessment.v1",
  "summary": "两个机房在预计峰值下均有余量，最小实例冗余为 28%",
  "factCandidates": [
    {
      "subject": "app-a.capacity_headroom",
      "value": 0.28,
      "unit": "ratio",
      "evidenceRefs": ["artifact://capacity/ca-27"]
    }
  ],
  "artifactManifests": [
    {
      "artifactId": "ca-27",
      "type": "capacity_assessment.v1",
      "checksum": "sha256:8bd2...",
      "classification": "INTERNAL"
    }
  ],
  "handoffProposals": [],
  "privateStateRefs": [
    "runtime-blob://capacity/session-9/provider-state"
  ]
}
```

`factCandidates` 这个名称很重要。Agent 可以提出事实候选，但不能直接把它写成 `confirmedFacts`。Coordinator 至少要完成：

1. 校验 AgentResult 是否对应当前 Assignment；
2. 校验 `capacity_assessment.v1` Schema；
3. 校验证据 Artifact 是否存在、校验和是否匹配；
4. 校验 Agent 是否有权对该 Fact 类型提出写入；
5. 检查 `basedOnConversationVersion` 之后是否出现冲突用户决定；
6. 对时效、单位、应用和机房范围执行领域规则；
7. 由单一 Reducer 原子提交新的 Conversation Version；
8. 通过 Outbox 通知 Ledger、Frontend Session Host 和后续 Agent。

只有通过这些检查，`app-a.capacity_headroom=0.28` 才从 Capacity Agent 的局部结论变成所有后续 Agent 可以依赖的共享事实。

反过来，以下内容仍然留在 Runtime：

```text
Capacity Agent 调用了几次模型
某次模型为什么选择 query_lf02_capacity
工具第一次超时的完整错误堆栈
Provider Continuation Token
模型生成但最终放弃的容量猜测
为压缩上下文形成的私有摘要
```

这就是共享与隔离真正发生的边界：不是按“文本看起来是否有用”决定，而是按稳定 Schema、证据、权限和生命周期决定。

---

## 10. 跨 Runtime 时，Backend Session 只保存绑定，不解释私有状态

假设 Release Agent 使用 Microsoft Agent Framework，Capacity Agent 使用 LangGraph，另一个诊断 Agent 使用团队自研 Runtime。Backend Session 不应该引入三套 Checkpoint Schema，也不应该把远端 Session 序列化后塞进自己的数据库。

平台只需要保存一份 Runtime Binding：

```json
{
  "bindingId": "binding-conv88-capacity",
  "tenantId": "tenant-sre",
  "conversationId": "conversation-88",
  "agentId": "capacity-agent",
  "agentVersion": "capacity-agent@5",
  "runtime": {
    "runtimeId": "capacity-langgraph-runtime",
    "runtimeType": "REMOTE",
    "protocol": "platform-agent-executor.v1",
    "endpointRef": "service://capacity-agent-runtime"
  },
  "runtimeSessionRef": "opaque://capacity-langgraph/thread/9",
  "lastDeliveredConversationVersion": 18,
  "lastAcceptedAgentResultId": "agent-result-capacity-27",
  "status": "ACTIVE",
  "createdAt": "2026-08-15T19:38:10+08:00",
  "updatedAt": "2026-08-15T19:47:30+08:00"
}
```

`runtimeSessionRef` 对 Backend Session 来说是不透明引用。它只把引用交还给原 Runtime，由原 Runtime 决定如何恢复：

```text
Agent Framework Runtime
  -> 加载自己的 AgentSession / HistoryProvider / Workflow Checkpoint

LangGraph Runtime
  -> 加载自己的 thread_id / checkpoint_id / Store 状态

自研 Runtime
  -> 加载自己的 Event Log / Snapshot / Provider State
```

平台与 Runtime 之间真正需要稳定的是行为契约，而不是内部表结构：

```text
CreateOrResumeAgentRun
GetRunStatus
CancelRun
ResumeAfterInteraction
ReturnAgentResult
ReturnRuntimeEvents
```

每次请求都带 `conversationId`、`assignmentId`、Context Projection、幂等键和授权上下文；每次结果都带 `runtimeSessionRef`、`agentRunId`、来源 Conversation Version 和结构化 AgentResult。

这也回答了“能否让不同 Agent Runtime 复用同一套开放协议”的问题：可以，但协议复用的是 Assignment、事件、结果和恢复行为，不是强迫所有 Runtime 共用一份 AgentSession Schema。

### 统一 Runtime 与分开存储仍然是一个管理决策

如果所有 Agent 都使用同一个 Runtime，企业可以选择把 Conversation Context、Workflow Checkpoint 和 AgentSession 放进同一套基础设施，减少系统数量和初期建设成本。很多框架的原生 Handoff 和 Group Chat 在这个模式下最容易使用。

但即使物理共库，也建议保留逻辑边界：

```text
conversationId != agentSessionId
ConversationContext Schema != Runtime Checkpoint Schema
Conversation Retention != AgentSession Retention
```

如果企业要求多个团队独立选择 Runtime，就应进一步采用严格分离：Backend Session 保存 Conversation Context 和 Runtime Binding，各 Runtime 保存自己的 AgentSession。代价是需要统一 Executor 协议、Context Projection 和 AgentResult Schema，收益是 Runtime 可以独立升级、替换和扩缩容。

| 决策 | 统一 Runtime 基建 | Conversation 与 AgentSession 分开 |
|---|---|---|
| 初期接入 | 更简单，可使用原生 Handoff/Checkpoint | 需要额外协议和绑定服务 |
| Runtime 选择 | 团队受统一技术栈约束 | 不同团队可以选择不同实现 |
| 上下文治理 | 容易直接共享，但也容易过度共享 | 必须显式投影，边界更清晰 |
| 故障恢复 | 一个框架统一负责 | 外层恢复 Assignment，内层恢复 AgentRun |
| 替换成本 | Conversation 可能绑定 Runtime Schema | Conversation 可保持，替换 Binding 即可 |
| 运维复杂度 | 较低 | 较高，需要跨 Runtime 观测与一致性 |

这不是非黑即白的选择。企业可以先统一 Runtime，同时从第一天保留逻辑 ID 和 Schema 边界；真正出现跨团队需求时，再把部分 Agent 迁移为 Remote Executor，而不改变用户的 Conversation。

---

## 11. 用户看到什么，Frontend Session 又保存什么

虽然本文重点是 Backend Conversation 与 Runtime AgentSession，但最终目的仍是让用户保持一条连续历史。

Frontend Session 可以保存：

```json
{
  "frontendSessionId": "frontend-session-device-31",
  "activeConversationId": "conversation-88",
  "lastConsumedEventCursor": 129,
  "visibleActivities": [
    {
      "activityId": "activity-capacity",
      "label": "容量评估",
      "state": "COMPLETED",
      "expanded": false
    }
  ],
  "pendingInteractions": [],
  "draft": null,
  "presentation": {
    "showTechnicalDetails": false
  }
}
```

它没有保存完整 AgentSession，也没有把 `capacity-session-9` 当作新的 Chat。它始终订阅 `conversation-88` 的前端事件流，根据 Cursor 展示当前进度。

三层在 app-a 场景中的变化如下：

| 时刻 | 用户在前端看到什么 | Frontend Session 保存什么 | Backend Session 保存什么 | Agent Runtime 保存什么 |
|---|---|---|---|---|
| 19:30 提交需求 | 一条用户消息和“正在分析” | `conversation-88`、Cursor、活动卡片 | 用户消息、Goal、Conversation v10 | 创建 Release AgentSession |
| 19:38 动态指派容量 | “正在补充容量证据” | 更新 Activity，不切换 Chat | Handoff、Assignment 引用、Conversation v13 | 创建 Capacity AgentSession |
| 19:47 容量完成 | 容量卡片完成 | Cursor 前进、卡片变为完成 | 新增 Artifact 和 Confirmed Fact | Capacity Session 保留原始工具现场 |
| 19:49 请求确认 | 原 Chat 中出现确认卡 | Pending Interaction | 保存待决策对象 | CoordinationRun 等待，不占用 Worker |
| 19:50 用户确认 | 确认卡显示已回答 | 清除 Pending，保留展示状态 | 保存用户 Decision、Conversation v18 | Release Session 收到 Context Delta |
| 19:52 输出方案 | 原 Chat 出现最终方案 | 消费最终消息事件 | 保存公开答复、完成当前 Goal | 各 Runtime 按保留策略保存或清理 Session |

用户能看到“容量 Agent 已完成”这样的 Activity，但不需要进入 Capacity Agent 的历史。前端展示的是 Conversation Event 的投影，不是把各 Runtime 的原生 Stream 不加区分地拼接到页面。

关于 Text、Activity、Artifact、Interrupt 如何通过 AG-UI 呈现，以及刷新、断线后如何重放，将在前端文章中继续展开。本文只建立所有权：Frontend Session 保存展示连续性，Conversation Context 保存业务连续性，AgentSession 保存执行连续性。

---

## 12. 完整时间线：一个 Conversation，三份 AgentSession

现在把整条链路放在一起：

```mermaid
sequenceDiagram
    participant U as 用户 / 一个 Chat
    participant F as Frontend Session
    participant B as Backend Session
    participant O as Multi-Agent Harness
    participant R as Release Runtime
    participant C as Capacity Runtime

    U->>F: 提交 app-a 发布需求
    F->>B: AppendUserMessage(conversation-88)
    B-->>F: Conversation v10 / event cursor 101
    B->>O: GoalCreated(conversation-88, v10)
    O->>R: Assignment + Context Projection v10
    R->>R: 创建 release-session-7
    R-->>O: release_impact.v1 + Handoff Proposal
    O->>B: 提交公开 Fact / Conversation v13
    O->>C: Capacity Assignment + Projection v13
    C->>C: 创建 capacity-session-9
    C-->>O: capacity_assessment.v1
    O->>B: 校验并提交 Fact、Artifact / Conversation v17
    B-->>F: 容量完成、请求用户确认
    F-->>U: 原 Chat 显示确认卡
    U->>F: 选择 3 分钟回滚
    F->>B: SubmitDecision(conversation-88)
    B-->>O: Conversation v18
    O->>R: Resume release-session-7 + Delta v14-v18
    R-->>O: final_release_plan.v1
    O->>B: 提交最终公开答复
    B-->>F: 最终消息事件
    F-->>U: 原 Chat 展示上线方案
```

在这条时间线中：

- 用户从未改变 `conversationId`；
- Release 与 Capacity 从未共享一个 `agentSessionId`；
- Backend Session 从未解释 Runtime 内部的 Provider State；
- Runtime 从未直接写入权威 Confirmed Fact；
- Frontend Session 从未把页面状态当作用户业务决定；
- Release Agent 再次接管时既保留自己的私有现场，也获得最新共享事实。

这就是“一个 Chat 内多个 Agent 使用相同 Context”的准确实现：统一业务事实源，隔离运行时状态，通过版本化投影和结构化结果连接。

---

## 13. 需要验证的不是“Agent 能否回答”，而是边界是否守住

第六篇讨论的是状态所有权，因此测试重点不只是最终答案质量。

| 测试场景 | 必须观察到的结果 |
|---|---|
| Release Handoff 给 Capacity | 用户仍使用原 `conversationId`，Capacity 创建独立 AgentSession |
| Capacity 冷启动 | 只收到授权 Context Projection，不收到 Release Developer Message |
| Release 再次接管 | 恢复原 Session，并只同步缺失的 Conversation Delta |
| Runtime Session 已清理 | 基于 Conversation Context 冷重建，不声称完整恢复旧 Provider 状态 |
| 用户改变发布范围 | 旧 Projection 标记过期，基于旧版本的结果不能直接提交 |
| Agent 返回未经验证的“事实” | 只形成 Fact Candidate，不进入 `confirmedFacts` |
| Tool Result 含敏感数据 | 原始结果留在 Runtime，公开 Artifact 按分类和权限投影 |
| 前端刷新或换设备 | 从 Backend Conversation 与事件 Cursor 恢复，不依赖浏览器保存业务决定 |
| Capacity Runtime 不可用 | Conversation 仍存在，可以改绑同 Capability 的另一 Runtime |
| Runtime 升级 Agent 版本 | 不复用与新配置不兼容的 AgentSession，Binding 记录新版本 |

线上还应监控：

- 一个 Conversation 创建了多少 AgentSession，是否出现无意义膨胀；
- Context Projection 中无关内容和敏感内容的拦截比例；
- AgentResult 被 Schema、权限、证据或版本校验拒绝的原因；
- Warm Resume 与 Cold Rehydration 的比例和成本差异；
- Conversation Delta 的平均大小以及完整重放比例；
- Runtime Binding 找不到、过期或指向不兼容 AgentVersion 的次数；
- 前端切换 `conversationId` 的异常次数；
- 用户决定在不同 Agent 之间传播所需的版本延迟。

如果用户仍需要把结论从一个 Agent Chat 复制到另一个，说明 Conversation 层没有真正统一；如果所有 Agent 都能看到彼此的私有 Tool Result，说明 AgentSession 没有真正隔离；如果 Runtime 一下线，用户历史也无法打开，说明平台 Conversation 与 Runtime Session 仍然绑在一起。

---

## 14. 结语：同一场对话，不等于同一个运行现场

用户理解的“Session”通常很简单：我打开一条历史，继续刚才的话题。进入多 Agent 工程后，这个词同时被浏览器、Backend、编排器和 Agent Runtime 使用，才产生了大量混淆。

本文把它们拆成四种连续性：

```text
Frontend Session
  -> 页面展示连续性

Conversation Context
  -> 用户与业务事实连续性

Coordination Ledger
  -> 当前任务决策连续性

AgentSession
  -> 单个 Agent 执行连续性
```

用户只有一个 Chat，意味着 Backend Session 必须提供一份稳定的 Conversation Context，而不是要求所有 Agent 共用同一份 Runtime Session。

多个 Agent 使用相同 Context，意味着它们从同一个版本化事实源获得目标、决定、Fact 和 Artifact；不意味着它们使用相同 Prompt、Developer Message、Tool Result、Provider Continuation 或 Compaction State。

最终结构是：

```text
一个 Conversation Context
  + N 个 Runtime Binding
  + N 份 Runtime 私有 AgentSession
  + 版本化 Context Projection
  + 经过校验的 AgentResult 回写
```

这套结构既能支持同一 Runtime 内的原生 Handoff，也能让不同团队使用不同 Agent Runtime。物理上可以先统一部署，逻辑上仍应把 Conversation 与 AgentSession 分开；否则框架 Checkpoint 一旦成为用户历史的唯一事实源，未来的替换、治理和权限隔离都会变得困难。

到这里，我们只回答了“共享什么、隔离什么、归谁保存”。下一篇会进入更具体的问题：Context Projection 到底如何生成？目标 Agent 应该收到最近几轮消息、完整 Artifact、结构化摘要还是按需检索结果？怎样按租户、角色、能力和数据等级过滤，又怎样防止一个 Agent 通过 Handoff 把提示注入和越权数据传给另一个 Agent？

---

## 参考资料

- [Microsoft AutoGen：Managing State](https://microsoft.github.io/autogen/dev/user-guide/agentchat-user-guide/tutorial/state.html)
- [Microsoft AutoGen：Group Chat Teams API](https://microsoft.github.io/autogen/stable/reference/python/autogen_agentchat.teams.html)
- [Microsoft Agent Framework：Session](https://learn.microsoft.com/en-us/agent-framework/agents/conversations/session)
- [Microsoft Agent Framework：Self-host Agent Framework applications](https://learn.microsoft.com/en-us/agent-framework/hosting/self-hosting)
- [Microsoft Agent Framework：Durable Extension](https://learn.microsoft.com/en-us/agent-framework/integrations/durable-extension)
- [LangGraph：Persistence](https://docs.langchain.com/oss/python/langgraph/persistence)
- [LangGraph：Memory](https://docs.langchain.com/oss/python/langgraph/add-memory)
- [LangGraph：Subgraphs](https://docs.langchain.com/oss/python/langgraph/use-subgraphs)
- [Claude Code：Create custom subagents](https://code.claude.com/docs/en/sub-agents)
- [Anthropic：How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- [A2A Protocol Specification](https://github.com/a2aproject/A2A/blob/main/docs/specification.md)
- [Letta：Memory blocks](https://docs.letta.com/guides/core-concepts/memory/memory-blocks)
- [Google ADK：Conversational Context — Session, State, and Memory](https://adk.dev/sessions/)
- [Google ADK：State](https://adk.dev/sessions/state/)
