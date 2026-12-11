#!/usr/bin/env node
/**
 * eval.mjs - 对语义抽检集做可复现的事实覆盖检查。
 * 它不是人工 gold set，只回答“任务要求的关键事实有没有出现”，
 * 结果仍需人工复核；但它能把“跑通了”和“说对了”分开。
 *
 * 用法: node src/eval.mjs --tasks benchmarks/semantic/tasks.jsonl --out out-semantic
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_TASKS = "benchmarks/semantic/tasks.jsonl";
const DEFAULT_OUT = "out-semantic";
const PASS_COVERAGE = 0.75;

export function normalize(s) {
  return String(s ?? "").toLowerCase().replace(/\s+/g, "");
}

// 情态词族：只做「同类模态」的等价判定，不跨族合并。
// 义务（应/须/必须）与许可（可/建议/宜）是两级不同的强度，合并会丢掉判据本身的意义。
const PERMISSION_MODALS = ["可以", "可", "建议", "宜", "不妨"];
const OBLIGATION_MODALS = ["应该", "应", "须", "必须", "需要"];
const PERMISSION_RX = /可|宜|建议|不妨/;
const OBLIGATION_RX = /应|须|必须|需要/;

/**
 * 判定一个同义词是否命中。
 * 先做子串匹配；失败时，若该词属于情态词族，则按族内特征字判定等价。
 * 例：needle「可以」+ 文本「高流量路径可采样」→ 命中（都属许可族）。
 * 不跨族：needle「可以」不会因为文本出现「应」而命中。
 */
export function matches(text, needle) {
  const n = normalize(needle);
  if (!n) return false;
  if (text.includes(n)) return true;
  if (PERMISSION_MODALS.includes(n) && PERMISSION_RX.test(text)) return true;
  if (OBLIGATION_MODALS.includes(n) && OBLIGATION_RX.test(text)) return true;
  return false;
}

export function resultText(result) {
  const o = result && result.output;
  if (!o || typeof o !== "object") return "";
  const parts = [];
  if (typeof o.text === "string") parts.push(o.text);
  if (typeof o.summary === "string") parts.push(o.summary);
  if (Array.isArray(o.points)) parts.push(...o.points.filter((x) => typeof x === "string"));
  return parts.join("\n");
}

function scoreGroups(groups, text) {
  const scored = (groups || []).map((g, i) => {
    const any = Array.isArray(g.any) ? g.any : [g.any ?? g];
    const hit = any.some((a) => matches(text, a));
    return { id: g.id || "g" + (i + 1), hit, weight: Number(g.weight) || 1, any };
  });
  const total = scored.reduce((s, g) => s + g.weight, 0);
  const hit = scored.filter((g) => g.hit).reduce((s, g) => s + g.weight, 0);
  return { scored, total, hit, missing: scored.filter((g) => !g.hit).map((g) => g.id) };
}

export function scoreCase(task, result) {
  const text = normalize(resultText(result));
  const expected = task.expected || {};
  const facts = scoreGroups(expected.facts, text);
  const may = scoreGroups(expected.may, text);
  const qualifiers = scoreGroups(expected.qualifiers, text);
  const forbidden = (expected.forbidden || []).filter((x) => text.includes(normalize(x)));
  const hasMust = facts.total > 0;
  const unchecked = !hasMust;
  const coverage = hasMust ? facts.hit / facts.total : null;
  const status = result && result.status ? result.status : "missing";
  const passed = status === "ok" && !unchecked && coverage >= PASS_COVERAGE && forbidden.length === 0 && qualifiers.missing.length === 0;
  return {
    id: task.id,
    kind: task.kind,
    status,
    coverage: coverage === null ? null : Math.round(coverage * 1000) / 1000,
    unchecked,
    passed,
    facts: facts.scored,
    missingFacts: facts.missing,
    optional: may.scored,
    optionalMissing: may.missing,
    qualifiers: qualifiers.scored,
    missingQualifiers: qualifiers.missing,
    forbidden,
    outputChars: text.length,
    outputPreview: resultText(result).replace(/\s+/g, " ").slice(0, 80),
  };
}

