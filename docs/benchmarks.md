# 基准与实测数据

这份文档记录 local-worker 的设计依据和参考结果。所有数字来自一台具体的机器和一组具体的模型，不是跨硬件的保证。复现时请记录 Ollama 版本、模型 digest、显存和供电状态，否则数字不可比。

## 环境

| 项 | 值 |
|---|---|
| 机器 | 12GB 显存笔记本，Windows |
| Ollama | 0.40.21 |
| 监听 | `127.0.0.1:11434` |
| `OLLAMA_MAX_LOADED_MODELS` | 2 |
| `OLLAMA_NUM_PARALLEL` | 1 |
| `OLLAMA_KEEP_ALIVE` | 30m |
| `OLLAMA_KV_CACHE_TYPE` | q8_0 |
| `OLLAMA_FLASH_ATTENTION` | 1 |
| 模型 | `gpt-oss-20b:4k`（约 10.3GB）、`qwen2.5-coder:14b-16k`（约 10.4GB）、`bge-m3:latest`（406MB） |

这些 Ollama 参数不是运行前提，但它们解释了下面的数字。使用默认值时，耗时和显存占用会不同。

## 1. token 估算

用同一段文本分别请求两个模型，取 `/api/chat` 返回的 `prompt_eval_count`，减去模板基座：

| 模型 | 模板基座 | 600 汉字 | 净 token | 比例 | 600 英文字符 | 比例 |
|---|---|---|---|---|---|---|
| qwen2.5-coder:14b-16k | 30 | 395 | 365 | 0.61 tok/字 | 136（净 106） | 0.18 tok/字符 |
| gpt-oss-20b:4k | 68 | 485 | 417 | 0.70 tok/字 | 136（净 106） | 0.18 tok/字符 |

可用的粗算：**中文 0.6–0.7 tok/字，英文约 5.7 字符/token**。

两个容易踩的坑：

- 模板基座随模型变化（30 vs 68），不能只算正文；
- 中英文 token 密度差约 3.5 倍。统一按 1.5 字/token 设闸门，会把英文任务误杀 3–4 倍，或者让中文任务超额放行。

`estTokens()` 默认取上界：中文 0.75 tok/字，其他 0.22 tok/字符。故意高估，宁可切块，也不要吃 400。换机器或换模型后，`calibrate` 会用实测值覆盖这两个比例；上表是校准前的默认值。

### 1.1 自动校准

```bash
node src/calibrate.mjs --model qwen2.5-coder:14b-16k
node src/calibrate.mjs --model qwen2.5-coder:14b-16k --write
```

`calibrate` 用 `/api/show` 读上下文窗口，用两档同语言 prompt 的 `prompt_eval_count` 差算汉字/英文字符比例，用一次 64 token 生成算 tok/s，再用最短 prompt 的计数估计模板开销。不加 `--write` 只打印；加上后写入 `local-worker.config.json`，该文件被 `.gitignore` 忽略。

实测 qwen2.5-coder:14b-16k：ctx 16384、模板开销 30、汉字 0.625 tok/字、英文 0.2222 tok/字符、42 tok/s。旧默认汉字 0.75 偏保守；校准后预检更紧，切块更少。

## 2. 超限时 Ollama 的真实行为

不是静默截断，而是直接 HTTP 400，报文里带精确数字：

```text
request (20958 tokens) exceeds the available context size (4096 tokens)
```

| 输入 | 实测请求 | 目标模型 | 结果 |
|---|---|---|---|
| 30k 汉字 | ≈20,958 tok | gpt-oss-20b:4k | 400，可用 4096 |
| 40k 汉字 | ≈24,619 tok | qwen2.5-coder:14b-16k | 400，可用 16384 |

另一个细节：**冷模型可能先花约 11.6 秒加载权重，然后才报错**。“先发一次试试”的代价很高，所以要在请求前预检。

## 3. 模型切换与显存

| 场景 | 观测 |
|---|---|
| `gpt-oss-20b:4k` → `qwen2.5-coder:14b-16k` | 卸载 + 加载约 10.8 秒；前一个模型被卸载 |
| 两个大模型同驻 | 10.31GB + 10.40GB > 11.9GB 可用显存，不可行 |
| `bge-m3` 与任一 chat 模型同驻 | 可行（406MB） |

因此 worker 按模型分组执行，嵌入任务也按模型分别成组。200 条压力集全程只切换 1 次。

## 4. Ollama 接口的坑

| 坑 | 表现 | 正确做法 |
|---|---|---|
| `options.num_ctx` 走 `/v1/chat/completions` | 被忽略，仍按模型默认 4096 拒绝 | 用原生 `/api/chat` |
| 思考内容字段 | `/v1` 返回 `message.reasoning`，不是 `message.thinking` | 按 `reasoning` 读，或走 `/api/chat` |
| usage 统计 | 没有独立的 reasoning token 字段 | `completion_tokens` 已含思考，不要重复加 |

