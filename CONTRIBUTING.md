# Contributing

欢迎提交 issue 和 pull request。这个仓库优先保持“小而可审计”：没有运行时依赖，没有隐藏的网络调用，没有自动云端回退。

## 开发环境

- Node.js 18+
- Ollama（只在跑真实端到端任务时需要）
- 不需要 `npm install`

## 提交前检查

```bash
node --check src/contracts.mjs
node --check src/chunk.mjs
node --check src/worker.mjs
node --check src/orchestrator.mjs
node --check src/calibrate.mjs
node --check src/eval.mjs
node --check src/setup-batch.mjs
node test/contracts.test.mjs
node test/chunk.test.mjs
node test/calibrate.test.mjs
node test/eval.test.mjs
node test/mock-ollama.test.mjs
node test/orchestrator.test.mjs
node test/embed.test.mjs
```

如果改动涉及真实调用，再用 `tasks.example.jsonl` 跑一遍：

```bash
node src/orchestrator.mjs --tasks tasks.example.jsonl --out out-demo
```

## 代码约定

- 只使用 Node.js 标准库和 Ollama HTTP API；不要引入运行时依赖。
- 新增校验逻辑优先放进 `src/contracts.mjs`，并补 `test/contracts.test.mjs`。
- 切块相关改动必须补 `test/chunk.test.mjs`；涉及 HTTP 协议或超时，补 `test/mock-ollama.test.mjs`；涉及调度、退出码或 embedding，补 `test/orchestrator.test.mjs` 和 `test/embed.test.mjs`。
- 语义抽检样本和期望值放在 `benchmarks/semantic/`，不要把它写成“自动语义验收”。
- 错误要可分类：至少能区分 `context_overflow`、`timeout`、`schema_invalid`、`invalid_json_response`、`input_missing`。
- 不要把“语义质量”写成自动通过条件；结构校验和语义验收要分开。
- 不要自动调用云端。补位必须是显式的外部动作。
- 文档和报错信息使用简洁中文；代码标识符使用英文。

## Pull request

请说明：

1. 改了什么、为什么；
2. 有没有改变任务契约或输出格式；
3. 跑了哪些检查，是否有真实模型端到端结果；
4. 已知限制或未覆盖的场景。

如果改动会影响基准数字，请在 PR 中注明旧口径和新口径，避免把不同任务集的结果直接比较。
