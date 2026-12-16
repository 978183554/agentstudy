---
title: "AI Native Agent 工程化实战——（8）：Branch Context——多个 Agent 同时完成时，谁能写回 Conversation"
status: Draft
date: 2026-08-15
audience:
  - Agent 工程师
  - AI 平台研发
  - 架构师
  - 后端研发
  - 分布式系统研发
description: "从两个 Agent 都执行成功、最终 Conversation 却被写错的并发事故出发，解释 Branch Context、Read Set、AgentResult、领域 Reducer 与 Merge Executor 如何让多个 Agent 基于同一对话并行工作，并把结果安全地提交回一条连续历史。"
---

# AI Native Agent 工程化实战——（8）：Branch Context——多个 Agent 同时完成时，谁能写回 Conversation

> **关于本系列**
>
> 《AI Native Agent 工程化实战》是一组从实际问题出发的技术分享。系列不急于给出总体架构，而是先从模型 API、AgentSession 和单 Agent Harness 等基础机制讲起，再逐步讨论长上下文、异步工具、可恢复运行、多 Agent 动态编排、Context 传递、前端呈现、人机协作与 Session 分层。贯穿系列的是一个简单场景：用户始终停留在一个 Chat 页面和一条连续历史记录中，不同专业 Agent 在后台接力或并行工作；我们借这个场景观察各层机制为什么出现，以及不同 Runtime 可以如何协作。
>
> 本文是系列第八篇。上一篇把 Context Projection 定义为面向一次 Assignment 编译的安全上下文；本文继续处理它带来的并发问题：两个 Agent 都基于 Conversation v18 开始工作，完成时对话已经到 v19，它们的结果怎样写回，才不会覆盖用户的新决定或彼此的结论？

还是 app-a 的发布场景。用户要在今晚发布 app-a，Ledger 判断当前方案同时缺少容量结论和监控闭环，于是动态创建两个 Assignment：

```text
Capacity Assignment：评估 lf01、lf02 两个机房的容量与最大灰度比例
Alarm Assignment：检查同一发布范围的核心告警、回滚阈值和通知链路
```

两个 Agent 都从 Conversation v18 读取目标、变更报告、峰值 QPS 和发布范围，并在各自 Runtime 的私有 AgentSession 中并发调查。此时用户在原 Chat 中补充：

> 今晚先只发 lf01，lf02 不发。

Conversation 进入 v19。几分钟后，Capacity Agent 和 Alarm Agent 先后完成。如果平台让它们把各自看到的“完整 Conversation 快照”直接保存，最后一次写入可能把范围重新改回 `lf01 + lf02`；如果平台只做数据库层的乐观锁，虽然能发现版本变化，却仍然不知道 lf01 的结论能不能保留、lf02 的结论为什么应该丢弃。

这是一个很典型的 Agent 并发事故：

```text
两个 AgentRun 都成功
所有 Tool Call 都成功
所有数据库写入也都成功
但最后的 Conversation 是错的
```

问题不在模型是否聪明，也不在并发框架能否 fan-out/fan-in，而在于平台混淆了两件事：**并发产生候选结果**和**修改共享事实源**。

本文的核心结论是：

> **Agent 可以并发推理，Conversation 必须串行提交。并发 Agent 产生的是候选结果，不是多份可以相互覆盖的最终真相。**

---

## 1. 同一个 Context，不等于同一个可变 Session

第六篇已经把一条用户对话拆成一份共享 Conversation Context 和多份 Runtime 私有 AgentSession。进入并发场景后，这个边界更加重要。

Capacity Agent 和 Alarm Agent 可以共享：

- 用户目标、当前发布范围和已确认决定；
- 代码变更、调用拓扑、流量预测等受控 Artifact；
- Conversation v18 时已经确认的 Fact；
- 当前 Coordination Ledger 中分配给它们的目标与验收条件。

它们不能共享一个可变 AgentSession。Capacity Agent 的 Developer Message、Provider continuation、工具调用配对、重试位置和中间草稿，只对 Capacity Runtime 有意义；Alarm Agent 也有自己的模型历史和执行状态。把两者写入一个消息数组，会出现 Tool Call/Tool Result 交叉、Role 语义污染、Compaction 相互影响和故障恢复位置不确定等问题。

更不能让两个 Agent 直接修改同一个可变 Conversation 对象：

```json
{
  "conversationId": "conv-app-a-20260815",
  "version": 18,
  "scope": ["lf01", "lf02"],
  "facts": [],
  "releasePlan": {}
}
```

如果两边都读取 v18，然后分别保存修改后的完整对象，就会发生经典的丢失更新：

```text
Capacity 保存：scope=[lf01,lf02] + capacityFacts
Alarm 保存：   scope=[lf01,lf02] + alarmFacts
用户的 v19：  scope=[lf01]

最后写入者不只覆盖另一个 Agent，还可能覆盖用户。
```

因此，“使用相同 Context”的准确含义应该是：多个 Agent 可以从同一个**不可变的 Conversation Version**编译出不同 Projection，在相互隔离的 AgentSession 中运行；完成后只提交结构化结果，由共享会话的唯一提交入口决定怎样合并。

```mermaid
flowchart LR
    C18["Conversation v18<br/>共享、不可变基线"]
    BC["Capacity Branch<br/>只读 Projection"]
    BA["Alarm Branch<br/>只读 Projection"]
    SC["Capacity AgentSession<br/>Runtime 私有"]
    SA["Alarm AgentSession<br/>Runtime 私有"]
    RC["Capacity AgentResult<br/>候选结果"]
    RA["Alarm AgentResult<br/>候选结果"]
    M["Merge Executor<br/>校验、判冲突、提交"]
    C21["Conversation v21<br/>新的共享事实"]

    C18 --> BC --> SC --> RC --> M
    C18 --> BA --> SA --> RA --> M
    M --> C21
```

