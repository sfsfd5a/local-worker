# 批处理工作流

目标：让本地模型干完机械活，只把“跑不动”的少数任务交给云端。本文是五步 runbook；原理和数据见 [benchmarks.md](benchmarks.md)。

## 0. 一次性配置 Ollama

默认配置就能跑。如果希望复现参考结果，可以在 Windows PowerShell 中设置：

```powershell
setx OLLAMA_HOST 127.0.0.1:11434
setx OLLAMA_MAX_LOADED_MODELS 2
setx OLLAMA_NUM_PARALLEL 1
setx OLLAMA_KEEP_ALIVE 30m
setx OLLAMA_KV_CACHE_TYPE q8_0
setx OLLAMA_FLASH_ATTENTION 1
# 可选：把模型库放到空间更大的磁盘
setx OLLAMA_MODELS D:\Ollama
```

Linux/macOS 使用对应的 `export` 语句。改完要重启 Ollama 服务。

这些值不是必须。它们只影响显存占用、模型切换成本和缓存命中率；使用默认值时，耗时可能不同。

如果 Ollama 不在默认端口，设置 local-worker 的 `OLLAMA_URL`：

```bash
OLLAMA_URL=http://127.0.0.1:11434 node src/orchestrator.mjs --tasks tasks.jsonl --out out
```

## 1. 生成任务

从示例开始：

```bash
node src/orchestrator.mjs --tasks tasks.example.jsonl --out out-demo
```

要生成 200 条压力集：

```bash
node src/setup-batch.mjs
```

产出：

- `tasks-batch.jsonl`：200 条任务（摘要 80 / 翻译 20 / 改写 20 / 审查 60 / 嵌入 20）；
- `in/`：输入正文，其中 6 篇是刻意放大的超长文本。

模型名不同时用环境变量覆盖，不要改代码：

```bash
MODEL_TEXT=your-chat-model \
MODEL_CODE=your-code-model \
MODEL_EMBED=your-embed-model \
node src/setup-batch.mjs
```

## 2. 空跑预检

```bash
node src/worker.mjs --tasks tasks-batch.jsonl --out out-batch --dry
```

每条打印 `[dry ok]` 或 `[dry fail] need=… avail=…`，不加载模型、不发请求。先在这里把“注定 400”的任务挑出来。

压力集里的 6 篇长文会显示 `[dry fail]`，这是预期的：orchestrator 会在正式跑时切块。不要把 `[dry fail]` 直接当成任务失败。

## 3. 正式跑

```bash
node src/orchestrator.mjs --tasks tasks-batch.jsonl --out out-batch
```

orchestrator 做四件事，然后才轮到 worker：

1. 预检每条任务，估算 `正文 + system + 模板基座 + 输出预算`；
2. 超长的按预算的 0.92 切块（map）；
3. 调 worker 跑完全部块与普通任务；
4. 合并块结果（JSON 和 rewrite 走模型合并，translate/review 等纯文本直接拼接）、校验、写报告。

worker 与 orchestrator 在同一进程内协作，不需要子进程权限。这样在受限的沙箱或 CI 里也能跑。

## 4. 验收

先看 `out-batch/report.md`，三处就够：

- **summary**：ok / error / skipped 各多少；
- **failures**：每条失败都带 `code`，`context_overflow` 与 `timeout` 要分开看；
- **fallback**：需要补位的清单。

机器可读版在 `out-batch/report.json`，单条结果在 `out-batch/<id>.json`。有失败时进程退出码为 1。

## 5. 云端补位（可选）

只有 `fallback.jsonl` 非空才需要做这一步。这个文件由 orchestrator 在报告阶段汇总失败任务生成；单独跑 worker 不会产生它。每行类似：

```json
{"id":"task-001","kind":"summary","model":"your-model","input":"in/task-001.txt","reason":"context_overflow","message":"need 3694, avail 3686","timeout_ms":null}
```

补位端的契约只有三条：

1. 按任务的 `system` + 输入正文生成结果，遵守 `schema` / `required`；
2. 写 `out-batch/<id>.json`：`{"id","kind","status":"ok","model","input_sha1","output",…}`，`input_sha1` 用输入的 SHA-1；
3. 不要动 `fallback.jsonl`，收口交给 worker。

仓库里有一个可运行的骨架，接任何 OpenAI 兼容接口：

```bash
CLOUD_BASE_URL=https://api.example.com/v1 \
CLOUD_API_KEY=sk-… \
CLOUD_MODEL=your-model \
node scripts/cloud-fallback.example.mjs --tasks tasks-batch.jsonl --out out-batch
```

然后收口：

```bash
node src/worker.mjs --tasks tasks-batch.jsonl --out out-batch --trust-existing
```

worker 会读回写的结果，把已解决的条目移到 `fallback-resolved.jsonl`，剩余的留在 `fallback.jsonl`。

> `--trust-existing` 信任任何 `status:"ok"` 的既有结果，不校验 `input_sha1`。它只该在“确认结果来自补位端”时使用；日常重跑不要加这个参数。

## 6. 重跑与断点

| 需求 | 做法 |
|---|---|
| 中断后继续 | 直接重跑；已 `ok` 且输入未变的自动 `[resume]` |
| 输入改过 | 直接重跑；`input_sha1` 不匹配会自动重算 |
| 强制全部重算 | orchestrator 或 worker 加 `--force` |
| 只跑几条 | 直接调 worker：`--ids br-001,bt-001` 或 `--limit 10` |
| 换超时策略 | `--timeout 300000`（固定毫秒）或 `--timeout-factor 3`（EMA 倍数） |

orchestrator 负责整体编排，不提供 `--ids` / `--limit`；需要挑任务时直接调 worker。

## 7. 边界

- orchestrator **不会**自己调云端。补位必须是外部动作，否则“本地优先”就名存实亡。
- 嵌入请求默认 120 秒超时（可用 `--timeout` 覆盖）；失败会写 `error`，并和其他失败一样进入 fallback 队列。
- 补位是长尾，不是常态。如果 fallback 占比超过 10%，先查预检与模型选择，而不是加大云端配额。
- 这套工具**不做语义校验**。`status:"ok"` 只保证结构合法；摘要是否胡说、翻译是否准确，要你自己抽检。