补充：`/api/chat` 的 `think` 参数对 gpt-oss 有效但不彻底。`think:false` 仍可能返回一段思考，`think:"low"` 会明显缩短。需要确定性输出时用 `"low"`；纯文本任务 `num_predict` 至少给 1200。

## 5. 嵌入

| 场景 | 耗时 |
|---|---|
| 16 条数组批量，热态 | 99ms（6.2ms/条） |
| 冷启动首请求 | 6.5s（含加载） |
| 8 个并发单条请求 | 无收益（`NUM_PARALLEL=1`） |

结论：嵌入用数组批量，不要并发单条。

## 6. 200 条端到端

任务构成：摘要 80（含 6 篇超长，走 map-reduce）、翻译 20、改写 20、代码审查 60、嵌入 20。

| 指标 | 值 |
|---|---|
| 最终结果 | 200/200 |
| 耗时 | 541 秒 |
| 平均吞吐 | 71.2 tok/s（按 eval token 计） |
| 模型切换 | 1 次 |
| 补位 | 0 条 |
| 6 篇超长文本 | 全部 map-reduce 成功 |

这次运行前修过两个边界问题，值得记录：

- **切块余量**：第一次 200 条里有 1 条在切块后差 8 个 token（need 3694 vs 可用 3686）。切块预算再乘 0.92 后通过。预检在这里是对的：它把问题拦在请求之前，而不是发出去再吃 400。
- **合并任务的超时下限**：早期下限固定 10 秒。复跑时，合并阶段的第一个任务很快完成，把 EMA 拉低，随后较慢的合并任务被误杀。下限改为跟随输出预算后，合并任务至少有约 22.5 秒。

> 口径说明：这组 200 条压力集使用的是当时的改写输入模板。后来改写输入简化为单主题，但 200 条没有整体重跑；25 条回归覆盖了当前改写输入。因此 200 条的吞吐适合作为量级参考，不应和 25 条结果直接横比。

## 7. 25 条长度/限定词回归

当前版本的 summary 上限 60 字、rewrite 上限 150 字，按 Unicode 码点计数；超限会定向压缩重试，仍超限则进入补位。切块阶段的块级摘要临时豁免长度校验，只校验合并后的成品。

测试集：20 条改写 + 5 条摘要（其中 5 篇长文切成 20 块）。

任务集与输入已随仓库提供：[benchmarks/25-task/](../benchmarks/25-task/)。在仓库根目录执行 `node src/orchestrator.mjs --tasks benchmarks/25-task/tasks.jsonl --out out-regression` 即可复跑。

| 指标 | 值 |
|---|---|
| 成功率 | 25/25 |
| 耗时 | 110 秒（2026-12-10，0.5.0 实跑；历史 88–190 秒） |
| 平均吞吐 | 107.2 tok/s |
| 改写 | 20/20 |
| 摘要 | 5/5 |
| 补位 | 0 条 |
| 改写成品长度 | 61–150 字；15 条低于 100 字，最短 61 字 |
| `qualifier_risk` | 3/25（同日多次 2–5/25） |

> 2026-12-10 在 0.5.0 上实跑：25/25、110 秒、107.2 tok/s、`qualifier_risk` 3/25。此前的 126 秒（12-08）与 190 秒（0.3.1 时期）保留为历史波动，不并入口径。
>
> **110 秒与 190 秒为什么不能横比**：110 秒那次模型已驻留（25 条合计 `load_ms` 最大 5ms，无冷加载），总耗时里生成占 38 秒、切块与合并占其余；190 秒那次含约 11.6 秒冷加载，且有 `bs-002` 合并重试（单条 43 秒）。0.5.x 没有做任何吞吐优化（见 CHANGELOG 0.5.0/0.5.1/0.5.2），差异来自运行条件与机器状态，不是性能改进。`qualifier_risk` 在多次运行间波动 2/25–5/25，属启发式标记的采样噪声，不是回退。成功率稳定，耗时和风险标记不要当常量。
>
> 同日另两次复跑：25/25、142 秒、93.1 tok/s，`qualifier_risk` 5/25；切块修复后为 25/25、190 秒、69.9 tok/s，`qualifier_risk` 5/25，其中 `bs-002` 合并重试 2 次、单条 43 秒。多次运行的成功率一致，耗时 88–190 秒（约 2.2 倍），风险标记 2–5 条；这组数据适合看波动范围，不要挑一个最好看的数字当常量。

几个已知边界：

