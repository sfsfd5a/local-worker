# supervisor v1 路线图（未实现）

> 日期：2026-12-10　｜　状态：**设计合并，代码零实现**
> 来源：A 侧边界契约 v0.4（documents/local-worker-无人值守边界契约-v0.4.md）+ B 侧补充契约 v0.5（documents/local-worker-B侧补充契约-v0.5.md）+ 仓库 0.4.4 实际代码
> 只回答"要做什么、边界在哪、怎么验收"，不承诺时间。

## 0. 一句话边界

- A 是隐私优先的云—地协同：任何正文出境都要人授权，A 自身永不联网。
- B 是无人值守流水线：出境由策略 + 令牌决定，人不参与逐条决定，但责任不转移（B v0.5 §0）。
- 两条边界：循环归属、出境授权（A v0.4 §0）。

> 0.5.0–0.5.2 已落地：熔断（含状态持久化到 `state/breaker-<model>.json`）、run.lock（单机 TTL）、egress 四档字段。仍缺：supervisor 本体、审批门插件化、多机租约/fencing、dead_letter、drain。

## 1. 职责划分

| 能力 | A | B | 0.4.4 现状 |
|---|---|---|---|
| 预检/切块/分组/调用/校验 | 拥有 | 不碰 | 已实现（src/orchestrator.mjs、src/worker.mjs） |
| 逐条结果原子写 | 拥有 | 只读 | 已实现（atomicWrite：src/worker.mjs:58-62） |
| 批级报告 | 拥有 | 消费 | 已实现（report.json / report.md） |
| 补位清单（不含正文） | 写 | 消费 | 已实现（src/orchestrator.mjs:256-280） |
| 出境判定 | 拒绝非 127.0.0.1 | 分级 + 令牌 | **未实现**（A 只有 cloud_allowed + 审批断言） |
| 审批令牌 | 不碰 | 校验，不可签发 | 部分：HMAC 审批记录（src/audit.mjs:41-54），无 B 侧令牌 |
| 审批门（跳过待审） | 不碰 | 拥有，可插拔 | **未实现**（无 local_review.jsonl） |
| 锁 / 租约 / 状态机 | 不碰 | 拥有 | **未实现** |
| 信号 / drain | 不碰 | 拥有 | **未实现** |
| 通知 | 不碰 | 拥有 | **未实现** |
| 语义抽检 | 提供 eval CLI | 调度 + 三态 | eval 已实现（src/eval.mjs），三态未实现 |

## 2. 六项未实现

| 项 | 来源条款 | 目标产物 | 阻塞 1.0 | 落点 |
|---|---|---|---|---|
| 熔断 | B v0.5 §4、§8.2；A v0.4 §5 #1 | state/breaker-<model>.json：state / trips / opened_at / half_open_probe_id | 是 | src/worker.mjs |
| run.lock | A v0.4 §3 | run.lock：pid / host / token / started_at / heartbeat_at / ttl_s；wx 创建，心跳 ttl/3，读—校验—rename CAS；fencing token 拒旧写 | 是 | 新增 src/lock.mjs |
| egress 四档 | 笔记 §3.4 | L0 无正文 / L1 分数与风险 / L2 + 本地草稿 / L3 + 原文；字段 egress_level、supersedes、local_draft_sha1 | 是 | contracts + 落盘 + 补位清单 |
| min_quality / 难度层 | 笔记 §3.3 | worth_cloud / quality_insufficient 两队列；1.00 只做显式 min_quality:"high" | 否（1.x） | src/orchestrator.mjs:253-280 |
| token 账本 | 笔记 §3.5 | meta.local_tokens / cloud_tokens；report 按两队列分列 | 否（1.x） | buildResult + fallback import |
| supervisor 本体 | B v0.5 §2-§8 | dead_letter.jsonl、run-summary.json 稳定格式、SIGINT/SIGTERM drain、审计轮转与密钥轮换演练、state/ 状态机 | — | 独立仓库/包 |

## 3. 状态机（A v0.4 §2.2，B 拥有）

`pending | running | ok | error | fallback | deferred | dead_letter | local_review`

`state/<id>.json`：id / status / owner / lease_until / attempts / max_attempts / input_sha1 / classification / approval / provenance / error / updated_at。
`state/` 是内部状态，不往 out/<id>.json 或 report.json 里加 breaker 字段。

## 4. 退出码

| 码 | 语义 | 现状 |
|---|---|---|
| 10 | 锁冲突 | 未实现 |
| 11 | 熔断打开或待审跳过 | 未实现 |
| 12 | schema 不匹配 / 磁盘满 | 未实现 |
| 2 | 门禁拒绝（fallback --show / --import） | 已实现（src/fallback.mjs:167,173,204） |
| 1 | 有失败任务 | 已实现（src/orchestrator.mjs:323,326-328） |

## 5. 实现顺序

1. `src/circuit-breaker.mjs`：纯逻辑、now 可注入、三态测试，不需要 Ollama。
2. `src/lock.mjs`：双实例测试（第二个 exit 10）。
3. egress 四档字段：契约先行，实现后置。
4. 重跑 25 条基准，拿到 0.4.x 基线。
5. 显式 min_quality。
6. token 账本。
7. supervisor 本体（单独仓库）。

## 6. 未决

A v0.4 §9 四条：错误码枚举表由谁维护；泄漏扫描规则集够不够；state/ 放 out/ 内还是独立目录；gate 是否独立成包。
本文新增两条：熔断粒度（阶段级 or 进程级——orchestrator 每个阶段重新 import worker，见 src/orchestrator.mjs:76）；token 计数来源（prompt_eval_count 还是 eval_count 之和）。
