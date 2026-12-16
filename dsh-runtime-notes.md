# DeepSeek Harness 运行时机制技术笔记

> 证据来源：本机解包的真实源码 `C:\Users\MR\.dsh-arch-src\@deepseek-ai\`（约 250 个包，未压缩、带 JSDoc 注释）。
> 所有路径均相对该根目录。抽取出来的主文件是编译后的 JS，所以 README 里提到的 `src/index.ts` 对应 `lib/index.js`；下文一律标我实际读到的 `lib/` 路径。
>
> **证据等级标记**
> - `【源码明确】`——我读到了代码或 JSDoc 注释，引文可核对。
> - `【注释提到但没细看】`——注释/README 提到了，我没有逐行验证实现。
> - `【没找到】`——我在源码里没找到，**不等于不存在**。
>
> 本笔记只谈 DSH。凡是我没读到的地方都写「没找到」，不做跨产品类比。

---

## 1. 一次 turn 的完整生命周期

### 1.1 机制

**三层嵌套结构：driver → turn → step。turn 是"一次用户可见的回答"，step 是"一次模型请求 + 它引发的工具执行"。**

驱动结构在 `dsh-agent-loop/lib/index.js`：

- `wakeDriver()` 把 phase 置为 `running`、造一个 `AbortController`，然后在 `ctx.agents.withInitiator(this, ...)` 里跑 `kick()`（L854-869）。
- `kick()` → `while (await this.turn());`——**循环终止条件就是 `turn()` 返回 false**（L887-889）。
- `turn()` 返回 true 的条件是「还有待处理输入」：`if (!this.inbox.hasPending) return false;`（L1035）。所以一个 turn 结束后，如果 inbox 里还有排队消息，就再开一个 turn；否则 driver 回到 idle。

**一次 turn 的内部**（`turn()`，L936-1040）：

1. `session.append("turn/start", { turn })`（L943）。
2. 进入 `while (true)`：算下一个 `step` 号，跑 `preStep(target, { turn, step })`（L954）。
3. `preStep` 做的事（L902-925）：`inbox.claim(target, turn)` 领取本步输入 → `systemPrompt.assemble(...)` 组装提示词 → `runtimeContext.project(...)` 生成运行时上下文快照 → 跑 `agent/pre-step` waterfall。**被 reject 就不开 step。**
4. 判定（L958-966）：`reject` → `turnEnds = { kind: "blocked" }`，turn 返回 false；`turnEnds` 已定且本步无消息 → break；**`phase.step === 0 && decision.messages.length === 0` → `{ kind: "completed" }`，turn 返回 false**（开不了首步的空 turn 直接收尾）。
5. 真正开步：`session.append("step/start", ...)`（L968），跑 `this.step(decision)`。
6. step 抛错时，用 `ToolCallRecovery` 把"尚无结果的工具调用"补成错误结果再抛（L980-989）；`finally` 里一定 `session.append("step/end", ...)`（L992-996）。
7. 收尾判定：`if (turnEnds && this.inbox.nextStep.length === 0)` → 跑 `agent/turn-stopping` serial waterfall → 再判一次 → break（L998-1005）。**注意：如果 next-step inbox 里还有 steering 输入，turn 不结束，继续下一步**（L1005-1006）。
8. `finally` 里一定 `session.append("turn/end", { turn, reason: turnEnds })`（L1027-1030）。
9. 最后：`if (!this.inbox.hasPending) return false;` 否则重置 abort/step 并返回 true（L1035-1039）。

**`step()` 的内部**（L1041-1161）：

1. `renderedPrompt = renderPrompt(assembly)`（L1047）。
2. `while (true)` 循环 —— **这个内层循环就是"模型失败后重试"的循环**：
   - `prepareRequest(turn, step, signal)`：跑 `agent/request` waterfall 得到 config，再 `ctx.llm.prepareCall(config, signal)` 绑定适配器（L1050、L1163-1200）。
   - `systemPrompt.project(renderedPrompt, { inHistory, startsSeries })` → 把系统提示词按需落成 `system/message` 事件（L1052-1060）。
   - **只在首次尝试**追加被准入的 `user/message` 批次（L1061）——重试不会重复插入用户消息。
   - `buildRequest(...)` 派生并冻结请求（L1063-1066）。
   - 流式接收：`live.start()` 然后 `for await (const chunk of stream) { live.push(chunk) }`（L1074-1079）。
   - 失败路径：如果 `finish.kind === "error" || "aborted"`，写 `assistant/attempt`（**不进模型历史**），然后跑 `agent/request-error` waterfall；**只有监听器返回 `{ kind: 'retry' }` 才 `continue`**，否则抛 `LlmError`（L1118-1134）。**这就是 `dsh-llm-retry` 挂进来的扩展点。**
   - 成功路径：`session.append("assistant/message", ...)`，然后：
     - `finish.kind === "max-tokens"` → 返回 `{ kind: "max-tokens" }`（L1151）；
     - 没有 tool-call → 返回 `{ kind: "completed" }`（L1153）；
     - 有 tool-call → `executeToolCalls(...)`，返回 `concluded ? { kind: "completed" } : null`（L1154-1155）。

**`step` 和 `turn` 的区分，一句话**：一个 step = 一次模型请求加它触发的全部工具调用；一个 turn = 一到多个 step，对应一次用户输入从排队到"没有更多待办"的过程。turn 号在 `turn/start` 时自增并冻结进 phase（L941、L947），step 号在每一步重算（L953）。

**turn 结束原因**由 `turn/end.reason` 记录，取值在源码里可见：`{kind:"completed"}`（L964）、`{kind:"blocked"}`（L959）、`{kind:"max-tokens"}`（L979 分支）、`{kind:"aborted", reason}`（L1011）、`{kind:"error", error}`（L1017）。取消原因只拷贝 `kind` 和 hook 的 `reason`（L731-745），因为 **Node fetch 会往活的 `AbortSignal.reason` 上塞一个 `stack`**，那个对象不能被 `Session.append` 序列化：

```js
// dsh-agent-loop/lib/index.js L724-727
* only the fields `turn/end` records. The live reason stays the caller's
* object, and Node's fetch assigns a `stack` onto it that `Session.append`
* would either log or reject as data JSON cannot hold.
```

**取消**（`cancel()`，L815-821）：清空 inbox（除非 `keepInbox`），然后 abort 当前 phase 的 signal。取消保留已流式交付的文本——`step()` 在 aborted 且已有内容时写 `assistant/message` 并带 `interrupted: true`：

```js
// dsh-agent-loop/lib/index.js L1086-1100
if (content.length > 0) live.settle("assistant/message", () => this.session.append("assistant/message", {
    turn, step,
    message: createAssistantMessage({ content, source: {...} }),
    interrupted: true, ... }))
