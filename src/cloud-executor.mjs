#!/usr/bin/env node
// cloud-executor.mjs - B1 执行器：读补位清单 -> 过 policy/审批/预算 -> 调云 -> 校验 -> 写回 -> 审计。
// 先单次，不调度。默认 dry-run；真实调用必须同时具备 cloud_allowed、审批或 policy、非 L0/L1 的 egress。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { assertCloudAllowed, estTokens, requiredFieldsFor, resolveEgressLevel, validateOutput, withQualifierRule } from "./contracts.mjs";
import { appendAudit } from "./audit.mjs";
import { appendLedger, costOf } from "./ledger.mjs";
import { loadPolicy, resolveApproval, readJson } from "./approvals.mjs";

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function leakScan(text) {
  const patterns = [
    ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ["api_key", /\bsk-[A-Za-z0-9_-]{20,}\b/],
    ["id_card", /\b\d{17}[\dXx]\b/],
  ];
  const hits = [];
  for (const [code, rx] of patterns) if (rx.test(String(text ?? ""))) hits.push(code);
  return { hit: hits.length > 0, codes: hits };
}

export function buildPayload(task, entry, text, draft, level) {
  const base = withQualifierRule(task, task.system || "");
  const jsonHint = task.format === "json" || task.schema ? "\n只输出 JSON，不要解释。" : "";
  if (level === "L2") {
    return { system: base + jsonHint, user: "以下是本地草稿。请保留事实、数字和限定词，修正明显问题后输出最终结果：\n\n" + draft };
  }
  if (entry && entry.stage === "merge") {
    return { system: base + "\n把多段结果合并为一份，去重，保持原结构。" + jsonHint, user: text };
  }
  return { system: base + jsonHint, user: task.retryText || text };
}

export function parseContent(content, task) {
  const raw = String(content ?? "").trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "").trim();
  if (task.format === "json" || task.schema) return JSON.parse(raw);
  return { text: raw };
}

async function atomicWrite(file, data) {
  const tmp = file + ".tmp-" + process.pid;
  await fs.writeFile(tmp, data, "utf8");
  await fs.rename(tmp, file);
}

function parse(argv) {
  const o = { root: ".", tasks: "tasks-batch.jsonl", out: "out-batch", limit: 0, dryRun: true, egressLevel: null, budgetTokens: 0, timeoutMs: 120000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") o.root = argv[++i];
    else if (a === "--tasks") o.tasks = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--limit") o.limit = Number(argv[++i]);
    else if (a === "--execute") o.dryRun = false;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--policy") o.policyPath = argv[++i];
    else if (a === "--allow-policy") o.allowPolicy = true;
    else if (a === "--egress-level") o.egressLevel = argv[++i];
    else if (a === "--budget-tokens") o.budgetTokens = Number(argv[++i]);
    else if (a === "--timeout") o.timeoutMs = Number(argv[++i]);
    else if (a === "--base-url") o.baseUrl = argv[++i];
    else if (a === "--model") o.model = argv[++i];
    else if (a === "-h" || a === "--help") o.help = true;
  }
  return o;
}

function usage() {
  console.log("用法: node src/cloud-executor.mjs [--root .] [--tasks ...] [--out ...] [--limit N] [--dry-run|--execute]");
  console.log("  --policy <file> --allow-policy   同时显式打开 policy；默认不读");
  console.log("  --egress-level L2|L3             出境档；L0/L1 不发正文，直接阻断");
  console.log("  env: LW_CLOUD_BASE_URL / LW_CLOUD_API_KEY / LW_CLOUD_MODEL");
}