这里的“串行提交”是每个 Conversation 的逻辑要求，不是让整个平台只能用一台机器，也不是让所有 Agent 排队执行。不同 Conversation 可以完全并行；同一 Conversation 的多个分析也可以并行，只有把结果提升为共享事实的那一刻需要确定唯一顺序。

---

## 2. Branch Context：记录一次并发工作的基线，而不是复制一个数据库

为了判断一个晚到结果是否仍然有效，平台至少要知道它“基于什么做出来”。只在 AgentResult 中放一个 `conversationId` 不够，因为同一 Conversation 会不断变化；只放 `conversationVersion` 也不够，因为平台还不知道这个 Agent 实际依赖了 v18 中的哪些内容。

本文把一次 Assignment 的只读工作基线称为 **Branch Context**：

```json
{
  "branchId": "branch-capacity-01",
  "conversationId": "conv-app-a-20260815",
  "coordinationRunId": "coord-run-37",
  "assignmentId": "asg-capacity-81",
  "baseConversationVersion": 18,
  "baseLedgerVersion": 7,
  "projectionId": "proj-capacity-v18-p4",
  "target": {
    "agentCapability": "capacity-assessment",
    "runtimeBindingId": "binding-capacity-prod-v3"
  },
  "readSet": [
    {
      "kind": "decision",
      "id": "decision-release-scope",
      "version": 3,
      "critical": true
    },
    {
      "kind": "fact",
      "id": "fact-peak-qps-lf01",
      "version": 5,
      "critical": true
    },
    {
      "kind": "artifact",
      "id": "artifact-code-impact-42",
      "version": 2,
      "sections": ["traffic-impact", "dependency-change"],
      "critical": false
    }
  ],
  "declaredWriteIntents": [
    {
      "domain": "capacity_fact",
      "subjects": ["app-a/lf01", "app-a/lf02"]
    },
    {
      "domain": "release_constraint_proposal",
      "subjects": ["app-a/release-plan"]
    }
  ],
  "createdAt": "2026-08-15T19:00:02.184+08:00",
  "status": "ACTIVE"
}
```

Branch Context 不是 Git Branch 的完整拷贝，也不是给每个 Agent 建一套 Conversation 数据库。它更像一个带身份的工作凭证：

```text
从哪个 Conversation Version 出发
为哪个 Assignment 工作
看过哪些带版本的事实、决定和 Artifact
允许对哪些领域提出何种写入候选
使用哪份 Projection 与 Runtime Binding
```

这几个字段分别解决不同问题。

`baseConversationVersion` 用来定位工作起点，平台可以查询从 v18 到当前 Head 发生了什么。`projectionId` 让结果可追溯到上一篇定义的 Context Bundle，便于审计“Agent 当时到底看见了什么”。`readSet` 用来判断输入是否已经失效。`declaredWriteIntents` 用来缩小冲突检测和权限校验范围。

Read Set 不能完全相信模型自报。它应该主要来自两个可验证来源：

1. Context Compiler 在生成 Projection 时记录实际放入的 Decision、Fact 和 Artifact 版本；
2. Agent 运行时通过受控 Artifact API 继续读取内容时，由服务端把访问记录追加到 Branch 的 Read Set。

Write Intent 同样不应由模型任意扩张。它首先来自 Assignment 和 Agent Capability Policy；模型返回的候选结果只能落在这个授权范围内。Capacity Agent 可以提出容量 Fact 和灰度约束 Proposal，但不能顺手把“发布已审批”写成用户 Decision。

Branch Context 也不是长期记忆。Agent 自己的重试、模型输出和 Tool Call 仍保存在 AgentSession；Branch 只保存跨 Runtime 合并所需的最小并发元数据。即使 Capacity Runtime 与 Alarm Runtime 使用不同产品，这个边界也不变。

---

## 3. `baseVersion != headVersion` 不代表整份结果都过期

Capacity Agent 基于 v18 工作，返回时 Head 已经是 v19。一个过于保守的系统会把整份结果拒绝并让 Agent 重跑；一个过于乐观的系统会直接接受。两种做法都会出问题。

假设 v19 只是用户给 Chat 消息补了一个错别字，且这个消息没有进入 Capacity Agent 的 Read Set，那么容量结论没有必要重跑。相反，如果 v19 把峰值 QPS 从 16,800 修正为 22,000，即使 Agent 只准备写一个新 Fact，它的计算基础也已经失效。

因此版本冲突至少要分两层判断：

```text
第一层：Head 是否前进？
第二层：从 Base 到 Head 的变化，是否触及该结果的 Read Set、Write Intent 或业务不变量？
```

可以把这个过程理解成数据库 MVCC 与领域规则的组合，但不能只依赖数据库冲突：

```text
changes = conversation.events(baseVersion + 1 ... headVersion)
invalidatedReads = intersect(changes.writeKeys, branch.readSet)
overlappingWrites = intersect(changes.writeKeys, branch.writeIntents)
```

这里的 `intersect` 不是字符串相等。一个容量 Fact 的有效范围至少可能由以下维度共同确定：

```text
subject      app-a
scope        lf01 / lf02 / all-idc
timeWindow   2026-08-15 22:00 ~ 23:00
metric       peak-qps / cpu / memory
unit         request/s / percent / core
evidence     哪一版监控、压测或预测
authority    谁有权确认或替代它
```

v19 把发布范围从 `lf01 + lf02` 改为 `lf01`，并不意味着 Capacity Result 中 lf01 的调查也失效。它意味着：

- lf01 的事实候选仍在当前目标范围内，可以继续校验；
- lf02 的事实可能仍然客观正确，但不应该进入本次发布方案；
- 基于两机房共同发布计算出的全局灰度 Proposal 需要重新评估；
- Ledger 中“完成 lf02 容量评估”的 Gap 应标记为目标已撤销，而不是伪装成已经解决。

这正是 Branch Context 需要记录到对象、范围和证据级别的原因。只有一个粗粒度版本号，平台只能在“全收”和“全丢”之间选择；有 Read Set 和结构化结果后，才能做部分接受。

