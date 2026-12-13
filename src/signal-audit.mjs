// signal-audit.mjs - 两条可机检信号：S-a 跨节同一量矛盾、S-c 方案类文本的时态越界。
// 它们是启发式初筛，不是判定；命中要回到原句人工复核。
// 来源：reports/local-worker-对题实验-2026-12-12.md §16。
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLAN_GENRES = new Set(["plan", "proposal", "feasibility", "notice", "方案", "请示", "可行性", "通知", "规划"]);
const FUTURE_MARKERS = ["拟", "将", "计划", "预计", "建议", "如果", "若", "待", "拟于", "方案提出", "准备"];
const TENSE_MARKERS = ["已经", "已", "调查显示", "据统计", "数据显示", "统计显示", "提升至", "提升到", "达到", "增至", "增加到", "实现了", "完成了"];
const METRIC_RX = /(\d+(?:\.\d+)?\s*(?:%|％|元|万元|亿元|千瓦|度|小时|分钟|人次|人|倍|篇|条|个|页|字|秒))|(?:(?:提升|增长|下降|减少|节省)(?:了|约|近)?\s*\d+(?:\.\d+)?\s*(?:%|％|倍))/;
const QTY_RX = /(\d+(?:\.\d+)?)\s*(%|％|元|万元|亿元|千瓦|度|小时|分钟|人次|人|倍|篇|条|个|页|字|秒)/g;

export function norm(s) {
  return String(s ?? "").toLowerCase().replace(/\s+/g, "").replace(/[，。；：、！？"'“”‘’（）()]/g, "");
}

export function splitSections(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const isHead = (l) => /^\s*(?:[一二三四五六七八九十]+、|#{1,6}\s|\d+[.、]\s*)/.test(l);
  const sections = [];
  let cur = { title: "", text: "" };
  for (const line of lines) {
    if (isHead(line)) {
      if (cur.text.trim()) sections.push(cur);
      cur = { title: line.trim(), text: "" };
    } else {
      cur.text += line + "\n";
    }
  }
  if (cur.text.trim()) sections.push(cur);
  if (!sections.length) sections.push({ title: "", text: String(text ?? "") });
  return sections;
}

export function extractQuantities(text) {
  const out = [];
  QTY_RX.lastIndex = 0;
  let m;
  while ((m = QTY_RX.exec(String(text ?? "")))) {
    const idx = m.index;
    const ctx = norm(String(text).slice(Math.max(0, idx - 14), idx)).slice(-8);
    out.push({ value: Number(m[1]), raw: m[0], unit: m[2], ctx, index: idx });
  }
  return out;
}

function commonSuffixLen(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}

function sameObject(a, b) {
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  return commonSuffixLen(a, b) >= 2;
}

function dedupe(conflicts) {
  const seen = new Set();
  return conflicts.filter((c) => {
    const k = c.unit + "|" + [c.a.value, c.b.value].sort().join("|") + "|" + c.a.section + "|" + c.b.section;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// S-a：只在跨节之间比；同一节里出现多个同类量是正常的（各项费用）。
export function crossSectionConflicts(sections) {
  const per = (sections || []).map((s, i) => ({ i, title: s.title || "", q: extractQuantities(s.text) }));
  const conflicts = [];
  for (let a = 0; a < per.length; a++) {
    for (let b = a + 1; b < per.length; b++) {
      for (const x of per[a].q) {
        for (const y of per[b].q) {
          if (x.unit !== y.unit || x.value === y.value) continue;
          if (!sameObject(x.ctx, y.ctx)) continue;
          conflicts.push({
            unit: x.unit,
            a: { section: a, title: per[a].title, value: x.value, ctx: x.ctx },
            b: { section: b, title: per[b].title, value: y.value, ctx: y.ctx },
          });
        }
      }
    }
  }
  return dedupe(conflicts);
}

export function isPlanGenre(genre) {
  return PLAN_GENRES.has(String(genre ?? "").toLowerCase()) || PLAN_GENRES.has(String(genre ?? ""));
}

// S-c：方案/可行性/请示里出现既成事实与效果数据。
export function tenseViolations(text, genre) {
  if (!isPlanGenre(genre)) return [];
  const sentences = String(text ?? "").split(/(?<=[。！？；\n])/).map((s) => s.trim()).filter(Boolean);
  const hits = [];
  for (const s of sentences) {
    if (FUTURE_MARKERS.some((m) => s.includes(m))) continue;
    const markers = TENSE_MARKERS.filter((m) => s.includes(m));
    if (!markers.length) continue;
    const metric = METRIC_RX.exec(s);
    if (!metric) continue;
    hits.push({ sentence: s.slice(0, 160), markers, metric: metric[0] });
  }
  return hits;
}

export function auditSignals({ text, genre = "", sections = null } = {}) {
  const secs = Array.isArray(sections) && sections.length
    ? sections
    : splitSections(text);
  const conflicts = crossSectionConflicts(secs);
  const tense = tenseViolations(text || secs.map((s) => s.text).join("\n"), genre);
  return {
    genre,
    section_count: secs.length,
    conflicts,
    tense,
    ok: conflicts.length === 0 && tense.length === 0,
  };
}

function parse(argv) {
  const o = { file: null, genre: "", json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--genre") o.genre = argv[++i];
    else if (a === "--json") o.json = true;
    else if (!a.startsWith("--")) o.file = a;
  }
  return o;
}

export function render(result) {
  const L = [];
  L.push("# 机检信号");
  L.push("");
  L.push("- 节数: " + result.section_count + "｜体裁: " + (result.genre || "未指定"));
  L.push("- S-a 跨节矛盾: " + result.conflicts.length + " 条");
  for (const c of result.conflicts) {
    L.push("  - " + c.unit + "：" + c.a.value + "（第 " + (c.a.section + 1) + " 节）vs " + c.b.value + "（第 " + (c.b.section + 1) + " 节）");
  }
  L.push("- S-c 时态越界: " + result.tense.length + " 条");
  for (const t of result.tense) L.push("  - " + t.sentence + "（" + t.markers.join("/") + "；" + t.metric + "）");
  L.push("");
  L.push("> 命中只作初筛；两条都可能被特殊文体豁免，最终以人工复核为准。");
  return L.join("\n") + "\n";
}

async function main() {
  const args = parse(process.argv.slice(2));
  if (!args.file) {
    console.error("用法: node src/signal-audit.mjs <文本或 JSON 文件> [--genre plan] [--json]");
    process.exitCode = 2;
    return;
  }
  const text = await fs.readFile(path.resolve(args.file), "utf8");
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* 纯文本 */ }
  const result = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? auditSignals({ text: typeof parsed.text === "string" ? parsed.text : JSON.stringify(parsed), genre: args.genre || parsed.genre || "", sections: parsed.sections })
    : auditSignals({ text, genre: args.genre });
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else console.log(render(result));
  if (!result.ok) process.exitCode = 1;
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) main().catch((e) => { console.error("[signal] " + e.message); process.exit(1); });
