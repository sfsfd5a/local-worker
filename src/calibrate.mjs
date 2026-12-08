#!/usr/bin/env node
/**
 * calibrate.mjs - 用当前机器和当前模型实测 token 比例、模板开销和生成速度，
 * 生成 local-worker.config.json。换机器或换模型后先跑一次，预检和超时会更准。
 *
 * 用法: node src/calibrate.mjs --model qwen2.5-coder:14b-16k --write
 *       node src/calibrate.mjs --model gpt-oss-20b:4k --json
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OLLAMA = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const DEFAULT_OUT = "local-worker.config.json";

export function round(n, digits = 4) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

// 纯函数，便于单测：把一次实测结果合并进已有配置。
export function recommend(model, measured, existing = {}) {
  if (!model) throw new TypeError("model is required");
  const ctx = Number(measured.ctx);
  const overhead = Number(measured.overhead);
  const tokPerS = Number(measured.tokPerS);
  const cjk = Number(measured.cjk);
  const ascii = Number(measured.ascii);
  for (const [k, v] of Object.entries({ ctx, overhead, tokPerS, cjk, ascii })) {
    if (!(Number.isFinite(v) && v > 0)) throw new TypeError("invalid " + k);
  }
  const models = { ...(existing.models || {}) };
  models[model] = {
    ctx: Math.round(ctx),
    overhead: Math.round(overhead),
    tok_per_s: round(tokPerS, 1),
  };
  return {
    token_ratios: { cjk: round(cjk, 4), ascii: round(ascii, 4) },
    context_safety: existing.context_safety ?? 0.9,
    chunk_safety: existing.chunk_safety ?? 0.92,
    models,
  };
}

async function fetchJson(url, body, timeoutMs = 180000) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(url + " 返回非 JSON: " + text.slice(0, 200)); }
  if (!res.ok) throw new Error(url + " 返回 " + res.status + ": " + (json.error || text.slice(0, 200)));
  return json;
}

async function show(model) {
  const res = await fetch(OLLAMA + "/api/show", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model }),
    signal: AbortSignal.timeout(60000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("模型不存在或 Ollama 不可用: " + model + " (" + (j.error || res.status) + ")");
  let numCtx = null, native = null;
  for (const line of String(j.parameters || "").split("\n")) {
    const m = /^num_ctx\s+(\d+)/.exec(line.trim());
    if (m) numCtx = Number(m[1]);
  }
  for (const k of Object.keys(j.model_info || {})) {
    if (k.endsWith(".context_length") && typeof j.model_info[k] === "number") native = j.model_info[k];
  }
  return { ctx: numCtx || native || 4096 };
}

async function chat(model, content, numPredict = 1, timeoutMs = 180000) {
  return fetchJson(OLLAMA + "/api/chat", {
    model,
    messages: [{ role: "user", content }],
    stream: false,
    think: false,
    options: { num_predict: numPredict, temperature: 0 },
  }, timeoutMs);
}

async function promptTokens(model, content) {
  const j = await chat(model, content, 1);
  if (!Number.isFinite(j.prompt_eval_count)) throw new Error("响应缺少 prompt_eval_count，无法校准");
  return j;
}

async function measure(model) {
  const cjkSmall = "这是一个用于校准分词比例的句子。".repeat(10);
  const cjkLarge = "这是一个用于校准分词比例的句子。".repeat(60);
  const asciiSmall = "The quick brown fox jumps over the lazy dog. ".repeat(10);
  const asciiLarge = "The quick brown fox jumps over the lazy dog. ".repeat(40);

  const base = await promptTokens(model, "a");
  const cjkS = await promptTokens(model, cjkSmall);
  const cjkL = await promptTokens(model, cjkLarge);
  const ascS = await promptTokens(model, asciiSmall);
  const ascL = await promptTokens(model, asciiLarge);

  const deltaCjk = cjkLarge.length - cjkSmall.length;
  const deltaAsc = asciiLarge.length - asciiSmall.length;
  if (deltaCjk <= 0 || deltaAsc <= 0) throw new Error("样本长度异常");
  const cjk = (cjkL.prompt_eval_count - cjkS.prompt_eval_count) / deltaCjk;
  const ascii = (ascL.prompt_eval_count - ascS.prompt_eval_count) / deltaAsc;
  if (!(cjk > 0 && ascii > 0)) throw new Error("token 比例测量失败: cjk=" + cjk + " ascii=" + ascii);

  const gen = await chat(model, "Write one short sentence about software testing.", 64);
  const evalCount = Number(gen.eval_count || 0);
  const evalNs = Number(gen.eval_duration || 0);
  if (!(evalCount > 0 && evalNs > 0)) throw new Error("响应缺少 eval_count/eval_duration，无法测生成速度");
  return {
    base,
    cjk: Math.min(3, Math.max(0.05, cjk)),
    ascii: Math.min(3, Math.max(0.02, ascii)),
    overhead: base.prompt_eval_count,
    tokPerS: evalCount / (evalNs / 1e9),
  };
}

function parse(argv) {
  const o = { write: false, json: false, out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--model") o.model = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--write") o.write = true;
    else if (a === "--json") o.json = true;
    else throw new Error("未知参数: " + a);
  }
  return o;
}

async function main() {
  const args = parse(process.argv.slice(2));
  if (!args.model) {
    console.error("用法: node src/calibrate.mjs --model <模型名> [--write] [--json] [--out 文件]");
    process.exit(2);
  }
  const info = await show(args.model);
  const m = await measure(args.model);
  const configPath = path.resolve(args.out);
  let existing = {};
  if (args.write && fs.existsSync(configPath)) {
    try { existing = JSON.parse(fs.readFileSync(configPath, "utf8")); } catch { existing = {}; }
  }
  const config = recommend(args.model, { ctx: info.ctx, ...m }, existing);

  if (args.write) {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
    console.error("[calibrate] wrote " + configPath);
  }
  if (args.json) {
    console.log(JSON.stringify(config, null, 2));
    return;
  }
  console.log("[calibrate] model=" + args.model);
  console.log("  ctx        " + info.ctx);
  console.log("  overhead   " + Math.round(m.overhead) + " tok");
  console.log("  cjk ratio  " + round(m.cjk) + " tok/char");
  console.log("  ascii      " + round(m.ascii) + " tok/char");
  console.log("  throughput " + round(m.tokPerS, 1) + " tok/s");
  console.log("  config     " + JSON.stringify(config));
  if (!args.write) console.log("  提示：加 --write 才会写入 " + DEFAULT_OUT);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error("[calibrate] " + e.message);
    process.exit(1);
  });
}
