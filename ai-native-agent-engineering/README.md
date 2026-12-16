---
title: "AI Native Agent 工程化实战｜系列写作大纲"
status: Planning
audience:
  - Agent 工程师
  - 架构师
  - Web 前后端研发
  - AI 平台研发
  - 技术管理者
related:
  - "../../agent-runtime-technical-blog.md"
  - "../../designs/2026-08-12-large-web-multi-agent-architecture.md"
---

# AI Native Agent 工程化实战｜系列写作大纲

## 1. 系列定位

本系列不从大型平台架构图讲起，而是采用自底向上的方式：先拆解 Single-Agent Harness 如何驱动一次 Agent Run、管理 AgentSession 和执行上下文，再逐步扩大到多 Agent 编排、Context 传递、跨 Runtime 协作、前端展示、人机交互和企业 Session 架构。

系列主线：

```text
Single-Agent Harness
  -> 长上下文与 Compaction
  -> Tool Engine 与可恢复 Agent Run
  -> Multi-Agent Harness 与动态编排
  -> Agent 间 Context 传递与并发合并
  -> 跨 Runtime 协作与开放协议
  -> 一个 Chat 中的多 Agent 前端呈现
  -> 人与 Agent 的 Interrupt/Resume
  -> Session 状态膨胀与职责拆分
  -> 大型 Web 多 Agent 总体架构
  -> 大型企业实践验证
```

核心用户体验始终不变：

> 用户只使用一个 Chat 页面和一条连续历史记录。专业 Agent 的切换、并发和跨 Runtime 协作都发生在后台，不要求用户寻找不同机器人或切换多个历史会话。

## 2. 贯穿全系列的示例

用户在一个 Chat 页面提出：

> 今晚要发布 app-a，请帮我评估风险并形成上线方案。

随着文章逐渐深入，后台过程被分层展开：

```text
Release Agent 读取当前对话和发布目标
  -> 异步查询代码变更、调用拓扑和当前监控
  -> Dependency Agent 发现下游容量风险
  -> 调用 handoff_to_capacity_agent
  -> Capacity Agent 并发评估两个机房
  -> Ledger 发现当前结果缺少监控和回滚闭环
  -> 动态指派 Alarm Audit Agent
  -> Alarm Audit Agent 请求用户确认回滚阈值
  -> 用户在原 Chat 中确认
  -> Release Agent 基于同一 Conversation 形成最终方案
```

这个场景不是预先写死的串行流程。Agent 可以主动 Handoff；Agent 未 Handoff 时，Ledger 可以根据任务完成度、进展、循环、风险和权限，动态决定继续当前 Agent、选择下一个 Agent、并发执行、重新规划或请求人工处理。

## 3. 系列目录

### 第一阶段：Single-Agent Harness——模型之外的执行系统

#### AI Native Agent 工程化实战——（1）：从聊天气泡到 AgentSession——Harness 保存了什么

回答的问题：

- 大模型 API 为什么从 `prompt -> text` 演进到 Message、Content Block 和异构 Item；
- `role`、Tool Call、Tool Result、Call ID、Stop Reason 和 Usage 分别服务于什么流程；
- Reasoning、Provider Continuation、Background 和 Compaction 为什么会进入 Session；
- 如何从主流 API 的共有抽象设计可恢复、可审计的 AgentSession；
- Provider 专有状态如何在保持原样续接的同时，与平台规范层解耦；
- 一次 Tool Call 前后发生故障时，哪些状态必须持久化才能安全恢复。

边界：只讨论单个 Agent 的 Session 内部结构，暂不引入 Frontend Session 和 Backend Session。

#### AI Native Agent 工程化实战——（2）：Context Engine——长上下文与 Compaction

正文：[02-context-compaction.md](./02-context-compaction.md)

回答的问题：

- 持久化历史、模型输入上下文和长期记忆为什么不是一回事；
- 什么时候触发上下文压缩；
- 如何为模型输出和下一次工具结果预留令牌空间；
- 如何保留最近轮次、用户决定、否定约束和关键工具证据；
- 如何压缩超长工具结果，并使用结构化锚点摘要；
- 如何避免摘要漂移和被压缩掉的旧结论重新出现。

