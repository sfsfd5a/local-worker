#!/usr/bin/env node
/**
 * worker.mjs - 把 Ollama 本地模型当成批量工人。
 * 任务契约与 CLI 说明见 README.md 和 docs/workflow.md。
 *
 * 用法: node worker.mjs [--root .] [--tasks tasks.jsonl] [--out out]
 *                       [--force] [--dry] [--limit N] [--timeout ms]
 */
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { CONTEXT_SAFETY, estTokens, modelCalibration, overheadFor, qualifierRisk, requiredFieldsFor, resolveEgressLevel, validateOutput, validateOutputRelaxed, withQualifierRule } from "./contracts.mjs";
import { createBreaker, isCountableFailure } from "./circuit-breaker.mjs";
import { acquire } from "./lock.mjs";
import { appendLedger } from "./ledger.mjs";
import { auditSemantic } from "./semantic-audit.mjs";
import { pointsSummaryGap, rewriteFidelityRisk } from "./quality.mjs";
import { DEFAULT_RELAX, canRelax, repairPlan } from "./repair.mjs";

const OLLAMA = process.env.OLLAMA_URL || "http://127.0.0.1:11434";

const RETRYABLE = new Set(["http_429", "http_500", "http_502", "http_503", "network"]);
const taskEma = new Map();

