---
title: "AI Native Agent 工程化实战——（1）：从聊天气泡到 AgentSession——Harness 保存了什么"
status: Draft
date: 2026-08-13
audience:
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - Web 后端研发
description: "沿着大模型 API Schema 的演进，解释 Message、Content Block、Tool Call、Tool Result、Reasoning、Continuation 与 Compaction 如何共同投影为可恢复的 AgentSession。"
---

# AI Native Agent 工程化实战——（1）：从聊天气泡到 AgentSession——Harness 保存了什么

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第一篇，先拆开用户眼中的一个聊天气泡，解释模型调用过程中产生的状态为什么会逐渐沉淀为 AgentSession，以及 Harness 究竟在模型之外保存和驱动什么。

用户对 Agent 最直接的认知，通常只有一个聊天气泡：

> 今晚要发布 app-a，请帮我评估风险并形成上线方案。

几秒钟后，页面开始打字，最后出现一份风险评估。站在用户视角，这像是“一问一答”；站在 Agent Runtime 视角，中间可能已经发生了多轮模型调用、三次工具执行、一次失败重试和一次上下文压缩。

如果系统只保存页面上的两个气泡，它能回看，却不能可靠地继续执行。因为真正驱动下一步的状态——模型收到了哪些指令、发起了哪个 Tool Call、结果对应哪次调用、任务为何暂停、下一轮如何延续模型推理——都没有出现在聊天页面上。

这就是本文要解释的核心概念：

> **AgentSession 不是聊天记录，而是一份能够让 Agent 继续运行、在故障后恢复，并解释已经发生过什么的执行上下文。**

为了看清这份上下文为什么越来越复杂，最好的入口不是某个 Runtime 的类定义，而是过去几年大模型 API Schema 的演进。Schema 每多出一类字段，背后通常意味着模型、Provider 执行平台或应用工程获得了一种新能力；AgentSession 则必须把这种能力投影为可持久化的状态。

本文不会逐项比较 OpenAI 与 Anthropic，也不会绑定某个 Runtime。文中的 JSON 是从主流模型 API 中提取出的**共有抽象**，用于解释概念，不是任何一家 Provider 的原始请求格式。

---

## 1. 先看聊天气泡背后真正发生了什么

假设 Release Agent 要回答发布风险，它可能执行下面的循环：

```text
用户消息
  -> 模型判断需要先查代码变更
  -> Runtime 执行 query_code_change
  -> 模型根据变更内容判断还需要容量与监控数据
  -> Runtime 并发执行 query_capacity、query_alarm_coverage
  -> 一个工具失败，Runtime 重试
  -> 模型整合证据并输出结论
```

用户在页面上可能只看到：

```text
用户：今晚要发布 app-a，请帮我评估风险并形成上线方案。

助手：正在分析代码变更、容量水位和监控覆盖……

助手：综合判断为中风险。建议先在 lf 机房灰度 10%，观察 15 分钟……
```

但要从中途恢复，Runtime 至少需要知道：

- 当前使用的是哪个 Agent、哪版指令和哪组工具；
- 用户消息在模型输入中的真实结构；
- 模型已经提出了哪些 Tool Call；
- 哪些调用尚未执行、正在执行、已经成功或已经失败；
- 每个 Tool Result 对应哪个 Tool Call；
- 哪些结果已经回送给模型，哪些还没有；
- 上一次模型调用为何停止；
- 下一次调用应重放完整历史，还是引用 Provider 侧的延续状态；
- 已消耗多少 Token、时间和工具预算；
- 长上下文是否已经被压缩，压缩后的起点是什么。

页面上的气泡是展示投影；上面这组状态才是 AgentSession。

```mermaid
flowchart LR
    U["用户看到的 Chat 气泡"] --> P["展示投影"]
    S["AgentSession"] --> P
    S --> M["模型输入与输出 Item"]
    S --> T["Tool Call / Tool Result"]
    S --> C["Provider Continuation"]
    S --> R["Run 状态与 Checkpoint"]
    S --> G["Usage / Budget / Error"]
```

这里有一个很容易忽略的事实：**不是先有人设计出一份完美的 AgentSession Schema，然后模型 API 照着实现；恰恰相反，AgentSession 是随着模型 API 从“续写文本”变成“执行任务”而逐步长出来的。**

---

## 2. 从 Schema 看大模型如何一步步变成 Agent

下面的“代际”不是厂商发布的官方版本号，而是为了理解能力演进所做的工程分期。同一时期的不同 API 可能并存，旧接口也不会因为新能力出现而立即消失。

| 阶段 | Schema 中出现的核心结构 | 新增能力 | AgentSession 被迫保存的新状态 |
| --- | --- | --- | --- |
| 文本补全 | `prompt`、`text`、`stop`、`usage` | 根据一段文本继续生成 | 输入快照、输出文本、采样参数、终止原因 |
| 对话消息 | `messages`、`role`、`content` | 区分指令、用户与助手轮次 | 有序 Message、角色、指令版本 |
| 工具调用 | `tools`、参数 Schema、Call ID、Result | 让模型提出外部动作 | 调用意图、关联 ID、执行状态、工具结果 |
| 类型化内容 | Content Block、结构化输出、Refusal | 多模态输入与可靠机器输出 | Block 类型、资源引用、校验结果、拒绝状态 |
| Item 化响应 | Message、Reasoning、Tool 等异构 Item | 一次任务包含多种中间产物 | Item 日志、Item 状态、Provider 私有 Item |
| 可延续执行 | Response/Conversation 引用、Background、Compaction | 长任务、跨请求延续与长上下文 | Continuation 引用、Run 状态、压缩边界 |

这张表的重点不是记字段名，而是理解一条规律：

> **当模型输出不再只有“最终文本”，Session 也就不能再只是一组 Message。**

