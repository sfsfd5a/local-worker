// quality.mjs - 结果风险与质量评分：只做启发式标记，不替代人工判定。
// 三个风险字段与 0.6 规划一一对应：
//   rewrite_fidelity_risk 改写保真（限定词 / 数字 / 长度塌缩）
//   points_summary_gap    points 与 summary 脱节
//   cross_chunk_risk      切块合并丢数字 / 合并塌缩
import { charCount, qualifierRisk } from "./contracts.mjs";

export function outputText(output) {
  if (output && typeof output.text === "string") return output.text;
  if (output && typeof output.summary === "string") {
    return output.summary + "\n" + (Array.isArray(output.points) ? output.points.join("\n") : "");
  }
  return JSON.stringify(output ?? {});
}

const NUMBER_RX = /\d+(?:\.\d+)?/g;

export function numbersIn(text) {
  return [...String(text ?? "").matchAll(NUMBER_RX)].map((m) => m[0]);
}

function norm(s) {
  return String(s ?? "").toLowerCase().replace(/\s+/g, "");
}

function bigrams(s) {
  const t = norm(s).replace(/[^\u4e00-\u9fa5a-z0-9]/g, "");
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return [...set];
}

// 改写保真：限定词丢失/绝对化、数字丢失、长度塌缩。
export function rewriteFidelityRisk(task, input, output) {
  if (!task || task.kind !== "rewrite") return null;
  const src = String(input ?? "");
  const out = outputText(output);
  const reasons = [];
  const q = qualifierRisk(src, out);
  if (q.risk) reasons.push(...q.reasons);
  const inChars = charCount(src);
  const outChars = charCount(out);
  if (inChars >= 100 && outChars < inChars * 0.15) reasons.push("length_collapse");
  const inNums = new Set(numbersIn(src));
  const outNums = new Set(numbersIn(out));
  if (inNums.size) {
    const lost = [...inNums].filter((n) => !outNums.has(n));
    if (lost.length / inNums.size > 0.34) reasons.push("numbers_lost");
  }
  return { risk: reasons.length > 0, reasons, in_chars: inChars, out_chars: outChars };
}

// points 与 summary 脱节：逐条算 2-gram 覆盖率，低于 30% 记一条缺口。
export function pointsSummaryGap(output) {
  if (!output || !Array.isArray(output.points) || typeof output.summary !== "string") return null;
  const summary = norm(output.summary);
  const ratios = [];
  const gaps = [];
  output.points.forEach((p, i) => {
    const grams = bigrams(p);
    if (!grams.length) return;
    const hit = grams.filter((g) => summary.includes(g)).length;
    const ratio = hit / grams.length;
    ratios.push({ index: i, ratio: Math.round(ratio * 100) / 100 });
    if (ratio < 0.3) gaps.push(i);
  });
  return { risk: gaps.length > 0, gaps, ratios };
}

// 跨块合并：分块里出现的数字，合并结果必须保留；合并后字符数不能塌缩。
export function crossChunkRisk(chunkOutputs, mergedOutput) {
  const chunkTexts = (chunkOutputs || []).map(outputText);
  if (!chunkTexts.length) return null;
  const merged = outputText(mergedOutput);
  const chunkNums = new Set(numbersIn(chunkTexts.join("\n")));
  const mergedNums = new Set(numbersIn(merged));
  const reasons = [];
  let missingRatio = 0;
  if (chunkNums.size) {
    const missing = [...chunkNums].filter((n) => !mergedNums.has(n));
    missingRatio = missing.length / chunkNums.size;
    if (missingRatio > 0.2) reasons.push("numbers_lost");
  }
  const chunkChars = chunkTexts.reduce((s, t) => s + charCount(t), 0);
  const mergedChars = charCount(merged);
  if (chunkChars >= 200 && mergedChars < chunkChars * 0.1) reasons.push("merge_collapsed");
  return { risk: reasons.length > 0, reasons, missing_ratio: Math.round(missingRatio * 100) / 100, chunk_chars: chunkChars, merged_chars: mergedChars };
}

// 0–1 的质量分：先看语义三态，再扣风险与截断。只用于 min_quality 门槛，
// 不参与默认补位决策；没有 expected 的任务语义记 unchecked，扣分很轻。
export function qualityScore({ semantic, auditResult, truncated } = {}) {
  let score = 1;
  if (semantic && semantic.status === "fail") score -= 0.4;
  else if (semantic && semantic.status === "unchecked") score -= 0.05;
  if (truncated) score -= 0.35;
  const r = auditResult || {};
  if (r.rewrite_fidelity_risk && r.rewrite_fidelity_risk.risk) score -= 0.2;
  if (r.points_summary_gap && r.points_summary_gap.risk) score -= 0.15;
  if (r.cross_chunk_risk && r.cross_chunk_risk.risk) score -= 0.2;
  return Math.max(0, Math.min(1, Math.round(score * 100) / 100));
}

// 难度分：输入规模为主，任务类型只做小幅修正；用于报告分层，不直接触发补位。
export function difficultyScore(task, inputChars, chunks = 1) {
  const size = Math.min(1, Math.max(0, Number(inputChars || 0) / 6000));
  const kindFactor = { review: 0.2, summary: 0.15, translate: 0.12, rewrite: 0.12, embed: 0.05 }[task && task.kind] || 0.1;
  const chunkFactor = Math.min(0.2, Math.max(0, (Number(chunks) - 1) * 0.05));
  return Math.round(Math.min(1, size * 0.7 + kindFactor + chunkFactor) * 100) / 100;
}
