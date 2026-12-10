#!/usr/bin/env node
// fallback.mjs - 人工补位：审批、展示、导入。
// 只读本地文件，不联网；所有云端入口都必须过 contracts.assertCloudAllowed。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { validateOutput, requiredFieldsFor, withQualifierRule, outputLimitFor, assertCloudAllowed, resolveEgressLevel } from "./contracts.mjs";
import { appendAudit, signApproval, verifyApproval } from "./audit.mjs";

function parse(argv) {
  const o = { root: ".", tasks: "tasks-batch.jsonl", out: "out-batch", ttlHours: 24 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") o.root = argv[++i];
    else if (a === "--tasks") o.tasks = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--show") o.show = argv[++i];
    else if (a === "--import") { o.import = argv[++i]; o.file = argv[++i]; }
    else if (a === "--approve") o.approve = argv[++i];
    else if (a === "--revoke") o.revoke = argv[++i];
    else if (a === "--list-pending") o.listPending = true;
    else if (a === "--ttl-hours") o.ttlHours = Number(argv[++i]);
    else if (a.startsWith("--allow-secret-show=")) o.allowSecretShow = a.slice("--allow-secret-show=".length);
    else if (a === "--allow-secret-show") o.allowSecretShow = argv[++i];
    else if (a === "--policy") o.policy = argv[++i];
    else if (a === "--scope") o.scope = argv[++i];
    else if (a === "--batch") o.batch = argv[++i];
    else if (a === "--actor") o.actor = argv[++i];
    else if (a === "--allow-policy") o.allowPolicy = true;
    else if (a === "--egress-level") o.egressLevel = argv[++i];
    else if (a === "-h" || a === "--help") o.help = true;
  }
  return o;
}

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");

function usage() {
  console.log("用法:");
  console.log("  node src/fallback.mjs --list-pending [--tasks ... --out ...]");
  console.log("  node src/fallback.mjs --approve <id> [--ttl-hours 24]");
  console.log("  node src/fallback.mjs --revoke <id>");
  console.log("  node src/fallback.mjs --show <id> [--allow-secret-show=<id> --actor <名字>]");
  console.log("  node src/fallback.mjs --import <id> <结果文件>");
  console.log("审批记录写到 approvals/<id>.json（绑定 input_sha1 与过期时间）；审计写到 approvals/audit.jsonl。");
}

async function loadTask(file, id) {
  const txt = await fs.readFile(file, "utf8");
  for (const line of txt.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let t;
    try { t = JSON.parse(line); } catch { continue; }
    if (t.id === id) return t;
  }
  return null;
}

async function readJson(p) {
  try { return JSON.parse(await fs.readFile(p, "utf8")); } catch { return null; }
}



async function resolveApproval(APPROVALS, task) {
  const candidates = [
    path.join(APPROVALS, task.id + ".json"),
    task.batch ? path.join(APPROVALS, "batch-" + task.batch + ".json") : null,
    path.join(APPROVALS, "class-" + (task.classification || "secret") + ".json"),
  ].filter(Boolean);
  for (const p of candidates) {
    const rec = await readJson(p);
    if (!rec) continue;
    if (await verifyApproval(APPROVALS, rec)) return rec;
    await appendAudit(APPROVALS, { at: new Date().toISOString(), action: "approval_invalid", id: task.id, path: path.basename(p) });
  }
  return null;
}

