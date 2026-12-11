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

test("许可情态：『可采样』应命中 needle『可以』", () => {
  const t = { id: "m1", kind: "summary", expected: { facts: [{ id: "f1", any: ["采样"] }], qualifiers: [{ id: "q2", any: ["可以", "建议"] }] } };
  const s = scoreCase(t, ok("高流量路径可采样，错误与慢请求全量保留。"));
  assert.deepEqual(s.missingQualifiers, []);
  assert.equal(s.passed, true);
});

test("情态不跨族：出现『应』不能满足『可以』", () => {
  const t = { id: "m2", kind: "summary", expected: { facts: [{ id: "f1", any: ["评审"] }], qualifiers: [{ id: "q2", any: ["可以", "建议"] }] } };
  const s = scoreCase(t, ok("评审评论应指向代码而非人。"));
  assert.deepEqual(s.missingQualifiers, ["q2"]);
  assert.equal(s.passed, false);
});

test("may 级事实不进入覆盖率分母", () => {
  const t = { id: "m3", kind: "summary", expected: {
    facts: [{ id: "f1", any: ["日志"] }],
    may: [{ id: "o1", any: ["凌晨", "被叫醒"] }],
  } };
  const s = scoreCase(t, ok("日志需含时间与级别。"));
  assert.equal(s.coverage, 1);
  assert.deepEqual(s.optionalMissing, ["o1"]);
  assert.equal(s.passed, true);
});

test("facts 全为 may 时记 unchecked，不按覆盖率 100% 通过", () => {
  const t = { id: "m4", kind: "summary", expected: {
    may: [{ id: "o1", any: ["凌晨", "被叫醒"] }],
  } };
  const s = scoreCase(t, ok("日志需含时间与级别。"));
  assert.equal(s.unchecked, true);
  assert.equal(s.coverage, null);
  assert.equal(s.passed, false);
  assert.deepEqual(s.missingFacts, []);
});

test("没有任何 must 事实时同样 unchecked", () => {
  const t = { id: "m5", kind: "summary", expected: { qualifiers: [] } };
  const s = scoreCase(t, ok("任意文本。"));
  assert.equal(s.unchecked, true);
  assert.equal(s.coverage, null);
  assert.equal(s.passed, false);
});
