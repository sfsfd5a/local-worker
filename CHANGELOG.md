# Changelog

## 0.6.0 — 语义三态、账本、B1 执行器

- `semantic-audit.mjs`：`pass` / `fail` / `unchecked` 三态；没有 `expected` 或没有 must 事实一律 unchecked；结果写 `meta.semantic_audit`，默认不阻塞退出码，`--strict-semantic` 才计入失败。
- `quality.mjs`：`rewrite_fidelity_risk`、`points_summary_gap`、`cross_chunk_risk` 三个风险字段，以及 `quality.score` / `difficulty`；任务可设 `min_quality`，低于门槛改判 `quality_below_min` 并入补位队列。
- `ledger.mjs`：每次调用记 prompt/completion，生成 `ledger.jsonl` 与 `ledger-summary.md`，输出“全云端 vs 本地+补位”对照；价格可配置。
- `autofallback.mjs`：自动入队默认关；开启需 policy `enabled:true`、审批（或显式免审批）、预算上限与 max_tasks，三条全过才 `auto:true`。
- `cloud-executor.mjs`：B1 执行器，读清单 -> 门禁 -> 调云 -> 校验 -> 写回 -> 审计 -> 记账；默认 dry-run；`stage=merge` 读 `merge_input_path`；L0/L1 阻断，L2/L3 出境前 leak scan。
- `signal-audit.mjs`：S-a 跨节数值矛盾、S-c 方案类时态越界两条可复现检查。
- `lock.mjs`：fencing 计数、`isOwner`、`drain` 标记与 `node src/lock.mjs --out <dir>` CLI；`LW_LOCK_TTL_MS` 可调 TTL。
- `worker.mjs`：SIGINT/SIGTERM 优雅停机（退出码 130）、锁被接管退出码 13、`inflight.json` + `recovered.jsonl` 的 SIGKILL 恢复标记。
- `docs/contracts-1.0.md`：任务/结果/fallback/退出码/CLI 的冻结候选，`schema_version` 规则定稿。
- `repair.mjs`：长度超限三档处置，`--repair relax,reformat,cloud` 按序尝试；`relax` 默认把 summary/points 上限抬到 90/180，`reformat` 仍按严格上限重试，`cloud` 留给补位队列；默认不写 `--repair` 时仍是 `reformat`，不静默放松验收。orchestrator 复核会识别 `meta.repair=relax`，不会二次判死。
- 200 条整批复跑：strict 192/200、625 秒、72.0 tok/s；放宽链 196/200（4 条按 90/180 接受，4 条 158 字回显入补位队列）；25 条回归 25/25、127 秒。
- 测试：新增 9 个测试文件，总计 144/144。

## 0.5.4 — essay-stats 字数区间

- `essay-stats` 支持 `--expect-topic`（T1–T5 内置区间，来源 `benchmarks/essay/PLAN-5topics.md` §2）与 `--expect-words 500-600`；`--tolerance` 默认 `0.05`。
- 输出新增 `expect_min` / `expect_max` / `words_bounds` / `words_ok`；未给区间时 `words_ok` 为 `null`，不判。
- 新增 4 条测试（`parseRange`、`bounds`、`TOPIC_WORDS`、区间内外判定）；总计 90 条。

## 0.5.3 — deferred 与失败分账、stage 语义

- `report.json` 的 `stats` 拆出 `deferred`：熔断未执行不再计入 `stats.error`；`report.md` 总览增「未执行（熔断）」行。退出码里 11 优先于 1，README 退出码表写明。
- embedding 组也接熔断：状态 open 时整批标 `deferred`、不发起 `/api/embed`。
- 文档：`stage` 取值 `task|merge|none` 与判断顺序写进 workflow.md；hydrate 读到 open 时的行为（全 deferred、零调用、exit 11）写明；README 增加「连续计数按阶段重置」限制。
- B 侧 v0.5 契约：§1 的 `max_bytes_per_task` 改为 262144；§2 澄清 fallback 的 reason（A 错误码）与 dead_letter 的 reason（B 枚举）是两套。

## 0.5.2 — 熔断持久化与 deferred 语义

- `createBreaker({ stateDir, model })`：状态落到 `stateDir/breaker-<model>.json`，启动时读回（B v0.5 §8.2）；`state === open` 且冷却已过则启动即 `half_open`，只放一条试探。
- `worker` 的状态目录：`LW_STATE_DIR` 优先，否则 `<out>/state`；`orchestrator` 设为 `<out>/state`，三个阶段共用一份熔断状态。
- `fallback.jsonl` 的 `deferred` 条目：`stage:"none"`、`bytes:0`、`executed:false`，B 侧不得补位，转 dead_letter 标 `not_executed`。
- 新增测试：熔断 12 条（含「重启后 open 保持」「冷却后 half_open 保持」）、集成 3 条（含「重启后第二次运行全 deferred、不再打模型」）。
- 文档：README 增退出码表（0/1/2/10/11/12）与锁/schema 失败两条已知限制；benchmarks 说明 110 秒与 190 秒不可横比；workflow 增 `reason` 枚举与 deferred 语义；B 侧 v0.5 契约 §2 同步。

