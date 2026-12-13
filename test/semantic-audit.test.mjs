import test from "node:test";
import assert from "node:assert/strict";
import { auditSemantic, countSemantic } from "../src/semantic-audit.mjs";

const task = {
  id: "s1", kind: "rewrite",
  expected: {
    facts: [{ id: "f1", any: ["默认拒绝"] }],
    qualifiers: [{ id: "q1", any: ["可能"] }],
    forbidden: ["默认放行"],
  },
};

test("满足 expected 记 pass", () => {
  const r = auditSemantic(task, { status: "ok", output: { text: "默认拒绝，可能初期麻烦。" } });
  assert.equal(r.status, "pass");
  assert.equal(r.coverage, 1);
});

test("缺事实或限定词记 fail", () => {
  const r = auditSemantic(task, { status: "ok", output: { text: "默认拒绝。" } });
  assert.equal(r.status, "fail");
  assert.deepEqual(r.missing_qualifiers, ["q1"]);
});

test("没有 expected 记 unchecked，不冒充通过", () => {
  const r = auditSemantic({ id: "x", kind: "rewrite" }, { status: "ok", output: { text: "任意" } });
  assert.equal(r.status, "unchecked");
  assert.equal(r.reason, "no_expected");
});

test("非 ok 结果记 unchecked", () => {
  const r = auditSemantic(task, { status: "error", output: null });
  assert.equal(r.status, "unchecked");
  assert.equal(r.reason, "not_ok");
});

test("只有 may、没有 must 的 expected 记 unchecked", () => {
  const r = auditSemantic({ id: "m", expected: { may: [{ id: "m1", any: ["可选"] }] } }, { status: "ok", output: { text: "可选" } });
  assert.equal(r.status, "unchecked");
  assert.equal(r.reason, "no_must_facts");
});

test("三态计数", () => {
  assert.deepEqual(countSemantic([{ status: "pass" }, { status: "fail" }, { status: "unchecked" }, null]), { pass: 1, fail: 1, unchecked: 1 });
});
