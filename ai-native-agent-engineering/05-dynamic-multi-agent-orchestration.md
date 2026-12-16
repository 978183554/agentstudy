---
title: "AI Native Agent 工程化实战——（5）：Multi-Agent Harness——下一个 Agent 不是提前写死的"
status: Draft
date: 2026-08-15
audience:
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - 后端研发
description: "从固定串并行、Router、Handoff、Supervisor、Group Chat 与 Ledger 的公开实践出发，解释 Multi-Agent Harness 如何根据不断变化的事实与证据缺口，动态决定继续、转交、并发、重规划或请求人工处理。"
---

# AI Native Agent 工程化实战——（5）：Multi-Agent Harness——下一个 Agent 不是提前写死的

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第五篇。我们把上一篇得到的“可恢复 AgentRun”当作一个可靠执行单元，继续讨论 Multi-Agent Harness：当任务进展无法预先枚举时，系统如何根据当前事实、未满足条件和专业 Agent 的主动建议，决定下一步由谁处理。

用户仍然只在同一个 Chat 页面里提出需求：

> 今晚要发布 app-a，请帮我评估风险并形成上线方案。

最容易想到的实现，是提前画一条流程：

```text
Release Agent
  -> Capacity Agent
  -> Alarm Agent
  -> Release Agent 汇总
```

这条流程确实调用了多个 Agent，却不一定是动态的。

如果 app-a 只修改了一条展示文案，Capacity Agent 和 Alarm Agent 仍然会被依次唤起；如果变更实际涉及数据库表、下游接口和两个机房，固定流程又可能漏掉 Database Agent、Dependency Agent 和人工审批。把几个节点改成并发，只是改变执行顺序，并没有回答最关键的问题：

> **随着调查不断产生新事实，谁来判断当前还缺什么，以及下一个 Agent 到底应该是谁？**

真正的多 Agent 编排，不是把多个模型调用画进一张图，而是把“下一位参与者”从静态流程定义，变成一次有证据、有约束、可恢复的运行时决策。

本文先从业界已经出现的几种模式出发，再给出一种组合方案：

```text
专业 Agent 主动提出 Handoff
  + Ledger 持续检查任务缺口
  + Policy 做确定性约束
  + Orchestrator 执行指派
  + AgentRun 保证每次执行可恢复
```

它不要求所有 Agent 使用同一种框架，也不让一个模型独自掌握完整调度权。Agent 负责专业判断，Ledger 负责维护任务事实，Policy 负责守住规则，Orchestrator 只执行已经形成的决定。

---

## 1. 先分清 Tool、Workflow Node 和 Agent

“多 Agent”容易被过度使用。一次任务中调用了多个工具、多个模型，甚至跑了多个并发节点，都不自动等于多 Agent 协作。

| 执行单元 | 它拥有什么 | 它不应该负责什么 | app-a 中的例子 |
|---|---|---|---|
| Tool | 明确输入输出和一次业务能力 | 自己理解完整目标、长期规划下一步 | 查询 app-a 当前 CPU、获取代码 Diff |
| Workflow Node | 流程预先规定的输入、输出和后继关系 | 在未知参与者中持续决定下一步 | 并发查询两个机房监控并合并结果 |
| Agent | 私有指令、模型、工具、权限、AgentSession 和专业判断 | 无约束地修改平台事实或直接取得调度权 | Capacity Agent 判断现有容量证据是否足够 |

例如“查询两个机房的 CPU”通常只是 Tool，或者两个固定并发节点。它的输入、输出和执行范围都很清楚，没有必要为每个机房创建一个带独立人格和长期上下文的 Agent。

而下面的问题更适合由 Capacity Agent 处理：

```text
这次变更会不会让流量放大？
现有 CPU 数据是否处在发布前的代表性窗口？
lf02 的样本缺失时，能否用压测、历史峰值或同规格分组替代？
证据不足时，还应该调查什么？
```

这些判断需要把用户目标、代码影响、历史流量和容量规则放在一起解释；它可能多轮调用不同工具，也可能在自己的 AgentSession 中保存中间推理和 Provider 状态。这才形成了一个有意义的 Agent 边界。

Agent 边界越多，系统同时付出的成本也越高：上下文投影、权限隔离、Session 持久化、运行恢复、结果合并和观测都要增加。因此 Multi-Agent Harness 的第一项职责，不是“尽量多地调用 Agent”，而是只在需要独立专业判断时才创建一次 Agent 指派。

---

## 2. 业界已经形成几种编排模式，但它们解决的不是同一个问题

公开框架和企业产品中已经能看到一组相对稳定的编排模式。它们没有谁天然覆盖全部场景；区别主要在于：下一步由谁决定、可以动态改变什么，以及决策者能看到多少上下文。

为了避免后文被英文名称淹没，可以先把这些术语理解为几种控制关系：Router 是入口路由，Handoff 是当前 Agent 主动转交，Supervisor 是中央协调者，Selector Group Chat 是每轮选择发言者的群聊，Ledger 是记录目标、事实和缺口的任务账本，Policy 是平台的确定性策略规则，Orchestrator 则是执行已经批准决定的编排器。

| 模式 | 下一步由谁决定 | 动态变化的部分 | 适合解决的问题 | 主要盲区 |
|---|---|---|---|---|
| 固定顺序 / 固定并发 | Workflow 定义 | 节点内部结果 | 步骤稳定、可预测、便于审计 | 新出现的任务缺口难以进入流程 |
| Router 路由 | 入口规则或模型 | 第一位 Agent | 从大量能力中快速找到入口 | 只能解决“先找谁”，不能持续判断“接下来找谁” |
| Handoff 转交 | 当前 Agent | 下一位 Agent、当前所有权 | 当前 Agent 最清楚专业边界时快速接力 | Agent 可能漏转、错转或形成互相转交 |
| Supervisor / Agent-as-Tool | 中央协调 Agent | 子任务及专业 Agent | 汇总多个专家结果、保持统一出口 | 中央模型成为上下文、成本和判断瓶颈 |
| Selector Group Chat | 选择器模型或规则 | 下一位发言者 | 开放式讨论、角色协作 | “谁发言”不等于“验收条件是否满足” |
| Ledger 驱动 | 进展评估器和任务账本 | 缺口、计划、下一步和停止条件 | 长任务、未知步骤、需要重规划 | 纯模型自评可能过早完成或反复循环 |

