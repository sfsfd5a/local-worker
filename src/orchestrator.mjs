#!/usr/bin/env node
/**
 * orchestrator.mjs - 批处理编排：
 *   预检 -> 超长切块(map) -> 调 worker -> 合并(reduce) -> 校验 -> 报告 -> 抽检
 *
 * 用法: node orchestrator.mjs --tasks tasks-batch.jsonl --out out-batch
 */
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { CHUNK_SAFETY, CONTEXT_SAFETY, estTokens, overheadFor, outputLimitFor, requiredFieldsFor, resolveEgressLevel, validateOutput, validateOutputRelaxed } from "./contracts.mjs";
import { splitText } from "./chunk.mjs";
import { acquire } from "./lock.mjs";
import { auditSemantic, countSemantic } from "./semantic-audit.mjs";
import { crossChunkRisk, difficultyScore, pointsSummaryGap, qualityScore, rewriteFidelityRisk } from "./quality.mjs";
import { decorateAutoFallback } from "./autofallback.mjs";
import { loadPolicy } from "./approvals.mjs";
import { writeReport } from "./ledger.mjs";

const OLLAMA = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const args = parse(process.argv.slice(2));
const ROOT = path.resolve(args.root || ".");
const TASKS = path.resolve(ROOT, args.tasks || "tasks-batch.jsonl");
const OUT = path.resolve(ROOT, args.out || "out-batch");
const WORK = path.join(ROOT, "work");
const CHUNK_OUT = path.join(OUT, "chunks");
const MERGE_OUT = path.join(OUT, "merge");
const OUT_REL = path.relative(ROOT, OUT).split(path.sep).join("/");
let heldLock = null;

function parse(argv) {
  const o = { root: ".", tasks: "tasks-batch.jsonl", out: "out-batch" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") o.root = argv[++i];
    else if (a === "--tasks") o.tasks = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--timeout") o.timeout = Number(argv[++i]);
    else if (a === "--timeout-factor") o.timeoutFactor = Number(argv[++i]);
    else if (a === "--force") o.force = true;
    else if (a === "--trust-existing") o.trustExisting = true;
    else if (a === "--trust-provenance") o.trustCloud = argv[++i] === "cloud";
    else if (a === "--include-path-in-manifest") o.includePath = true;
    else if (a === "--strict-semantic") o.strictSemantic = true;
    else if (a === "--auto-fallback") o.autoFallback = true;
    else if (a === "--auto-budget") o.autoBudget = Number(argv[++i]);
    else if (a === "--auto-max") o.autoMax = Number(argv[++i]);
    else if (a === "--policy") o.policyPath = argv[++i];
    else if (a === "--allow-policy") o.allowPolicy = true;
    else if (a === "--repair") o.repair = argv[++i];
    else if (a === "--relax-summary") o.relaxSummary = Number(argv[++i]);
    else if (a === "--relax-points") o.relaxPoints = Number(argv[++i]);
  }
  return o;
}

const ctxCache = new Map();

async function modelCtx(model) {
  if (ctxCache.has(model)) return ctxCache.get(model);
  const res = await fetch(OLLAMA + "/api/show", { method: "POST", body: JSON.stringify({ model }) });
  if (!res.ok) throw new Error("model not found: " + model);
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
  ctxCache.set(model, info);
  return info;
}

function budgetFor(task, info) {
  const ctx = task.num_ctx || info.ctx;
  const out = task.params?.num_predict || 900;
  return Math.floor(ctx * CONTEXT_SAFETY - info.overhead - out - estTokens(task.system || ""));
}

async function runWorker(tasksRel, outRel, label) {
  // 沙箱禁止 spawn 子进程（EPERM），改为同进程加载 worker 并调用 main()
  const argv = [process.argv[0], "orchestrator.mjs", "--root", ROOT, "--tasks", tasksRel, "--out", outRel];
  if (args.timeout) argv.push("--timeout", String(args.timeout));
  if (args.timeoutFactor) argv.push("--timeout-factor", String(args.timeoutFactor));
  if (args.force) argv.push("--force");
  if (args.trustExisting) argv.push("--trust-existing");
  if (args.trustCloud) argv.push("--trust-provenance", "cloud");
  if (args.repair) argv.push("--repair", String(args.repair));
  if (args.relaxSummary) argv.push("--relax-summary", String(args.relaxSummary));
  if (args.relaxPoints) argv.push("--relax-points", String(args.relaxPoints));
  process.argv = argv;
  const mod = await import("./worker.mjs?phase=" + encodeURIComponent(label + "-" + outRel + "-" + ROOT + "-" + Date.now() + "-" + Math.random()));
  await mod.main();
  const code = process.exitCode || 0;
  process.exitCode = 0;
  return { code, label, stopping: !!(mod.isStopping && mod.isStopping()) };
}

