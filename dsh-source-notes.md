# DeepSeek Harness（DSH）源码技术笔记：安全、扩展与编排机制

> 证据来源：`C:\Users\MR\.dsh-arch-src\@deepseek-ai\`（从 DSH 的 app.asar 抽出的真实源码，287 个包）。
> 读法：每个包的 `README.zh.md`（中文优先）是设计文档，`lib/*.js` 是真实代码（含 JSDoc 设计注释）。

## 证据等级说明

| 标记 | 含义 |
|---|---|
| 【源码明确】 | 我读到了 `lib/*.js` 的真实代码或其文件头 JSDoc 注释，代码就是这么做的 |
| 【注释提到但没细看】 | 只有生成的 `README.zh.md` / README 这么写，我没有在代码里逐行核实 |
| 【没找到】 | 确实没读到（**不等于"没有"**，只表示我没查到） |

**独立交叉验证**：我自己的运行时会话横幅与 DSH 源码里的模板逐字一致，这构成一条独立的"出厂文本"证据：

- 我的横幅：`Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.`
  对比 `dsh-sandbox-policy/README.zh.md` 的 `danger-full-access` 贡献模板 —— 逐字相同。
- 我的横幅：`Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set `sandbox_permissions`).`
  对比 `dsh-user-approval/README.zh.md` 的 `never` 策略贡献模板 —— 逐字相同。
- 我的系统提示里的 skill 目录 `<available_skills>` 与 `dsh-tool-skill/README.zh.md` 的模板逐字相同。
- 我作为子 agent 收到的 `You are a delegated subagent: your permission scope was fixed when you were started...` 与 `dsh-subagent/README.zh.md` 的 `subagent:delegation` 声明逐字相同。

---

## 1. 权限模型

### 机制

**三层概念，分开归属**（这是 DSH 权限设计最关键的一点）：

1. **沙箱模式**（`SandboxMode`）——命令/文件操作允许做什么，三个值：`read-only` / `workspace-write` / `danger-full-access`。归属 `dsh-sandbox-policy`。
2. **审批策略**（approval policy）——敏感操作是否要问人，两个值：`ask` / `never`。归属 `dsh-user-approval`。
3. **权限预设**（preset）——把上面两个旋钮**捆成一个具名选项**给用户选。归属 `dsh-permission-presets`。

**默认值**：沙箱模式**默认 `read-only`**（故障安全默认，要可写必须显式选 `workspace-write`）；审批**默认 `ask`**。二者是**独立的默认**，预设只是给用户一个合并的旋钮。

**升权是一把手枪，只能开一枪**：
- 严格更宽的阶梯是**封闭表**：`read-only` → {`workspace-write`, `danger-full-access`}；`workspace-write` → {`danger-full-access`}。`read-only` 是地板，没有东西能升到它。
- 更宽的模式**只作用于该次调用**，且必须走审批。

**审批怎么走**：
- 服务自己**从不提示人类**。应答者是 `approval/request` waterfall 的监听器；没有最终应答者时请求解析为 `unavailable`，并以拒绝关闭。
- 每次请求 + 结果都写进发起会话的审计日志（`approval/asked` / `approval/decided`），**只写日志**，模型看不到。
- 请求必须处于**尚未结束的轮次内**（轮次是持久日志的提交/回放边界；轮次之间的裸事件与崩溃尾部无法区分）。

**有没有"本会话总是允许"的记忆？——没有。**
`allowed-once` 是结果词汇里唯一的"允许"，**没有 `allow-always`、没有已记住的规则、没有撤销、没有授权存储**。会话级策略只有 `ask` / `never` 两个值。

**拒绝时是静默失败还是明确报错？——明确、结构化、带引导。**
拒绝会抛出结构化错误，工具层渲染为固定标记行 + 升权提示。fs 家族抛 `FS_SANDBOX_DENIED`（进程内围栏准确知道自己拒绝了什么，**不是**从 stderr 猜）。

### 证据

**升权阶梯 + 参数配对 + 拒绝标记**（`dsh-sandbox/lib/index.js`）——【源码明确】

```js
// :30-33
const WIDER_MODES = {
	"read-only": ["workspace-write", "danger-full-access"],
	"workspace-write": ["danger-full-access"]
};
// :42  封闭的目标词汇，绝不把"比组合默认更宽"以外的模式写进 schema
const ESCALATION_TARGETS = ["workspace-write", "danger-full-access"];
// :51-55  参数必须成对
if (sandboxPermissions !== void 0 && justification === void 0)
  throw new Error("invalid escalation: sandbox_permissions requires a justification");
if (justification !== void 0 && sandboxPermissions === void 0)
  throw new Error("invalid escalation: justification is only valid together with sandbox_permissions");
// :64-66
function sandboxDenialMarker(mode) {
	return `[sandbox: file access denied under ${mode} mode]`;
}
// :76-78
return `[sandbox: escalation available — retry this exact ${subject} once with sandbox_permissions
(the narrowest wider mode that suffices) + justification; the approval prompt asks the user]`;
```

文件头 JSDoc 解释了**为什么阶梯在执行时检查而不写进 schema**：`【源码明确】`

```js
// dsh-sandbox/lib/index.js:24-29
* The strictly-wider table: what a call whose effective mode is the key may
* escalate TO. Checked at EXECUTION, never baked into a tool schema — the
* schema's enum is ESCALATION_TARGETS, because schemas are
* registry-global while the effective mode is per-call truth.
```

**审批结果词汇与 fail-closed 编排**（`dsh-sandbox/lib/index.js:99-123`）——【源码明确】

```js
if (mode === effectiveMode) return effectiveMode;          // 重复当前模式：免审批
if (!(WIDER_MODES[effectiveMode] ?? []).includes(mode)) throw new Error(`... is not strictly wider ...`);
if (approval.approver === void 0) throw new Error(`... requires approval, but no approval service is composed`);
const outcome = await approval.approver.request({ agent, toolName, callId,
  reason: `escalate sandbox to ${mode}: ${justification}`,
  displayReason: { en: `Allow this operation with ${mode} permissions: ${justification}`,
                   zh: `允许本次操作使用 ${mode} 权限：${justification}` } });
switch (outcome) {
  case "allowed-once": return mode;
  case "rejected": throw new Error(`the user rejected escalating this ${subject} to "${mode}"; it stays denied, so stop and explain instead of working around it`);
  case "cancelled": throw new Error(`approval for escalating to "${mode}" was cancelled`);
  case "unavailable": throw new Error(`... but no approval channel is available`);
}
```

**fs 围栏的拒绝**（`dsh-fs-sandbox/lib/index.js:157-164`）——【源码明确】

```js
if (mode === "read-only") throw new FsError(`cannot write "${target.displayPath}": file access denied under read-only mode`, "FS_SANDBOX_DENIED");
...
if (!contained) throw new FsError(`cannot write "${target.displayPath}": file access denied under workspace-write mode`, "FS_SANDBOX_DENIED");
```

**默认与解析优先级**（`dsh-sandbox-policy/README.zh.md`）——【注释提到但没细看】

- `mode` 默认 `read-only`：「故障安全默认值是 `read-only`，需要 agent（智能体）可写入工作区的部署必须显式选择 `workspace-write`」。
- `workspaceRoot` 默认 `process.cwd()`，相对值在加载时拒绝。
- 解析优先级：`effective = explicit grant ?? fold(events) ?? deployment default`；运行时切换是往会话日志追加一条 `sandbox/mode` 事件。

**审批策略与"绝不问人"**（`dsh-user-approval/README.zh.md`）——【注释提到但没细看】

- 「`ask`（默认）委托给已组合的应答者；`never` 在交互式分发之前确定性地拒绝每个请求」。
- 「`never` 策略在服务内部、waterfall 分发之前执行，因此之后以 `prepend` 注册的监听器也无法绕过确定性的拒绝」。
- 「**仅存在一次性授权**：结果词汇包含 `allowed-once`，但不含 `allow-always`、已记住的规则、撤销或授权存储」。
- 「没有最终应答者时，请求解析为 `unavailable` 并以拒绝方式关闭；服务自身绝不会提示人类」。
- 「请求不携带工具参数：应答者会看到工具名称、原因和可选调用 id」。

**预设捆绑两个旋钮**（`dsh-permission-presets/README.zh.md`）——【注释提到但没细看】

```yaml
presets:
  workspace-write:    { sandbox: workspace-write,    approval: ask }
  danger-full-access: { sandbox: danger-full-access, approval: never }
defaultPreset: workspace-write
```
- 保留名 `custom`（推导出的非预设状态，**不可被选中**）与 `auto`（Auto review integration）。
- `/permission` 命令切换；切换只追加 `permission/preset`，再通过 `setSandboxMode` / `setApprovalPolicy` 写各旋钮。
- 「配置预设提供未来会话默认值……之后的设置变更绝不会改变现有会话」。

**`dsh-authorization` 不是权限包**——【源码明确：这是命名陷阱，值得单独说】
它的概述是：「让配置 UI 或其他调用方通过**人引导的登录、输入码或回答问题来获取凭据**」。它管的是 OAuth / API key 这类**凭据获取**，与工具权限无关，也不进模型请求（「无，因为授权是配置期与人的对话」）。任务清单把它列在"权限/沙箱"下，实际上它是凭据 seam。

### 设计取舍值得学的地方

1. **把"允许什么"（沙箱）与"要不要问人"（审批）拆成两个独立旋钮，再用预设做 UX 捆绑。** 好处是移除预设服务后，最后一次取值依然生效——策略归属不依赖 UI 便利层。
2. **"重复当前模式免审批、更宽必须审批、更窄直接报错"** 是一条极干净的幂等规则。模型重试同一个调用不会每次都弹窗。
3. **升权参数成对校验（`sandbox_permissions` + `justification`）**：没有理由的审批请求、或没有目标的理由，都是畸形请求，在**执行前**就拒掉。
4. **拒绝文本里直接写恢复指令**（"stop and explain instead of working around it"），把策略拒绝变成模型能自我纠正的信号，而不是死胡同。
5. **审计与模型上下文分离**：审批事件只进日志，模型只看到工具结果。既保证可追溯，又不污染上下文。

---

## 2. 路径边界

### 机制

**核心事实：`dsh-util-workspace-path` 不是边界执行者。** 它是**浏览器安全的显示辅助**——拼接相对路径、缩写主目录、生成标题。它**明确不做 `.` / `..` 规范化，也不访问文件系统**。所以"路径边界"不在那里，别找错地方。

边界由**两个不同的机制**执行，威胁模型不同：

**(a) 进程内 fs 围栏（`dsh-fs-sandbox`）——策略检查，不是内核边界**
- 「规范化后检查包含关系」（canonicalize-then-contain）。
- 有**词法快速路径**（`isLexicallyUnder`），拼写不一致时退化为**遍历祖先、比较文件系统身份（`dev` + `ino`）**——这能识别 Windows 长名/8.3 别名与大小写差异，而不把包含关系削弱成文本近似。
- 目标路径在处理前**立即重新规范化一次**，以缩小"解析到系统调用之间"的 TOCTOU 残留；这个残留被**显式接受**（内核严密边界需要 `openat2` 一类原语，可移植性成本不值）。

**(b) 内核级沙箱（`ctx.shell`）——不可信代码的隔离**
- fs 围栏只处理"可信代码 + 模型控制的路径"；不可信**代码**的隔离归 shell 沙箱。

**可写根怎么定**：`workspace-write` = 「工作区根 + 平台临时区域」。这个含义有**唯一的归属函数** `writableRoots`，被 Seatbelt profile 和进程内 fs 围栏**共享**，所以不会出现"write 工具写不了 /tmp 但 bash 能"的不对称。

**符号链接与 `..`**：
- 根目录**规范化**（`realpathSync.native`）——因为 Seatbelt 匹配解析后的路径（`/tmp` 在 darwin 上就是 `/private/tmp`），按字面拼写授权会一个都匹配不上。
- 解析失败时**原样返回**（缺根匹配不到任何东西 = 保守结果；发明一个 fallback 等于授予调用方从未命名的路径）。
- `fs-local` 用 **realpath 身份**（`targetKey`）做每目标串行化，因此经符号链接到达同一文件的两个路径共享一个身份，写入落在链接目标上而保留链接。
- `fs-local` 的 `config.cwd` **只是解析默认值、不是边界**——「绝对路径和 `..` 可以逃逸」。

**`fs-observation-policy` 是干什么的——不是"只读/可写"，而是"编辑前必须先读"**：
- 它要求 agent **先读取文件**，fs 工具才可覆盖或编辑它。
- 观测状态有三种逻辑状态：**未见** / **确认缺失** / **存在于某个版本**。
- `write` 意图：未见或确认缺失 → `createIfAbsent`；已观测存在 → `replaceIfVersion`（带观测到的版本）。
- `edit` 意图：未见 → 拒绝 `FS_NOT_OBSERVED`；确认缺失 → 拒绝 `FS_NOT_FOUND`；否则以观测版本做比较并交换。
- 文件**自读取后发生变化**（含"变成缺失"）→ `FS_STALE_VERSION`。
- **它本身不做任何文件系统 I/O**：把记录的状态转成提供方的**可选防护**，由提供方执行**原子**新鲜度检查。
- **事件门禁，不是方法服务**：它不注册 `ctx.fsPolicy`，移除它不会破坏 `dsh-tool-fs`（工具直接落到裸提供方）。
- 观测状态**不持久化**，插件 dispose 时丢弃（HMR 安全）；**恢复的会话必须重新读取**。

### 证据

**包含关系检查**（`dsh-fs-sandbox/lib/index.js`）——【源码明确】

```js
// :21-27  词法快速路径
function isLexicallyUnder(path, root, caseSensitive) {
	const comparableTarget = comparablePath(path, caseSensitive);
	const comparableRoot = comparablePath(root, caseSensitive);
	if (comparableTarget === comparableRoot) return true;
	const prefix = comparableRoot.endsWith(sep) ? comparableRoot : comparableRoot + sep;
	return comparableTarget.startsWith(prefix);
}
// :41-65  身份兜底
/**
* Determine whether a canonical target is a writable root or lies beneath it.
* The lexical fast path handles normal canonical spellings. When spellings
* differ, walk the target's existing ancestors and compare filesystem identity
* with the root; this recognizes Windows long-name/8.3 aliases and casing
* without weakening containment to a textual approximation.
*/
async function isPathUnder(path, root, caseSensitive = process.platform !== "win32") {
	if (isLexicallyUnder(path, root, caseSensitive)) return true;
	const rootInfo = await statIfPresent(root);
	if (!rootInfo) return false;
	let ancestor = path;
	while (true) {
		const ancestorInfo = await statIfPresent(ancestor);
		if (ancestorInfo && sameIdentity(ancestorInfo, rootInfo)) return true;   // dev + ino
		const parent = dirname(ancestor);
		if (parent === ancestor) return false;
		ancestor = parent;
	}
}
```

**威胁模型自述**（`dsh-fs-sandbox/lib/index.js:68-94` 文件头 JSDoc）——【源码明确】

```js
* The fence is a policy check in TRUSTED code over a MODEL-CONTROLLED path,
* NOT a kernel boundary — the operations are the seam's own (open, rename),
* and only the target path is untrusted, so canonicalize-then-contain is the
* complete answer to this surface. ... The residual
* TOCTOU (an ancestor symlink swapped between the containment re-check and the
* syscall) is narrowed by re-canonicalizing immediately before delegating and
* is accepted for this threat model.
```

**可写根的唯一归属 + 规范化**（`dsh-sandbox/lib/index.js`）——【源码明确】

```js
// :126-139 文件头 JSDoc（节选）
* The writable-root derivation shared by every enforcement dialect that
* expresses a mode as a canonical allow-list: `workspace-write` means "the
* workspace root plus the platform temp areas", and this module is that
* meaning's one home. The Seatbelt profile ... and the in-process filesystem fence
* ... both derive their allow-list here, so "the
* write tool cannot write /tmp but bash can" asymmetries cannot arise between
* them.
// :150-156
function canonicalPath(path) {
	try { return realpathSync.native(path); }
	catch { return path; }   // 缺根匹配不到任何东西 = 保守结果
}
// :166-173
function writableRoots(policy) {
	if (policy.mode !== "workspace-write") return [];
	return [...new Set([policy.workspaceRoot, "/tmp", tmpdir()].map(canonicalPath))];
}
```

**观测策略的门禁逻辑**（`dsh-fs-observation-policy/lib/index.js`）——【源码明确】

```js
// :3-10 文件头
* Event-only filesystem observation policy; it registers no service. A weak owner/target map
* records every authoritative presence/absence observation, single-slot intent listeners derive
* guards from that state, and the provider performs the atomic freshness/no-clobber check.
// :47-58
* Decide the write intent: unseen or confirmed absent ⇒ `createIfAbsent`;
* confirmed present ⇒ `replaceIfVersion` at the observed version.
writeIntent(target, actor) {
	const owner = this.owner(actor);
	const prior = owner ? this.get(owner, target.targetKey) : void 0;
	return prior?.kind === "present"
		? { kind: "replaceIfVersion", version: prior.version }
		: { kind: "createIfAbsent" };
}
// :22  WeakMap 弱持有，会话被回收即释放状态
observed = /* @__PURE__ */ new WeakMap();
```

**显示工具明确不做规范化**（`dsh-util-workspace-path/README.zh.md`）——【注释提到但没细看】

> 「**路径解析仅处理字面值**——它识别 POSIX 绝对路径、Windows 盘符路径和 UNC 路径，拼接相对路径时保留 Workspace 路径的分隔符，但**不访问文件系统，也不规范化 `.` 与 `..` 路径段**。」

**`fs-local` 不是边界**（`dsh-fs-local/README.zh.md`）——【注释提到但没细看】

> 「`config.cwd` 只是解析默认值，不是约束边界：绝对路径与 `..` 都可以逃逸它。」
> 「**Realpath 身份。** `targetKey` 是文件的 `realpath`，因此经符号链接到达同一文件的两个输入路径共享一个身份，写入落在链接目标上，同时保留链接。」

**观测状态不持久**（`dsh-fs-observation-policy/README.zh.md`）——【注释提到但没细看】

> 「该记录的持久化工作延期处理，因此恢复的会话必须重新读取文件，才能执行防护写入与编辑。」
> 「授权依据是版本新鲜度，而非视图完整性：任何窗口读取都会授权对未变文件执行全文件覆盖，这有意弱于完整视图规则。」

### 设计取舍值得学的地方

1. **"规范化后检查包含，并在交给系统调用前立刻再规范化一次"**——承认 TOCTOU 残留、显式记录并接受，而不是假装它是内核边界。这种"把威胁模型写进注释"的习惯非常值钱。
2. **可写根有唯一的归属函数，被内核 profile 和进程内围栏共享。** 否则两个执行族必然漂移，产生"bash 能写的目录 write 工具不能写"的鬼故事。
3. **词法快速路径 + 文件系统身份兜底**：既快又不会被 Windows 8.3 别名/大小写骗过。纯文本 `startsWith` 是这类检查最经典的漏洞。
4. **编辑前必须先读，且用版本令牌做原子新鲜度检查。** 这防的是"模型基于陈旧视图全文件覆盖"——比"读一下再写"的检查-使用竞态强得多。
5. **观测策略是事件插件而非服务方法。** 移除它工具仍能工作（退化为无防护），不会因服务注入缺失而炸掉整条工具链。

---

## 3. 沙箱

### 机制

**runner 链按平台优先、探测其次**（`dsh-sandbox-local`）：
- `linux`：`bwrap` → Landlock
- `darwin`：Seatbelt（`sandbox-exec`）
- `win32`：ACL 受限令牌 runner

唯一候选直接选、不探测；竞争候选按链序各做一次功能探测，**首个可用结论在提供方生命周期内缓存**。没有链 / 探测全失败 → `confine()` 拒绝。

**Windows 上具体怎么做（`dsh-sandbox-windows-acl`）——不是 AppContainer，也不是容器，而是"受限令牌 + DACL 授权 + Low 完整性标签"**：

1. 把调用者令牌复制为 **`WRITE_RESTRICTED` 受限令牌**，其 **restricting SIDs** 携带彼此独立的能力 SID：工作区能力 SID + 私有临时目录能力 SID。
2. 令牌**降级为 Low 完整性**。
3. Windows 做**两次访问检查**（正常 SID + restricting SID），**两次都通过**才授予写类访问；同时内核强制完整性检查拒绝对未标 Low 的对象做写类访问。
4. **为什么还需要额外一招**：Windows 也可以**依据父目录的 `FILE_DELETE_CHILD` 权限**批准写入/删除，而这项权限**不需要任何 restricting SID 副署**。所以只做交叉检查的令牌能删掉另一个授权根目录内的文件（那里的 Low 标签恰好能通过完整性检查）。因此每次授权还**向 world SID 拒绝 `FILE_DELETE_CHILD`**，使能力 ACE 的 DELETE 位成为授权根内唯一的删除授权来源，并在同一次 `SetNamedSecurityInfoW` 调用中把该目录标记为 Low。
5. **保活组必须存在**：两种模式的 restricting 列表都含（登录 SID + Everyone）。没有它，「早期 DLL 初始化会以 `0xC0000142` 死亡、CNG 会让 pwsh 以 `0xE0434352` 崩溃」。
6. **SID 派生**：工作区 SID 由规范工作区路径**确定性派生**（`workspaceWriteSid`）→ 每台机器每工作区只物化一次 ACE，后续每次会话/调用/重启都命中"精确 ACE / 精确拒绝 / 精确标签"跳过。私有临时目录则**随机新建**，SID 从该路径派生 → 各会话共享工作区权限，但不继承彼此的临时目录权限。

**权限不足时是降级还是拒绝？——拒绝（fail-closed）。**
- 「`init()` 在任何 Win32 失败时抛出——子进程绝不会不受限制地 spawn。」
- 没有后端能强制执行所请求的模式 → `SANDBOX_UNAVAILABLE`，**不是**不受限制运行。
- **唯一的"降级"是平台级 fallback**（macOS / 旧 systemd / 无原生 Windows 支持 → detached PGID + `taskkill` 或终端会话观察），而且**只告警一次**；且「native 路径可能已经启动命令后，本提供方绝不会通过 fallback 重放该命令」。

**沙箱模式和权限模式是什么关系？——是两个正交的旋钮，但都影响同一件事的"哪一侧"**：
- 沙箱模式决定**命令能不能做**（内核/ACL 层，管不可信**代码**）。
- 权限模式（审批）决定**要不要问人**（策略层）。
- 预设只是把两者捆成一个 UI 选项。**预设不改变执行语义**：沙箱、审批各自保留自己的值。
- fs 围栏（进程内）与 shell 沙箱（内核）**共享同一份逐调用策略**——「工具层把调用会话的模式与工作区根目录解析为与 bash runner 收到的相同策略，因此文件系统与 shell 两个能力族绝不会约束到不同根目录」。

**强制执行完整度是"报告的事实，而非承诺"**：`full` / `partial`。Windows ACL 档与较旧 Landlock ABI 是当前的两个 `partial` 情形；「需要绝对边界的消费方可以拒绝或向上暴露它们」。

### 证据

**Windows runner 的契约与 fail-closed**（`dsh-sandbox-windows-acl/lib/runner.js:6-52`）——【源码明确】

```js
/**
* The windows-acl confinement runner: the argv-prefix wrapper the sandbox
* seam spawns in place of the caller's command. It creates the
* WRITE_RESTRICTED token with the workspace write-SID allowlist, spawns the
* wrapped argv under it with the CALLER'S stdio inherited (bytes flow
* straight through), mirrors the child's exit code, and revokes its temp
* grant on exit (workspace ACEs stay standing as the reuse cache).
...
* Failure contract: every runner-side failure (bad args, missing
* directories, token/grant/spawn errors) prints `windows-acl-run: <detail>`
* to stderr and exits 127 — the seam's RUNNER_FAILURE_RULES matches that
* signature. The child is NEVER spawned unrestricted.
*/
const RUNNER_SIGNATURE = "windows-acl-run";
const RUNNER_FAILURE_EXIT = 127;
```

```js
// :110-120  fail-closed 的目录与参数校验
function requireDirectory(label, path) {
	if (!existsSync(path) || !statSync(path).isDirectory()) fail(`${label} is not an existing directory: ${path}`);
}
const seamManaged = parsed.writeSid !== void 0 || parsed.tempWriteSid !== void 0;
if (parsed.mode === "read-only" && seamManaged) fail("read-only does not accept --write-sid or --temp-write-sid");
if (parsed.mode === "workspace-write" && parsed.writeSid === void 0 !== (parsed.tempWriteSid === void 0))
  fail("workspace-write requires --write-sid and --temp-write-sid together");