Microsoft Agent Framework 把 Sequential、Concurrent、Handoff、Group Chat 和 Magentic 分成不同的编排类型，本身就说明“多 Agent”不是一种固定拓扑。它的 [Handoff 编排](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/handoff) 采用网状协作：当前 Agent 根据自己的判断把任务转交给另一个 Agent；而 [Magentic 编排](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/) 则增加一个管理复杂任务的 Orchestrator。

[AutoGen Swarm](https://microsoft.github.io/autogen/0.7.3/user-guide/agentchat-user-guide/swarm.html) 和 [LangGraph Handoffs](https://docs.langchain.com/oss/python/langchain/multi-agent/handoffs) 都把 Handoff 表达成一种 Tool Call：模型调用“转交给某 Agent”的工具，运行时更新当前活跃 Agent 或工作流状态。Google ADK 的[协作式工作流](https://adk.dev/workflows/collaboration/)也允许协调 Agent 借助转交工具，把控制权交给子 Agent。共同点是：转交并不是模型输出一句自然语言，而是一个能被运行时识别、校验和持久化的结构化动作。

另一类产品把中央协调者放在入口。AWS Bedrock 的 [Supervisor 模式](https://docs.aws.amazon.com/bedrock/latest/userguide/create-multi-agent-collaboration.html)负责拆分、委派并汇总，Supervisor Router 则可以把简单问题直接路由给专业 Agent。ServiceNow 的公开说明中，[AI Agent Orchestrator](https://www.servicenow.com/docs/r/xanadu/intelligent-experiences/exploring-ai-agents.html)会规划、协调、跟踪目标并在缺少信息时询问用户。Salesforce Agentforce 的 [Agent Script](https://developer.salesforce.com/docs/ai/agentforce/guide/ascript-flow.html)让每次输入先经过 Agent Router，再通过确定性条件和模型判断进入 Agent 或 Subagent。

这些企业产品证明了两个常见需求：用户需要一个统一入口；专业能力需要在后台被选择和协调。但公开资料通常只描述编排能力，并不足以证明它们内部如何拆分 Conversation、AgentSession、Checkpoint 或持久化边界。架构设计不能把“产品界面看起来相似”直接等同于“内部 Session 模型也相同”。

Magentic-One 对长任务采取了更接近任务控制的做法。它的 Orchestrator 维护 Task Ledger 和 Progress Ledger：前者保存事实、推测和计划，后者持续检查请求是否完成、是否还有进展、是否陷入循环，以及下一位参与者是谁。[Magentic-One 文档](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/magentic-one.html)公开展示了这种从执行结果反推下一步的思路。

这种思路也暴露出一个值得重视的边界：模型对“是否已经完成”的自评不能直接成为权威状态。Microsoft Agent Framework 的公开 Issue 中就有 [Magentic 编排过早判断任务已满足](https://github.com/microsoft/agent-framework/issues/4619)的案例。一个个案不能否定整种编排方式，却足以说明最终完成条件还需要结构化证据和确定性守卫，不能只依赖协调模型的一句判断。

最近，部分模型 Provider 也开始把多 Agent 放进一次模型调用能力中。例如 OpenAI 当前文档中的 [Responses API Multi-agent](https://developers.openai.com/api/docs/guides/latest-model)允许一个模型实例并行协调多个子 Agent 并汇总结果。这很适合彼此独立的研究分支，但它仍然属于一次 Provider 调用内部的协作能力，不能替代企业平台对跨 Runtime 权限、Session 所有权、长任务恢复和人工审批的管理。

把这些实践放在一起，可以得到一个更有用的结论：

> **固定流程擅长确定性，Handoff 擅长局部专业判断，Supervisor 擅长统一协调，Ledger 擅长发现遗漏和重规划。实际系统往往需要组合，而不是选一个名词覆盖所有问题。**

---

## 3. 我们需要的是两级决策，不是一个“全能调度模型”

app-a 场景里，最了解容量问题的是 Capacity Agent，最了解发布验收条件的可能是 Release Agent，但它们都不应该独自拥有整个系统的调度权。

如果让当前 Agent 直接切换下一位参与者，会出现三个问题：

1. 它只看到自己的专业视角，可能不知道还有哪些全局验收条件未满足；
2. 模型可能选择一个无权限、已下线或成本过高的 Agent；
3. Agent 没有发起 Handoff 时，系统无法判断它是真的完成，还是遗漏了问题。

如果反过来让一个中央 Supervisor 完成全部推理，也会出现三个问题：

1. 每个专业结果都要重新塞回中央模型，上下文和成本不断增长；
2. 中央模型既做语义判断又做权限和预算控制，边界难以验证；
3. Supervisor 一旦误判完成，所有专业 Agent 都不会再被唤起。

因此更稳妥的做法，是把动态决策拆成两级：

```mermaid
flowchart TD
    U["用户在同一个 Chat 提出目标"] --> R["Router 选择首个 Agent"]
    R --> A["专业 Agent 执行可恢复 AgentRun"]
    A --> O["结构化 AgentResult"]
    A -. "可选" .-> H["Handoff Proposal"]
    O --> L["Ledger 更新事实、证据与未满足条件"]
    H --> L
    L --> E["Ledger Evaluator 判断语义缺口与进展"]
    E --> P["Policy 校验权限、预算、重复指派与并发安全"]
    P --> D{"Coordination Decision"}
    D -->|"继续"| A
    D -->|"指派 / 并发"| N["一个或多个专业 AgentRun"]
    D -->|"需要人工"| U
    D -->|"满足条件"| F["向原 Chat 提交最终结果"]
    N --> O
```

这条链路中有五个职责不同的对象。

| 对象 | 负责什么 | 明确不负责什么 |
|---|---|---|
| Router | 根据用户入口请求选择第一个候选 Agent | 不持续管理整个任务，不判断最终完成 |
| Active Agent | 完成专业工作，并可提出下一位 Agent 建议 | 不直接修改全局任务状态，不绕过 Policy 调度 |
| Ledger | 保存目标、验收条件、已确认事实、证据缺口和指派进展 | 不是聊天记录，也不是另一个自由对话的 Agent |
| Policy | 用确定性规则验证候选 Agent、权限、预算、并发和停止条件 | 不做开放式专业推理 |
| Orchestrator | 根据已批准决定创建、恢复、取消 AgentRun | 不重新发明一次“谁该上场”的模型判断 |

这里的“二级”体现在：专业 Agent 可以做局部建议，Ledger Evaluator 可以做全局缺口判断；两个结果都必须经过确定性 Policy 才能成为真正的调度动作。

Handoff 因而不是“模型点名后立即取得控制权”，而是一份 **Handoff Proposal，转交提议**。只要提议合法且策略允许，Orchestrator 可以立即执行，用户不会感受到额外等待；但平台仍保留审计、拒绝、改派和恢复的能力。

反过来，即使当前 Agent 没有 Handoff，Ledger 也会在它提交结果后重新检查验收条件。如果代码分析已经证明流量会增加 40%，但没有任何容量证据，系统仍能主动指派 Capacity Agent。这解决了只依赖 Agent 自觉转交时最难发现的“沉默遗漏”。

---

## 4. Handoff Tool 不能只有一个 Agent 名称

最简单的 Handoff Tool 可能长这样：

```json
{
  "name": "handoff_to_capacity_agent",
  "arguments": {}
}
```

它足以演示切换，却不够支撑真实协作。目标 Agent 不知道为什么接手、应该补什么证据、做到什么程度算完成；恢复或审计时，平台也只能看到“模型点过一个按钮”。

更有用的 Handoff Proposal 应该表达一项有边界的工作委派：

```json
{
  "name": "handoff_to_capacity_agent",
  "arguments": {
    "objective": "评估 app-a 在预计 QPS 增长 40% 后，lf01 与 lf02 是否仍满足发布水位",
    "reason": "代码影响分析发现缓存命中下降，当前上线方案尚无峰值容量证据",
    "evidenceRefs": [
      "artifact://code-impact/ci-204",
      "fact://expected-qps-increase/f-17"
    ],
    "expectedOutput": {
      "schema": "capacity_assessment.v1",
      "successCriteria": [
        "覆盖 lf01 与 lf02",
        "给出峰值 CPU、TP99 和实例冗余",
        "说明数据窗口和缺失样本"
      ]
    },
    "suggestedMode": "DELEGATE",
    "blocking": true
  }
}
```

这里有几个容易混淆的设计点。

**第一，目标 Agent 最好由工具身份确定，而不是任由模型填写任意字符串。**

`handoff_to_capacity_agent` 本身已经绑定一个注册能力。模型只能在允许暴露给当前 Agent 的工具集合里选择，无法凭空构造 `super_admin_agent`。如果系统采用通用 `propose_handoff` 工具，`targetCapability` 也必须是 Registry 返回的受限枚举，并在服务端重新校验。

**第二，模型描述工作意图，Runtime 生成控制字段。**

`objective`、`reason`、`evidenceRefs` 和期望结果由 Agent 提出；`proposalId`、`sourceAgentRunId`、`conversationId`、`ledgerVersion`、调用者身份和时间戳由 Runtime 注入。模型不应该生成可用于幂等、鉴权或并发控制的 ID。

**第三，转交和委派不是同一种控制关系。**

| 模式 | 控制关系 | 适合场景 | 完成后去向 |
|---|---|---|---|
| `TRANSFER` | 目标 Agent 接管当前主要处理权 | 专业边界已经改变，下一轮用户交互也应由目标 Agent 负责 | 目标 Agent 保持活跃，直到再次转交或任务结束 |
| `DELEGATE` | 当前 Agent 委派一个有边界的子任务 | 需要专家证据，但主 Agent 仍负责最终方案 | 子 Agent 返回结构化结果，控制权回到委派方或协调器 |
| `PARALLEL` | 多个独立子任务基于同一上下文版本执行 | 容量和告警可以同时评估 | 结果进入协调 Inbox，由 Ledger 合并判断 |

Handoff 通常表达前两种。并发是否成立还需要全局判断：两项工作是否独立、是否会写同一资源、预算是否允许。专业 Agent 可以建议并发，但最终并发集合应该由 Policy 和 Orchestrator 形成。

AutoGen Swarm 的公开文档也专门提醒：同一轮并行产生多个 Handoff 可能造成非预期行为。原因并不神秘——“当前活跃 Agent”通常只有一个，而模型却同时给出了多个新的所有权目标。平台若需要并发，不应把多个 `TRANSFER` 混在一轮工具调用里，而应把它们规范化为多份 `DELEGATE` Assignment，再由 Orchestrator 管理汇合。

**第四，Handoff Proposal 必须经过服务端验证。**

至少要检查：

- 目标能力是否已注册、版本是否可用；
- 当前租户和用户是否允许调用；
- 来源 Agent 是否有权提出该 Handoff；
- 引用证据是否属于当前 Conversation，是否允许目标 Agent 读取；
- 同一缺口是否已有运行中的 Assignment；
- 成本、最大深度、最大并发数和剩余时间是否允许；
- Handoff 是否构成最近路径的重复循环；
- 目标 Runtime 当前是否可用，失败时可否改派同能力的另一实现。

因此 Tool Call 只是一份经过 Schema 校验的输入，不是调度动作已经成功。真正成功后，平台应该产生独立的 `HANDOFF_ACCEPTED` 或 `ASSIGNMENT_CREATED` 事件；被拒绝时则把结构化原因返回给 Agent，让它继续当前工作、改提目标或请求人工处理。

---

## 5. Ledger 不是聊天历史，而是任务的“事实与缺口账本”

用户与 Agent 的全部消息回答的是“这场对话说过什么”；Ledger 回答的则是另一组问题：

```text
用户最终想得到什么？
完成结果必须满足哪些条件？
哪些事实已经有证据确认？
哪些事实仍有争议或已经过期？
当前还缺什么能力和证据？
哪些工作已经指派、正在运行或失败？
系统是否在取得进展，还是反复做同一件事？
```

一份简化的 LedgerState 可以写成：

```json
{
  "coordinationRunId": "coord-88-01",
  "conversationId": "conversation-88",
  "version": 12,
  "goal": "评估 app-a 今晚发布风险并形成可执行的上线方案",
  "acceptanceCriteria": [
    {
      "criterionId": "ac-impact",
      "description": "明确代码、配置、数据库和依赖影响",
      "state": "SATISFIED",
      "evidenceRefs": ["artifact://code-impact/ci-204"]
    },
    {
      "criterionId": "ac-capacity",
      "description": "证明两个机房在预估峰值下有足够容量",
      "state": "OPEN",
      "evidenceRefs": []
    },
    {
      "criterionId": "ac-rollback",
      "description": "给出可执行回滚条件与责任人",
      "state": "BLOCKED",
      "blockedBy": ["human-decision://rollback-threshold"]
    }
  ],
  "facts": [
    {
      "factId": "f-17",
      "subject": "app-a.expected_peak_qps",
      "value": 16800,
      "unit": "qps",
      "status": "CONFIRMED",
      "evidenceRefs": ["artifact://dependency-analysis/da-91"],
      "observedAt": "2026-08-15T19:40:00+08:00",
      "validUntil": "2026-08-15T23:00:00+08:00"
    }
  ],
  "openGaps": [
    {
      "gapId": "gap-capacity-lf02",
      "criterionId": "ac-capacity",
      "requiredCapability": "capacity.assessment",
      "description": "缺少 lf02 在 16800 QPS 下的实例水位证据",
      "blocking": true
    }
  ],
  "assignments": [
    {
      "assignmentId": "assign-dependency-02",
      "agentId": "dependency-agent",
      "state": "COMPLETED",
      "coveredGapIds": ["gap-impact-dependency"],
      "resultRef": "artifact://dependency-analysis/da-91"
    }
  ],
  "progress": {
    "lastMeaningfulChangeVersion": 11,
    "noProgressRounds": 0,
    "recentDecisionFingerprint": "sha256:3d9c..."
  },
  "budgets": {
    "remainingAgentRuns": 7,
    "remainingModelTokens": 118000,
    "deadline": "2026-08-15T22:30:00+08:00"
  },
  "pendingHumanDecisions": [
    {
      "decisionId": "rollback-threshold",
      "question": "灰度阶段 TP99 连续多少分钟超过 200ms 时回滚？",
      "state": "OPEN"
    }
  ]
}
```

这些字段不是为了把状态做复杂，而是分别阻止几类常见误判。

| Ledger 内容 | 没有它会发生什么 |
|---|---|
| 明确的 Goal | Agent 把局部分析完成误认为用户目标完成 |
| Acceptance Criteria | “答案看起来完整”替代了可验证的完成条件 |
| 带证据的 Fact | 后续 Agent 只能从自然语言转述中猜测真假 |
| Fact 有效期 | 昨天的容量水位被当作今晚发布的有效证据 |
| Open Gap | 系统知道结果不完整，却不知道需要哪种能力补齐 |
| Assignment | 同一缺口被重复指派，恢复后又启动一份工作 |
| Progress | Agent 之间互相转交或重复查询，平台仍认为任务在推进 |
| Budget | 模型可以一直“再调查一点”，永远不进入收敛阶段 |
| Human Decision | 本应由业务负责人决定的阈值被模型擅自补全 |

这里还需要区分 `LedgerState` 和 `LedgerEvaluator`。

- **LedgerState 是平台保存的数据。** 它有版本、有来源、有类型校验，可以在模型不可用时被读取和审计。
- **LedgerEvaluator 是解释当前状态的一种能力。** 它可以由模型完成语义判断，也可以混合规则、代码和模型；它的输出是一份提议，而不是直接覆盖账本。

例如，Agent 在文本里说“容量应该没问题”，不能直接把 `ac-capacity` 改成 `SATISFIED`。它必须返回符合 `capacity_assessment.v1` 的结果，引用两机房数据和有效时间；Reducer 校验通过后，才能新增 `CONFIRMED` Fact，再由规则判断验收条件是否满足。

模型更适合判断代码影响是否暗示一个新的依赖风险、两份报告是否语义冲突、当前计划是否需要重做。以下确定性事实则应由代码计算：是否存在运行中的同类 Assignment、预算是否超限、证据是否过期、用户是否有审批权限、版本是否冲突。

这与 Salesforce 在公开架构材料中强调的[混合推理](https://architect.salesforce.com/docs/architect/fundamentals/guide/hybrid-reasoning-agentforce-builder-agent-script)原则相似：确定条件交给可预测逻辑，开放式理解交给模型。Ledger 的价值，不是再增加一个“会聊天的管理 Agent”，而是为两类判断提供同一份可验证状态。

---

## 6. 决策状态不是枚举出来的，而是被不同失败场景逼出来的

只列出下面几个动作，读者很难知道为什么要这么多：

```text
CONTINUE_CURRENT
ASSIGN_NEXT
PARALLEL
REPLAN
NEED_HUMAN
SATISFIED
```

更容易理解的方式，是回到 app-a 场景，看少一个动作会发生什么。

**当前 Agent 还有有效进展，不应该为了“多 Agent”强行换人。由此需要 `CONTINUE_CURRENT`。**

Capacity Agent 已拿到 lf01 数据，正在等待 lf02 的异步容量任务。当前缺口仍属于它的能力范围，新证据持续进入，任务也没有超时。此时指派另一名 Agent 只会重复查询。

`CONTINUE_CURRENT` 的守卫条件是：仍有当前 Agent 能完成的开放缺口，最近一次运行产生了新事实或已有等待对象，并且预算允许。它不是“让模型再试一次”的默认动作；连续多轮没有实质变化时必须离开这个分支。

**当前结果暴露出另一种专业缺口。由此需要 `ASSIGN_NEXT`。**

Release Agent 发现变更涉及数据库索引，但自己没有数据库容量和回滚工具。这个缺口由 Database Agent 处理更合适。`ASSIGN_NEXT`，也就是选择下一位 Agent，要求 Registry 中存在匹配能力，目标有权读取所需证据，并且同一缺口没有进行中的指派。

这既可能来自 Release Agent 的 Handoff Proposal，也可能来自 Ledger 在验收条件中发现的遗漏。前者是“专家知道自己需要谁”，后者是“专家没提，但任务仍没做完”。

**两个阻塞缺口互不依赖，串行会浪费时间。由此需要 `PARALLEL`。**

依赖分析完成后，容量评估和告警覆盖都缺失。二者都只读同一份变更事实，彼此不修改同一业务资源，也不需要对方的结论才能开始。此时可以从同一个 Ledger Version 生成两份 Context Projection，并行创建 Capacity AgentRun 和 Alarm Audit AgentRun。

如果两个 Agent 都要修改同一份发布方案，或者 Alarm Agent 必须先知道容量阈值，`PARALLEL` 就不成立。并发不是“任务多就一起跑”，而是依赖与写入边界允许。

**继续调用不同 Agent 也无法修复错误前提。由此需要 `REPLAN`。**

最初计划认为 app-a 只在 lf01 发布，后续拓扑证据却证明流量会同时进入 lf02；或者连续三次指派都没有让开放缺口减少。此时继续沿原计划找下一位 Agent，只是在错误地图上加速。

`REPLAN` 应该明确废弃了哪个假设、哪些事实仍然有效、哪些旧 Assignment 需要取消，以及新的验收路径是什么。重规划不是清空 Conversation 重新问一遍，而是在已有证据上生成新的任务分解，并提升计划版本。

**缺少的不是事实，而是人的授权或业务选择。由此需要 `NEED_HUMAN`。**

容量和监控都已评估，剩下的问题是：“灰度阶段 TP99 超过 200ms 持续 3 分钟还是 5 分钟回滚？”两个阈值都技术上可行，但代表不同业务风险。再调用一个 Agent 也无法替负责人作出授权决定。

`NEED_HUMAN` 必须包含具体问题、可选项、证据、影响、允许回答的人和过期时间。用户仍在原 Chat 中看到一张确认卡；回答后更新同一个 CoordinationRun，而不是创建另一条聊天历史。

**局部 Agent 已完成不代表用户目标完成。只有全部条件闭环才需要 `SATISFIED`。**

`SATISFIED` 至少要求：所有必选 Acceptance Criteria 有当前有效证据；没有阻塞 Gap；没有未决人工审批；所有必须纳入最终方案的 AgentResult 已经合并；Policy 没有阻止交付。

如果预算已经耗尽但条件仍未满足，那不是 `SATISFIED`，而是 `FAILED` 或 `NEED_HUMAN`。系统必须如实告诉用户哪些结论已确认、哪些缺失，以及为什么无法继续。

把动作和必要条件放在一起，可以得到一张更可执行的决策表：

| 动作 | 必须满足 | 必须排除 |
|---|---|---|
| `CONTINUE_CURRENT` | 当前能力匹配，存在进展或明确等待对象 | 连续无进展、已超预算、专业能力不匹配 |
| `ASSIGN_NEXT` | 存在单一专业缺口，目标 Agent 合法可用 | 重复 Assignment、越权读取、Handoff 循环 |
| `PARALLEL` | 至少两个独立缺口，可从同一 Context Version 开始 | 数据依赖、共享可变写入、并发预算不足 |
| `REPLAN` | 关键假设失效、目标变化或持续无进展 | 仅仅因为一次工具暂时失败 |
| `NEED_HUMAN` | 缺少授权、偏好、责任归属或不可推断的业务事实 | 问题可由现有证据和确定性规则回答 |
| `SATISFIED` | 所有强制条件有有效证据且没有阻塞项 | 只完成了当前 Agent 的局部任务 |

Ledger Evaluator 可以提出决定，但真正供 Orchestrator 消费的 CoordinationDecision 还要经过 Policy：

```json
{
  "decisionId": "decision-103",
  "coordinationRunId": "coord-88-01",
  "basedOnLedgerVersion": 12,
  "action": "PARALLEL",
  "reasonCode": "INDEPENDENT_BLOCKING_GAPS",
  "rationale": "容量和告警覆盖均为发布前置条件，二者没有数据依赖",
  "assignments": [
    {
      "assignmentId": "assign-capacity-13",
      "agentCapability": "capacity.assessment",
      "objective": "补齐两个机房的峰值容量证据",
      "gapIds": ["gap-capacity-lf01", "gap-capacity-lf02"],
      "contextProjectionRef": "projection://coord-88-01/v12/capacity",
      "expectedResultSchema": "capacity_assessment.v1",
      "mode": "DELEGATE"
    },
    {
      "assignmentId": "assign-alarm-08",
      "agentCapability": "alarm.audit",
      "objective": "检查发布关键指标是否有可用告警和责任人",
      "gapIds": ["gap-alarm-coverage"],
      "contextProjectionRef": "projection://coord-88-01/v12/alarm",
      "expectedResultSchema": "alarm_audit.v1",
      "mode": "DELEGATE"
    }
  ],
  "policyEvaluations": [
    {"rule": "tenant.agent.allowlist", "result": "PASS"},
    {"rule": "parallel.independence", "result": "PASS"},
    {"rule": "budget.max_concurrency", "result": "PASS"}
  ],
  "budgetReservation": {
    "agentRuns": 2,
    "modelTokens": 24000
  }
}
```

`basedOnLedgerVersion` 很重要。假设 Evaluator 基于版本 12 决定并发；在决定落库前，用户补充“lf02 今晚不发布”，Ledger 已更新到版本 13。Orchestrator 必须拒绝旧决定并重新评估，而不是启动一项已经失去前提的容量任务。

---

## 7. 一个完整场景：每一步都不是提前排好的

下面把 app-a 的一次真实路径展开。前端始终只有 `conversation-88`，后台却可以根据证据产生不同数量、不同顺序的 AgentRun。

**19:30，用户在原 Chat 提交发布目标。**

Router 根据“发布风险与上线方案”选择 Release Agent。它只决定第一位参与者，没有生成后续固定流程。平台创建 `coord-88-01` 和第一份 Assignment。

前端看到：

```text
正在分析 app-a 的变更范围……
```

而不是一开始就看到“接下来将运行容量、告警、数据库、依赖四个 Agent”。这些参与者此时还没有被决定。

**19:32，Release Agent 发现数据库和下游影响，主动提出 Handoff。**

Release Agent 的代码分析结果表明：一个缓存 Key 改动会降低命中率，订单查询流量可能放大；同时存在一个索引变更。它提交 `release_impact.v1` 结果，并提出两项专业工作：依赖流量分析和数据库变更评审。

Policy 判断两项工作只读同一份代码影响 Artifact、彼此独立，于是批准并发。Orchestrator 创建两个可恢复 AgentRun：

```text
Dependency AgentRun ─┐
                     ├─ 基于 Ledger v3 并行执行
Database AgentRun ───┘
```

前端只展示有用户意义的活动：

```text
已发现缓存与索引变更，正在并行核查依赖流量和数据库回滚条件。
```

用户不需要进入两个新 Chat，也不需要理解它们各自的 AgentSession。

**19:38，Dependency Agent 返回“峰值 QPS 预计增加 40%”，但没有 Handoff。**

Dependency Agent 认为自己的任务已经完成，它没有主动调用 Capacity Agent。这并不代表整体任务完成。

Ledger Reducer 将结构化结果写为带证据和有效期的 Fact。验收条件检查发现：预计流量已经变化，但 `ac-capacity` 没有任何峰值水位证据，因此新增阻塞 Gap `capacity.assessment`。

Ledger Evaluator 提出 `ASSIGN_NEXT`，Policy 选择当前可用且有权限的 Capacity Agent 实现。这个 Agent 不是固定流程里的第二步，而是被新事实动态“逼”出来的。

**19:40，Database Agent 返回可回滚，Capacity Agent 开始调查。**

Database Agent 的结果满足数据库验收项。Capacity Agent 查询 lf01 成功，但 lf02 的实时指标接口暂时无数据。它启动异步容量任务并进入 `WAITING(reason=TOOL)`。

Ledger 没有因此创建第二个 Capacity Agent，因为现有 Assignment 仍在进展中，等待对象明确。决策为 `CONTINUE_CURRENT`。

**19:42，Ledger 同时发现告警闭环仍然缺失。**

告警覆盖不依赖容量工具返回，可以与正在等待的 Capacity Agent 并行。Policy 确认二者没有共享写入冲突后，创建 Alarm Audit AgentRun。

注意这次 `PARALLEL` 不是“并发启动所有 Agent”，而是在执行中途，基于当前 Ledger 临时扩出的一个独立分支。

**19:47，Alarm Audit 完成，容量结果也返回。**

Alarm Audit 证明 QPS、TP99、可用率都有告警，但发现灰度回滚阈值没有负责人确认。容量结果证明两个机房水位可接受。

所有技术事实已经齐备，剩余 Gap 是一个业务选择。Ledger 不能再找一个 Agent 猜答案，因而产生 `NEED_HUMAN`：

```text
容量与告警检查已完成。请确认灰度回滚阈值：

A. TP99 > 200ms 持续 3 分钟，风险更保守
B. TP99 > 200ms 持续 5 分钟，减少短时抖动误回滚
```

用户仍在原 Chat 点击 A。Frontend Session 保存待确认卡片已经回答，Backend Session 中的 Conversation Context 记录这次用户决定，CoordinationRun 从等待人工的位置继续。

**19:50，Release Agent 收到最终汇总 Assignment。**

Ledger 此时没有把每个 Agent 的完整私有聊天历史全部塞给 Release Agent，而是投影已确认 Fact、有效 Artifact、用户决定和最终验收条件。Release Agent 生成上线步骤、灰度、回滚和监控方案。

Ledger 最后检查：所有必选条件有证据，没有阻塞 Gap，没有未决审批，最终方案已写入原 Conversation。决策为 `SATISFIED`。

整个过程在用户眼中仍是一条连续历史：

```text
用户：今晚要发布 app-a，请帮我评估风险并形成上线方案。
系统：正在分析变更范围……
系统：已发现缓存与索引变更，正在并行核查依赖和数据库风险。
系统：预计峰值 QPS 增加 40%，正在补充容量和告警证据。
系统：请确认灰度回滚阈值……
用户：选择 A。
系统：已形成上线方案……
```

它不是多个历史记录之间的跳转，也不是把 Agent 群聊原样暴露给用户。

更能说明“动态”的，是同一个入口下的另一条路径。如果第二天 app-a 只修改一条前端展示文案，Release Agent 的结构化结果证明没有代码逻辑、配置、数据库、依赖和容量影响，所有适用验收项已经满足：

```text
Router -> Release Agent -> SATISFIED
```

Capacity Agent 和 Alarm Agent 根本不会启动。动态编排的价值不只是能增加 Agent，也包括在证据充分时不调用不必要的 Agent。

---

## 8. 外层协调任务与每个 AgentRun 如何一起恢复

上一篇已经把单个 AgentRun 设计成可恢复状态机。Multi-Agent Harness 不应重新实现一套模型和工具循环，而是在它外面增加一层 CoordinationRun：

```text
Conversation conversation-88              用户看到的一条连续 Chat
└── CoordinationRun coord-88-01            完成“评估发布并形成方案”
    ├── LedgerSnapshot v1 ... v18           目标、事实、缺口和预算
    ├── CoordinationDecision decision-103   继续、指派、并发或人工
    ├── Assignment assign-release-01
    │   └── AgentRun run-release-12
    │       └── AgentSession session-release-7
    ├── Assignment assign-dependency-02
    │   └── AgentRun run-dependency-31
    │       └── AgentSession session-dependency-4
    ├── Assignment assign-capacity-13
    │   └── AgentRun run-capacity-27
    │       └── AgentSession session-capacity-9
    └── Assignment assign-alarm-08
        └── AgentRun run-alarm-16
            └── AgentSession session-alarm-6
```

这些对象回答不同问题：

| 对象 | 恢复时回答的问题 |
|---|---|
| Conversation | 用户仍在哪一条历史里，哪些消息已经对用户可见 |
| CoordinationRun | 整体目标是否完成，当前在等哪些 Assignment 或人工决定 |
| LedgerSnapshot | 当时基于哪些事实、证据和缺口做决定 |
| Assignment | 为什么调用这个 Agent，它应该返回什么，是否已经有结果 |
| AgentRun | 该 Agent 的模型、工具和等待状态进行到哪里 |
| AgentSession | 下一次调用这个 Agent 时应恢复哪些私有上下文 |

假设两个并发 Agent 完成后，Coordinator 在更新 Ledger 前崩溃。恢复过程不应该重新运行两个 Agent，而是：

1. 从 Assignment Inbox 读取两个已经持久化的 AgentResult；
2. 按 `assignmentId + resultVersion` 去重；
3. 用单写者或 CAS 把结果归并到新的 Ledger Version；
4. 重新执行尚未提交的决策步骤；
5. 通过 Outbox 创建后续 Assignment 或前端事件。

并发 Agent 不直接修改同一份 Ledger。它们基于一个只读 `contextProjectionRef` 工作，返回 Proposal、Fact Candidate 和 Artifact；Coordinator 是 Ledger 的唯一提交者。这样才能避免两个 Agent 同时把版本 12 覆盖成不同版本 13。

Assignment 也需要稳定的业务身份。可以用下面的含义生成去重键：

```text
同一 CoordinationRun
  + 同一个 Gap 或委派目的
  + 同一代计划
  + 同一种 Agent Capability
```

Worker 重试、Coordinator 重启或同一 Proposal 被重复消费时，都复用原 Assignment；只有 `REPLAN` 明确进入新一代计划，或者旧 Assignment 被判定不可恢复时，才创建新的业务指派。

某个 AgentRun 失败也不等于整个 CoordinationRun 从头失败。Policy 可以根据错误类型选择：

- 短暂基础设施错误：恢复或重试原 AgentRun；
- Agent 实现不可用：改派同 Capability 的另一 Runtime；
- 结果 Schema 不合法：让原 Agent 修正，达到次数后改派或失败；
- 非阻塞分支失败：保留部分结果，继续其他分支并向用户说明限制；
- 权限或业务决定缺失：转入 `NEED_HUMAN`；
- 预算耗尽且仍有阻塞 Gap：形成可解释失败，不伪装完成。

这也是为什么 Multi-Agent Harness 应建立在可恢复 AgentRun 之上：外层只协调可靠执行单元，不需要猜测某个模型调用或工具副作用是否已经发生。

至于目标 Agent 应该看到多少 Conversation、哪些私有 AgentSession 内容不能共享、并发分支怎样合并，将在后续 Context 文章中单独展开。本文只确定一条边界：**AgentResult 可以进入共享 Ledger，Agent 的私有 Developer Message、Provider State 和工具草稿不能因为协作而自动变成全员共享历史。**

---

## 9. 为什么不直接让所有 Agent 共享一场 Group Chat

Group Chat 很直观：所有 Agent 读取同一条消息流，Selector 每轮选择下一位发言者。对于头脑风暴、开放讨论和小规模角色协作，这种方式很好用。AutoGen 的 [Selector Group Chat](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html)就允许模型根据共享上下文和 Agent 描述选择下一位发言者，也允许用自定义选择函数增加规则。

但在企业任务中，“下一位发言者”与“下一项可审计工作”存在差别：

| Group Chat 关注 | 任务编排还必须回答 |
|---|---|
| 谁下一轮发言 | 为什么指派、要补哪个 Gap、预期结果 Schema 是什么 |
| 消息已经进入共享历史 | 事实是否有证据、是否过期、谁有权读取 |
| 模型认为可以结束 | 所有强制验收条件是否真的满足 |
| Agent 输出一段回复 | 外部副作用、工具任务和 AgentRun 是否已可靠提交 |
| 选择了某个 Agent | 是否重复指派、越权、超预算或进入循环 |

共享完整历史还会放大另外几个问题：每个 Agent 的私有指令和工具结果可能泄露给不相关角色；所有消息不断累积造成上下文膨胀；并发发言的顺序会改变后续推理；一个 Agent 的未经验证结论容易被其他 Agent 当成事实。

因此 Group Chat 可以作为某个专业协作单元的内部实现，例如多个诊断 Agent 在一个 Runtime 内讨论根因；但平台外层仍应把它视为一个返回结构化结果的 Agent Executor。外层 CoordinationRun 不需要知道它内部是单 Agent、Supervisor、Magentic-One 还是 Group Chat，只需要统一的 Assignment、AgentResult、Checkpoint 和事件契约。

这也为替换 Runtime 留出了空间。Microsoft Agent Framework 的原生 Handoff 可以用于同一 Runtime 内的本地 Agent；严格跨 Runtime 时，外层 Orchestrator 可以通过远程 Executor 或开放协议执行 Assignment。二者对用户都表现为同一 Conversation 中的一次后台接力，没有必要让所有团队迁移到同一种内部工作流实现。

---

## 10. Multi-Agent 评估不能只看最后答案

如果只让评审人员比较最终上线方案是否“看起来不错”，许多错误编排会被掩盖。一个系统可能碰巧得到正确答案，却额外调用了六个 Agent；也可能只因为测试样例简单，从未暴露不会 Handoff、不会发现遗漏或不能恢复的问题。

评估对象应该是一条完整决策轨迹：

```text
初始目标
  -> 首个 Agent 为什么被选中
  -> 每轮新增了哪些有效事实
  -> 哪些 Acceptance Criteria 被满足
  -> 哪个 Gap 导致了下一次 Assignment
  -> Handoff Proposal 为什么被接受或拒绝
  -> 为什么并发、重规划或请求人工
  -> 最终为何可以宣布 SATISFIED
```

至少需要覆盖下面几类测试。

| 测试场景 | 期望轨迹 |
|---|---|
| 仅展示文案变更 | Release Agent 后直接完成，不调用 Capacity Agent |
| 流量增加但当前 Agent 未 Handoff | Ledger 仍能发现容量缺口并指派 Capacity Agent |
| Agent 提议无权限目标 | Policy 拒绝，保留审计原因，不创建 AgentRun |
| 两个独立阻塞缺口 | 创建两个并发 Assignment，基于同一 Ledger Version |
| 两个任务存在数据依赖 | 保持顺序，不因降低延迟而错误并发 |
| 用户在决策生成后改变范围 | 旧 `basedOnLedgerVersion` 决策被拒绝并重新评估 |
| Agent 互相重复 Handoff | 无进展计数和路径指纹触发 REPLAN 或人工处理 |
| 缺少回滚授权 | 进入 NEED_HUMAN，不允许 Agent 自行选择 |
| Coordinator 在子 Agent 完成后崩溃 | 复用既有 AgentResult，不重复执行外部工作 |
| 一个并发分支失败 | 按阻塞级别重试、改派或交付部分结果，不重启整个 Conversation |

线上指标也应该同时衡量质量、效率和安全：

- **Agent 选择准确率**：选择的 Capability 是否真正匹配 Gap；
- **缺口召回率**：应被发现的关键验收缺口有多少被 Ledger 找到；
- **不必要指派率**：最终没有贡献事实或 Artifact 的 AgentRun 占比；
- **重复工作率**：同一 Gap 被重复调查、同一工具副作用被重复触发的比例；
- **无进展轮次**：Ledger Version 增长但事实和验收条件没有实质变化的次数；
- **人工请求质量**：问题是否具体、是否确实需要授权、用户一次能否回答；
- **恢复正确率**：故障恢复后是否复用已完成工作，是否产生重复前端消息；
- **总延迟与成本**：串行、并发、Handoff 和重新规划分别贡献多少耗时与令牌；
- **Policy 违规率**：越权 Handoff、超预算、非法并发和跨租户证据访问是否被阻止。

这些指标也能帮助判断 Agent 边界是否合理。如果某个“Agent”几乎从不推理，只调用一个固定 Tool 并返回固定 Schema，它可能应该降级为工具；如果中央 Supervisor 消耗了大部分 Token，却只是机械转发结果，更多决策可能应该进入 Ledger Reducer 和确定性 Policy。

---

## 11. 公开项目给出的不是标准答案，而是可组合的证据

回顾前面的公开实践，可以看到我们的方案分别继承了什么，也补上了什么。

| 公开模式 | 采用的部分 | 需要补充的部分 |
|---|---|---|
| Microsoft Agent Framework / AutoGen Handoff | Agent 通过结构化 Tool 主动转交 | 将直接转交提升为可校验 Proposal，支持跨 Runtime Executor |
| LangGraph Handoffs / Supervisor | 用状态和 Tool 表达活跃 Agent，支持持久化与自定义 Handoff | 增加显式 Ledger、验收条件、预算与全局缺口检查 |
| Magentic-One | Task Ledger、Progress Ledger、进展和循环判断 | 将权威事实与模型自评分开，用确定性 Policy 防止过早完成 |
| Google ADK 协作 | 协调 Agent、子 Agent 和自动转交 | 增加平台级 Assignment、Session 所有权和恢复契约 |
| AWS Bedrock Supervisor | 统一入口、专业 Agent 委派和结果汇总 | 降低对单一供应商 Runtime 与 Session 模型的绑定 |
| ServiceNow Orchestrator | 目标跟踪、用户补充信息、决策可见性 | 公开稳定的数据模型、幂等和跨 Runtime 恢复语义仍需自行设计 |
| Salesforce Agent Script | Router、Subagent、确定逻辑与模型判断混合 | 增加长任务并发、Ledger 版本和外部 AgentRun 控制 |
| Provider 内置 Multi-agent | 一次模型请求内快速并行研究和汇总 | 不能代替跨 Runtime 权限、Conversation、恢复和 HITL 控制面 |

这里没有一个公开产品与本文方案完全相同，也没有必要声称“业界已经统一采用了某套架构”。更准确的说法是：Handoff、Supervisor、Group Chat、Ledger 和确定性工作流都已经分别得到公开框架或企业产品验证；本文把它们放进不同职责层，再用可恢复 AgentRun 和平台 Policy 连接起来。

还要注意开源项目本身也有生命周期。[AutoGen 仓库](https://github.com/microsoft/autogen)已经说明新用户应关注 Microsoft Agent Framework；[AWS 文档](https://docs.aws.amazon.com/en_us/bedrock/latest/userguide/agents-multi-agent-collaboration.html)也提示 Bedrock Agents Classic 进入维护阶段；部分 Agentforce 能力仍带预览或 Beta 标记。引用它们时，应该把它们当作设计实践的证据，而不是永久不变的基础设施选型结论。

---

## 12. 结语：动态的不是调用数量，而是下一步的决定依据

固定 Workflow 回答的是：

> 第一步、第二步和第三步分别执行什么？

Multi-Agent Harness 回答的是：

> 基于当前已经确认的事实、仍未满足的验收条件、Agent 的专业建议和平台约束，下一步最合理的参与者是谁？

前者并没有过时。能够确定的流程仍应使用确定性节点，能够表达为 Tool 的能力也不必包装成 Agent。只有当任务路径会随着证据变化、需要不同专业判断或可能出现未知缺口时，动态编排才真正产生价值。

本文最终形成的控制链路是：

```text
Agent 执行专业任务
  -> 可选地提出 Handoff Proposal
  -> 结构化结果更新 Ledger
  -> Ledger Evaluator 判断缺口、进展与完成度
  -> Policy 校验权限、预算、重复、并发和版本
  -> Orchestrator 执行 CONTINUE_CURRENT / ASSIGN_NEXT / PARALLEL / REPLAN / NEED_HUMAN / SATISFIED
  -> 每项 Assignment 落到一个可恢复 AgentRun
```

对用户而言，这些机制都藏在同一个 Chat 背后。用户不需要先判断该找 Release Agent、Capacity Agent 还是 Alarm Agent，也不需要在多个历史记录之间搬运上下文。平台根据任务进展让专业 Agent 接力或并发，只有在真正需要业务选择和授权时才把问题交还给用户。

但到这里还有一个关键问题没有展开：这些 Agent 都参与同一场 Conversation，是否意味着它们共享同一份 AgentSession 和完整消息历史？答案是否定的。

下一篇将讨论：为什么一条用户可见的 Conversation 背后需要多份隔离的 AgentSession；哪些目标、事实、用户决定和 Artifact 可以共享，哪些 Developer Message、Tool Result、凭据与 Provider State 必须留在各自 Runtime 内部。

---

## 参考资料

- [Microsoft Agent Framework：Workflow Orchestrations](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/)
- [Microsoft Agent Framework：Handoff Orchestration](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/handoff)
- [Microsoft AutoGen：Magentic-One](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/magentic-one.html)
- [Microsoft AutoGen：Selector Group Chat](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html)
- [Microsoft AutoGen：Swarm](https://microsoft.github.io/autogen/0.7.3/user-guide/agentchat-user-guide/swarm.html)
- [Microsoft Agent Framework Issue：Magentic orchestration prematurely satisfies tasks](https://github.com/microsoft/agent-framework/issues/4619)
- [LangChain：LangGraph Handoffs](https://docs.langchain.com/oss/python/langchain/multi-agent/handoffs)
- [LangChain：LangGraph Supervisor](https://github.com/langchain-ai/langgraph-supervisor-py)
- [Google ADK：Collaborative Workflows](https://adk.dev/workflows/collaboration/)
- [AWS Bedrock：Create multi-agent collaboration](https://docs.aws.amazon.com/bedrock/latest/userguide/create-multi-agent-collaboration.html)
- [ServiceNow：AI Agent Orchestrator](https://www.servicenow.com/docs/r/xanadu/intelligent-experiences/exploring-ai-agents.html)
- [Salesforce：Agent Script Flow](https://developer.salesforce.com/docs/ai/agentforce/guide/ascript-flow.html)
- [Salesforce：Hybrid Reasoning](https://architect.salesforce.com/docs/architect/fundamentals/guide/hybrid-reasoning-agentforce-builder-agent-script)
- [OpenAI：Latest model guide](https://developers.openai.com/api/docs/guides/latest-model)
