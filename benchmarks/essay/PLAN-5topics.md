# 五题英文写作测评方案（2026-12-10，v2 修订 2026-12-11）

> 目的：回答两个问题——(a) 本地 20B 能否按题型交付合格稿；(b) 加上“短句 / 细节 / 立场”约束后，文风是否真的改善。
> 与 PROTOCOL.md、RUBRIC.md 配套：数字来自产物，判断来自盲评。
>
> **v2 修订说明（2026-12-11）**：新增 §1.5 稳定性定义；§2 区分“目标字数”与“本地可达下限”；§4、§5 统一专项分制与通过线，消除与 `RUBRIC.md:8`、`RUBRIC.md:28` 的三处冲突。
>
> **同步状态**：已同步到 `D:\杂项\特殊\local-worker\benchmarks\essay\PLAN-5topics.md`，两份内容一致。

## 1. 变量矩阵（25 份稿）

| 维度 | 取值 |
|---|---|
| 题目 | T1 narrative / T2 argument / T3 compare / T4 cause-effect / T5 proposal |
| 模型 | gpt-oss-20b:4k、qwen3.5:9b |
| prompt 条件 | A 基线（只给题目）、B 约束（短句 + 细节 + 立场） |
| 对照 | 云端模型 5 份（每题 1 份，用你惯用的云端工具生成） |

总数：5 × 2 × 2 = 20 份本地稿 + 5 份云端对照。每题内 A/B 只差约束段，其他不变。

## 1.5 稳定性（噪声底）

§1 的矩阵是**效果对比**：每格只跑一次，不能回答“这个结果稳不稳”。要区分“prompt 真的有效”与“模型这次恰好写得好”，必须先测出同一输入的输出波动。

**方案**：取 T2 × gpt-oss-20b:4k × A 条件，输入完全相同，重复 **5 次**（`temperature` 仍为 0，其余参数不变）。

**每次记录**：输出文件 SHA-256、词数、`para_spread`、句长 mean/sd、`short_sentences`、`long_sentences`、`forbidden_hits`。

**判读规则**：

| 观测 | 含义 | 后续动作 |
|---|---|---|
| 5 次哈希全同 | 采样路径完全确定 | 单次结果可代表该格 |
| 哈希不同、指标接近 | 有随机性但分布稳定 | 单次结果可用，报告标注“单次采样” |
| 指标方差大（词数极差 > 60、句长 sd 极差 > 1.5） | 该格输出不可复现 | 增大重复次数，或该格结论降级为“方向性” |

**噪声底的使用**：把 5 次的词数标准差与句长 sd 标准差记为噪声底。后续 A/B 的差值若**小于**该噪声底，**不得**判定为“prompt 改善”。

**成本**：5 次 × 约 40 秒 ≈ 3.5 分钟。相对于 2.5 小时的人工评分，这是很便宜的保险。

## 2. 题目与判定专项

| 题 | 目标字数 | 本地判定下限 | 判定专项（每项 1 分，共 3 分） |
|---|---|---|---|
| T1 | 400–500 | ≥ 350 | 感官细节 ≥3 处；一个具体失败场景；反思段不复述情节 |
| T2 | 500–600 | ≥ 350 | 明确 thesis；≥2 条理由；1 个反方 + 回应 |
| T3 | 450–550 | ≥ 350 | 组织方式一致（point-by-point 或 block）；两面均衡；结论有依据 |
| T4 | 500–600 | ≥ 350 | 因果链 ≥2 环；hedging（may / might / tend to / is likely to）≥3 处；例子 ≥1 |
| T5 | 450–550 | ≥ 350 | 正式语气；2–3 条可行方案；每条有成本与效果说明 |

**为什么分两列**：历史 22 份产物（见 `PROTOCOL.md` 结果表）最长 418 词，达到 400 词的只有 2 份。这说明在 `num_predict=1200` 下，500 词级区间对本机模型事实上不可达——沿用原区间会让 T2、T4 的四份本地稿在开跑前就注定全 fail。

因此：

- **目标字数**用于云端对照稿，以及“理想交付”的参照；
- **本地判定下限**（350 词）才是本地稿的 fail 门槛，上限 600 词；
- 若某次本地稿达到目标区间，正常记录，属于超出预期，不加分也不减分。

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

