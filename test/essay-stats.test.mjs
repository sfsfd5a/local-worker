import test from "node:test";
import assert from "node:assert/strict";
import { TOPIC_WORDS, bounds, parseRange, sentenceLengths, stats, wordCount } from "../scripts/essay-stats.mjs";

test("wordCount：连字符算一个词", () => {
  assert.equal(wordCount("brain-computer interface"), 2);
  assert.equal(wordCount("Neuralink implanted its first BCI."), 5);
});

test("sentenceLengths：按句号/问号/叹号切分", () => {
  assert.deepEqual(sentenceLengths("One two. Three four five! Six?"), [2, 3, 1]);
});

test("stats：字段齐全，禁用词命中可检出", () => {
  const rec = {
    id: "x", status: "ok",
    output: { text: "This demonstrates a crucial point. It is short." },
    meta: { time_ms: 1200, tok_per_s: 42.5, load_ms: 7, attempts: 1, egress_level: "L0" },
  };
  const s = stats(rec);
  assert.equal(s.words, 8);
  assert.equal(s.sentences, 2);
  assert.equal(s.time_ms, 1200);
  assert.equal(s.egress_level, "L0");
  assert.deepEqual(s.forbidden_hits.sort(), ["This demonstrates", "crucial"].sort());
});

test("stats：空输出不抛错", () => {
  const s = stats({ id: "e", status: "error", output: null, meta: {} });
  assert.equal(s.words, 0);
  assert.equal(s.sentences, 0);
  assert.equal(s.mean_sentence, 0);
});

test("stats：标题段不计入段落节奏", () => {
  const rec = { id: "t", status: "ok", output: { text: "My Title\n\nOne two three four five.\n\nSix seven eight nine ten eleven." }, meta: {} };
  const s = stats(rec);
  assert.equal(s.para_words.length, 2);
  assert.equal(s.para_words[0], 5);
  assert.equal(s.para_spread, 1.2);
});

test("parseRange：只接受 min-max，非法输入返回 null", () => {
  assert.deepEqual(parseRange("500-600", 0.05), { min: 500, max: 600, tolerance: 0.05 });
  assert.deepEqual(parseRange(" 450 ~ 550 "), { min: 450, max: 550, tolerance: 0.05 });
  assert.equal(parseRange("600-500"), null, "max < min 视为非法");
  assert.equal(parseRange("500"), null);
  assert.equal(parseRange(""), null);
});

test("bounds：±5% 取整到最近词", () => {
  assert.deepEqual(bounds({ min: 400, max: 500, tolerance: 0.05 }), { lo: 380, hi: 525 });
  assert.deepEqual(bounds({ min: 100, max: 100, tolerance: 0.05 }), { lo: 95, hi: 105 });
  assert.deepEqual(bounds({ min: 400, max: 500, tolerance: 0 }), { lo: 400, hi: 500 });
});

test("TOPIC_WORDS：T1–T5 与 PLAN-5topics 一致", () => {
  assert.deepEqual(TOPIC_WORDS, { t1: [400, 500], t2: [500, 600], t3: [450, 550], t4: [500, 600], t5: [450, 550] });
});

test("stats：给了区间才有 words_ok，区间外判 false", () => {
  const mk = (n) => ({ id: "w", status: "ok", output: { text: "word ".repeat(n).trim() + "." }, meta: {} });
  const expect = { min: 100, max: 100, tolerance: 0.05 };
  const inRange = stats(mk(104), undefined, expect);
  assert.equal(inRange.words, 104);
  assert.equal(inRange.words_ok, true);
  assert.deepEqual(inRange.words_bounds, [95, 105]);
  assert.equal(stats(mk(105), undefined, expect).words_ok, true, "上界 105 属合规");
  assert.equal(stats(mk(106), undefined, expect).words_ok, false, "106 超上界");
  assert.equal(stats(mk(94), undefined, expect).words_ok, false, "94 低于下界");
  assert.equal(stats(mk(500), undefined, null).words_ok, null, "未给区间时不判");
});

test("stats：短句/长句、数字、第一人称、被动可计数", () => {
  const longSentence = "word ".repeat(35).trim() + ".";
  const rec = { id: "s", status: "ok", output: { text: "I saw it. " + longSentence + " The chip was implanted in 2024." }, meta: {} };
  const s = stats(rec);
  assert.equal(s.short_sentences, 2, "3 词与 5 词两句都算短句");
  assert.equal(s.long_sentences, 1, "35 词算长句");
  assert.equal(s.digits, 4);
  assert.equal(s.first_person, 1);
  assert.equal(s.passive, 1);
});