if (parsed.mode === "workspace-write") assertTempRootOutsideWorkspace(parsed.workspace, parsed.temp);
```

```js
// :143-156  构造沙箱 + 改写 TMP/TEMP 到私有目录
sandbox = new AclSandbox({
	writableDirs: parsed.mode === "workspace-write" ? [parsed.workspace] : [],
	tempDir: privateTempDir, mode: parsed.mode,
	...writeSid === void 0 ? {} : { writeSid },
	...privateTempSid === void 0 ? {} : { tempWriteSid: privateTempSid },
	manageDacls: !seamManaged
});
await sandbox.init();
...
if (api.setEnvironmentVariableW("TMP", privateTempDir) === 0) fail(`SetEnvironmentVariableW TMP failed (Win32 ${api.getLastError()})`);
```

**令牌机制的完整解释**（`dsh-sandbox-windows-acl/README.zh.md`，机制章节）——【注释提到但没细看】

> 「调用者令牌被复制为 `WRITE_RESTRICTED` 受限令牌，其 restricting SIDs 携带彼此独立的工作区与私有临时目录能力，该令牌还会被降级为 Low 完整性。Windows 执行两次访问检查——先对正常 SID，再对 restricting SID——并且只在两次检查都通过时才授予写类访问……写 SID 交叉检查只覆盖对象自身的那次访问检查：Windows 也可以依据父目录的 `FILE_DELETE_CHILD` 权限批准写入或删除，而这项权限不需要任何 restricting SID 副署，因此只带交叉检查的令牌不仅能删除其环境用户 SID 所控制的任何文件，还能删除**另一个授权根目录**内的文件……所以每次授权还会向 world SID 拒绝 `FILE_DELETE_CHILD`。」

> 「保活组（登录 SID + Everyone）在两种模式下都存在：没有它，早期 DLL 初始化会以 `0xC0000142` 死亡、CNG 会让 pwsh 以 `0xE0434352` 崩溃。」

> 「Authenticated Users 在两种列表中都不存在——WMI 命名空间安全检查失败（`0x80041003`），因此 CIM cmdlet 与 `Get-ComputerInfo` 在所有受限模式下都不可用，且 C:\-root 树创建逃逸被关闭。INTERACTIVE/LOCAL 同样不存在：宿主的 Public 树向 INTERACTIVE 授予写权限，因此 Public 写入被拒绝。」

**runner 选择与 fail-closed**（`dsh-sandbox-local/README.zh.md`）——【注释提到但没细看】

> 「选择按平台优先、探测其次：每个平台都有 runner 链（`linux`：`bwrap` 再 Landlock；`darwin`：Seatbelt；`win32`：ACL 受限令牌 runner）。唯一候选直接选择、不探测；竞争候选按链序各执行一次功能探测，首个可用结论在提供方生命周期内缓存。」

> 「不受支持的平台或不可用的 runner 会拒绝执行：`confine()` 以 `SANDBOX_UNAVAILABLE` 拒绝 并列出该平台的 runner 选项。」

**Job Object 原语**（`dsh-win32-process/lib/index.js`）——【源码明确】

```js
// :5
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 8192;
// :231,245,248  仅有的可复用 Koffi 绑定表之一
createJobObjectW:       bind(kernel32, "CreateJobObjectW", PVOID, [PVOID, "str16"]),
assignProcessToJobObject: bind(kernel32, "AssignProcessToJobObject", "int", [PVOID, PVOID]),
terminateJobObject:     bind(kernel32, "TerminateJobObject", "int", [PVOID, "uint32"]),
// :539-541
if (isNullPtr(job)) throwLastError(api, "CreateJobObjectW");
information.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
// :665
throwWin32(api, "AssignProcessToJobObject", win32Code, `pid ${info.dwProcessId}`);
// :749
if (api.terminateJobObject(job, exitCode) === 0) throwLastError(api, "TerminateJobObject");
```

**求解的 `partial` 边界**（`dsh-sandbox-local/README.zh.md`）——【注释提到但没细看】

> 「该档报告 `partial` 强制执行，因为 NTFS 硬链接会把同一文件对象别名为多个路径、读取仍不受限，且被其他 AppContainer 工具以包 SID 标记过的目录树对 Low 完整性子进程不可读。」

### 设计取舍值得学的地方

1. **不是"上容器"，而是在共享内核/文件系统的前提下用 OS 原生能力做"写侧"隔离。** 文档坦诚指明这只能做文件操作，网络/进程/系统调用不在词汇内——**不假装自己更强**。
2. **"两次访问检查都通过才授予"这个模型有一个真实的反直觉漏洞（父目录 DELETE_CHILD），DSH 不但发现了还补了第二道拒绝，并把推理过程写进注释。** 这是安全工程里最值得学的一类记录。
3. **fail-closed 贯穿到底**：init 失败不 spawn、无 runner 不 spawn、参数不配对不 spawn。宁可命令跑不了，也绝不无限制跑。
4. **能力 SID 的派生策略体现复用与隔离的权衡**：工作区 SID 确定性派生 → ACE 每机器每工作区只物化一次（省掉每次供应重传整棵 ACL 树）；临时 SID 随机 → 会话间不继承。
5. **`full` / `partial` 作为报告事实**，让上层自己决定是否接受降级，而不是悄悄把"部分管辖"说成"完全管辖"。
6. **诚实地列出残留**：常驻 Low 标签会向同用户的其他 Low 完整性进程放宽该目录树，且生命期长于 DSH——这种"我的隔离有已知代价"的披露比任何营销式描述都可信。

---

## 4. 执行层

### 机制

**命令怎么起的**：
- bash / pwsh 用**显式 argv**（不是 shell 字符串拼接）；shell 工具拥有自己的 schema。
- `dsh-subprocess` 定义抽象 seam，`dsh-subprocess-local` 提供本地实现。
- **平台分级**：
  - **Linux 普通命令与终端** → 临时 **user-systemd scope**（`systemd-run --expand-environment=no`）。
  - **Windows 普通命令** → **私有 Job runner**：`CREATE_SUSPENDED` 创建 target → 加入 unnamed kill-on-close Job → **分配后才恢复**。目标代码绝不在 Job 分配前执行。
  - **macOS / 旧 systemd / 无原生 Windows** → detached 进程组 + `taskkill` 或终端会话观察（**只告警一次**）。
- Linux 走**一次性 exec bootstrap**：scope 内恢复 cwd/env、解析可执行文件、清除 fd 0-2（及 fd 7）的 close-on-exec 标记，再以原始 argv 进入 libc `execve()`（同一"stdin 直通、进程身份不变"的思路）。
- Windows runner 用 **CRT 描述符表**：隔离 runner 的 fd 0-2，fd 3 留给 IPC，fd 4-6 承载 target stdio，fd 7 是控制管道。

**怎么杀掉整棵进程树（重点）**——三套机制，按平台和是否"原生受管"分：

| 场景 | 机制 | 具体做法 |
|---|---|---|
| Windows **原生受管**（普通命令） | **Job Object** | runner 唯一持有 Job handle；终止 = 向 runner 发 `{type:"terminate"}` → runner 调 `TerminateJobObject`；或直接关掉唯一的 Job handle 触发 `KILL_ON_JOB_CLOSE` 杀死所有成员 |
| Windows **fallback**（终端、无原生支持） | **`taskkill` 命令** | `spawnSync("taskkill", ["/PID", pid, "/T", "/F"], {stdio:"ignore", windowsHide:true})` |
| POSIX | **进程组** | `process.kill(-pid, sig)`（负 PID = 整个进程组）；失败时退化为 `child.kill(sig)` |

**关键细节**：Windows 上没有 POSIX 进程组，DSH 把 shell pid 当作**伪进程组**，而所有真实信号都走 `taskkill` 打到**整个控制台树**。

**超时怎么管**：
- 统一在 `dsh-timeout`：`clampTimeout`（校验 + 夹到后端上限）、`deadline`（`AbortSignal.any` 融合上游取消与本地 timer）、`timeoutOf`（带**作用域 code** 分类，避免嵌套时把外层超时误读为本地超时）、`idleWatchdog`（只在迭代器 `next()` 未完成时计时）。
- **`deadline` 只负责通知**：调用方必须自己接入终止机制。「让 promise 与 timer 竞速，会在子进程或套接字仍在泄漏时就让工具调用完成。」
- 子进程层：`graceMs` 默认 **3000ms**，流程是 **SIGTERM → 等 graceMs → SIGKILL**。
- 工具调用层：`dsh-tool-call-timeout-policy` 在 `tools/execute` 上按工具**自己声明的** `timeoutMs` 设截止时间；**协作式，绝不硬终止**；随附的 `bash`/`read`/`write`/`edit` **有意不声明**超时。
- 文件 IO **不设时限**：「文件 IO 不设时限地运行，因为截止时间会中止操作系统仍会完成的工作。」

**输出怎么限量和落盘**：
- 内存里保留**有界尾部**（错误与最终结果通常聚集在末尾）：`maxOutputBytes` 默认 **64000 字节（64e3）**。
- 配置了 `spill` 上限时，把**完整流**追加到 OS 临时目录下**每进程私有目录**中的私有文件。
- bash/pwsh 的 `maxSpillBytes` 默认 **64 MiB**。
- 单条流大于 spill 上限 → **丢弃不完整的 spill**，只返回带截断标记的尾部。
- spill **尽力而为**：无法打开/追加（`EACCES`/`EMFILE`/`ENOSPC`/目录被清理）→ 丢弃该 spill、记一条 `error`、继续收集内存尾部，结果带截断标记且**没有** spill 路径。

**编码怎么处理**——【源码明确】，这是 Windows 上一个具体的坑：
- 子进程收集器把输出字节按 **UTF-8** 解码。
- 但 **Windows PowerShell 5.1（最后的可执行文件回退）默认写 console/OEM 代码页**，会弄乱非 ASCII 输出；pwsh 7 默认 UTF-8 不受影响。
- 解法：**每条命令前置一段编码前导**，把 `[Console]::OutputEncoding` 和 `$OutputEncoding` 都钉成**不带 BOM 的 UTF-8**。语句挂在第 1 行并使用 `; ` 分隔，**以保持 PowerShell 错误行号准确**。

### 证据

**Windows 进程树终止（两个函数）**（`dsh-subprocess-local/lib/runner-launch-B2zsQ1Dz.js`）——【源码明确】

```js
// :156-168  终端/探测器用的形态：SIGKILL 才加 /F
/** Terminate one Windows process tree with taskkill, contained like POSIX group signalling. */
function taskkillTree(pid, force) {
	if (pid <= 0) return;
	spawnSync("taskkill", ["/PID", String(pid), "/T", ...force ? ["/F"] : []],
		{ stdio: "ignore", windowsHide: true });
}
// :717-735  fallback 拆除用的形态：总是 /T /F
/**
* Terminate one Windows process tree with `taskkill /T /F`. Contained like
* POSIX group signalling — delivery races tree exit, so an absent tree, a
* nonzero status, or a missing taskkill binary must not break idempotent
* teardown.
*/
function taskkillProcessTree(pid) {
	if (pid === void 0 || pid <= 0) return;
	spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
}
// :736-758  平台分派
/**
* Signal a detached process tree with platform-correct semantics: POSIX
* signals the negative process-group id and falls back to the direct child
* when the group is gone; Windows terminates the tree via taskkill (any
* signal value force-terminates — Node maps signals to TerminateProcess).
*/
function signalTree(platform, pid, sig, child, taskkill) {
	if (pid === void 0) return;
	if (platform === "win32") { taskkill(pid); return; }
	try { process.kill(-pid, sig); }
	catch {
		try { child.kill(sig); } catch {}
	}
}
```

**伪进程组说明**（同文件 `:111-117`）——【源码明确】

```js
/**
* Windows {@link ProcessInspector}. The shell pid stands in for a foreground
* process group: it is a stable pseudo-group that lets the prompt-marker
* readiness path compare foreground identities, while every actual signal
* targets the console-wide tree through taskkill (SIGINT is delivered by the
* terminal handle as a `\x03` input write and never reaches this layer).
*/
```

**存活判定与 PID 复用防护**（同文件 `:708-716, 797-844`）——【源码明确】

```js
/**
* Liveness-poll cadence for tree-exit waits. The timer stays ref'd: an
* awaited teardown must keep the event loop alive until the tree really
* exits, or the parent can exit while claiming quiescence and orphan the
* survivors it promised to reap.
*/
function sleepTick() { return setTimeout$1(15); }
...
const alive = () => {
	if (stopped || pid === void 0) return false;
	if (platform === "win32") return child.exitCode === null && child.signalCode === null;
	try {
		process.kill(-pid, 0);
		if (directSettled && platform === "linux" && linuxGroupHasLiveMembers(pid) === false) return false;
		return true;
	} catch (error) {
		const code = error.code;
		if (code === "ESRCH") return false;
		if (code === "EPERM") return true;
		return child.exitCode === null && child.signalCode === null;
	}
};
...
terminateForHostExit: () => { if (stopped) return; signalTree(platform, pid, "SIGKILL", child, taskkill); }
```

**Windows Job runner（唯一持有 Job handle）**（`dsh-subprocess-local/lib/runner.js`）——【源码明确】

```js
// :4 导入
import { Win32Error, closeHandleChecked, isJobEmpty, loadWin32ProcessBindings,
         pollProcessExit, spawnCurrentTokenJobProcess, terminateJob } from "@deepseek-ai/dsh-win32-process";
