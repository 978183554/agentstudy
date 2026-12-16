# agentstudy

一个本地运行、Web 界面的 AI 编程 Agent（Codex 的简化版）。单用户、单机、集成式。
当前进度停在 **S4（工具层）**，下一步是 S5（编排层接通 + 前端渲染真实对话）。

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

```bash
npm install
npm start                # 起服务并打开浏览器（打印带 token 的 URL）
npm run typecheck
npm run verify:s4        # 工具层验收（不消耗 token）
```

需要 Node 24。后端零构建，直接 `node src/main.ts` 跑 TypeScript。

## 当前状态

| 阶段 | 内容 | 状态 |
|---|---|---|
| S0–S2.7 | 约束、启动、记忆层、界面 | ✅ |
| S3 | 模型接入层（DeepSeek 流式） | ✅ |
| S4 | 工具层（read_file / edit / run_command） | ✅ |
| S5 | 编排层接通 + 前端渲染真实对话（M0） | ⬜ |
| M1 | 审批 / 路径边界 / 中断 / 分页 / resume / AGENTS.md 注入 | ⬜ |
| M2 | 追加式压缩 + 子 agent | ⬜ |
| O0–O5 | 多 Agent 编排系统（见 ORCHESTRATION-DESIGN.md） | 设计稿 |