边界：聚焦单 Agent 的长上下文管理，不展开跨 Agent 的上下文投影。

#### AI Native Agent 工程化实战——（3）：Tool Engine——工具为什么要从一次调用变成可恢复任务

正文：[03-async-tool-runtime.md](./03-async-tool-runtime.md)

回答的问题：

- 工具调用 API 为什么逐步增加调用编号、并行控制、严格参数、参数流、工具搜索和调用者身份；
- 模型后台响应为什么不等于企业自定义工具的后台任务；
- 哪些任务应做成异步工具，哪些任务才需要子 Agent；
- ToolInvocation、ToolTask、ToolAttempt、ToolResult 和 Artifact 为什么要分开；
- 后台 Tool Task 如何创建、去重、查询、取消、恢复和清理；
- 模型如何在工具运行期间继续调查其他方向；
- 透明等待、任务句柄、模型轮询和 Runtime 唤醒分别适合什么场景；
- Codex 式 Monitor 如何通过同一 Chat、周期检查、停止条件和可信唤醒实现异步等待；
- MCP Tasks 正在补齐哪些开放协议语义，哪些内部执行问题仍需平台实现；
- 大结果如何只完整交付一次，后续只返回摘要；
- Session 关闭、Run 超时和 Worker 重启时如何处理后台任务。

边界：只讨论无独立推理需求的异步工具，不把所有并发问题都包装成多 Agent。

#### AI Native Agent 工程化实战——（4）：Agent Loop——一次 Agent Run 如何在任意故障点继续

正文：[04-recoverable-agent-run.md](./04-recoverable-agent-run.md)

回答的问题：

- Conversation、AgentSession、AgentRun、AgentStep、ModelInvocation、ModelAttempt 和 ToolTask 为什么必须区分；
- 为什么 Provider Response 完成和 ToolTask 完成都不代表 AgentRun 已完成；
- 排队未领取、Worker 接管、长任务等待、取消竞态和最终消息丢失，如何逐步“逼出” `QUEUED`、`RUNNING`、`WAITING`、`CANCELLING` 与 `FINALIZING`；
- 为什么等待工具、用户、审批、Provider 和 Monitor 应优先表达为 `WAITING(reason=...)`，而不是制造大量顶层状态；
- 一次合法状态迁移为什么必须同时定义输入事件、守卫条件、本地原子写入和下一状态；
- Event Log、Checkpoint、Inbox、Outbox 和 AgentSession 如何协同恢复；
- 崩溃恢复、事件重放和用户重跑为什么是三种不同操作；
- 如何实现时间预算、工具预算、无进展检测、强制收敛和 Finalizer；
- Run、事件、外部动作、Tool Result 和最终消息分别使用什么幂等身份；
- 为什么外部工具只能实现业务上的 effectively-once。

边界：完成单 Agent Runtime 的生产闭环，为后续多 Agent 编排提供可靠执行单元。

### 第二阶段：Multi-Agent Harness——从执行循环到动态协作

#### AI Native Agent 工程化实战——（5）：Multi-Agent Harness——下一个 Agent 不是提前写死的

正文：[05-dynamic-multi-agent-orchestration.md](./05-dynamic-multi-agent-orchestration.md)

回答的问题：

- 固定 Workflow、Router、Handoff 和 Ledger 有什么区别；
- Agent 如何通过 `handoff_to_xxx` Tool 提出转交建议；
- Agent 未主动 Handoff 时，Ledger 如何判断任务是否完成、是否有进展、是否陷入循环；
- 如何动态决定 `CONTINUE_CURRENT`、`ASSIGN_NEXT`、`PARALLEL`、`REPLAN`、`NEED_HUMAN` 和 `SATISFIED`；
- Registry、Policy、最大轮次和成本预算如何约束动态决策。

边界：重点是动态决策机制，不把多 Agent 描述成预先写死的串行或并行调用。

#### AI Native Agent 工程化实战——（6）：Conversation Context——一个 Chat 为什么需要多份 AgentSession

正文：[06-conversation-context-and-agent-sessions.md](./06-conversation-context-and-agent-sessions.md)

回答的问题：