function parse(argv) {
  const o = { tasks: DEFAULT_TASKS, out: DEFAULT_OUT, report: null, strict: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tasks") o.tasks = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--report") o.report = argv[++i];
    else if (a === "--strict") o.strict = true;
    else throw new Error("未知参数: " + a);
  }
  return o;
}

function pct(n) { return n === null ? "n/a" : Math.round(n * 100) + "%"; }

function markdown(report, scores) {
  const lines = [];
  lines.push("# 语义抽检报告", "");
  lines.push("- 任务集: " + report.tasks);
  lines.push("- 结果目录: " + report.out);
  lines.push("- 通过标准: 状态 ok、事实覆盖 >= " + pct(PASS_COVERAGE) + "、无禁用表达、限定词未丢失；无 must 事实的任务记 unchecked，不判通过");
  lines.push("- 通过: " + report.passed + "/" + report.total + "，平均事实覆盖 " + pct(report.avgCoverage));
  lines.push("- 说明: 这是事实覆盖代理指标，不是人工语义评分；通过不代表文风、准确性一定合格。", "");
  lines.push("| id | kind | status | coverage | 判定 | 缺失事实 | 缺失限定词 | 禁用表达 | 输出摘要 |");
  lines.push("|---|---|---|---:|---|---|---|---|---|");
  for (const s of scores) {
    const esc = (x) => String(x || "-").replace(/\|/g, "\\|");
    lines.push("| " + s.id + " | " + s.kind + " | " + s.status + " | " + pct(s.coverage) + " | " +
      (s.unchecked ? "unchecked" : s.passed ? "是" : "否") + " | " + esc(s.missingFacts.join(", ")) + " | " +
      esc(s.missingQualifiers.join(", ")) + " | " + esc(s.forbidden.join(", ")) + " | " +
      esc(s.outputPreview) + " |");
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const args = parse(process.argv.slice(2));
  const tasksPath = path.resolve(args.tasks);
  const outDir = path.resolve(args.out);
  const raw = await fs.readFile(tasksPath, "utf8");
  const tasks = raw.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const scores = [];
  for (const task of tasks) {
    let result = null;
    try { result = JSON.parse(await fs.readFile(path.join(outDir, task.id + ".json"), "utf8")); } catch {}
    scores.push(scoreCase(task, result));
  }
  const passed = scores.filter((s) => s.passed).length;
  const scored = scores.filter((s) => s.coverage !== null);
  const avgCoverage = scored.length ? scored.reduce((s, x) => s + x.coverage, 0) / scored.length : null;
  const report = { tasks: tasksPath, out: outDir, total: scores.length, passed, avgCoverage, scores };
  await fs.mkdir(outDir, { recursive: true });
  const mdPath = args.report ? path.resolve(args.report) : path.join(outDir, "semantic-report.md");
  await fs.writeFile(mdPath, markdown(report, scores), "utf8");
  await fs.writeFile(path.join(outDir, "semantic-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("[semantic] " + passed + "/" + scores.length + " passed, avg coverage " + pct(avgCoverage));
  for (const s of scores) {
    console.log("  " + (s.unchecked ? "…" : s.passed ? "✔" : "✖") + " " + s.id + " " + s.status + (s.unchecked ? " unchecked" : "") + " coverage=" + pct(s.coverage) +
      (s.missingFacts.length ? " missing=" + s.missingFacts.join(",") : "") +
      (s.missingQualifiers.length ? " qualifier_missing=" + s.missingQualifiers.join(",") : "") +
      (s.forbidden.length ? " forbidden=" + s.forbidden.join(",") : ""));
  }
  console.log("[semantic] wrote " + mdPath);
  if (args.strict && passed < scores.length) process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((e) => { console.error("[semantic] " + e.message); process.exit(1); });