function parseArgs(argv) {
  const out = { root: ".", tasks: "tasks.jsonl", out: "out", timeout: 0, timeoutFactor: 3, limit: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") out.force = true;
    else if (a === "--dry") out.dry = true;
    else if (a === "--root") out.root = argv[++i];
    else if (a === "--tasks") out.tasks = argv[++i];
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--limit") out.limit = Number(argv[++i]);
    else if (a === "--timeout") out.timeout = Number(argv[++i]);
    else if (a === "--timeout-factor") out.timeoutFactor = Number(argv[++i]);
    else if (a === "--trust-existing") out.trustExisting = true;
    else if (a === "--trust-provenance") out.trustCloud = argv[++i] === "cloud";
    else if (a === "--ids") out.ids = String(argv[++i]).split(",").filter(Boolean);
    else if (a === "--no-clean-switch") out.noCleanSwitch = true;
    else if (a === "--breaker-threshold") out.breakerThreshold = Number(argv[++i]);
    else if (a === "--no-breaker") out.noBreaker = true;
    else if (a === "--egress-level") out.egressLevel = argv[++i];
    else if (a === "--repair") out.repair = argv[++i];
    else if (a === "--relax-summary") out.relaxSummary = Number(argv[++i]);
    else if (a === "--relax-points") out.relaxPoints = Number(argv[++i]);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const REPAIR = repairPlan(args.repair);
const RELAX = { summary: args.relaxSummary || DEFAULT_RELAX.summary, points: args.relaxPoints || DEFAULT_RELAX.points };
const ROOT = path.resolve(args.root);
const TASKS_FILE = path.resolve(ROOT, args.tasks);
const OUT_DIR = path.resolve(ROOT, args.out);
const STATE_DIR = process.env.LW_STATE_DIR || path.join(OUT_DIR, "state");
// 同进程内多次 main()（orchestrator 分阶段、测试）复用同一把锁，不重复抢占。
let heldLock = null;
// orchestrator 用不同 query 多次 import 本模块；停止状态必须跨实例共享。
const STOP = globalThis.__LW_STOP_STATE__ || (globalThis.__LW_STOP_STATE__ = { stopping: false, lockLost: false, drained: false });

function installSignals() {
  if (globalThis.__LW_SIGNALS_INSTALLED__) return;
  globalThis.__LW_SIGNALS_INSTALLED__ = true;
  const onStop = (sig) => {
    if (STOP.stopping) return;
    STOP.stopping = true;
    console.error("[stop] 收到 " + sig + "，完成当前任务后退出");
  };
  process.on("SIGINT", () => onStop("SIGINT"));
  process.on("SIGTERM", () => onStop("SIGTERM"));
}

async function recoverInflight() {
  const p = path.join(STATE_DIR, "inflight.json");
  const rec = await readJson(p);
  if (!rec) return;
  await fs.appendFile(path.join(OUT_DIR, "recovered.jsonl"),
    JSON.stringify({ id: rec.id, started_at: rec.started_at || null, recovered_at: new Date().toISOString() }) + "\n",
    "utf8").catch(() => {});
  await fs.rm(p, { force: true }).catch(() => {});
  console.log("[recover] 上次中断在 " + rec.id + "；已记 recovered.jsonl，可按续跑规则重跑");
}

async function lockOk() {
  if (!heldLock || !heldLock.isOwner) return true;
  if (await heldLock.isDraining()) {
    STOP.drained = true; STOP.stopping = true;
    console.error("[drain] run.lock 已标记 drain，完成当前任务后退出");
    return false;
  }
  if (await heldLock.isOwner()) return true;
  STOP.lockLost = true;
  STOP.stopping = true;
  console.error("[lock] run.lock 已被接管（fencing " + (heldLock.fencing || 0) + "），停止写入");
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sha1(s) {
  return crypto.createHash("sha1").update(s).digest("hex");
}

function mkErr(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  e.retryable = RETRYABLE.has(code) || /out of memory|failed to allocate|ECONNRESET|ECONNREFUSED|fetch failed/i.test(message);
  return e;
}

async function atomicWrite(file, data) {
  const tmp = file + ".tmp-" + process.pid;
  await fs.writeFile(tmp, data, "utf8");
  await fs.rename(tmp, file);
}

const modelCache = new Map();

async function modelInfo(model) {
  if (modelCache.has(model)) return modelCache.get(model);
  const res = await fetch(OLLAMA + "/api/show", { method: "POST", body: JSON.stringify({ model }) });
  if (!res.ok) throw mkErr("model_missing", "model not found: " + model + " (HTTP " + res.status + ")");
  const j = await res.json();
  let numCtx = null, native = null;
  for (const line of String(j.parameters || "").split("\n")) {
    const m = /^num_ctx\s+(\d+)/.exec(line.trim());
    if (m) numCtx = Number(m[1]);
  }
  for (const k of Object.keys(j.model_info || {})) {
    if (k.endsWith(".context_length") && typeof j.model_info[k] === "number") native = j.model_info[k];
  }
  const info = { ctx: numCtx || native || 4096, overhead: overheadFor(model) };
  modelCache.set(model, info);
  return info;
}

function precheck(task, text, info) {
  const ctx = task.num_ctx || info.ctx;
  const budget = task.params?.num_predict || defaultNumPredict(task, ctx);
  const need = estTokens(text) + estTokens(withQualifierRule(task, task.system || "")) + info.overhead + budget;
  if (need > ctx * CONTEXT_SAFETY) {
    throw mkErr("context_overflow", "预检超限: need~" + need + " ctx=" + ctx, { needed: need, available: ctx });
  }
}

function defaultNumPredict(task, ctx) {
  if (task.kind === "review" || task.kind === "patch") return Math.min(1536, Math.floor(ctx * 0.35));
  return Math.min(1024, Math.floor(ctx * 0.3));
}

async function chat(task, text, info, timeoutMs) {
  const emaKey = task.model + "|" + task.kind;
  const ctx = task.num_ctx || info.ctx;
  const body = {
    model: task.model,
    stream: false,
    messages: [],
    options: {
      num_ctx: ctx,
      num_predict: task.params?.num_predict || defaultNumPredict(task, ctx),
      temperature: task.params?.temperature ?? 0,
      seed: task.params?.seed ?? 42,
    },
  };
  if (task.think !== undefined) body.think = task.think;
  if (task.format === "json" || task.schema) body.format = task.schema || "json";
  const system = withQualifierRule(task, task.retrySystem || task.system || "");
  if (system) body.messages.push({ role: "system", content: system });
  body.messages.push({ role: "user", content: task.retryText || text });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(OLLAMA + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    let j;
    try {
      j = await res.json();
    } catch (e) {
      throw mkErr("invalid_json_response", "HTTP " + res.status + " 非 JSON 响应");
    }
    if (!res.ok) {
      const msg = (j && j.error) || "HTTP " + res.status;
      const m = /request \((\d+) tokens\).*?\((\d+) tokens\)/.exec(msg);
      if (m) throw mkErr("context_overflow", msg, { needed: Number(m[1]), available: Number(m[2]) });
      throw mkErr("http_" + res.status, msg);
    }
    return { j, ms: Date.now() - t0, body };
  } catch (e) {
    if (e.name === "AbortError" || e.name === "TimeoutError") {
      const te = mkErr("timeout", "任务超时 " + timeoutMs + "ms（基线 " + emaKey + "=" + (taskEma.get(emaKey) || "unknown") + "ms × " + args.timeoutFactor + "）");
      te.timeout_ms = timeoutMs;
      throw te;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function stripFences(s) {
  const t = String(s).trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(t);
  return m ? m[1] : t;
}

function checkRequired(parsed, required, taskId) {
  if (!Array.isArray(required) || required.length === 0) return;
  const missing = required.filter((k) => !(k in parsed));
  if (missing.length) {
    throw mkErr("schema_invalid", "缺少字段: " + missing.join(",") + " (task " + taskId + ")");
  }
}

function assertOutput(task, output) {
  const check = validateOutput(task, output);
  if (check.ok) return;
  const err = mkErr("output_invalid", check.errors.map((x) => x.message).join("；"));
  err.details = check.errors;
  err.output = output;
  throw err;
}

function retryFor(task, e, hardLength = false) {
  const detail = (e.details || []).map((x) => x.message).join("；");
  const prev = e.output;
  if (task.kind === "rewrite" && prev && typeof prev.text === "string") {
    return {
      system: hardLength
        ? "你只做压缩编辑：严格把输出压到 110 个字符以内，必须不超过 150 字；只输出压缩后的正文，不要标题、解释或前后缀。"
        : "你只做压缩编辑：把用户给的文字压到 110 个字符以内（必须给 150 字上限留出余量），保留原意、事实和限定词，只输出压缩后的正文，不要标题、解释或前后缀。",
      text: "请压缩下面这段文字：\n\n" + prev.text,
    };
  }
  if (task.kind === "summary" && prev && typeof prev.summary === "string") {
    return {
      system: "你只修复 JSON：points 必须是 2–5 个独立字符串，每条不超过 80 字；不得用字面量 ','、换行或嵌套 JSON 把多条拼进同一项；summary 压到 50 个字符以内（给 60 字上限留余量）。只输出完整 JSON，不要解释。",
      text: JSON.stringify(prev),
    };
  }
  return {
    system: "你只做压缩编辑：严格把输出压到任务要求的长度以内，不要解释。",
    text: "请压缩下面这段输出：\n\n" + (prev ? JSON.stringify(prev) : detail),
  };
}

function outputText(output) {
  if (output && typeof output.text === "string") return output.text;
  if (output && typeof output.summary === "string") return output.summary + "\n" + (output.points || []).join("\n");
  return JSON.stringify(output ?? {});
}

function buildResult(task, inputText, r, attempts) {
  const j = r.j;
  const content = String(j.message?.content ?? "");
  const reasoning = String(j.message?.thinking ?? "");
  const meta = {
    attempts: attempts,
    time_ms: r.ms,
    load_ms: Math.round((j.load_duration || 0) / 1e6),
    prefill_ms: Math.round((j.prompt_eval_duration || 0) / 1e6),
    eval_ms: Math.round((j.eval_duration || 0) / 1e6),
    prompt_tokens: j.prompt_eval_count || 0,
    eval_tokens: j.eval_count || 0,
    tok_per_s: j.eval_duration ? Number((j.eval_count / (j.eval_duration / 1e9)).toFixed(1)) : null,
    reasoning_chars: reasoning.length,
    done_reason: j.done_reason || null,
    truncated: (j.done_reason || "") === "length",
  };
  if (!content.trim() && task.kind !== "embed") {
    const e = mkErr("empty_content", "content 为空（思考吃满或输出被截断），reasoning_chars=" + reasoning.length);
    e.truncated = meta.truncated; e.prompt_tokens = meta.prompt_tokens; e.eval_tokens = meta.eval_tokens;
    throw e;
  }
  if (task.format === "json" || task.schema) {
    let parsed;
    try {
      parsed = JSON.parse(stripFences(content));
    } catch (e) {
      const err = mkErr("schema_invalid", "输出不是合法 JSON: " + content.slice(0, 120));
      err.truncated = meta.truncated; err.prompt_tokens = meta.prompt_tokens; err.eval_tokens = meta.eval_tokens;
      throw err;
    }
    checkRequired(parsed, requiredFieldsFor(task), task.id);
    try { assertOutput(task, parsed); } catch (e) { e.meta = meta; throw e; }
    meta.qualifier_risk = qualifierRisk(inputText, outputText(parsed));
    return { output: parsed, meta };
  }
  const output = { text: content.trim() };
  try { assertOutput(task, output); } catch (e) { e.meta = meta; throw e; }
  meta.qualifier_risk = qualifierRisk(inputText, outputText(output));
  return { output, meta };
}

function acceptRelaxed(task, inputText, e) {
  const check = validateOutputRelaxed(task, e.output, RELAX);
  if (!check.ok) return null;
  const meta = Object.assign({}, e.meta || {}, {
    attempts: e.attempts || 1,
    repair: "relax",
    repair_detail: { summary: RELAX.summary, points: RELAX.points,
      original: (e.details || []).map((x) => ({ field: x.field, code: x.code, chars: x.chars, maxChars: x.maxChars })) },
  });
  return { task, inputText, output: e.output, meta };
}

async function runChatTask(task) {
  const inputText = await fs.readFile(path.resolve(ROOT, task.input), "utf8");
  const info = await modelInfo(task.model);
  precheck(task, inputText, info);
  const ctx = task.num_ctx || info.ctx;
  const promptEst = estTokens(inputText) + estTokens(withQualifierRule(task, task.system || "")) + info.overhead;
  let budget = task.params?.num_predict || defaultNumPredict(task, ctx);
  let think = task.think;
  let retry = null;
  let last;
  let hardFinal = false;
  let relaxTried = false;
  let lengthRetry = false;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const emaKey = task.model + "|" + task.kind;
    const ema = taskEma.get(emaKey);
    // 下限跟随输出预算：900 tok 的合并任务至少 22.5s，避免被快任务拉低的 EMA 误杀。
    const cal = modelCalibration(task.model);
    const floorMs = cal && cal.tok_per_s
      ? Math.min(60000, Math.max(10000, Math.round((budget / cal.tok_per_s) * 1000 * 1.5 + 3000)))
      : Math.min(60000, Math.max(10000, Math.round(budget * 25)));
    const timeoutMs = args.timeout
      || (ema ? Math.min(600000, Math.max(floorMs, Math.round(ema * args.timeoutFactor + 3000)))
               : Math.min(180000, Math.max(120000, 90000 + budget * 20)));
    const trial = { ...task, think,
      preserveQualifiers: hardFinal ? false : task.preserveQualifiers,
      retrySystem: retry ? retry.system : undefined,
      retryText: retry ? retry.text : undefined,
      params: { ...(task.params || {}), num_predict: budget } };
    try {
      const r = await chat(trial, inputText, info, timeoutMs);
      const { output, meta } = buildResult(trial, inputText, r, attempt);
      if (lengthRetry) meta.repair = "reformat";
      meta.timeout_ms = timeoutMs;
      const core = Math.max(200, meta.time_ms - (meta.load_ms || 0));
      const prev = taskEma.get(emaKey);
      taskEma.set(emaKey, prev ? Math.round(prev * 0.7 + core * 0.3) : core);
      return { task, inputText, output, meta };
    } catch (e) {
      last = e;
      e.attempts = attempt;
      const tooLong = e.code === "output_invalid";
      const lengthOnly = tooLong && canRelax(e.details || []);
      if (!tooLong) retry = null;
      const over = e.code === "empty_content" || e.code === "schema_invalid";
      const ceiling = Math.floor(ctx * CONTEXT_SAFETY) - promptEst - 64;
      // 约束顺序：relax 在前就先放宽接受；reformat 在链里才重试；cloud 只影响终态归属。
      if (lengthOnly && REPAIR.relax && !relaxTried && REPAIR.relaxBeforeReformat) {
        const accepted = acceptRelaxed(task, inputText, e);
        if (accepted) return accepted;
        relaxTried = true;
      }
      if (tooLong && REPAIR.reformat && attempt < 4) {
        // 长度超限主要靠纠正指令；gpt-oss 的思考会吃掉预算，给足输出空间再重试。
        // 第 4 次是"长度硬兜底"：关闭限定词注入，先保证不超过上限；风险由报告标记。
        lengthRetry = true;
        hardFinal = attempt === 3;
        retry = retryFor(task, e, hardFinal);
        budget = Math.max(budget, Math.min(1600, ceiling));
        continue;
      }
      if (over && attempt < 3 && ceiling > budget) {
        budget = Math.min(Math.max(budget * 2, 1024), ceiling);
        if (think === false) think = "low";
        continue;
      }
      if (lengthOnly && REPAIR.relax && !relaxTried) {
        const accepted = acceptRelaxed(task, inputText, e);
        if (accepted) return accepted;
        relaxTried = true;
      }
      if (!e.retryable || attempt === 3) break;
      await sleep(1200 * attempt);
    }
  }
  throw last;
}

async function runEmbeds(tasks) {
  const results = [];
  // 不同 embedding 模型不能共享一次 /api/embed 请求，否则向量会张冠李戴。
  // 这里再做一次按模型分组，不依赖调用方是否已经分好。
  const models = [...new Set(tasks.map((t) => t.model))];
  for (const model of models) {
    const group = tasks.filter((t) => t.model === model);
    for (let i = 0; i < group.length; i += 32) {
      const batch = group.slice(i, i + 32);
      const texts = [];
      for (const t of batch) texts.push(await fs.readFile(path.resolve(ROOT, t.input), "utf8"));
      const t0 = Date.now();
      const timeoutMs = args.timeout || 120000;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res, j;
      try {
        res = await fetch(OLLAMA + "/api/embed", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, input: texts }),
          signal: controller.signal,
        });
        j = await res.json().catch(() => null);
      } catch (e) {
        if (e.name === "AbortError") throw mkErr("timeout", "embed 超时 " + timeoutMs + "ms", { timeout_ms: timeoutMs });
        throw mkErr("network", e.message);
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) throw mkErr("http_" + res.status, String((j && j.error) || res.status));
      if (!j || !Array.isArray(j.embeddings) || j.embeddings.length !== batch.length) {
        throw mkErr("bad_embedding_response", "embed 返回数量不符: expected " + batch.length);
      }
      const per = (Date.now() - t0) / batch.length;
      batch.forEach((task, i) => {
        const vector = j.embeddings[i];
        if (!Array.isArray(vector) || vector.length === 0) {
          throw mkErr("bad_embedding_response", "embed " + task.id + " 返回空向量");
        }
        results.push({
          task,
          output: { vector, dim: vector.length, model },
          meta: { time_ms: Math.round(per), tok_per_s: null, prompt_tokens: Math.round((j.prompt_eval_count || 0) / batch.length), eval_tokens: 0 },
        });
      });
    }
  }
  return results;
}

async function reconcileFallback() {
  const p = path.join(OUT_DIR, "fallback.jsonl");
  let txt;
  try { txt = await fs.readFile(p, "utf8"); } catch { return; }
  const entries = [];
  for (const line of txt.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch { /* 坏行丢弃 */ }
  }
  const keep = [], resolved = [];
  for (const e of entries) {
    const rec = await readJson(path.join(OUT_DIR, e.id + ".json"));
    let ok = !!(rec && rec.status === "ok");
    if (ok && rec.provenance === "cloud" && !args.trustCloud) ok = false;
    // 默认不接受输入已变的旧 ok；只有显式 --trust-existing 才跳过哈希校验。
    if (ok && !args.trustExisting) {
      let current = null;
      if (typeof e.input === "string") {
        current = await fs.readFile(path.resolve(ROOT, e.input), "utf8").catch(() => null);
      }
      const want = e.input_sha1 || (current !== null ? sha1(current) : null);
      ok = !!want && rec.input_sha1 === want;
    }
    if (ok) resolved.push(e); else keep.push(e);
  }
  if (!resolved.length) return;
  await fs.appendFile(path.join(OUT_DIR, "fallback-resolved.jsonl"),
    resolved.map((x) => JSON.stringify(Object.assign({}, x, { resolved_at: new Date().toISOString() }))).join("\n") + "\n", "utf8");
  await atomicWrite(p, keep.map((x) => JSON.stringify(x)).join("\n") + (keep.length ? "\n" : ""));
  console.log("[fallback] resolved " + resolved.length + ", remaining " + keep.length);
}

async function main() {
  installSignals();
  await fs.mkdir(OUT_DIR, { recursive: true });
  if (process.env.LW_LOCK_HELD !== "1" && !heldLock) {
    try {
      const lock = await acquire(OUT_DIR, { ttlMs: Number(process.env.LW_LOCK_TTL_MS) || undefined });
      heldLock = lock;
      process.on("exit", () => { try { lock.releaseSync(); } catch { /* 已释放 */ } });
    } catch (e) {
      if (e.code === "lock_held") {
        console.error("[lock] " + OUT_DIR + " 正被 pid " + (e.holder && e.holder.pid) + " 使用，退出 10");
        process.exitCode = 10;
        return;
      }
      throw e;
    }
  }
  await recoverInflight();
  await reconcileFallback();
  const raw = await fs.readFile(TASKS_FILE, "utf8");
  const tasks = [];
  const badLines = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const t = JSON.parse(line);
      if (!t.id || !t.model || !t.input) throw new Error("缺少 id/model/input");
      tasks.push(t);
    } catch (e) {
      badLines.push({ line: i + 1, error: String(e.message) });
    }
  }
  if (badLines.length) console.log("[warn] 跳过 " + badLines.length + " 行坏任务: " + JSON.stringify(badLines));
  let selected = args.limit ? tasks.slice(0, args.limit) : tasks;
  if (args.ids && args.ids.length) selected = selected.filter((t) => args.ids.includes(t.id));

  // 分组：embed 最后；embed 必须再按模型分组，其余按模型名，组内按估算 token 升序
  const groups = new Map();
  for (const t of selected) {
    const key = t.kind === "embed" ? "embed:" + t.model : t.model;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const order = [...groups.keys()].sort((a, b) => {
    const aEmbed = a.startsWith("embed:"), bEmbed = b.startsWith("embed:");
    if (aEmbed && !bEmbed) return 1;
    if (!aEmbed && bEmbed) return -1;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const startedAt = new Date();
  const summary = { started: startedAt.toISOString(), ok: 0, error: 0, skipped: 0, deferred: 0, repaired: 0, repair_policy: REPAIR.chain, tasks: selected.length, models: {}, bad_lines: badLines };
  const switchLog = [];
  const breakers = [];
  let currentModel = null;

  for (const key of order) {
    const group = groups.get(key);
    if (key.startsWith("embed:")) {
      const todo = [];
      for (const t of group) {
        if (STOP.stopping) break;
        if (!(await lockOk())) break;
        const p = path.join(OUT_DIR, t.id + ".json");
        const inputText = await fs.readFile(path.resolve(ROOT, t.input), "utf8").catch(() => null);
        if (inputText === null) {
          await writeError(t, mkErr("input_missing", "缺少输入文件 " + t.input), 0);
          summary.error++; continue;
        }
        t.__sha = sha1(inputText);
        if (!args.force) {
          const prev = await readJson(p);
          if (isTrusted(prev, t.__sha)) {
            summary.skipped++; continue;
          }
        }
        todo.push(t);
      }
      if (!todo.length) continue;
      if (args.dry) { console.log("[dry] embed batch: " + todo.length); continue; }
      const eb = args.noBreaker ? null : createBreaker({ threshold: args.breakerThreshold || 3, stateDir: STATE_DIR, model: key });
      if (eb && !eb.allow()) {
        const snap = eb.state();
        for (const t of todo) { await writeDeferred(t, snap); summary.deferred++; summary.models[key] = summary.models[key] || { tasks: 0, ok: 0, error: 0, skipped: 0, load_ms: 0, total_ms: 0, eval_tokens: 0 }; summary.models[key].tasks++; }
        breakers.push(Object.assign({ model: key }, snap));
        console.log("[breaker] " + key + " 已打开，" + todo.length + " 条标 deferred");
        continue;
      }
      console.log("[embed] " + todo.length + " 条 -> " + todo[0].model);
      try {
        const rs = await runEmbeds(todo);
        for (const r of rs) {
          if (eb) eb.record(true);
          r.meta.semantic_audit = { status: "unchecked", reason: "embed" };
          const err = await writeResult(r.task, r.output, r.meta, null);
          if (err) summary.error++; else summary.ok++;
          await appendLedger(OUT_DIR, { at: new Date().toISOString(), id: r.task.id, kind: r.task.kind,
            model: r.task.model, source: "local", status: "ok", prompt_tokens: r.meta.prompt_tokens || 0, completion_tokens: r.meta.eval_tokens || 0,
            time_ms: r.meta.time_ms || 0, tok_per_s: null });
        }
      } catch (e) {
        if (eb) eb.record(false, { code: e.code, countable: isCountableFailure(e.code) });
        console.log("[embed][失败] " + e.message);
        for (const t of todo) { await writeError(t, e, 1); summary.error++; }
      }
      continue;
    }

    // 组内预热排序：估算 token 升序，短任务先出结果
    for (const t of group) {
      try { t.__est = estTokens(await fs.readFile(path.resolve(ROOT, t.input), "utf8")); }
      catch { t.__est = 0; }
    }
    group.sort((a, b) => a.__est - b.__est);

    const m = summary.models[key] || (summary.models[key] = { tasks: 0, ok: 0, error: 0, skipped: 0, load_ms: 0, total_ms: 0, eval_tokens: 0 });
    if (currentModel !== key) {
      if (currentModel && !args.noCleanSwitch && !args.dry) {
        const tUnload = Date.now();
        try {
          await fetch(OLLAMA + "/api/generate", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: currentModel, keep_alive: 0 }),
          });
          console.log("[switch] unload " + currentModel + " " + (Date.now() - tUnload) + "ms -> " + key);
        } catch (e) { console.log("[switch] unload failed: " + e.message); }
      }
      switchLog.push(key); currentModel = key;
    }
    console.log("\n[model] " + key + " (" + group.length + " 条)");
    const breaker = args.noBreaker ? null : createBreaker({ threshold: args.breakerThreshold || 3, stateDir: STATE_DIR, model: key });

    for (const task of group) {
      if (STOP.stopping) break;
      if (!(await lockOk())) break;
      const p = path.join(OUT_DIR, task.id + ".json");
      const inputText = await fs.readFile(path.resolve(ROOT, task.input), "utf8").catch(() => null);
      if (!inputText) {
        console.log("[skip] " + task.id + " 输入文件缺失: " + task.input);
        await writeError(task, mkErr("input_missing", "缺少输入文件 " + task.input), 0);
        summary.error++; m.error++; m.tasks++; continue;
      }
      const sha = sha1(inputText);
      task.__sha = sha;
      if (!args.force) {
        const prev = await readJson(p);
        if (isTrusted(prev, sha)) {
          console.log("[resume] " + task.id);
          summary.skipped++; m.skipped++; m.tasks++; continue;
        }
      }
      if (breaker && !breaker.allow()) {
        const snap = breaker.state();
        const rest = group.slice(group.indexOf(task));
        for (const t of rest) { await writeDeferred(t, snap); summary.deferred++; m.tasks++; }
        breakers.push(Object.assign({ model: key }, snap));
        console.log("[breaker] " + key + " 连续失败 " + snap.consecutive + " 条，剩余 " + rest.length + " 条标 deferred");
        break;
      }
      if (args.dry) {
        const info = await modelInfo(task.model).catch(() => null);
        try { if (info) precheck(task, inputText, info); console.log("[dry ok] " + task.id); }
        catch (e) { console.log("[dry fail] " + task.id + " " + e.message); summary.error++; }
        m.tasks++;
        continue;
      }
      m.tasks++;
      const t0 = Date.now();
      await fs.mkdir(STATE_DIR, { recursive: true });
      await atomicWrite(path.join(STATE_DIR, "inflight.json"), JSON.stringify({ id: task.id, started_at: new Date().toISOString() }));
      try {
        const r = await runChatTask(task);
        const meta = Object.assign({}, r.meta, { time_ms: Date.now() - t0 });
        if (meta.repair) summary.repaired++;
        meta.semantic_audit = auditSemantic(task, { status: "ok", output: r.output });
        meta.audit_result = {
          rewrite_fidelity_risk: rewriteFidelityRisk(task, r.inputText || inputText, r.output),
          points_summary_gap: pointsSummaryGap(r.output),
        };
        await writeResult(task, r.output, meta, null);
        await fs.rm(path.join(STATE_DIR, "inflight.json"), { force: true }).catch(() => {});
        await appendLedger(OUT_DIR, { at: new Date().toISOString(), id: task.id, kind: task.kind,
          model: task.model, source: "local", status: "ok",
          prompt_tokens: meta.prompt_tokens || 0, completion_tokens: meta.eval_tokens || 0,
          time_ms: meta.time_ms || 0, tok_per_s: meta.tok_per_s || null });
        if (breaker) breaker.record(true);
        summary.ok++; m.ok++;
        m.load_ms += meta.load_ms || 0;
        m.total_ms += meta.time_ms;
        m.eval_tokens += meta.eval_tokens || 0;
        console.log("[ok] " + task.id + " " + meta.time_ms + "ms " + (meta.tok_per_s || "?") + " tok/s" +
          (meta.load_ms > 500 ? " load=" + meta.load_ms + "ms" : "") + (meta.truncated ? " [TRUNCATED]" : ""));
      } catch (e) {
        if (breaker) breaker.record(false, { code: e.code, countable: isCountableFailure(e.code) });
        summary.error++; m.error++;
        m.total_ms += Date.now() - t0;
        await fs.rm(path.join(STATE_DIR, "inflight.json"), { force: true }).catch(() => {});
        await writeError(task, e, e.attempts || 1);
        console.log("[fail] " + task.id + " [" + (e.code || "error") + "] " + e.message);
      }
    }
  }

  if (breakers.length) summary.breaker = { open: true, threshold: args.breakerThreshold || 3, models: breakers, deferred: summary.deferred };
  summary.finished = new Date().toISOString();
  summary.interrupted = STOP.stopping;
  summary.lock_lost = STOP.lockLost;
  summary.elapsed_ms = Date.now() - startedAt.getTime();
  summary.switch_count = Math.max(0, switchLog.length - 1);
  summary.model_order = switchLog;
  await atomicWrite(path.join(OUT_DIR, "run-summary.json"), JSON.stringify(summary, null, 2));
  console.log("\n=== summary ===");
  console.log(JSON.stringify({ ok: summary.ok, error: summary.error, skipped: summary.skipped,
    elapsed_s: Math.round(summary.elapsed_ms / 1000), switches: summary.switch_count }, null, 2));
  for (const k of Object.keys(summary.models)) {
    const v = summary.models[k];
    console.log(k + ": ok=" + v.ok + " err=" + v.error + " skip=" + v.skipped +
      " avg=" + (v.ok ? Math.round(v.total_ms / v.ok) + "ms" : "-") +
      " load=" + v.load_ms + "ms");
  }
  if (heldLock) { await heldLock.release(); heldLock = null; }
  if (STOP.lockLost) process.exitCode = 13;
  else if (STOP.stopping && !STOP.drained) process.exitCode = 130;
  else if (summary.breaker) process.exitCode = 11;
  else if (summary.error > 0) process.exitCode = 1;
}

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

