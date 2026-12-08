import test from "node:test";
import assert from "node:assert/strict";
import { normalize, resultText, scoreCase } from "../src/eval.mjs";

const task = {
  id: "t1", kind: "rewrite",
  expected: {
    facts: [
      { id: "f1", weight: 2, any: ["默认拒绝", "默认拒绝访问"] },
      { id: "f2", weight: 1, any: ["越权"] },
    ],
    qualifiers: [{ id: "q1", any: ["可能", "也许"] }],
    forbidden: ["默认放行"],
  },
};

const ok = (text) => ({ status: "ok", output: { text } });

test("事实覆盖、限定词和禁用表达都满足时通过", () => {
  const s = scoreCase(task, ok("应该默认拒绝，避免越权，可能初期麻烦一点。"));
  assert.equal(s.coverage, 1);
  assert.equal(s.passed, true);
  assert.deepEqual(s.missingFacts, []);
  assert.deepEqual(s.missingQualifiers, []);
});

test("缺失事实按权重扣分", () => {
  const s = scoreCase(task, ok("应该默认拒绝，可能初期麻烦一点。"));
  assert.equal(s.coverage, 0.667);
  assert.equal(s.passed, false);
  assert.deepEqual(s.missingFacts, ["f2"]);
});

test("丢失限定词不算通过", () => {
  const s = scoreCase(task, ok("应该默认拒绝，避免越权。"));
  assert.equal(s.coverage, 1);
  assert.equal(s.passed, false);
  assert.deepEqual(s.missingQualifiers, ["q1"]);
});

test("禁用表达直接判不通过", () => {
  const s = scoreCase(task, ok("默认放行，默认拒绝，越权，可能。"));
  assert.equal(s.passed, false);
  assert.deepEqual(s.forbidden, ["默认放行"]);
});

test("结果缺失时标记 missing", () => {
  const s = scoreCase(task, null);
  assert.equal(s.status, "missing");
  assert.equal(s.passed, false);
  assert.equal(s.coverage, 0);
});

test("summary 的 points 也参与事实匹配", () => {
  assert.equal(
    resultText({ status: "ok", output: { summary: "概述", points: ["要点一", "要点二"] } }),
    "概述\n要点一\n要点二"
  );
  assert.equal(normalize("  A\n B "), "ab");
});
