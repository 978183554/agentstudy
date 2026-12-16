# AGENTS.md

> 本文件是本仓库的**架构约束**。任何人（包括 AI 会话）改动本仓库前先读它。
> 违反下面「硬约束」的改动一律不接受——即使它能让某个功能更快跑起来。

## 这是什么

一个**本地运行、Web 界面**的 AI 编程 Agent。定位是「Codex 的简化版，agent 能力面完整」：
砍掉平台面（IDE 扩展、云任务、多前端、跨平台打包、桌面壳），保住能力面（工具、循环、权限、上下文、编排、扩展）。

单用户、单机、**集成式**（不是插件平台）。

---

## 一、硬约束（不可违反）

1. **集成式，不是插件式。** 没有插件加载器、没有运行期注册发现、没有插件清单。工具集是编译期静态的。
   加一个工具 = 改核心代码一处。**不要为「以后可能有第三方扩展」预留任何机制。**

2. **只有 `src/main.ts` 允许同时 import 各层的具体实现。** 它是唯一的 composition root，
   层间依赖靠构造函数手工传参，不用 DI 容器、不用装饰器。

3. **会话事件日志是唯一真相源。** 每次模型请求都从日志推导（`deriveMessages`）。
   禁止在内存里维护一份平行的消息数组、工具列表或权限状态。

4. **压缩只能追加事件，永远不能删除或改写历史。**
   压缩 = 追加一个 `compaction` 事件 + 投影时跳过被压缩区间。原始消息永远留在日志里。

5. **system prompt 必须是常量。** 会变的东西（时间、沙箱模式、运行状态）作为**消息**进会话序列。
   原因：DeepSeek 有前缀缓存（命中后价格差一个数量级），把易变内容写进 system prompt 会让整个前缀失效。

6. **默认只读。** 权限的默认模式是只读，可写必须显式开启。
   审批无人应答时，`ask` 必须**退化为拒绝**，绝不能退化为允许。

7. **工具返回规范化数据，渲染是纯函数。** 核心代码（`src/**`）里**不许出现一行 JSX**。

8. **一个 turn 一个取消信号**，贯穿 模型调用 → 工具执行 → 子进程。
   所有异步代码必须转发它，并在中止后收敛（不留后台僵尸进程）。

---

## 二、分层与目录

十层，从下到上。**分层是为了划清职责边界，不是让你建十个包**——集成式里它们就是目录。

| 层 | 目录 | 核心状态 | 特有故障模式 |
|---|---|---|---|
| 交互层 | `web/` + `src/surface/` | UI 状态 | 断连、重放不全 |
| 记忆层 | `src/session/` | **事件日志（唯一真相源）** | 上下文超限、历史丢失 |
| 提示词层 | `src/prompt/` | 无（纯函数） | **缓存失效（贵十倍）**、指令冲突 |
| 模型接入层 | `src/llm/` | 无 | 429、超时、流解析断 |
| 工具层 | `src/tools/` | 无 | 参数非法、结果过大 |
| 权限层 | `src/policy/` | 会话级模式 | 越权、误批 |
| 执行层 | `src/exec/` | 进程/容器句柄 | 进程杀不死、泄漏 |
| 编排层 | `src/orchestrate/` | turn/step、inbox | 无限循环、子 agent 失控 |
| 扩展层 | `src/extend/` | MCP 连接、技能索引 | server 崩溃、工具名冲突 |
| 存储层 | `src/storage/` | 文件 / SQLite | 磁盘满、格式迁移 |

横向关注点（贯穿所有层，不是层）：**协议**（`src/surface/protocol.ts`）、**可观测**（`src/log/`）。

### 边界规则（S2 之后用 eslint 强制）

- `src/kernel/` 只允许 import `src/kernel/ports.ts`，**不许** import 任何其他层的实现
- `web/**` 不许 import `src/**`（前端只能通过协议通信）
- 只有 `src/main.ts` 可以 import 所有层

### 注意：权限与执行必须分开

`src/policy/`（该不该允许，纯策略判断）和 `src/exec/`（用哪种方式跑：本地 / WSL / Docker）是两件事。
**合起来写，最后每个工具都会自己发明一套权限。**

---

## 三、代码规矩（Node 24 直跑 TypeScript）

后端**零构建**：`node src/main.ts` 直接运行 `.ts`。以下规则已在本机实测确认（Node v24.12.0）：

- ✅ 相对导入**必须写 `.ts` 后缀**：`import { x } from "./session/store.ts"`
- ❌ `import ... from "./store.js"` → `ERR_MODULE_NOT_FOUND`
- ❌ 禁止 `enum` / `namespace` / 构造函数参数属性 / 装饰器（Node 无法剥离这些语法）
- ✅ 内联类型导入可用：`import { mk, type Ev } from "./types.ts"`
- ✅ `node:` 前缀的内建模块正常

其他约定：