function isTrusted(prev, sha) {
  if (!prev || prev.status !== "ok") return false;
  // 0.3.x 的旧结果没有 provenance，按 local 兼容；云端结果必须显式放行。
  if (prev.provenance === "cloud" && !args.trustCloud) return false;
  return args.trustExisting || prev.input_sha1 === sha;
}

async function readJson(p) {
  try { return JSON.parse(await fs.readFile(p, "utf8")); } catch { return null; }
}

async function writeResult(task, output, meta, err) {
  const level = resolveEgressLevel(task, args.egressLevel);
  const finalMeta = Object.assign({}, meta, { egress_level: level.level });
  if (level.downgraded) finalMeta.egress_downgraded = level.reason;
  const res = { id: task.id, kind: task.kind, status: "ok", model: task.model,
    input_sha1: task.__sha || null,
    provenance: "local",
    classification: task.classification || "secret",
    output, meta: finalMeta };
  await atomicWrite(path.join(OUT_DIR, task.id + ".json"), JSON.stringify(res, null, 2));
}

async function writeDeferred(task, snap) {
  const res = { id: task.id, kind: task.kind, status: "deferred", model: task.model,
    input_sha1: task.__sha || null,
    provenance: "local",
    classification: task.classification || "secret",
    error: { code: "breaker_open", message: "熔断打开，该任务未执行", consecutive: snap.consecutive, opened_at: snap.opened_at, last_code: snap.last_code },
    meta: { deferred: true, breaker_trips: snap.trips } };
  await atomicWrite(path.join(OUT_DIR, task.id + ".json"), JSON.stringify(res, null, 2));
}

