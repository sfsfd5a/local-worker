import test from "node:test";
import assert from "node:assert/strict";
import { charCount, outputLimitFor, qualifierRisk, validateOutput, withQualifierRule } from "../src/contracts.mjs";

test("charCount 按码点而不是 UTF-16 单元计数", () => {
  assert.equal(charCount("中文"), 2);
  assert.equal(charCount("😀"), 1);
  assert.equal("😀".length, 2);
});

test("summary 60 字是上限，61 字拒绝", () => {
  const ok = validateOutput({ kind: "summary" }, { summary: "字".repeat(60) });
  assert.deepEqual(ok, { ok: true, errors: [] });

  const bad = validateOutput({ kind: "summary" }, { summary: "字".repeat(61) });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].code, "too_long");
  assert.equal(bad.errors[0].chars, 61);
  assert.equal(bad.errors[0].maxChars, 60);
});

test("rewrite 150 字是上限，151 字拒绝", () => {
  const ok = validateOutput({ kind: "rewrite" }, { text: "字".repeat(150) });
  assert.equal(ok.ok, true);

  const bad = validateOutput({ kind: "rewrite" }, { text: "字".repeat(151) });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].code, "too_long");
});

test("显式 limits 覆盖 kind 默认值", () => {
  const task = { kind: "summary", limits: { summary: 5 } };
  assert.deepEqual(outputLimitFor(task), { summary: 5 });
  assert.equal(validateOutput(task, { summary: "六个字啊" }).ok, true);
});

test("limits:null 显式关闭长度校验（块级摘要）", () => {
  const task = { kind: "summary", limits: null };
  assert.equal(outputLimitFor(task), null);
  assert.equal(validateOutput(task, { summary: "字".repeat(999) }).ok, true);
});

test("限定词规则只注入 rewrite/summary，且可关闭", () => {
  const r = withQualifierRule({ kind: "rewrite" }, "原 system");
  assert.ok(r.startsWith("原 system"));
  assert.ok(r.includes("不得删除限定词"));
  assert.equal(withQualifierRule({ kind: "embed" }, "原 system"), "原 system");
  assert.equal(withQualifierRule({ kind: "rewrite", preserveQualifiers: false }, "原 system"), "原 system");
});

test("限定词风险检测：丢失 hedges 或新增绝对词", () => {
  const lost = qualifierRisk("通常可能覆盖", "一定覆盖");
  assert.equal(lost.risk, true);
  assert.ok(lost.reasons.includes("hedges_lost"));
  assert.ok(lost.reasons.includes("absolute_added"));
  assert.deepEqual(lost.addedAbsolutes, ["一定"]);

  const kept = qualifierRisk("通常可能覆盖", "通常可能覆盖，不一定");
  assert.equal(kept.risk, false);
});

test("summary points 必须是 2–5 条独立字符串，不能拼接", () => {
  const task = { kind: "summary", required: ["summary", "points"], limits: null };
  const ok = validateOutput(task, { summary: "s", points: ["要点一", "要点二"] });
  assert.equal(ok.ok, true);

  const concat = validateOutput(task, { summary: "s", points: ["要点一", "a','b"] });
  assert.equal(concat.ok, false);
  assert.ok(concat.errors.some((e) => e.code === "points_concat"));

  const one = validateOutput(task, { summary: "s", points: ["只有一条"] });
  assert.equal(one.ok, false);
  assert.ok(one.errors.some((e) => e.code === "points_count"));
});

test("非字符串或缺字段明确报错", () => {
  const bad = validateOutput({ kind: "rewrite" }, { text: null });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].code, "missing_text");
});