---

## 4. AgentResult：返回候选项，不返回修改后的 Conversation 快照

并发 Agent 的输出合同直接决定平台能否安全合并。下面这种返回方式最危险：

```json
{
  "conversation": {
    "version": 18,
    "scope": ["lf01", "lf02"],
    "releasePlan": {
      "grayRatio": "20%"
    }
  }
}
```

它既携带了陈旧字段，又把事实、建议和最终决定混在一起。Merge Executor 无法知道 Agent 实际想改什么，更无法只接受其中一部分。

更合适的 AgentResult 是一组具有独立身份、来源、范围和证据的候选项：

```json
{
  "agentResultId": "result-capacity-81-01",
  "assignmentId": "asg-capacity-81",
  "branchId": "branch-capacity-01",
  "basedOnConversationVersion": 18,
  "basedOnProjectionId": "proj-capacity-v18-p4",
  "producedBy": {
    "agentId": "capacity-agent",
    "agentVersion": "3.6.1",
    "runtimeBindingId": "binding-capacity-prod-v3"
  },
  "factCandidates": [
    {
      "candidateId": "candidate-cap-lf01",
      "subject": "app-a/lf01",
      "predicate": "safe_gray_ratio",
      "value": 20,
      "unit": "percent",
      "validFor": {
        "from": "2026-08-15T22:00:00+08:00",
        "to": "2026-08-15T23:00:00+08:00"
      },
      "evidenceRefs": ["artifact-capacity-report-901#lf01"]
    },
    {
      "candidateId": "candidate-cap-lf02",
      "subject": "app-a/lf02",
      "predicate": "safe_gray_ratio",
      "value": 10,
      "unit": "percent",
      "validFor": {
        "from": "2026-08-15T22:00:00+08:00",
        "to": "2026-08-15T23:00:00+08:00"
      },
      "evidenceRefs": ["artifact-capacity-report-901#lf02"]
    }
  ],
  "artifactManifests": [
    {
      "artifactId": "artifact-capacity-report-901",
      "mediaType": "application/vnd.company.capacity-report+json",
      "checksum": "sha256:83c1...9af0",
      "storageRef": "artifact://tenant-a/capacity/901"
    }
  ],
  "proposals": [
    {
      "proposalId": "proposal-max-gray-20",
      "kind": "release_constraint",
      "subject": "app-a/release-plan",
      "operation": "set_maximum",
      "field": "grayRatio",
      "value": 20,
      "unit": "percent",
      "derivedFrom": ["candidate-cap-lf01", "candidate-cap-lf02"]
    }
  ],
  "publicMessageCandidate": {
    "summary": "容量评估完成：lf01 建议最大灰度 20%，lf02 建议最大灰度 10%。"
  },
  "completedAt": "2026-08-15T19:04:31.090+08:00"
}
```

这里刻意区分了四类返回值：

- **Fact Candidate** 是带证据的事实候选，经过校验后才可能成为 Conversation Fact；
- **Artifact Manifest** 描述不可变的详细产物，正文不必复制进 Conversation；
- **Proposal** 是下一步动作或约束建议，不等于用户决定；
- **Public Message Candidate** 只是面向用户的表达素材，不能在合并前直接进入 Chat。

为什么公共消息也只是候选？因为 Agent 写完时，它眼中的世界可能已经变化。若平台先向用户流式输出“lf02 容量满足发布”，随后 Merge Executor 才发现用户已经取消 lf02，Chat 就会出现一条与当前目标矛盾的公开结论。正确顺序是先合并业务语义，再根据最终接受的项目生成或裁剪公开消息。

细粒度候选还有一个直接收益：平台可以接受 lf01、拒绝 lf02，而不需要重新运行整份容量调查。Agent 的详细 Artifact 仍可保留用于审计，只是其中某些内容不会提升为当前 Conversation 的有效事实。

---

## 5. 合并动作不是状态清单，而是由失败场景逼出来的

Merge Executor 不能只有一个 `success=true/false`。不同的上下文变化需要不同处理，而且每一种处理都对应用户可观察的差异。

### 5.1 Head 没变，候选项也不冲突：接受

Capacity Agent 基于 v18 返回，当前仍是 v18；Fact 的证据、权限和 Schema 都合法，也没有其他结果写入同一业务范围。平台可以接受候选项，生成新的 Conversation Events，并把 Head 推进到 v19。

这不是把 AgentResult 原样塞进消息历史，而是把它转换为平台拥有的领域对象。原始结果与最终 Fact 之间保留来源关系。

### 5.2 Head 前进，但变化与 Read Set 无关：重新挂靠后接受

Capacity Agent 运行期间，用户给发布标题改了一个错别字。Head 从 v18 变为 v19，但任何关键容量输入都没变。平台不必再次调用模型，只需把结果在当前 Head 上重新校验并提交。

这里的 Rebase 不是重写 AgentSession，也不是让模型“假装看过 v19”。它只表示 Merge Executor 证明了 v18 到 v19 的变化没有使候选项失效，并把提交基线切换到当前版本。

### 5.3 结果的一部分仍有效：部分接受

用户在 v19 取消 lf02。Capacity Result 中 lf01 的 Fact 仍然有效，lf02 不再属于当前发布目标；由两个机房共同推导的全局 Proposal 也不能照搬。

平台可以：

```text
接受 candidate-cap-lf01
将 candidate-cap-lf02 标记为 SUPERSEDED_BY_SCOPE_CHANGE
拒绝 proposal-max-gray-20，要求基于 lf01 重新推导
保存完整 Artifact 作为审计证据
```

“部分接受”让系统既不牺牲已经完成的有效工作，也不把过期内容混入当前结论。

### 5.4 关键输入已经变化：拒绝陈旧结果并重新指派

如果 v19 把 lf01 峰值 QPS 从 16,800 修正为 22,000，Capacity Agent 的关键 Read Set 被击中。即使输出字段与新事件写在不同 JSON Path，结论也已经没有意义。