async function writeError(task, e, attempts) {
  const res = { id: task.id, kind: task.kind, status: "error", model: task.model,
    input_sha1: task.__sha || null,
    provenance: "local",
    classification: task.classification || "secret",
    error: { code: e.code || "error", message: String(e.message || e),
      needed: e.needed ?? null, available: e.available ?? null, timeout_ms: e.timeout_ms ?? null,
      retryable: !!e.retryable, details: e.details ?? null,
      truncated: e.truncated ?? null, eval_tokens: e.eval_tokens ?? null },
    meta: { attempts, semantic_audit: { status: "unchecked", reason: "error" } } };
  await atomicWrite(path.join(OUT_DIR, task.id + ".json"), JSON.stringify(res, null, 2));
  await appendLedger(OUT_DIR, { at: new Date().toISOString(), id: task.id, kind: task.kind,
    model: task.model, source: "local", status: res.status, prompt_tokens: e.prompt_tokens || 0, completion_tokens: e.eval_tokens || 0,
    time_ms: null, tok_per_s: null }).catch(() => {});
}

const isDirect = process.argv[1] && /worker\.mjs$/.test(process.argv[1]);
if (isDirect) main().catch((e) => { console.error("fatal: " + (e && e.stack || e)); process.exit(2); });
export { main };
export function isStopping() { return STOP.stopping; }
