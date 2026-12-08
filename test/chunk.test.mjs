import test from "node:test";
import assert from "node:assert/strict";
import { estTokens } from "../src/contracts.mjs";
import { splitByCodePoints, splitParagraph, splitText } from "../src/chunk.mjs";

const noLoneSurrogate = (s) => !/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/.test(s);
const eachWithin = (chunks, max) => {
  for (const c of chunks) assert.ok(estTokens(c) <= max, "chunk over budget: " + estTokens(c) + " > " + max);
};

test("100 个 a 按 10 token 切块，且不超预算", () => {
  const text = "a".repeat(100);
  const chunks = splitText(text, 10);
  assert.ok(chunks.length >= 2);
  eachWithin(chunks, 10);
  assert.equal(chunks.join(""), text);
});

test("emoji 不会被拆成代理对", () => {
  const text = "😀".repeat(50);
  const chunks = splitText(text, 10);
  eachWithin(chunks, 10);
  for (const c of chunks) {
    assert.ok(noLoneSurrogate(c), "lone surrogate in chunk");
    for (const ch of Array.from(c)) assert.equal(ch.length, 2);
  }
  assert.equal(chunks.join(""), text);
});

test("超长文本优先在句子边界断开", () => {
  const text = "第一句。第二句！第三句？第四句。";
  const chunks = splitText(text, 5);
  eachWithin(chunks, 5);
  assert.equal(chunks.length, 4);
  for (const c of chunks) assert.match(c, /[。！？]$/);
});

test("英文句界切块保留标点后的空格", () => {
  const text = "First sentence. Second sentence! Third?";
  const chunks = splitText(text, 4);
  eachWithin(chunks, 4);
  assert.ok(chunks.length >= 2, "应切成多块");
  assert.equal(chunks.join(""), text);
});

test("没有句号时在逗号处软断，仍保留全部内容", () => {
  const text = "甲".repeat(20) + "，" + "乙".repeat(20);
  const chunks = splitText(text, 10);
  eachWithin(chunks, 10);
  assert.equal(chunks.join(""), text);
});

test("段落之间用双换行保留，并可还原", () => {
  const text = "a".repeat(100) + "\n\n" + "b".repeat(100);
  const chunks = splitText(text, 30);
  eachWithin(chunks, 30);
  assert.equal(chunks.join("\n\n"), text);
});

test("空输入返回空数组", () => {
  assert.deepEqual(splitText("", 10), []);
});

test("非法 maxTokens 抛 TypeError", () => {
  assert.throws(() => splitText("x", 0), TypeError);
  assert.throws(() => splitText("x", Number.NaN), TypeError);
});

test("splitByCodePoints 和 splitParagraph 都可独立使用", () => {
  const chunks = splitByCodePoints("😀😀😀", 1);
  assert.equal(chunks.length, 3);
  assert.equal(chunks.join(""), "😀😀😀");
  const paras = splitParagraph("甲。乙。丙。", 5);
  eachWithin(paras, 5);
});