Merge Executor 应把相关候选项标记为 `STALE_INPUT`，并向 Ledger 产生一个明确的 Follow-up：基于新 QPS 创建增量 Assignment，或让原 Runtime 恢复自己的 AgentSession 后重新计算。不能简单用旧结果覆盖，也不应由数据库重试循环偷偷再次调用模型。

### 5.5 两个结果同时成立，却无法共同满足：进入领域冲突

Capacity Agent 提出“灰度比例不超过 20%”，Database Agent 根据连接池水位提出“不超过 10%”。它们写的是不同候选对象，没有 JSON 字段覆盖，但共同约束同一发布方案。

如果规则是“所有安全上限取最小值”，系统可以确定性地合并为 10%，并记录两个约束来源。如果一个结果要求“22:00 前完成全量”，另一个要求“22:30 后才能执行数据库变更”，则可能不存在自动满足的计划，Ledger 需要重新规划。

冲突不是“两个 Agent 说了不同的话”这么简单，而是两组有证据的约束在同一 subject、scope 和 time window 下不能共同成立。

### 5.6 两个方案都合法，差异属于业务取舍：请求人工决定

例如一个方案主张先扩容再发布，成本增加但风险更低；另一个方案主张保持容量、把灰度时间拉长，成本较低但发布时间延后。平台可以校验两者都可行，却没有权力替业务负责人决定成本与时间偏好。

此时 `NEED_HUMAN` 不是异常，而是正确结果。前端仍在原 Chat 中展示一张基于当前 Conversation Version 的选择卡；用户确认后形成新的 Decision Event，再由 Ledger 继续调度。

一份 Merge Decision 可以这样保存：

```json
{
  "mergeDecisionId": "merge-capacity-81-01",
  "conversationId": "conv-app-a-20260815",
  "agentResultId": "result-capacity-81-01",
  "baseConversationVersion": 18,
  "evaluatedHeadVersion": 19,
  "action": "ACCEPT_PARTIAL",
  "acceptedItems": [
    {
      "candidateId": "candidate-cap-lf01",
      "targetKind": "fact",
      "reason": "READ_SET_STILL_VALID"
    },
    {
      "artifactId": "artifact-capacity-report-901",
      "targetKind": "artifact",
      "reason": "IMMUTABLE_EVIDENCE"
    }
  ],
  "rejectedItems": [
    {
      "candidateId": "candidate-cap-lf02",
      "reason": "OUT_OF_CURRENT_SCOPE",
      "causedByEventId": "evt-user-scope-lf01-only"
    },
    {
      "proposalId": "proposal-max-gray-20",
      "reason": "DERIVATION_CONTAINS_SUPERSEDED_INPUT"
    }
  ],
  "conflicts": [],
  "followUps": [
    {
      "kind": "RECOMPUTE_PROPOSAL",
      "subject": "app-a/lf01",
      "reuseAcceptedFacts": ["candidate-cap-lf01"]
    }
  ],
  "policyVersion": "merge-policy-12",
  "decidedAt": "2026-08-15T19:04:31.128+08:00"
}
```

重要的不是记住 `ACCEPT`、`REBASE`、`ACCEPT_PARTIAL`、`REJECT_STALE`、`CONFLICT` 和 `NEED_HUMAN` 这些名字，而是每个动作都必须回答三个问题：哪些候选项仍然有效，为什么；哪些被拒绝或替代，依据哪次变化；下一步是继续、重算、重新规划还是等待用户。

---

## 6. CAS、JSON Patch 和通用合并算法为什么都不够

讨论并发写入时，最容易得到三个看似现成的答案：数据库 Compare-And-Set、JSON Patch 冲突检测、CRDT。它们都很有价值，但都不能单独决定 Agent 结果是否可以成为 Conversation 事实。

### 6.1 CAS 只告诉我们 Head 变了

提交时执行：

```sql
UPDATE conversation_head
SET version = 20
WHERE conversation_id = 'conv-app-a-20260815'
  AND version = 19;
```

受影响行数为 0，说明有人抢先提交。CAS 可以避免物理层的丢失更新，却不能回答新提交是否与当前结果相关。正确处理不是立即重跑模型，也不是机械地多试几次，而是重新读取 Head、再次计算 Merge Decision，然后尝试提交。

### 6.2 JSON Path 不同，业务上仍可能冲突

Capacity Agent 写：

```text
/constraints/capacity/maxGrayRatio = 20%
```

Database Agent 写：

```text
/constraints/database/maxGrayRatio = 10%
```

JSON Patch 认为它们没有路径冲突，但最终发布计划只有一个灰度比例。反过来，两个 Agent 都写 `/facts/peakQps`，如果一个作用于 lf01、另一个作用于 lf02，它们可能并不冲突。

因此冲突键不能只是 JSON Path，而应进入领域语义：对象、范围、时间、单位、证据、权限和不变量。

### 6.3 CRDT 适合可交换数据，不适合替平台做业务决定

Append-only Activity、去重后的 Tag 集合、按唯一 ID 收集的 Artifact Manifest，比较适合并集或可交换 Reducer。即使结果到达顺序不同，最终集合也相同。

但下面这些内容不能靠“最后写入者获胜”或集合并集解决：

- 用户先批准、后撤销的一项发布决定；
- 两个来源对同一 QPS 的矛盾测量；
- 一个过期审批和一个当前审批；
- 两个不能同时满足的发布时间约束；
- 只有特定角色才能完成的风险豁免。

CRDT 可以成为底层实现工具，不能替代证据等级、授权、时效和业务不变量。

所以，一个完整方案需要两层能力：

```text
存储并发控制：CAS、事务、唯一键、幂等键
领域语义合并：Read Set 失效、Reducer、权限、证据、冲突与人工决策
```

只有第一层，系统只能知道“有人改过”；只有第二层，没有原子提交，又会在故障中制造半状态。

---

