import test from "node:test";
import assert from "node:assert/strict";
import { sentenceLengths, stats, wordCount } from "../scripts/essay-stats.mjs";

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
