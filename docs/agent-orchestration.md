# 在 agent 或 CI 中驱动流水线（可选）

这份文档描述一种**编排端集成方式**，不是运行前提。任何 agent、CI 或普通脚本都能按 [workflow.md](workflow.md) 的五步跑；下面只是把“什么时候该跑、跑完怎么汇报”写成可复用的约定。

## 边界：本地当工人，编排端当大脑

不要把本地模型放进 agent 循环。常见 agent 环境的一次请求可能达到数万 token，长会话更高；本地 4k/8k/16k 窗口直接 400。即使塞得下，每轮重发历史也会把延迟放大到分钟级。

合理的分工是：

- **编排端**（云端模型、agent 或人）负责判断任务、选择模型、验收结果；
- **local-worker** 负责批量机械劳动：预检、切块、调用 Ollama、校验、落盘；
- **云端补位**只在长尾失败时发生，并且是一个显式动作。

## AGENTS.md 片段

把下面这段放进使用本仓库的 agent 工作区，agent 就知道何时该调用流水线：

```markdown
## 批量机械任务（改写 / 翻译 / 审查）

先读 docs/workflow.md，然后在仓库根目录：

1. node src/orchestrator.mjs --tasks <tasks.jsonl> --out <out-dir>
2. 读 <out-dir>/report.md：看 summary、failures、fallback
3. 若 <out-dir>/fallback.jsonl 非空，用云端按原 schema 补位，写回 <out-dir>/<id>.json
4. node src/worker.mjs --tasks <tasks.jsonl> --out <out-dir> --trust-existing
5. 汇报固定话术：
   「本地批量任务已完成，其中 N 条长尾超时任务已由云端补位完成。」

边界：本地模型只做工人，不跑 agent 循环；不要修改宿主 Agent 的启动配置。
```

## 汇报模板

```text
本地批量任务已完成，共 200 条，本地 199 条，云端补位 1 条。

- 耗时：约 9 分钟
- 失败：1 条，context_overflow；已由云端按原 schema 补位
- 抽检：12 条结构校验通过；语义未人工复核
```

固定话术的意义是让“本地/云端”的边界在汇报里可见，避免把云端结果说成本地成果。

## 与 agent 工具的关系

- agent 的 bash/终端工具执行 `node src/orchestrator.mjs`；
- 补位由编排端的云端模型完成，也可以通过 `scripts/cloud-fallback.example.mjs` 接外部 API；
- 全程不需要额外权限，除了读写工作目录；
- CI 跑 `node --check` 和全部 `node:test`；真实 Ollama 端到端测试需要自托管 runner 和模型缓存。

## 最小验收清单

- [ ] `report.md` 中 summary 的 ok 数符合预期；
- [ ] failures 按 `context_overflow` / `timeout` / `schema_invalid` / `invalid_json_response` 分类看过；
- [ ] `fallback.jsonl` 为空，或已按契约补位并收口；
- [ ] 抽检若干条输出，确认不是“结构合法但内容胡说”；
- [ ] 没有把 `--trust-existing` 用在普通重跑上。