## 7. Reducer 应该按领域对象设计，而不是给整个 State 一个 `merge()`

不同类型的数据具有不同的所有权和合并规律。试图为整个 Conversation 写一个通用深度合并函数，最终通常会退化成“数组拼接、标量后写覆盖”。更可靠的做法是让每类公共对象拥有自己的 Reducer。

| 对象 | 合并原则 | 不应该做的事 |
|---|---|---|
| Fact | 保留版本、范围、证据和来源；必要时并存冲突候选，再解析当前有效视图 | 用最后到达时间覆盖更高可信证据 |
| Decision | 只有授权主体能创建或撤销；后续 Decision 通过明确关系替代旧版本 | 把 Agent Proposal 当成用户批准 |
| Artifact | 内容不可变，以 Artifact ID、Checksum 和 Grant 去重；更新生成新版本 | 多个 Agent 同时修改同一大 JSON Blob |
| Proposal | 进入待评估队列，由 Policy、Ledger 或用户决定接受、拒绝、替代 | 直接修改最终业务状态 |
| Activity | 以 Assignment/Run/Event ID 追加并去重 | 让重试产生两条“任务已完成” |
| Approval | 校验审批人、作用域、有效期和目标版本 | 信任自然语言中的“已经同意” |
| Public Message | 基于已接受对象生成显示事件 | 每个并发 Agent 完成时都直接写 Chat |
| Runtime State | 由对应 Runtime 独占，通过不透明引用关联 | 合并 Developer Message、Tool Call 和 Provider State |

以 Fact 为例，两个监控源对 lf01 峰值 QPS 分别给出 16,800 和 17,050，平台不一定要立即覆盖其中一个。它可以保留两份带时间窗口和采样口径的候选，再由 Fact Reducer 判断它们是测量误差、不同口径还是实质冲突。Conversation 对外展示的“当前有效 QPS”是一个解析视图，不是抹掉来源后的裸数字。

Decision 的规则则完全不同。用户在 v19 明确取消 lf02 后，任何 Agent 都不能靠一个较晚完成的 Proposal 把 lf02 加回来。只有具备相应权限的用户行为或业务系统事件，才能产生新的 Decision；旧 Decision 也不删除，而是通过 `supersedes`、`revokes` 保留演进关系。

Artifact 解决的是大结果与审计问题。Capacity Agent 即使有一部分结果过期，完整报告仍可作为不可变证据保存。Merge Executor 只是决定哪些 Section 可以成为当前方案的依据，而不是为了部分拒绝去篡改原报告。

Reducer 还应该输出理由，而不仅是新 State：

```json
{
  "candidateId": "candidate-cap-lf02",
  "outcome": "SUPERSEDED",
  "reasonCode": "OUT_OF_CURRENT_SCOPE",
  "evidence": [
    "evt-user-scope-lf01-only",
    "decision-release-scope@v4"
  ]
}
```

这让平台能向用户解释“为什么没有采用”，也让后续 Agent 不会把被拒绝的旧结论从摘要或 Artifact 中重新带回来。

---

## 8. Merge Executor：先收结果，再原子地提升为共享事实

AgentResult 到达后，不应该由 Agent Runtime 直接写 Conversation。一个更清晰的提交链路是：

```mermaid
flowchart TD
    R["AgentResult 到达"]
    I["Result Inbox<br/>按 agentResultId 幂等落库"]
    V["合同校验<br/>Assignment、身份、Schema、证据、权限"]
    H["读取当前 Conversation Head"]
    D["计算 Base 到 Head 的变化"]
    X["Read Set 失效与领域冲突检测"]
    U["逐项执行 Domain Reducer"]
    MD["生成 Merge Decision"]
    T["原子提交<br/>Events + Head CAS + Result 消费 + Ledger + Outbox"]
    O["发布 Conversation Events<br/>刷新原 Chat"]
    C{"CAS 成功？"}

    R --> I --> V --> H --> D --> X --> U --> MD --> T --> C
    C -- "是" --> O
    C -- "否：Head 又前进" --> H
```

整个过程可以拆成九步：

1. **Inbox 先落原始结果。** 以 `agentResultId` 去重，保证 Runtime 重试交付不会重复合并；
2. **验证结果身份。** Assignment 是否存在、是否仍属于该 Conversation、Agent 是否有对应 Capability；
3. **验证结构与证据。** 候选类型、单位、Scope、Artifact Checksum 和 Evidence Ref 是否合法；
4. **读取当前 Head。** 不能继续使用 Result 中携带的旧快照；
5. **计算版本差异。** 找到 Base 之后的 Decision、Fact、Artifact Grant 和 Ledger 变化；
6. **执行失效与冲突检测。** 判断哪些 Read Set 被修改、哪些 Write Intent 重叠、哪些不变量被触发；
7. **逐项运行 Reducer。** 形成接受、部分接受、拒绝、冲突和 Follow-up；
8. **原子提交。** 追加 Conversation Events、CAS 推进 Head、标记 Result 已消费、更新 Assignment/Ledger，并写 Outbox；
9. **发布可见事件。** 事务提交后再通过 Outbox 投递给 Frontend Session 或后续 Agent。

第八步必须形成一个清晰的本地原子边界。否则可能出现：Conversation Fact 已写入但 Result 仍显示未消费，重试后重复提交；或者 Head 已推进但 Frontend Event 未发布，用户刷新后永远看不到结论。Outbox 允许后者在进程重启后继续投递。

如果 CAS 失败，说明在计算 Merge Decision 到提交之间又有新事件进入。Merge Executor 应读取新 Head 并重新计算；只要 AgentResult 是不可变输入、Reducer 是确定性的，这个过程可以安全重试。**CAS 重试的是合并，不是模型推理。**

所谓“每个 Conversation 逻辑单写者”可以有多种实现：

- 按 `hash(conversationId)` 把命令路由到同一消息分区；
- 多个 Merge Worker 并行消费，但使用 Conversation Head CAS；
- 对活跃 Conversation 使用短时 Actor/Lease，故障后由新 Worker 接管。

