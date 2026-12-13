// ledger.mjs - token 账本：每条模型调用记一条，输出“全云端 vs 本地+补位”对照。
// 本地 token 记本地计算量，不计云费用；补位 token 按 pricing 折算。
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LEDGER_FILE = "ledger.jsonl";

export async function appendLedger(dir, rec) {
  await fs.mkdir(dir, { recursive: true });
  await fs.appendFile(path.join(dir, LEDGER_FILE), JSON.stringify(rec) + "\n", "utf8");
}

export async function readLedger(dir) {
  const p = path.join(dir, LEDGER_FILE);
  let txt = "";
  try { txt = await fs.readFile(p, "utf8"); } catch { return []; }
  const out = [];
  for (const line of txt.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
  }
  return out;
}

export function priceFor(pricing = {}, env = process.env) {
  const pick = (v, e, d) => {
    const n = Number(v ?? e ?? d);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  return {
    input_per_1m: pick(pricing.input_per_1m, env.LW_CLOUD_PRICE_INPUT_PER_1M, 0),
    output_per_1m: pick(pricing.output_per_1m, env.LW_CLOUD_PRICE_OUTPUT_PER_1M, 0),
    currency: pricing.currency || env.LW_CLOUD_PRICE_CURRENCY || "USD",
  };
}

export function costOf(promptTokens, completionTokens, pricing) {
  const p = priceFor(pricing);
  if (!p.input_per_1m && !p.output_per_1m) return null;
  return Math.round(((promptTokens || 0) / 1e6 * p.input_per_1m + (completionTokens || 0) / 1e6 * p.output_per_1m) * 1e6) / 1e6;
}

export function summarize(records, pricing) {
  const empty = () => ({ calls: 0, prompt_tokens: 0, completion_tokens: 0, cost: 0 });
  const groups = { local: empty(), cloud: empty() };
  const byKind = {};
  for (const r of records || []) {
    const g = r.source === "cloud" ? groups.cloud : groups.local;
    const pt = Number(r.prompt_tokens || 0);
    const ct = Number(r.completion_tokens || 0);
    g.calls += 1;
    g.prompt_tokens += pt;
    g.completion_tokens += ct;
    g.cost += costOf(pt, ct, pricing) || 0;
    const k = r.kind || "unknown";
    byKind[k] = byKind[k] || { local: empty(), cloud: empty() };
    const bk = byKind[k][r.source === "cloud" ? "cloud" : "local"];
    bk.calls += 1; bk.prompt_tokens += pt; bk.completion_tokens += ct;
    bk.cost += costOf(pt, ct, pricing) || 0;
  }
  const localTokens = groups.local.prompt_tokens + groups.local.completion_tokens;
  const cloudTokens = groups.cloud.prompt_tokens + groups.cloud.completion_tokens;
  // 全云端基线：把本地处理过的 token 也按云端口径计价/计量。
  const allCloudTokens = localTokens + cloudTokens;
  const actualCloudTokens = cloudTokens;
  const savedTokens = allCloudTokens - actualCloudTokens;
  const priced = priceFor(pricing);
  const cost = costOf(actualCloudTokens, 0, pricing);
  const allCloudCost = costOf(allCloudTokens, 0, pricing);
  return {
    pricing: priced,
    local: groups.local,
    cloud: groups.cloud,
    all_cloud: { tokens: allCloudTokens, cost: allCloudCost },
    actual: { cloud_tokens: actualCloudTokens, cloud_cost: cost },
    saved: { tokens: savedTokens, ratio: allCloudTokens ? Math.round(savedTokens / allCloudTokens * 1000) / 1000 : null,
      cost: allCloudCost === null ? null : Math.round((allCloudCost - (cost || 0)) * 1e6) / 1e6 },
    by_kind: byKind,
    calls: (records || []).length,
  };
}

export function markdown(summary, { dir } = {}) {
  const L = [];
  L.push("# token 账本");
  L.push("");
  if (dir) L.push("- 目录: " + dir);
  L.push("- 调用数: " + summary.calls + "（本地 " + summary.local.calls + "，补位 " + summary.cloud.calls + "）");
  L.push("");
  L.push("| 项 | 本地 | 补位 | 全云端基线 | 实际云端 | 省下 |");
  L.push("|---|---:|---:|---:|---:|---:|");
  const t = (x) => (x || 0).toLocaleString("en-US");
  L.push("| prompt tokens | " + t(summary.local.prompt_tokens) + " | " + t(summary.cloud.prompt_tokens) + " | — | — | — |");
  L.push("| completion tokens | " + t(summary.local.completion_tokens) + " | " + t(summary.cloud.completion_tokens) + " | — | — | — |");
  L.push("| 合计 tokens | " + t(summary.local.prompt_tokens + summary.local.completion_tokens) + " | " + t(summary.cloud.prompt_tokens + summary.cloud.completion_tokens) + " | " + t(summary.all_cloud.tokens) + " | " + t(summary.actual.cloud_tokens) + " | " + t(summary.saved.tokens) + " |");
  const cur = summary.pricing.currency;
  const money = (x) => (x === null ? "n/a" : x.toFixed(6) + " " + cur);
  L.push("| 费用 | — | " + money(summary.cloud.cost) + " | " + money(summary.all_cloud.cost) + " | " + money(summary.actual.cloud_cost) + " | " + money(summary.saved.cost) + " |");
  if (summary.saved.ratio !== null) L.push("");
  if (summary.saved.ratio !== null) L.push("云端 token 占比: " + (Math.round((summary.actual.cloud_tokens / summary.all_cloud.tokens) * 1000) / 10) + "%，省下 " + (summary.saved.ratio * 100).toFixed(1) + "%。");
  L.push("");
  L.push("## 按任务类型");
  L.push("");
  L.push("| kind | 本地调用 | 补位调用 | 本地 tokens | 补位 tokens |");
  L.push("|---|---:|---:|---:|---:|");
  for (const k of Object.keys(summary.by_kind)) {
    const v = summary.by_kind[k];
    L.push("| " + k + " | " + v.local.calls + " | " + v.cloud.calls + " | " + t(v.local.prompt_tokens + v.local.completion_tokens) + " | " + t(v.cloud.prompt_tokens + v.cloud.completion_tokens) + " |");
  }
  L.push("");
  L.push("> 全云端基线按同一批 token 量折算，不含重试与提示词差异；价格未配置时费用显示 n/a。");
  return L.join("\n") + "\n";
}

export async function writeReport(dir, { pricing, extraDirs = [] } = {}) {
  const records = await readLedger(dir);
  for (const d of extraDirs) records.push(...await readLedger(d));
  const summary = summarize(records, pricing);
  const md = markdown(summary, { dir });
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "ledger-summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  await fs.writeFile(path.join(dir, "ledger-summary.md"), md, "utf8");
  return { summary, md };
}

function parse(argv) {
  const o = { root: ".", out: "out-batch", json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") o.root = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--json") o.json = true;
    else if (a === "--policy") o.policy = argv[++i];
  }
  return o;
}

async function main() {
  const args = parse(process.argv.slice(2));
  const dir = path.resolve(args.root, args.out);
  let pricing = {};
  if (args.policy) {
    const { loadPolicy } = await import("./approvals.mjs");
    const policy = await loadPolicy({ root: args.root, policyPath: args.policy, allowPolicy: true });
    pricing = (policy && policy.pricing) || {};
  }
  const { summary, md } = await writeReport(dir, { pricing });
  if (args.json) console.log(JSON.stringify(summary, null, 2));
  else console.log(md);
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) main().catch((e) => { console.error("[ledger] " + e.message); process.exit(1); });