```

**终止条件的完整清单**：
- 无待处理输入 → turn 返回 false → `kick()` 的 while 退出（`hasPending`，L1035）。
- 首步组装为空 → `completed`（L963-966）。
- 模型不再要工具 → step 返回 `completed` → 且无 next-step 输入 → turn 结束（L998-1005）。
- 模型输出被 maxTokens 截断 → `max-tokens`（L1151）。
- `agent/pre-step` reject → `blocked`（L958-961）。
- 取消 / 错误 → `aborted` / `error`，其中错误会 `throwError` 抛出（L1024）。
- **没有内置轮次预算**：`dsh-agent-loop/README.zh.md` L219 明说「**没有内置轮次预算**：工具调用或 steering 会让当前轮次继续；限制失控轮次的策略必须从既有生命周期扩展点（如 `agent/turn-stopping`）执行取消」。可用的钩子就是 `agent/turn-stopping`（L999）。

### 1.2 设计取舍值得学

- **把"重试"做成 step 里的内层 while + 一个可插拔 waterfall**，而不是把重试散在适配器里。这样重试复用同一份已渲染的组装结果，不重复跑 `agent/pre-step`、不重复准入用户消息（L1048-1061 的 `firstAttempt` 标志）。
- **`turn/end` 一定发**（finally），即使内部抛错——界面不会永远卡在"正在回答"。取消时还要保留已交付文本。
- **取消原因要拷贝而不是引用**：活对象上可能有运行时加的字段，直接落日志会失败或污染。这是个很小但很真实的工程细节。
- **step 失败时补"未知结果"**而不是丢弃：让下一次请求的工具历史保持配对完整（见第 3、6 节）。

---

## 2. 上下文管理

### 2.1 机制：谁在什么时候压

**触发点有两个，压力（主动）和溢出（被动）**，都在 `dsh-compaction-basic/lib/index.js` 的 `_registerAutomaticCompaction()`（L834-888）：

1. **`agent/pre-step` → `compactIfNeeded(agent, "pressure", signal)`**（L839-852）。抓到的异常只 log warning 然后继续 turn（L848-850）——**压缩失败不阻断对话**。
2. **`agent/request-error` → 当 `failure.code === CONTEXT_WINDOW_EXCEEDED`**（L861-887）→ `compactIfNeeded(agent, "context-overflow", signal)`，成功后返回 `{ kind: "retry" }` 让 step 重新请求（L886）。

**阈值计算**（`resolveCompactSpec`，L124-145）：

```js
// dsh-compaction-basic/lib/index.js L128-134
const messageBudgetTokens = contextWindow - reservedCompletionTokens;
const pressureBudgetTokens = messageBudgetTokens - policy.headroomTokens;
const thresholdTokens = Math.floor(Math.min(contextWindow * policy.thresholdRatio, pressureBudgetTokens));
```

默认值（L14-17、L63）：`thresholdRatio = 0.8`、`retainRatio = 0.16`、`headroomTokens = 65536`、`compactionRetries = 1`、`maxOverflowRetries = 1`、`auto = true`。

**测量**用 `ctx.tokenMeter.measure(session)`（L919）——**估算，不是真分词器**（见 2.4）。

**策略顺序（这是问题里最关键的一点）**：

`compactIfNeeded` 里，**工具结果修剪先于摘要**，两条路径都是：

```js
// 溢出路径 L926-934
const prune = this.ctx.get("toolResultPruner");
if (trigger === "context-overflow") {
    if (prune !== void 0) { prune.pruneSession(agent.session); measurement = meter.measure(agent.session); }
    const range = selectCompactableRange(agent.session, measurement, 0);
    if (range === null) return null;
    return this.compactRegion(range.start, range.end, agent, signal);
}
// 压力路径 L941-946
if (measurement.totalTokens < spec.thresholdTokens) return null;
if (prune !== void 0) { prune.pruneSession(agent.session); measurement = meter.measure(agent.session); }
if (measurement.totalTokens < spec.thresholdTokens) return null;   // 修剪够了就不摘要
```

所以顺序是：**① 工具结果确定性修剪（无模型调用）→ ② 必要时 LLM 摘要压缩**。溢出路径把 `retainTokens` 传 0（L932），即**溢出时放弃保留尾部策略，强制做一次有用的平衡缩减**，JSDoc 明说：

```js
// dsh-compaction-basic/lib/index.js L906-908
* overflow bypasses the normal threshold and retained-tail policy so it can
* force one useful balanced reduction.
```

**第三、四条策略是别人挂进来的**（按包 README 与代码）：

- **图片卸载**（`dsh-compaction-image-offload`）：当路由返回 `IMAGE_OFFLOAD_REQUIRED` 时，记一条 `image/offload` 决策（选最老的、仍保留的输入图片），然后 retry（L139-151）。这是**独立于 token 压力的一条路径**。
- **`compactionRetries`**：压力路径在一个 for 循环里最多尝试 `compactionRetries + 1` 次；**还超阈值就抛错**（L948-960）。

### 2.2 压缩后原文还在不在：在

这是 DSH 最值得注意的一条。机制是「**日志记录的标记对 + 一次表层替换**」，README 把它写成一句很强的话：

> **「日志记录的标记对就是锁。」** `compaction/start` 在摘要让出控制权之前追加，`compaction/end` 释放；每次失败都恰好进行一次闭合尝试，闭合失败会留下未匹配 start 作为有意的 busy 信号。
> **「表层只变更一次。」** 摘要承载在标记对内的一条 `user/message` 替换上；所有 `compaction/*` 事件仅写入日志。
> ——`dsh-compaction/README.zh.md` L73-74

具体顺序（同 README L95）：

```text
append compaction/start        (仅日志，取锁)
  → summarize range
  → append compaction/summary  (仅日志)
  → append user/message 带 surfaceOp:{op:'replace',startSeq,endSeq}   ← 唯一的表层变更
append compaction/end          (仅日志，放锁)
```

**替换在锁的区间内部**，所以 start 与 end 之间崩溃会留下**可检测的残留锁**，而不会假装成功（L96-97）。

> `deriveMessages()` 将摘要渲染为 user 角色消息，后面跟随已保留节点；**已遮蔽事件仍保留在原始日志中，因此回放具有确定性**。——`dsh-compaction/README.zh.md` L97

**工具结果修剪同样是"追加而不是改写"**（`dsh-compaction-tool-result-pruner/lib/index.js` L159-177）：先 append 一条 `compaction/prune` 记录被遮蔽节点和它的 token 价，**再** append 一条新的 `tool/result` 带 `surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }`。

**压缩的实现侧还做了防止压缩在重试时被重建**：摘要结果绑定 `surfaceGeneration`，变了就拒绝（`dsh-compaction-basic/lib/index.js` L608「Reject a summary prepared against any earlier surface generation」）。

**工具配对边界**（`dsh-compaction/README.zh.md` L91）：导出 `toolPairingBalancedBefore/After`，**安全边界不会被尚未回答的 assistant 工具调用跨越**；孤立的 `tool/result` 被当作表层状态损坏而拒绝。

### 2.3 过大的工具结果怎么办：截断 + 落盘 + 指针 + 双端保留

这是两个协作的包。

**（a）落盘与指针**——`dsh-spill-policy` 注册在 `tools/post-execute` 上，而且是 `{ prepend: true }`（L237-255）。`maxInlineTokens` 是唯一配置项（L127）。超预算时：

1. 把**完整文本**（图片位置替换成可读的附件路径 + "Use read_image to view it"）存进 `ctx.spillStore.saveText(...)`（L189-199、L168-177）。
2. 用二分查找在 token 预算内**保留头尾两端**，图片作为不可分单元整体保留或整体丢弃（`retainContent`，L62-120）。
3. 中间插 `"\n\n[...]\n\n"`，末尾追加一条 notice。

notice 的格式（L24-27）就是**指针**：

```js
return `${OPEN}${describeOmitted(omitted, "bytes")}${imageNotice}${LOCATION}${ref.locator}${GUIDANCE_SEPARATOR}${ref.retrievalHint}${CLOSE}`;
```

`retrievalHint` 的实际文本在 `dsh-spill-local/README.zh.md` L50：**"Use read with offset/limit, or grep this path to search within it."** 落盘位置：`<root>/session-<hash>/<random>-<safeName>`（同 README L54）。写入用 `open(path, 'wx', 0o600)`——已存在路径一律失败，**预置符号链接无法重定向写入**（同 README L92）。

**（b）确定性修剪**——`dsh-compaction-tool-result-pruner` 默认 `thresholdChars: 8192, headChars: 4096, tailChars: 1024`（L10-14），替换标记是 `"\n\n[... tool result middle pruned ...]\n\n"`（L8）。它按 **Unicode code point** 切而不是 UTF-16 code unit，注释明说理由（L86-87）：

```js
* Text slicing is by Unicode code point, not UTF-16 code unit, so a retained
* boundary cannot split a surrogate pair. Grapheme clusters may still split.
```

**（c）有界输出的通用库**——`dsh-output-retention` 把自己定位成"只回答保留了什么、省略了什么"的**库**，不注册服务、不发事件（L18-21）。它明确划走业务语义（L8-16）：

```js
* Tool-specific code still owns
* business semantics: file grouping, line numbering, exit codes, provider error
* states, per-line preview truncation, spill files, and the model-facing prose.
```

而且它区分两种"截断"含义（L12-16）：`truncated` 表示「因为预算而省略了本来可用的内容」，**不是**「上游不完整」；权限失败、部分失败不应折进 `truncated`。两个 retainer 的资源模型不同：`ItemRetainer`（有序逻辑单元，只有 head）与 `TextRetainer`（字节流，head/tail/headTail，`finish` 时保 UTF-8 边界）。

### 2.4 token 计量：固定密度启发式

`dsh-token-meter/lib/index.js` L15-18：

```js
/** Fixed text-density estimate used until exact tokenization is needed. */
const CHARS_PER_TOKEN = 4;
/** Per-block structural overhead for JSON framing and type tags. */
const BLOCK_OVERHEAD = 4;
```

text/reasoning 按 `ceil(len/4) + 4`；tool-call 按 name + arguments 分别计；图片按 JSON 结构计（**注意：卸载标记不改变这个启发式**，L22-23）。系统提示词单独计（`estimateSystemMessage`，L61-66），工具 schema 按 `JSON.stringify(header.tools)` 长度计（L83-86）。它同时被计量服务和纯投影共用，保证两处数字一致（L9-11）。

### 2.5 专门 overflow 处理：有

- 错误码 `CONTEXT_WINDOW_EXCEEDED` 定义在 `dsh-llm/lib/types/error.js` L22。
- 适配器侧靠**正则识别**提供方措辞，而不是只看状态码——`dsh-llm/lib/index.js` 附近有三条正则（在 `dsh-repeat-tool-reminder/lib/index.js` 的打包副本 L310-312 可见同一份源码）：
  ```js
  /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/i
  ```
- 恢复动作：压缩 → retry，**带 `maxOverflowRetries` 上限**（默认 1），并且要求「表层确实推进过」才允许重试（L875-884）：
  ```js
  if (!signal.aborted && agent.session.surface.replaceGeneration > generation) { ... return { kind: "retry" }; }
  ```
  否则保留原始请求错误（L880）。**这是个很细的设计：压缩没真正改变表层时重试是没意义的，会变成死循环。**
- README 明说一个不做的事（`dsh-compaction/README.zh.md` L161）：「**部分单元溢出不在约定内**——平衡摘要压缩无法拆分一个不可分单元……无法压缩大型非工具节点」。

### 2.6 设计取舍值得学

- **压缩不删原文 + 追加标记对**：日志是唯一真相源，回放确定性成立；「锁」复用同一套事件机制，崩溃状态是可检测的，而不是"也许成功了"。
- **先便宜后贵**：无模型的确定性修剪排在需要 LLM 调用的摘要之前；修剪后重新计量，够了就不摘要。
- **溢出和压力是两条路径**，参数不同（溢出放弃保留尾部、绕过阈值），因为目标不同：一个是"救回来"，一个是"提前瘦身"。
- **重试必须绑定"表层推进"证据**——否则压缩没生效的重试等于空转。
- **截断和"怎么拿回全部"绑定在同一动作里**（notice 里同时给字节数和 read/grep 指引），并且落盘路径防符号链接、防遍历。

---

## 3. 工具运行时

### 3.1 注册

**注册是运行期的分层注册表，不是编译期静态表**——这跟我工作区里另一个项目的 AGENTS.md 声称的"集成式、编译期静态"完全不是一回事，DSH 用的是 Cordis 的 `layers.effect`。

`ToolRuntime`（`dsh-tools/lib/index.js` L2663）继承 Cordis `Service`，`register(definition)` 把定义插进当前 scope 的层（L2878-2887）：

```js
register(definition) {
    const name = definition.name;
    ...
    return this.layers.effect(this.ctx, (layer) => layer.tools.insert(name, definition), { label: "tools.register()" });
}
```

注册时会校验：必须声明 `output { schema, render, presentationMeta? }`；`output.schema` 必须在受支持的 JSON Schema 子集内；`timeoutMs` 若给必须是正有限数；**`run_code` 是保留名，不可注册也不可遮蔽**（L2881-2885）。

**定义形态**由 `defineTool` 收敛（L838-887）：`{ name, description, parameters（作者友好的 value schema）, output: {schema, render, presentationMeta?}, execute, deferLoading?, timeoutMs?, projectContent?, finalizeContent?, presentCall?, presentResult?, isConcurrencySafe? }`。它做的关键事是**把校验编进执行路径**：

```js
// dsh-tools/lib/index.js L866-870
async execute(args, exec) {
    const violations = validate(args);
    if (violations.length > 0) throw new ToolArgsError(violations);
    return userExecute(args, exec);
}
```

**具体例子**（`dsh-tool-fs/lib/index.js` L261-344）：`read` 工具声明 `file_path`（required）、`offset`、`limit`，output schema 是 `{path, offset, lines:[{number,text}], totalLines}`，并且 `isConcurrencySafe: () => true`。对比 `str_replace_editor`（`dsh-tool-str-replace-editor/lib/index.js` L266-325）：**没有声明 `isConcurrencySafe`**，所以它是独占的。

**分层语义**（`view()`，L2959-2985）：global 层的工具被 scope 层的同名定义遮蔽；`restrict({allow, deny})` 只能限制"继承来的"工具，**不会限制本 scope 自己注册的**——注释专门解释了为什么（L2944-2955）：子 agent 的 filter 不能把自己用来回答的结构化输出工具给滤掉。

### 3.2 一次回答里多个工具调用：独占屏障 + 有界滚动池

分类由 `executionMode` 决定（L3057-3065），**fail-closed**：

```js
executionMode(exec) {
    const tool = this.resolveExecution(exec.name, exec.agent, exec.parent !== void 0);
    if (!tool?.isConcurrencySafe) return { kind: "exclusive" };
    try {
        return tool.isConcurrencySafe(exec.arguments) === true ? { kind: "parallel" } : { kind: "exclusive" };
    } catch { return { kind: "exclusive" }; }
}
```

JSDoc 一句话说清：**只有精确的 `true` 才算并行；未知、隐藏、未声明、非法、抛异常的判定一律视为独占。**

调度在 `dsh-agent-loop/lib/index.js` 的 `executeToolCalls` / `runGroup`（L506-661）：

- `executeToolCalls` 从模型顺序扫描，遇到 `parallel` 就把**后续所有**调用切一组交给 `runGroup`；遇到 `exclusive` 就单发一个组（L521-531）。所以**独占调用是排序屏障**。
- `runGroup` 用 `inFlight` Map + `Promise.race` 做有界滚动池，上限是 `ctx.agentLoop.config.maxParallelToolCalls.get()`（L553、L617-640）。
- **组内会重新分类**（L621）：`if (nextToStart > 0 && mode === "parallel" && ctx.tools.executionMode(nextCall.exec).kind !== "parallel") break;`——后面的调用如果要独占，就停下，**留给调用方的下一个屏障**。
- **提交永远按模型顺序**：`commitReady()` 从 `committed` 指针往后逐个提交，槽位没就绪就停（L565-576）。JSDoc 原话：

  > `* Dispatch may overlap, while policy, results, and result context remain model-ordered.`（L478-479）

- 默认值 `DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10`（L1285）。
- **取消**：停止补充新调用、排空已启动的，然后**给未启动的调用补一对合成的 `tool/call` + `ABORTED_BEFORE_DISPATCH` 结果**（L646-652、`appendSkippedToolCall` L662-679），保证回放的工具历史是配对的。

### 3.3 失败/参数非法怎么喂回模型

三种情况，都变成**带 `isError` 的规范化 tool result**，不是异常抛给上层：

| 情况 | 错误码 | 出处 |
|---|---|---|
| 工具名不可见/不存在 | `UNKNOWN_TOOL` | `ToolNotFoundError`，L2537-2548 |
| 参数不符合 schema | `INVALID_ARGS` | `ToolArgsError`，L813-821；`defineTool` 里抛 |
| 输出不符合声明 schema | `INVALID_TOOL_OUTPUT` | `ToolOutputError`，L2550-2558 |
| 策略/guard 拒绝 | 无专用码，reason 进文本 | L3243-3257 |
| 取消（body 未启动） | `ABORTED_BEFORE_DISPATCH` | L2530 |
| 取消（body 已启动） | `ABORTED` | L2528 |
| 超时 | `TOOL_TIMEOUT` | `dsh-tool-call-timeout-policy` L80 |

拒绝的产物形状（L3246-3256）：

```js
result: this.materializeFinalResult({
    content: [{ type: "text", text: `Error: ${denialReason}` }],
    isError: true,
    error: { message: denialReason, ...denialInfo === void 0 ? {} : { info: denialInfo } }
})
```

**参数解析的容错**在 loop 里（L534-541）：

```js
/** Parse model arguments, preserving invalid JSON as text and mapping empty input to `{}`. */
function parseArguments(raw) {
    try { return raw ? JSON.parse(raw) : {}; } catch { return raw; }
}
```

也就是**非法 JSON 不会在解析处爆炸**，原样传下去，由工具自己的 schema 校验给出 `INVALID_ARGS`。

**错误进入模型历史的路径**：`appendToolResult`（L691-707）把 result 造成 `createToolResultMessage`，`session.append("tool/result", { message, ...error?.info })`，并带 `surfaceOp: "append"` + `sourceEventSeqs: [callSeq]`——**结果必须引用它对应的 call 事件**，这就是配对完整性。

**执行流水线**完整阶段（`execute` 的 JSDoc L3102-3111）：pre-policy → guards → around-dispatch → post-policy → definition-owned content finalization → final notification。要点：

- `tools/pre-execute` waterfall 返回 `{kind:'allow'|'deny'|'ask'|'cancel'}`（L3225-3241）。
- **`ask` 会走审批 seam；没有审批服务、没有 agent、或者 `unavailable` 一律退化为 deny，并给不同 reason 让模型能区分"人拒绝"和"没渠道"**（L3428-3490）。这跟我工作区另一个项目 AGENTS.md 里"ask 必须退化为拒绝"是同一条原则。
- `tools/post-execute` 可以 `accept`（可换 content 或 value）或 `block`（把成功结果变成 `isError` 并附纠正性 feedback），还能挂 `additionalContexts`（L3503-3532）。
- **observer 失败不影响结果**：`notifyResult` 把监听器的失败只 log warning（L3408-3427）。

### 3.4 超时

**两层，作用不同**：

1. **工具声明式超时**——`dsh-tool-call-timeout-policy` 在 `tools/execute` 上包一层，读 `ctx.tools.get(exec.name, exec.agent)?.timeoutMs`；**没声明就完全不介入**（L123-124）。它用 `deadline(exec.signal, timeoutMs, TOOL_TIMEOUT)` 造一个融合信号，临时替换 `exec.signal`，然后：
   ```js
   // L128-134
   const result = await next();
   if (timeoutOf(d.signal, "TOOL_TIMEOUT") !== void 0) return toolTimeoutResult(timeoutMs);
   return result;
   finally { exec.signal = upstream; }
   ```
   关键性质（JSDoc L4-7）：**是协作式的，不 race、不抛弃工具 promise**；「A tool declares `timeoutMs` and promises to honor `exec.signal`」。而且它把自己的 code 作为分类作用域，避免把外层另一个 wrapper 的 timer 误读成自己的超时（L73-79）。
2. **shell 类工具自己的超时**——`dsh-bash-local` 与 `dsh-pwsh-local` 都有 `timeoutMs: z.number().default(12e4)`（各自 L71 / L142），即 **120 秒**，而且模型还能在参数里传 `timeoutMs`（`dsh-tool-bash/lib/index.js` L237 校验、L654 转发）。

`dsh-timeout` 本身只是个**算术 + 信号融合 + 分类库**，注释明确（L4-6）：「The library only notifies through abort signals; each capability still owns the mechanism that stops its work」。`timeoutMs <= 0` 是内部"不设 timer"哨兵，**不是公开的关闭超时开关**（L32-34）。

### 3.5 重复调用保护：只提醒，不阻断

`dsh-repeat-tool-reminder`（`lib/index.js` L1440-1595）。默认阈值 **`[3, 5, 8]`**（L1448-1452），`argumentsPreviewChars: 500`（L1455）。

- **判定**：对 `[toolName, canonicalArguments]` 做链式计数；参数先**深度排序 key 再 stringify**，所以属性顺序不同但语义相同的调用会命中同一条链（`canonicalize` + `sortJsonValue`，L1481-1494）。
- **阶梯文案**：第 3 次是温和提醒（`GENTLE_REMINDER`，L1467），第 5、8 次是详细提醒，**列出工具名、连续次数、参数**（`detailedReminder`，L1469-1472），并说 "Do not call this tool with these exact arguments again."
- **不阻断**：它挂在 `tools/post-execute`，把提醒塞进 `additionalContexts`，**保留下游 decision 原样**（L1577-1590）。如果下游本来就 block，它只是把提醒前置（L1581-1585）。
- **计数位置有意选在 post-execute**，注释给了理由（L1548-1551）：**被拒绝的调用也走同一条 waterfall**，「a model hammering a denied call is exactly the loop worth breaking」。
- **重置**：新用户消息到达时清链（L1591-1594）。
- 标签 `{kind:'repeat-tool-reminder'}` 是**承重的**——注释说没标签的 context 会被渲染成派生历史里的 user prompt（L1457-1461）。

### 3.6 设计取舍值得学

- **并发安全是"工具自己声明 + 默认独占"**，而不是运行时猜。且判定函数能看参数（同一个工具不同参数可以不同并发性），抛异常也算独占。
- **并发的只有派发，顺序永远按模型顺序**——这样并行不会让工具结果的历史顺序变得不可预测。
- **取消要给"没跑成的调用"补配对结果**，不能只丢弃；否则历史里会有悬空的 tool_call，下一次请求会被提供方拒绝。
- **重复检测只在 post-execute 计数**，才能覆盖"被拒绝的调用"，且只注入提醒不夺权——把决定权留给模型。
- **超时是协作式的**：库只发信号，"停止自己的工作"是能力自己的责任。这避免了一个很难查的 bug 类别（promise 被 race 掉但底层还在跑）。
- **审批缺失时退化为拒绝，并给不同的 reason 文本**：模型能分辨"用户说不"和"没有审批渠道"，这两种该采取的行动不一样。

---

## 4. system prompt 怎么组装

### 4.1 机制

**这是一个有序的分层注册表 + 一次组装 waterfall**，主文件 `dsh-system-prompt/lib/index.js`（365 行，全文我读完了）。

**层与顺序**：`SECTION_ORDERS` 是**中心化的数值顺序表**（L10-43），从 `HARNESS_IDENTITY: -1000`、`DEPLOYMENT_PERSONA_PREFIX: 0`，经 `PLAN_POLICY: 500`、`TOOL_*: 1000~3000`、`MCP_SERVERS: 3100`、`TOOLS_SDK: 5000`，到 `DEPLOYMENT_PERSONA_SUFFIX: 10200`。**注意工具段占了很大一片区间**——`TOOL_BASH: 1000`、`TOOL_READ: 1100`、`TOOL_WRITE: 1200`、`TOOL_EDIT: 1300`……也就是说**每个工具可以往系统提示词里贡献自己那一段说明**。

运行时上下文是**另一张表** `CONTEXT_ORDERS`（L44-48）：`SANDBOX_POLICY: 110`、`APPROVAL_POLICY: 115`、`SUBAGENT_DELEGATION: 120`。

**默认装的三个 section**（构造函数 L215-229）：`harness:identity` 文本是 `"You are an AI agent powered by DeepSeek Harness."`（L218）；persona prefix / suffix 两个 slot（L220-229）。persona prefix 的 section 名被导出，注释说明原因（L49-54）：「一个 agent preset 用自己 persona 遮蔽部署 persona，**两边用同一个 section 名才是替换而不是重复**」。

**注册 API**（都返回 Cordis effect disposer）：`section()`、`context()`、`variable()`、`tools()`（provider）、`suppressRuntimeContext()`（L240-300）。

**组装流程 `assemble(context)`**（L310-362）：

1. 按 scope 链合并 layers（`chainLayers`），scope 内的同名 section **遮蔽**全局（`NamedEntries` 在重复注册时直接抛错，L190-192）。
2. 求值所有 variables（全局先、scope 后覆盖，L314-316）。
3. 收集各 tool provider 的 schema，**`structuredClone(parameters)`**，收集 `knownNames`（L322-333）。
4. section 按 `order` 排序，**同 order 再按名字做 code-unit 比较**（`comparePromptSections`，L96-99；`compareNames` L92-95 的注释：**"locale-independent, so the order is identical on every machine"**）。
5. `complete === true` 的 section **最多只能有一个，否则抛错**（L335-336）。
6. `orderTools(collected, this.toolOrder, knownNames)`（L352）：没配 `toolOrder` 就**按名字字典序排序**；配了就必须含 `<unlisted-tools>` 标记，未列出的工具按字典序插在那个位置（L83-91、L68-77）。**顺序是确定性的**，这是缓存前提。
7. 跑 waterfall **`system-prompt/assemble`**（L355）——插件可以改写整个 assembly。
8. 渲染：`renderPrompt` 用 `{{variable}}` 严格插值，**空 section 被丢弃**，其余用空行连接（L113-115）。变量未注册、未求值、或名字不合法（必须是 `^[a-z][a-z0-9_]*$`）**一律抛错**，不给静默的空串（L153-177）。

**system prompt 怎么进请求：它是 surface 事件，不是 request header。** `dsh-agent-loop` 用 `SystemPromptProjection`（L239-296）决定落法，规则集中在 `project()`（L264-282）：

```js
const head = nodes[0];
if (head === void 0) return [{ message: createSystemMessage(rendered), intent: { surfaceOp: "append" } }];
const latest = nodes.findLast((node) => node.text !== "") ?? head;
if (!input.inHistory || input.startsSeries || rendered.length === 0) {
    // 不具备 in-history 能力 / 新序列 / 提示词清空 → 归并到第 0 号节点
    const updates = nodes.slice(1).filter((node) => node.text !== "").map((node) => this.replace(node.seq, ""));
    if (head.text !== rendered) updates.push(this.replace(head.seq, rendered));
    return updates;
}
if (latest.text === rendered) return [];              // 没变就什么都不做
return [{ message: createSystemMessage(rendered), intent: { surfaceOp: "append" } }];  // in-history：追加
```

对应的能力声明来自 `prepareCall()`：`preparedCall.systemPromptUpdate === "in-history"`（L1053）。**请求本身不带 `system` 字段**——`buildRequest` 明说（L1202 JSDoc）：

```js
* Log the resolved envelope and derive a frozen request from the admitted surface.
// L1269-1276
return markAgentLoopRequest(Object.freeze({
    ...header.config, messages: boundaryMessages, toolHistory: session.toolHistory(),
    ...header.tools !== void 0 ? { tools: header.tools } : {}, sessionId, signal }));