- 什么是 Conversation Context，什么是 AgentSession；
- 为什么采用“一份 Conversation Context + N 份 AgentSession”；
- 哪些内容应该共享：用户目标、事实、决策、公开消息和 Artifact；
- 哪些内容不得共享：Developer Message、私有 Tool Result、凭据、Provider State 和临时草稿；
- Agent 首次加入 Conversation 时如何冷启动；
- Agent 再次接管时如何恢复自己的私有 Session。

边界：建立共享与隔离的概念模型，暂不展开并发写入。

#### AI Native Agent 工程化实战——（7）：Context Projection——Agent 接力时到底应该带走什么

正文：[07-context-projection.md](./07-context-projection.md)

回答的问题：

- Context Projection 为什么不是复制完整聊天历史；
- 如何按租户、角色、Agent Capability 和数据等级过滤；
- 如何组合最近消息、结构化摘要、Artifact 和按需 RAG；
- Handoff 时目标 Agent 实际收到什么；
- Agent 如何通过 Fact Candidate、Proposal 和 Artifact 等领域对象回写结果；
- 如何防止提示注入、数据越权和 Tool Call 身份混淆。

边界：聚焦 Context 的读取投影和公开回写，不讨论前端展示投影。

#### AI Native Agent 工程化实战——（8）：Branch Context——多个 Agent 同时完成时，谁能写回 Conversation

正文：[08-concurrent-agents-and-context-merge.md](./08-concurrent-agents-and-context-merge.md)

回答的问题：

- 为什么多个 Agent 不能并发修改同一个可变 AgentSession；
- 多个 Agent 如何基于同一个只读 Context Version 工作；
- Branch Context、Proposal 和 Artifact 分别解决什么问题；
- Coordinator/Merge Executor 如何合并并发结果；
- CAS 冲突、JSON Patch 冲突和关键业务字段冲突如何处理；
- 哪些冲突可以自动合并，哪些必须回到用户确认。

边界：解决同一 Conversation 内的并发一致性，不扩展到数据库物理部署。

### 第三阶段：跨 Runtime 与用户体验

#### AI Native Agent 工程化实战——（9）：Runtime Binding——不同 Agent Runtime 如何参与同一场对话

正文：[09-cross-runtime-agent-collaboration.md](./09-cross-runtime-agent-collaboration.md)

回答的问题：

- Local Executor、Remote Executor 和 Composite Runtime 分别是什么；
- 统一 Agent Runtime 与严格分离模式各自适合什么组织；
- 外层 Orchestrator 如何调用 Agent Framework、LangGraph 或自研 Runtime；
- 为什么外层只保存不透明 `runtimeSessionRef`；
- Runtime Binding 如何关联 Conversation、Agent Version、Branch 和远端 Session；
- 远程 Runtime 故障、升级和回滚时如何保持 Conversation 不变。

边界：讨论 Runtime 接入和 Session 所有权，不要求所有团队使用同一个 Agent Framework。

#### AI Native Agent 工程化实战——（10）：Conversation Coordination Protocol——把多 Runtime 协作抽象成协议

正文：[10-conversation-coordination-protocol.md](./10-conversation-coordination-protocol.md)

回答的问题：

- 为什么 Assignment、Runtime Binding、Interaction、AgentResult 和 Merge Decision 已经构成一套协议语义；
- Conversation Host、Coordinator、Agent Runtime、Merge Host、Interaction Host 和 Effect Executor 分别拥有什么状态；
- Core Protocol、Context Projection、Result Merge、Human Interaction 和 Effect Profile 应如何分层；
- 命令、事件、提案、决定以及多套状态机为什么必须分开；
- 协议如何定义幂等、顺序、ACK、重放、错误、安全、版本协商与能力发现；
- 如何复用 A2A 作为远程 Binding，而不重新发明 Agent Card、Task 和 Streaming；
- IBM Agent Communication Protocol 的 Session/Run 模型与本文 Runtime Binding/Invocation 有哪些共同点，以及它并入 A2A 后留下了什么设计经验；
- Agent Network Protocol 在 DID、发现、描述、安全通信和 Profile 协商上覆盖了什么，为什么它与本文协议是互补关系；
- Conformance Test Kit 如何证明不同团队实现的 Runtime 真正兼容。