### 2.1 第一代：`prompt -> text`，模型只是一个文本函数

早期 Completion 风格的接口可以抽象为：

```json
{
  "model": "text-model",
  "prompt": "用户：今晚要发布 app-a，请评估风险。\n助手：",
  "max_tokens": 800,
  "temperature": 0.2,
  "stop": ["\n用户："]
}
```

返回值也是文本补全：

```json
{
  "id": "completion_001",
  "choices": [
    {
      "text": "建议先检查代码变更与当前容量……",
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "input_tokens": 36,
    "output_tokens": 18,
    "total_tokens": 54
  }
}
```

这个 Schema 已经包含三类生命周期信息：

1. `prompt` 是本次推理的全部输入；
2. `temperature`、`max_tokens`、`stop` 决定如何生成以及何时结束；
3. `finish_reason`、`usage` 告诉应用本次调用是否正常结束、成本是多少。

但它没有“对话”概念。应用若想做聊天，只能把历史手工拼进一个字符串：

```text
system: 你是发布评审助手
user: app-a 今晚发布
assistant: 请提供变更内容
user: 变更了推荐接口超时配置
assistant:
```

模型看到的是一段文本，而不是被 API 明确定义的参与者与轮次。开发者要自己发明分隔符、防止用户伪造 `system:`、裁剪超长历史，还要猜测哪些文本属于指令。

这个阶段的“Session”通常就是：历史字符串 + 几个采样参数。它足以续写，却不具备可靠的权限层次和执行语义。

### 2.2 第二代：`messages + role`，Schema 第一次拥有对话结构

