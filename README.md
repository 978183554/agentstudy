# agentstudy

一个本地运行、Web 界面的 AI 编程 Agent（Codex 的简化版）。单用户、单机、集成式。
当前已具备：会话事件日志、流式对话、工具（read_file / edit / run_command）、
以及多 Agent 任务编排（主控 Agent + 隔离 worktree 里的执行子 Agent + 确定性校验 + 任务账本）。

## 文档

| 文件 | 内容 |
|---|---|
| [AGENTS.md](./AGENTS.md) | 架构硬约束 + 分层 + 进度 + 安全底线 |
| [SPEC.md](./SPEC.md) | 产品与架构规格、里程碑、接入要点 |
| [S3-DESIGN.md](./S3-DESIGN.md) | 模型接入层设计（DeepSeek 流式 + tool_call 组装） |
| [S4-PROMPT.md](./S4-PROMPT.md) | 工具层任务说明 |
| [ORCHESTRATION-DESIGN.md](./ORCHESTRATION-DESIGN.md) | **多 Agent 编排系统设计（主控 / 执行 / 校验 / 任务账本）** |
| [src/tools/README.md](./src/tools/README.md) | 工具层设计记录 |
| [ai-native-agent-engineering/](./ai-native-agent-engineering/README.md) | 多 Agent 平台设计学习材料（15 篇） |
| [dsh-runtime-notes.md](./dsh-runtime-notes.md) / [dsh-source-notes.md](./dsh-source-notes.md) | DeepSeek Harness 源码与运行时笔记 |

## 快速开始

```powershell
# Windows 一键：自动装依赖、构建前端、启动并打开浏览器
.\start.cmd
# 或指定工作区（多 Agent 编排要求工作区是 git 仓库根目录）
.\start.cmd D:\work\your-repo

# 或者手动
npm install
npm run build            # 构建前端（不构建则回退到内置页面）
npm start                # 起服务并打开浏览器（打印带 token 的 URL）
npm start -- --workspace D:\work\your-repo --port 4319 --no-open

npm run typecheck
npm run verify:s4        # 工具层验收（不消耗 token）
npm run verify:orchestration   # 多 Agent 编排验收（不消耗 token）
```

需要 Node 24。后端零构建，直接 `node src/main.ts` 跑 TypeScript。
API key 可以在界面左侧「设置」里填，也可以用环境变量 `DEEPSEEK_API_KEY`。

## 多 Agent 编排怎么用

1. 在设置里填好 DeepSeek API key，工作区选一个 **git 仓库根目录**（隔离依赖 git worktree）。
   在输入框下方把权限模式从「只读」切到「可写工作区」——默认只读，不切模式不能派发写任务。
2. 直接在对话框里说任务。主控 Agent 会先用 `read_file` 了解代码，然后：
   - `spawn_task`：派发子任务（goal、writeSet 允许改的文件、acceptance 验收命令），
     子 Agent 在独立 worktree 中执行；
   - `wait_tasks`：等待并拿到结论与校验结果；
   - `list_tasks`：查看任务状态。
3. 子任务结束后自动做确定性校验（写集越界 / 依赖文件是否被改 / 补丁可应用 / 验收命令），
   全部通过才会把补丁应用到主工作区；否则保留失败原因、不应用。
4. 页面顶部会出现任务面板，显示每个任务的当前状态与原因。

## 当前状态

| 阶段 | 内容 | 状态 |
|---|---|---|
| S0–S2.7 | 约束、启动、记忆层、界面 | ✅ |
| S3 | 模型接入层（DeepSeek 流式） | ✅ |
| S4 | 工具层（read_file / edit / run_command） | ✅ |
| S5 | 编排层接通 + 前端渲染真实对话（M0） | ⬜ |
| M1 | 审批 / 路径边界 / 中断 / 分页 / resume / AGENTS.md 注入 | ⬜ |
| M2 | 追加式压缩 + 子 agent | ⬜ |
| O0–O4 | 多 Agent 编排（worktree 隔离 / 确定性校验 / 任务账本 / 恢复） | ✅ 见 ORCHESTRATION-DESIGN.md |
| O5 | 上下文按需加载（摘要索引 + 展开） | ⬜ |
