import test from "node:test";
import assert from "node:assert/strict";
import { recommend, round } from "../src/calibrate.mjs";

test("recommend 合并已有配置并保留其他模型", () => {
  const existing = { context_safety: 0.85, models: { old: { ctx: 4096, overhead: 80, tok_per_s: 10 } } };
  const c = recommend("m", { ctx: 16384.4, overhead: 30.4, tokPerS: 42.16, cjk: 0.75123, ascii: 0.22123 }, existing);
  assert.equal(c.models.m.ctx, 16384);
  assert.equal(c.models.m.overhead, 30);
  assert.equal(c.models.m.tok_per_s, 42.2);
  assert.deepEqual(c.models.old, existing.models.old);
  assert.equal(c.token_ratios.cjk, 0.7512);
  assert.equal(c.token_ratios.ascii, 0.2212);
  assert.equal(c.context_safety, 0.85);
  assert.equal(c.chunk_safety, 0.92);
});

test("recommend 对缺失或非法值报错", () => {
  assert.throws(() => recommend("", { ctx: 1, overhead: 1, tokPerS: 1, cjk: 1, ascii: 1 }), TypeError);
  assert.throws(() => recommend("m", { ctx: 0, overhead: 1, tokPerS: 1, cjk: 1, ascii: 1 }), TypeError);
  assert.throws(() => recommend("m", { ctx: 1, overhead: 1, tokPerS: 1, cjk: 1 }), TypeError);
});

test("round 按位数四舍五入", () => {
  assert.equal(round(1.23456, 2), 1.23);
  assert.equal(round(1.235, 2), 1.24);
});