边界：定义以 Conversation 为中心的应用级协调协议，不规定 Runtime 内部框架、持久化实现、Ledger 算法和前端渲染。

#### AI Native Agent 工程化实战——（11）：One Chat Timeline——多个 Agent 工作，用户为什么只看见一条历史

正文：[11-one-chat-multi-agent-frontend.md](./11-one-chat-multi-agent-frontend.md)

回答的问题：

- 为什么专业 Agent 切换不能导致前端切换 `threadId` 或创建新历史；
- 如何在一条时间线展示当前 Agent、Handoff、并发子任务和结果合并；
- Text、Tool、Reasoning Summary、Activity、Artifact 和 Interrupt 分别如何展示；
- 页面刷新和 SSE 断线后如何按 Cursor 重放；
- CopilotKit 可以直接提供哪些能力，哪些需要 Session Host/BFF 扩展；
- 为什么浏览器只连接外层 Orchestrator，而不是逐个切换专业 Agent。

边界：聚焦用户看见的连续体验和前端事件模型，不讨论后端 Conversation 数据表。

#### AI Native Agent 工程化实战——（12）：Interrupt/Resume——人怎样安全地进入 Agent Loop

正文：[12-human-in-the-agent-loop.md](./12-human-in-the-agent-loop.md)

回答的问题：

- Interrupt 与普通 Assistant提问为什么拥有完全不同的生命周期；
- Clarification、Selection、Review/Edit、Approval、Authentication和 Manual Takeover为什么不能共用一个 `question/answer`；
- Interaction如何绑定 Conversation版本、Assignment、Runtime Invocation、操作摘要和资源版本；
- Human Response经过身份、权限、有效期与版本校验后，如何转换成幂等的 Resume Command；
- 为什么 Interaction、Response、Resume Delivery、Runtime Invocation和 Effect需要独立状态；
- 并发、嵌套、多人审批、旧卡片、重复确认、Runtime升级和取消如何安全恢复；
- LangGraph、Microsoft Agent Framework、OpenAI Agents SDK和 A2A能够复用哪些暂停/恢复能力；
- 用户如何始终在原 Chat 中处理多个 Agent的等待并继续任务。

边界：HITL 是可恢复控制流，不只是前端渲染一张确认卡片。

### 第四阶段：从 Session 复杂性走向总体架构

#### AI Native Agent 工程化实战——（13）：Session Explosion——为什么“一个 Session”最终会失控

正文：[13-why-one-session-fails.md](./13-why-one-session-fails.md)

回答的问题：

- 一个最初合理的 `messages[]` Session如何逐步吸收Tool、Checkpoint、Compaction、多Agent、Frontend Cursor、Interaction和Effect；
- Mega Session为什么会产生无关CAS冲突、Compaction改写用户历史、页面刷新重复Run、权限泄漏和Retention冲突；
- UI Projection、Conversation、Coordination、Branch、Runtime Checkpoint、Interaction和Effect为什么不能共享一个 `sessionVersion`；
- 展示消息、共享业务事实和模型上下文为什么是三种不同投影；
- LangGraph、OpenAI Agents SDK、Microsoft Agent Framework、A2A和CopilotKit分别如何暴露不同的Thread、Session、RunState、Checkpoint、Context和Task；
- 如何按照Owner、Writer、Lifecycle、Rebuildability、Consistency、Permission和Upgrade识别逻辑边界；
- 为什么逻辑所有权拆分不等于马上拆微服务，同库部署也不等于共享一个Schema；
- 后台状态拆开后，用户为什么仍然只使用一个Chat和一条连续历史。

边界：先用故障和复杂性推导拆分必要性，不直接从组织架构图反推设计。

#### AI Native Agent 工程化实战——（14）：Session Architecture——Frontend Session、Backend Session与AgentSession怎样拆

正文：[14-frontend-and-backend-session.md](./14-frontend-and-backend-session.md)

回答的问题：

