# local-worker 1.0 契约（冻结候选）

> 状态：2026-12-13 定稿候选。冻结前允许新增可选字段；删除、重命名或改必填/语义才升 `schema_version`。
> 依据：0.4–0.5 已落代码的字段 + 0.6 新增字段。B 侧按字段存在性探测，不用版本号区分 0.4/0.5。

## 1. 任务 JSONL（输入）

每行一个 JSON 对象。必填：`id`、`model`、`input`（embed 也要 input）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 批次内唯一；补位、结果文件名都用它 |
| `kind` | string | `summary` / `translate` / `rewrite` / `review` / `patch` / `embed` |
| `model` | string | Ollama 模型名 |
| `input` | string | 相对 `--root` 的文本路径 |
| `system` | string | 可选；会被 `withQualifierRule` 追加限定词规则 |
| `format` | `"json"` | 可选；要求结构化输出 |
| `schema` | object | 可选；传给 Ollama `format`，并参与 required 合并 |
| `required` | string[] | 可选；与 `schema.required` 合并 |
| `limits` | object \| null | 可选；覆盖默认长度上限，`null` 表示不校验长度 |
| `params` | object | `num_predict` / `temperature` / `seed` |
| `think` | bool \| string | `false` / `"low"` / `"medium"` / `"high"` |
| `preserveQualifiers` | bool | 默认 true；false 时不注入限定词规则 |
| `classification` | `public` \| `internal` \| `secret` | 缺省 `secret` |
| `cloud_allowed` | bool | 缺省 false；补位前必须 true |
| `egress_level` | `L0`–`L3` | 缺省 L0；`secret` 只能 L0 |
| `batch` | string | 可选；批次审批用 |
| `expected` | object | 可选；语义三态用（facts/may/qualifiers/forbidden），没有则 unchecked |
| `min_quality` | number | 可选；0–1，低于它把 ok 改判 `quality_below_min` |
| `num_ctx` | number | 可选；覆盖模型上下文 |
| `dim` | number | 可选；embedding 维度断言 |

## 2. 结果 `<out>/<id>.json`

| 字段 | 说明 |
|---|---|
| `id` / `kind` / `model` | 对应任务 |
| `status` | `ok` / `error` / `deferred` |
| `input_sha1` | 原文 SHA-1；续跑与补位绑定 |
| `provenance` | `local` / `cloud` |
| `classification` | 同任务，缺省 `secret` |
| `output` | text 类 `{text}`；json 类按 schema；embed `{vector,dim,model}` |
| `error` | `{code,message,details?,needed?,available?,timeout_ms?,truncated?}` |
| `meta` | 见下表 |

`meta` 字段（只增不改）：

| 字段 | 说明 |
|---|---|
| `attempts` | 尝试次数 |
| `time_ms` / `load_ms` / `prefill_ms` / `eval_ms` | 计时 |
| `prompt_eval_count` / `eval_count` / `tok_per_s` | token 与速度 |
| `done_reason` / `truncated` | 截断信号 |
| `qualifier_risk` | `{risk,reasons,inHedges,outHedges,addedAbsolutes}` |
| `egress_level` / `egress_downgraded` | 实际出境档 |
| `deferred` / `breaker_trips` | 熔断 |
| `chunked` / `merged` | 切块与合并 |
| `semantic_audit` | `{status:"pass"\|"fail"\|"unchecked", reason?, coverage?, missing_*}` |
| `audit_result` | `{rewrite_fidelity_risk, points_summary_gap, cross_chunk_risk}`，每个可空 |
| `quality` | `{score:0–1, difficulty:0–1}` |
| `min_quality` | 任务门槛；未设为 null |
| `source` / `cloud_model` / `approval` | 云端结果来源 |
| `prompt_tokens` / `completion_tokens` | 云端 usage |

## 3. `fallback.jsonl`

| 字段 | 说明 |
|---|---|
| `id` / `kind` / `model` | 对应任务 |
| `input` | 仅 `--include-path-in-manifest` 时出现 |
| `input_sha1` | 原文哈希 |
| `classification` / `cloud_allowed` | 门禁依据 |
| `reason` | A 侧错误码，或 `quality_below_min` |
| `timeout_ms` | 超时值，可空 |
| `stage` | `task` / `merge` / `none` |
| `bytes` | 出境载荷字节数；deferred 为 0 |
| `executed` | false 表示熔断未执行，B 不得补位 |
| `merge_input_path` / `merge_input_sha1` | stage=merge 时必须读它，不得拿原任务重摘要全文 |
| `auto` / `auto_reason` / `est_cloud_tokens` | 0.6 新增；自动入队决策，缺省 false/`disabled` |

`fallback-resolved.jsonl` 每行追加 `resolved_at`，不删历史。

## 4. 退出码

| 码 | 含义 |
|---|---|
| 0 | 完成且无失败 |
| 1 | 有失败任务（或 `--strict-semantic` 下有语义 fail） |
| 2 | 致命错误 / 参数错误 |
| 10 | `run.lock` 被占用 |
| 11 | 熔断打开，出现 deferred |
| 12 | `schema_version` 不匹配 / 磁盘满（B 侧预留，未实现） |
| 13 | 锁被接管（fencing 失效）或 drain 拒绝启动 |
| 130 | 收到 SIGINT/SIGTERM，完成当前任务后退出 |

`report.json` 的 `stats.deferred` 与 `stats.error` 分账；退出码 11 优先于 1。

## 5. CLI（冻结项）

```text
node src/orchestrator.mjs --root <data> --tasks <jsonl> --out <dir>
  [--force] [--trust-existing] [--trust-provenance cloud]
  [--strict-semantic] [--auto-fallback --policy <file> --allow-policy] [--auto-budget N] [--auto-max N]
node src/worker.mjs --root <data> --tasks <jsonl> --out <dir>
  [--dry] [--limit N] [--ids a,b] [--timeout ms] [--timeout-factor N]
  [--no-breaker] [--breaker-threshold N] [--egress-level L0-L3] [--trust-existing]
node src/fallback.mjs --root <data> --tasks <jsonl> --out <dir> --show|--import|--approve|--revoke <id>
node src/cloud-executor.mjs --root <data> --tasks <jsonl> --out <dir>
  [--dry-run|--execute] [--limit N] [--egress-level L2|L3] [--budget-tokens N]
node src/ledger.mjs --root <data> --out <dir> [--json]
node src/signal-audit.mjs <file> [--genre plan] [--json]
node src/lock.mjs --out <dir>        # 标记 drain
```

## 6. 稳定规则

1. **新增可选字段**不升 `schema_version`，旧消费者忽略。
2. **删除、重命名、改必填或改语义**升到 `2`。
3. `0.4`–`0.6` 均为 `1`；B 侧用字段存在性探测（如 `meta.semantic_audit`、`auto`），不靠版本号。
4. `output` 的形状由 `kind` 决定，跨版本不变；新增字段放 `meta`。
5. 退出码 0/1/10/11 自 0.5.0 不变；13/130 是 0.6 新增，不改变旧码含义。

## 7. egress 与补位

- L0/L1 不含正文，`cloud-executor` 直接阻断（`egress_insufficient`）；云端执行需要 L2（本地草稿）或 L3（原文）。
- L2/L3 出境前做 leak scan，命中 `private_key` / `sk-*` / 18 位身份证号即阻断。
- `secret` 只能逐任务审批；`auto_fallback` 也必须过 `assertCloudAllowed`。
- 审批与 policy 缺一不可；`--allow-policy` 必须显式传，`enabled:true` 才生效。