- ESM only（`"type": "module"`）
- `strict` + `verbatimModuleSyntax` + `erasableSyntaxOnly` → 类型导入必须写 `import type`
- 组合优于继承；**不要为「以后可能用到」建抽象**
- 不要引入构建步骤到后端；前端才用 Vite

---

## 四、当前进度

- [x] **S0** 约束与规格（`AGENTS.md` + `SPEC.md`）
- [x] **S1** 一条命令启动 + 浏览器连通（`npm start` → 带 token 的地址 → cookie → SSE）
- [x] **S2** 记忆层：事件日志 + fold + 回放（`npm run verify:s2` 六条全绿）
- [x] **S2.6** S2 上线后自查修掉的四个毛病（消息身份 / 尾部记录 / 打不开的原因 / 越界的补发位置；`npm run verify:s2.6` 五条全绿）
- [x] **S2.7** 界面成形：左侧会话列表（按工作目录分组）+ 设置里的 API key + 模型选择（拉官方列表、可手填）；`npm run verify:s2.7` 四条全绿
- [x] **S3** 模型接入层：DeepSeek 适配 + 流式解析 + 思考块 + 中止 + 重试；`npm run verify:s3` 五条全绿（**对着真实端点跑**）
- [x] **S4** 工具层：`read_file` / `edit` / `run_command` + 统一截断 + 静态注册表 + 接进主循环；`npm run verify:s4` 九条全绿（见 `src/tools/README.md`）
- [x] **S5** 编排层接通，前端渲染真实对话 → **M0 完成**
- [x] **M1 可用** 审批 / 路径边界 / 中断 / 分页 / resume / AGENTS.md 注入 / 目录浏览器；`npm run verify:m1`
- [x] **M2 好用** 追加式压缩 + 子 agent + todo；`npm run verify:m2`
- [x] **O0–O4** 多 Agent 编排首版（`ORCHESTRATION-DESIGN.md`）：主控 / 执行子 Agent（git worktree）/
  确定性校验 / 任务账本 / 崩溃恢复；`npm run verify:orchestration` 十条全绿
- [x] **O5** 上下文按需加载（压缩摘要 + `read_history` 区间展开）

M0 → M1 → M2 的顺序已完成。**M3（MCP / skills / hooks）与 M4（WSL/Docker / workflow / 持久终端）尚未开始。**
下一步不再提前扩机制：先每天真实使用，把难受的地方记到 `NOTES.md`。

---

## 五、怎么跑

```bash
npm install
npm start              # 起服务并自动打开浏览器（打印带 token 的 URL）
npm start -- --port 4319 --no-open
npm run build          # 构建前端到 dist/web（不构建则显示内置诊断页）
npm run dev            # 前端 HMR（5173），代理到 127.0.0.1:4319
npm run dev:server     # 后端（固定 4319，不开浏览器）
npm run typecheck
npm run verify:s2      # 记忆层验收（一致性 / 崩溃安全 / 补发 / 刷新 / 投影纯函数）
npm run verify:s2.6    # S2.6 四个修复的验收（消息身份 / 尾部记录 / 打不开的原因 / 越界补发）
npm run verify:s2.7    # 界面的验收（API key 保密 / 模型列表 / 会话记目录与模型 / 产物是新的）
npm run verify:s3      # 模型接入层验收（**需要 DEEPSEEK_API_KEY**，对着真实端点跑）
npm run verify:s4      # 工具层验收（直接调工具，不消耗 token）
npm run verify:s4 -- --with-model   # 额外跑"接进主循环"，会调用模型
npm run verify:orchestration        # 多 Agent 编排验收（worktree / 校验 / 账本 / 恢复，不消耗 token）
npm run verify:m1                    # M1 验收（审批 / AGENTS.md / 目录浏览器 / 角色边界）
npm run verify:m2                    # M2 验收（追加式压缩 / read_history / todo）
```

## 六、技术栈

| 部分 | 选择 |
|---|---|
| 运行时 | Node 24 + TypeScript（ESM，**后端零构建**） |
| 服务端 | Hono + `@hono/node-server` |
| 传输 | SSE（服务端→浏览器，带 seq）+ POST（浏览器→服务端） |
| 前端 | Vite + React 19 |
| 模型 | DeepSeek（OpenAI 兼容端点，`https://api.deepseek.com`） |
| 存储 | `node:fs` 追加 JSONL |
| 搜索 | shell out 到 `rg` |

## 七、明确不做

编辑器插件、桌面壳（Tauri/Electron）、移动端适配、macOS/Linux 适配、
插件系统、向量库式长期记忆、云任务。

---

## 八、安全底线

- HTTP 服务**只绑 `127.0.0.1`**，绝不绑 `0.0.0.0`
- 启动时生成随机 token；`GET /` 校验 token 后种 cookie，`/events` 校验 cookie
- 校验 `Host` 必须是 `127.0.0.1` / `localhost`（防 DNS rebinding）
- 任何网页都能向 `127.0.0.1` 发请求——一个拥有文件系统权限的 agent 被随便一个网页驱动是真实风险