## 0.5.1 — 熔断只数模型级失败

- `createBreaker.record(ok, { code, countable })`：只有 `timeout` / `network` / `http_429` / `http_5xx` / `oom` 计入连续失败；第二个参数传字符串仍兼容。
- 导出 `COUNTABLE_CODES` 与 `isCountableFailure(code)`；`context_overflow` / `schema_invalid` / `input_missing` / `model_missing` 等任务级失败只更新 `last_code`，不停批。
- half_open 试探遇到任务级失败不重开，可继续试探。
- 测试：熔断单元 10 条；集成测试拆成「timeout → exit 11、deferred 2」与「5 条超长 → exit 1、无 deferred」。

## 0.5.0 — 熔断、run.lock、egress 四档

- 新增 `src/circuit-breaker.mjs`：`createBreaker({threshold=3,cooldownMs,now})`，`record` / `allow` / `state` / `reset`；连续 3 条失败打开，冷却后 half_open 放一条试探。
- `worker.mjs` 接入熔断：按模型分组计数，打开后该模型剩余任务标 `status:"deferred"`（`error.code:"breaker_open"`），`run-summary.json` 增 `breaker`，退出码 11；`--breaker-threshold N`、`--no-breaker` 可调。
- 新增 `src/lock.mjs`：`acquire(dir,{ttlMs})`，`wx` 创建 + 心跳 `ttl/3` + 过期抢占（读—校验—rename）；worker 与 orchestrator 启动即持锁，同目录第二实例退出码 10。
- 任务契约新增 `egress_level`（`L0`–`L3`，默认 `L0`）；`resolveEgressLevel(task,cli)` 纯函数，`secret` 强制 L0 并记 `egress_downgraded`。
- `out/<id>.json` 的 `meta` 增 `egress_level`；`fallback.mjs --import` 支持 `--egress-level`，按档位写 `supersedes`（L0/L1）或 `local_draft_sha1`（L2/L3）。
- `report.json` 的 rows 增 `egress_level`。
- 新增测试 `test/circuit-breaker.test.mjs`（6 条）与 `test/lock.test.mjs`（4 条）。
- 文档：`docs/roadmap/accountability.md`、`supervisor-v1.md`、`egress-levels.md`；三处基准口径统一。

## 0.4.4 — secret 展示绑定任务

- `--allow-secret-show` 改为值绑定：必须是 `--allow-secret-show=<任务 id>`，值不符直接拒绝；仍要求 `--actor`。
- 值不符与未带 flag 都记 `show_blocked` 审计，含 `reason` 与截断后的 `provided`。

## 0.4.3 — 补位清单记录真实载荷

- `fallback.jsonl` 增加 `stage`（`task` / `merge`）、`bytes`（实际载荷字节数）。
- 切块合并阶段失败时，清单额外带 `merge_input_path` 与 `merge_input_sha1`；B 侧应优先读合并输入，避免把全文重新摘要。
- 原始长文不再用原始 input 的字节数判断策略上限，改用实际载荷。

## 0.4.2 — 门禁收紧

- policy 增加 `allowed_kinds`（默认 `summary/translate/rewrite`），review 与 embed 默认排除；审批记录绑定 `kind`。
- policy 增加 `max_bytes_per_task`（默认 256KB）与 `bytes_by_kind`；超限返回 `policy_byte_limit` 并带 `needed_bytes`。
- 审批记录改用独立的 `approvals/token.key` 做 HMAC 签名，`audit.key` 只签审计；篡改可检出。
- `--allow-secret-show` 必须同时提供 `--actor`，否则拒绝。
- `report.json` 增加 `schema_name: "local-worker/report"`，避免与 B 的 `run-summary` 版本号混淆。

## 0.4.1 — 审批门禁

- 任务契约新增 `cloud_allowed`（默认 `false`）；没有显式声明的任务不会被任何云端入口发送。
- `contracts.mjs` 新增 `assertCloudAllowed(task, approval, sha)`，所有云端入口共用；错误码 `cloud_not_allowed`、`secret_needs_approval`、`approval_scope_mismatch`、`approval_expired`。
- `fallback.mjs` 新增 `--approve`、`--revoke`、`--list-pending`；审批记录写 `approvals/<id>.json`（绑定 `input_sha1` 与过期时间），审计写 `approvals/audit.jsonl`。
- `--show` 对 `secret` 任务默认拒绝打印正文，需显式 `--allow-secret-show`，并记审计。
- `--import` 写回前强制走门禁；未授权、过期或哈希不符一律退出码 2。
- `cloud-fallback.example.mjs` 发送前走同一门禁，被拒任务计入 `blocked`。
- `report.json` 新增 `cloud_blocked_count`、`pending_approval_count`；`report.md` 增加门禁统计行。
- 新增 `approvals/policy.json` 策略预授权：按 `allowed_classes` / `path_prefixes` / `expires_at` 放行非 secret 任务；secret 始终需要逐条审批。
- 新增 `src/audit.mjs`：审计记录带 HMAC-SHA256 签名（`approvals/audit.key`，0600），超过 5MB 自动轮转。
- 审批 scope 支持 `task`（默认）/ `batch` / `class`；`secret` 只接受逐任务审批。
- `--show` 的审计记录增加 `actor`（默认系统用户名，`--actor` 可覆盖）。
- 策略预授权默认关闭：`policy.json` 需 `enabled: true` 且运行时显式 `--allow-policy`。

