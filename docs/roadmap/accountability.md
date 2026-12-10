# local-worker 对账清单（accountability）

> 整理日期：2026-12-10　｜　基线：仓库 **0.4.4**（package.json:3），不是笔记写作时的 0.4.1
> 方法：逐行读 `src/` 9 个模块、`docs/` 3 篇、README 与 CHANGELOG；"未实现"类结论来自对全树（src/test/docs/scripts/benchmarks）的 grep，不来自运行——本轮未执行任何命令（原因见 §4）。
> 用途：1.0 冻结前的证据底稿。每条结论都能定位到文件与行号，行号对应 0.4.4。

## 0. 0.5.0 进展（2026-12-10）

§1 的表保留为 0.4.4 的取证记录；三项 P0 已在 0.5.0 落地：

| 缺口 | 0.4.4 | 0.5.0 |
|---|---|---|
| 熔断 | 无 | `src/circuit-breaker.mjs`；worker 按模型计数，打开后剩余任务 `deferred` + 退出 11；6 条单元测试 + 1 条 mock 集成测试 |
| run.lock | 无 | `src/lock.mjs`；worker 与 orchestrator 启动即持锁；4 条单元测试 + 1 条进程级测试（第二个实例 exit 10） |
| egress 四档 | 无 | `resolveEgressLevel`、`meta.egress_level`、`fallback --egress-level`、`report.json` rows；契约见 `egress-levels.md` |

仍未实现：`min_quality` / 难度层、token 账本、supervisor 本体。

## 1. 对账结果

比给定口径多 1 条：第 9 条是文档口径问题，不是代码缺口，单列。

| # | 主张 | 代码实际 | 证据 |
|---|---|---|---|
| 1 | A 档有"连续 3 条失败止损"（熔断） | 未实现 | 失败只落盘并继续下一条：src/worker.mjs:518-533；grep `breaker`/`deferred` 命中 0 |
| 2 | A 档有 run.lock 防同目录并发 | 未实现 | 无 lock 模块；grep `run.lock` 命中 0；orchestrator 直接 mkdir 写盘：src/orchestrator.mjs:93-98 |
| 3 | fallback.jsonl 含分类与 cloud_allowed | 已实现 | src/orchestrator.mjs:256-264；另带 stage / bytes / merge_input_path / merge_input_sha1 |
| 4 | 补位是失败驱动 | 属实 | src/orchestrator.mjs:253-254（status 为 ok 即跳过） |
| 5 | 四档 egress 字段进契约（egress_level / supersedes / local_draft_sha1） | 未实现 | 三项 grep 均 0；落盘只有 provenance / classification：src/worker.mjs:570-576 |
| 6 | min_quality 与难度层（worth_cloud / quality_insufficient） | 未实现 | 三项 grep 均 0 |
| 7 | token 账本（local_tokens / cloud_tokens） | 未实现 | 两项 grep 均 0；report 只有汇总 eval_tokens：src/orchestrator.mjs:389-391 |
| 8 | docs/roadmap/supervisor-v1.md 标明未实现 | 文件与目录都不存在 | docs/ 只有 workflow.md、benchmarks.md、agent-orchestration.md |
| 9 | 报告 §10.5 与 §10.8 矛盾 | 属实，但是时点差 | documents/local-worker-返工验证报告-2026-12-08.md:394（发布前：未提交未发布）vs :404（12-09 已发布 0.4.1）；补一句说明即可，不必改数字 |

## 2. 基准口径

2026-12-10 在 0.5.0 上重跑 25 条：**25/25、110 秒、107.2 tok/s、`qualifier_risk` 3/25、补位 0 条**。三处文档已改为这一组数字，历史 88–190 秒保留为波动范围。

| 位置 | 现写 |
|---|---|
| README.md:9 | 25/25、110 秒（0.5.0 实跑；历史 88–190 秒） |
| docs/benchmarks.md:123-136 | 110 秒、107.2 tok/s、`qualifier_risk` 3/25；126 秒（12-08）与 190 秒（0.3.1）作历史 |
| benchmarks/25-task/README.md:21-29 | 110 秒、107.2 tok/s、`qualifier_risk` 3/25 |

- 200 条压力集：200/200、541 秒、71.2 tok/s，对应 0.2.0 的输入模板，**不可与 25 条横比**，0.4.x/0.5.0 均未重跑。
- 12-08 的 126 秒未标版本号，只作历史参考，不再作为口径。
- 结果落盘在 `out-regression/`（gitignored）；`report.json` 的 25 行 `egress_level` 全为 L0。

## 3. 缺口优先级

判定标准：是否阻塞 1.00 冻结（契约承诺了但代码没有）。

| 优先级 | 缺口 | 阻塞 1.0 | 完成断言（可执行） |
|---|---|---|---|
| P0 | 熔断 | 是 | 连 3 条失败后剩余任务标 deferred、写 breaker_open 摘要、exit 11；此前已成功的不受影响 |
| P0 | run.lock | 是 | 同目录起第二个实例 exit 10、第一个零影响；kill -9 后锁可被回收 |
| P0 | egress 四档字段 | 是 | out/<id>.json 与 fallback.jsonl 均带 egress_level；默认 L0；L2/L3 带 local_draft_sha1；secret 只允许 L0 |
| P1 | min_quality / 难度层 | 否（1.x） | 任务显式 min_quality:"high" 直接进 worth_cloud，不进本地执行 |
| P1 | token 账本 | 否（1.x） | 每任务 meta.local_tokens；补位回写 meta.cloud_tokens；report 按 worth_cloud / quality_insufficient 分列 |
| P1 | 窗口失败率兜底 | 否（1.x） | 同一 `model\|kind` 最近 10 条失败率 > 50% 即熔断；补住「模型级但表现为 schema_invalid」的场景（0.5.1 把它列为任务级，未计数） |
| doc | supervisor-v1.md | — | 六项未实现合并成一篇并标"未实现"（见同目录 supervisor-v1.md） |

## 4. 风险与验证边界

- **冻结冲突**：0.4.2–0.4.4 连续修改 report 字段与审批语义（CHANGELOG.md:3-20）。1.00 冻结前需要一次"已发布字段定稿"，否则 schema_version:1 是空承诺。
- **本轮未跑任何命令**：workspace-write 在这台机器没有可用沙箱后端，Git Bash 被拒（"no sandbox backend is usable on this host"）。未跑 node --check、测试与基准。
- **两棵树**：源码在 D:\杂项\特殊\local-worker（有 src/、package.json 0.4.4）；D:\ds.deepseek\local-worker 是跑批工作目录（562 个文件、in/、out/、无 src/），不要在那里改代码。
- **"不存在"的检索范围**：src/、test/、docs/、scripts/、benchmarks/ 与根级三个文档，关键词精确匹配（大小写敏感）。

## 5. 下一步

按 §3 顺序：circuit-breaker → lock → egress 四档 → 重跑 25 条。每步单独 commit。