# 五题英文写作测评方案（2026-12-10）

> 目的：回答两个问题——(a) 本地 20B 能否按题型交付合格稿；(b) 加上“短句 / 细节 / 立场”约束后，文风是否真的改善。
> 与 PROTOCOL.md、RUBRIC.md 配套：数字来自产物，判断来自盲评。

## 1. 变量矩阵（25 份稿）

| 维度 | 取值 |
|---|---|
| 题目 | T1 narrative / T2 argument / T3 compare / T4 cause-effect / T5 proposal |
| 模型 | gpt-oss-20b:4k、qwen3.5:9b |
| prompt 条件 | A 基线（只给题目）、B 约束（短句 + 细节 + 立场） |
| 对照 | 云端模型 5 份（每题 1 份，用你惯用的云端工具生成） |

总数：5 × 2 × 2 = 20 份本地稿 + 5 份云端对照。每题内 A/B 只差约束段，其他不变。

## 2. 题目与判定专项

| 题 | 字数 | 判定专项（每项 1 分，5 分制） |
|---|---|---|
| T1 | 400–500 | 感官细节 ≥3 处；一个具体失败场景；反思段不复述情节 |
| T2 | 500–600 | 明确 thesis；≥2 条理由；1 个反方 + 回应 |
| T3 | 450–550 | 组织方式一致（point-by-point 或 block）；两面均衡；结论有依据 |
| T4 | 500–600 | 因果链 ≥2 环；hedging（may / might / tend to / is likely to）≥3 处；例子 ≥1 |
| T5 | 450–550 | 正式语气；2–3 条可行方案；每条有成本与效果说明 |

## 3. 两套 system（T2 为例，其余同构）

A 基线：

    You are a first-year college student writing an argumentative essay.
    Prompt: Some universities use AI tools to grade student work. Should AI be
    allowed to evaluate student work? Take a clear position, give at least two
    reasons and one counterargument you address. 500-600 words. Output only the essay.

B 约束（在 A 后追加）：

    Style rules (all mandatory):
    1. At least one sentence per paragraph must be shorter than 8 words.
    2. Include at least two concrete anchors (a date, a number, a named case).
       Never claim "studies show" without naming the study; do not invent
       statistics or percentages.
    3. State a position in the first paragraph and keep it; include one
       concession sentence ("Admittedly, ...") before the rebuttal.
    4. Vary sentence length: at least one sentence over 30 words and one under 8.
    5. Ban: delve, landscape, crucial, "This shows", "This demonstrates",
       "In conclusion", rule-of-three lists.

T1 追加：写一个具体失败场景，≥3 处感官细节（声音 / 气味 / 触感），反思段不复述情节。
T3 追加：开头说明用 point-by-point 还是 block 结构，并保持一致；两面各给 2 条理由。
T4 追加：hedging ≥3 处；每个因果链给一个具体例子；不要编造百分比。
T5 追加：正式语气；2–3 条方案；每条写清成本与预期效果。

## 4. 运行步骤

每题 4 条任务（2 模型 × 2 条件），生成 tasks-t1.jsonl … tasks-t5.jsonl：

    node src/orchestrator.mjs --tasks benchmarks/essay/tasks-t1.jsonl --out out-t1
    node scripts/essay-stats.mjs out-t1

统一参数：kind:"text"、limits:null、params:{num_predict:1200, temperature:0}、think:"low"。
输入文件 in/t1-prompt.txt 放题目原文；system 见 §3。
词数不在区间（含 ±5% 容差）直接判 fail，不改稿。

## 5. 评分

四维各 5 分（见 RUBRIC.md）：结构 / 格式（脚本门槛）、任务达成（§2 专项）、事实（0 编造统计）、文风（盲评）。
另记：词数、短句数、段落离散、被动、第一人称、hedging 数、数字个数（essay-stats 输出，hedging 人工数）。

通过线：字数在区间内、专项 ≥3/5、0 编造统计、盲评均分 ≥3.5、且不低于云端对照 0.5 分。

## 6. 盲评

1. 每题 5 份（本地 A/B ×2 模型 + 云端）随机编号 P1–P5，隐藏来源；
2. 两名评者独立打分（可一人 + 一个模型，但评者不知道编号含义）；
3. 分差 >1 分时第三人裁定；
4. 揭盲之后才写“本地 vs 云端”，此前只写编号。

## 7. 成本

- 本地：20 份 × 约 40 秒 ≈ 15 分钟（含模型切换）。
- 云端：5 份，按你用的工具计。
- 人工：每题专项 15 分钟 + 盲评 15 分钟，5 题约 2.5 小时。

## 8. 产物结构

    out-t1/ … out-t5/                     # 每题 4 份结果 + report.json
    benchmarks/essay/results-5topics.md   # 汇总表（由脚本生成）

## 9. 已知风险

- gpt-oss-20b:4k 只有 4k 上下文：500–600 词输出 + 题目没问题，但 B 条件的 prompt 更长，需留意 context_overflow。
- T1 是个人叙事，本地模型会编造失败经历；不算事实错误，但报告要标注“虚构，不可当纪实”。
- qwen3.5:9b 的 thinking 可能拖长耗时；think:"low" 必开，超时走 fallback 并记录。
- 云端对照每题只有 1 份，只能做方向性比较，不能做显著性判断。
