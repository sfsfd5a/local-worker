# local-worker

[English](README.en.md) | 中文

[![CI](https://github.com/sfsfd5a/local-worker/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sfsfd5a/local-worker/actions/workflows/ci.yml)

**把 Ollama 本地模型当作批量工人，而不是 agent。**

> **当前状态**：代码 0.6.0（`3ba145a`）｜tag `v0.6.0` 已推送并发布 [GitHub Release](https://github.com/sfsfd5a/local-worker/releases/tag/v0.6.0)（zip + sha256）｜200 条：strict 192/200、625 秒、72.0 tok/s；放宽链 196/200（4 条云补位）｜25 条回归的语义结论是“未判定”，不是“通过”。

local-worker 是一个零运行时依赖的 Node.js 批处理流水线：输入 JSONL 任务，输出结构化 JSON、可读报告和补位队列。它只负责把一批机械任务跑完，不运行 agent 循环，也不维护对话历史。参考环境下，25 条回归 25/25、127 秒（0.6.0 实跑；历史 88–190 秒）；200 条压力集 strict 192/200、625 秒，放宽链 196/200（0.6.0 实跑；0.2.0 为 200/200、541 秒）。两套任务集不可直接横比，见下方“边界与已知限制”。

适合的场景：摘要、翻译、改写、代码审查、文本嵌入，以及任何“输入固定、输出可校验、任务彼此独立”的批处理。长尾失败会进入 `fallback.jsonl`，由你选择的云端模型补位。

## 为什么需要它

本地模型的主要限制是上下文窗口小、冷启动慢、长任务容易超时。把它放进 agent 循环，会遇到两个问题：

- agent 的一次请求可能达到数万甚至数十万 token，4k/8k/16k 的本地窗口直接 400；
- 即使塞得下，每轮重发历史也会把延迟放大到分钟级。

批处理不需要这些。任务之间没有依赖，提示词固定，结果可以结构化校验。local-worker 把工程问题集中在四件事上：**不超限、不空转、可恢复、可验收**。

## 特性

- **请求前预检**：正文、system、模板基座和输出预算一起估算；超限直接切块，不先发一次等 400。
- **map-reduce 切块**：超长文本按预算留余量切开，逐块处理，再合并成最终结果。
- **句界安全切块**：优先在句子边界切，超长句再退化到标点/码点；不会把代理对切成两半，也不会硬切在句子中间。
- **本机自动校准**：`calibrate` 实测当前模型的 token 比例、模板开销和生成速度，写成本地配置；换机器不用改代码。
- **语义三态**：`semantic_audit` 输出 `pass` / `fail` / `unchecked`；没有 `expected` 的任务不冒充通过，默认不阻塞退出码。
- **结果风险字段**：`rewrite_fidelity_risk`、`points_summary_gap`、`cross_chunk_risk`，只做启发式标记，可被 `min_quality` 用作补位门槛。
- **token 账本**：每次调用记 prompt/completion，输出“全云端 vs 本地+补位”对照；价格可选。
- **机检信号**：`signal-audit` 提供 S-a 跨节数值矛盾与 S-c 时态越界两条可复现检查。
- **B 侧执行器**：读补位清单、过 policy/审批/预算、调云、写回、审计、记账；默认 dry-run。
- **优雅停机**：SIGINT/SIGTERM 完成当前任务后退出；`inflight.json` 与 `recovered.jsonl` 标记被 SIGKILL 打断的条目；锁带 fencing 与 drain。
- **语义抽检**：附带 12 条带事实/限定词期望的抽检集和自动评分脚本，把“跑通”和“说对”分开。
- **按模型分组**：同一模型的任务连续执行，减少显存换入换出；嵌入任务也按模型单独分组。
- **动态超时**：按 `model|kind` 维护指数滑动平均，阈值随输出预算调整，并剥离冷加载时间。
- **结构化输出**：支持 Ollama 的 `format:"json"` 和 JSON Schema，校验任务级 `required`、JSON Schema 的 `required`、长度和 points 结构。
- **限定词风险标记**：rewrite/summary 注入“保留可能、通常、条件”的规则，并在 `meta.qualifier_risk` 中标记可疑输出。
- **断点续跑**：按输入内容的 SHA-1 判断是否已处理，chat 与 embedding 都适用；中断后直接重跑即可。
- **补位队列**：失败任务写入最小化的 `fallback.jsonl`（不含路径与错误原文），用 `src/fallback.mjs` 取 prompt、导入结果；补位不是隐藏的重试。
- **零运行时依赖**：只用 Node.js 标准库和 Ollama HTTP API。

## 要求

- Node.js **18 或更高**。
- 一个正在运行的 [Ollama](https://ollama.com/) 服务。
- 至少一个 chat 模型；如果跑嵌入任务，再准备一个 embedding 模型。
- 不需要 `npm install`，仓库没有运行时依赖。

参考环境是一台 12GB 显存的 Windows 笔记本，使用 `gpt-oss-20b:4k`、`qwen2.5-coder:14b-16k` 和 `bge-m3:latest`。更小的模型也能跑，改任务里的 `model` 即可。

## 快速开始

先确认模型名：

```bash
ollama list
```

换机器或换模型后，先跑一次校准。不加 `--write` 只打印建议值，不落盘：

```bash
node src/calibrate.mjs --model your-chat-model
node src/calibrate.mjs --model your-chat-model --write
```

`--write` 会生成 `local-worker.config.json`，预检比例、模板开销和超时下限按实测值调整。该文件已在 `.gitignore` 中，不需要提交。

把 `tasks.example.jsonl` 里的 `model` 改成你本机已有的模型，然后跑三条示例任务：

```bash
node src/orchestrator.mjs --tasks tasks.example.jsonl --out out-demo
```

看结果：

```bash
cat out-demo/report.md
```

首次运行需要加载模型，几十秒属于正常。示例包含摘要、翻译和嵌入各一条；嵌入结果会比较大，这是向量本身的大小。

> 路径含非 ASCII 字符（例如中文目录）时，用 `node src/...` 直接调用。部分 Node 版本的 `npm run` / `node --run` 在非 ASCII 路径下找不到 `package.json`。

### 跑 200 条压力集

仓库自带一个生成器，会创建 200 条混合任务（摘要 80、翻译 20、改写 20、代码审查 60、嵌入 20），其中 6 篇是刻意放大的长文：

```bash
node src/setup-batch.mjs
node src/worker.mjs --tasks tasks-batch.jsonl --out out-batch --dry
node src/orchestrator.mjs --tasks tasks-batch.jsonl --out out-batch
```

空跑（`--dry`）不会加载模型，只打印预估结果。6 篇长文会显示 `[dry fail]`，这是预期的：orchestrator 会在正式运行时先切块。

模型名不同时用环境变量覆盖，不要改代码：

```bash
MODEL_TEXT=your-chat-model \
MODEL_CODE=your-code-model \
MODEL_EMBED=your-embed-model \
node src/setup-batch.mjs
```

### 长度超限的三种处置

`output_invalid` 且错误全是长度超限时，可用 `--repair` 选一条处置链，按顺序尝试：

| 策略 | 行为 | 适用 |
|---|---|---|
| `relax` | 按放宽上限复核后直接接受，不重调模型；默认 summary 90 / points 180 | 模型内容可用、只是超几个字 |
| `reformat` | 用纠正指令重试，仍按严格上限验收 | 想守住 60/80 契约 |
| `cloud` | 本地不再修，留在 `fallback.jsonl` 等云端补位 | 长度或结构本地修不动 |

```bash
# 优先放宽，失败再重排，最后入云；三项都写才显式声明完整偏好
node src/orchestrator.mjs --tasks tasks-batch.jsonl --out out-batch --repair relax,reformat,cloud

# 只重排（默认），不放松契约
node src/orchestrator.mjs --tasks tasks-batch.jsonl --out out-batch
```

放宽只抬高任务已有的上限，不放过 points 数量、拼接、缺字段等结构错误；可用 `--relax-summary 100 --relax-points 200` 改阈值。默认不写 `--repair` 时仍是 `reformat`，不会静默放松验收。

## 它如何工作

```text
tasks.jsonl
   │
   ▼
预检 ──► 超限? ──是──► 切块（map）──► 逐块执行 ──► 合并（reduce）
   │                                                        │
   否                                                       ▼
   └──────────────────────────────► 执行 ──► 校验 ──► out/<id>.json
                                                   │
                                                   └──► report.md / report.json
                                                   └──► fallback.jsonl
```

1. **预检**：估算 `正文 + system + 模板基座 + 输出预算`。超过上下文就标记 `context_overflow`，不发送请求。
2. **切块**：长文按预算留余量切开；优先句子边界，超长句退化到标点/码点，避免切断语义或代理对。块级摘要暂时关闭长度校验，只校验合并后的成品。
3. **分组**：按模型聚合同类任务。12GB 显存通常放不下两个 10GB 模型，分组能把切换次数从“任务数”降到“模型数”。
4. **执行与超时**：通过 Ollama 原生 `/api/chat` 调用；超时阈值按 `model|kind` 的 EMA 动态调整，冷加载时间不计入核心耗时。
5. **校验与补位**：检查 JSON、必填字段、长度和 points 结构。不可重试的失败写入 `fallback.jsonl`；已成功的任务按输入 SHA-1 跳过。

## 任务契约

`tasks.jsonl` 一行一条任务：

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 唯一标识，决定输出文件名 `out/<id>.json` |
| `kind` | 是 | `summary` / `translate` / `rewrite` / `review` / `embed` 等；只影响默认预算和分组，不会自动生成提示词 |
| `model` | 是 | Ollama 模型名，必须与 `ollama list` 一致 |
| `input` | 是 | 相对仓库根目录的输入文件路径 |
| `system` | 否 | 任务指令。**提示词必须写在这里**，kind 不会替你生成 |
| `format` / `schema` | 否 | `"json"` 或 JSON Schema，启用结构化输出 |
| `required` | 否 | 任务级必填字段；JSON Schema 的 `required` 也会校验，缺失判失败 |
| `limits` | 否 | 覆盖默认输出上限，例如 `{"summary":80}`；`null` 关闭该 kind 的长度校验 |
| `params` | 否 | `num_predict` / `temperature` / `seed` |
| `think` | 否 | `false` / `"low"` / `"high"`；gpt-oss 建议 `"low"` |
| `num_ctx` | 否 | 覆盖模型默认上下文窗口 |
| `egress_level` | 否 | `L0`–`L3`，出境载荷档位；默认 `L0`，`secret` 只能是 `L0`（见 docs/roadmap/egress-levels.md） |

示例：

```json
{"id":"ex-summary","kind":"summary","model":"gpt-oss-20b:4k","input":"examples/summary.txt","system":"你是技术编辑。用 60 字以内概括正文，并给出 2-5 条要点。只输出 JSON。","format":"json","schema":{"type":"object","properties":{"summary":{"type":"string"},"points":{"type":"array","items":{"type":"string"},"minItems":2,"maxItems":5}},"required":["summary","points"],"additionalProperties":false},"required":["summary","points"],"params":{"num_predict":600,"temperature":0},"think":"low"}
```

成功结果：

```json
{"id":"ex-summary","kind":"summary","status":"ok","model":"gpt-oss-20b:4k","input_sha1":"…","output":{"summary":"…","points":["…"]},"meta":{"attempts":1,"time_ms":2912,"tok_per_s":46.1}}
```

熔断打开时批次退出码 11（剩余任务标 `deferred`）；只有 `timeout` / `network` / `429` / `5xx` / `oom` 这类模型级失败计入熔断，`context_overflow`、`schema_invalid` 等任务级失败只记失败、不停批。同目录已有实例运行时退出码 10（`run.lock`）。

### 退出码

| 码 | 语义 | 现状 |
|---|---|---|
| 0 | 全部成功（或仅 `skipped`/`deferred` 之外无失败） | 已实现 |
| 1 | 有失败任务（含 `deferred` 之外的非 ok 结果） | 已实现 |
| 2 | 参数错误或门禁拒绝（`fallback --show/--import`） | 已实现 |
| 10 | `run.lock` 冲突，同目录已有实例 | 0.5.0 起 |
| 11 | 熔断打开（剩余任务 `deferred`），**优先于 1** | 0.5.0 起 |
| 12 | `schema_version` 不匹配 / 磁盘满 | 未实现（B 侧预留） |
| 13 | 锁被接管（fencing 失效）或 drain 拒绝启动 | 0.6.0 起 |
| 130 | 收到 SIGINT/SIGTERM，完成当前任务后退出 | 0.6.0 起 |

失败时 `status:"error"`，并带 `error.code`（例如 `context_overflow`、`timeout`、`schema_invalid`、`invalid_json_response`、`input_missing`）以及 `needed` / `available`。

## 补位：把长尾交给云端

local-worker 不追求无人值守：**人在环路是特性，不是缺陷**。需要“跑完自己交代、失败自己补位”的场景，用 supervisor（B），不要在这里加自动降级。

orchestrator **不会**自己调用云端。它只把失败任务写进 `out-batch/fallback.jsonl`，而且清单是最小化的：`id / kind / model / input_sha1 / classification / reason / stage / bytes`，不含输入路径、正文和错误原文。切块合并失败时，额外带 `merge_input_path` 与 `merge_input_sha1`，补位端应优先读合并输入（通常只有几 KB 的块级结果），而不是重新摘要全文。补位是显式的外部动作，这样“本地优先”才不会被悄悄替换成“云端优先”。

最小流程：

1. 看 `out-batch/report.md` 的「补位清单」表（id / kind / 分类 / 原因 / 输入）；
2. 取一条的完整 prompt（system + user + 输出要求，只打在终端）：

```bash
node src/fallback.mjs --show bs-004 --tasks tasks-batch.jsonl
```

3. 把云端结果保存成文件，导入时重新校验长度、结构、必填字段和输入哈希：

```bash
node src/fallback.mjs --import bs-004 result.txt --tasks tasks-batch.jsonl --out out-batch
```

导入会写入 `out-batch/<id>.json`，带 `provenance:"cloud"` 与 `input_sha1`，并追加 `fallback-resolved.jsonl`。默认续跑**不会**跳过这类结果，必须显式放行：

```bash
node src/worker.mjs --tasks tasks-batch.jsonl --out out-batch --trust-provenance=cloud
```

> `--trust-existing` 仍然只跳过哈希校验；它不再顺带信任 `provenance:"cloud"` 的结果。云端写回必须用 `--trust-provenance=cloud`，否则等于把“补位端写坏了”变成“本地产出 ok”。

`--include-path-in-manifest` 默认关闭；开启后清单重新带 `input` 路径，适合“这台机器只有我一个人”的场景。

### 审批：默认拒绝

`cloud_allowed` 默认 `false`——任务行里没有显式写 `"cloud_allowed": true`，任何云端入口都不会发送它。`secret` 任务还需要一条绑定输入哈希的审批记录：

```bash
node src/fallback.mjs --approve bs-004 --tasks tasks-batch.jsonl --ttl-hours 24
node src/fallback.mjs --list-pending --tasks tasks-batch.jsonl --out out-batch
node src/fallback.mjs --revoke bs-004
```

审批写 `approvals/<id>.json`（id / sha1 / classification / 过期时间），审计写 `approvals/audit.jsonl`。输入内容一变，审批自动失效。`--show` 对 `secret` 默认只打印 id、哈希和分类；必须加 `--allow-secret-show=<该任务 id>`（值必须相等）且显式给 `--actor`，才显示正文；未带 flag、值不符、缺 actor 都记 `show_blocked` 审计。

非 `secret` 任务可以用策略批量预授权，避免逐条签。`approvals/policy.json`：

```json
{
  "approved_by": "local-user",
  "expires_at": "2026-12-16T00:00:00.000Z",
  "allowed_classes": ["public", "internal"],
  "path_prefixes": ["reports/", "in/public/"]
}
```

策略只覆盖非 `secret`；`secret` 永远需要逐条审批。策略还限制任务类型与体积：

- `allowed_kinds` 默认 `["summary","translate","rewrite"]`；`review` 与 `embed` 默认不走策略，需要逐条审批。
- `max_bytes_per_task` 默认 256KB，可按 `bytes_by_kind` 覆盖（例如 summary 262144、translate 131072）；超限直接拒绝并返回 `needed_bytes`。

审批记录用独立的 `approvals/token.key` 签名，审计用 `approvals/audit.key`；两把密钥分开，轮换互不影响。审计每行带 HMAC-SHA256 签名，超过 5MB 自动轮转到 `audit-<时间>.jsonl`。`--allow-secret-show` 必须同时给 `--actor`。

审批令牌有三种 scope，默认逐任务：

```bash
node src/fallback.mjs --approve bs-004                        # 单任务，绑定 input_sha1
node src/fallback.mjs --approve bs-004 --scope batch --batch b1
node src/fallback.mjs --approve bs-004 --scope class          # 只对非 secret
```

批次与分类审批靠 `batch` 字段或 `classification` 匹配，不绑定单个哈希；`secret` 只接受单任务审批。审计记录带 `actor`（默认操作系统用户名，可用 `--actor` 覆盖），`--show` 的 `show` / `show_blocked` 记录能回答“谁、何时、看了哪条 secret 的 prompt”。

策略预授权默认**关闭**：`policy.json` 里的 `enabled: true` 只是声明，运行时还必须显式加 `--allow-policy` 才生效。

仓库还提供一个可运行的骨架，接任意 OpenAI 兼容接口：

```bash
CLOUD_BASE_URL=https://api.example.com/v1 \
CLOUD_API_KEY=sk-… \
CLOUD_MODEL=your-model \
node scripts/cloud-fallback.example.mjs --tasks tasks-batch.jsonl --out out-batch
```

补位应该是长尾，不是常态。如果 fallback 占比超过 10%，先检查预检、模型选择和超时配置，而不是直接加大云端配额。

> 如果你同时使用 `local-worker-supervisor`（B），A 的隐私边界由 B 的 `policy.json` 决定；A 本身不感知 B 的存在，也不对 B 的出境负责。

## 两个调参建议

来自实际任务的观察，不是通用结论：

- **专业文本可能被“复述”而不是改写**。150 字硬约束下，模型有时会为了不超长而直接照抄原句。需要深度改写时，在 `system` 里明确加一句：“必须大幅调整句式结构，不要照抄原句。”
- **summary 的硬约束可能逼出“拼接要点”**。60 字上限下，模型可能为了凑字数把多条要点塞进一句。长文摘要建议把 `limits.summary` 放宽到 80 左右，例如 `"limits":{"summary":80}`；或者在 `system` 里写“不要为凑字数拼接要点，宁可少写”。

## 语义抽检

成功率和 JSON 校验只能说明“跑完、结构对”。为了给语义质量一个可重复的证据，仓库附带 12 条抽检集：6 条改写、3 条摘要、3 条翻译。每条都标了必须出现的事实、不能丢的限定词和禁用表达。

```bash
node src/orchestrator.mjs --tasks benchmarks/semantic/tasks.jsonl --out out-semantic
node src/eval.mjs --tasks benchmarks/semantic/tasks.jsonl --out out-semantic
cat out-semantic/semantic-report.md
```

通过判定是复合的：状态必须为 `ok`，事实覆盖率 ≥75% 是基础线，同时不能出现禁用表达、不能丢失限定词；任何一项不满足都会判失败，不是只看覆盖率。

最近一次实跑 12/12 完成、11/12 通过，平均事实覆盖 97%（同条件多次为 97–99%）。唯一未过线的是 `sem-sm-03`：覆盖率 83%，高于 75%，但摘要漏掉“采样/全量/慢请求”，并丢失“应/可以”的情态限定词，两项同时触发失败。另有一条 `sem-sm-01` 同样是 83%，漏掉“数据库变更通知”，但限定词齐全，所以通过。这解释了“83% 过、83% 不过”：覆盖率是必要条件，不是唯一判据。这两个都是真实语义缺口，不是脚本误判。

这是**事实覆盖代理指标，不是人工 gold set**。它能发现抽检集标注的事实漏点和限定词漂移；只有当样本标了对应事实时，才会顺带发现事实性错译。它不能判断翻译是否地道、改写是否连贯，也不能替代人工判断文风、准确性和可读性。

## 语义三态与风险字段

`out/<id>.json` 的 `meta` 现在带三块（都可空）：

- `semantic_audit`：`pass` / `fail` / `unchecked`。只有任务带 `expected` 才判定；`unchecked` 不等于通过。
- `audit_result`：改写保真、points 与 summary 脱节、跨块丢数字；启发式标记，不是判定。
- `quality`：`{score, difficulty}`。任务设了 `min_quality` 且分数低于门槛，结果改判 `quality_below_min` 并进入补位队列。

`--strict-semantic` 才把语义 fail 计入退出码；默认只写报告。

## token 账本

```bash
node src/ledger.mjs --root . --out out-batch
cat out-batch/ledger-summary.md
```

每次模型调用写一条 `ledger.jsonl`；报告给出本地 / 补位 / 全云端基线的 token 与费用对照。价格用 `policy.pricing` 或 `LW_CLOUD_PRICE_INPUT_PER_1M` / `LW_CLOUD_PRICE_OUTPUT_PER_1M` 配置，未配置时费用为 n/a。

## B 侧执行器（默认 dry-run）

```bash
node src/cloud-executor.mjs --root . --tasks tasks.jsonl --out out-batch --dry-run --limit 3
node src/cloud-executor.mjs --root . --tasks tasks.jsonl --out out-batch --execute --policy approvals/policy.json --allow-policy --egress-level L3 --budget-tokens 20000
```

三道门必须同时过：`cloud_allowed=true`、有效审批或 policy、预算上限；`stage=merge` 读 `merge_input_path`，不拿原任务重摘要全文。L0/L1 不含正文，执行器直接阻断；L2/L3 出境前做 leak scan。

## 机检信号

```bash
node src/signal-audit.mjs draft.md --genre plan
```

- S-a：同一量在不同节给出两个值（跨节才报）。
- S-c：方案/可行性/请示里出现“已/调查显示/据统计/提升至/达到 + 效果数据”。

命中只作初筛，两条都可能被特殊文体豁免，最终以人工复核为准。

## 参考结果


在一台 12GB 显存的 Windows 笔记本、Ollama 0.40.21 上：

| 场景 | 结果 |
|---|---|
| 200 条混合压力集（0.6.0 strict） | 192/200，625 秒，72.0 tok/s，模型切换 1 次，0 条补位；8 条摘要长度超限 |
| 200 条混合压力集（0.6.0 + repair 链） | 196/200，4 条云补位；只增量重跑 8 条、62 秒，放宽上限 summary 90 / points 180 |
| 200 条混合压力集（0.2.0） | 200/200，541 秒，71.2 tok/s，模型切换 1 次，0 条补位 |
| 25 条长度/限定词回归 | 25/25，127 秒、86.7 tok/s（0.6.0 实跑），0 条补位；`qualifier_risk` 2/25 |
| 12 条语义抽检 | 12/12 完成；11/12 通过复合判定（本次覆盖 97%；另有 1 条覆盖率 83%、限定词齐全而通过） |
| 0.6 单元/mock 测试 | 144/144，22 个测试文件（新增语义三态、质量分、账本、S-a/S-c、B 执行器、fencing、优雅停机、三档修复） |
| 3 条示例任务 | 3/3，约 14–31 秒（取决于是否冷启动） |

> 口径提示：200 条压力集对应 0.2.0 时期的两段 rewrite 输入；25 条回归对应 0.2.1 的单主题输入。两套任务集不同，成功率与耗时不可直接横比。25 条回归在 2026-12-08 的多次实跑为 88–190 秒、`qualifier_risk` 2/25–5/25；差异来自模型热态、采样和合并重试（本次 `bs-002` 合并尝试 2 次、单条 43 秒），成功率稳定，耗时和风险标记不要当常量。

前几行的成功率和耗时表示请求成功、JSON 可解析、必填字段齐全，**不表示单条输出语义合格**；语义抽检也只覆盖 12 条样本。模型、量化、显存、供电状态都会改变结果；复现前请记录 `ollama --version` 和模型 digest。详细方法、token 比例、接口坑和动态超时公式见 [docs/benchmarks.md](docs/benchmarks.md)。25 条任务集和输入已随仓库提供，见 [benchmarks/25-task](benchmarks/25-task/)；在仓库根目录运行 `node src/orchestrator.mjs --tasks benchmarks/25-task/tasks.jsonl --out out-regression` 即可复跑。

## 边界与已知限制

- **自动补位默认关**。`--auto-fallback` 还需 policy `enabled:true`、有效审批与预算上限；没有这三样只会标记 `auto:false` 并写原因。
- **多机锁仍是设计**。单机已加 fencing/drain；跨机租约、fencing 的强一致仍依赖文件系统，见 `docs/roadmap/supervisor-v1.md`。
- **六类文体基线未实测**。八类中文体只有公文/方案与事迹报告有样本，未验前只写基线、不参与扣分。
- **只适配 Ollama 原生 `/api/chat`**。走 `/v1/chat/completions` 会丢失 `num_ctx`。
- **单机、单进程、单并发**。没有测试多用户并发、多卡和 Linux/macOS；参考环境是 Windows。
- **可移植性靠校准**。token 比例、模板开销和超时下限来自本机实测；换模型或换机器后先跑 `calibrate`，否则预检会偏保守或偏激进。
- **语义验收仍是启发式**。12 条抽检集能发现事实漏点和限定词漂移，但不是人工 gold set；摘要是否准确、翻译是否地道、改写是否保留原意，仍需要人工复核。
- **25 条回归只证明传输与结构**。25/25 表示请求成功、JSON 可解析、字段齐全；语义结论是“未判定”（2026-12-12 五轮实验后仍无 gold set）。
- **200 条已在 0.6.0 重跑**。strict 192/200；用 `--repair relax,reformat,cloud` 后 196/200，4 条按放宽上限接受，另 4 条 158 字回显即便放宽到 90/180 仍超限、留在云端队列。0.2.0 的 200/200 仍是历史最佳。
- **两套基准不可直接横比**。200 条压力集使用 0.2.0 时期的两段 rewrite 输入，25 条回归使用 0.2.1 的单主题输入；成功率与耗时对应不同任务集。
- **改写没有最低长度契约**。150 字是上限，不是必须写满；当前 20 条回归成品为 57–125 字，其中 18 条低于 100 字。
- **限定词保真未清零**。25 条回归本次有 5 条被标记为风险（历史 2–5 条）：把“应”改成“一定”，或丢掉“不一定”。极端长度兜底可能牺牲限定词；该标记是启发式，不是语义验收。
- **points 结构校验不等于语义合格**。它只检查条数、单项长度和拼接字符，不判断要点是否重复、遗漏或与 summary 脱节。
- **`--trust-existing` 只跳过哈希校验，且不信任 `provenance:"cloud"`**；云端结果必须用 `--trust-provenance=cloud`。`classification` 缺省 `secret`，`cloud_allowed` 缺省 `false`，两者都不满足时不会自动补位。
- **`fallback.mjs` 与 worker 的 prompt 组装是两份代码**。都调用 `withQualifierRule`，但拼装逻辑重复；worker 改提示词后需要同步，否则 `--show` 给出的 prompt 会漂。
- **切块仍会丢跨块上下文**。句子边界和码点安全解决的是“不切断”，不是“合并后语义完整”；长文摘要的跨块指代和全局结构仍可能丢失。
- **`run.lock` 是单机 TTL 锁，无 fencing**。进程被 kill -9 后，锁最多 10 分钟（默认 TTL）后才能被抢占；多机共享 NAS 场景需要租约 + fencing，见 `docs/roadmap/supervisor-v1.md`。
- **熔断连续计数按阶段重置**：跨阶段只共享 `open`/`half_open` 状态，chunk 阶段 2 条失败 + merge 阶段 1 条失败不会合计成 3 条，需窗口失败率兜底（1.x）。
- **熔断只覆盖 `timeout` / 网络 / 5xx / OOM 与 `breaker_open` 状态**。模型级 schema 失败（每条都返回非法 JSON）不会触发熔断，需要窗口失败率兜底（同一 `model|kind` 最近 10 条失败率 > 50%），列入 1.x，见 `docs/roadmap/accountability.md`。
- **没有实现 Web UI 或数据库**。所有状态都在 JSON 文件和输入哈希里。

## 为什么不让本地模型直接跑 agent

试过，不可行：agent 单次请求约 9.5 万 token，长会话可到 42 万；本地 4k/8k/16k 窗口直接 400。即使塞得下，每轮重发历史也会把延迟放大到分钟级。边界应该是：**本地当工人，云端当大脑**。

## 目录

```text
local-worker/
├── .github/
│   ├── workflows/ci.yml     # Node 18/20 语法检查、契约、mock 与回归测试
│   └── ISSUE_TEMPLATE/      # bug 与 benchmark 反馈模板
├── src/
│   ├── contracts.mjs        # 共享的 token 估算、运行时配置、长度/points/限定词校验
│   ├── chunk.mjs            # 句界/码点安全切块
│   ├── worker.mjs           # 执行器：预检、调用 Ollama、校验、落盘、续跑
│   ├── orchestrator.mjs     # 编排：切块、合并、报告、补位清单
│   ├── calibrate.mjs        # 实测 token 比例、模板开销和生成速度
│   ├── eval.mjs             # 语义抽检评分
│   └── setup-batch.mjs      # 生成 200 条压力集（模板内联）
├── benchmarks/
│   ├── 25-task/             # 20 条 rewrite + 5 条 summary，含输入
│   └── semantic/            # 12 条事实/限定词抽检，含输入
├── examples/                # 示例输入
├── scripts/
│   └── cloud-fallback.example.mjs   # 云端补位骨架（OpenAI 兼容）
├── docs/
│   ├── workflow.md          # 五步 runbook 与补位契约
│   ├── benchmarks.md        # 基准方法、token 比例、接口坑
│   └── agent-orchestration.md # 在 agent/CI 中驱动的可选示例
├── test/
│   ├── contracts.test.mjs   # 契约测试（node:test）
│   ├── chunk.test.mjs       # 切块边界与代理对
│   ├── calibrate.test.mjs   # 校准结果合并
│   ├── eval.test.mjs        # 语义评分
│   ├── mock-ollama.test.mjs # 本地 mock Ollama 集成测试
│   ├── orchestrator.test.mjs # 退出码、维度与 schema.required
│   └── embed.test.mjs       # 多模型 embedding 与哈希续跑
├── tasks.example.jsonl      # 3 条最小任务
├── package.json
├── README.md
├── README.en.md
├── CONTRIBUTING.md
├── CHANGELOG.md
├── .gitignore
└── LICENSE
```

目录树只列主要文件，不逐项展开 `benchmarks/` 的 41 个文件、`examples/` 的 4 个示例等；完整的 75 个受版本控制文件以 `git ls-files` 为准。

## 开发

没有构建步骤。改完源码直接跑：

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

需要真实端到端验证时，用 `tasks.example.jsonl` 跑 `out-demo`。更多约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 反馈

- **失败任务**：用 Bug report，附 `out-*/report.md` 或 `report.json`、失败任务的 `out/<id>.json` 和 `fallback.jsonl`。
- **基准结果**：用 Benchmark report，附任务集、`run-summary.json`、显存和模型 digest。

## License

MIT。见 [LICENSE](LICENSE)。