本文不限定数据库和队列选型。需要保证的是同一个 Conversation 的提交结果具有确定顺序，而不同 Conversation 仍能水平扩展。

---

## 9. 共享 Context 的合并安全，不等于外部副作用也安全

前面的设计解决的是 Conversation 写回。如果并发 Agent 还能直接修改线上系统，仅靠 Merge Executor 仍会太晚。

例如 Capacity Agent 和 Release Agent 同时调用扩容接口：一个把实例数改为 24，一个按旧基线改为 20。即使 Conversation 最终只接受一个方案，真实集群已经发生两次副作用。

因此并发阶段应按工具风险分层：

| 工具行为 | 并发策略 |
|---|---|
| 查询监控、代码、拓扑 | 可并发，记录证据版本和查询窗口 |
| 生成报告、草案、检查清单 | 可并发，使用不可变 Artifact 与幂等键 |
| 修改同一草稿型资源 | 使用资源版本、Reservation 或单独 Reducer |
| 扩容、发布、改配置、创建告警 | 并发分析阶段只产生 Effect Proposal |
| 不可逆或高风险操作 | 合并、授权和必要的人审后，由唯一 Effect Executor 执行 |

Effect Proposal 至少应包含目标资源、期望前置版本、动作、参数、幂等键、风险等级和所需审批。Merge Executor 接受 Proposal 不等于动作已经执行；真正的 Effect Executor 还要再次校验资源版本和权限。

这条边界也解释了为什么 Agent Result 应该优先表达 Proposal：Agent 有权提出“建议扩容 8 个实例”，不代表它天然有权在并发调查过程中直接扩容。把推理与副作用提交分开，才能在 Context 冲突被发现之前避免真实世界被多次修改。

---

## 10. app-a：两个并发 Agent 怎样在同一个 Chat 中完成合并

把完整过程串起来，用户始终只看到一条历史，但后端发生了多次版本演进。

### 10.1 v18：Ledger 动态决定并发调查

Release Agent 已完成变更分析。Ledger 根据当前 Gap 判断容量和告警互不依赖，可以并发，于是创建两个 Assignment 和两个 Branch Context：

```text
branch-capacity-01  base=v18  scope=lf01,lf02
branch-alarm-01     base=v18  scope=lf01,lf02
```

两个 Runtime 分别接收自己的 Context Projection。它们不共享 AgentSession，也不互相等待。

前端可以显示一条非业务事实的 Activity：

```text
正在并行检查：容量水位、告警覆盖
```

这只是当前工作状态，不会创建两个 Chat，也不会把两个专业 Agent 变成两条历史记录。

### 10.2 v19：用户改变发布范围

用户在原 Chat 输入“今晚先只发 lf01”。Backend Conversation 首先写入一条用户消息和一条结构化 Decision：

```json
{
  "eventId": "evt-user-scope-lf01-only",
  "conversationId": "conv-app-a-20260815",
  "version": 19,
  "type": "DECISION_RECORDED",
  "decision": {
    "decisionId": "decision-release-scope",
    "decisionVersion": 4,
    "scope": ["lf01"],
    "supersedes": "decision-release-scope@3",
    "decidedBy": "user-318"
  }
}
```

平台不必立即杀掉两个 Agent。它可以发送目标变化通知，但仍允许只读调查完成；最终能否采用由 Merge Executor 判断。对于昂贵且明确完全失效的分支，也可以由 Ledger 主动取消，取消与结果晚到的处理仍需幂等。

### 10.3 v20：Capacity Result 部分接受

Capacity Agent 返回 lf01、lf02 两项 Fact 和一个全局灰度 Proposal。Merge Executor发现发布范围 Decision 从 v3 变为 v4：

```text
lf01 Fact      -> ACCEPT
lf02 Fact      -> SUPERSEDED_BY_SCOPE_CHANGE
完整 Artifact -> ACCEPT，作为不可变调查证据
全局 Proposal -> REJECT，派生输入包含已撤销范围
```

原子提交把 Head 推进到 v20，并向 Ledger 发出“仅基于 lf01 重新生成灰度约束”的 Follow-up。面向用户的消息由已接受项目生成：

> lf01 容量评估已完成：当前容量可以支持本次灰度；lf02 已按你刚才的决定从发布范围移除。

用户不会看到一条先说“lf02 评估通过”、下一条又撤回的噪声历史。

### 10.4 v21：Alarm Result 也只合并当前范围

Alarm Agent稍后返回。它的 lf01 告警检查仍有效，lf02 检查不再进入本次发布方案。Merge Executor接受 lf01 的告警 Fact 和缺口 Proposal，保存完整审计 Artifact，把 Head 推进 v21。

Ledger 的状态也要区分：

```text
lf01 容量 Gap：SOLVED
lf01 告警 Gap：SOLVED / 仍有待补项
lf02 容量 Gap：TARGET_REMOVED
lf02 告警 Gap：TARGET_REMOVED
```

`TARGET_REMOVED` 很重要。它说明目标发生了变化，而不是让评估指标误以为所有原始任务都被 Agent 成功解决。

### 10.5 Release Agent 基于 v18 到 v21 的增量继续

Release Agent 再次接管时，不需要接收 Capacity 和 Alarm 的完整私有历史。平台给它生成新的 Context Projection，包含：

- 用户在 v19 形成的当前发布范围；
- v20 接受的 lf01 容量 Fact 与 Artifact 引用；
- v21 接受的 lf01 告警 Fact 与待办；
- 被拒绝或替代项目的简要 Tombstone，防止旧结论复活；
- Ledger 当前仍未满足的验收条件。

最终方案继续出现在原 Chat。对用户来说，这是一次连续协作；对后端来说，它是多个隔离 AgentSession 围绕同一 Conversation 的并发分支与顺序提交。

---

## 11. 迟到、重复和崩溃：结果合并也必须可恢复