- 展示连续性、业务连续性和执行连续性为什么需要三类Session；
- Frontend Session具体保存Thread、Display Message、Activity、Artifact View、Interaction View、Cursor和Snapshot中的哪些字段；
- Backend Session为什么只维护Conversation Context、Version、Public Message、Fact、Decision和Artifact关系；
- Coordination State与Runtime Binding为什么不属于Backend Conversation；
- AgentSession和Runtime Checkpoint为什么归对应Runtime所有，又为什么是同一Owner下的不同对象；
- `frontendSessionId -> frontendThreadId -> conversationId -> coordinationRunId -> assignmentId -> runtimeBindingId -> runtimeSessionRef`如何映射；
- 多个Agent怎样基于同一个Conversation Version获得不同Context Projection，并通过Result Merge写回；
- Frontend、Conversation、Coordinator和Runtime如何通过版本化API、Event、Outbox和幂等Command协作；
- CopilotKit和AG-UI可以直接承担哪些Frontend Session能力，哪些企业语义仍需平台扩展；
- 统一Runtime、严格分离和混合部署模式如何选择；
- Frontend Session组、Backend Conversation组和Agent Runtime组如何独立建设而不破坏一个Chat体验。

边界：明确逻辑所有权和团队边界，物理上是否同集群部署可以另行决策。

#### AI Native Agent 工程化实战——（15）：Platform Architecture——一个Chat如何连接Conversation、Coordinator与多Runtime

正文：[15-large-web-multi-agent-architecture.md](./15-large-web-multi-agent-architecture.md)

回答的问题：

- Experience、Conversation、Coordination、Runtime、Human & Effect和Resource六个平面如何组合，各自拥有什么写入权；
- 一条User Message如何经过Conversation Commit、动态指派、Context Projection、并发Agent、Interaction、Result Merge和AG-UI Projection回到原Chat；
- Frontend Projection、Conversation、CoordinationRun、Assignment、RuntimeInvocation、Interaction、Merge和Effect为什么需要独立状态机；
- 数据面与控制面怎样分离，Registry如何同时管理Capability、权限、版本、健康度、灰度和预算；
- 本地事务、Outbox/Inbox、幂等Command和Cold Rehydration如何处理跨服务半状态；
- 如何设计跨Runtime Trace、分层SLO、成本归属、版本兼容和Checkpoint升级；
- 统一Runtime、严格分离和混合部署怎样选择，哪些Contract必须统一、哪些实现允许Agent团队自治；
- 从单Agent Web应用迁移到多Runtime平台应该分哪四期，以及每期如何验收。

边界：这是系列的架构收口，不重复每一层的内部实现。

#### AI Native Agent 工程化实战——（16）：Grab、AWS、LinkedIn 为什么走向了同一种架构

回答的问题：

- Grab 如何在一个 Slack Thread 中动态组织多个数据支持 Agent；
- AWS Field Advisor 如何用统一入口调度独立 Agent Runtime；
- LinkedIn SQL Bot 为什么嵌入原工作页面并保存连续历史；
- Salesforce、Google、ServiceNow 和 SAP 正在产品化哪些能力；
- Magentic-One、DeerFlow、AgentScope 等开源项目验证了哪些实现机制；
- 哪些结论有公开证据，哪些只是本文的工程抽象，不能越界声称。

边界：行业案例用于验证前十五篇推导出的架构，不把产品宣传当作底层实现证明。

## 4. 建议文件命名

后续每篇文章单独建立 Markdown 文件：

```text
docs/blogs/ai-native-agent-engineering/
├── README.md
├── 01-agent-session-internals.md
├── 02-context-compaction.md
├── 03-async-tool-runtime.md
├── 04-recoverable-agent-run.md
├── 05-dynamic-multi-agent-orchestration.md
├── 06-conversation-context-and-agent-sessions.md
├── 07-context-projection.md
├── 08-concurrent-agents-and-context-merge.md
├── 09-cross-runtime-agent-collaboration.md
├── 10-conversation-coordination-protocol.md
├── 11-one-chat-multi-agent-frontend.md
├── 12-human-in-the-agent-loop.md
├── 13-why-one-session-fails.md
├── 14-frontend-and-backend-session.md
├── 15-large-web-multi-agent-architecture.md
└── 16-industry-practices.md
```

