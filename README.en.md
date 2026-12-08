# local-worker

English | [中文](README.md)

[![CI](https://github.com/sfsfd5a/local-worker/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sfsfd5a/local-worker/actions/workflows/ci.yml)

**Treat local Ollama models as batch workers, not agents.**

local-worker is a zero-runtime-dependency Node.js batch pipeline: it takes JSONL tasks and outputs structured JSON, readable reports, and a fallback queue. It does not run agent loops, maintain conversation history, or repeatedly send full context to the model; it simply executes a batch of mechanical tasks reliably. On the reference machine, 25 regression tasks achieved 25/25 in 190 seconds (88–190 seconds across runs on the same day; a merge retry can lengthen the run); 200 stress-test tasks achieved 200/200 in 541 seconds. The two task sets are not directly comparable; see "Boundaries and Known Limitations" below.

Suitable scenarios: summarization, translation, rewriting, code review, text embedding, and any batch processing where "input is fixed, output is verifiable, and tasks are independent." Long-tail failures go to `fallback.jsonl` for backfill by your chosen cloud model, rather than forcing the local model to handle them.

## Why It's Needed

The limitations of local models are not "insufficient intelligence," but rather small context windows, slow cold starts, and timeouts on long tasks. Putting them directly into an agent loop encounters two problems:

- A single agent request may reach tens of thousands or even hundreds of thousands of tokens, causing immediate 400 errors with local windows of 4k/8k/16k;
- Even if they fit, re-sending history in every round amplifies latency to the minute level.

Batch processing does not require these. Tasks are independent, prompts are fixed, and results can be structurally validated. `local-worker` focuses engineering efforts on four things: **no overflow, no wasted requests, resumable, and verifiable**.

## Features

- **Pre-flight Request Check**: Estimates content, system prompt, template base, and output budget together; chunks immediately if limits are exceeded without sending a request that would return 400.
- **Map-Reduce Chunking**: Splits long text with margin for the budget, processes each chunk sequentially, then merges into the final result.
- **Sentence-Boundary-Safe Chunking**: Prioritizes splitting at sentence boundaries; degrades to punctuation/code points only for excessively long sentences; never splits surrogate pairs or cuts mid-sentence.
- **Local Auto-Calibration**: `calibrate` measures current model token ratios, template overhead, and generation speed, saving results to local config; no code changes needed when switching machines.
- **Semantic Spot Checks**: Includes a set of 12 fact/constraint-based test cases with an auto-scoring script to distinguish between "runs" and "says correctly".
- **Model Grouping**: Tasks for the same model execute consecutively to reduce GPU memory swapping; embedding tasks are grouped separately.
- **Dynamic Timeout**: Maintains exponential moving average based on `model|kind`, adjusts thresholds according to output budget, and excludes cold-start loading time.
- **Structured Output**: Supports Ollama's `format:"json"` and JSON Schema; validates required fields, length, and points structure.
- **Qualifier Risk Marking**: Injects rules for "retain possibility", "usually", and "conditional" into rewrite/summary tasks, marking suspicious outputs in `meta.qualifier_risk`.
- **Resume from Breakpoint**: Determines if content has been processed via SHA-1 hash of input; simply re-run after interruption.
- **Backfill Queue**: Failed tasks are written to `fallback.jsonl` for completion by an external cloud service; backfill is not a hidden retry mechanism.
- **Zero Runtime Dependencies**: Uses only Node.js standard library and Ollama HTTP API.

## Requirements

- Node.js **18 or higher**.
- A running [Ollama](https://ollama.com/) service.
- At least one chat model; prepare an embedding model if you plan to run embedding tasks.
- No need for `npm install`; the repository has no runtime dependencies.

The reference environment is a Windows laptop with 12GB of VRAM, using `gpt-oss-20b:4k`, `qwen2.5-coder:14b-16k`, and `bge-m3:latest`. Smaller models can also be used; simply adjust `model` in the tasks accordingly.

## Quick Start

First, confirm the model name:

```bash
ollama list
```

After switching machines or models, run calibration once. Without `--write`, it only prints suggestions and does not persist to disk:

```bash
node src/calibrate.mjs --model your-chat-model
node src/calibrate.mjs --model your-chat-model --write
```

`--write` generates `local-worker.config.json`; adjust the pre-check ratio, template overhead, and timeout lower bound based on actual measurements. This file is already included in `.gitignore` and does not need to be submitted.

Change `model` inside `tasks.example.jsonl` to a model already installed on your machine, then run three example tasks:

```bash
node src/orchestrator.mjs --tasks tasks.example.jsonl --out out-demo
```

Check the results:

```bash
cat out-demo/report.md
```

The first run requires loading the model; tens of seconds is normal. The examples include one each for summarization, translation, and embedding; embedding results are larger due to the size of the vectors themselves.

> When paths contain non-ASCII characters (e.g., Chinese directories), use `node src/...` directly. Some Node versions fail to locate `package.json` under non-ASCII paths with `npm run` / `node --run`.

### Running 200 Stress Test Cases

The repository includes a generator that creates 200 mixed tasks (80 summarization, 20 translation, 20 rewriting, 60 code review, 20 embedding), including 6 intentionally long articles:

```bash
node src/setup-batch.mjs
node src/worker.mjs --tasks tasks-batch.jsonl --out out-batch --dry
node src/orchestrator.mjs --tasks tasks-batch.jsonl --out out-batch
```

A dry run (`--dry`) does not load the model and only prints estimated results. The 6 long articles will show `[dry fail]`, which is expected: the orchestrator chunks them before formal execution.

Use environment variables to override the model name instead of modifying the code:

```bash
MODEL_TEXT=your-chat-model \
MODEL_CODE=your-code-model \
MODEL_EMBED=your-embed-model \
node src/setup-batch.mjs
```

## How It Works

```text
tasks.jsonl
   │
   ▼
preflight ──► over limit? ──yes──► chunk (map) ──► run each chunk ──► merge (reduce)
   │                                                                        │
   no                                                                       ▼
   └──────────────────────────────► run ──► validate ──► out/<id>.json
                                                   │
                                                   └──► report.md / report.json
                                                   └──► fallback.jsonl
```

1. **Pre-check**: Estimate `body + system + template overhead + output budget`. If it exceeds the context, mark `context_overflow` and do not send the request.
2. **Chunking**: Long texts are split with a margin for the budget; sentence boundaries are prioritized, falling back to punctuation/code points for overly long sentences to avoid breaking semantics or splitting surrogate pairs. Length validation is temporarily disabled at the chunk level and only applied to the merged final product.
3. **Grouping**: Group similar tasks by model. With 12GB of VRAM, two 10GB models typically won't fit; grouping reduces switch counts from "number of tasks" to "number of models".
4. **Execution & Timeout**: Calls are made via Ollama's native `/api/chat` API; timeout thresholds are dynamically adjusted based on `model|kind`'s EMA, excluding cold load time from core duration.
5. **Validation & Fallback**: Check JSON, required fields, length, and points structure. Failures that cannot be retried are written to `fallback.jsonl`; successful tasks are skipped based on input SHA-1.

## Task Contract

`tasks.jsonl` — one task per line:

| Field | Required | Description |
|---|---|---|
| `id` | Yes | Unique identifier, determines output filename `out/<id>.json` |
| `kind` | Yes | `summary` / `translate` / `rewrite` / `review` / `embed` etc.; affects default budget and grouping only, does not auto-generate prompts |
| `model` | Yes | Ollama model name, must match `ollama list` |
| `input` | Yes | Input file path relative to repository root |
| `system` | No | Task instruction. **Prompts must be written here**; kind will not generate them for you |
| `format` / `schema` | No | `"json"` or JSON Schema, enables structured output |
| `required` | No | List of required fields; missing fields cause failure |
| `limits` | No | Overrides default output limit, e.g., `{"summary":80}`; `null` disables length validation for this kind |
| `params` | No | `num_predict` / `temperature` / `seed` |
| `think` | No | `false` / `"low"` / `"high"`; gpt-oss recommended `"low"` |
| `num_ctx` | No | Overrides model default context window |

Example:

```json
{"id":"ex-summary","kind":"summary","model":"gpt-oss-20b:4k","input":"examples/summary.txt","system":"You are a technical editor. Summarize the body in 60 characters or fewer and give 2-5 key points. Output JSON only.","format":"json","schema":{"type":"object","properties":{"summary":{"type":"string"},"points":{"type":"array","items":{"type":"string"},"minItems":2,"maxItems":5}},"required":["summary","points"],"additionalProperties":false},"required":["summary","points"],"params":{"num_predict":600,"temperature":0},"think":"low"}
```

Success result:

```json
{"id":"ex-summary","kind":"summary","status":"ok","model":"gpt-oss-20b:4k","input_sha1":"…","output":{"summary":"…","points":["…"]},"meta":{"attempts":1,"time_ms":2912,"tok_per_s":46.1}}
```

On failure `status:"error"`, with `error.code` (e.g., `context_overflow`, `timeout`, `json_invalid`, `input_missing`) and `needed` / `available`.

## Fallback: Hand off the long tail to the cloud

The orchestrator **does not** invoke the cloud itself. It only logs failed tasks into `out-batch/fallback.jsonl`. Fallback is an explicit external action, ensuring "local-first" is not silently replaced by "cloud-first".

Minimal workflow:

1. Read the `summary`, `failures`, and `fallback` sections from `out-batch/report.md`;
2. Generate results using any OpenAI-compatible interface according to the original `system` / `schema` / `required`, write them to `out-batch/<id>.json`, and record the correct `input_sha1`;
3. Finalize with the worker:

```bash
node src/worker.mjs --tasks tasks-batch.jsonl --out out-batch --trust-existing
```

The repository provides a runnable skeleton:

```bash
CLOUD_BASE_URL=https://api.example.com/v1 \
CLOUD_API_KEY=sk-… \
CLOUD_MODEL=your-model \
node scripts/cloud-fallback.example.mjs --tasks tasks-batch.jsonl --out out-batch
```

> `--trust-existing` will trust any existing results from `status:"ok"` without validating `input_sha1`. Use this parameter only when "confirming results come from the fallback endpoint"; do not add it for routine re-runs.

Fallback should be for the long tail, not the norm. If the fallback ratio exceeds 10%, check pre-checks, model selection, and timeout configuration first, rather than directly increasing cloud quota.

## Two Tuning Suggestions

Observations from actual tasks, not general conclusions:

- **Professional text may be "paraphrased" rather than rewritten**. Under a hard constraint of 150 characters, the model sometimes directly copies the original sentence to avoid exceeding the limit. When deep rewriting is required, explicitly add a sentence in `system` stating: "Significantly adjust sentence structure and do not copy the original sentence."
- **Hard constraints on summaries may force "splicing of key points"**. Under a 60-character upper limit, the model might stuff multiple key points into one sentence to meet the character count. For long text summarization, consider widening `limits.summary` to around 80 characters, such as `"limits":{"summary":80}`; or write in `system`: "Do not splice key points to meet the character count; it is better to write less."

## Semantic Spot Checks

Success rates and JSON validation only confirm that the pipeline "runs and has correct structure." To provide reproducible evidence of semantic quality, the repository includes 12 spot-check cases: 6 rewriting, 3 summarization, and 3 translation. Each is annotated with required facts, mandatory qualifiers, and forbidden expressions.

```bash
node src/orchestrator.mjs --tasks benchmarks/semantic/tasks.jsonl --out out-semantic
node src/eval.mjs --tasks benchmarks/semantic/tasks.jsonl --out out-semantic
cat out-semantic/semantic-report.md
```

Pass/fail is composite: the status must be `ok`; fact coverage ≥75% is the baseline, and the output must contain no forbidden expressions and lose no qualifiers. Any failed condition fails the case; coverage alone is not the verdict.

The most recent run completed 12/12 tasks, with 11/12 passing and average fact coverage of 97% (97–99% across runs under the same conditions). The only failure was `sem-sm-03`: it covered 83%, above 75%, but both missed the "sampling/full/slow requests" fact and dropped the modal qualifiers "should/can", so two conditions failed. `sem-sm-01` also covered 83% and missed "database change notifications", but kept all qualifiers and therefore passed. This explains why 83% can pass or fail: coverage is necessary, not sufficient. Both are genuine semantic gaps, not script misjudgments.

This is **a proxy metric for fact coverage, not a human gold set**. It can detect missing facts and qualifier drift annotated in the spot-check set; factual mistranslations are caught only when the corresponding fact is annotated. It cannot judge whether a translation is idiomatic or a rewrite is coherent, and cannot replace human judgment of style, accuracy, and readability.

## Benchmark Results

On a Windows laptop with 12GB VRAM running Ollama 0.40.21:

| Scenario | Result |
|---|---|
| 200 mixed stress cases | 200/200, 541s, 71.2 tok/s, 1 model switch, 0 fallbacks |
| 25 length/prompt regression | 25/25, 190s, 69.9 tok/s, 0 fallbacks; `qualifier_risk` 5/25 (live run) |
| 12 semantic spot checks | 12/12 completed; 11/12 passed the composite check (97% coverage this run; another case at 83% passed with all qualifiers) |
| 3 example tasks | 3/3, ~14–31s (depends on cold start) |

> **Metric Note:** The 200-case stress set corresponds to two `rewrite` inputs from version 0.2.0; the 25-case regression corresponds to a single-topic input from 0.2.1. These task sets differ, so success rates and durations cannot be directly compared. For the 25-case regression, live runs on 2026-12-08 yielded 88–190s with `qualifier_risk` 2/25–5/25; variations stem from model warm-up, sampling, and merge retries (in the latest run `bs-002` took two merge attempts and 43s). Success rates are stable; treat duration and risk markers as variables, not constants.

Success rates and durations in the table above indicate successful requests, valid JSON parsing, and complete required fields; **they do not guarantee semantic correctness of individual outputs**. Semantic spot checks cover only 12 samples. Model, quantization, VRAM, and power states affect results; record `ollama --version` and model digest before reproducing. Detailed methods, token ratios, API pitfalls, and dynamic timeout formulas are in [docs/benchmarks.md](docs/benchmarks.md). The 25-case task set and inputs are provided in the repo at [benchmarks/25-task](benchmarks/25-task/); run `node src/orchestrator.mjs --tasks benchmarks/25-task/tasks.jsonl --out out-regression` from the repo root to reproduce.

## Boundaries and Known Limitations

- **Only compatible with native Ollama `/api/chat`**. Using `/v1/chat/completions` will result in loss of `num_ctx`.
- **Single machine, single process, single concurrency**. Multi-user concurrency, multi-card, and Linux/macOS have not been tested; the reference environment is Windows.
- **Portability relies on calibration**. Token ratios, template overheads, and timeout lower bounds are derived from local measurements. After switching models or machines, run `calibrate` first; otherwise, pre-checks may be overly conservative or aggressive.
- **Semantic acceptance remains heuristic**. The 12-sample subset can detect factual omissions and qualifier drift but is not a human gold set. Whether summaries are accurate, translations are idiomatic, or rewrites preserve original meaning still requires manual review.
- **The two benchmarks cannot be directly compared**. The 200-item stress test uses two-stage rewrite inputs from version 0.2.0, while the 25-item regression uses single-topic inputs from 0.2.1; success rates and timings correspond to different task sets.
- **No minimum length guarantee for rewrites**. 150 characters is the upper limit, not a requirement to be filled. Current 20-item regression outputs range from 57–125 characters, with 18 items below 100 characters.
- **Qualifier fidelity is not perfect**. Five items in the current 25-item regression were flagged as risky (historically 2–5): changing "should" to "must", or dropping "not necessarily". Extreme length fallbacks may sacrifice qualifiers; this flagging is heuristic, not semantic acceptance.
- **Points structure validation does not equal semantic validity**. It only checks item count, individual lengths, and concatenation characters, without judging whether points are duplicated, omitted, or disconnected from the summary.
- **`--trust-existing` is a trust switch** that does not validate input hashes; do not use it for normal reruns.
- **Chunking still loses cross-chunk context**. Sentence boundaries and codepoint safety address "not cutting", not "semantic completeness after merging"; cross-chunk references and global structure in long-document summaries may still be lost.
- **No Web UI or database implemented**. All state is stored in JSON files and input hashes.

## Why Local Models Can't Run Agent Loops

We tried it; it does not work: an agent single request consumes approximately 95k tokens, with long sessions reaching up to 420k; local contexts of 4k/8k/16k windows would immediately hit the limit. Even if they could fit, re-sending history in every round would amplify latency to the minute level. The boundary should be: **local as workers, cloud as the brain**.

## Directory

```text
local-worker/
├── .github/
│   ├── workflows/ci.yml     # Node 18/20 syntax checks, contract and mock tests
│   └── ISSUE_TEMPLATE/      # bug and benchmark report templates
├── src/
│   ├── contracts.mjs        # shared token estimate, runtime config, length/points/qualifier checks
│   ├── chunk.mjs            # sentence-boundary and code-point-safe chunking
│   ├── worker.mjs           # executor: preflight, call Ollama, validate, persist, resume
│   ├── orchestrator.mjs     # orchestration: chunk, merge, report, fallback list
│   ├── calibrate.mjs        # measure token ratios, template overhead, generation speed
│   ├── eval.mjs             # semantic spot-check scoring
│   └── setup-batch.mjs      # generate the 200-task stress set (inline templates)
├── benchmarks/
│   ├── 25-task/             # 20 rewrite + 5 summary tasks with inputs
│   └── semantic/            # 12 fact/qualifier spot checks with inputs
├── examples/                # example inputs
├── scripts/
│   └── cloud-fallback.example.mjs   # cloud backfill skeleton (OpenAI-compatible)
├── docs/
│   ├── workflow.md          # five-step runbook and fallback contract
│   ├── benchmarks.md        # benchmark method, token ratios, API pitfalls
│   └── agent-orchestration.md # optional example for agent/CI use
├── test/
│   ├── contracts.test.mjs   # contract tests (node:test)
│   ├── chunk.test.mjs       # chunk boundaries and surrogate pairs
│   ├── calibrate.test.mjs   # calibration merge
│   ├── eval.test.mjs        # semantic scoring
│   └── mock-ollama.test.mjs # local mock Ollama integration test
├── tasks.example.jsonl      # 3 minimal tasks
├── package.json
├── README.md
├── README.en.md
├── CONTRIBUTING.md
├── CHANGELOG.md
├── .gitignore
└── LICENSE
```

The tree lists only the main files and does not expand all 41 files under `benchmarks/` or the 4 examples under `examples/`. The complete list of 73 tracked files is `git ls-files`.

## Development

No build step required. Run the source code directly after making changes:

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
```

For real end-to-end verification, run `out-demo` using `tasks.example.jsonl`. See more conventions in [CONTRIBUTING.md](CONTRIBUTING.md).

## Feedback

- **Failed Tasks**: Use a Bug report, including `out-*/report.md` or `report.json`, and the failed task's `out/<id>.json` and `fallback.jsonl`.
- **Benchmark Results**: Use a Benchmark report, including the task set, `run-summary.json`, memory usage, and model digest.

## License

MIT. See [LICENSE](LICENSE).
