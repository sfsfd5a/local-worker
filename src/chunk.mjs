// 长文切块：先按段落，再按句界，最后才按码点硬切。
// 旧实现按 UTF-16 单元硬切，可能切断代理对，也会把句子切成两半。
import { estTokens, tokenWeight } from "./contracts.mjs";

// 零宽切分：只断在标点之后，不吞掉后面的空格。
// 否则英文句子拼接后会变成 "Hello.World"，中文虽无影响，英文输入会被破坏。
const SENTENCE_BREAK = /(?<=[。！？!?；;])/u;
const SOFT_BREAK = /(?<=[，,、：:；;])/u;

function flushInto(out, cur, sep) {
  if (cur.length) out.push(cur.join(sep));
  cur.length = 0;
  return 0;
}

// 把已经切成小单元的文本按 maxTokens 装桶；单个超长单元交给 splitter。
function pack(units, maxTokens, sep, splitter) {
  const out = [];
  const cur = [];
  let curTok = 0;
  const sepTok = estTokens(sep);
  for (const unit of units) {
    if (!unit) continue;
    const t = estTokens(unit);
    if (t > maxTokens) {
      if (cur.length) curTok = flushInto(out, cur, sep);
      out.push(...splitter(unit, maxTokens));
      continue;
    }
    const add = cur.length ? sepTok : 0;
    if (cur.length && curTok + add + t > maxTokens) curTok = flushInto(out, cur, sep);
    cur.push(unit);
    curTok += (cur.length > 1 ? sepTok : 0) + t;
  }
  flushInto(out, cur, sep);
  return out;
}

// 码点级兜底：Array.from 不会把代理对拆成两半。
export function splitByCodePoints(text, maxTokens) {
  const out = [];
  let cur = "";
  let curTok = 0;
  for (const ch of Array.from(String(text))) {
    const w = tokenWeight(ch);
    if (cur && curTok + w > maxTokens) {
      out.push(cur);
      cur = "";
      curTok = 0;
    }
    cur += ch;
    curTok += w;
  }
  if (cur) out.push(cur);
  return out;
}

// 超长单句：先尝试在逗号/顿号/冒号处断开，仍然超长才按码点切。
function splitLongUnit(text, maxTokens) {
  const soft = String(text).split(SOFT_BREAK).filter(Boolean);
  if (soft.length > 1) {
    const out = [];
    let cur = "";
    let curTok = 0;
    for (const s of soft) {
      const t = estTokens(s);
      if (t > maxTokens) {
        if (cur) { out.push(cur); cur = ""; curTok = 0; }
        out.push(...splitByCodePoints(s, maxTokens));
        continue;
      }
      if (cur && curTok + t > maxTokens) { out.push(cur); cur = ""; curTok = 0; }
      cur += s;
      curTok += t;
    }
    if (cur) out.push(cur);
    return out;
  }
  return splitByCodePoints(text, maxTokens);
}

export function splitParagraph(text, maxTokens) {
  const sentences = String(text).split(SENTENCE_BREAK).filter(Boolean);
  return pack(sentences, maxTokens, "", splitLongUnit);
}

export function splitText(text, maxTokens) {
  if (!(Number.isFinite(maxTokens) && maxTokens >= 1)) {
    throw new TypeError("maxTokens 必须是 >= 1 的有限数字");
  }
  const src = String(text ?? "");
  if (!src) return [];
  if (estTokens(src) <= maxTokens) return [src];

  const chunks = [];
  let cur = [];
  let curTok = 0;
  const flush = () => {
    if (cur.length) {
      chunks.push(cur.join("\n\n"));
      cur = [];
      curTok = 0;
    }
  };

  for (const para of src.split(/\n{2,}/)) {
    if (!para) continue;
    const t = estTokens(para);
    if (t <= maxTokens) {
      const sepTok = cur.length ? estTokens("\n\n") : 0;
      if (cur.length && curTok + sepTok + t > maxTokens) flush();
      cur.push(para);
      curTok += (cur.length > 1 ? estTokens("\n\n") : 0) + t;
      continue;
    }
    flush();
    for (const piece of splitParagraph(para, maxTokens)) chunks.push(piece);
  }
  flush();
  return chunks;
}