// :274-281
terminateOwnedJob() {
	const job = this.jobHandle;
	if (job === void 0) return;
	this.internals.terminateJob(this.api, job, 1);
}
// :298-300  Job 空了才算完
if (this.jobHandle !== void 0 && this.internals.isJobEmpty(this.api, this.jobHandle)) {
	this.internals.closeHandleChecked(this.api, this.jobHandle, "ordinary process Job");
	this.jobHandle = void 0;
}
// :19-27  Win32 错误码 → Node errno（让上层能用熟悉的 code 分支）
const WINDOWS_SPAWN_ERROR_CODES = new Map([[2,"ENOENT"],[3,"ENOENT"],[267,"ENOENT"],[5,"EPERM"],[193,"EFTYPE"],[740,"EACCES"]]);
```

**父侧发终止指令**（`dsh-subprocess-local/lib/index.js`）——【源码明确】

```js
// :582-587
/**
* Launch one target through a runner that uniquely owns its Job handle.
*/
// :551-563  signal → 向 runner 发 IPC
signal(_signal, cancellationReason) {
	...
	if (this.terminationSent || !this.runner.connected) return;
	this.terminationSent = true;
	try { this.runner.send?.({ type: "terminate" }, (error) => {
		if (error === null || this.directResultType() !== void 0) return;
		this.failInfrastructure(error); this.terminateForHostExit();
	}); } catch (error) { this.failInfrastructure(error); this.terminateForHostExit(); }
}
// :575-579  最后手段：直接杀掉 runner 进程 → 其唯一 Job handle 关闭 → KILL_ON_JOB_CLOSE 杀死全树
terminateForHostExit() { try { this.runner.kill("SIGKILL"); } catch {} }
// :940-944  SIGTERM → graceMs → SIGKILL
kill("SIGTERM", cancellationReason);
...
	kill("SIGKILL");
}, spec.graceMs);
// :1062-1064
})), this.graceMs, { kind: "timeout" });
	owner.signal("SIGKILL");