async function readJson(p, dflt) {
  try { return JSON.parse(await fs.readFile(p, "utf8")); } catch { return dflt; }
}

async function writeJson(p, v) {
  const tmp = p + ".tmp-" + process.pid;
  await fs.writeFile(tmp, JSON.stringify(v, null, 2), "utf8");
  await fs.rename(tmp, p);
}

async function main() {
  const t0 = Date.now();
  await fs.mkdir(WORK, { recursive: true });
  await fs.mkdir(OUT, { recursive: true });
  await fs.mkdir(CHUNK_OUT, { recursive: true });
  await fs.mkdir(MERGE_OUT, { recursive: true });
  // 同目录只允许一个 orchestrator：worker 各阶段复用同一把锁，靠 LW_LOCK_HELD 跳过。
  try {
    if (!heldLock) {
      heldLock = await acquire(OUT, { ttlMs: Number(process.env.LW_LOCK_TTL_MS) || undefined });
      const lock = heldLock;
      process.on("exit", () => { try { lock.releaseSync(); } catch { /* 已释放 */ } });
    }
  } catch (e) {
    if (e.code === "lock_held") {
      console.error("[lock] " + OUT + " 正被 pid " + (e.holder && e.holder.pid) + " 使用，退出 10");
      process.exitCode = 10;
      return;
    }
    throw e;
  }
  process.env.LW_LOCK_HELD = "1";
  if (heldLock && heldLock.isDraining && await heldLock.isDraining()) {
    console.error("[drain] run.lock 已标记 drain，不再开始新批次");
    process.exitCode = 13;
    return;
  }
  // 三个阶段共用一份熔断状态：按模型落盘，重启后仍能拒绝已知坏模型。
  process.env.LW_STATE_DIR = path.join(OUT, "state");

  const all = [];
  for (const line of (await fs.readFile(TASKS, "utf8")).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { all.push(JSON.parse(line)); } catch { /* worker 会报坏行 */ }
  }
  console.log("[plan] tasks=" + all.length);

  const normal = [];
  const oversized = [];
  for (const task of all) {
    const text = task.kind === "embed" ? "" : await fs.readFile(path.resolve(ROOT, task.input), "utf8").catch(() => "");
    task._excerpt = (text || "").slice(0, 60).replace(/\s+/g, " ");
    if (task.kind === "embed" || !text) { normal.push(task); continue; }
    let info;
    try {
      info = await modelCtx(task.model);
    } catch {
      // 单条模型缺失不能终止整批；交给 worker 落该条的 model_missing。
      normal.push(task);
      continue;
    }
    const budget = budgetFor(task, info);
    const chunkBudget = Math.floor(budget * CHUNK_SAFETY);
    if (!Number.isFinite(chunkBudget) || chunkBudget < 1) {
      // 预算不足时交给 worker 的 precheck 报 context_overflow，避免 splitText 抛 TypeError。
      normal.push(task);
      continue;
    }
    if (estTokens(text) > budget) oversized.push({ task, text, budget: chunkBudget });
    else normal.push(task);
  }
  console.log("[plan] normal=" + normal.length + " oversized=" + oversized.length);

  const chunkTasks = [];
  const plan = [];
  const chunkMap = new Map();
  let interrupted = false;
  for (const o of oversized) {
    const parts = splitText(o.text, o.budget);
    const ids = [];
    for (let k = 0; k < parts.length; k++) {
      const cid = o.task.id + "-c" + (k + 1);
      const rel = "work/" + cid + ".txt";
      await fs.writeFile(path.resolve(ROOT, rel), parts[k], "utf8");
      ids.push(cid);
      chunkTasks.push(Object.assign({}, o.task, {
        id: cid, input: rel, limits: null,
        system: (o.task.system || "") + " 这是长文的一个片段（第 " + (k + 1) + "/" + parts.length + " 段），只处理本段。",
      }));
    }
    chunkMap.set(o.task.id, ids);
    plan.push({ id: o.task.id, task: o.task, chunks: ids });
    console.log("[chunk] " + o.task.id + " -> " + parts.length + " 段");
  }

  let chunkSummary = null;
  if (chunkTasks.length) {
    await fs.writeFile(path.join(WORK, "chunks.jsonl"), chunkTasks.map((t) => JSON.stringify(t)).join("\n") + "\n", "utf8");
    console.log("[run] chunk tasks=" + chunkTasks.length);
    const r = await runWorker("work/chunks.jsonl", OUT_REL + "/chunks", "chunks");
    chunkSummary = await readJson(path.join(CHUNK_OUT, "run-summary.json"), null);
    if (r.stopping) interrupted = true;
    if (heldLock && await heldLock.isDraining()) interrupted = true;
    console.log("[run] chunk worker exit=" + r.code);
  }

  const mergeTasks = [];
  const merges = [];
  for (const p of plan) {
    const outs = [];
    let failed = null;
    for (const cid of p.chunks) {
      const r = await readJson(path.join(CHUNK_OUT, cid + ".json"), null);
      if (!r || r.status !== "ok") { failed = (r && r.error) || { code: "chunk_missing" }; break; }
      outs.push(r.output);
    }
    if (failed) { merges.push({ id: p.id, error: failed }); continue; }
    if (p.task.format === "json" || p.task.schema) {
      const text = "以下是对同一份长文分 " + outs.length + " 段得到的结构化结果，请合并去重，输出同一结构。\n\n" +
        outs.map((o, i) => "片段 " + (i + 1) + "：" + JSON.stringify(o)).join("\n");
      const rel = "work/" + p.id + ".merge.txt";
      await fs.writeFile(path.resolve(ROOT, rel), text, "utf8");
      const mid = p.id + "-m";
      const schema = p.task.schema ? JSON.parse(JSON.stringify(p.task.schema)) : undefined;
      if (schema && schema.properties && schema.properties.points) {
        schema.properties.points.minItems = 2;
        schema.properties.points.maxItems = 5;
        if (schema.properties.points.items) schema.properties.points.items.maxLength = 80;
      }
      mergeTasks.push(Object.assign({}, p.task, { id: mid, input: rel,
        schema,
        system: "把多段结果合并为一份，去重、保持原 JSON 结构。" +
          " points 必须是 2–5 个独立字符串，每项只写一个要点、不超过 80 字；不得用字面量 ','、换行或嵌套 JSON 把多条拼进一项。" +
          ((outputLimitFor(p.task) || {}).summary ? " summary 字段必须不超过 " + outputLimitFor(p.task).summary + " 个字符。" : ""),
        params: Object.assign({}, p.task.params, { num_predict: 1536 }) }));
      merges.push({ id: p.id, mergeId: mid, kind: "json" });
    } else if (p.task.kind === "rewrite") {
      // 长 rewrite 不能把各块直接拼起来再套 150 字上限，必须让模型合并压缩。
      const text = outs.map((o) => o.text || "").join("\n\n");
      const rel = "work/" + p.id + ".merge.txt";
      await fs.writeFile(path.resolve(ROOT, rel), text, "utf8");
      const mid = p.id + "-m";
      const limit = (outputLimitFor(p.task) || {}).text || 150;
      mergeTasks.push(Object.assign({}, p.task, {
        id: mid, input: rel,
        limits: p.task.limits === undefined ? { text: limit } : p.task.limits,
        system: "把下面多段改写稿合并成一篇，保留事实和限定词；只输出正文。" +
          " 合并后必须不超过 " + limit + " 个字符，不要解释。",
        params: Object.assign({}, p.task.params, { num_predict: 900 }),
      }));
      merges.push({ id: p.id, mergeId: mid, kind: "text-model" });
    } else {
      merges.push({ id: p.id, kind: "text", text: outs.map((o) => o.text || "").join("\n\n"), chunks: outs.length });
    }
  }
  if (!interrupted && mergeTasks.length) {
    await fs.writeFile(path.join(WORK, "merge.jsonl"), mergeTasks.map((t) => JSON.stringify(t)).join("\n") + "\n", "utf8");
    console.log("[run] merge tasks=" + mergeTasks.length);
    const r = await runWorker("work/merge.jsonl", OUT_REL + "/merge", "merge");
    if (r.stopping) interrupted = true;
    if (heldLock && await heldLock.isDraining()) interrupted = true;
    console.log("[run] merge worker exit=" + r.code);
  }

  let normalSummary = null;
  if (!interrupted && normal.length) {
    await fs.writeFile(path.join(WORK, "normal.jsonl"), normal.map((t) => JSON.stringify(t)).join("\n") + "\n", "utf8");
    console.log("[run] normal tasks=" + normal.length);
    const r = await runWorker("work/normal.jsonl", OUT_REL, "normal");
    normalSummary = await readJson(path.join(OUT, "run-summary.json"), null);
    if (r.stopping) interrupted = true;
    if (heldLock && await heldLock.isDraining()) interrupted = true;
    console.log("[run] normal worker exit=" + r.code);
  }

  const rows = [];
  for (const task of all) {
    let rec = await readJson(path.join(OUT, task.id + ".json"), null);
    if (!rec) {
      const m = merges.find((x) => x.id === task.id);
      if (m && m.error) rec = { id: task.id, status: "error", error: m.error, meta: { chunked: true } };
      else if (m && m.kind === "text") rec = { id: task.id, status: "ok", model: task.model, output: { text: m.text }, meta: { chunked: true, chunks: m.chunks } };
      else if (m && m.mergeId) {
        const mr = await readJson(path.join(MERGE_OUT, m.mergeId + ".json"), null);
        rec = (mr && mr.status === "ok")
          ? { id: task.id, status: "ok", model: task.model, output: mr.output,
              meta: Object.assign({ chunked: true, merged: true },
                mr.meta && mr.meta.qualifier_risk ? { qualifier_risk: mr.meta.qualifier_risk } : {},
                mr.meta && mr.meta.egress_level ? { egress_level: mr.meta.egress_level } : {}) }
          : { id: task.id, status: "error", error: (mr && mr.error) || { code: "merge_missing" }, meta: { chunked: true } };
      }
      if (rec) await writeJson(path.join(OUT, task.id + ".json"), rec);
    }
    if (!rec) rec = { id: task.id, status: "error", error: { code: "missing" } };
    if (rec.status === "ok") {
      const before = rec.status;
      rec = verify(task, rec);
      // 校验失败要落盘，否则 --trust-existing 和 fallback reconcile 会继续把它当 ok。
      if (before === "ok" && rec.status !== "ok") await writeJson(path.join(OUT, task.id + ".json"), rec);
      if (rec.status === "ok") {
        const beforeQuality = rec.status;
        rec = await enrichRec(task, rec, chunkMap);
        if (beforeQuality === "ok" && rec.status !== "ok") await writeJson(path.join(OUT, task.id + ".json"), rec);
      }
    }
    rows.push({ task, rec });
  }

  let fallback = [];
  for (const r of rows) {
    if (r.rec.status === "ok") continue;
    const entry = {
      id: r.task.id, kind: r.task.kind, model: r.task.model,
      ...(args.includePath ? { input: r.task.input } : {}),
      input_sha1: r.rec.input_sha1 || r.task.__sha || null,
      classification: r.task.classification || "untagged",
      cloud_allowed: r.task.cloud_allowed === true,
      reason: (r.rec.error && r.rec.error.code) || "error",
      timeout_ms: (r.rec.error && r.rec.error.timeout_ms) || null,
    };
    if (r.rec.status === "deferred") {
      entry.stage = "none";
      entry.bytes = 0;
      entry.executed = false;
      fallback.push(entry);
      continue;
    }
    const mergeRel = "work/" + r.task.id + ".merge.txt";
    const mergeBuf = r.rec.meta && r.rec.meta.chunked
      ? await fs.readFile(path.resolve(ROOT, mergeRel)).catch(() => null)
      : null;
    if (mergeBuf) {
      entry.stage = "merge";
      entry.merge_input_path = mergeRel;
      entry.merge_input_sha1 = crypto.createHash("sha1").update(mergeBuf).digest("hex");
      entry.bytes = mergeBuf.length;
    } else {
      entry.stage = "task";
      entry.executed = true;
      const buf = await fs.readFile(path.resolve(ROOT, r.task.input)).catch(() => null);
      entry.bytes = buf ? buf.length : null;
    }
    fallback.push(entry);
  }
  let activePolicy = null;
  if (fallback.length && args.autoFallback) {
    activePolicy = await loadPolicy({ root: ROOT, policyPath: args.policyPath, allowPolicy: args.allowPolicy });
    const tasksById = {};
    for (const t of all) tasksById[t.id] = t;
    fallback = await decorateAutoFallback(fallback, {
      root: ROOT, tasksById, policy: activePolicy,
      budgetTokens: args.autoBudget || 0, maxTasks: args.autoMax || 0,
    });
  } else {
    fallback = fallback.map((e) => ({ ...e, auto: false, auto_reason: "disabled" }));
  }
  if (fallback.length) {
    await fs.writeFile(path.join(OUT, "fallback.jsonl"), fallback.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    console.log("[fallback] " + fallback.length + " 条转入云端补位队列: " + fallback.map((x) => x.id + "(" + x.reason + ")").join(", "));
  } else {
    // 重跑到同一 out 目录时，别让上一轮的补位队列冒充本轮结果。
    await fs.rm(path.join(OUT, "fallback.jsonl"), { force: true });
  }

  const stats = summarize(rows);
  const step = Math.max(1, Math.floor(rows.length / 12));
  const spot = rows.filter((r) => r.rec.status === "ok").filter((_, i) => i % step === 0).slice(0, 12);
  const fallbackReport = fallback.map((f) => {
    const row = rows.find((r) => r.task.id === f.id);
    return { ...f, input: row ? row.task.input : null };
  });
  let cloudBlocked = 0, pendingApproval = 0;
  const approvalsDir = path.resolve(ROOT, "approvals");
  for (const f of fallback) {
    if (!f.cloud_allowed) { cloudBlocked++; continue; }
    if (f.classification === "secret" || f.classification === "untagged") {
      const hasApproval = await fs.access(path.join(approvalsDir, f.id + ".json")).then(() => true).catch(() => false);
      if (!hasApproval) pendingApproval++;
    }
  }
  const semCounts = countSemantic(rows.map((r) => r.rec.meta && r.rec.meta.semantic_audit).filter(Boolean));
  const qualityRows = rows.filter((r) => r.rec.meta && r.rec.meta.quality);
  const avgQuality = qualityRows.length
    ? Math.round(qualityRows.reduce((s, r) => s + r.rec.meta.quality.score, 0) / qualityRows.length * 100) / 100
    : null;
  const qualityFailed = rows.filter((r) => r.rec.error && r.rec.error.code === "quality_below_min").length;
  const autoCount = fallback.filter((f) => f.auto).length;
  let ledgerSummary = null;
  try { ledgerSummary = (await writeReport(OUT, { pricing: (activePolicy && activePolicy.pricing) || {}, extraDirs: [path.join(OUT, "chunks")] })).summary; } catch { /* 账本失败不影响报告 */ }
  let report = renderReport(stats, rows, spot, normalSummary, chunkSummary, merges, Date.now() - t0, fallback, fallbackReport)
    + "\n云端门禁: 阻断 " + cloudBlocked + " 条（未 cloud_allowed），待审批 " + pendingApproval + " 条\n";
  report += "\n## 语义与成本\n";
  report += "\n- 语义三态: pass " + semCounts.pass + " / fail " + semCounts.fail + " / unchecked " + semCounts.unchecked + "（unchecked 不等于通过）\n";
  report += "- 质量分: 平均 " + (avgQuality === null ? "n/a" : avgQuality) + "，min_quality 拦截 " + qualityFailed + " 条\n";
  report += "- 自动补位: auto " + autoCount + " 条（默认关；需 policy + 审批 + 预算）\n";
  if (ledgerSummary) report += "- token 账本: 本地 " + (ledgerSummary.local.prompt_tokens + ledgerSummary.local.completion_tokens) +
    " / 补位 " + (ledgerSummary.cloud.prompt_tokens + ledgerSummary.cloud.completion_tokens) +
    " / 全云端 " + ledgerSummary.all_cloud.tokens + "\n";
  if (interrupted) report += "- **本轮被信号中断，报告只覆盖已完成部分。**\n";
  await fs.writeFile(path.join(OUT, "report.md"), report, "utf8");
  await writeJson(path.join(OUT, "report.json"), {
    schema_name: "local-worker/report",
    schema_version: 1,
    cloud_blocked_count: cloudBlocked,
    pending_approval_count: pendingApproval,
    stats,
    semantic_counts: semCounts,
    quality_failed_count: qualityFailed,
    auto_fallback_count: autoCount,
    interrupted,
    rows: rows.map((r) => ({ id: r.task.id, kind: r.task.kind, model: r.task.model,
      status: r.rec.status, code: (r.rec.error && r.rec.error.code) || null,
      tok_per_s: (r.rec.meta && r.rec.meta.tok_per_s) || null,
      classification: r.task.classification || "untagged",
      provenance: r.rec.provenance || "local",
      egress_level: (r.rec.meta && r.rec.meta.egress_level) || resolveEgressLevel(r.task).level,
      qualifier_risk: r.rec.meta && r.rec.meta.qualifier_risk ? r.rec.meta.qualifier_risk.risk : null,
      semantic_audit: r.rec.meta && r.rec.meta.semantic_audit ? r.rec.meta.semantic_audit.status : null,
      quality: r.rec.meta && r.rec.meta.quality ? r.rec.meta.quality.score : null,
      difficulty: r.rec.meta && r.rec.meta.quality ? r.rec.meta.quality.difficulty : null,
      rewrite_fidelity_risk: r.rec.meta && r.rec.meta.audit_result && r.rec.meta.audit_result.rewrite_fidelity_risk ? r.rec.meta.audit_result.rewrite_fidelity_risk.risk : null,
      points_summary_gap: r.rec.meta && r.rec.meta.audit_result && r.rec.meta.audit_result.points_summary_gap ? r.rec.meta.audit_result.points_summary_gap.risk : null,
      cross_chunk_risk: r.rec.meta && r.rec.meta.audit_result && r.rec.meta.audit_result.cross_chunk_risk ? r.rec.meta.audit_result.cross_chunk_risk.risk : null })),
  });
  console.log(report.split("\n").slice(0, 26).join("\n"));
  // 最终退出码以落盘后的 rows 为准，不能用中间 worker 的 exitCode。
  // 熔断优先：任一阶段 open 即 exit 11，避免把 "停手" 报成普通失败。
  const mergeSummary = await readJson(path.join(MERGE_OUT, "run-summary.json"), null);
  const breakerOpened = [chunkSummary, normalSummary, mergeSummary].some((s) => s && s.breaker && s.breaker.open);
  const lockLost = !!(heldLock && heldLock.isOwner && !(await heldLock.isOwner()));
  if (heldLock) { await heldLock.release(); heldLock = null; }
  if (lockLost) process.exitCode = 13;
  else if (interrupted) process.exitCode = 130;
  else if (breakerOpened) process.exitCode = 11;
  else if (args.strictSemantic && semCounts.fail > 0) process.exitCode = 1;
  else if (batchExitCode(stats)) process.exitCode = 1;
}

async function enrichRec(task, rec, chunkMap) {
  const m = Object.assign({}, rec.meta || {});
  const semantic = auditSemantic(task, rec);
  m.semantic_audit = semantic;
  let inputText = "";
  try { inputText = await fs.readFile(path.resolve(ROOT, task.input), "utf8"); } catch { /* 缺失交给 verify */ }
  const risks = {
    rewrite_fidelity_risk: rewriteFidelityRisk(task, inputText, rec.output),
    points_summary_gap: pointsSummaryGap(rec.output),
    cross_chunk_risk: null,
  };
  const ids = chunkMap.get(task.id);
  if (ids && ids.length) {
    const outs = [];
    for (const cid of ids) {
      const cr = await readJson(path.join(CHUNK_OUT, cid + ".json"), null);
      if (cr && cr.status === "ok") outs.push(cr.output);
    }
    if (outs.length) risks.cross_chunk_risk = crossChunkRisk(outs, rec.output);
  }
  m.audit_result = risks;
  const score = qualityScore({ semantic, auditResult: risks, truncated: !!(rec.meta && rec.meta.truncated) });
  m.quality = { score, difficulty: difficultyScore(task, inputText.length, ids ? ids.length : 1) };
  const min = Number(task.min_quality);
  m.min_quality = Number.isFinite(min) ? min : null;
  if (Number.isFinite(min) && score < min) {
    rec.status = "error";
    rec.error = { code: "quality_below_min", message: "质量分 " + score + " 低于 min_quality " + min, score, min };
    m.verified = false;
  }
  rec.meta = m;
  return rec;
}

function batchExitCode(stats) {
  return stats && stats.error > 0 ? 1 : 0;
}

function verify(task, rec) {
  const m = Object.assign({}, rec.meta || {});
  // worker 已按放宽契约接受的结果，复核必须用同一套上限，否则会被二次判死。
  const relaxed = m.repair === "relax";
  const relaxedOpts = relaxed && m.repair_detail
    ? { summary: m.repair_detail.summary, points: m.repair_detail.points }
    : undefined;
  const checkOutput = (taskDef, output) => relaxed
    ? validateOutputRelaxed(taskDef, output, relaxedOpts || {})
    : validateOutput(taskDef, output);
  if (task.kind === "embed") {
    const v = rec.output && rec.output.vector;
    const expected = Number(task.dim || task.params?.dim || 0);
    m.verified = Array.isArray(v) && v.length > 0 &&
      (!Number.isFinite(expected) || expected <= 0 || v.length === expected);
    m.dim = Array.isArray(v) ? v.length : null;
    if (!m.verified) { rec.status = "error"; rec.error = { code: "bad_embedding" }; }
    rec.meta = m;
    return rec;
  }
  if (task.format === "json" || task.schema) {
    const o = rec.output || {};
    const miss = requiredFieldsFor(task).filter((k) => !(k in o));
    m.verified = miss.length === 0;
    if (miss.length) {
      rec.status = "error"; rec.error = { code: "schema_invalid", message: "missing " + miss.join(",") };
    } else {
      const check = checkOutput(task, o);
      if (!check.ok) {
        rec.status = "error";
        rec.error = { code: "output_invalid", message: check.errors.map((x) => x.message).join("；"), details: check.errors };
        m.verified = false;
      }
    }
    rec.meta = m;
    return rec;
  }
  const t = (rec.output && rec.output.text) || "";
  const check = checkOutput(task, { text: t });
  m.verified = t.length > 10 && check.ok;
  if (!m.verified) {
    rec.status = "error";
    rec.error = t.length <= 10
      ? { code: "empty_output" }
      : { code: "output_invalid", message: check.errors.map((x) => x.message).join("；"), details: check.errors };
  }
  rec.meta = m;
  return rec;
}

function summarize(rows) {
  const byKind = {};
  const errors = {};
  let ok = 0, err = 0, deferred = 0, tok = 0, genMs = 0, qualifierRisk = 0, repaired = 0;
  for (const { task, rec } of rows) {
    byKind[task.kind] = byKind[task.kind] || { ok: 0, error: 0 };
    if (rec.status === "ok") {
      ok++; byKind[task.kind].ok++;
      tok += (rec.meta && rec.meta.eval_tokens) || 0;
      genMs += (rec.meta && rec.meta.eval_ms) || 0;
      if (rec.meta && rec.meta.qualifier_risk && rec.meta.qualifier_risk.risk) qualifierRisk++;
      if (rec.meta && rec.meta.repair) repaired++;
    } else if (rec.status === "deferred") {
      deferred++;
      byKind[task.kind].deferred = (byKind[task.kind].deferred || 0) + 1;
    } else {
      err++; byKind[task.kind].error++;
      const c = (rec.error && rec.error.code) || "error";
      errors[c] = (errors[c] || 0) + 1;
    }
  }
  return { total: rows.length, ok, error: err, deferred, byKind, errors, eval_tokens: tok,
    qualifier_risk: qualifierRisk,
    repaired,
    repair_policy: args.repair || "reformat",
    avg_tok_per_s: genMs ? Number((tok / (genMs / 1000)).toFixed(1)) : null };
}

function renderReport(stats, rows, spot, normal, chunks, merges, elapsedMs, fallback, fallbackReport) {
  const L = [];
  L.push("# 批量压测报告");
  L.push("");
  L.push("生成于 " + new Date().toISOString() + "，总耗时 " + Math.round(elapsedMs / 1000) + " 秒。");
  L.push("");
  L.push("## 总览");
  L.push("");
  L.push("| 项 | 值 |");
  L.push("|---|---|");
  L.push("| 任务数 | " + stats.total + " |");
  L.push("| 成功 | " + stats.ok + " |");
  L.push("| 失败 | " + stats.error + " |");
  L.push("| 未执行（熔断） | " + stats.deferred + " |");
  L.push("| 成功率 | " + (stats.total ? ((stats.ok / stats.total) * 100).toFixed(2) : "0") + "% |");
  L.push("| 平均生成速度 | " + (stats.avg_tok_per_s || "?") + " tok/s |");
  L.push("| 切块长文 | " + merges.length + " |");
  L.push("| 限定词风险标记 | " + stats.qualifier_risk + " 条 |");
  L.push("| 契约修复接受 | " + (stats.repaired || 0) + " 条（策略 " + (stats.repair_policy || "reformat") + "） |");
  L.push("");
  L.push("## 分类");
  L.push("");
  L.push("| kind | ok | error |");
  L.push("|---|---|---|");
  for (const k of Object.keys(stats.byKind)) L.push("| " + k + " | " + stats.byKind[k].ok + " | " + stats.byKind[k].error + " |");
  L.push("");
  if (Object.keys(stats.errors).length) {
    L.push("## 错误码");
    L.push("");
    for (const c of Object.keys(stats.errors)) L.push("- " + c + ": " + stats.errors[c]);
    L.push("");
  }
  L.push("云端补位队列: " + (fallback ? fallback.length : 0) + " 条" + (fallback && fallback.length ? "（见 fallback.jsonl）" : ""));
  L.push("");
  if (fallbackReport && fallbackReport.length) {
    L.push("| id | kind | 分类 | 原因 | 输入 |");
    L.push("|---|---|---|---|---|");
    for (const f of fallbackReport) {
      L.push("| " + f.id + " | " + f.kind + " | " + (f.classification || "untagged") + " | " + f.reason + " | " + (f.input || "?") + " |");
    }
    L.push("");
    L.push("补位前先看上面这张表；导入结果用: node src/fallback.mjs --show <id> / --import <id> <文件>");
    L.push("");
  }
  if (normal) L.push("正常批: ok=" + normal.ok + " error=" + normal.error + " skipped=" + normal.skipped + " switches=" + normal.switch_count + " elapsed=" + Math.round(normal.elapsed_ms / 1000) + "s");
  if (chunks) L.push("切块批: ok=" + chunks.ok + " error=" + chunks.error + " switches=" + chunks.switch_count);
  L.push("");
  L.push("## 抽检样本（" + spot.length + " 条）");
  L.push("");
  for (const { task, rec } of spot) {
    L.push("### " + task.id + " (" + task.kind + ")");
    L.push("");
    L.push("- 输入摘要: " + (task._excerpt || "略"));
    L.push("- 输出: " + JSON.stringify(rec.output || {}).slice(0, 220));
    L.push("");
  }
  L.push("## 说明");
  L.push("");
  L.push("- 失败判定：schema 缺字段、输出超过长度上限、embedding 维度不符、文本过短、worker 错误码。");
  L.push("- 抽检只证明能出东西，不证明语义正确；语义需人工看样本。");
  L.push("- 超长任务先切块再 map-reduce，块级结果合并后写回原 id。");
  return L.join("\n");
}

const isDirect = process.argv[1] && /orchestrator\.mjs$/.test(process.argv[1]);
if (isDirect) main().catch((e) => { console.error("fatal", e); process.exit(2); });
export { main, batchExitCode, verify, summarize };