- **长度合格不等于写得好**。150 字是硬上限，没有最低长度；单主题输入下成品偏短，语义质量仍要人工抽检。
- **限定词仍可能丢失**。2–5/25 的残留包括把“应”改成“一定”（新增绝对词），以及丢掉“不一定”（hedge 丢失）。`qualifier_risk` 是启发式标记，不拦截输出。
- **points 结构已校验，语义未校验**。points 必须是 2–5 条独立字符串、每项不超过 80 字，且不能包含 `','`、换行或嵌套 JSON；但校验不判断要点是否重复、遗漏，或与 summary 脱节。

## 8. 动态超时

公式：

```text
clamp(ema × factor + 3000, floor, 600s)
```

- `ema` 按 `model|kind` 维护；
- 首任务基线为 `clamp(90s + num_predict×20ms, 120s, 180s)`；
- `core = wall − load`，剥离冷加载；
- 有校准配置时，`floor = clamp((num_predict / tok_per_s) × 1000 × 1.5 + 3000, 10s, 60s)`，让下限跟随实测生成速度和输出预算；
- 没有校准配置时，退回 `floor = min(60s, max(10s, num_predict×25ms))`；
- 超时不重试：写 `code:"timeout"` 进补位队列。重试只对网络抖动有意义，对“模型就是慢”没有意义。

参考值：未校准时 1024 tok → 25.6s，900 tok（合并任务）→ 22.5s，review 1536 tok → 38.4s。按 42 tok/s 校准时，1000 tok → 约 38.7s，900 tok → 约 35.1s。

## 9. 语义抽检（12 条）

结构和 JSON 校验只能证明“跑完”。`benchmarks/semantic/` 用 12 条样本（6 改写、3 摘要、3 翻译）检查必须出现的事实、限定词和禁用表达：

```bash
node src/orchestrator.mjs --tasks benchmarks/semantic/tasks.jsonl --out out-semantic
node src/eval.mjs --tasks benchmarks/semantic/tasks.jsonl --out out-semantic
```

| 指标 | 值 |
|---|---|
| 任务完成 | 12/12 |
| 自动评分通过 | 11/12 |
| 平均事实覆盖 | 97%（同条件多次 97–99%） |
| 未过线样本 | `sem-sm-03`：漏“采样/全量/慢请求”，丢“应/可以”限定词 |
| 阈值边缘样本 | `sem-sm-01`：覆盖 83%，漏“数据库变更通知”，但限定词齐全，判通过 |

评分标准是复合的：状态 `ok`、加权事实覆盖 ≥ 75%、限定词不丢、无禁用表达；任何一项不满足都判失败。`sem-sm-03` 覆盖率 83% 仍失败，是因为同时丢了事实点和情态限定词，不是覆盖率低于 75%。它是**事实覆盖代理指标**，不是人工语义评分；通过不代表文风、准确性和可读性合格。`sem-sm-03` 的失败和 `sem-sm-01` 的漏点都是真实语义缺口，不是评分误判，保留在仓库里作为待改进样本。

## 10. 复现建议

- 记录 `ollama --version`、模型 digest、量化格式和显存；
- 使用固定供电模式，避免笔记本降频；
- 先跑 `--dry`，确认预检结果；
- 第一次跑压力集时观察 `report.md` 的 failures 和 fallback，不要只看总数；
- 语义质量用 `benchmarks/semantic/` 单独抽检；结构校验不能替代人工验收。

## 11. 本地 mock 集成测试

`test/mock-ollama.test.mjs` 起一个本地 HTTP server 模拟 Ollama，不需要模型和 GPU，覆盖四条容易回归的路径：

| 场景 | 期望 |
|---|---|
| 正常 JSON 响应 | `status:"ok"`，输出文本落盘 |
| HTTP 400 上下文溢出 | `code:"context_overflow"`，带 `needed` / `available` |
| HTTP 200 但非 JSON | `code:"invalid_json_response"` |
| 响应慢于 `--timeout` | `code:"timeout"`，`timeout_ms` 为指定值 |

```bash
node test/mock-ollama.test.mjs
```

它测试的是 worker 的协议解析、超时和结果落盘，不测试真实模型质量。`test/orchestrator.test.mjs` 覆盖最终退出码、embedding 维度和 `schema.required`；`test/embed.test.mjs` 覆盖多模型 embedding 与输入哈希续跑。CI 在 Node 18/20 上跑全部测试。

## 12. 没有测的部分

- 语义质量只有 12 条自动抽检，没有大规模人工 gold set；
- 多用户并发、多卡、32GB 以上显存没有测；
- Linux/macOS 没有测；
- 不同 Ollama 版本、不同量化格式的差异没有系统比较。
