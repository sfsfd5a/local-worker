#!/usr/bin/env node
/**
 * 云端补位示例（OpenAI 兼容接口）。
 *
 * 读 out/fallback.jsonl 里每一条失败任务，按任务原来的 system / schema 交给云端模型，
 * 结果写回 out/<id>.json（provenance: "cloud"），最后用 worker --trust-provenance=cloud 收口。
 *
 * 用法:
 *   CLOUD_BASE_URL=https://api.example.com/v1 \
 *   CLOUD_API_KEY=sk-... \
 *   CLOUD_MODEL=your-model \
 *   node scripts/cloud-fallback.example.mjs --tasks tasks-batch.jsonl --out out-batch
 *
 * 注意：本脚本不修改 fallback.jsonl。收口（把已解决的条目移出队列）由
 *   node src/worker.mjs --tasks ... --out ... --trust-provenance=cloud
 * 完成，这样“谁解决了哪条”只在一处记账。
 */
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { validateOutput, requiredFieldsFor, assertCloudAllowed } from "../src/contracts.mjs";
import { appendAudit } from "../src/audit.mjs";

const args = parse(process.argv.slice(2));
const ROOT = path.resolve(args.root || ".");
const TASKS = path.resolve(ROOT, args.tasks || "tasks-batch.jsonl");
const OUT = path.resolve(ROOT, args.out || "out-batch");
const POLICY = await readJson(path.join(ROOT, "approvals", "policy.json"), null);

const BASE = (process.env.CLOUD_BASE_URL || "").replace(/\/+$/, "");
const KEY = process.env.CLOUD_API_KEY || "";
const MODEL = process.env.CLOUD_MODEL || "";

function parse(argv) {
  const o = { root: ".", tasks: "tasks-batch.jsonl", out: "out-batch", ids: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") o.root = argv[++i];
    else if (a === "--tasks") o.tasks = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--ids") o.ids = String(argv[++i]).split(",").filter(Boolean);
  }
  return o;
}

const sha1 = (s) => crypto.createHash("sha1").update(s, "utf8").digest("hex");

async function readJson(p, fallback) {
  try { return JSON.parse(await fs.readFile(p, "utf8")); } catch { return fallback; }
}

async function readJsonLines(p) {
  let txt;
  try { txt = await fs.readFile(p, "utf8"); } catch { return []; }
  const out = [];
  for (const line of txt.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { console.warn("[warn] 坏行已跳过: " + line.slice(0, 120)); }
  }
  return out;
}

function parseJsonLoose(text) {
  const t = String(text).trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\x60{3}$/, "").trim();
  return JSON.parse(t);
}

// ── 云端调用：换成你的服务即可 ───────────────────────────────
async function callModel({ system, user, json }) {
  if (!BASE || !KEY || !MODEL) {
    throw new Error("缺少配置：需要 CLOUD_BASE_URL、CLOUD_API_KEY、CLOUD_MODEL 三个环境变量");
  }
  const body = {
    model: MODEL,
    temperature: 0,
    messages: [
      ...(system ? [{ role: "system", content: system }] : []),
      { role: "user", content: user },
    ],
  };
  if (json) body.response_format = { type: "json_object" };

  const res = await fetch(BASE + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new Error("云端 " + res.status + ": " + detail);
  }
  const j = await res.json();
  const content = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (!content) throw new Error("云端返回空内容");
  return content;
}

async function atomicWrite(p, text) {
  const tmp = p + ".tmp-" + process.pid;
  await fs.writeFile(tmp, text, "utf8");
  await fs.rename(tmp, p);
}

const audit = (rec) => appendAudit(path.join(ROOT, "approvals"), rec);

async function main() {
  await fs.mkdir(OUT, { recursive: true });

  const tasks = await readJsonLines(TASKS);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const queue = await readJsonLines(path.join(OUT, "fallback.jsonl"));

  if (!queue.length) {
    console.log("没有 fallback.jsonl 或队列为空，无需补位。");
    return 0;
  }

  const selected = queue.filter((e) => !args.ids || args.ids.includes(e.id));
  let resolved = 0, remaining = 0, blocked = 0;

  for (const entry of selected) {
    const task = byId.get(entry.id);
    if (!task) { console.warn("[skip] 任务不存在: " + entry.id); remaining++; continue; }

    const target = path.join(OUT, entry.id + ".json");
    const prev = await readJson(target, null);
    if (prev && prev.status === "ok") { console.log("[skip] 已有结果: " + entry.id); resolved++; continue; }

    let inputText;
    try { inputText = await fs.readFile(path.resolve(ROOT, task.input), "utf8"); }
    catch { console.warn("[skip] 输入缺失: " + task.input); remaining++; continue; }

    const approval = await readJson(path.join(ROOT, "approvals", entry.id + ".json"), null);
    const gate = assertCloudAllowed(task, approval, sha1(inputText), POLICY);
    if (!gate.ok) {
      blocked++;
      console.warn("[blocked] " + entry.id + " " + gate.code + ": " + gate.reason);
      await audit({ at: new Date().toISOString(), action: "cloud_blocked", id: entry.id, code: gate.code });
      continue;
    }

    try {
      const wantsJson = task.format === "json" || !!task.schema;
      const raw = await callModel({ system: task.system, user: inputText, json: wantsJson });
      let output;
      if (wantsJson) {
        output = parseJsonLoose(raw);
        const miss = requiredFieldsFor(task).filter((k) => !(k in output));
        if (miss.length) throw new Error("缺少必填字段: " + miss.join(","));
      } else {
        output = { text: raw.trim() };
      }
      const check = validateOutput(task, output);
      if (!check.ok) throw new Error(check.errors.map((x) => x.field + ": " + x.message).join("; "));
      const record = {
        id: task.id,
        kind: task.kind,
        status: "ok",
        model: task.model,
        input_sha1: sha1(inputText),
        provenance: "cloud",
        classification: task.classification || "secret",
        output,
        meta: { source: "cloud-fallback", cloud_model: MODEL, finished_at: new Date().toISOString() },
      };
      await atomicWrite(target, JSON.stringify(record, null, 2));
      resolved++;
      console.log("[ok] " + task.id);
    } catch (e) {
      remaining++;
      console.warn("[fail] " + entry.id + " " + e.message);
    }
  }

  console.log("\n补位完成：成功 " + resolved + "，仍失败 " + remaining + "，被门禁阻断 " + blocked + "（队列共 " + queue.length + "）");
  if (remaining === 0 && blocked === 0) {
    console.log("收口: node src/worker.mjs --tasks " + args.tasks + " --out " + args.out + " --trust-provenance=cloud");
  }
  return (remaining === 0 && blocked === 0) ? 0 : 1;
}

process.exitCode = await main();