并发合并不只处理语义冲突，还要处理分布式系统中一定会发生的交付异常。

### 11.1 同一 AgentResult 被投递两次

Runtime 没收到确认，可能重试发送相同结果。Result Inbox 应以稳定的 `agentResultId` 做唯一约束。第一次已经消费后，第二次返回同一个 Merge Decision 引用，不能再生成 Fact 和用户消息。

如果 Runtime 重试运行产生了两个不同 `agentResultId`，还需要 `assignmentId + resultRevision` 或 Completion Lease 约束哪个结果有资格成为当前候选，避免同一 Assignment 的两个推理分支同时提交。

### 11.2 Assignment 已取消，结果仍然晚到

Worker 可能在取消信号到达前完成。平台不应删除结果，也不应默认接受。它可以保存为 `LATE_RESULT` Artifact，Merge Decision 标记 `SUPERSEDED_BY_CANCELLATION`；若策略允许复用其中未失效的只读事实，则仍需按当前 Head 重新校验，而不是恢复已取消 Assignment 的所有权。

### 11.3 Merge Decision 已算出，提交前进程崩溃

AgentResult 已经在 Inbox 中，新的 Worker 可以重新读取当前 Head 并计算决定。不要依赖只存在内存中的“已经判过”。如果 Merge Policy 版本变化，应明确使用 Result 首次进入 Inbox 时锁定的版本，或记录重新评估原因，避免恢复行为静默漂移。

### 11.4 Conversation 已提交，Outbox 尚未发布

事务内保存 Conversation Events 和 Outbox。进程恢复后继续投递。Frontend Session 以稳定 Event ID 去重，页面刷新或 SSE 重连不会产生第二条气泡。

### 11.5 CAS 冲突发生在重复恢复期间

两个 Merge Worker 可能同时接管同一个待处理 Result。它们即使算出相同决定，也只有一个能推进 Head；另一个读取最新状态后应识别 Result 已消费并结束。不能因为 CAS 失败就把候选项重新发送给 Agent。

由此可以得到四个恢复不变量：

```text
AgentResult 是不可变输入
Merge Decision 可以从输入和当前 Head 重算
Conversation 提交按 agentResultId 幂等
对外发布发生在提交之后，并由 Outbox 恢复
```

被拒绝、过期或部分接受的项目也不能直接丢弃。它们至少保留 Result、Decision、Reason Code 和 Evidence，这既服务于审计，也服务于后续评估：是 Agent 使用了陈旧 Context，还是用户确实在中途改变了目标？

---

## 12. 公开项目已经形成哪些共性，哪些仍需要应用平台补齐

业界公开框架已经普遍遇到“并行节点不能任意覆盖共享 State”这个问题，只是它们解决的层次和本文不完全相同。