async function main() {
  const args = parse(process.argv.slice(2));
  const ROOT = path.resolve(args.root);
  const OUT = path.resolve(ROOT, args.out);
  const APPROVALS = path.resolve(ROOT, "approvals");
  const POLICY_RAW = await readJson(args.policy ? path.resolve(ROOT, args.policy) : path.join(APPROVALS, "policy.json"));
  const POLICY = (args.allowPolicy && POLICY_RAW && POLICY_RAW.enabled === true) ? POLICY_RAW : null;
  const ACTOR = args.actor || os.userInfo().username;
  const audit = (dir, rec) => appendAudit(dir, { ...rec, actor: ACTOR });
  if (args.help || (!args.show && !args.import && !args.approve && !args.revoke && !args.listPending)) {
    usage();
    return;
  }

  if (args.listPending) {
    const txt = await fs.readFile(path.join(OUT, "fallback.jsonl"), "utf8").catch(() => "");
    if (!txt.trim()) { console.log("补位队列为空。"); return; }
    for (const line of txt.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const t = await loadTask(path.resolve(ROOT, args.tasks), e.id).catch(() => null);
      const ap = await resolveApproval(APPROVALS, t || {});
      let sha = null;
      if (t) sha = sha1(await fs.readFile(path.resolve(ROOT, t.input), "utf8").catch(() => ""));
      const gate = assertCloudAllowed(t || {}, ap, sha, POLICY);
      console.log([e.id,
        (t && t.classification) || e.classification || "secret",
        "cloud_allowed=" + !!(t && t.cloud_allowed),
        ap ? "approved" : (gate.via === "policy" ? "policy" : "no-approval"),
        gate.ok ? "ALLOW:" + (gate.via || "approval") : gate.code].join("\t"));
    }
    return;
  }

  const id = args.show || args.import || args.approve || args.revoke;
  const task = await loadTask(path.resolve(ROOT, args.tasks), id).catch(() => null);
  if (!task) { console.error("找不到任务 " + id + "（检查 --tasks 与 id）"); process.exitCode = 1; return; }
  if (task.kind === "embed" && (args.show || args.import)) {
    console.error("embedding 任务不支持人工补位：向量无法手写，请本地重跑或转 dead_letter");
    process.exitCode = 1;
    return;
  }
  const inputText = await fs.readFile(path.resolve(ROOT, task.input), "utf8").catch(() => null);
  const sha = inputText === null ? null : sha1(inputText);
  const cls = task.classification || "secret";

  if (args.approve) {
    const scope = args.scope || "task";
    if (!["task", "batch", "class"].includes(scope)) { console.error("scope 只能是 task/batch/class"); process.exitCode = 1; return; }
    if (scope === "batch" && !args.batch) { console.error("batch scope 需要 --batch <name>"); process.exitCode = 1; return; }
    if (scope === "class" && cls === "secret") { console.error("secret 只能逐任务审批"); process.exitCode = 1; return; }
    if (scope === "task" && !sha) { console.error("输入缺失，无法绑定哈希"); process.exitCode = 1; return; }
    const rec = {
      scope,
      approved_by: args.actor || os.userInfo().username,
      approved_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + args.ttlHours * 3600e3).toISOString(),
    };
    let name;
    if (scope === "task") { rec.id = task.id; rec.sha1 = sha; rec.classification = cls; name = task.id + ".json"; }
    else if (scope === "batch") { rec.batch = args.batch; name = "batch-" + args.batch + ".json"; }
    else { rec.classification = cls; name = "class-" + cls + ".json"; }
    await fs.mkdir(APPROVALS, { recursive: true });
    const signed = await signApproval(APPROVALS, rec);
    const p = path.join(APPROVALS, name);
    const tmp = p + ".tmp-" + process.pid;
    await fs.writeFile(tmp, JSON.stringify(signed, null, 2), "utf8");
    await fs.rename(tmp, p);
    await audit(APPROVALS, { at: rec.approved_at, action: "approve_" + scope, id: rec.id || null, batch: rec.batch || null, classification: rec.classification || cls, expires_at: rec.expires_at });
    console.log("[approve:" + scope + "] " + (rec.id || rec.batch || rec.classification) + " -> " + p);
    return;
  }

  if (args.revoke) {
    await fs.rm(path.join(APPROVALS, task.id + ".json"), { force: true });
    await audit(APPROVALS, { at: new Date().toISOString(), action: "revoke", id: task.id, sha1: sha, classification: cls });
    console.log("[revoke] " + task.id);
    return;
  }

  if (args.show) {
    if (cls === "secret") {
      if (!args.allowSecretShow) {
        await audit(APPROVALS, { at: new Date().toISOString(), action: "show_blocked", id: task.id, sha1: sha, classification: cls, reason: "no_flag" });
        console.error("[denied] secret_needs_approval: 需要 --allow-secret-show=" + task.id);
        console.error("id=" + task.id + " sha1=" + sha + " classification=secret");
        process.exitCode = 2;
        return;
      }
      if (args.allowSecretShow !== task.id) {
        await audit(APPROVALS, { at: new Date().toISOString(), action: "show_blocked", id: task.id, sha1: sha, classification: cls, reason: "value_mismatch", provided: String(args.allowSecretShow).slice(0, 64) });
        console.error("[denied] --allow-secret-show 的值必须等于任务 id（" + task.id + "）");
        process.exitCode = 2;
        return;
      }
      if (!args.actor) {
        console.error("[denied] --allow-secret-show 需要显式 --actor <名字>");
        process.exitCode = 2;
        return;
      }
    }
    const system = withQualifierRule(task, task.system || "");
    console.log("=== 任务 " + task.id + " / " + task.kind + " / " + task.model + " / 分类 " + cls + " / cloud_allowed=" + (task.cloud_allowed === true) + " ===");
    console.log("");
    console.log("=== system ===");
    console.log(system || "(无 system)");
    console.log("");
    console.log("=== user ===");
    console.log(task.retryText || inputText || "");
    console.log("");
    console.log("=== 输出要求 ===");
    console.log(JSON.stringify({ kind: task.kind, format: task.format || null, schema: task.schema || null, required: requiredFieldsFor(task), limits: outputLimitFor(task) }, null, 2));
    console.log("");
    console.log("把云端结果保存为文件，然后: node src/fallback.mjs --import " + task.id + " <文件>");
    await audit(APPROVALS, { at: new Date().toISOString(), action: "show", id: task.id, sha1: sha, classification: cls });
    return;
  }

  const approval = await resolveApproval(APPROVALS, task);
  const gate = assertCloudAllowed(task, approval, sha, POLICY, { bytes: Buffer.byteLength(inputText || "", "utf8") });
  if (!gate.ok) {
    await audit(APPROVALS, { at: new Date().toISOString(), action: "import_denied", id: task.id, sha1: sha, classification: cls, code: gate.code });
    console.error("[denied] " + gate.code + ": " + gate.reason);
    process.exitCode = 2;
    return;
  }

  let raw = await fs.readFile(path.resolve(args.file), "utf8");
  raw = raw.replace(/^\u0060\u0060\u0060[a-zA-Z]*\s*\n/, "").replace(/\n\u0060\u0060\u0060\s*$/, "").trim();
  let output;
  if (task.format === "json" || task.schema) {
    try { output = JSON.parse(raw); }
    catch (e) { console.error("结果不是合法 JSON: " + e.message); process.exitCode = 1; return; }
  } else {
    output = { text: raw };
  }

  const v = validateOutput(task, output);
  const miss = (task.format === "json" || task.schema)
    ? requiredFieldsFor(task).filter((k) => !(k in (output || {})))
    : [];
  if (!v.ok || miss.length) {
    for (const e of v.errors) console.error("[invalid] " + e.field + ": " + e.message);
    for (const k of miss) console.error("[invalid] 缺字段: " + k);
    process.exitCode = 1;
    return;
  }

  const level = resolveEgressLevel(task, args.egressLevel);
  const outFile = path.join(OUT, task.id + ".json");
  const prevRaw = await fs.readFile(outFile, "utf8").catch(() => null);
  const meta = { imported: true, imported_at: new Date().toISOString(), approval: approval ? approval.approved_at : null, egress_level: level.level };
  if (level.downgraded) meta.egress_downgraded = level.reason;
  if (prevRaw) {
    const prevSha = crypto.createHash("sha1").update(prevRaw).digest("hex");
    if (level.level === "L2" || level.level === "L3") meta.local_draft_sha1 = prevSha;
    else meta.supersedes = prevSha;
  }
  const rec = {
    id: task.id, kind: task.kind, status: "ok", model: task.model,
    input_sha1: sha,
    provenance: "cloud",
    classification: cls,
    output,
    meta,
  };
  const p = path.join(OUT, task.id + ".json");
  const tmp = p + ".tmp-" + process.pid;
  await fs.mkdir(OUT, { recursive: true });
  await fs.writeFile(tmp, JSON.stringify(rec, null, 2), "utf8");
  await fs.rename(tmp, p);
  await fs.appendFile(path.join(OUT, "fallback-resolved.jsonl"),
    JSON.stringify({ id: task.id, reason: "cloud-import", resolved_at: rec.meta.imported_at }) + "\n", "utf8");
  await audit(APPROVALS, { at: rec.meta.imported_at, action: "imported", id: task.id, sha1: sha, classification: cls, bytes: Buffer.byteLength(inputText || "", "utf8") });
  console.log("[import] " + task.id + " -> " + p);
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