export async function runExecutor(opts = {}) {
  const root = path.resolve(opts.root || ".");
  const outDir = path.resolve(root, opts.out || "out-batch");
  const tasksPath = path.resolve(root, opts.tasks || "tasks-batch.jsonl");
  const baseUrl = String(opts.baseUrl || process.env.LW_CLOUD_BASE_URL || "").replace(/\/+$/, "");
  const apiKey = opts.apiKey ?? process.env.LW_CLOUD_API_KEY ?? "";
  const model = opts.model || process.env.LW_CLOUD_MODEL || "";
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const now = opts.now || Date.now;
  const dryRun = opts.dryRun !== false;
  const limit = Number(opts.limit) || 0;
  const policy = opts.policy || await loadPolicy({ root, policyPath: opts.policyPath, allowPolicy: opts.allowPolicy });

  const approvalsDir = path.resolve(root, "approvals");
  const tasksById = {};
  for (const line of (await fs.readFile(tasksPath, "utf8").catch(() => "")).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const t = JSON.parse(line); tasksById[t.id] = t; } catch { /* 坏行跳过 */ }
  }

  let queue = [];
  try {
    const txt = await fs.readFile(path.join(outDir, "fallback.jsonl"), "utf8");
    for (const line of txt.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { queue.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
    }
  } catch { /* 无队列 */ }
  if (limit) queue = queue.slice(0, limit);

  const result = { dryRun, planned: [], ok: 0, skipped: 0, blocked: 0, error: 0, details: [] };
  let used = 0;
  const resolved = [];
  const pricing = (policy && policy.pricing) || opts.pricing || {};

  for (const entry of queue) {
    const task = tasksById[entry.id];
    if (!task) { result.blocked++; result.details.push({ id: entry.id, code: "task_missing" }); continue; }
    if (entry.executed === false) { result.blocked++; result.details.push({ id: entry.id, code: "not_executed" }); continue; }
    const existing = await readJson(path.join(outDir, task.id + ".json"), null);
    if (existing && existing.status === "ok") {
      resolved.push(entry); result.skipped++; result.details.push({ id: task.id, code: "already_ok" }); continue;
    }

    let text = "";
    try {
      const src = entry.stage === "merge" && entry.merge_input_path ? entry.merge_input_path : task.input;
      text = await fs.readFile(path.resolve(root, src), "utf8");
    } catch {
      result.blocked++; result.details.push({ id: task.id, code: "input_missing" }); continue;
    }
    const sha = sha1(await fs.readFile(path.resolve(root, task.input), "utf8").catch(() => ""));
    const approval = await resolveApproval(approvalsDir, task);
    const gate = assertCloudAllowed(task, approval, sha, policy, { bytes: Buffer.byteLength(text, "utf8") });
    if (!gate.ok) { result.blocked++; result.details.push({ id: task.id, code: gate.code }); continue; }

    const level = resolveEgressLevel(task, opts.egressLevel || null);
    if (level.level === "L0" || level.level === "L1") {
      result.blocked++; result.details.push({ id: task.id, code: "egress_insufficient", level: level.level }); continue;
    }
    const scan = leakScan(text);
    if (scan.hit) { result.blocked++; result.details.push({ id: task.id, code: "leak_scan_hit", patterns: scan.codes }); continue; }

    let draft = null;
    if (level.level === "L2") {
      draft = (existing && existing.output && (existing.output.text || existing.output.summary)) || null;
      if (!draft) { result.blocked++; result.details.push({ id: task.id, code: "local_draft_missing" }); continue; }
      draft = typeof draft === "string" ? draft : JSON.stringify(draft);
    }

    const payload = buildPayload(task, entry, text, draft, level.level);
    const budgetForTask = Number(task.params?.num_predict || 900);
    const est = estTokens(payload.system || "") + estTokens(payload.user) + budgetForTask;
    const cap = Number(opts.budgetTokens || 0);
    if (cap && used + est > cap) { result.blocked++; result.details.push({ id: task.id, code: "budget_exceeded" }); continue; }
    used += est;

    const plan = { id: task.id, stage: entry.stage || "task", egress: level.level, gate: gate.via, est_tokens: est };
    if (dryRun) { result.planned.push(plan); continue; }
    if (!baseUrl || !model) { result.error++; result.details.push({ id: task.id, code: "cloud_config_missing" }); continue; }

    let httpRes, body;
    try {
      httpRes = await fetchImpl(baseUrl + "/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: "Bearer " + apiKey } : {}) },
        body: JSON.stringify({
          model,
          temperature: task.params?.temperature ?? 0,
          messages: [
            ...(payload.system ? [{ role: "system", content: payload.system }] : []),
            { role: "user", content: payload.user },
          ],
        }),
        signal: AbortSignal.timeout(Number(opts.timeoutMs) || 120000),
      });
      body = await httpRes.json().catch(() => null);
    } catch (e) {
      result.error++; result.details.push({ id: task.id, code: "network", message: e.message }); continue;
    }
    if (!httpRes.ok) { result.error++; result.details.push({ id: task.id, code: "http_" + httpRes.status }); continue; }
    const content = body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
    if (!content) { result.error++; result.details.push({ id: task.id, code: "empty_content" }); continue; }

    let output;
    try { output = parseContent(content, task); }
    catch { result.error++; result.details.push({ id: task.id, code: "schema_invalid" }); continue; }
    const missing = requiredFieldsFor(task).filter((k) => !(k in (output || {})));
    const check = validateOutput(task, output);
    if (missing.length || !check.ok) {
      result.error++;
      result.details.push({ id: task.id, code: "output_invalid", missing, errors: check.errors.map((x) => x.code) });
      continue;
    }

    const usage = (body && body.usage) || {};
    const promptTokens = Number(usage.prompt_tokens || 0);
    const completionTokens = Number(usage.completion_tokens || 0);
    const meta = {
      source: "cloud-executor",
      cloud_model: model,
      egress_level: level.level,
      imported_at: new Date(now()).toISOString(),
      approval: approval ? approval.approved_at : null,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
    };
    if (level.level === "L2" && existing) meta.local_draft_sha1 = sha1(JSON.stringify(existing));
    if (level.level === "L3" && !meta.local_draft_sha1) meta.egress_source = "original";

    const rec = {
      id: task.id, kind: task.kind, status: "ok", model,
      input_sha1: sha,
      provenance: "cloud",
      classification: task.classification || "secret",
      output,
      meta,
    };
    await atomicWrite(path.join(outDir, task.id + ".json"), JSON.stringify(rec, null, 2));
    resolved.push(entry);
    await fs.appendFile(path.join(outDir, "fallback-resolved.jsonl"),
      JSON.stringify({ id: task.id, reason: "cloud-executor", resolved_at: meta.imported_at }) + "\n", "utf8");
    await appendAudit(approvalsDir, { at: meta.imported_at, action: "cloud_executed", id: task.id, sha1: sha, classification: rec.classification, egress_level: level.level });
    await appendLedger(outDir, {
      at: meta.imported_at, id: task.id, kind: task.kind, model, source: "cloud",
      status: "ok", prompt_tokens: promptTokens, completion_tokens: completionTokens,
      cost: costOf(promptTokens, completionTokens, pricing), cloud_model: model,
    });
    result.ok++; result.details.push({ id: task.id, code: "ok", egress: level.level });
    if (opts.intervalMs) await sleep(opts.intervalMs);
  }

  if (resolved.length) {
    const keep = queue.filter((e) => !resolved.some((r) => r.id === e.id));
    await atomicWrite(path.join(outDir, "fallback.jsonl"), keep.map((x) => JSON.stringify(x)).join("\n") + (keep.length ? "\n" : ""));
  }
  return result;
}

async function main() {
  const args = parse(process.argv.slice(2));
  if (args.help) { usage(); return; }
  const result = await runExecutor(args);
  if (result.dryRun) {
    console.log("[executor] dry-run: " + result.planned.length + " 条可执行，阻断 " + result.blocked + " 条");
    for (const p of result.planned) console.log("  [plan] " + p.id + " stage=" + p.stage + " egress=" + p.egress + " via=" + p.gate + " est=" + p.est_tokens);
  } else {
    console.log("[executor] ok=" + result.ok + " skipped=" + result.skipped + " blocked=" + result.blocked + " error=" + result.error);
  }
  for (const d of result.details) console.log("  [" + d.code + "] " + d.id + (d.level ? " level=" + d.level : ""));
  if (result.error > 0) process.exitCode = 1;
  else if (result.blocked > 0 && !result.ok && !result.planned.length) process.exitCode = 2;
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) main().catch((e) => { console.error("[executor] " + e.message); process.exit(1); });