[LangGraph 的并发更新错误说明](https://docs.langchain.com/oss/python/langgraph/errors/INVALID_CONCURRENT_GRAPH_UPDATE)明确指出：多个并行节点写同一个 State Key，如果该 Key 没有 Reducer，框架无法决定如何合并，会报并发更新错误。[Graph API 文档](https://docs.langchain.com/oss/python/langgraph/graph-api)也把默认覆盖与显式 Reducer 区分开，并说明同一 Superstep 的并行更新需要按 Key 定义归约逻辑。

这验证了两个基础原则：并行执行不等于可以并行覆盖共享状态；合并规则必须由应用显式提供。但 `operator.add` 一类通用 Reducer 只能处理列表等技术数据结构，不会自动知道“用户撤销 lf02 后，容量结果应该部分接受”。企业 Conversation 仍需要本文所说的领域 Reducer、权限与证据规则。

[Microsoft Agent Framework 的 Workflow 概览](https://learn.microsoft.com/en-us/agent-framework/workflows/)把工作流描述为 typed message 在 Executor 之间传递，并以 Superstep 和 Checkpoint 形成一致执行边界；[Concurrent orchestration 文档](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/concurrent)采用 fan-out/fan-in：多个 Agent 独立处理同一输入，最后由聚合器形成汇总结果。

它验证了“并发工作、屏障汇聚”是 Runtime 级常见结构。它提供的 Aggregator 可以承载摘要、排序或自定义合并，但不会替业务平台定义 Conversation Decision 的权限、AgentResult 的证据等级、用户中途修改目标后的部分接受，以及跨不同 Runtime 的统一提交。

[AutoGen Team 的状态文档](https://microsoft.github.io/autogen/stable/reference/python/autogen_agentchat.teams.html)允许保存参与者和 Team Manager 的状态，同时明确提醒：Team 运行过程中保存状态可能得到不一致结果，建议在 Team 停止后保存。这从另一个角度说明，多 Agent 内部运行状态不是一个可以随时无锁复制的整体。本文进一步把 Runtime 私有状态与平台 Conversation 分开，避免把“保存整支 Team”作为共享对话的一致性方案。

[A2A 协议](https://a2a-protocol.org/latest/specification/)提供 `contextId`、Task、Message、Artifact 等跨 Agent 交换对象，适合承载远端 Assignment、状态和 Result；但它不定义企业 Conversation 的版本历史、Read Set、领域 Reducer和原子提交。协议能让结果送达，不能替接收方决定结果是否仍然有效。

这些项目共同呈现出一个从底层到上层的结构：

```text
并行节点 / Agent：隔离执行
框架 Reducer / Aggregator：汇聚技术状态或输出
Checkpoint：保存可恢复的运行边界
应用 Merge Executor：解释当前 Conversation、权限、证据和业务冲突
```

因此本文不是声称某个开源产品已经完整实现了 Branch Context 和企业 Conversation Merge，而是把公开框架中已经验证的并发原则，补成适合一条长期用户对话的应用级一致性模型。使用 LangGraph、Microsoft Agent Framework、自研 Runtime 或多个 Runtime 混合接入时，底层写法会变，外层问题不会消失。

---

## 13. 怎样证明合并结果与到达顺序无关

普通单元测试往往只覆盖“Capacity 先到、Alarm 后到”的一条顺序，但生产环境的完成次序取决于模型速度、工具耗时、重试和网络，不能把结果正确性寄托在某个 Agent 总是先完成。

对于可自动合并的候选项，Reducer 应尽量满足：

```text
交换性：merge(A, B) == merge(B, A)
幂等性：merge(A, A) == merge(A)
结合性：merge(merge(A, B), C) == merge(A, merge(B, C))
```

并不是每个业务决定都能满足这些代数性质。对真正的冲突，测试目标应该是：无论 A 先到还是 B 先到，系统都稳定地产生同一组 Conflict 或 `NEED_HUMAN`，而不是悄悄接受最后到达者。

至少需要覆盖以下测试：

| 场景 | 预期结果 |
|---|---|
| 两个 Agent 写不同范围的 Fact | 任意到达顺序都得到同一有效集合 |
| 用户在两个结果之间修改 Scope | 旧范围候选被部分拒绝，用户 Decision 不被覆盖 |
| 关键 QPS Fact 在运行期间更新 | 依赖旧 Fact 的候选稳定标记为 STALE |
| 同一 Result 重复投递 | 只产生一次 Conversation Event 和一次用户消息 |
| 两个 Worker 同时合并同一 Result | 一个提交成功，另一个识别已消费 |
| CAS 失败后 Head 多了无关消息 | 重新计算后接受，不重新调用模型 |
| CAS 失败后 Head 多了冲突 Decision | 转为拒绝、冲突或人工处理 |
| Artifact Grant 在合并前撤销 | Fact 不得借已经失效的 Evidence 提升 |
| Agent 越权返回 Approval | 合同校验失败，不能进入 Decision Reducer |
| 提交成功后进程崩溃 | Outbox 恢复，前端只显示一次 |

对 Reducer 适合做属性测试：随机生成候选顺序、重复项和无关 Conversation Event，验证结果收敛；对领域冲突适合建立 Golden Cases，明确每组 Fact、Decision 和 Proposal 在不同 Head Version 下的预期决定。

线上指标也不应只有 Agent 成功率：

```text
merge_auto_accept_rate             自动接受率
merge_partial_accept_rate          部分接受率
merge_stale_reject_rate            陈旧输入拒绝率
merge_domain_conflict_rate         领域冲突率
merge_need_human_rate              转人工率
merge_cas_retry_count              CAS 重算次数
merge_duplicate_suppressed_count   重复结果抑制数
merge_decision_latency             结果到共享提交的延迟
```

如果陈旧拒绝率持续偏高，问题可能不是 Agent 质量，而是 Assignment 粒度太大、运行时间太长或 Branch 没有收到目标变化通知；如果大量冲突都依赖人工，说明领域 Reducer 和策略还没有沉淀；如果自动接受率很高但用户频繁纠正，反而要检查系统是否过度乐观地忽略了 Read Set。

---

## 14. 结语：分支保存工作基线，Conversation 保存唯一历史

多 Agent 并发不难，难的是多个结果完成后仍然维护一条可信的用户历史。

本文的设计可以压缩成五句话：

```text
每个 Agent 在自己的 AgentSession 中运行
每次并发 Assignment 都绑定一个不可变 Branch Context
Agent 只返回带来源的 Candidate、Proposal 和 Artifact
Merge Executor 按当前 Head、Read Set、权限和领域规则逐项决定
Conversation Event 通过 CAS、事务和 Outbox 顺序提交
```

Branch Context 不是第二份 Conversation，也不是把用户拆到多个历史记录。它只是后台一次工作的版本基线。无论有两个还是二十个 Agent 并发，用户仍然停留在一个 Chat 中；只有已经合并、对当前目标有效的结果，才会进入这条连续历史。

这个模型还明确了几个容易混淆的边界：

- AgentRun 成功不等于 AgentResult 被 Conversation 接受；
- CAS 失败不等于需要重跑模型；
- JSON 没有路径冲突不等于业务没有冲突；
- Artifact 被保存不等于其中所有结论当前有效；
- Agent 提出 Proposal 不等于副作用已经执行；
- Runtime Checkpoint 不等于 Conversation 的权威版本。

到这里，单 Runtime 内部可以用原生并发 Workflow，也可以用自定义 Ledger、Group Chat 和 Handoff Tool；外层依靠 Branch、Result 和 Merge Contract 维护共享对话。但新的问题随之出现：如果 Capacity Agent 跑在 Microsoft Agent Framework，Alarm Agent 跑在 LangGraph，另一个 Agent 是远端团队提供的服务，谁创建它们的 AgentSession，谁持有恢复句柄，外层又怎样在不理解内部 Checkpoint 的前提下继续同一 Conversation？

下一篇将进入跨 Runtime 协作：统一 Runtime 与严格剥离各自有什么代价，Local Executor、Remote Executor、Runtime Binding 和开放协议怎样配合，以及为什么“复用同一套协议”不等于“共享同一份 AgentSession”。

---

## 参考资料

- [LangGraph：INVALID_CONCURRENT_GRAPH_UPDATE](https://docs.langchain.com/oss/python/langgraph/errors/INVALID_CONCURRENT_GRAPH_UPDATE)
- [LangGraph：Graph API——Reducers 与并行 Superstep](https://docs.langchain.com/oss/python/langgraph/graph-api)
- [LangGraph：Persistence——Checkpoints 与 Pending Writes](https://docs.langchain.com/oss/python/langgraph/persistence)
- [Microsoft Agent Framework：Workflows overview](https://learn.microsoft.com/en-us/agent-framework/workflows/)
- [Microsoft Agent Framework：Concurrent orchestration](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/concurrent)
- [AutoGen AgentChat：Team state](https://microsoft.github.io/autogen/stable/reference/python/autogen_agentchat.teams.html)
- [A2A Protocol Specification](https://a2a-protocol.org/latest/specification/)