文件仅在对应文章开始撰写时创建。当前第一至十五篇已经成稿，其中第二、三篇已评审通过，第一、四至十五篇进入初稿评审；其余文章按后续要求逐篇创建。

## 5. 单篇文章统一结构

每篇建议使用相同结构，形成系列辨识度：

1. **系列介绍**：以技术分享的口吻说明自底向上的讨论路线和贯穿全系列的 Chat 场景，再用一句话定位本篇；
2. **问题现场**：先用贯穿案例暴露一个具体问题；
3. **错误的直觉方案**：解释常见做法为什么在生产环境失效；
4. **核心概念**：本篇只引入一到三个关键概念；
5. **运行过程**：用时序图、状态机或 JSON 展示真实执行；
6. **工程实现**：给出接口、状态、异常和持久化边界；
7. **失败与恢复**：覆盖超时、重试、断线、冲突和越权；
8. **设计取舍**：说明适用范围和不适用范围；
9. **与下一篇的连接**：由当前问题自然引出下一层复杂性。

## 6. 写作约束

- 每篇只解决一个主问题，避免再次完整复述总体架构；
- 不把固定串并行 Workflow 包装成动态多 Agent；
- 不把 Conversation Context、Frontend Session 和 AgentSession 混用；
- 不把“共享 Context”描述成共享全部消息、Tool Result 和 Provider State；
- 不把 AG-UI、A2A、MCP 描述成互相替代的协议；
- 所有文章都保持用户位于一个 Chat、一条连续历史记录；
- 技术文章优先给出失败场景、状态变化和数据结构，少用抽象口号；
- 企业案例区分生产实践、产品能力、开源验证和本文推断；
- 引用外部项目时优先使用官方工程文章、官方文档、研究报告和源码。

## 7. 当前写作状态

| 序号 | 文章 | 状态 |
| --- | --- | --- |
| 1 | [从聊天气泡到 AgentSession——Harness 保存了什么](01-agent-session-internals.md) | 初稿待评审 |
| 2 | [Context Engine——长上下文与 Compaction](02-context-compaction.md) | 评审通过 |
| 3 | [Tool Engine——工具为什么要从一次调用变成可恢复任务](03-async-tool-runtime.md) | 评审通过 |
| 4 | [Agent Loop——一次 Agent Run 如何在任意故障点继续](04-recoverable-agent-run.md) | 初稿待评审 |
| 5 | [Multi-Agent Harness——下一个 Agent 不是提前写死的](05-dynamic-multi-agent-orchestration.md) | 初稿待评审 |
| 6 | [Conversation Context——一个 Chat 为什么需要多份 AgentSession](06-conversation-context-and-agent-sessions.md) | 初稿待评审 |
| 7 | [Context Projection——Agent 接力时到底应该带走什么](07-context-projection.md) | 初稿待评审 |
| 8 | [Branch Context——多个 Agent 同时完成时，谁能写回 Conversation](08-concurrent-agents-and-context-merge.md) | 初稿待评审 |
| 9 | [Runtime Binding——不同 Agent Runtime 如何参与同一场对话](09-cross-runtime-agent-collaboration.md) | 初稿待评审 |
| 10 | [Conversation Coordination Protocol——把多 Runtime 协作抽象成协议](10-conversation-coordination-protocol.md) | 初稿待评审 |
| 11 | [One Chat Timeline——多个 Agent 工作，用户为什么只看见一条历史](11-one-chat-multi-agent-frontend.md) | 初稿待评审 |
| 12 | [Interrupt/Resume——人怎样安全地进入 Agent Loop](12-human-in-the-agent-loop.md) | 初稿待评审 |
| 13 | [Session Explosion——为什么“一个 Session”最终会失控](13-why-one-session-fails.md) | 初稿待评审 |
| 14 | [Session Architecture——Frontend Session、Backend Session与AgentSession怎样拆](14-frontend-and-backend-session.md) | 初稿待评审 |
| 15 | [Platform Architecture——一个Chat如何连接Conversation、Coordinator与多Runtime](15-large-web-multi-agent-architecture.md) | 初稿待评审 |
| 16 | 大型企业与开源实践 | 待写 |
