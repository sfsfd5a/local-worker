# Changelog

## Unreleased

- 增加 `benchmarks/25-task/`：20 条 rewrite + 5 条 summary 的可复现任务集与输入，附 `npm run bench`。
- 增加 Issue 模板、CI badge 和 README 首屏参考指标（post-release）。

## 0.2.1 — First public release

- 零依赖的 Node.js 批处理流水线，面向 Ollama 本地模型。
- 请求前 token 预检；超长文本自动切块并 map-reduce 合并。
- 按模型分组执行，减少显存换入换出。
- 基于 `model|kind` EMA 的动态超时，下限跟随输出预算。
- JSON / JSON Schema 输出，校验必填字段。
- summary 60 字、rewrite 150 字硬上限；可被 `limits` 覆盖。
- summary points 结构校验：2–5 条、单项不超过 80 字、禁止拼接。
- rewrite/summary 限定词保真规则与 `meta.qualifier_risk` 启发式标记。
- 断点续跑（按输入 SHA-1）、`--force`、`--limit`、`--ids`。
- `fallback.jsonl` 补位队列；云端补位骨架和 `--trust-existing` 收口。
- `report.md` / `report.json`、契约测试、GitHub Actions CI。

### 已知限制

- 只适配 Ollama 原生 `/api/chat`，不支持 OpenAI 兼容的 `/v1` 作为本地执行端。
- 单机单并发；未测试 Linux/macOS、多卡和多用户并发。
- 不做语义验收；`status:"ok"` 只表示结构合法。
- 限定词风险标记是启发式的，不能保证零丢失。
