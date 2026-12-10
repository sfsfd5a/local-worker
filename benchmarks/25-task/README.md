# 25 条长度/限定词回归

这是 0.2.1 时期的参考任务集：20 条 rewrite + 5 条 summary。输入在 `inputs/`（25 个文件，约 158 KB，随仓库提交），全部使用单主题文本；5 篇长文会被自动切块后合并。

## 跑法

在仓库根目录执行：

```bash
node src/orchestrator.mjs --tasks benchmarks/25-task/tasks.jsonl --out out-regression
```

也可以直接 `npm run bench`（等价命令见 `package.json`）。但路径含非 ASCII 字符（例如中文目录）时，请改用上面的 `node src/orchestrator.mjs ...` 直调；部分 Node 版本的 `npm run bench` / `node --run bench` 在非 ASCII 路径下会找不到 `package.json`。

然后读 `out-regression/report.md`。如果看到 `fallback.jsonl`，说明有任务进入补位队列；按 [docs/workflow.md](../../docs/workflow.md) 处理。

## 参考结果

参考环境：12GB 显存 Windows 笔记本、Ollama 0.40.21、`gpt-oss-20b:4k` 与 `bge-m3`。

| 指标 | 值 |
|---|---|
| 成功率 | 25/25 |
| 耗时 | 110 秒（2026-12-10，0.5.0 实跑） |
| 平均吞吐 | 107.2 tok/s |
| 补位 | 0 条 |
| `qualifier_risk` | 3/25 |

2026-12-10 在 0.5.0 上实跑 25/25、110 秒、107.2 tok/s；12-08 的 126 秒记录未标版本号，仅作历史参考。**`qualifier_risk` 在多次运行间波动 2/25–5/25，属启发式标记的采样噪声，不是回退。** 成功率稳定，耗时与风险标记不要当成常量。

这些数字表示请求成功、JSON 可解析、必填字段齐全，不代表语义质量合格。模型、量化、显存、供电状态都会改变结果；对比前请记录 `ollama --version` 和模型 digest，并在 issue 里使用 Benchmark report 模板。

口径提醒：200 条压力集使用的是 0.2.0 时期的两段 rewrite 输入，和这组 25 条单主题输入不可直接横比。