```

以及 `dsh-session/README.zh.md` L58 说的：`system/message` 的第 0 号节点受保护，「surface 折叠拒绝覆盖它，除非替换事件本身是恰好覆盖该节点的 `system/message`」。

### 4.2 哪些进 system prompt，哪些作为消息

**这一条要小心区分：你的工作区里那个项目的 AGENTS.md 说「system prompt 必须是常量，会变的东西作为消息进会话序列，原因是 DeepSeek 有前缀缓存」。DSH 的实际做法与这条原则方向一致，但 DSH 的源码里我看到的是更细的机制，而不是那么一句口号。** 我读到的分界如下。

**进 system prompt 的**：
- harness 身份（固定字符串）、部署 persona prefix/suffix。
- 各工具的静态说明 section（按 `SECTION_ORDERS`）。
- 计划/团队/PTC/文件引用/结构化输出等策略段。
- 这些由各插件在启动时注册，**在会话运行中通常不变**。

**作为消息（surface 事件之外的 user message）进的**：
- **时间上下文**——`dsh-time-context` 在 `agent/pre-step` 里 `createUserMessage(...)`，source 是 `{kind: "time-context", form: "snapshot", sections: [...]}`（L231-244）。默认 `refreshIntervalMs = 6e5`（**10 分钟**，L162），在这个间隔内不重复注入（L220-223）。**这是"易变信息不进 system prompt"的直接证据。**
- **运行时上下文快照**——`RuntimeContextProjection`（`dsh-agent-loop` L297-350）：把 `renderContextSections(assembly)` 的结果作为**一条 `user/message`** 落进历史，`source.kind = "runtime-context"`；值没变就不产生更新（L337 `if (this.retained?.text === snapshot) return;`）；清空时写一句 `"Current runtime context: none. Earlier runtime-context snapshots no longer apply."`（L219）。`joinContextSections` 的开头是「**This snapshot supersedes earlier runtime-context snapshots.**」（`dsh-system-prompt` L135）——**用"后者覆盖前者"的措辞解决"旧快照还在历史里"的问题**。
- **AGENTS.md 类工作区指令**——`dsh-agent-instructions` 把它们作为 **user message** 注入，source `{kind: "agent-instructions", baseline: true}`（L1074-1083、L1160）。JSDoc 明确：「Baseline instructions enter durable context before the first request」（L1065-1066）。**不是 system prompt。**
- **子 agent 的委派范围声明**——`SUBAGENT_DELEGATION_CONTEXT` 明确写成「**A runtime-context contribution rather than a system-prompt section, so the deployment's system prompt stays uniform across parents and children.**」（`dsh-subagent/lib/index.js` L483-487）
- **工具增删通知**——`buildRequest` 里把工具名变化合成一条 `developer/message`（L1240-1247）。
- **重复调用提醒**（第 3.5 节）。

**既不进 system prompt 也不进消息，而是日志状态的**：`request/header`（config + 工具 schema 快照）和 `request/context`（provider/model/contextWindow/systemPromptUpdate 模式）。`dsh-session/README.zh.md` L120：

> 循环在每个循环实例边界及变更时记录完整规范 `request/header` 快照（调用配置、适配器默认值、组装后的工具 schema——**渲染后的系统提示词是 `system/message` surface 节点，不是 header 状态**）……**系统提示词仍属于 `deriveMessages()`；请求头事件不添加消息或提示词副本。**

### 4.3 为缓存刻意做的稳定性设计

这一节证据最密。

**（a）`in-history` 追加而不是原地替换。** `dsh-agent-loop/README.zh.md` L164 把账算得很清楚：

> 前缀复用要求在同一提供方与模型路由下，此前消息和声明保持**逐字节一致**。渲染后的提示词未变时，缓存前缀得以保留……**原地替换某个系统节点的提示词变更会使请求从该节点的第一个 token 起就不同——该节点是第 0 号节点时则整个请求都不同**；当已准备调用声明 `systemPromptUpdate: 'in-history'` 时，同一请求序列延续期间的非空提示词变更会**追加到已缓存历史之后**，因此直到该历史末尾的前缀仍可复用。

**（b）摘要调用复用对话自己的前缀。** `dsh-compaction-basic` 的 `summarize` JSDoc（L890-893）：

```js
* Summarize the replayed conversation region through a direct one-shot
* `ctx.llm.stream()` call whose prefix reuses the conversation's own system
* prompt, tools, and messages so the provider's KV cache is not invalidated.
```

**（c）确定性排序。** `compareToolNames`（字典序）、`compareNames` 明确写 "locale-independent, so the order is identical on every machine"（`dsh-system-prompt` L92-102）。PTC SDK section 也明说 "Deterministic — tools are emitted in lexicographic name order"（`dsh-tools` L1720）。

**（d）深冻结请求与消息。** `buildRequest` 末尾对 `header` 深冻结、对每条派生消息深冻结并且**在同一个 agent 内复用这份证明**（`WeakSet frozenMessages`，L770、L1261-1268）：

```js
const boundaryMessages = session.deriveMessages();
for (const message of boundaryMessages) {
    if (this.frozenMessages.has(message)) continue;
    deepFreeze(message); this.frozenMessages.add(message);
}
Object.freeze(boundaryMessages);
```

`dsh-agent-loop/README.zh.md` L95 补充：**恢复的消息保留对象身份**；不冻结包含消息的事件包装对象；取消信号的可变性被保留。

**（e）请求头的继承规则**（`dsh-agent-loop/README.zh.md` L93）：只有首次请求、envelope 变化（配置或工具）、显式消息序列起点、surface 替换、图片省略决定后的请求才写完整 header；**同一序列内内容未变的步骤、重试、普通后续轮次继承最新 header**，历史内追加提示词不算替换。`request/context` 只在 provider/model/contextWindow/`systemPromptUpdate` 任一变化时才追加（`buildRequest` L1258-1259）。

**（f）无效组合直接失败，不发坏提示词。** 多处一致：section order 必须有限数；同一 layer 重名抛错；多个 `complete` section 抛错；`toolOrder` 必须含 `<unlisted-tools>` 且不能列未注册的工具；未知 prompt 变量抛错（`dsh-system-prompt` L241、L336、L68-77、L167-172）。

### 4.4 AGENTS.md 的发现与预算

`dsh-agent-instructions/lib/index.js`：

- **文件名候选**（L17-18）：`["AGENTS.md", "CLAUDE.md"]` 与 `["AGENTS.local.md", "CLAUDE.local.md"]`——**两级**：base 候选和 local 覆盖候选。**注意 `CLAUDE.md` 是被兼容读取的**（这跟"DSH ≠ Claude Code"不矛盾：这是文件格式兼容，不是架构借用）。
- **发现范围**（L578）：`for (const dir of ancestorChain(projectRoot, cwd))` × 两组候选——**从项目根一路到 cwd 的祖先链**，每层都看两组候选。
- **用户全局**：`$DSH_HOME/AGENTS.md`（L141、L148）。
- **去重**（L624-628）：同目录里 trimmed 内容相同的后续候选被丢弃；符号链接或字节拷贝的兄弟文件会像字节相同的真实文件一样折叠。作用域 key 用 `NUL` 分隔目录与文件名，避免 `AGENTS.md` / `CLAUDE.md` / base / `.local` 之间碰撞（L151-165）。
- **字节预算**：`maxBytes` 是渲染预算，`maxSourceBytes` 是源文件读取上限；超限的源文件**直接不算候选**（L605、L609-613）。渲染侧用二分搜找最大的可容纳截断点，并**按 UTF-8 边界切**（`truncateUtf8`，L120-126），同时生成一条 marker 说明 omitted/truncated（L249-254）：

  ```
  Workspace instruction budget ${maxBytes} bytes: omitted ...; truncated <path> from <orig> to <incl> bytes
  ```

- **注入形态**：文本外面包 `<system-reminder> ... </system-reminder>`（L111-112），并且**把正文里的闭合标签转义掉**（L127-129）：
  ```js
  function escapeInstructionFrameBody(body) { return body.replaceAll(SYSTEM_REMINDER_CLOSE, "<\\/system-reminder>"); }
  ```
  这是**提示词注入防御**——工作区文件不能提前关掉框架标签。
- **intro 文案约束**（L113）：「More specific instructions take precedence over broader ones. **They do not override system, developer, or direct user instructions.**」
- **增量更新**：baseline 在首个请求前进入；之后 **`read`/`write`/`edit` 工具碰到项目内文件时**，把嵌套/变化/移除的指令更新进 inbox（L1087-1098、L1065-1066）。

### 4.5 设计取舍值得学

- **"会变的东西当消息"不是一句口号，而要配套三件事**：① 有"后者覆盖前者"的措辞（runtime context snapshot 的 supersede 声明）；② 有能力声明路由能不能在历史里追加（`in-history`）；③ 有"值没变就不写"的判等（`RuntimeContextProjection` 的 `retained?.text === snapshot`）。
- **确定性排序写成注释里的承诺**（locale-independent、lexicographic），而不是碰巧有序。缓存系统里"碰巧有序"等于随机失效。
- **system prompt 的 slot 名要能被替换**：persona prefix 用导出的常量名，preset 遮蔽部署 persona 靠"同名替换"而不是"新增一段"。
- **框架标签要被转义**：`<system-reminder>` 的闭合标签在工作区文件正文里被改写，这是低成本高收益的注入防御。
- **预算失败要可见**：AGENTS.md 被截断时会写清截了谁、从多少到多少字节；静默截断会让模型基于残缺指令工作。

---

## 5. 会话与事件

### 5.1 事件日志存在哪、什么格式

**格式**：JSONL，一行一个事件；**第一行是独立的 header 记录**，其余是事件行。可选 Zstandard 压缩（`session.vN.jsonl.zstd`）。

**路径**（`dsh-session-persistence-jsonl/lib/index.js` L875-928）：

```js
function projectKey(cwd) { ... return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`; }
function projectDir(root, cwd) { return join(root, projectKey(cwd)); }      // cwd undefined → _no-cwd
function sessionDir(root, cwd, id) { return join(projectDir(root, cwd), encodeSegment(id)); }
function generationLogPath(root, cwd, id, version, compression) {
    return join(sessionDir(root, cwd, id), generationLogFilename(version, compression));
}
```

文件名（`dsh-session-format/lib/index.js` L472-474）：

```js
function sessionFormatLogFilename(version) {
    return generation === 0 ? "session.jsonl" : `session.v${generation}.jsonl`;
}
```

README 的目录示意（`README.zh.md` L58-70）：

```text
<root>/
  --<normalized-cwd>--/          # readable project directory (or _no-cwd/)
    <encoded-id>/                # session-owned directory
      session.jsonl.zstd         # released v0
      session.v1.jsonl.zstd      # released v1
      ...
      session.v3.jsonl           # later versions use vN
```

**`root` 是必填、无默认值的配置**（`README.zh.md` L43：「`root` 必填且无默认值：`process.cwd()` 默认值会随进程 cwd 变更而分散会话文件」）。**根目录在哪个绝对路径由部署的组合文件决定，而这个文件不在抽出来的包集合里，所以 `~/.dsh/...` 这一层我只能确认 DSH 的 home 约定存在，不能确认 sessions 根就是它**——见第 8 节。`dsh-home-paths/lib/index.js` L11-15 确认 home 约定：`DSH_HOME_DIR_NAME = ".dsh"`、环境变量 `DSH_HOME`、`resolveDshHome()` 会展开 `~`。

**安全细节**：session id 是未验证的 branded string，所以**必须先做单射转义才能进路径**（L843-865）。`encodeSegment` 把 `[A-Za-z0-9._-]` 和 `~` 之外的每个 UTF-16 code unit 转成 `~XXXX`，并特殊处理 `.` / `..`——注释说得很直接：「neutralizes `../`, absolute paths, NUL, and separators before any filesystem use」。

**一行事件长什么样**：header 是 `{type:'session', version, id, createdAt, isSeeded, delegationDepth, [cwd], [parentSession], [origin], [agentPreset]}`（L777-791、L808-816）；事件行由 codec 按 generation 编码，含 seq / type / data，surface 事件额外带 `surfaceOp` 与可选的 `sourceEventSeqs`。seq 必须**稠密**：v4 校验里 `if (event.seq !== index) throw ... "is not dense"`（`dsh-session-format-v3-to-v4/lib/index.js` L990）。**`header.system` 已被退役并拒绝**（L178：`throw new SessionFormatError("format v4 request/header rejects retired header.system")`）。

### 5.2 事件类型全表与 surface 概念

`dsh-session/lib/types/known-event-types.js` 是**生成文件**（脚本 `scripts/gen-persistence-catalog.ts`），共 **58 个类型**（我数了 L21-81）。它带一段很重要的兼容性说明（L7-20）：

> The persistence read path refuses to interpret a log containing a type outside this set unless the event carries the envelope's `ignorable` marker ... such a log was likely written by a newer harness, and **silently skipping a required event would reconstruct a wrong session**.

按功能分组（我自己按名字归类，不是源码给的分类）：

| 组 | 类型 |
|---|---|
| 生命周期 | `turn/start` `turn/end` `step/start` `step/end` |
| surface 消息 | `system/message` `developer/message` `user/message` `assistant/message` `tool/result` |
| 模型尝试 | `assistant/attempt`（仅日志） |
| 请求封装 | `request/header` `request/context` |
| 工具 | `tool/call` `tool/result` `tool/ptc-dispatch` `tool/ptc-dispatch-start` |
| 压缩 | `compaction/start` `compaction/summary` `compaction/end` `compaction/prune` `image/offload` |
| 重试 | `llm/retry` `llm/retry-started` |
| 子 agent | `subagent/catalog` `subagent/descriptor` `subagent/model-selection-policy` |
| inbox | `agent/inbox/spliced` |
| 权限/沙箱 | `approval/asked` `approval/decided` `approval/policy` `permission/preset` `sandbox/mode` |
| 会话元信息 | `session/end-seed` `session/title` `session/title-llm-request` `agent-preset/selected` `model/selection` |
| 命令/目标/计划 | `command/run` `command/done` `goal/change` `plan/mode` |
| 其他 | `hook/invoked` `hook/result` `feedback/*` `schedule/change` `team/*` `todo/write` `workspace/changes` `deliverables/presented` `tool-workflow/*` `web/deepseek-search-llm-request` `session-log-deepseek/delivery-accepted` |

**`surfaceOp` 是"这条事件如何改变模型可见表层"的指令**。`dsh-session/README.zh.md` L50：

> 表层事件（`system/message`、`developer/message`、`user/message`、`assistant/message`、`tool/result`）在类型化事件与追加输入中**都必须带有 `surfaceOp`**。替换操作仅接受 `{ op: 'replace', startSeq, endSeq }`，端点是**包含边界的 `SessionSeq`，按当前 surface 顺序解释**。assistant 消息会嵌入精确、紧凑的提供方流，并**禁止 `sourceEventSeqs`**。**已知仅日志事件禁止这两个元数据字段，且从不产生消息。**

这句里最值得注意的是最后半句：**surface 事件必须带 `surfaceOp`，日志事件必须不带**——所以"这条事件会不会进模型历史"是**类型级别可判定的**，不是靠约定。`dsh-session/lib/index.js` L162 有对应的谓词「Whether an event type can join the model-visible surface」。

**surface 是派生投影**，不是原始数组（README L88）：

> surface 是派生投影：一个增量管理器校验追加候选、根据已提交事件推进有序视图，通过 `replaceGeneration` 跟踪位置替换，通过 `contentGeneration` 跟踪位置替换和插件拥有的消息变更。

### 5.3 投影（projection）是干什么的

**投影 = 从已提交事件同步折叠出的、给客户端或 host 用的读模型。**`dsh-session-projection/README.zh.md` L12：

> 当客户端需要当前的逐会话状态（例如待办事项、目标或对话统计）而**不应自行重放原始事件日志**时，使用 `dsh-session-projection`……客户端通过快照与变更通知接收经过 schema 校验的完整 JSON 值。**快照标明所有返回值共同反映到的最后一个事件**，因此载体可以把状态与对应的历史切面配对。

定义单元的形状（README L39-54）：`{ key, stateSchema, stateVersion, init(header, inheritedEventCount), apply(state, event), wire?: { viewSchema, view } }`。

**关键约束我逐条读到**：

- **`apply` 必须同步**，且**对无关事件返回同一个状态引用**——「引用不变意味着零下游工作」（L54）。
- **带状态的事件必须携带完整状态，绝不携带裸增量**（L54）。这跟"投影可重放"是同一件事的两面。
- **两级 `Object.is` 闸门**：state 引用不变跳过 view 计算；原始 view 引用不变抑制发布（L83）。
- **`asOfSeq` 给出一致切面**：载体在切出页面切片的同一 tick 内读 `snapshot()`（L83）。
- **`stateOf(session, key)` 读实时只读 host 状态**，不计算无关视图（L58）。
- **host-only 单元**：不带 `wire` 块就不暴露给客户端（L32）。
- **`stateVersion` 变化时怎么办**：`dsh-session-projection-cache/lib/index.js` L117 说 **`ver` 不匹配就丢弃该行，而不是迁移它**。

**投影目录在 DSH 里是被大量领域使用的机制**，`stateOf(...)` 的调用点遍布：`turnBoundary`、`inbox`、`llmRetry`、`timeContext`、`subagentCatalog`、`subagentTiming`、`contextBreakdown`、`tokenUsage` 等（我在多个包 grep 到 `ctx.sessionProjections.stateOf`）。

**`dsh-session-projection-cache` 是投影的持久检查点**，让冷读跳过全量日志加载。它有一段值得整段引用的设计声明（L113-119）：

```js
* ... The cache is a
* fold shortcut, never an authority: a row
* is possibly stale (its `seq` says how stale) but never wrong, so every
* write path is fail-soft (a lost write costs a longer tail replay on the
* next cold read) and a `ver` mismatch discards the row instead of migrating
* it.
```

写触发点（L128-134）：**节流的 write-behind（`writeEveryEvents` / `writeIntervalMs`）加三个强制点——会话创建、`turn/end`、会话销毁**。失败只 log warning，下次写自愈（L289、L335）。

**注意区分两种"checkpoint"**——这是最容易混的地方：

| 名字 | 是什么 | 出处 |
|---|---|---|
| `dsh-session-checkpoint-policy` 的 checkpoint | **持久性屏障**（把已提交事件 fsync 落盘），命令式动词 | 见 5.4 |
| `dsh-session-projection-cache` 的 checkpoint | **投影状态的持久快照**，名词 | README L69 |
| `dsh-compaction` 的 checkpoint | **摘要消息的标记**（源码里有 `checkpoint.js`，`CompactionId` brand 在 `brand.js`），用来识别"这条历史已被压缩" | `dsh-compaction/lib/types/checkpoint.js`、`README.zh.md` L55、L106 |
| 会话 header 的 `isSeeded` / `session/end-seed` | **fork 继承切点**，不是通用 checkpoint | 见 5.5 |

### 5.4 日志是 append-only 与崩溃语义

**append-only 的证据**（`dsh-session-persistence-jsonl/README.zh.md` L76）：

> 会话**延迟实体化**：`create(header)` 不写入任何内容并返回持有的写句柄，句柄的第一次 `append` 通过**无覆盖发布**写入并 `fsync` 编码后的 header 与第一批——因此**已创建但从未 append 的会话不留下任何磁盘内容**，除非其所有者调用 `handle.flush()`……后续每个批次追加行或一个压缩帧，并在 append 完成前 `fsync`；**捕获到写入或同步失败时把文件回滚到之前的字节长度。已提交事件绝不重写。**

**崩溃恢复**（同 README L76）：

> 崩溃后，已存储日志保留**被中断的最终轮次**——已提交前缀中的每条记录都保留下来，由执行恢复的读方通过其写句柄追加合成 closer。**不完整的最终原始行会被丢弃。撕裂的最终 Zstandard 帧只贡献其中完整解码出的 JSONL 记录**；写句柄会截掉撕裂字节，并在第一次新批次之前持久重写这些恢复出的记录。

`dsh-session-persistence-jsonl/lib/index.js` L2895 是这条 warning：

```js
this.ctx.logger.warn(`${this.name}: session "${header.id}" recovered from a torn tail; incomplete tail bytes were discarded`);
```

**检查点策略**（`dsh-session-checkpoint-policy/lib/index.js`，全文 78 行我读完了）挂在三个位置，都**fail-closed**：

```js
// L60-75
ctx.on("llm/stream", ... afterCheckpoint(ctx, session, next));           // 模型请求前
ctx.on("tools/execute", async (exec, next) => {                          // 顶层工具正文前
    if (exec.agent === void 0 || exec.parent !== void 0) return next();
    await ctx.sessions.flush(exec.agent.session);
    if (exec.signal.aborted) return abortedBeforeDispatchResult();
    return next();
});
ctx.on("agent/pre-step", async ({ agent }, next) => { await ctx.sessions.flush(agent.session); return next(); });
```

`afterCheckpoint` 的实现（L26-31）：

```js
function afterCheckpoint(ctx, session, next) {
    return (async function* () {
        await ctx.sessions.flush(session);
        yield* next();
    })();
}
```

文件级 JSDoc 把语义写死了（L17-19、L55-56）：

```js
* Delay construction of the downstream model stream until the complete logged
* request prefix is durable. A checkpoint rejection prevents adapter dispatch.
...
* Checkpoint failures are fail-closed at the model and tool side-effect
* boundaries: the downstream adapter or tool body is not invoked.
```

注意 `tools/execute` 那个 guard 的条件 `exec.parent !== void 0` → `return next()`：**嵌套的 PTC 子派发复用外层已经持久化的调用，不重复打屏障**（L52-53）。

**写者独占**：`README.zh.md` L164 说每会话一个活动写入方，用 `session.lock` 上的非阻塞 flock（Windows 上是该路径派生的命名内核信号量，零文件系统足迹）；崩溃的持有者锁随进程消亡，活着但卡死的持有者会阻塞写入方直到进程退出。

**历史格式的读路径**（同 README L82）：只读 open 单遍解码并迁移但不发布后继；写 open 会准备、按有界分片编码同目录临时文件、**在 Worker Thread 中校验**、复查源修订、以不覆盖方式发布当前后继。**源保持逐字节不变。** 如果源在 preparation 后变了，写 open 失败。

**`dsh-atomic-write` 的边界声明**（`lib/index.js` L10-13、L48-56）值得单列，因为它体现了 DSH 写边界的方式：

```js
* ... `withFileLock` serializes cross-process
* writers of one file through a `wx`-created `<file>.lock` sibling, so a ...
* replaced; readers stay lock-free because the rename commit is atomic. ...
* with exclusive create (`wx`): the open refuses to follow a symlink planted ...
* Crash durability (fsync) is out of scope.
```

**它主动声明自己做不到 fsync 级别的崩溃持久性**——而会话持久化那条路径自己显式做 fsync。

### 5.5 v0 → v4 的迁移链

**版本号**：`SESSION_FORMAT_VERSION = 4`（`dsh-session/lib/types/types.js` L54、`lib/index.js` L56）。catalog 是生成文件（`dsh-session-format-catalog/lib/index.js` L36-37：「GENERATED by `scripts/gen-session-format-catalog.ts`」），它同时带 **5 个 codec** 和 **4 条相邻迁移边**（L40-55），`currentEncoder: releasedV4SessionFormatCodec`。

**链条完整性在模块初始化时校验**（`dsh-session-format/lib/index.js` L118-134）：重复的 fromVersion、缺失的 vN→vN+1、链条不指向 currentVersion、以及「stored Session uses newer format vN; this build writes vM」都会抛错。这正是"启动时校验链条完整无缺口"。

**每级改了什么**（我读了四个包的 README.zh.md 概述与规范节）：

| 边 | 核心变化 | 证据 |
|---|---|---|
| **v0→v1** | **几乎恒等**（只改版本号 0→1），加上有限的历史规范化：`steering/message` → `user/message`；`compact/*` 重命名为 `compaction/*`；移除 `turn/start.trigger`；转换已停用的 `turn/end` reason；添加消息包装层；为旧消息/retry chain/压缩组**补充确定性 id**；移除已停用且重复的 `request/header.header.messagePrefix`。已停用的 `request/header-delta`、`mode/set`、`request/header` fallback reason **使迁移失败** | README L12、L47 |
| **v1→v2** | **事件基数变化**：消费顶层 `assistant/chunk` 事件，**把精确带时间流嵌入匹配的 `assistant/message`**；未被 message 认领的 attempt 在最后一个 chunk 位置变成**仅日志的 `assistant/attempt`**；逐条重映射 seq 与所有已声明的同 Session 引用；**v2 codec 每行只存一个事件**，并从带标记的 `session/end-seed` 推导继承切点（不再存数值 `seedLength`）。也闭合一种旧恢复模式：非空 next-turn 插入后直接出现下一个 `turn/start` 而缺 `turn/end` → 把前一轮记为 interrupted。round-zero goal mutation 变成 `goal/change` | README L12、L46-52 |
| **v2→v3** | **系统提示词提升为消息**：首个 `step/start` 后立即追加空 `system/message`（**即使该步在发出请求前中止**）；每个 `request/header` 处比较 `data.header.system`，变化时在该 header 之前插入 system 消息、恰好替换受保护的头节点；**每个 header 都移除 `data.header.system`，无论是否需要替换**。合成 id 用 SHA-256。PTC 与预设改名（预设标识 `code` → `ptc`；`run_code` 及其 `code` 参数**不改名**）。规范化信封：四种 surface 类型都要求 `surfaceOp`；**仅 assistant 消息禁止 `sourceEventSeqs`**；带 `data.error` 的 `tool/result` 要求其唯一工具结果块带 `isError: true`；**矛盾结果被拒绝，绝不通过添加 `isError` 或删除诊断来修复** | README L12、L66-110 |
| **v3→v4** | **工具结果提升为一等 tool 角色消息**（去掉 V3 的 wrapper）；**消息来源改为生产者所有**（V3 精确的 `plugin` kind 被转换，`plugin` 字段被丢弃，`kind: 'plugin'` 被拒绝）；未知内容标签变成 `plugin:<original-type>`（**再次添加已有前缀，使不同旧名保持不同**）；补齐有明确证据的中断回合（在 `next-turn` inbox splice 紧接 `turn/start` 但缺 `turn/end` 时插入 `reason: {kind:'interrupted'}`）；**追加缺失的父目录事实**（子 Session 证据，空数组显式表示无子级，无绑定则 `createStage()` 拒绝）；`deferLoading` 是 **V4-only**，V3 定义里有它就拒绝迁移 | README L12、L69-186 |

**共同的设计承诺**：每级迁移都**保留源文件**、拒绝时不发布 successor、未知可忽略事件**保持不透明**（v3→v4 给它加命名空间但不解读 payload）。v3→v4 README L120 有一句很典型的措辞：

> 这些名称不会加载或执行插件。

**为什么要逐级**：`dsh-session-format-v3-to-v4/README.zh.md` L12 与 v1→v2 L44 都强调"静态 catalog 直接把 decoder 接到 Stage，**不保留中间事件数组**"——迁移是**流式的、有状态的逐行变换**，不需要把整个日志物化。v1→v2 L44 也说了「不保留 v1 事件数组」。

### 5.6 设计取舍值得学

- **"能不能进模型历史"是类型级可判定的**（surface 事件必须带 `surfaceOp`，日志事件必须不带），而不是靠每个写入点自觉。这类"把不变量编码进类型/校验"的做法比文档约定可靠得多。
- **检查点 fail-closed**：持久化失败时**不调用下游适配器或工具正文**。宁可这次操作不做，也不要做一个没人知道做过的操作。
- **缓存只敢陈旧不敢超前**，而且把这句话写在源码注释里，还给了序号让"陈旧多少"可量化。
- **格式迁移逐级冻结 + 初始化校验链条**：相邻边数量是线性的；缺一个转换器在启动时就暴露，而不是读到老数据才炸；**已发布的读取器不可修改，所以必须冻结**。
- **迁移拒绝而不是猜**：矛盾的工具结果、未审计的成员、未知必需事件一律拒绝并保留源字节。修复错误数据的"聪明"迁移最终会造出无法解释的历史。
- **投影单元必须携带完整状态、不得发裸增量**：这一条让"重放"和"增量订阅"用同一份逻辑，并且让 `Object.is` 引用闸门成为可能的优化。

---

## 6. 子 agent

### 6.1 机制

主包 `dsh-subagent`（3199 行），另有 `dsh-subagent-in-process-driver`、`dsh-subagent-fork-in-process`、`dsh-subagent-spawn-in-process`、`dsh-tool-subagent`、`dsh-tool-subagent-control`。

**形态两种**（`README.zh.md` L57-59）：

> **一次性**子 agent 只运行一次，并以单个结果结算，可附带可选的结构化输出与失败时的安全诊断。启动请求可以通过 `agentOptions` 覆盖子 Agent 的提供方、模型、推理强度与输出 token 上限……**可继续**子 agent 保留持久会话并按顺序接受后续消息：调用方收到稳定的子 agent id、发送相邻 Agent 消息，并可中断当前轮次而不销毁子 agent。工具行的 `backgroundMode` 选择形态（默认 `one-shot`，或在支持的提供方上使用 `continuable`）。

### 6.2 上下文隔离

**隔离手段是"独立 Session + 独立 Cordis scope + 可选 fork 前缀"，不是共享消息数组。**

- **独立会话**：通过 `ctx.agents.create()` 建子 agent，`childSessionMeta` 给它的 header 打上 `{ cwd, agentPreset, parentSession, isSeeded, origin: 'subagent', delegationDepth }`（`dsh-subagent/lib/index.js` L470-481）。
- **preset 从父的 live scope 读，不是从 header 读**。注释解释了为什么（L459-464）：

  > The preset is read from the parent's **LIVE scope chain** rather than from its header, because a parent that switched preset while blank runs on the newer composition and its header still names the older one. **Recording it is what makes a child's history reconstructable: without it a cold read of the child resolves the deployment default and rebuilds turns under a tool set the child never had.**

- **独立 scope 组合**（`applyChildComposition`，L488-509）：先 join 父的 preset，再装子自己的 persona section 与 tool restriction，**都由子的 scope 拥有，因此对父和兄弟不可见**。注释说明了为什么 join 和 per-child 注册必须在**同一次调用**里（L500-505）：「a child that joins no preset sees an empty tool registry and none of its parent's prompt sections... **Taking the parent as a parameter is what makes that omission unrepresentable at the call sites**」。
- **工具限制**：`tools.restrict({allow, deny})` 只能限制继承来的工具，**不会剥掉子 scope 自己注册的结构化输出工具**（`dsh-tools/lib/index.js` L2944-2955 专门解释了这一点）。
- **fork 前缀**：`isSeeded` 决定子是否继承父日志前缀（包括显式空的前缀）。`dsh-session` 的 `buildForkSeed` 复制事件后放继承标记，只为开放步骤补缺失的错误工具结果（`dsh-session/README.zh.md` L68）。
- **一个一致性的细节**：委派范围声明是 runtime-context 贡献而不是 system-prompt section，**理由是让部署的 system prompt 在父与子之间保持统一**（`dsh-subagent/lib/index.js` L483-486）——这跟第 4 节的缓存稳定性是同一个动机。

### 6.3 深度与并发上限

**深度**（`dsh-subagent/lib/index.js` L93-121、L390-405）：

- 父的深度读取：`Math.max(agent.session.header.delegationDepth ?? 0, runtime ?? 0)`（L114）——**持久 header 是单调下限**，JSDoc 说「so a resumed parent cannot delegate as if it were top-level」（L392-393）。
- 子的深度 = 父 + 1，超 `maxDepth` 抛 `SubagentDepthError`（L400-405）。
- **默认 `maxDepth = 1`**（L2822），README L47：「`maxDepth` 默认为 `1`，在委派工具自身未配置深度时提供默认值。工具显式指定的深度（包括 `provider-managed`）优先。**深度 `0` 禁止继承此设置的工具委派；深度 `1` 只允许直接子代理。**」
- 深度**必须跨持久化存活**（`childSessionMeta` 的 JSDoc L456：「the recursion budget that must survive persistence」）。

**并发**：`maxActiveSubagents`，**默认 8**（L2823），README L51 说明它的语义很细：

> 限制通过连续可续接父子关系**共享名额**的存活子代理数……**非可续接父代理建立独立的池，自身不占名额；可续接后代继承该池。** 新建和冷恢复在重建 Agent 前**预占名额**，清理在 handle 释放后归还名额。等待后代的父代理、有待处理收件箱内容的代理以及正在停止的 Activation 仍占名额……**一次性和外部提供方运行不受此限制。** 池的继承不会跨越一次性父代理。

两个配置项都标了 `.volatile()`（L2822-2823），即**运行期可改**；README L53：「调高后已有树可接纳更多子代理；调低后驻留子代理继续运行，使用量降至上限以下前拒绝新接纳」。

### 6.4 怎么传取消

**信号直接贯穿，并用 `{ kind: "parent" }` 标记来源。** `dsh-subagent-in-process-driver/lib/index.js`（L195-225）：

```js
function drivePublishedRun(handle, signal, prompt, childId, boundary, structured) {
    const flags = { cancelled: false };
    const onAbort = () => { flags.cancelled = true; child.cancel({ kind: "parent" }); };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    ...
    finally { signal.removeEventListener("abort", onAbort); ... }
}
```

取消在 `ReactLoopAgent.cancel` 里落成 `turn/end.reason.kind = "parent"`（`dsh-agent-loop/lib/index.js` L736）。`AgentCancelCause` 的 closed union 是 `user` / `parent` / `disposed` / `hook`（L734-744）——**"谁取消的"是一等数据**。

结果结算也区分（L231-245）：`stopReason = cancelled && recorded !== "completed" ? "aborted" : recorded`——**子已经完成的轮次不会被后来的取消改写成 aborted**。

`dsh-subagent/README.zh.md` L193 记录了一个已知缺口：「**取消收敛期间存在唤醒缺口**——中断信号发出后、driver 进入 idle 前被接受的后续消息会保持排队，直到另一条唤醒发送到达。」

### 6.5 失败与恢复语义

README L65-67：

> 需要所选提供方不具备的能力的请求会在启动时明确报错，而不会被静默忽略。**失败的子 agent 运行会返回停止原因**，提供方后端还会附加安全诊断；被取消的请求以 `aborted` 结算。**子 agent 相互隔离：崩溃或行为异常的子 agent 无法破坏父级会话。**

发布语义（README L107）：「成功时运行被发布、所有权转移给调用方；**失败时提供方回滚每个尚未发布的资源**。」目录事件也是（L113）：「失败会释放子级，**不发布补偿性目录事件**。」

### 6.6 设计取舍值得学

- **递归预算必须持久化**，否则 resume 一个子 agent 会让它以为自己还是顶层，深度限制被绕过。这跟"权限不能被恢复绕过"是同一类问题。
- **把"组合"做成一个不可省略的调用**（`applyChildComposition(childCtx, parent, composition)`），而不是两个可分别调用的步骤——注释直接说这是为了"让遗漏在调用点无法表达"。**用 API 形状消除一类 bug，比写文档提醒有效。**
- **计数名额与限制的语义要写清楚到"谁占名额、什么时候归还"**。并发上限最容易被实现成一个模糊的计数器。
- **取消要带来源标记**，而且**不能让迟到的取消改写已完成的轮次**。
- **父只从自己的 projection 读子目录**，不加载子 agent 就能列出子级（README L63：「两条路径都不加载或恢复子级 Agent」）。

---

## 7. 可靠性机制

### 7.1 重试

**策略是提供方所有、由插件执行。** `dsh-llm/lib/index.js` L247-257 的默认值：

```js
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_INITIAL_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 1e4;
const DEFAULT_JITTER_RATIO = .1;
const DEFAULT_RETRYABLE_CODES = Object.freeze([
    EMPTY_RESPONSE_CODE, "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT" ]);
```

两种模式（L263-274）：`normal`（带 `maxRetries` + `retryableCodes`）和 `always`。退避是**指数 + 抖动**（`dsh-llm-retry/lib/index.js` L44-49）：

```js
function localDelay(config, retry, random) {
    const exponent = Math.min(retry - 1, 1024);
    const exponential = Math.min(config.initialDelayMs * 2 ** exponent, config.maxDelayMs);
    const jitter = 1 - config.jitterRatio + 2 * config.jitterRatio * random();
    return Math.min(exponential * jitter, config.maxDelayMs);
}
```

**尊重提供方的 `retry-after`**（L168-172）：如果 `failure.providerRetryAfterMs` 存在且不超过 `maxDelayMs` 就直接用它；超过了则在 `normal` 模式放弃重试，在 `always` 模式退回本地退避。

**重试计划先写日志，再等待**——这是这个包最值得抄的一点（L15-17 JSDoc + L141-148）：

```js
* Provider-routed model-request retry policy on the agent loop's request
* recovery extension point. Each scheduled retry is durable before its cancellable wait.
...
agent.session.append("llm/retry", eventData);
if (!await cancellableDelay(delayMs, fusedSignal)) return;
agent.session.append("llm/retry-started", { retryId, turn, step, retry });
return { kind: "retry" };
```

**重试计数存在投影里，不是内存里**（`llmRetry` projection，L88-107），所以它能跨进程重启保持一致；投影在 `step/start` 或 `turn/end` 时**清空**（L94），即重试预算按步重置。`retryPolicyKey` 把策略序列化成 key（L50-64），所以改策略等于换一条计数链。

**取消**：`cancellableDelay` 用 `signal.addEventListener("abort", ...)` 而不是 `Promise.race`（L68-81）；插件 dispose 时 abort 自己的 lifetime 并 `Promise.allSettled([...active])` drain 活跃操作（L179-183）。

**直接调 `ctx.llm.stream()` 不走重试**——重试挂在 `agent/request-error`，那是 loop 的扩展点。这跟 `dsh-compaction-basic` 的摘要调用（直接 `ctx.llm.stream()`）一致：**摘要失败由压缩自己的路径处理，不消耗对话的重试预算**。

### 7.2 超时

三层，分别归属不同能力（见 3.4 已经展开）：

| 层 | 机制 | 默认 | 出处 |
|---|---|---|---|
| 适配器流空闲 | `idleWatchdog(..., "MESSAGES_IDLE")`，超时抛 `TIMEOUT` | `300_000ms`（5 分钟） | `dsh-llm-deepseek/lib/index.js` L16-17、L2118-2129 |
| 工具声明式 | `deadline(exec.signal, timeoutMs, "TOOL_TIMEOUT")` | **无全局默认**，只有工具声明才生效 | `dsh-tool-call-timeout-policy/lib/index.js` L80、L123-124 |
| shell 类工具 | 服务配置 + 模型可在参数里覆盖 | `120_000ms` | `dsh-bash-local` L71、`dsh-pwsh-local` L142 |

`dsh-timeout` 是共享的算术/融合/分类库，`MAX_TIMER_DELAY_MS = 2147483647`（L27），`clampTimeout` 语义是 `min(requested ?? def, max)`（L43-46）。

**空闲看门狗的意义**：流式响应卡住（连接没断但不发数据）和"模型思考很久"在协议上无法区分，所以用"多久没有**任何**事件（含 heartbeat 注释）"来判定——`onComment: activity` 让 SSE 注释帧也算活跃（`dsh-llm-deepseek/lib/index.js` L1775）。

### 7.3 token 计量

见 2.4：固定密度启发式 `CHARS_PER_TOKEN = 4` + 每块 `BLOCK_OVERHEAD = 4`。用在**压缩阈值判定**（`compactIfNeeded` 的 `meter.measure`）、**修剪的影子价格**（`compaction/prune` 的 `shadowedTokenCount`，`dsh-compaction-tool-result-pruner` L165）、**spill 预算**（`dsh-spill-policy` 的 `estimateContent`）以及**上下文分解投影**。同一份启发式被计量服务和纯投影共用，保证两处数字一致（`dsh-token-meter/lib/index.js` L9-11）。

真实用量另有来源：适配器流里累积 `usage`（`input_tokens` / `output_tokens` / `cache_read_input_tokens` / `cache_creation_input_tokens`，`dsh-llm-deepseek/lib/index.js` L1808-1814），存在 `assistant/message.usage` 上（`dsh-agent-loop/lib/index.js` L1148）。

### 7.4 输出溢出的处理

三条互补路径：

1. **工具结果落盘 + 指针**（`dsh-spill-policy` + `dsh-spill-local`）：见 2.3。
2. **确定性中间修剪**（`dsh-compaction-tool-result-pruner`）：见 2.3。
3. **工具级有界窗口**（`dsh-output-retention`）：库形式，工具自己调。

再加一条**图片专用**的：`dsh-compaction-image-offload` 在 `IMAGE_OFFLOAD_REQUIRED` 时记 `image/offload`，把最老的输入图片标成 `offloaded: true`，之后所有路由对这些出现位置发占位文本（L124-132）。图片是**不可分单元**——`retainContent` 里图片整体保留或整体丢弃，不切一半（`dsh-spill-policy` L53-56）。

### 7.5 其他稳定性机制

- **`dsh-tool-call-timeout-policy` 用错误码做分类作用域**，避免把外层 deadline 的过期误判成自己的（L73-79）。
- **`repeat-tool-reminder` 覆盖"被拒绝的调用"**（L1548-1551）。
- **`dsh-llm-retry` 的 key 包含策略快照**，改配置不会串用旧计数（L50-67）。
- **`dsh-session-checkpoint-policy` 对嵌套 dispatch 不重复打屏障**（L67）。
- **`notifyResult` 隔离观察者故障**（`dsh-tools` L3408-3427）；`notifyResult` 里还有 `Object.freeze(exec)`。
- **工具的 `additionalContexts` FIFO**：工具可以在结果里挂后续上下文，loop 把它们按顺序放进 next-step inbox（`dsh-agent-loop/lib/index.js` L572、L1154）。
- **压缩失败不阻断 turn**（`dsh-compaction-basic` L848-850），只 warn；但**摘要失败要记账**：`compaction/summary-error` waterfall 让后端在记录实际进展后才返回 true（`dsh-compaction/README.zh.md` L84）。

### 7.6 设计取舍值得学

- **重试预算要持久化并且在正确的边界重置**（这里按步重置）。放在内存里的重试计数器在 resume 后会重置，等于没有上限。
- **重试计划先落日志再睡觉**：取消后历史仍与"真的发生过重试"一致，账单和日志能对上。
- **尊重服务端的 `retry-after`，但要有上限**：超过自己的上限就在普通模式放弃（避免一个荒谬的等待），在 always 模式才退回本地退避。
- **卡住检测用"无事件"而不是"总时长"**：流式协议里这两者含义完全不同。把 heartbeat/comment 帧算作活动，避免把健康的慢流误杀。
- **超时后的结果也要是结构化的、可路由的**：`TOOL_TIMEOUT` / `TIMEOUT` 都是稳定 code，能让上层决定重试还是放弃，而不是一句字符串。
- **"输出溢出"至少要有三条职责不同的路径**：立即截断（有界窗口）、落盘 + 指针（可完整取回）、无模型的中间修剪（免费瘦身）。三条的目标不同，不要合成一条。

---

## 8. 没查到 / 存疑

诚实清单。**这些是"我没读到"，不是"DSH 没有"。**

1. **会话日志的绝对根路径**。`root` 是必填无默认的配置项（`dsh-session-persistence-jsonl/README.zh.md` L43），但**决定它取值的部署组合文件不在抽出来的这 250 个包集合里**——`dsh/lib/` 里只有 `bin.js`、`plugin-*.js`、`profile-boot*.js`、`dump-config-*.js`，我 grep `session-logs` / `sessionPersistence` / `sessions` 都没有命中实际的根路径赋值。`dsh-home-paths` 确认了 `~/.dsh` + `DSH_HOME` 这个 home 约定，但**从 home 到 sessions 根的那一跳我没有证据**，所以不写"就在 `~/.dsh/sessions`"。`【没找到】`

2. **`maxSteps` 之类的硬性步数上限**。`dsh-agent-loop/README.zh.md` L219 明确说「没有内置轮次预算」。我只看到 `turn-stopping` 钩子可用于扩展。`【源码明确】`（这条是"确实没有"的明确证据，不是没查到）。

3. **压缩前后 token 数的用户可见报告**。`logResult` 会 log `shadowed N surface nodes ... ~M tokens`（`dsh-compaction-basic` L837），`CompactionResult` 报告 `shadowedTokenCount`；但**面向用户的 `/compact` 报告文案我没读**（`dsh-command-compact` 我没打开）。`【没找到】`

4. **`dsh-timeout` 的 `idleWatchdog` 实现细节**。我读了 `deadline`（L57-60）和文件头注释，**`idleWatchdog` / `timeoutOf` 的函数体我没逐行读**。上面关于 5 分钟空闲超时的结论只到"默认值 + 抛出点"这一层。`【注释提到但没细看】`

5. **`dsh-tools` 的 PTC（program-as-tool-call）模式**。这是个大主题（`run_code`、生成的 TypeScript/Python SDK、`dsh-ptc-runtime*`）。我只读了它的注册边界（`run_code` 保留名、`PTC_ONLY_INSTRUCTION`、`SDK_RENDERERS`、`requirePtcRuntime`）和它在 `executionMode`/`resolveExecution` 里的 collapse 语义。**SDK 渲染、`ptc-dispatch` 的日志协议、权限交互我没有细看。**`【没找到】`

6. **`dsh-user-approval` 的完整决策流程**。我只从 `dsh-tools` 这一侧看到了 `ApprovalOutcome` 的四个取值（`allowed-once` / `rejected` / `cancelled` / `unavailable`）和 denial reason 的映射。**审批 UI、超时、策略来源（`dsh-permission-presets`）我没读。**`【没找到】`

7. **沙箱的 enforcement 实现**。我看到 `dsh-sandbox-policy` / `dsh-sandbox-local` / `dsh-sandbox-windows-acl` / `dsh-fs-sandbox` 这些包存在，`CONTEXT_ORDERS` 里有 `SANDBOX_POLICY: 110`，但**策略解析的具体逻辑和 Windows ACL 的实现我没有读**。第 4 节里关于沙箱的结论只到"它是 runtime context 的一个命名贡献"这一层。`【没找到】`

8. **`dsh-fs-observation-policy` 的"写前必读"规则**。我在任务里被要求关注它，但我**最终没有打开这个包**，所以本笔记里没有任何关于"读之前必须先观测"的结论。`【没找到】`

9. **`agent/pre-step` 决定（decision）的完整字段集**。我只看到 `{ kind: 'reject' }` / `{ kind: 'enter', messages }` 和 `startsRequestSeries`（`dsh-agent-loop` L911-924、L1051）。**是否有其他 kind 或字段我没穷举。**`【没找到】`

10. **包总数**。我数了 `Get-ChildItem -Directory` 的输出（约 246 个目录）。技能材料里说"287 个包"，**我数出来的和它不一致**——可能是它把 `dsh` 外的顶层目录（`cordis`、`cosmokit`、`schemastery` 等 vendor 包）或嵌套 workspace 都算了。**这个数字不要当结论用。**`【存疑】`

11. **`dsh-spawn-in-process` 与 `dsh-fork-in-process` 的区别**。我读了 `dsh-subagent-in-process-driver`，但**没有对比这两个 61 行小包**（`dsh-subagent-fork-in-process` 只有 61 行）。第 6 节的"五种后端"（进程内/ACP/SDK/Codex/Claude Code）来自 README 提及，**我核实的只有进程内这一条路径**。`【注释提到但没细看】`

12. **`dsh-session` 的 `Session.append` 内部校验代码**。我读的是 README 对它的描述（无损 JSON 校验、深冻结、拒绝 `header.system`）和调用点，**`snapshotJsonValue` 的实现与 `append` 的完整分支我没读**。`【注释提到但没细看】`

13. **与 Claude Code 的任何对照**。任务明确要求不要混。**本笔记里所有"CLAUDE.md"的出现都是指 DSH 的指令文件候选名（`dsh-agent-instructions` L17-18），不是对 Claude Code 的引用。**

---

## 附：一句话总结每个问题的答案

1. **turn 生命周期**：driver→turn→step 三层；step = 一次模型请求 + 它引发的工具；turn = 一到多个 step 直到 inbox 无待办；终止靠 `hasPending`、`completed`、`max-tokens`、`blocked`、`aborted`、`error`，**没有内置步数上限**。
2. **上下文管理**：`thresholdRatio 0.8` 触发压力压缩，溢出靠 `CONTEXT_WINDOW_EXCEEDED` 触发恢复；顺序是**先无模型的工具结果修剪，再 LLM 摘要**；压缩只追加标记对 + 一次表层 `replace`，**原文永远留在日志里**；大结果走 spill 落盘 + 精确字节数 + read/grep 指引。
3. **工具运行时**：`tools.register()` 分层注册（Cordis effect），默认**独占**、显式 `isConcurrencySafe` 才并行、上限 10、结果永远按模型顺序提交；失败/参数非法统一变成带稳定错误码的 `isError` tool result；超时协作式（声明 `timeoutMs` + 尊重 signal）；重复调用只在 post-execute 注入提醒**不阻断**。
4. **system prompt**：中心化数值顺序的分层 section 注册表 + `system-prompt/assemble` waterfall；渲染后作为 `system/message` **surface 节点**，能力允许时按 `in-history` **追加**而不是原地替换；时间、运行时上下文、AGENTS.md、委派范围都作为**消息**进历史；工具 schema 与配置进 `request/header`（只写日志、不产生消息）；稳定性靠确定性排序、深冻结、header 继承规则和"无效组合直接抛错"。
5. **会话与事件**：JSONL，`<root>/--<cwd>--/<encoded-id>/session.vN.jsonl[.zstd]`，header 行 + 事件行，当前 v4；58 个已知事件类型；surface 事件必须带 `surfaceOp`、日志事件必须不带；投影是从事件同步折叠的读模型（`apply` 必须同步、必须携带完整状态），持久投影缓存**只敢陈旧不敢超前**；checkpoint 有四种不同含义（持久屏障 / 投影快照 / 摘要标记 / fork 切点），**最容易混**；格式 v0→v4 每级一个冻结包，启动时校验链条完整，每级都带拒绝规则。
6. **子 agent**：独立 Session + 独立 scope（父 preset join + 子自己的 persona/tool restriction），可选 fork 前缀；深度默认 1、可续接并发默认 8、**深度持久化在 header 里以免 resume 绕过**；取消用信号 + `{kind:'parent'}`，已完成的轮次不被迟到的取消改写；失败回滚未发布资源、不发布补偿目录事件。
7. **可靠性**：重试策略提供方所有、指数退避 + 抖动、尊重 `retry-after`、**计划先落日志再等待**、计数存投影按步重置；超时三层（适配器空闲 5 分钟 / 工具声明 / shell 120 秒）；token 用 `chars/4 + 4` 启发式；输出溢出三条路径（有界窗口 / spill 落盘 + 指针 / 确定性修剪）加图片专用卸载；检查点在模型请求和顶层工具正文前 **fail-closed**。