2023 年，Chat API 把输入从一段无结构文本改成“消息序列 + 元数据”。OpenAI 当时的发布说明明确描述：传统 GPT 模型消费无结构文本，而 Chat 模型消费带元数据的消息序列；底层最终仍会被渲染成 Token，但应用接口已经从字符串升级成结构化对话。[官方发布说明](https://openai.com/index/introducing-chatgpt-and-whisper-apis/)

归一化后，请求变成：

```json
{
  "model": "chat-model",
  "messages": [
    {
      "role": "system",
      "content": "你是发布风险评审助手。结论必须给出证据。"
    },
    {
      "role": "user",
      "content": "今晚要发布 app-a，请帮我评估风险。"
    }
  ]
}
```

`role` 的出现不是为了让 JSON 更漂亮，而是为了表达**指令层次和对话归属**：

- 高优先级指令定义 Agent 的职责、边界和安全策略；
- 用户消息表达目标和补充信息；
- 助手消息代表模型在之前轮次产生的内容；
- 后来进一步细分出的 Developer 层，使产品级指令不必伪装成用户文本。

从这一代开始，Session 必须保存的是**有序 Message**，而不只是最终拼接后的 Prompt。否则恢复时无法判断一段文本原本是用户要求、Agent 规则还是模型回答。

不过，角色化消息只解决了“谁说了什么”，没有改变一个根本事实：大多数文本生成请求仍是无状态的。下一次请求若不重新发送历史，模型不会因为使用了同一个 HTTP 连接就记得上一轮。今天的官方文档仍把“手工重发历史”作为一种明确的 Conversation State 管理方式。[Conversation State](https://developers.openai.com/api/docs/guides/conversation-state)

所以这一代 AgentSession 的第一个事实标准可以写成：

```text
AgentSession.messages = 按确定顺序持久化的模型上下文
```

但它很快就不够用了。

### 2.3 第三代：Tool Call 出现，模型开始提出“动作”

2023 年 6 月，函数调用能力把一个关键结构加入模型 API：开发者用 JSON Schema 描述可用函数，模型不再只能回复自然语言，还可以输出函数名和结构化参数。[Function Calling 发布说明](https://openai.com/index/function-calling-and-other-api-updates/)

这一步是“聊天模型”走向“Agent”的分水岭。

运行前，应用把工具能力声明给模型：

```json
{
  "tools": [
    {
      "name": "query_code_change",
      "description": "查询应用本次发布涉及的代码和配置变更",
      "input_schema": {
        "type": "object",
        "properties": {
          "app_name": { "type": "string" },
          "release_id": { "type": "string" }
        },
        "required": ["app_name"]
      }
    }
  ]
}
```

模型返回的不是“我已经查过了”，而是一个调用意图：

```json
{
  "type": "tool_call",
  "id": "call_001",
  "name": "query_code_change",
  "arguments": {
    "app_name": "app-a"
  }
}
```

Runtime 执行真实系统后，再把结果送回模型：

```json
{
  "type": "tool_result",
  "tool_call_id": "call_001",
  "output": {
    "changed_files": 17,
    "risk_modules": ["timeout-config", "recommend-client"]
  },
  "is_error": false
}
```

这里最重要的不是函数名，而是 `id` 与 `tool_call_id`。

#### 为什么必须有 Call ID

如果模型一次提出两个并发查询：

```json
[
  {
    "type": "tool_call",
    "id": "call_capacity_lf",
    "name": "query_capacity",
    "arguments": { "app_name": "app-a", "idc": "lf" }
  },
  {
    "type": "tool_call",
    "id": "call_capacity_ht",
    "name": "query_capacity",
    "arguments": { "app_name": "app-a", "idc": "ht" }
  }
]
```

两个结果可能乱序返回。模型不能靠数组位置或工具名猜测结果属于哪个机房，Runtime 必须保留因果关联：

```json
[
  {
    "type": "tool_result",
    "tool_call_id": "call_capacity_ht",
    "output": { "cpu": 41, "headroom": "sufficient" }
  },
  {
    "type": "tool_result",
    "tool_call_id": "call_capacity_lf",
    "output": { "cpu": 78, "headroom": "insufficient" }
  }
]
```

Call ID 解决的是模型上下文中的**因果关联**，并不自动解决外部系统的业务幂等。若工具执行的是“创建变更单”，仍需要另一个由业务定义的 `idempotency_key`，避免 Runtime 崩溃重试时重复创建。

Tool Call 的出现，使一次模型调用变成一个循环：

```text
Model -> Tool Call -> Runtime -> Tool Result -> Model -> ... -> Final Answer
```

这时 AgentSession 至少要多保存四类状态：

- Tool Call 的原始名称、参数和关联 ID；
- 调用的执行状态；
- Tool Result 或错误；
- 结果是否已经回送给模型。

从此以后，“只保存 user/assistant 文本”已经不是简化，而是丢失执行状态。

### 2.4 第四代：`content` 从字符串变成类型化 Block

当模型只能读写文本时，`content: "..."` 足够。随着视觉、音频、文件和结构化输出加入模型能力，`content` 必须从一个字符串演进成多个带类型的 Block：

```json
{
  "role": "user",
  "content": [
    {
      "type": "text",
      "text": "请结合这张监控截图判断发布风险"
    },
    {
      "type": "image",
      "asset_ref": "asset://monitoring/tp99-20260813.png",
      "media_type": "image/png"
    },
    {
      "type": "file",
      "asset_ref": "asset://release/app-a-diff.zip",
      "media_type": "application/zip"
    }
  ]
}
```

类型化 Block 带来三个工程变化：

1. **模型上下文不再等于文本历史。** 图片、文件、音频和工具产物也属于上下文；
2. **大对象不应直接塞进 Session JSON。** Session 保存受权限控制的 Artifact/Asset 引用、摘要和校验信息；
3. **展示与推理可以使用不同投影。** 页面展示缩略图，模型可能读取 OCR 文本、原图或文件检索结果。

输出也经历了同样的变化。早期应用常提示模型“只返回 JSON”，但模型可能在 JSON 前加解释、遗漏字段，或返回合法 JSON 却不符合业务 Schema。2023 年出现的 JSON mode 主要保证合法 JSON；2024 年的 Structured Outputs 进一步把“严格遵守开发者提供的 JSON Schema”变成模型/API 能力。[Structured Outputs 发布说明](https://openai.com/index/introducing-structured-outputs-in-the-api/)

归一化后的结构化输出可以表示为：

```json
{
  "type": "structured_output",
  "schema_name": "release_risk_assessment",
  "strict": true,
  "value": {
    "risk_level": "medium",
    "evidence": [
      "lf 机房 CPU 水位 78%",
      "超时配置影响 recommend-client"
    ],
    "need_human_approval": true
  }
}
```

同时，输出 Schema 开始显式表达拒绝、截断和不完整状态。应用不能再用“有没有文本”判断成功，而要先看：

- 模型是否正常完成；
- 是否因长度、策略或运行错误而停止；
- 是否产生结构化拒绝；
- 输出是否通过指定 Schema 校验。

AgentSession 因而需要保存 `content.type`、校验状态、Refusal/Incomplete 原因，而不能只保存渲染后的字符串。

### 2.5 第五代：响应从一条 Message 变成一组 Item

工具、多模态、引用、Reasoning 和 Provider 内置能力不断加入后，把所有输出都硬塞进 `assistant.content` 会越来越别扭。2025 年发布的 Responses API 明确采用统一的 Item-based design：一次响应可以包含 Message、工具调用和其他不同类型的 Item，一个请求内部也可以完成多轮模型推理与工具使用。[Responses API 发布说明](https://openai.com/index/new-tools-for-building-agents/)

归一化后，一次响应更像这样：

```json
{
  "response_id": "resp_0042",
  "status": "completed",
  "output": [
    {
      "type": "reasoning_summary",
      "id": "item_reasoning_01",
      "summary": "需要先核对容量与告警覆盖。"
    },
    {
      "type": "tool_call",
      "id": "item_call_01",
      "call_id": "call_alarm_01",
      "name": "query_alarm_coverage",
      "arguments": { "app_name": "app-a" },
      "status": "completed"
    },
    {
      "type": "message",
      "id": "item_message_01",
      "role": "assistant",
      "content": [
        {
          "type": "text",
          "text": "我先检查现有告警是否覆盖本次风险。"
        }
      ],
      "status": "completed"
    }
  ],
  "usage": {
    "input_tokens": 1830,
    "output_tokens": 224,
    "reasoning_tokens": 96
  }
}
```

Item 化解决了一个本质问题：**一次 Agent Turn 的产物不再只有一条自然语言回答。** 它可能同时包含：

- 用户可见的 Message；
- 可执行的 Tool Call；
- Provider 内置工具产生的搜索或文件 Item；
- 引用和 Annotation；
- 可公开的 Reasoning Summary；
- 需要原样保留但不应展示的私有/加密 Item。

这也改变了历史重放规则。手工管理上下文时，不能只把 `output_text` 放回下一轮；需要保留下一轮推理真正依赖的 Output Item。当前 Conversation State 文档也明确提醒，手工续接时应保存响应中的全部 Output Item，而不只是最终文本。[Conversation State](https://developers.openai.com/api/docs/guides/conversation-state)

于是 AgentSession 的核心容器从：

```text
List<Message>
```

演进成：

```text
OrderedLog<InputItem | OutputItem | ToolResult | RuntimeEvent>
```

这也是为什么本文后续统一使用 `items`，而不是把 AgentSession 简化成 `messages`。

### 2.6 第六代：Reasoning 出现，但不等于保存“思维链”

推理模型需要跨 Tool Call 保持推理连续性，于是 Schema 中逐渐出现 Reasoning 相关字段：推理预算、推理 Token、Reasoning Summary、加密 Reasoning Item 或签名等。2025 年的 Responses API 更新说明中，已经把跨请求复用 Reasoning Item、Reasoning Summary 和加密 Reasoning Item 作为明确能力。[Responses API 新能力](https://openai.com/index/new-tools-and-features-in-the-responses-api/)

这里必须区分三种东西：

```text
用户可见解释       可展示、可审计的自然语言说明
Reasoning Summary  Provider 生成的可公开推理摘要
Opaque Reasoning   Provider 私有、加密或带签名的延续状态
```

AgentSession 应保存 Provider 要求在后续调用中原样回传的 Opaque Reasoning，但应把它当成**不可解释的延续载荷**，而不是自行解析、编辑或展示给用户。主流模型 API 对长推理和 Tool Use 的共同要求也是：需要保留用于继续推理的完整关联结构；签名、加密内容等 Provider 字段只能透传。[Claude Extended Thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking)

因此，正确的 Session 表达不是：

```json
{
  "chain_of_thought": "模型心里先想了 A，然后想了 B……"
}
```

而是：

```json
{
  "provider_continuation": {
    "provider": "model-provider",
    "opaque_items": [
      {
        "type": "reasoning",
        "payload_ref": "encrypted://agent-session/as_001/reasoning_42",
        "must_replay_verbatim": true
      }
    ]
  }
}
```

这既保留了模型需要的连续性，也避免把不可见的内部推理误当作企业可审计日志。

### 2.7 第七代：Provider 开始管理 Continuation、长任务与 Compaction

当一次任务从几秒钟扩展到几分钟甚至更久，应用还需要解决三个问题：

1. 每轮都重发完整历史，成本和上下文会不断增长；
2. HTTP 请求断开，不应导致任务状态丢失；
3. 上下文超过窗口后，不能简单删除最早消息。

于是 Schema 继续长出三类能力。

#### A. Continuation 引用

模型 API 可以允许调用方引用上一次 Response，或把多个 Item 绑定到 Provider 侧 Conversation：

```json
{
  "input": [
    {
      "type": "message",
      "role": "user",
      "content": "告警阈值改成 TP99 超过 300ms 就回滚"
    }
  ],
  "previous_response_id": "resp_0042"
}
```

这减少了调用方手工组装历史的工作，但 `previous_response_id` 不是企业业务层的 Conversation ID。它只表示：**在这个 Provider/Runtime 中，下一次模型调用如何延续上一次调用。**

如果业务 Conversation 要在多年内存在、跨多个 Agent 或跨多个 Runtime，它仍应由业务平台拥有；Provider Response/Conversation 引用只属于对应 AgentSession 的私有延续状态。

#### B. Background Run 与显式状态

长推理需要从同步请求升级成可查询的任务对象：

```json
{
  "response_id": "resp_long_01",
  "background": true,
  "status": "in_progress"
}
```

稍后可能进入：

```text
queued -> in_progress -> completed
                      -> failed
                      -> cancelled
                      -> incomplete
```

2025 年的 API 更新把 Background Mode 用于分钟级长任务，并支持之后轮询或重新开始流式接收。[Responses API 新能力](https://openai.com/index/new-tools-and-features-in-the-responses-api/)

AgentSession 因而不能把一次 Agent Run 等同于一次 HTTP 请求。连接断开只是传输问题，Run 是否完成要看持久化状态。

#### C. Compaction Item

长上下文到达阈值后，Provider 或 Runtime 可以把早期上下文压缩为新的上下文起点。当前 Compaction 文档展示了一种重要形态：压缩结果不是给用户阅读的聊天摘要，而是一个需要在后续请求中保留的不透明 Compaction Item；它承载继续任务所需的关键状态与推理信息。[Compaction](https://developers.openai.com/api/docs/guides/compaction)

归一化后可表示为：

```json
{
  "type": "compaction",
  "id": "compact_003",
  "covers_until_item": "item_0187",
  "payload_ref": "encrypted://agent-session/as_001/compact_003",
  "created_at": "2026-08-13T11:32:09+08:00"
}
```

这意味着 AgentSession 不仅保存历史，还要保存**当前有效上下文从哪里开始**：

```text
归档历史：item_0001 ... item_0187
当前上下文：compact_003 + item_0188 ... item_0214
```

归档历史仍可用于审计，但下一轮模型输入不再需要逐项重放它们。Compaction 的质量、触发阈值和摘要漂移会在本系列第二篇单独讨论。

---

## 3. Schema 演进真正告诉了我们什么

回看上面的过程，API Schema 的变化并不是“JSON 字段越来越多”这么简单。

### 3.1 Schema 是模型能力与系统能力的合同

可以把字段分成三层：

| 层次 | 典型字段 | 解决的问题 |
| --- | --- | --- |
| 模型语义层 | `role`、Content Block、Tool Call、Structured Output、Reasoning 配置 | 模型能理解什么、能产生什么 |
| Provider 执行层 | Response ID、Conversation 引用、内置工具 Item、Background、Compaction | Provider 如何帮助延续或执行任务 |
| 应用控制层 | Tool 执行状态、Checkpoint、幂等键、预算、权限、Artifact Ref | 企业应用如何可靠、安全地运行 Agent |

所以“每一版 Schema 都是模型侧为了新功能而增加的”这个判断，方向上是对的，但还需要更准确一点：

> **Schema 的演进，是模型训练能力、Provider 执行能力和应用工程需求共同演进的外显。**

例如：

- 模型经过训练后能可靠选择工具，API 才能增加 Tool Call；
- Provider 提供托管搜索与长任务，响应才需要内置工具 Item 和 Background 状态；
- 应用需要并发、重试和恢复，Call ID、Status、Usage 才成为不可缺少的工程字段。

### 3.2 主流 API 已经形成一组事实标准

不同 API 的原始 JSON 名称和嵌套方式并不相同，但今天已经收敛出一组稳定的共有抽象：

```text
角色化输入
  + 类型化 Content Block
  + Tool Definition
  + Tool Call / Tool Result
  + Call ID 因果关联
  + Stop/Finish Reason
  + Usage
  + 流式 Delta Event
  + Provider Continuation
```

例如，主流 API 都把工具能力描述为名称、说明和输入 Schema，由模型产生带 ID 的 Tool Use，再由应用把同一 ID 的 Tool Result 回传。具体字段可以通过各自文档看到，但共同的控制循环是一致的。[OpenAI Function Calling](https://developers.openai.com/api/docs/guides/function-calling) [Claude Tool Use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/how-tool-use-works)

这里的“事实标准”不是指已经存在一份所有 Provider 共同签署的 JSON 标准，而是说：Runtime 可以在这些共同语义上建立稳定的内部模型和 Adapter。

### 3.3 共有抽象不等于丢掉 Provider 专有状态

一个可跨模型工作的 AgentSession，应同时保留两层数据：

```text
可移植规范层
  Message / Content Block / Tool Call / Tool Result / Usage / Status

Provider 不透明层
  Response 引用 / Reasoning Item / Signature / Compaction Payload / 内置工具状态
```

规范层服务于 Runtime 编排、审计、迁移和统一观测；不透明层保证切回同一 Provider 时能够无损续接。

只保存 Provider 原始 JSON，会让上层业务被某一家 API 绑死；只保存统一字段，又会丢失推理连续性、缓存或内置工具能力。正确做法不是二选一，而是：

```text
Normalized Item + Provider Extension
```

---

## 4. 一次完整 Agent Run 如何投影到 AgentSession

下面继续使用 app-a 发布场景，把一次真实执行展开。

### 4.1 Session 创建：冻结可复现的运行条件

用户发送消息前，Runtime 已经知道本次执行属于哪个 Agent 版本：

```json
{
  "session_id": "as_release_20260813_001",
  "agent": {
    "agent_id": "release-agent",
    "agent_version": "2026.08.13.3",
    "instruction_snapshot_id": "prompt_release_v17",
    "toolset_version": "release-tools_v9"
  },
  "model_config": {
    "provider": "model-provider-a",
    "model": "reasoning-model",
    "temperature": 0.2,
    "max_output_tokens": 4000
  },
  "status": "ready",
  "created_at": "2026-08-13T11:30:00+08:00"
}
```

为什么不能只存 `agent_id`，运行时再读取最新版 Prompt？

因为恢复发生时，最新版可能已经变化。若一次故障前按 v17 规则调用了工具，恢复后却按 v18 解释旧结果，同一 Session 的行为将不可复现。生产系统至少要保存 Agent Version、Instruction Snapshot 和 Toolset Version，或者保存能够不可变定位它们的引用。

### 4.2 接收用户消息：保存语义 Item，而不是 UI 气泡

```json
{
  "seq": 1,
  "type": "message",
  "id": "msg_user_001",
  "role": "user",
  "content": [
    {
      "type": "text",
      "text": "今晚要发布 app-a，请帮我评估风险并形成上线方案。"
    }
  ],
  "source": {
    "kind": "conversation_projection",
    "conversation_message_id": "cm_8821"
  },
  "created_at": "2026-08-13T11:30:02+08:00"
}
```

`source` 很重要：它说明这条 Item 来源于外部业务对话的投影，而不是 Agent 自己生成的私有消息。本文暂不展开 Conversation Context，但 AgentSession 需要保留来源关联，避免重复注入同一条用户消息。

### 4.3 模型提出 Tool Call：先持久化，再执行副作用

```json
{
  "seq": 2,
  "type": "tool_call",
  "id": "item_call_001",
  "call_id": "call_change_001",
  "name": "query_code_change",
  "arguments": {
    "app_name": "app-a"
  },
  "execution": {
    "status": "requested",
    "attempt": 0,
    "idempotency_key": "as_release_20260813_001:call_change_001"
  },
  "created_by": {
    "response_id": "resp_001",
    "model": "reasoning-model"
  }
}
```

正确的顺序是：

```text
收到完整 Tool Call
  -> 校验参数
  -> 持久化 Tool Call 与幂等信息
  -> 提交执行
```

如果先调用外部系统、后保存 Session，进程恰好在两者之间崩溃，恢复后 Runtime 不知道工具是否执行过，只能冒险重复执行。

### 4.4 工具完成：结果与调用必须形成闭环

```json
{
  "seq": 3,
  "type": "tool_result",
  "id": "item_result_001",
  "tool_call_id": "call_change_001",
  "name": "query_code_change",
  "is_error": false,
  "content": [
    {
      "type": "json",
      "value": {
        "changed_files": 17,
        "risk_modules": ["timeout-config", "recommend-client"]
      }
    }
  ],
  "execution": {
    "status": "succeeded",
    "attempt": 1,
    "started_at": "2026-08-13T11:30:04+08:00",
    "finished_at": "2026-08-13T11:30:05+08:00"
  },
  "delivery": {
    "returned_to_model": false
  }
}
```

`execution.status = succeeded` 与 `delivery.returned_to_model = false` 是两个不同事实：工具已经成功，不代表模型已经看到了结果。

如果 Runtime 在这时崩溃，恢复逻辑应该复用已保存结果并继续模型调用，而不是重新查询。对于纯查询工具，重复执行可能只是浪费；对于有副作用的工具，区别可能是生产事故。

### 4.5 模型并发调用两个工具：Session 保存分支，不依赖返回顺序

第二轮模型判断需要同时查询容量与告警：

```json
{
  "items": [
    {
      "seq": 4,
      "type": "tool_call",
      "call_id": "call_capacity_001",
      "name": "query_capacity",
      "arguments": { "app_name": "app-a" },
      "execution": { "status": "running", "attempt": 1 }
    },
    {
      "seq": 5,
      "type": "tool_call",
      "call_id": "call_alarm_001",
      "name": "query_alarm_coverage",
      "arguments": { "app_name": "app-a" },
      "execution": { "status": "running", "attempt": 1 }
    }
  ],
  "pending_tool_calls": ["call_capacity_001", "call_alarm_001"]
}
```

告警查询先返回，不影响它与 `call_alarm_001` 的关联。Runtime 可以等两个结果齐全后一次回送，也可以按 Provider 允许的方式逐个续接；无论采取哪种策略，Session 都必须能准确回答“还在等谁”。

### 4.6 最终回答：完成的是 Run，不是永远关闭 Session

```json
{
  "seq": 8,
  "type": "message",
  "id": "msg_assistant_002",
  "role": "assistant",
  "phase": "final_answer",
  "content": [
    {
      "type": "text",
      "text": "综合判断为中风险。建议 lf 机房先灰度 10%，观察 15 分钟；TP99 超过 300ms 或可用率低于 99.9% 时回滚。"
    }
  ],
  "status": "completed",
  "created_by": {
    "response_id": "resp_003"
  }
}
```

此时一次 Run 完成，但 AgentSession 仍可能处于可继续状态。用户下一句“把灰度改成 5%”需要沿用同一 Agent 的上下文。

所以应区分：

```text
Run      一次从输入到终止点的执行
Session  多个 Run 之间可持续、可恢复的 Agent 私有上下文
```

---

## 5. 一份可落地的 AgentSession JSON

把上面的片段合在一起，一份面向生产的最小 AgentSession 可以长这样。为缩短示例，部分 Item 内容使用省略号；真实持久化时不能依赖这些省略内容恢复。

```json
{
  "schema_version": "agent-session/v1",
  "session_id": "as_release_20260813_001",
  "tenant_id": "tenant_1001",
  "owner": {
    "runtime_id": "runtime-release-prod",
    "agent_id": "release-agent",
    "agent_version": "2026.08.13.3"
  },
  "lifecycle": {
    "status": "ready",
    "created_at": "2026-08-13T11:30:00+08:00",
    "updated_at": "2026-08-13T11:31:18+08:00",
    "last_run_id": "run_release_001",
    "revision": 12
  },
  "configuration": {
    "instruction_snapshot_id": "prompt_release_v17",
    "toolset_version": "release-tools_v9",
    "model": {
      "provider": "model-provider-a",
      "name": "reasoning-model",
      "parameters": {
        "temperature": 0.2,
        "max_output_tokens": 4000
      }
    }
  },
  "items": [
    {
      "seq": 1,
      "type": "message",
      "id": "msg_user_001",
      "role": "user",
      "content": [
        {
          "type": "text",
          "text": "今晚要发布 app-a，请帮我评估风险并形成上线方案。"
        }
      ],
      "source": {
        "conversation_message_id": "cm_8821"
      }
    },
    {
      "seq": 2,
      "type": "tool_call",
      "id": "item_call_001",
      "call_id": "call_change_001",
      "name": "query_code_change",
      "arguments": {
        "app_name": "app-a"
      },
      "execution": {
        "status": "succeeded",
        "attempt": 1,
        "idempotency_key": "as_release_20260813_001:call_change_001"
      },
      "provider_extension_ref": "blob://agent-session/as_release_20260813_001/item_call_001"
    },
    {
      "seq": 3,
      "type": "tool_result",
      "id": "item_result_001",
      "tool_call_id": "call_change_001",
      "is_error": false,
      "content": [
        {
          "type": "json",
          "value": {
            "changed_files": 17,
            "risk_modules": ["timeout-config", "recommend-client"]
          }
        }
      ],
      "delivery": {
        "returned_to_model": true,
        "returned_in_response_id": "resp_002"
      }
    },
    {
      "seq": 4,
      "type": "tool_call",
      "call_id": "call_capacity_001",
      "name": "query_capacity",
      "arguments": {
        "app_name": "app-a"
      },
      "execution": {
        "status": "succeeded",
        "attempt": 1
      }
    },
    {
      "seq": 5,
      "type": "tool_call",
      "call_id": "call_alarm_001",
      "name": "query_alarm_coverage",
      "arguments": {
        "app_name": "app-a"
      },
      "execution": {
        "status": "succeeded",
        "attempt": 2
      }
    },
    {
      "seq": 8,
      "type": "message",
      "id": "msg_assistant_002",
      "role": "assistant",
      "phase": "final_answer",
      "content": [
        {
          "type": "text",
          "text": "综合判断为中风险……"
        }
      ],
      "status": "completed"
    }
  ],
  "provider_continuation": {
    "provider": "model-provider-a",
    "mode": "response_chain",
    "last_response_id": "resp_003",
    "provider_conversation_id": null,
    "opaque_item_refs": [
      "encrypted://agent-session/as_release_20260813_001/reasoning_003"
    ],
    "must_replay_verbatim": true
  },
  "context_window": {
    "strategy": "provider_managed",
    "last_compaction_item_id": null,
    "estimated_input_tokens": 3824
  },
  "run_state": {
    "run_id": "run_release_001",
    "status": "completed",
    "iteration": 3,
    "stop_reason": "final_answer",
    "pending_tool_calls": [],
    "checkpoint_revision": 12
  },
  "usage": {
    "model_calls": 3,
    "tool_calls": 3,
    "input_tokens": 5812,
    "output_tokens": 784,
    "reasoning_tokens": 311,
    "cached_input_tokens": 1200,
    "estimated_cost": {
      "currency": "USD",
      "amount": "0.0841"
    }
  },
  "error": null
}
```

这份 Schema 不应该被理解成必须照抄的数据库大表。它表达的是五个不可缺失的边界：

```text
身份与版本       这是谁的 Session，按什么配置运行
有序 Item        模型和工具已经发生了什么
Provider 延续    下一轮如何无损接回同一模型上下文
Run/Checkpoint   当前执行停在哪里、还欠什么动作
Usage/Budget     还能否继续，成本如何核算
```

---

## 6. 字段在生命周期中何时出现、由谁修改

理解字段含义还不够，生产系统更关心“谁有权写它”和“什么时候必须落盘”。

| 状态 | 产生者 | 最迟持久化时机 | 恢复时的用途 |
| --- | --- | --- | --- |
| Agent/Prompt/Toolset Version | Runtime | Session 创建时 | 按原配置恢复，避免版本漂移 |
| User/Input Item | Session Adapter | 调用模型前 | 重建或校验模型输入 |
| Tool Call | 模型输出 Adapter | 执行工具前 | 找到尚未执行或未完成的动作 |
| Tool Execution State | Tool Executor | 状态变化时 | 决定继续等待、重试或复用结果 |
| Tool Result | Tool Executor | 外部执行完成后立即 | 避免重复副作用，并续接模型 |
| Output Item | 模型输出 Adapter | Item 完整后 | 下一轮重放、审计与展示投影 |
| Provider Opaque Item | Provider Adapter | 接收后原样保存 | 保持推理、签名或压缩连续性 |
| Stop/Incomplete Reason | 模型输出 Adapter | 每次模型调用结束时 | 决定继续调用、报错还是等待输入 |
| Usage | Provider Adapter | 每次模型调用结束时 | 成本、限额、预算与容量分析 |
| Checkpoint Revision | Runtime | 每个可恢复边界 | CAS 更新、重放和故障恢复 |

这张表背后有一条写入原则：

> **任何一项未来可能造成外部副作用，或决定恢复路径的状态，都必须在越过相应边界前持久化。**

### 6.1 哪些状态需要长期保存

一般应长期保存：

- 规范化 Input/Output Item；
- Tool Call、Tool Result、错误和关联 ID；
- Agent/Prompt/Tool 版本；
- Provider 要求续接的引用或不透明载荷；
- Run 最终状态、Checkpoint、Usage 和审计信息；
- 外部 Artifact 的稳定引用与权限标签。

### 6.2 哪些状态可以重建或短期保存

可以从权威数据重建或设置 TTL：

- 页面渲染用的 Markdown/HTML；
- 搜索结果卡片的 UI 布局；
- Token 计数的估算缓存；
- 可由 Item Log 重新计算的进度百分比；
- 流式输出尚未完成时的临时 Buffer。

### 6.3 哪些状态不应该进入 AgentSession

- 浏览器滚动位置、输入框草稿和折叠状态；
- SSE/WebSocket 连接对象；
- 进程内 `Future`、线程、协程或文件句柄；
- 未经授权复制的凭据和完整敏感数据；
- 被当作可审计结论保存的隐藏思维链；
- 跨 Agent 共享的整份业务 Conversation Context。

最后一项尤其重要：AgentSession 是对应 Agent Runtime 的私有执行状态。以后即使多个 Agent 服务于用户的一条连续对话，也不应让它们并发修改同一份 AgentSession。本系列后续会用“一份 Conversation Context + 多份 AgentSession”解决共享与隔离问题。

---

## 7. Streaming 为什么也是 Session 设计问题

用户看到的“逐字出现”，来自流式 Event，而不是服务端反复修改同一条字符串。一个典型流可以抽象为：

```text
response.started
item.started
content.delta
content.delta
tool_arguments.delta
tool_arguments.delta
item.completed
response.completed
```

流式工具参数甚至可能分成多个不完整 JSON 片段：

```text
{"app_na
me":"app-a",
"idc":"lf"}
```

因此 Runtime 不能在收到第一个 Delta 时就执行工具。它需要按 `response_id + item_id + content_index` 组装，等到 Item Complete 后解析并校验参数。

主流流式 API 都已经把事件拆成响应级、Content Block 级和 Delta 级生命周期，并为文本、JSON 参数、Reasoning 等定义不同 Delta 类型。[Claude Streaming](https://platform.claude.com/docs/en/build-with-claude/streaming) [OpenAI Streaming](https://developers.openai.com/api/docs/guides/streaming-responses)

AgentSession 对 Streaming 的正确处理通常是：

```text
原始 Delta Event       可选保存，用于诊断或前端重放
组装中的 Buffer        短期状态，进程崩溃后可从事件重建
完成后的规范化 Item   权威状态，必须持久化
```

不要把每个字符 Delta 都当成一条 Message，也不要只保存最后拼好的 UI 文本而丢掉 Tool Call 的原始结构。

---

## 8. 四个最容易在恢复时暴露的问题

### 8.1 保存了 Tool Call，却没有保存 Tool Result 的投递状态

现象：工具已经成功，进程恢复后却重复执行；或者结果存在，但模型永远没有收到。

根因：把“执行成功”和“已回送模型”合并成一个状态。

正确做法：分别记录 `execution.status` 与 `delivery.returned_to_model`。

### 8.2 用 Provider Call ID 代替业务幂等键

现象：同一 Tool Call 因超时重试，外部系统创建两个变更单。

根因：Call ID 只保证模型上下文中的调用与结果相关联，不保证外部 API 的幂等语义。

正确做法：由 Runtime/Tool Contract 生成稳定业务幂等键，并由目标系统或本地 Outbox 去重。

### 8.3 只保存最终文本，丢掉 Provider Item

现象：第一轮回答正常，工具执行后第二轮模型质量突然下降，或 Provider 拒绝续接。

根因：下一轮所需的 Reasoning、签名、Compaction 或其他 Output Item 被 `output_text` 投影丢失。

正确做法：规范化业务可理解字段，同时完整保存并原样透传 Provider 扩展。

### 8.4 恢复时加载了最新版 Prompt 和 Tool Schema

现象：旧 Tool Call 的参数无法通过新 Schema；Agent 对同一历史得出自相矛盾的解释。

根因：Session 只保存 Agent 名称，没有冻结或引用配置版本。

正确做法：把 Agent Version、Instruction Snapshot、Toolset Version 纳入 Session 身份；升级通过显式迁移或新 Session 发生。

---

## 9. Runtime 应如何承载这些共有抽象

具体 Runtime 的名字不重要。拿一个支持 Session/Thread 与 Checkpoint 的 Agent Runtime 举例，它通常会提供：

```text
session/thread id
  + message/item history
  + model client state
  + tool invocation loop
  + checkpoint/state store
```

无论底层使用 Agent Framework、LangGraph 还是自研 Runtime，能够可靠运行的系统都绕不开相同事实：

- 每次模型调用仍以角色、Content Block、Tool Call/Result 为基本语义；
- Tool Result 必须回到正确的 Call ID；
- Checkpoint 必须覆盖尚未完成的工具与恢复位置；
- Provider 私有 Continuation 归对应 Runtime 所有；
- 页面展示历史不能代替 Runtime 执行历史。

企业平台不应把某个 Runtime 的内存对象直接序列化成长期合同。更稳妥的方式是增加一层 Session Adapter：

```mermaid
flowchart LR
    N["Normalized AgentSession"] --> A["Provider / Runtime Adapter"]
    A --> P1["Agent Framework Runtime"]
    A --> P2["LangGraph Runtime"]
    A --> P3["自研 Runtime"]
    N --> O["统一审计、预算、恢复与迁移"]
```

Adapter 负责两件事：

1. 把 Runtime/Provider 原始 Schema 投影为共有 Item、Tool State、Usage 和 Lifecycle；
2. 把不能标准化的 Continuation、Reasoning、Signature、Compaction 作为带版本的 Provider Extension 保存。

这样做不是为了让一份 AgentSession 可以随意切换模型继续推理。Opaque State 通常不能跨 Provider 迁移。它的价值是把**上层平台合同**与**下层 Runtime 私有实现**隔开，并明确哪些部分可移植、哪些部分只能在原 Runtime 内恢复。

---

## 10. AgentSession 的最小设计原则

如果只保留本文最重要的结论，可以归纳为十条：

1. AgentSession 保存的是可继续执行的上下文，不是 UI 聊天记录。
2. Message 必须保留角色、顺序和类型化 Content，不能只存渲染文本。
3. Tool Call、Tool Result 与 Call ID 是不可拆分的因果链。
4. 工具调用意图应在执行副作用前持久化。
5. 工具执行成功与结果已回送模型是两个状态。
6. Run 是一次执行，Session 是跨多个 Run 的私有上下文。
7. Provider Opaque State 要原样保存，但不能冒充可解释的业务数据。
8. Streaming Delta 是传输事件，完成后的 Item 才是权威执行状态。
9. Prompt、Tool Schema 和 Agent 配置必须版本化，才能可靠恢复。
10. Session Schema 也要版本化，并为 Provider Adapter 做兼容性测试。

---

## 11. 结语：AgentSession 是大模型能力演进留下的“地层”

从 `prompt` 到 `messages`，说明模型 API 学会了表达对话与指令层次；从 `text` 到类型化 Content Block，说明上下文已经超越纯文本；从 `function_call` 到带关联 ID 的 Tool Call/Result，说明模型开始参与执行循环；从单条 Message 到异构 Item，说明一次回答变成了多步任务；从 Response 引用到 Reasoning、Background 与 Compaction，说明 Agent 已经进入长时间、可延续、可恢复的运行阶段。

这些变化最终都沉淀进 AgentSession：

```text
文本历史
  -> 角色化消息
  -> 类型化 Item
  -> 工具因果链
  -> Provider Continuation
  -> 可恢复 Run 状态
  -> 长上下文压缩边界
```

因此，判断一个系统是否真正具备 Agent 工程能力，不要只看它能否在页面上流式输出，也不要只看是否接入了某个 Agent Runtime。更关键的问题是：

> 当进程在任意一个 Tool Call 前后崩溃，系统是否知道已经发生了什么、下一步该做什么，并能在不重复副作用、不丢失模型上下文的前提下继续？

能回答这个问题的那份状态，就是 AgentSession。

下一篇将继续沿着这条演进线，讨论 AgentSession 变长之后的第一个生产问题：History、模型 Context、Memory 和 Compaction 到底有什么区别，以及压缩如何做到“不失忆”。

---

## 参考资料

- [OpenAI：Introducing APIs for GPT-3.5 Turbo and Whisper](https://openai.com/index/introducing-chatgpt-and-whisper-apis/)
- [OpenAI：Function calling and other API updates](https://openai.com/index/function-calling-and-other-api-updates/)
- [OpenAI：Introducing Structured Outputs in the API](https://openai.com/index/introducing-structured-outputs-in-the-api/)
- [OpenAI：New tools for building agents](https://openai.com/index/new-tools-for-building-agents/)
- [OpenAI：New tools and features in the Responses API](https://openai.com/index/new-tools-and-features-in-the-responses-api/)
- [OpenAI API：Conversation State](https://developers.openai.com/api/docs/guides/conversation-state)
- [OpenAI API：Function Calling](https://developers.openai.com/api/docs/guides/function-calling)
- [OpenAI API：Compaction](https://developers.openai.com/api/docs/guides/compaction)
- [Claude Platform：Messages API](https://platform.claude.com/docs/en/api/messages/create)
- [Claude Platform：How Tool Use Works](https://platform.claude.com/docs/en/agents-and-tools/tool-use/how-tool-use-works)
- [Claude Platform：Streaming Messages](https://platform.claude.com/docs/en/build-with-claude/streaming)
- [Claude Platform：Extended Thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking)