## 0.4.0 — 数据分级与人工补位

- `report.json` 增加 `schema_version: 1`；结果文件增加 `provenance`（`local` / `cloud`）。
- 结果与报告增加 `classification`（`public` / `internal` / `secret`，缺省 `secret`）。
- `fallback.jsonl` 改为最小补位清单：`{id, kind, model, input_sha1, classification, reason, timeout_ms}`，不再包含输入路径与自由文本错误消息；需要路径时显式加 `--include-path-in-manifest`。
- 续跑与 reconcile 统一走 `isTrusted()`：`provenance: "cloud"` 的结果默认不被信任，必须显式 `--trust-provenance=cloud`。
- `report.md` 增加补位表（id / kind / 分类 / 原因 / 输入）。
- 新增 `src/fallback.mjs`：`--show <id>` 打印可直接粘贴给云端的 system/user/输出要求；`--import <id> <文件>` 重新校验长度、结构、必填字段与输入哈希后写回（`provenance: "cloud"`，并追加 `fallback-resolved.jsonl`）。
- 行为变化：`--trust-existing` 只跳过哈希校验，不再顺带信任云端写回的结果。

## 0.3.2 — 可靠性修复

- 修复有失败任务时 orchestrator 仍退出 0 的问题；最终 `fallback` 非空时退出码为 1。
- embedding 按模型分组请求，不再把第一个模型的向量写给后续模型；结果写入真实的 `input_sha1`，续跑时按哈希校验。
- embedding 请求默认 120 秒超时（`--timeout` 可覆盖），并校验返回数量与空向量。
- embedding 维度不再硬编码 1024；可用 `dim` 或 `params.dim` 指定，未指定时接受任意非空向量。
- 规划阶段隔离坏模型与负预算：单条失败不会终止整批，交给 worker 落 `model_missing` 或 `context_overflow`。
- fallback reconcile 默认校验输入哈希，避免旧 ok 结果清掉当前队列。
- 长 rewrite 的切块结果改为模型合并压缩，不再直接拼接后超过 150 字上限。
- `schema.required` 现在与任务级 `required` 一起校验。
- 新增 `test/orchestrator.test.mjs` 与 `test/embed.test.mjs`，覆盖退出码、维度、坏模型隔离、负预算、长 rewrite 合并、多模型 embedding 和哈希续跑；全部测试 39 条通过。
- 文档同步错误码、超时、embedding 分组、测试入口和 25 条基准主表口径。

## 0.3.1 — 文档修正

- 补记 0.3.0 的英文句号空格边界修复，避免对照 `src/chunk.mjs` 的 diff 时缺少说明。
- 明确语义抽检的复合通过条件：状态 `ok`、事实覆盖率 ≥75%、无禁用表达、无限定词丢失；`sem-sm-03` 的失败不是单一覆盖率低于 75%。
- 目录树补充 `.github/`、`.gitignore`、`README.md`/`README.en.md`，并注明完整文件清单以 `git ls-files` 为准（73 个）。

## 0.3.0 — 可移植性与语义证据

- 切块改为句界优先、标点/码点兜底；新增 `src/chunk.mjs`，避免 UTF-16 硬切和代理对截断。
- 修复英文句号后空格被吞掉的边界 bug（句界回退时误把 `. ` 的尾随空格计入下一块开头）。
- 新增 `src/calibrate.mjs`：实测 token 比例、模板开销和生成速度，写入可选的 `local-worker.config.json`；预检、切块余量和超时下限读取该配置。
- 新增 `benchmarks/semantic/` 12 条事实/限定词抽检集与 `src/eval.mjs`；最近一次 12/12 完成、11/12 通过（覆盖 97%），`sem-sm-03` 未过线，`sem-sm-01` 覆盖 83% 但限定词齐全而通过。
- 新增 `test/mock-ollama.test.mjs`，无 GPU 覆盖 400 溢出、非 JSON、超时和正常落盘。
- 新增 `test/chunk.test.mjs`、`test/calibrate.test.mjs`、`test/eval.test.mjs`；CI 扩展到全部单元与 mock 测试。
- 新增 `README.en.md`（由本地模型分块翻译后校对），中文 README 增加 English 入口。
- 25 条回归重新实跑：25/25、190 秒、69.9 tok/s、`qualifier_risk` 5/25（同日多次 88–190 秒）；README 首屏改用最近一次数字和波动范围。
- `local-worker.config.json` 加入 `.gitignore`。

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