```

**超时与输出默认值**（`dsh-bash-local/lib/index.js`）——【源码明确】

```js
// :28-31
/** Default SIGTERM→SIGKILL grace period (the `graceMs` config; matches OpenCode's 3s). */
const DEFAULT_GRACE_MS = 3e3;
/** Default per-stream spill cap (the `maxSpillBytes` config). */
const DEFAULT_MAX_SPILL_BYTES = 64 * 1024 * 1024;
// :73-75  schema 默认
maxOutputBytes: z.number().default(64e3).volatile(),
maxSpillBytes:  z.number().default(DEFAULT_MAX_SPILL_BYTES).volatile(),
graceMs:        z.number().default(DEFAULT_GRACE_MS).volatile()
// :106-120  显式 argv + spill + 分离的 stdout/stderr 收集
spawnSpec(spec, argv, stdoutMaxBytes, signal) {
	...
	spill: { maxBytes: this.config.maxSpillBytes.get() },
	argv,
	stderr: collect(this.config.maxOutputBytes.get()),
	graceMs: this.config.graceMs.get(),
```

**环境清洗**（`dsh-subprocess/lib/index.js`）——【源码明确】

```js
// :32
const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i;
// :35-41  JSDoc
* `DSH_*` names — the canonical base every harness child starts from. `PATH`,
* ... credential or current `DSH_*` fact goes through the spec's explicit `env`,
* ... would otherwise survive and read back as `$env:DSH_*` in the child;
// :50-52
function scrubbedParentEnv() {
	for (const [key, value] of Object.entries(process.env))
		if (value !== void 0 && !SENSITIVE_ENV_PATTERN.test(key) && !key.toUpperCase().startsWith("DSH_")) env[key] = value;
```

**编码前导**（`dsh-pwsh-local/lib/index.js`）——【源码明确】

```js
// :87-91  环境覆盖
const ENV_OVERRIDES = { NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat" };
// :92-100
/**
* UTF-8 output pinning prepended to every command. The subprocess collector
* decodes output bytes as UTF-8, but Windows PowerShell 5.1 (the last-resort
* executable fallback) writes the console/OEM code page by default, which
* garbles non-ASCII output; pwsh 7 defaults to UTF-8 and is unaffected. The
* statements ride on line 1 after `; ` separators so PowerShell error line
* numbers stay accurate.
*/
const ENCODING_PREAMBLE = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ";
```

**受信 `DSH_*` 命名空间**（`dsh-shell-env/lib/index.js`）——【源码明确】

```js
// :19-30  保留键
const DSH_SHELL_KEY = `${DSH_ENV_PREFIX}SHELL`;
const DSH_SESSION_ID_KEY = `${DSH_ENV_PREFIX}SESSION_ID`;
const DSH_PROFILE_KEY = `${DSH_ENV_PREFIX}PROFILE`;
const DSH_PROFILE_DIR_KEY = `${DSH_ENV_PREFIX}PROFILE_DIR`;
const RESERVED_BASH_ENV_KEYS = new Set([DSH_HOME_ENV, DSH_SHELL_KEY, DSH_SESSION_ID_KEY, DSH_PROFILE_KEY, DSH_PROFILE_DIR_KEY]);
// :32-33  JSDoc
* Registry (`ctx.shellEnv`) for trusted, per-execution `DSH_*` variables.
* The namespace is rebuilt for every model shell call: ambient `DSH_*` values ...
// :64-65  冲突明确报错，不静默覆盖
throw new Error(`bash env contributor "${contributor.name}" declared invalid key "${key}"`);
if (RESERVED_BASH_ENV_KEYS.has(key)) throw new Error(`... cannot own reserved key "${key}"`);
// :86-93  内置事实
[DSH_HOME_ENV]: this.dshHome, [DSH_SHELL_KEY]: "1"
if (execution.agent !== void 0) values[DSH_SESSION_ID_KEY] = execution.agent.session.header.id;
```

**时间与分类**（`dsh-timeout/README.zh.md`）——【注释提到但没细看】

> 「该信号只负责通知：调用方必须接入自己的终止机制——把 `d.signal` 传给 `fetch`，或监听 `abort` 并杀死子进程。让 promise 与 timer 竞速，会在子进程或套接字仍在泄漏时就让工具调用完成。」

> 「本地文件 `read`/`write`/`edit` 不接受 `timeoutMs`：文件 IO 不设时限地运行，因为截止时间会中止操作系统仍会完成的工作。」

**进程所有权选择**（`dsh-subprocess-local/README.zh.md`）——【注释提到但没细看】

> 「每次 spawn 都为信号发送与完全停稳选择同一个 owner。受支持的 Linux 普通命令与终端启动使用临时 user-systemd scope，受支持的 Windows 普通命令使用由 helper 持有、关闭时终止成员的 Job。macOS、旧版或不可用的 user-systemd，以及不可用的 Windows 原生支持使用既有 detached 进程组、`taskkill` 或终端会话观察，并只告警一次。native 路径可能已经启动命令后，本提供方绝不会通过 fallback 重放该命令。」

> 「fallback 进程身份携带启动时间，因此清理绝不会跟随 PID 复用。」

> 「spill 文件以 `0600` 权限、`O_EXCL` 与随机名称在 `0700` 每进程目录下创建，可抵御共享临时目录中的符号链接植入」

> 「Windows 终端信号是控制台级的——SIGINT 以 `\x03` Ctrl-C 输入写入投递，由 conhost 转为控制台级 CTRL_C 事件；SIGTSTP 与 SIGHUP 被拒绝（不可用）；不带 `/F` 的 `taskkill` 无法终止控制台进程，因此拆卸的 TERM 档是 `/F` 升级前的宽限等待。」

**Win32 原语细节**（`dsh-win32-process/README.zh.md`）——【注释提到但没细看】

> 「进程创建在目标代码运行前设置 `STARTF_USESHOWWINDOW` 和 `SW_HIDE`。它保留控制台继承，不添加可能导致受限令牌下 DLL 初始化失败的 `CREATE_NO_WINDOW` 或 `CREATE_NEW_CONSOLE`。」

> 「`spawnInheritedJobProcess()` 创建一个 kill-on-close Job，临时把当前 stdio 句柄设为可继承，以 suspended 状态创建 restricted child，把它分配给 Job，再恢复初始线程。**目标代码不会在 Job 分配前运行**」

> 「**restricted-token null 环境** — `CreateProcessAsUserW` 沙箱原语传入 null 环境块，并先通过 `SetEnvironmentVariableW` 建立改动，因为经 Koffi 传入显式环境块会以 `ERROR_INVALID_PARAMETER` 失败。」

### 设计取舍值得学的地方

1. **"先创建后纳入"的顺序不可交换**：Windows 上必须先 `CREATE_SUSPENDED`、加入 Job、再恢复——否则目标代码在受管之前就跑起来了。DSH 把这条写成硬不变式，并诚实标注了唯一残留窗口（create-to-assignment 间 runner 被外力杀死可能留下 suspended target）。
2. **一个 owner 同时负责"发信号"与"证明停稳"**，避免两套机制对同一个进程给出不同结论。这是杀进程逻辑最容易出错的地方。
3. **三级 fallback + 绝不重放**：原生路径失败时报错而不退回 fallback 重跑命令——因为重跑等于重复副作用。这个约束比"尽量让它跑起来"正确得多。
4. **`taskkill` 的两种形态按用途区分**：终端拆除用不带 `/F` 的宽限档（`/F` 前的告知期），fallback 树终止用 `/T /F`；并明确"命令不在了/返回非零/二进制缺失都不能破坏幂等拆除"。
5. **清理要证明"范围为空"，而不只是"我发了信号"**：Job 用 `QueryInformationJobObject` 读 `ActiveProcesses` 归零；Linux 用 scope 进程数为零。信号送达 ≠ 进程消失。
6. **把"进程身份"从 PID 升级为 PID + 启动时间**，杜绝 PID 复用导致的"清理了错误的进程"。
7. **编码问题用前置语句解决且刻意保持行号**：`; ` 分隔而非换行，是为了不破坏 PowerShell 的错误行号——这种细节说明作者真的在 Windows 上被咬过。
8. **`DSH_*` 命名空间每次调用重建 + contributor 必须预声明键**：重复所有权在第一条命令之前就报错，而不是等到运行期互相覆盖。

---

## 5. 原子写入

### 机制（`dsh-atomic-write`，一个 217 行的零依赖包）

**写入路径（`writeFileAtomic`）**：
1. `mkdir(dirname, {recursive:true})` —— 父目录按需创建。
2. 打开一个**随机后缀的同级文件**：`${filename}.${randomBytes(6).toString("hex")}.tmp`，用 **`flag: "wx"`（独占创建）** 和**调用方指定的 `mode`**。
3. `rename` 到目标（Windows 上有界重试）。
4. 任何失败 → `rm(temp, {force:true})` 后重新抛出，**目标文件保持不变**。

**三个安全性质（都有明确理由）**：
- **独占打开拒绝跟随预先埋在可猜测临时路径上的符号链接。**
- **同目录兄弟文件** → 保证 rename 落在同一文件系统上。
- **rename 替换的是目标位置的符号链接本身**，绝不写穿到该链接指向的文件。
- **全新 inode 带着 `mode` 走完 rename** → 收窄权限过宽的文件**没有 chmod 竞态**。`mode` 是**必填**的，「让权限决策始终可见于每个调用点」。

**Windows 特殊处理——目标被占用时的回落**（这是问的重点）：
- 瞬时替换干扰错误集合：**`EACCES`、`EBUSY`、`EPERM`**。
- **有界指数退避**：初始 **20ms**、上限 **200ms**、**最多 8 次**。
- 重试期间**保留同一份完整的兄弟文件**作为 rename 源。
- 剩余失败 → 移除临时文件并重新抛出。
- 归档决策记录（README 引用）说明了最初的理由与**被拒绝的替代方案**。

**跨进程写锁（`withFileLock`）**——解决"读-渲染-提交"循环：
- 锁是 `wx` 创建的 `<filename>.lock` 同级文件。
- **`EEXIST` 直接表示竞争**；**`EPERM` 只有在新的一次 `lstat` 确认锁路径存在时**才算竞争——这样兼容 Windows 的独占创建行为，又不掩盖无关的权限故障。Windows 上对"无法确认的 `EPERM`"**重试一次**（持锁方可能在独占创建与存在性检查之间释放了锁），再次出现则重新抛出。
- 锁内容 = `<pid>\n`，持有者在 `finally` 中移除。
- **竞争者只移除已退出持有者的锁**：读到的记录经**信号探测**报告该 PID 不存在（`ESRCH`）→ 以 `wx` 创建 `<filename>.lock.takeover-<记录哈希>`**认领文件** → 重新读取锁并再次探测 PID → 仅当锁仍是同一条记录且该 PID 仍不存在时才移除 → 移除认领文件并立即重试。
- 竞争按指数退避（20ms → 200ms），超过 `waitMs`（默认 **2000ms**）报错，**而不是无限阻塞**。
- 「单凭文件存续时间绝不会移除锁」——因为**文件存续时间无法区分已崩溃的所有者与暂停但仍存活的写入方，但进程已不存在可以区分**。
- 持锁方的 PID 已被存活进程复用时**不接管**（超时失败，等操作者处理）。

**明确不做的**：**不调用 `fsync`**——不保证崩溃持久性。README 直言「崩溃后可能观察到 rename 被回退」，持久性留给调用方策略。没有硬链接/权限复制的思路被用于这个包（它只做字符串写入 + 全新 inode + 调用方声明 mode）。

> 注意区分：**`dsh-fs-local` 的写入路径与 `dsh-atomic-write` 不同**——前者在目标旁私有暂存目录内写独占临时文件、**执行 fsync 后发布**，并**保留现有文件的 mode 与 Windows 上的 DACL**。要"硬链接/权限保留"的思路，看 `fs-local` 而不是 `atomic-write`。

### 证据

**Windows 重试常量 + 重试循环**（`dsh-atomic-write/lib/index.js`）——【源码明确】

```js
// :17-24
const WINDOWS_TRANSIENT_RENAME_ERRORS = new Set(["EACCES", "EBUSY", "EPERM"]);
const WINDOWS_RENAME_RETRY_INITIAL_MS = 20;
const WINDOWS_RENAME_RETRY_MAX_MS = 200;
const WINDOWS_RENAME_RETRY_LIMIT = 8;
// :30-44
/** Replace the target after bounded retries for transient Windows interference. */
async function renameAtomicTemp(temp, filename) {
	let delay = WINDOWS_RENAME_RETRY_INITIAL_MS;
	for (let retries = 0;; retries += 1) {
		try { await rename(temp, filename); return; }
		catch (error) {
			if (!isTransientWindowsRenameError(error)) throw error;
			if (retries >= WINDOWS_RENAME_RETRY_LIMIT) throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, delay));
		delay = Math.min(delay * 2, WINDOWS_RENAME_RETRY_MAX_MS);
	}
}
```

**写入路径本体**（同文件 `:45-77`）——【源码明确】

```js
/**
* Replace `filename` with `content` in one atomic step, creating parent
* directories. The content is first written to a random-suffix sibling opened
* with exclusive create (`wx`): the open refuses to follow a symlink planted
* at the temp path, and the fresh inode carries `options.mode` through the
* rename, so replacing a wider-permission file narrows it without a chmod
* race. The rename also replaces a symlinked target itself instead of writing
* through to its referent, and the same-directory sibling keeps the rename on
* one filesystem. Windows replacement retries transient `EACCES`, `EBUSY`,
* and `EPERM` failures for a bounded interval while the complete temp file
* remains the rename source. On any remaining failure the temp file is
* removed and the failure rethrown. Crash durability (fsync) is out of scope.
*/
async function writeFileAtomic(filename, content, options) {
	await mkdir(dirname(filename), { recursive: true, ...options.dirMode === void 0 ? {} : { mode: options.dirMode } });
	const temp = `${filename}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(temp, content, { mode: options.mode, flag: "wx" });
		await renameAtomicTemp(temp, filename);
	} catch (error) { await rm(temp, { force: true }); throw error; }
}
```

**锁的常量与判断**（同文件）——【源码明确】

```js
// :78-102
/** Whether an exclusive create found an existing lock. */
async function isLockContention(error, lockPath) {
	const code = error?.code;
	if (code === "EEXIST") return true;
	if (code !== "EPERM") return false;
	try { await lstat(lockPath); return true; } catch { return false; }
}
/** Whether the holder a `<pid>\n` record names is proven gone: a signal probe finds no such process. */
function holderExited(record) {
	if (!/^\d+\n$/.test(record)) return false;
	const pid = Number(record.trim());
	if (pid === 0 || pid > 2147483647) return false;
	if (pid === process.pid) return false;
	try { process.kill(pid, 0); return false; }
	catch (error) { return error.code === "ESRCH"; }
}
// :147-163
const LOCK_RETRY_INITIAL_MS = 20;
const LOCK_RETRY_MAX_MS = 200;
const DEFAULT_LOCK_WAIT_MS = 2e3;
// :164-182  JSDoc 里的关键理由（节选）
* Takeover
* proves only that the recorded process exited: an operation that starts other
* writers must stop them with it or leave its successor a way to find them.
```

**接管流程**（同文件 `:111-146`）——【源码明确】

```js
/**
* Remove the lock when its recorded holder exited. Contenders that read the
* same record serialize on a claim file named after it. Under the claim, the
* claimant re-reads the lock and probes its PID again, and removes it only
* when it still holds that record and that PID is still gone: the record's
* holder can no longer release it, and no other contender can remove it
* without the claim, so a removal never deletes a lock another contender
* acquired after the dead holder's, including one whose holder reused the PID.
*/
async function takeOverExitedLock(lockPath) {
	const record = await readLockRecord(lockPath);
	if (record === void 0 || !holderExited(record)) return false;
	const claim = `${lockPath}.takeover-${createHash("sha256").update(record).digest("hex").slice(0, 16)}`;
	try { await writeFile(claim, `${process.pid}\n`, { mode: 384, flag: "wx" }); }   // 0o600
	catch (error) { const code = error.code; if (code === "EEXIST" || code === "EPERM") return false; throw error; }
	try {
		if (await readLockRecord(lockPath) !== record || !holderExited(record)) return false;
		try { await rm(lockPath, { force: true }); } catch (error) { return false; }
		return true;
	} finally { await rm(claim, { force: true }).catch((error) => {}); }
}
```

**锁的获取与超时**（同文件 `:188-215`）——【源码明确】

```js
async function withFileLock(filename, operation, options) {
	const lockPath = `${filename}.lock`;
	const deadline = Date.now() + (options?.waitMs ?? DEFAULT_LOCK_WAIT_MS);
	let delay = LOCK_RETRY_INITIAL_MS;
	let retriedUnconfirmedPermissionError = false;
	for (;;) {
		try { await writeFile(lockPath, `${process.pid}\n`, { mode: 384, flag: "wx" }); break; }
		catch (error) {
			if (!await isLockContention(error, lockPath)) {
				if (process.platform !== "win32" || error?.code !== "EPERM" || retriedUnconfirmedPermissionError) throw error;
				retriedUnconfirmedPermissionError = true;
			} else if (await takeOverExitedLock(lockPath)) continue;
		}
		if (Date.now() >= deadline) throw new Error(`atomic-write: timed out waiting for the writer lock at ${lockPath}`);
		await new Promise((resolve) => setTimeout(resolve, delay));
		delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS);
	}
	try { return await operation(); } finally { await rm(lockPath, { force: true }); }
}
```

**不保证持久性 + fsync 属延期工作**（`dsh-atomic-write/README.zh.md`）——【注释提到但没细看】

> 「**原子但不保证持久**——不对文件或其所在目录做 `fsync`，因此崩溃后可能观察到 rename 被回退。」
> 开发备注：「一种对文件及其父目录执行 `fsync`、并在 Windows 上保留仅属主权限的持久性替换方案仍未实现（在源码中记录为 `settings-atomic-durability`）。」
> 「**单一主机与单一 PID 命名空间**——多台主机通过网络文件系统共享、或多个容器共享同一卷时，写入方可能把存活持有者视为已退出，接管其锁并与之同时写入。」

**`fs-local` 的写入路径（含 fsync 与 DACL 保留）**（`dsh-fs-local/README.zh.md`）——【注释提到但没细看】

> 「**原子发布。** 写入先写入目标旁私有暂存目录内的独占临时文件，执行 fsync 后发布；现有文件的 mode 会保留，Windows 上的 DACL 在替换后也会保留。」
> 「带防护的创建使用**绝不替换并发创建者的硬链接发布**，并以 `FS_NOT_OBSERVED` 拒绝它。」
> 「**带防护的创建要求支持硬链接**：拒绝硬链接发布的文件系统或挂载点无法支持 `createIfAbsent`；后端会使目标保持缺失状态并报告 `FS_IO_ERROR`。」
> 「**每目标变更锁仅限进程内**：即使跨进程，带防护的创建仍采用原子且不替换的发布方式；但只有当可选版本防护观察到元数据变化时，系统才能发现其他进程中的替换写入方，且绝不会将其串行化。」

### 设计取舍值得学的地方

1. **"原子"与"持久"是两件事，DSH 明确分开并声明自己只做原子。** 不 fsync 却说自己"原子"，是很多实现的含糊之处；这里把边界写进概述第一段。
2. **同目录兄弟文件 + `wx` + `rename`** 这个经典三件套，加上两条容易被忽略的推论：独占打开防符号链接植入、rename 替换链接本身而不写穿。
3. **`mode` 设计成必填参数**而不是可选——「让权限决策始终可见于每个调用点」。用签名强制一个安全决策被显式做出，是很值得抄的手法。
4. **Windows 上"目标被占用"是常态而非异常**，所以要有界指数退避；同时**保留完整临时文件作为重试源**，避免重试时源已损坏。
5. **写锁的接管用"认领文件 + 二次确认"而不是简单删锁**。这个设计精确解决了一个微妙竞态：如果直接删，可能删掉死持有者之后另一个竞争者刚拿到的锁。二次探测又排除了 PID 复用。
6. **判断"持有者已死"用信号探测（`ESRCH`）而不是文件时间戳**，理由讲得很清楚：时间戳区分不了"崩溃的所有者"与"暂停但仍活着"。
7. **明确列出"锁可能卡死需要操作者介入"的场景**（记录为空/不完整、PID 被复用），而不是假装协议万无一失。

---

## 6. 扩展机制各自的边界

### 6.1 MCP（`dsh-mcp-client` / `dsh-mcp-resources`）

**解决什么问题**：让模型使用外部 MCP 服务器的工具与资源。

**怎么加载**：每台服务器一条配置记录；**必须显式指定 `serverName`**（`[A-Za-z0-9_-]{1,32}`，注册作用域内唯一）。两种传输：`stdio`（本地程序）/ `streamable-http`（远端服务）。**默认不启用任何服务器。**

**命名与冲突**（这块设计得很扎实）：
- 模型看到的名称：`mcp__<serverName>__<rawName>`（如 `mcp__github__create_issue`），与 Claude Code / Codex 用的形态相同。
- **namespace 是本地配置，绝不采用远程 `serverInfo.name`** —— 「远程名称不可信、在部署间不唯一、且升级时可能变化，这些都不允许静默重命名面向模型的工具」。
- 名称是 `(serverName, rawName)` 的**纯函数**；有损规范化会追加 **12 位十六进制 SHA-256 hash**，使不同身份绝不折叠。
- `tools/call` **始终收到原始名称**；公开名称绝不发给服务器，也绝不被解析来还原原始名称。
- 两个服务器可以同时提供 `search`（`mcp__github__search` / `mcp__web__search` 共存）；两条配置用同一 `serverName` → **后加载的在加载时以明确错误失败**。
- **"要么完整世代，要么没有"**：同步原子交换世代；获取失败保留上一世代，注册冲突回滚整个尝试中的世代。

**安全边界**：
- **服务器由部署方（配置文件）提供，不是模型能装的。** 这是主要边界。
- **stdio 环境清洗**：以 `scrubbedParentEnv()` 为基座（删除匹配 `/KEY|PASSWORD|SECRET|TOKEN/i` 的名称与所有 `DSH_*`），再在其上合并配置的 `env` —— 因此**显式覆盖得以保留**。
- 服务器指令作为**字面文本**加入已记录的系统提示词；`maxInstructionBytes` 默认 **32768**，超出时**连接失败**。
- 图片只有在"当前模型接受图片输入且 harness 启用了附件功能"时才支持；音频/嵌入资源载荷**不进入模型上下文**，只留诊断文本。

**生命周期与故障隔离**：`failOnStartupError` 默认 **false** → 初始连接失败时 harness 仍启动，但该服务器的工具不出现并记录一条错误。重连：启用默认 true，初始延迟 **500ms** 逐次翻倍、上限 **30s**、每次中断最多 **10 次**连续失败，之后注销工具并停止重连（连接持续超过 `maxDelayMs` 则重置预算）。所有同步（初始/通知/重连）**串行到同一条队列**，两次同步绝不交错。

**证据**：`dsh-mcp-client/README.zh.md` 概述、命名与共存、环境清洗、生命周期各节 ——【注释提到但没细看】
**代码级**：MCP 资源三工具名（`dsh-mcp-resources/lib/index.js:56,66,76`）——【源码明确】

```js
name: "list_mcp_resources",
name: "list_mcp_resource_templates",
name: "read_mcp_resource",
```

### 6.2 Hooks——**为什么同时支持 Claude Code 和 Codex 的协议**

**答案（来自源码的设计说明）：因为要让用户"现有的 hooks.json 直接可用，无需重写"。** 两个桥接是**兼容适配器**，不是两个独立机制。

关键洞察：**共享引擎 + 唯一的差异轴**。
- `dsh-hook-protocol` 是共享规则库：处理流水线的每一步降级为受控结果而不抛异常。
- **matcher 的 `mode` 参数是两个方言唯一的差异轴**：`claude-code` 把 pattern 解释为**字面量备选或正则**，`codex` **始终解释为未锚定正则**。
- 「把唯一差异轴收拢进 `mode`。两个方言只在 matcher pattern 的解读方式上不同，因此 matcher 把 mode 作为参数，而不是复制引擎。」

**钩子能做什么**（共享规则）：
- **带消息阻塞**：退出码为 **2** 的钩子会停止提示词或工具调用，其 stderr 作为原因展示。
- **附加上下文**：模型在下一次请求中看到。
- **工具运行前请求确认**：**Claude Code 钩子可以，Codex 桥接不呈现此选项**。
- **失败不停止运行**：除 2 以外的任何退出码都是非阻塞失败，操作继续、失败被记录；**完全无法启动的钩子同样处理**。
- 只运行 **command** 钩子；`http` / `mcp_tool` / `prompt` / `agent` handler **被跳过并给出警告**。
- 配置无法读取或解析 → **记录警告且不运行任何钩子；agent 仍会启动**。
- 合并应用 **`deny > ask > allow`** 优先级；按 hook 顺序累积上下文。

**事件表**（claude-code 7 个 / codex 5 个）：

| 事件 | claude-code | codex | 能做什么 |
|---|---|---|---|
| `SessionStart` | ✅ | ✅ | 附加该会话中模型可见的上下文 |
| `UserPromptSubmit` | ✅ | ✅ | 阻塞提示词，或附加上下文 |
| `PreToolUse` | ✅ | ✅ | 阻塞工具；**CC 还可请求批准** |
| `PostToolUse` | ✅ | ✅ | 带反馈阻塞结果，或附加上下文 |
| `Stop` | ✅ | ✅ | 带原因强制再执行一步 |
| `SubagentStart` | ✅ | — | 向仍在运行的同进程 subagent 附加上下文 |
| `SubagentStop` | ✅ | — | **只观测**——不能阻塞或添加上下文 |

**事件映射到 harness 扩展点**：`SessionStart` → 需等待的 `agent/created`；`UserPromptSubmit` / `PreToolUse` → 能拒绝的 waterfall（`agent/pre-step`、`tools/pre-execute`）；`PostToolUse` → `tools/post-execute`；`Stop` → 串行监听器（`agent/turn-stopping`），阻塞结果通过 `steer()` 强制再执行一步；两个 subagent 事件 → child 生命周期发射（`subagent/start`、`subagent/end`）。

**安全边界**：
- 钩子通过 **`dsh-shell` 执行器**运行（**不是自建 spawn**）——「执行器已经提供了协议所需的已清理但可覆盖的环境、进程组取消与超时」。
- 默认超时 **600,000ms**（两侧各自跟随参考工具的默认值）。
- **权限影响有限**：`PreToolUse` 的阻塞决策映射为 `deny`（CC 下还有 `ask`）。
- **但钩子本身是用户/部署方配置的任意 shell 命令**——它按定义以用户权限运行，**不额外过沙箱审批**。这是需要明确的边界。

**部分支持（诚实披露的缺口）**：
- CC 桥接**只支持 7 个事件，不支持 30 项中的其余 23 项**（逐一列出）。
- `updatedInput` **被解析但不应用**（会记录 + 警告）。
- `{"continue": false}` 被折叠为粘性 `stop`，但**拦截点没有硬停止原语，因此没有运行级效果**，只记录。
- `transcript_path` 始终为 `''`：「持久化 seam 不暴露产物路径，且默认使用 Zstandard 压缩的会话日志无法被 hook 脚本读取」。
- `Stop` 阻塞**未实现连续阻塞上限**——「无条件阻塞 hook 会在每个步骤中强制 continuation，除非它自我限制」。
- 匹配 hook **串行**运行且不去重（CC 是并行且去重）——代价是延迟，收益是「每个 `hook/invoked` / `hook/result` 对在日志中保持相邻，且决策折叠与顺序无关」。

**证据**：`dsh-hook-protocol/README.zh.md`（处理流水线、设计理念、已知限制）、`dsh-hooks-claude-code/README.zh.md`（Hook 点映射、事件表、已知限制）、`dsh-hooks-codex/README.zh.md`（概述、事件表、配置字段）—— 均为【注释提到但没细看】

**代码级**：`dsh-hook-protocol` 有 `lib/invariant.js`（配对/轮次包裹校验）与 `lib/index.js`（15781 字节）——【源码明确：文件存在且含不变式伴生，但我未逐行读事件实现】

### 6.3 Skills（`dsh-skill` / `dsh-skill-filesystem` / `dsh-tool-skill`）

**解决什么问题**：让 agent 和用户通过**一个目录**访问可复用的任务专项指令。

**怎么加载**：
- `dsh-skill` 是**提供方注册表**：合并任意提供方报告的 skill，重名裁决用"宿主 + 按 scope 分层"，**最近层直接赢**；单层内依次按 rank → 提供方注册顺序 → 提供方本地顺序。
- `dsh-skill-filesystem` 从磁盘发现（**我没有读它的代码/README**）。
- `dsh-tool-skill` 是面向模型的消费方：发布**持久目录**（一条用户角色消息）+ `skill` 加载工具。

**调用策略是一个 2×2 表**：`modelInvocable` × `userInvocable`，四种组合都保留。**`{modelInvocable:false, userInvocable:true}` 是 `disable-model-invocation` skill 唯一的入口**——目录与 `skill` 工具**永不暴露这类 skill**，只能用 `/name` 手势调用。

**安全边界（关键）**：
- **Skill 正文就是提示词文本**，通过 `skill` 工具加载后作为工具结果进入历史。**它本身不执行代码。**
- 但 skill **可以指示模型运行脚本**——那就走正常的工具/沙箱路径，因此**沙箱与审批仍然是真正的边界**（`dsh-skill-office` 这类包就是"指令 + 随包资源"）。
- **资源是指引，而非附件**：「工具报告基础目录/URL/不透明提示，但既不列举也不为模型获取引用文件」。目录资源指引明确告诉模型「把 skill 提到的相对路径解析到基础目录后再使用」。
- **已加载指令正文没有大小上限**——「提供方可返回足以占用大量下一步上下文的 skill；只有目录描述会被截断」（目录描述上限 `catalogDescriptionMaxLength` 默认 **500**）。
- **目录是持久投影**：按已发布条目的 **digest** 而非渲染后正文做差异比较，因此 `<system-reminder>` 包装永远不会强制重新发布。变更时**追加完整替换**，空目录显式停用旧名称。
- **正文不做版本化**：仅修改正文不改变目录 digest、也不通知模型。

**证据**：`dsh-skill/README.zh.md`、`dsh-tool-skill/README.zh.md` ——【注释提到但没细看】
**交叉验证**：我自己的系统提示里的 `<available_skills>` 目录与 `dsh-tool-skill/README.zh.md` 的模板**逐字相同**，包括结尾那句防双重加载规则：「A user may also invoke a skill directly; its `<skill_content>` block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.」——这是强证据。

### 6.4 Commands（`dsh-commands`）

**解决什么问题**：让用户在交互式 UI 里用 `/command [input]` 驱动 agent 侧行为，**且不产生模型消息**。

**怎么加载**：插件 `ctx.commands.register({ name, description, input, handler })`。名称必须小写；**同一作用域内重复注册同名命令会抛异常**。

**语法**：第 0 字节必须是斜杠，随后小写名称（字母/数字/`_`/`-`），再之后是输入末尾或空白。名称之后的每个字节（**包括分隔空白**）都是 `rawInput`，命令自己拥有专属语法。

**安全/边界要点**：
- **不通过准入的输入不记录任何事件**，也**不会变成模型提示词**（适配器拒绝未知斜杠命令）。
- 命令**不增加模型 token**：发现、执行、UI 输出都不进模型请求。
- 附件：命令必须**声明** `input.attachments`；执行器强制执行声明——发给未声明的命令、附件存储缺失、凭证未知、图片批量超限，都在处理器运行前以错误结算。图片以 base64 经命令 wire，通用文件引用后台上传完成的凭证（**不重读文件字节**）。
- 审计：`command/run` + `command/done` 配对，作为**仅日志事件独立追加**（「没有轮次包裹它们」）。
- **取消是协作式的**：「中止后，分发会停止等待；处理器必须遵循信号」。

**证据**：`dsh-commands/README.zh.md` ——【注释提到但没细看】

### 6.5 Plugins（`dsh-plugin-manager`）

**解决什么问题**：通过 Web 侧边栏或 agent 启停 profile 插件，并安装/删除/选择组合包。

**这里有一条最重要的安全不对称，必须说清楚**：

> 「每个工具操作都要求 `danger-full-access` 或本次调用的批准。在较低沙箱模式下，`ask` 会请求审批；`never`、拒绝、取消或审批渠道不可用时均不执行。**批准不改变会话的权限模式。profile 变更跨会话持久化，已安装的 Host 代码在宿主进程内运行，不受工作区沙箱限制。依赖构建脚本仍需单独批准。**」

也就是说：
- **插件是模型可以被授权安装的**（`plugin_manager` 工具，仅 Creator 模式启用）。
- 但**安装后的 Host 代码在宿主进程内运行，不受工作区沙箱约束**——所以门槛必须是 `danger-full-access` 或本次调用的批准。这是"一次批准换永久宿主权限"的典型形态，DSH 用高门槛承认了这一点。
- **依赖构建脚本需要独立的第二次批准**：pnpm 11 拦下依赖脚本时，失败的安装在 `pendingBuilds` 里报告待决定的包名；Web 提供"允许这些脚本并重试"；工具可通过 `install_bundle` 的 `approvedBuilds` 代为授权。
- **诚实披露的弱点**：「服务只校验待决定的名字，**不核实对话中的批准**」——即模型可以声称用户同意了，服务不验证。授权按包名保存在当前 profile，「允许以宿主用户的权限执行命令，并在再次安装失败后保留」。

**其他工程细节**：安装前 `inspect()` 读出 spec 指向什么（`pnpm view`）；装前用 `git ls-remote` 检查 GitHub 可达性（默认 5000ms，**禁用凭据助手和认证提示**）；注册表按顺序询问、私有源永不落到公共源；失败或取消的安装**恢复 `package.json` 与 `pnpm-lock.yaml`**；「被终止的运行会停止**整棵进程树**并等待其消失，因为生命周期脚本的存活时间超过启动它的 pnpm 进程」；`.plugin-manager/run.json` 记录在跑的 pnpm；发现死持有者但进程树可能仍在时**最多等 5 秒**再失败。

**证据**：`dsh-plugin-manager/README.zh.md`（grep 命中的段落）——【注释提到但没细看】

### 设计取舍值得学的地方

1. **Hooks 的核心洞察：把两个方言的差异收拢成一个参数，而不是复制两套引擎。** "唯一差异轴"这个说法本身就是可迁移的设计纪律——当你发现第二个方言时，先问"到底差在哪几个轴"。
2. **复用现有用户配置（`hooks.json`）是最高价值的兼容性**：用户不用重写钩子，采用的是零成本。代价是要追随两个上游的默认值（超时 600s 等），DSH 直接照抄。
3. **"绝不向循环抛异常"**：每种失败模式（格式错误 JSON、无效正则、执行器拒绝）都降级为受控结果或不匹配。「钩子永远不能使调用轮次崩溃」——扩展点的故障隔离这是教科书级做法。
4. **钩子的全部限制都逐条写出来**（23 个不支持的事件、`updatedInput` 不生效、`continue:false` 无效、`transcript_path` 为空）。这种"缺口清单"比"支持 X"有用得多。
5. **MCP 的 namespace 不信远程名称**，而是在本地配置里定身份。远程数据只用来做展示，绝不用来做身份。
6. **MCP 的名称算法被明确声明为"由测试固定的 v1 约定"**：「发布后更改会破坏会话历史与权限规则」——承认命名是持久接口，不是内部实现细节。
7. **Skills 的"资源是指引，而非附件"**：不自动把引用文件塞进上下文，而是在指引里告诉模型基础目录，让模型自己按需读。省 token 且可控。
8. **Commands 完全绕开模型上下文**：UI 控制面不该污染对话历史。`recordInput` 还允许命令把输入归属到自己的权威领域事件，避免重复记录。
9. **对插件诚实标注"宿主代码不受工作区沙箱限制"**，并用高门槛 + 独立的构建脚本批准来对冲。承认"这一刀切不下去"比假装能切更好。
10. **命令与 skill 的"两个入口、同一渲染"**：用户显式 `/name` 和模型调 `skill` 工具产出**同一种 `<skill_content>` 形态**，并且目录明确告诉模型不要重复加载。

---

## 7. 编排

### 7.1 子 agent（`dsh-subagent` + 各 driver）

**怎么起**：服务是**具名提供方注册表**。一个组合可并排提供：
- **进程内**：`dsh-subagent-spawn-in-process`（默认名 `spawn`）、`dsh-subagent-fork-in-process`
- **进程外**：ACP、DSH SDK、Codex、Claude Code（各有独立运行时与权限系统）

**启动顺序与所有权**：「**兑现即发布。** 提供方的 `start()` 只有在真实子 agent 存在后才兑现，因此调用方要么拥有一段在线运行，要么一无所有」；「**发布即边界**——发布前提供方拥有设置并须在失败时回滚；发布后调用方拥有运行并须 dispose 它」。

**两种形态**：
- **一次性（one-shot）**：只运行一次，以单个结果结算，可带**可选结构化输出**与失败时的安全诊断。
- **可继续（continuable）**：保留**持久会话**，接受顺序的后续消息；调用方拿到稳定的子 agent id，可**中断当前轮次而不销毁子 agent**。工具行的 `backgroundMode` 选择形态。

**怎么隔离**：
- 每个子 agent 有**自己的 Session（自己的会话日志）**。
- **独立上下文窗口**：子 agent 消耗自己的模型上下文；「子 agent 历史不会直接加入父级历史」。
- **权限继承是"快照"，不是"共享"**：进程内提供方「在第一次 await 前**快照委派权限状态**：Auto 或 Full access 父级让子级获得相同的 `permission/preset` 身份，而**既有沙箱覆盖与审批策略固定仍然生效**」。
- **`subagent:delegation` 声明**明确告诉子 agent：权限范围在启动时就固定了，**不能从会话内部放宽**。
- **文件系统不隔离**（同一工作目录、同一机器）——这是显然的，但值得说。
- 「子 agent 相互隔离：崩溃或行为异常的子 agent 无法破坏父级会话」。
- 不继承的：SDK 子级「会运行独立子运行时，因此**不继承 Auto**」；ACP、Codex、Claude Code「在父级委派调用通过审查后**保留各自的权限系统**」。

**怎么取消**：
- 父可以**随时中断正在运行的后代**，也可以列举自己的直接子级（`listChildren` 读 parent 自有的 `subagentCatalog` projection，**不读取子级日志、不加载或恢复子级 Agent**）。
- 中断信号走 request（每个 Agent 可对**直接可继续 child** 用 `sendMessage()`；**驻留的可继续 child** 还可以对自己的**直接 parent** 用）。
- **只有直接 child 可以冷恢复**；`sendMessage()` 要求**确切在线的 sender**。
- 会话归档时：`workspace/session-stop` 以父级原因**逐个取消**在线子代理子孙，「一个拒绝取消的 child 只记日志，其兄弟仍会停止」。
- **已知缺口**（诚实披露）：「取消收敛期间存在唤醒缺口——中断信号发出后、driver 进入 idle 前被接受的后续消息会保持排队」。

**有没有上限？——有两个独立的上限**：
1. **嵌套深度 `maxDepth`，默认 `1`** —— 「深度 `0` 禁止继承此设置的工具委派；深度 `1` 只允许直接子代理」。工具显式指定深度（包括 `provider-managed`）优先。
2. **存活可续接子代理数 `maxActiveSubagents`，默认 `8`** —— 通过**连续可续接父子关系共享名额**。容量耗尽时以 `ACTIVATION_LIMIT_REACHED` 拒绝（浏览器消息返回 `subagent/delivery-unavailable`）。**接纳不会排队**——「避免等待后代的父代理又等待自己占用的名额」。

**关键反直觉设计**：「**非可续接父代理建立独立的池，自身不占名额**；可续接后代继承该池」；「池的继承不会跨越一次性父代理」。一次性与外部提供方运行**不受此限制**。名额**仅存在于当前进程**，不限制累计 Session 历史或 token 用量。

**通知机制**：子级结算时，父级收到一条**运行时生成的用户角色消息**，开头是结果本身（`Background subagent <child-id> finished and will do no further work unless you send it more.`），随后 `Its closing message:` 与子级最终 assistant 输出中的**非空文本块**。推理块不进通知。

**证据**
**代码级交叉验证**：
- 我调用 subagent 时收到的错误 `subagent depth 2 exceeds maxDepth 1` —— 精确印证 `maxDepth` 默认 `1`。
- 我收到的运行时上下文 `Your parent agent id is "session-ff0a249d-..."` 与 `You are a delegated subagent: your permission scope was fixed when you were started and cannot be widened from inside this session — operations that require approval are rejected automatically. When the job needs access beyond that scope, do not retry the denied operation; state the limitation in your reply so the delegating agent can handle it.` —— 与 `dsh-subagent/README.zh.md` 的 `subagent:delegation` 声明**逐字相同**。【源码明确：出厂文本】
- `dsh-subagent/lib/` 有 `depth.js`、`child-agent.js`、`continuation-activation.js`、`inbox.js`、`catalog.js`、`list-children.js`、`out-of-process.js` 等模块 ——【源码明确：结构存在】

**README 证据**：`dsh-subagent/README.zh.md` 全部相关章节 ——【注释提到但没细看】

### 7.2 Workflow（`dsh-workflow` + `dsh-workflow-ptc`）

**是什么**：一个**模型编写的 JavaScript 程序**，在一个**全新 Node 进程**中运行，用来编排子 agent。脚本里有钩子 `agent()` / `parallel()` / `pipeline()` / `phase()` / `log()`。

**PTC = Programmatic Tool Calling**（已找到出处）：`dsh-client-ui-agent-preset/lib/client.js:102` 的内置预设文案 ——【源码明确】

> `"PTC means Programmatic Tool Calling. In this built-in preset, the agent uses run_code to write a TypeScript program that calls tools through a generated SDK. The program can use loops, conditions, error handling, and concurrent calls where appropriate."`

**PTC 与 workflow 的关系**：同一个执行提供方服务两者。PTC 模式下 **`run_code` 是模型唯一能直接调用的工具**（`dsh-tools/lib/index.js:2517`）——【源码明确】

```js
const PTC_ONLY_INSTRUCTION = `\`${RUN_CODE_NAME}\` is the only tool you can call directly — a tool call naming any other tool fails. Reach every tool the SDK declares below from inside the program.`;
```
```js
// dsh-tools/lib/types/ptc.js:14-15
/** The model-facing name of the PTC mode tool. */
export const RUN_CODE_NAME = 'run_code';
```

**脚本跑在什么沙箱里？——这是重点，DSH 的措辞很克制**：
- 「在全新 Node 进程中按调用 Session 的**文件沙箱策略**运行」。
- 「VM 保留文档说明的辅助 API，但**它不是安全边界**：触达 Node 的代码仍受所选 OS 文件策略约束。」
- 「**程序可见的环境为空**。」
- 「**文件策略不限制网络访问。**」
- 「**工作流上限是协作式的**——辅助函数计数器限制普通脚本；它们不是 Host 强制的安全配额或后代 token 预算。」
- 「**VM 不是安全边界**——不提供的全局变量用于指导脚本作者；OS 策略约束触达 Node 的代码。」

**上限（默认值）**：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `provider` | `spawn` | `agent()` 使用的宿主侧 subagent 提供方 |
| `maxConcurrentAgents` | `0` | 并发 `agent()` 上限；`0` 按可用 CPU 并行度解析 |
| `maxTotalAgents` | `1000` | 一次运行最多启动的 `agent()` 调用数 |
| `maxItemsPerCall` | `4096` | 一次 `parallel()`/`pipeline()` 接受的条目数 |
| `syncTimeoutMs` | `5000` | 脚本最初同步片段的 VM 超时 |

**没有整体时间截止**：「工作流向 PTC 请求 `timeoutMs: null`。最初的 VM 片段仍受 `syncTimeoutMs` 限制，调用方的中止信号仍然生效」。**取消立即中止 PTC 进程及待启动或活跃的 subagent**；「取消后才就绪的子 agent 会被释放」。

**失败语义**：`agent()` 的**普通失败兑现为 `null`**（由脚本自己处理），而钩子误用/超限/进程失败使整个运行失败。

**证据**
**代码级交叉验证**：我自己的 `workflow` 工具描述与 `dsh-workflow-ptc/README.zh.md` 高度一致——钩子名字（`agent` / `pipeline` / `parallel` / `phase` / `log` / `args`）、schema 子集（仅 `type`/`properties`/`required`/`additionalProperties`/`items`/`enum`/`const`/`oneOf`）、"no filesystem, network, timer, or Node.js APIs"、"a stage throw drops that ITEM to `null`"（对应"普通子 agent 失败使 `agent()` 以 `null` 兑现"）。**【源码明确：出厂文本】**

**README 证据**：`dsh-workflow-ptc/README.zh.md` 全部 ——【注释提到但没细看】
`dsh-workflow/lib/types/index.js` 存在（"request/result and event definitions"）——【源码明确：结构】

### 7.3 Jobs（`dsh-jobs` / `dsh-jobs-local` / `dsh-tool-jobs`）

**是什么**：让工具在 agent 继续推进时**保持长时间工作运行**。

- 每项任务获得稳定的 `<kind>-N` id（如 `bash-1`）。
- **归属范围限定在 agent 会话内**：「其他 agent 无法读取或停止它」。
- **但这是授权而非保密**，README 明确说：「`bash-1` 这样的 id 可预测，因此这道隔离是授权，而非保密」。—— 这句话很值得学，它拒绝了"靠 id 难猜来做安全"的假象。
- **无主任务**对任何调用方开放，并持续到服务被释放。
- 输出：**一个有界环**（bounded ring）；`stdout`/`stderr` 块到达模型，**`log` 块只到达观察者**。观察者按**绝对字节偏移** `readAt` 读取保留块且**不消费**任何东西；**模型游标是唯一的消耗式读取**。
- 控制：`read` / `list` / `get` / `wait`（带超时）/ `kill` / `remove`。
- **结算会通过会话内通知送达，无需轮询**。
- **启动需要控制器**：只有附加了服务于所有者的控制器（`dsh-tool-jobs`）时，生产方才能启动工作；否则 `start()` 以指出缺失控制器的消息失败——「而不会启动 agent 永远无法收集或停止的工作」。这是个漂亮的 fail-closed。
- **进程内**：随附的进程内注册表管理的任务随 harness 进程终止而消失；跨重启的持久执行需要不同后端。
- **已结算记录会一直列出直到被移除**，注册表**不对已结算 job 保留任何数量上限**（诚实标注的资源缺口）。

**证据**：`dsh-jobs/README.zh.md` ——【注释提到但没细看】；`dsh-jobs/lib/index.js`（5829 字节）存在 ——【源码明确：结构】

### 7.4 Schedule（`dsh-schedule`）

**是什么**：**宿主级持久提醒**，到期时作为**后续消息投递到原会话**。

- **宿主重启后任务仍然可用**；「宿主恢复冷会话」（即会话不在了也能把它拉起来）。
- **每个重复任务只补发最近一次错过的发生时点**——不是把错过的全补一遍。这是个重要的设计决策（避免重启后炸出一堆积压提醒）。
- **六种选择器**：`after_seconds` / `at` / `every_seconds`（≥60s）/ `daily` / `weekly` / `cron`。
- `daily`/`weekly`/`cron` 都要求**显式 IANA 时区**；cron 是**标准五字段 Vixie 表达式**（`L`/`W`/`#`/月份名/`@daily` 宏/六字段**都以 `invalid_rule` 拒绝**），因此**最小间隔为一分钟**。
- 存储：版本 1 的 `schedule` domain，路由到 JSON 后端（`schedule.json`）。「文件不可读、文档损坏、版本不受支持或任务非法都会**拒绝启动**，而不是发布部分任务目录。」
- **投递提交点是 `session/flush` 成功之后**；「会话持久化与任务 put 是两次独立的持久写入；会话 flush 后崩溃或任务写入失败可能留下未记入发送记录的已投递消息，并再次投递相同提醒」。
- 历史：`deliveryHistoryDays` 默认 **30**、`deliveryHistoryRecords` 默认 **200**。
- **不在随发行版交付的 Web 组合里**——需要显式启用可选实验性 bundle `@deepseek-ai/dsh-experimental-schedule-bundle`。
- **归档准入**：仍有活动提醒的会话**拒绝归档**，直到这些提醒停止。
- 模型工具：`schedule_create` / `schedule_list` / `schedule_delete` / `schedule_update`。
- 更新是**完整记录 compare-and-set**，冲突返回 `schedule_conflict` 而不覆盖。

**证据**：`dsh-schedule/README.zh.md`（概述、选择器表、实现章节）——【注释提到但没细看】

### 7.5 Goal（`dsh-goal` / `dsh-goal-round-driver` / `dsh-tool-goal`）

**是什么**：一个**长期完成目标**，在多轮、会话恢复、fork 与进程重启后持续存在。

- **每会话至多一个当前 goal**（未完成的必须先 edit/pause/resume/block/clear 才能被替代）。
- **四个持久 phase**：`active` / `paused` / `blocked` / `complete`；外加一个**进程本地标志**表示自动续行是否已启用。
- **动词**：`create` / `edit` / `pause` / `resume` / `complete` / `block` / `clear`。
- **`block` 是唯一保留策略自有 lower-kebab-case 代码 + 自由文本说明的 phase**：「因此提供方限制、预算耗尽、执行错误与请求人工输入**共用一种持久 phase**，而不是扩增生命周期状态」——用一段自由文本代替状态爆炸，好取舍。
- **Round 上限默认 `256`**（`defaultMaxGoalRounds`）；**`maxGoalRounds` 不计量 token、货币、挂钟时间或提供方配额**。
- **状态是事件溯源的**：每次变更追加持久 `goal/change` 事件（版本 1，携带完整快照）；clear 写 tombstone；**会话日志是唯一的持久权威**。
- **比较并设置的变更**：变更必须携带 `GoalRef { id, revision }`；陈旧引用被拒绝，而不是静默覆盖。
- **续行启用状态是进程本地的、绝不持久化**：「新缓存与每次 `agent/created` 边界都会停用续行，**即使回放发现持久 phase 为 active**」——即「任何会话开始边界之后，`active` 的 goal 都会被停用续行——**在有人显式 resume 之前，agent 不会自行继续**」。这是刻意的安全设计：重启后不会自己跑起来。
- **严格回放**：拒绝形状错误、不连续 revision、非法 phase 转换、每目标时间戳非单调、不连续的已准入 Round；「只有已准入的来源为 goal 的 `user/message` 事件会推进正数 Round」。
- **本包只存状态不调度工作**——「不决定已启用续行的 goal 何时继续，不重试异常失败，也不取消活跃轮次；这些策略属于 `dsh-goal-round-driver` 等消费方包」。
- **信任边界诚实披露**：「能直接访问 `Session` 的插件可以追加伪造的 `goal/change` 数据。严格回放会检测格式错误或不一致的记录……**这是完整性检测，不是插件隔离**」。

**证据**
**代码级交叉验证**：我自己的 `get_goal` / `update_goal` 工具语义与之完全一致——`edit`/`pause`/`resume` 需要直接的人类请求、`resume` 用于重新武装（"After session resume or fork, an active goal is disarmed"）、`complete`/`blocked` 允许在自动续行中、`blocked` 需要连续 3 轮同一阻塞条件。**【源码明确：出厂文本】**
**结构证据**：`dsh-goal/lib/types/fold.js`（严格回放）、`dsh-goal-round-driver/lib/index.js` ——【源码明确：结构】
**README 证据**：`dsh-goal/README.zh.md` ——【注释提到但没细看】

### 7.6 Agent Team（实验性）

**没找到 / 没读。** 我只确认了包与模块存在：`dsh-experimental-agent-team/lib/types/` 下有 `roster.js`（20965 字节）、`mailbox.js`（14151）、`task-board.js`（12036）、`task-graph.js`、`journal.js`、`activity.js`、`projection.js`，`lib/index.js` 72893 字节。**我没有读它们的 README 或代码，因此不对模型做任何断言。**

### 设计取舍值得学的地方

1. **"兑现即发布"**：`start()` 只有在真实子 agent 存在后才兑现，调用方要么拥有一段在线运行、要么一无所有。这消灭了"半启动"状态。
2. **两个正交的上限（深度 vs 存活数）**，而且**非可续接父代理不占名额、池不跨一次性父代理继承**。这是仔细想过"什么算一个并发单元"的结果，不是随手加个计数器。
3. **容量耗尽时拒绝而不排队**——理由是「避免等待后代的父代理又等待自己占用的名额」。这个死锁推理很具体。
4. **`maxDepth` 默认 1**：默认不允许孙代理。默认值选在"最保守但仍有用"的位置。
5. **不通知的隔离与可发现的目录分开**：`listChildren` 读 parent 自有的 projection，**不加载、不恢复子 agent**。查询状态不该有副作用。
6. **Workflow 的"上限是协作式的、VM 不是安全边界"**——不把协作式配额宣传成安全配额，而是明确把安全责任交给 OS 文件策略。同时承认"文件策略不限制网络"。
7. **`agent()` 普通失败兑现为 `null`**：子 agent 失败是脚本要处理的数据，不是让整个编排崩掉的异常。
8. **Jobs 的"id 可预测，因此隔离是授权而非保密"**：把安全建立在授权上，而不是把安全建立在"猜不到 id"上。
9. **Schedule 的"只补发最近一次错过的发生时点"**：重启后不炸出积压。
10. **Goal 的"激活态进程本地、永不持久"**：重启/恢复后默认**不续行**，必须人类显式 resume。这是把"自动化可能失控"的风险默认关掉。
11. **Goal 用"一个 blocked phase + 自由文本代码"代替状态爆炸**。
12. **Schedule 的"存储损坏就拒绝启动，而不是发布部分目录"**：宁可起不来，也不要一个看似正常但缺数据的调度器。

---

## 8. 稳定性机制

### 8.1 输出溢出落盘：spill（三包分工）

`dsh-spill`（`saveText` 约定）/ `dsh-spill-local`（本地后端）/ `dsh-spill-policy`（超大就替换）——**职责分离**：策略只决定"要不要藏"，后端只决定"藏到哪"，预览机制复用 `dsh-output-retention`。

**spill-policy 怎么做**：
- 文字和图片**共享一个估算 token 预算** `maxInlineTokens`。
- 模型收到**按原顺序保留的首尾内容**（扣除省略提示后两端各用剩余预算的一半）+ 完整结果文件的路径。
- **文字可以切分，图片整张保留或省略**；省略区间中的图片也被省略。
- 提示格式：
  ```text
  <retained head/tail preview>

  (Omitted N bytes. Full formatted result stored at: /…/session-…/…-web_fetch.txt. Use read with offset/limit, or grep this path to search within it.)
  ```
- **省略 `maxInlineTokens` 就禁用策略**；无法保存可恢复内容 / 计量失败时**保留原内容**。
- 完整结果文件保存**全部已接受文字**，并在每张图片的位置记录**附件路径**（图片字节不复制进该文件）。
- 只处理**最终已接受的内容**：`read`、被阻止的决策、值替换原样通过；「提供方或工具在此前应用的限制无法在这里恢复」。
- **纯文本嵌套结果只限制日志副本**（PTC 程序仍收到完整规范值；「日志的上限是异步的，不延迟程序获取返回值」）。

**spill-local 存到哪 + 怎么防注入**：
- 路径：`<root>/session-<hash>/<random>-<safeName>`。
  - `session-<hash>` = 所属会话 id 的**短哈希**（让同一会话的文件归在一起）。
  - `<random>` = 不可预测的十六进制前缀；`<safeName>` = 清理为**单个安全路径段**的调用方建议名。
- 默认 root = OS 临时目录下**延迟创建的私有（0700）每进程目录**。
- **`suggestedName` 是不可信输入**，因此 `encodeSegment` 把 `[A-Za-z0-9._-]` 之外的每个字符**以及 `~` 本身**转义成 `~XXXX`，使映射**对所有 JS 字符串都是单射**：「分隔符、`../`、NUL 与绝对路径永远无法逃出单个路径段，整段 token `.`/`..` 也会被转义」。
- 写入：`open(path, 'wx', 0o600)` —— 「任何已存在路径（无论是否符号链接）都会失败，因此预置目标无法重定向写入」。
- 清理：一次**尽力而为的启动扫描**（`cleanupPeriodDays` 默认 **30**，`0` 禁用），解析文件系统身份、**绝不跟随或删除符号链接**；POSIX 上只接受**当前用户拥有、组用户和其他用户不可写**的根/会话目录，且「扫描会解析文件系统身份」以防替换。

**子进程层的 spill 与策略层的 spill 是两回事**（两者都存在）：
- `dsh-subprocess-local`：**流式**落盘，`maxSpillBytes` 上限，0700 目录 + 0600 随机文件 + `O_EXCL`。
- `dsh-spill-policy`：**最终已接受结果**的 token 预算替换。
- README 明说这个分工：「策略只处理最终已接受的内容。此前的提供方截断和工具自身的输出限制仍由各自负责。」

**证据**
- `dsh-spill-policy/README.zh.md`（概述、模型看到什么、已知限制）——【注释提到但没细看】
- `dsh-spill-local/README.zh.md`（文件存放位置、文件命名与写入）——【注释提到但没细看】
- `dsh-subprocess-local/README.zh.md`：「spill 文件以 `0600` 权限、`O_EXCL` 与随机名称在 `0700` 每进程目录下创建，可抵御共享临时目录中的符号链接植入」——【注释提到但没细看】
- **代码级**：`dsh-bash-local/lib/index.js:110` `spill: { maxBytes: this.config.maxSpillBytes.get() }` ——【源码明确】

### 8.2 output-retention：有界输出与**精确**省略计数

两个 retainer，**两种资源模型**：
- `ItemRetainer`：保留有序**头部窗口**，可报告**精确**的省略项数——因为它**只在调用方持续送入每个已观察单元时**才精确（丢掉后面的也要继续 drain 来计数）。
- `TextRetainer`：按**字节**保留 `head` / `tail` / `headTail` 窗口；**内存中至多持有 `headBytes + tailBytes + 一个分片`**，因此大流不会无界累积；`finish()` 在**每个切割处修剪不完整的码点**，「因此返回的文本绝不会携带由切割引入的替换字符，码点也绝不会跨被省略的中间部分重建」。
- `truncateWithoutSplittingSurrogatePair`：按 UTF-16 码元截断时，切口落在代理对内部则丢弃不成对的半个码元，**保留文本仍是前缀**。
- `formatRetentionNotice`：标准化省略子句（`Omitted 3 items.`）+ **工具自有的恢复指引**（「只有工具知道恢复动作」）。

**一条很值得学的语义纪律**：
> 「`truncated` 是预算事实：retainer 因上限而省略了本可获得的内容。**它绝不表示上游不完整**——权限失败、跳过二进制文件、提供方部分失败与不可读候选项都留在工具领域字段中，绝不并入 `truncated`。」

**消费方**（表格）：`glob`（ItemRetainer/head）、`grep`（ItemRetainer/head）、`bash`（TextRetainer/tail 或 headTail）、`web_fetch`（TextRetainer/head 或 headTail）、`web_search`（ItemRetainer/head）。**`read` 不属于本库**——它的行窗口分页对窗口两侧各有字节上限，「单个 `Omitted` 值无法表示该窗口两侧」。

**证据**：`dsh-output-retention/README.zh.md` ——【注释提到但没细看】

### 8.3 llm-retry：重试

**哪类错误重试**（normal mode 默认合格集合）：**`EMPTY_RESPONSE`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`**。

**退避参数（normal mode 默认）**：**最多 5 次**，退避 **500ms → 10s**，**10% 抖动**。`jitterRatio` 的公式在代码里是**对称抖动**：
```js
// dsh-llm-retry/lib/index.js:47-48
const jitter = 1 - config.jitterRatio + 2 * config.jitterRatio * random();
return Math.min(exponential * jitter, config.maxDelayMs);
```

**两种模式**：
- **normal**：有界预算、合格 code 集合、可配置退避。
- **always**：**先询问下游恢复**（尊重下游的 `retry` 决定），然后**无尝试上限**地重试每个模型请求失败，只在成功、取消或插件释放时停止。代价明说：「always mode 会重试永久性失败——认证、配额、无效请求、协议与不可恢复的上下文错误会持续到成功、取消或释放」。

**最关键的设计原则——"先持久、后等待"**：
> 「任何定时器启动之前，重试就已通过会话日志计划，因此**崩溃或取消永远不会留下不可见的待处理重试**。」
- 顺序：追加 `llm/retry`（携带重试 id、提供方、模式、策略键、失败与**计划延迟**）→ 在可取消定时器上等待 → 追加 `llm/retry-started` → 返回 `{ kind: 'retry' }`。

**重试边界是"打开的 agent 步骤"，不是 `ctx.llm.stream()`** —— 理由非常具体：
> 「恢复运行在 agent loop 的 `agent/request-error` waterfall，即打开步骤扩展点上，**而不是包装 `ctx.llm.stream()`——原始流无法持久地区分已发出的分片**，而 loop 可以在同一个打开的轮次内重跑失败步骤。」

**是不是 stream-aware？** 是，但方式是"不试图在流内部重试"：直接 `ctx.llm.stream()` 的消费方**仍是单次尝试**，因为原始流无法持久地知道哪些分片已经发出去了。重试在 loop 层重跑**整个步骤**，「重试步骤会从持久表层历史中重建相同的显式提供方／模型请求；**失败分片绝不进入派生消息**」。

**abort 检查**：「取消或插件释放会**中止进行中的退避**、等待活跃的委派恢复结算，并使释放前捕获的回调只能以失败结束。」

**其他**：提供方给出且**符合策略边界**的有效 `Retry-After` 会**替换本地退避**（always mode 下超上限的提供方延迟使用配置的本地退避，**因此策略不会因该指令终止**）。**模型完全看不到重试**：「重试事件、延迟、提供方错误或失败的部分输出都不会到达模型」。每次重试**都是一次新的计费请求**。

**证据**：`dsh-llm-retry/README.zh.md` ——【注释提到但没细看】（5 次 / 500ms / 10s / 10% 这些默认值住在提供方适配器里，我没读那些包）
**代码级**：抖动公式 ——【源码明确】

### 8.4 repeat-tool-reminder：重复调用提醒

**怎么检测**：**精确匹配规范化**。
- 参数以**循环的 `JSON.parse` 输出**（或畸形参数 JSON 的原始字符串回退）到达 guard，因此「JSON 的值域就是全部输入域，**深度键排序加 `JSON.stringify` 是完整、确定性的同一性判定**——不存在 bigint、循环引用或 `undefined` 处理，因为没有输入路径能产生它们」。
- 链以 `(tool name, canonical arguments)` 为键；同一工具且规范化后参数相同（**忽略属性顺序**）的两次调用计为连续，换成另一条受跟踪调用则把计数重置为 1。
- 链保存在 **`WeakMap<Agent, Chain>`**（对象生命周期限制弱引用条目的寿命，**无需 dispose 监听器**）。

**几个精细的判定**：
- **不受跟踪的调用对链透明**：被 `include`/`exclude` 排除的调用既不递增也不重置，因此 `grep X → todo_write → grep X` 在 `todo_write` 被排除时仍算连续两次 `grep X` ——「穿插进循环的记录类工具不能掩盖循环」。
- **被拒绝的调用也计数**：检测位于 `tools/post-execute`，被 `tools/pre-execute` 拒绝的调用同样经过它——「模型反复尝试被拒绝的调用，恰恰是需要打破的循环」。
- **按 agent 分键，用户提示词时重置**：`agent/pre-step` 删除提交该提示词的 agent 链——「全新指令绝不会被当作循环」。
- **仅驻留内存**：恢复的会话以全新链开始。

**多少次触发**：默认 **`[3, 5, 8]`** —— 第 3 次给**简短提醒**，第 5 和第 8 次给**详细提醒**（列出工具与重复参数）。**只在精确达到所配置的次数时触发，超过后不再发送**。
- 首个阈值文案（原文）：
  > `You are repeating the exact same tool call with identical arguments. Carefully analyze the previous result before calling again: if the task is not complete, try a different approach or different arguments instead of repeating the call.`
- 后续阈值文案（原文）：
  > `Repeated tool call detected:` / `- tool: <toolName>` / `- consecutive_calls: <count>` / `- arguments: <canonicalArguments>` / `The repeated calls are not making progress. Do not call this tool with these exact arguments again. Inspect the latest result and choose a different action, different arguments, or finish the task if enough evidence has been gathered.`

**它是"建议"还是"阻止"？——纯建议，绝不阻止也不延迟。**
> 「**仅建议，不否决。** guard 用模型上下文丰富 post-execute 决策；它从不阻止或改写调用，因此 `PostToolDecision` 阻止仍是后续监听器的事。」
「尚未实现高阈值时升级为阻止形式，但 `PostToolDecision` 已支持阻止。」

**怎么投递**：随 post-execute 决策的 **`additionalContexts`** 传递，**绝不替换 `content`**（**用于审计的 `tool/result` 事件仍保留工具自己的输出**）；来源为 `{kind: 'plugin', plugin: 'repeat-tool-reminder', form: 'notice', summary: '<tool> × <count>'}`。循环会缓冲这段上下文，并在该步骤的工具结果之后**作为注入的 `user/message` 追加**，「会话将其渲染为普通的合成用户消息——模型可见、带有来源归属，且**无需新会话事件即可从会话日志重建**」。guard 始终通过 `next()` 委派，并把提醒放在下游决策的上下文数组**之前**，因此**两种决策变体（包括被阻止的调用）都会收到提醒**。

**其他常量**：`argumentsPreviewChars` 默认 **500**（「受上限约束的参数预览严格以 `… (+<omitted> more chars)` 结尾」）。**无效配置在启动时以清晰错误失败**——空的 `thresholds` 列表、小于 2 的重复次数或重复值——「绝不会静默改变行为」。

**已知限制**（诚实披露）：**仅精确匹配**（近似变体会绕过，「在没有需求证据前，不采用模糊匹配」）；**压缩不会重置链**；**subagent 之间不共享链**（「父 agent 与其 subagent 重复相同调用也绝不合并」）；合理的幂等轮询超过阈值后仍会收到提醒。

**证据**：`dsh-repeat-tool-reminder/README.zh.md`（概述、检测、提醒传递、模型体验的原文引用、已知限制）——【注释提到但没细看】
**结构证据**：`dsh-repeat-tool-reminder/lib/index.js` 有 71575 字节（含内联的错误类等）——【源码明确：文件存在】

### 8.5 timeout：超时（见第 4 节，这里只补分类要点）

- `deadline` 用 **`AbortSignal.any`** 融合 timer 与上游信号，「采纳最先中止的来源的原因，因此竞争会归结为单一原因」。
- `TimeoutReason` 携带**能力自有的 `code`** 与已流逝的 `timeoutMs`；**只有当超时胜出时 `timeoutOf` 才读取它**，上游胜出则保留普通的中止原因。
- **`timeoutMs <= 0` 是不启动 timer 的哨兵值**（只转发上游信号）——「该哨兵值服务于后端自有后台工作；外部请求提示在到达 `deadline` 之前先被验证为正有限值」。**绝不作为面向模型或插件的公开开关。**
- `idleWatchdog` **只在某个迭代器 `next()` 尚未完成时启动 timer**，并会因不产生值的传输活动通过 `pulse()` 重新启动，「因此**读取之间的消费方处理时间绝不计入空闲**」。
- **第一个中止原因决定分类**：「当上游取消早于本地 timer 发生时，即使自己的超时之后也会到期，该层也无法再报告」。
- 工具调用层（`dsh-tool-call-timeout-policy`）：协调式，`TOOL_TIMEOUT` 同时用作内部 `deadline` 分类码与结构化错误 `code`；**先交换信号再恢复**——「Cordis `next()` 忽略传入参数，因此包装层原地修改共享 `exec`：分发时把派生的截止时间信号换到 `exec` 上，并在 `finally` 中恢复调用方信号，**使 `tools/post-execute` 监听器永远看不到本插件可能已中止的信号**」。模型看到的错误：`Error: tool call timed out after <ms>ms`。
- **多包装层的语义由注册顺序决定**：「超时注册在外层时覆盖整个重试操作，注册在内层时覆盖每次尝试」。

**证据**：`dsh-timeout/README.zh.md`、`dsh-tool-call-timeout-policy/README.zh.md` ——【注释提到但没细看】

### 8.6 webhook（`dsh-webhook` / `dsh-webhook-github`）

**是什么**：Host 侧的 `ctx.webhookRuntime`——受信任程序化 webhook 规则的注册表 + 唯一内置动作（在 Web Workspace 中创建普通根会话）。接口只有 `register(rule)` 和 `dispatch(delivery)`；**提供方身份验证属于适配器包**。

**安全边界（明确）**：
- 「回调**可以执行任意受信任代码**」——规则是插件/部署方写的。
- **`deliveryId` 仅是来源信息；重复交付会再次运行规则**——「**无内置去重**——提供方重复交付可能创建重复会话；需要幂等性的规则自行负责」。
- 「**仅限进程内 fire-and-forget**——崩溃会丢失尚未接纳提示词的规则调用；**不存在队列、回放或重试**」。
- 「**无完成结果**——HTTP 接受与规则结算都不报告 Agent 成功、idle 或输出」。
- 规则失败被隔离：「某个回调抛出异常或其返回的 Promise 被拒绝时，只会记录日志，不会阻止同级规则」。
- **取消是协作式的**：「回调必须观察所提供的 signal；忽略取消的同进程代码无法被安全强制停止」。
- 模型可见性：「若规则包含外部文本，则由规则负责标明其**信任属性**。随附 GitHub 示例会把选定 PR 字段**标为不受信任的 JSON 元数据**」——即 prompt injection 防线在规则作者这一侧。
- 会话请求必须显式声明 `workspacePath` / `title` / `prompt` / `agentPreset` / `permissionPreset` —— 即 webhook 创建的会话**不隐式继承任何宽松默认**。

**证据**：`dsh-webhook/README.zh.md` ——【注释提到但没细看】

### 8.7 压缩（compaction）—— 我只做了很浅的确认

任务问的"稳定性机制"里我优先覆盖了重试/超时/溢出/重复提醒。**压缩我只确认了包结构存在**：`dsh-compaction`、`dsh-compaction-basic`、`dsh-compaction-tool-result-pruner`、`dsh-compaction-image-offload`。

**我没有读它们的 README 或代码，因此不在这里对"压缩是否只追加、永不删原文"做断言。** 需要的话应单独核实 `dsh-compaction/README.zh.md` 与 `dsh-session-projection*`。

### 设计取舍值得学的地方

1. **重试"先写日志再退避"**：这一条把"崩溃后留下不可见的待处理重试"整类 bug 消灭了。任何带退避的自动重试都应该先持久化意图。
2. **承认"原始流无法持久地区分已发出的分片"**，因此把重试边界抬到"打开的步骤"。这是对底层约束的诚实建模，而不是硬在流里重试然后产生重复文本。
3. **抖动公式写成 `1 - r + 2r·random()`**（对称抖动）而不是 `1 + r·random()`（只向上抖）。细节，但对避免同步惊群有意义。
4. **重复调用检测用"深度键排序 + JSON.stringify"做确定性同一性**，并且**论证了为什么这就完备**（"JSON 的值域就是全部输入域"）。这比上一堆模糊相似度算法可靠得多，也更容易解释。
5. **重复提醒只加 `additionalContexts`、绝不替换 `content`**——审计日志保留工具的真实输出，模型额外收到提醒。**审计与提示分离**再一次出现。
6. **提醒的"透明工具"设计**：被 exclude 的工具不递增也不重置，所以穿插的记录类工具掩盖不了循环。这是对真实 agent 行为的观察。
7. **spill 的 `encodeSegment` 追求单射而非"过滤危险字符"**：把非法字符转义成 `~XXXX` 使映射**对所有 JS 字符串都是单射**，因此分隔符、`../`、NUL 都无法逃出单个路径段。比黑名单过滤强得多。
8. **spill 产品的三道防线**：私有 root（0700）+ 不可预测文件名（随机前缀）+ `wx` 独占创建（拒绝任何已存在路径），共同保证"预置目标无法重定向写入"。
9. **`truncated` 只表示"预算事实"，绝不混入"上游不完整"**：把"我截断了"和"上游失败了"分成两个正交字段。工具输出语义最容易在这里变浑。
10. **`TextRetainer` 顺手修好 UTF-8/代理对边界**：字节窗口切割必须修剪不完整码点，否则模型会看到替换字符。这类"看起来小事但每次都会咬人"的细节值得单独立规矩。
11. **超时库只通知、不终止**：「让 promise 与 timer 竞速，会在子进程或套接字仍在泄漏时就让工具调用完成」——拒绝假完成。
12. **文件 IO 明确不设超时**：截止时间会中止操作系统仍会完成的工作，所以不给这个旋钮。知道什么时候**不**加机制同样重要。
13. **webhook 把信任标注的责任推给规则作者**，并明确"没有队列、没有去重、没有重试、没有完成结果"。一个扩展点最危险的状态是"使用者以为它有保证"。
14. **每个包 README 都有「已知限制」小节，且写明"这是当前包约束，不是通用对比或任务积压"**。这种把缺口当一等公民的记录方式，是整个代码库最值得学的一条工程习惯。

---

## 没查到 / 存疑

### 我明确没读的（**不等于不存在**）

| 内容 | 状态 |
|---|---|
| `dsh-experimental-agent-team*`（agent team 的 roster / mailbox / task-board / task-graph / journal） | **没读**。只确认了模块文件存在与体积。不作任何断言。 |
| `dsh-experimental-agent-team-profile`、`dsh-experimental-tool-agent-team` | **没读**。 |
| `dsh-hooks-codex` 的完整实现细节（配置解析、payload 字段差异、matcher 细节） | 只读了 README 前 60 行 + `dsh-hook-protocol` 的差异轴说明。**Codex 方言的逐字段差异没核实。** |
| `dsh-hook-protocol/lib/index.js`（15781 字节）的事件实现 | **没逐行读**。事件映射来自 claude-code README，不是代码。 |
| `dsh-compaction*` 四个包 | **没读**。因此**不对"压缩只追加、永不删原文"做断言**。 |
| `dsh-skill-filesystem`（磁盘发现优先级、frontmatter 格式） | **没读**。所以"skill 怎么从磁盘发现"我只能说"由该包负责"。 |
| `dsh-tool-fs` 的工具 schema 与 `denialSignatures` 分类 | 只在 grep 中看到 `[sandbox: ...]` 标记的渲染代码行，**没读完整文件**。 |
| `dsh-mcp-resources` 的完整行为 | 只读了工具名与 README 概述，**没读实现**。 |
| `dsh-llm-retry/lib/index.js` 的完整流程 | 只读了抖动公式与 README。`500 / 10000 / 5 次 / 10%` 这几个默认值来自 README，**它们实际住在 `dsh-llm-deepseek*` / `dsh-llm-pi-ai` 适配器里，我没读那些适配器**。 |
| `dsh-sandbox-windows-acl/lib/types-Cl_DXjhk.js`（64309 字节，含 AclSandbox 与 Win32 原语） | **没读**，只读了 `runner.js` 与 `lib/index.js`（364 字节的转发壳）。因此令牌/DACL 的**代码级**细节我只有 README 级证据。 |
| `dsh-sandbox-local/lib/index.js`（22673 字节，runner 链选择与 profile 构建） | **没读**。runner 链与 `full`/`partial` 均为 README 级证据。 |
| `dsh-subprocess-local/lib/index.js`（54277 字节） | 只读了 `:510-589`（windows-job 区）与 grep 命中的行，**其余没读**。 |
| `dsh-win32-process/lib/index.js` | 只读了 grep 命中的行，**没通读**。 |
| `dsh-fs-local/lib/index.js`（41311 字节，含 fsio.ts 与 win32.ts 的 DACL 保留） | **没读**。fsync、mode 保留、DACL 保留、硬链接发布均为 README 级证据。 |
| `dsh-goal/lib/index.js` 与 `dsh-goal-round-driver` 的续行实现 | **没读**。goal 的 phase 语义来自 README + 我的工具描述交叉验证。 |
| `dsh-schedule` 的 domain / update / runtime 实现 | 只读了 README 前 100 行。 |
| `dsh-plugin-manager` 的实现 | 只有 README 的 grep 结果。 |

### 存疑 / 需要小心的地方

1. **`dsh-authorization` 被任务清单归到"权限/沙箱"，但它其实是凭据获取（OAuth/API key）seam**，与工具权限无关。如果你在别处看到"DSH 的 authorization 管权限"，那是误读。
2. **`dsh-util-workspace-path` 很容易被误认为"路径边界执行者"**（名字里有 workspace path），但它**明确不做规范化、不访问文件系统**。真正的边界在 `dsh-fs-sandbox`（进程内围栏）和 `ctx.shell`（内核沙箱）。
3. **"沙箱"与"审批"的默认值是两个独立的默认**（`read-only` + `ask`），preset 只是 UX 捆绑。别把"默认 preset"当成"默认权限语义"。
4. **DSH 的 Windows 沙箱不是 AppContainer，也不是 Job Object 做文件隔离**：Job Object 用于**进程生命周期/杀树**，文件写限制用**受限令牌 + DACL + Low 完整性标签**。这两件事容易混。
5. **`taskkill` 与 Job Object 并存**：原生受管路径用 Job（`TerminateJobObject` / `KILL_ON_JOB_CLOSE`），fallback 与终端拆除用 `taskkill`。看到 `taskkill` 不代表"DSH 只靠 taskkill 杀树"。
6. **`dsh-atomic-write` 与 `dsh-fs-local` 的写入策略不同**——前者不 fsync、不保留权限/DACL；后者 fsync + 保留 mode + Windows DACL + 硬链接发布。问"DSH 怎么原子写"必须区分这两处。
7. **我的运行环境不能代表出厂默认**：我当前的策略是 `danger-full-access` + 审批禁用（`never`），且这是**被委派的子 agent 会话**（权限范围在启动时固定）。出厂默认应该是 `read-only` + `ask`（依据 `dsh-sandbox-policy` / `dsh-user-approval` README）。**不要用我的会话状态推断默认值。**
8. **Hooks 与 MCP 的安全姿态不同**：MCP 服务器由部署方配置且默认不启用，stdio 环境被清洗；Hooks 是**用户/部署方配置的任意 shell 命令**，通过 `dsh-shell` 执行器运行（有清洗环境、进程组取消、超时），但**不额外过沙箱审批**。这个差别值得在讲安全边界时讲清楚。
9. **两个 hook 方言的"为什么"是兼容性**，不是"DSH 支持两套机制"。差异只有 matcher pattern 的解读方式一个轴（`mode` 参数）。别把两个包说成两套独立引擎。
10. **Workflow 的 VM "不是安全边界"是源码原话**，而且"文件策略不限制网络访问"。不要把 workflow 说成"安全沙箱化执行"。
11. **`maxInlineTokens` 省略就是禁用策略**（不是有个默认值）。README 表格里默认列写的是"省略"。
12. **`dsh-repeat-tool-reminder` 是纯建议**，不会阻止调用；README 明说高阈值升级为阻止"尚未实现"。
