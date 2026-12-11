# 英文写作测评协议（essay protocol）

> 目的：把“本地能不能交一篇成稿”变成可复跑、可比、可审计的测评。
> 数据来源：只读 `out-essay*/` 的 JSON。数字一律来自产物；标“据叙述”的行来自云端模型的过程记录，未验证。

## 1. 已有轮次（13 轮 / 21 份结果）

| run | id | 词数 | 句长均值 / sd | 禁用词命中 | ms / tok·s⁻¹ | 意图 |
|---|---|---|---|---|---|---|
| out-essay | essay-gptoss | 375 | 16.3 / 5.2 | — | 15783 / 83.4 | 首轮：gpt-oss 与 qwen 同时跑；qwen 被终止，无结果文件 |
| out-essay2 | essay-edit-a | 370 | 16.1 / 5.2 | This demonstrates | 17673 / 81.1 | 编辑旧稿去套话（据叙述：基本没生效） |
| out-essay2 | essay-edit-b | 353 | 16.8 / 4.9 | — | 6320 / 78.9 | 编辑旧稿去套话（据叙述：基本没生效） |
| out-essay3 | essay-v2-gptoss | 353 | 13.1 / 3.9 | — | 6248 / 82.3 | 换人设重写：工程学生口吻；qwen 一版 |
| out-essay3 | essay-v2-qwen | 317 | 16.7 / 6 | — | 13476 / 60.4 | 换人设重写：工程学生口吻；qwen 一版 |
| out-essay4 | essay-qwen-polish | 328 | 17.3 / 6.1 | — | 6885 / 63.1 | qwen 最小化润色（标题被改为 Defining Neuralink Implants） |
| out-essay5 | essay-v3-gptoss | 366 | 10.8 / 3.9 | — | 18149 / 83.5 | qwen 三温度重写（q10/q65/q85） |
| out-essay5 | essay-v3-q10 | 294 | 10.9 / 3.6 | — | 6250 / 60 | qwen 三温度重写（q10/q65/q85） |
| out-essay5 | essay-v3-q65 | 319 | 10.6 / 3.1 | — | 14371 / 59.3 | qwen 三温度重写（q10/q65/q85） |
| out-essay5 | essay-v3-q85 | 376 | 12.1 / 5.2 | — | 7906 / 59 | qwen 三温度重写（q10/q65/q85） |
| out-essay6 | essay-v4-gptoss | 381 | 17.3 / 5.3 | — | 21491 / 80.2 | v4：gpt-oss 底稿 + qwen 两温度；3/3、68.5 tok/s |
| out-essay6 | essay-v4-q75 | 297 | 11.9 / 2.7 | — | 12509 / 60.7 | v4：gpt-oss 底稿 + qwen 两温度；3/3、68.5 tok/s |
| out-essay6 | essay-v4-q95 | 342 | 20.1 / 4.6 | — | 6809 / 59.5 | v4：gpt-oss 底稿 + qwen 两温度；3/3、68.5 tok/s |
| out-essay7 | essay-v5-g70 | 408 | 17 / 5.3 | — | 18778 / 81.3 | v5：两版（EEEG 手误、元叙述） |
| out-essay7 | essay-v5-g95 | 418 | 19 / 6.9 | — | 6864 / 81.3 | v5：两版（EEEG 手误、元叙述） |
| out-essay8 | essay-v4-microedit | 364 | 18.2 / 5.4 | — | 18474 / 83.5 | v4 微编辑（gpt-oss） |
| out-essay9 | essay-qwen-microedit | 309 | 16.3 / 6 | — | 13647 / 61.6 | qwen 微编辑 |
| out-essay10 | essay-final-microedit | 335 | 17.6 / 4.5 | — | 21924 / 81 | 最小改动 + 事实修正（推断） |
| out-essay11 | essay-final2 | 328 | 17.3 / 5.3 | — | 6883 / 81.9 | 结尾替换（推断） |
| out-essay12 | essay-final3 | 327 | 17.2 / 5.4 | — | 5583 / 83.1 | 发布稿来源（推断） |
| out-essay13 | essay-conclusion | 29 | 29 / 0 | — | 2323 / 83.4 | 只重写结尾段；30 词，未进发布稿 |

## 2. 读表须知

- 词数按“连字符算一个词”计（`brain-computer` 计 1），比 Word 的差异通常 ≤ 2。
- 句长 sd 是同一次输出内部的离散度，越小越“工整”；均值 17 / sd 5 左右是这批稿子的典型值。**但 sd 小不是 AI 证据**：同模型换 prompt 可出现 17.2/5.4 与 10.8/3.9 的差别，且 13 轮同时改过模型、温度和编辑策略，不能把“均匀”归因给模型身份。
- 禁用词表默认：delve / landscape / crucial / This shows / This demonstrates / It is important to note / In conclusion；可用 `--phrases` 覆盖。
- `out-essay/essay-qwen` 不存在：首轮 qwen 被人工终止，没有落盘，也没有超时记录。这是**已知的取证缺口**。

## 3. 复跑

```bash
python - <<'PY'  # 或在仓库根目录手写 tasks-essayN.jsonl
PY
node src/orchestrator.mjs --tasks <tasks>.jsonl --out out-essayN
node scripts/essay-stats.mjs out-essayN
```

## 4. 现有轮次的结构性问题

1. 每轮同时改多个变量（模型、温度、prompt、编辑策略），无法归因。
2. `out-essay13` 的重写结尾没有进发布稿，说明“最后一版”与“发布的版本”需要显式绑定（文件哈希或 `published_from`）。
3. 没有 rubric、没有盲评、没有人时记录；“像学生写的”目前只是主观判断。

## 5. 下一步（未做，留给二轮）

- 固定 3 类 × 2 条题目；
- 每轮只动一个变量；
- 事实断言写进 tasks 的 `expected.facts`，用 `src/eval.mjs` 打分；
- 盲评：本地稿与云端稿混排编号，评者不知道来源。