> B 条件的“短句 / 细节 / 立场”来自 [ai-risk](../skill-drafts/ai-risk/SKILL.full.md) 的节奏与声音线索，只用于 A/B 对比，不是“像人”的证明；正式文体可以合法地不满足这些约束。

## 4. 运行步骤

每题 4 条任务（2 模型 × 2 条件），生成 tasks-t1.jsonl … tasks-t5.jsonl：

    node src/orchestrator.mjs --tasks benchmarks/essay/tasks-t1.jsonl --out out-t1
    node scripts/essay-stats.mjs out-t1

统一参数：kind:"text"、limits:null、params:{num_predict:1200, temperature:0}、think:"low"。
输入文件 in/t1-prompt.txt 放题目原文；system 见 §3。

**词数判定**：本地稿 < 350 词或 > 600 词判 fail；云端对照稿按目标字数 ±5% 判 fail。判 fail 不改稿，如实记录。

## 5. 评分

四维（与 `RUBRIC.md` 一致）：

| 维度 | 载体 | 分值 |
|---|---|---|
| 结构 / 格式 | `scripts/essay-stats.mjs` 输出 | 门槛项（不达标即失败） |
| 任务达成 | §2 三项目标项，逐条勾 | 0–3 分 |
| 事实准确 | 人工 + 来源 | 一票否决 |
| 文风 | 盲评 | 0–5 分 |

另记：词数、短句数、段落离散、被动、第一人称、hedging 数、数字个数（`essay-stats` 输出，hedging 人工数）。

**专项分制（消除旧版冲突）**：每题 3 项判据，每项 0/1 分，满分 3 分。旧文本的“5 分制”“≥3/5”“≥4/5”全部作废。

**通过线**：词数达标、专项 ≥ 2/3（且第 1 项必含项必须勾中）、0 编造统计、盲评均分 ≥ 3.5、且不低于云端对照 0.5 分。

> 与 `RUBRIC.md` §4 同一口径（2026-12-11 晚补齐）：**3.5 是绝对下限，0.5 是相对下限，两条同时满足**。此前 RUBRIC 只写了相对线，两边的判定不完全等价。

> **诊断分层（2026-12-12 补）**：评分回答“改多少”，分层回答“能改到哪一层”。规则层（模板句、套话）、执行层（节末金句、模具）在**人写稿上同样命中**（王戟稿对照句 5 次、节末金句 5/5），不能单独用来判 AI；材料层（跨节同量两值 S-a、时态越界 S-c、无来源硬数字）与意图层（无取舍）才有区分力。四层定义、可伪造性排序与 S-a 的乘积修正见 `RUBRIC.md` §6。

**与 5 分制的换算**（仅供与历史报告对齐）：`勾中项数 × 5 / 3`，保留一位小数。例：勾中 2 项 = 3.3/5，勾中 3 项 = 5.0/5。

## 6. 盲评

1. 每题 5 份（本地 A/B ×2 模型 + 云端）随机编号 P1–P5，隐藏来源；
2. 两名评者独立打分（可一人 + 一个模型，但评者不知道编号含义）；
3. 分差 >1 分时第三人裁定；
4. 揭盲之后才写“本地 vs 云端”，此前只写编号。

## 7. 成本

- 本地：20 份 × 约 40 秒 ≈ 15 分钟（含模型切换）。
- 稳定性：5 次 × 约 40 秒 ≈ 3.5 分钟。
- 云端：5 份，按你用的工具计。
- 人工：每题专项 15 分钟 + 盲评 15 分钟，5 题约 2.5 小时。

## 8. 产物结构

    out-t1/ … out-t5/                     # 每题 4 份结果 + report.json
    out-stability/t2-gptoss-A/            # 5 次重复（§1.5）
    benchmarks/essay/results-5topics.md   # 汇总表（由脚本生成）

## 9. 已知风险

- gpt-oss-20b:4k 只有 4k 上下文：500–600 词输出 + 题目没问题，但 B 条件的 prompt 更长，需留意 context_overflow。
- T1 是个人叙事，本地模型会编造失败经历；不算事实错误，但报告要标注“虚构，不可当纪实”。
- qwen3.5:9b 的 thinking 可能拖长耗时；think:"low" 必开，超时走 fallback 并记录。
- 云端对照每题只有 1 份，只能做方向性比较，不能做显著性判断。
- §1.5 的稳定性只在 T2 × 1 模型 × 1 条件上测，结论不能直接外推到其他题与 qwen；对 qwen 需另测一次。
