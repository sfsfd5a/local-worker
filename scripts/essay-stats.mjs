#!/usr/bin/env node
/**
 * essay-stats.mjs - 只读产物，输出英文写作测评的可比指标。
 * 数字一律来自 out-<run>/<id>.json，不读叙述、不调用模型。
 *
 * 用法:
 *   node scripts/essay-stats.mjs out-essay12
 *   node scripts/essay-stats.mjs out-essay6 --json
 *   node scripts/essay-stats.mjs out-essay12 --phrases delve,landscape,crucial
 */
import fs from "node:fs/promises";
import path from "node:path";

const DEFAULT_PHRASES = ["delve", "landscape", "crucial", "This shows", "This demonstrates", "It is important to note", "In conclusion"];

export function wordCount(text) {
  // 连字符（含 U+2011 非断行连字符）按一个词计，避免 "brain-computer" 被算两次。
  return (String(text).match(/[A-Za-z][A-Za-z\-\u2010-\u2015'’]*/g) || []).length;
}

export function sentenceLengths(text) {
  const body = String(text).split(/\n+/).filter((l) => l.trim()).join(" ");
  return body.split(/(?<=[.!?])\s+/).map((s) => wordCount(s)).filter((n) => n > 0);
}

export function stats(record, phrases = DEFAULT_PHRASES) {
  const output = record.output || {};
  const text = output.text || output.summary || "";
  const lens = sentenceLengths(text);
  const mean = lens.length ? lens.reduce((a, b) => a + b, 0) / lens.length : 0;
  const sd = lens.length ? Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length) : 0;
  const lower = text.toLowerCase();
  const hits = phrases.filter((p) => lower.includes(p.toLowerCase()));
  // 首段若没有句末标点且很短，视为标题，不计入段落节奏。
  const rawParas = String(text).split(/\n{2,}/).map((x) => x.trim()).filter(Boolean);
  const paras = rawParas.length > 1 && wordCount(rawParas[0]) < 15 && !/[.!?]/.test(rawParas[0])
    ? rawParas.slice(1) : rawParas;
  const paraLens = paras.map((x) => wordCount(x));
  const count = (re) => (String(text).match(re) || []).length;
  const meta = record.meta || {};
  return {
    id: record.id,
    status: record.status,
    words: wordCount(text),
    paragraphs: String(text).split(/\n{2,}/).filter((p) => p.trim()).length,
    sentences: lens.length,
    mean_sentence: Number(mean.toFixed(1)),
    sd_sentence: Number(sd.toFixed(1)),
    min_sentence: lens.length ? Math.min(...lens) : 0,
    max_sentence: lens.length ? Math.max(...lens) : 0,
    forbidden_hits: hits,
    para_words: paraLens,
    para_spread: paraLens.length ? Number((Math.max(...paraLens) / Math.max(1, Math.min(...paraLens))).toFixed(2)) : 0,
    short_sentences: lens.filter((n) => n < 10).length,
    long_sentences: lens.filter((n) => n > 30).length,
    digits: count(/\d/g),
    first_person: count(/\b(I|we|my|our|me)\b/g),
    passive: count(/\b(is|are|was|were|be|been|being)\s+\w+(ed|en)\b/g),
    parens: count(/\(/g),
    semicolons: count(/;/g),
    time_ms: meta.time_ms ?? null,
    tok_per_s: meta.tok_per_s ?? null,
    load_ms: meta.load_ms ?? null,
    attempts: meta.attempts ?? null,
    egress_level: meta.egress_level ?? null,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const dir = argv.find((a) => !a.startsWith("--"));
  if (!dir) {
    console.error("用法: node scripts/essay-stats.mjs <out-dir> [--json] [--phrases a,b]");
    process.exit(2);
  }
  const asJson = argv.includes("--json");
  const pArg = argv.find((a) => a.startsWith("--phrases=")) || (argv.includes("--phrases") ? "--phrases=" + argv[argv.indexOf("--phrases") + 1] : null);
  const phrases = pArg ? pArg.split("=")[1].split(",").filter(Boolean) : DEFAULT_PHRASES;

  const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".json") && !/^(report|run-summary|semantic-report|fallback)/.test(f));
  const rows = [];
  for (const f of files.sort()) {
    let rec;
    try { rec = JSON.parse(await fs.readFile(path.join(dir, f), "utf8")); } catch { continue; }
    if (!rec || !rec.id) continue;
    rows.push(Object.assign({ file: f }, stats(rec, phrases)));
  }
  if (!rows.length) { console.error("目录里没有结果 JSON: " + dir); process.exit(1); }
  if (asJson) { console.log(JSON.stringify(rows, null, 2)); return; }
  console.log("id | words | paras(max/min,×) | sents mean/sd | short/long | digits 1st passive | hits | ms tok/s");
  for (const r of rows) {
    console.log([r.id, r.words,
      r.para_words.length + "(" + Math.max(0, ...r.para_words) + "/" + Math.min(...(r.para_words.length ? r.para_words : [0])) + "," + r.para_spread + "x)",
      r.sentences + " " + r.mean_sentence + "/" + r.sd_sentence,
      r.short_sentences + "/" + r.long_sentences,
      r.digits + " " + r.first_person + " " + r.passive,
      r.forbidden_hits.join(",") || "-",
      r.time_ms + " " + r.tok_per_s].join(" | "));
  }
}

const isMain = process.argv[1] && /essay-stats\.mjs$/.test(process.argv[1]);
if (isMain) main().catch((e) => { console.error(e.message); process.exit(1); });
