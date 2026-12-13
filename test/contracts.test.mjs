import test from "node:test";
import assert from "node:assert/strict";
import { assertCloudAllowed, charCount, outputLimitFor, qualifierRisk, relaxedLimitsFor, resolveEgressLevel, validateOutput, validateOutputRelaxed, withQualifierRule } from "../src/contracts.mjs";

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

test("云端门禁：未声明 cloud_allowed 一律拒绝", () => {
  const g = assertCloudAllowed({ id: "t1", classification: "public" }, null, "h");
  assert.equal(g.ok, false);
  assert.equal(g.code, "cloud_not_allowed");
});

test("云端门禁：无审批也无策略时拒绝", () => {
  const g = assertCloudAllowed({ id: "t1", classification: "internal", cloud_allowed: true }, null, "h");
  assert.equal(g.ok, false);
  assert.equal(g.code, "policy_not_covered");
});

test("云端门禁：策略覆盖分类与路径时放行", () => {
  const task = { id: "t1", kind: "summary", classification: "internal", cloud_allowed: true, input: "reports/a.txt" };
  const policy = { allowed_classes: ["internal"], path_prefixes: ["reports/"], expires_at: new Date(Date.now() + 60000).toISOString() };
  const g = assertCloudAllowed(task, null, "h", policy);
  assert.equal(g.ok, true);
  assert.equal(g.via, "policy");
});

test("云端门禁：策略分类或路径不符时拒绝", () => {
  const task = { id: "t1", kind: "summary", classification: "internal", cloud_allowed: true, input: "secrets/a.txt" };
  const policy = { allowed_classes: ["internal"], path_prefixes: ["reports/"] };
  assert.equal(assertCloudAllowed(task, null, "h", policy).code, "policy_path_denied");
  assert.equal(assertCloudAllowed({ ...task, input: "reports/a.txt" }, null, "h", { ...policy, allowed_classes: ["public"] }).code, "policy_class_denied");
});

test("云端门禁：过期策略拒绝", () => {
  const task = { id: "t1", kind: "summary", classification: "internal", cloud_allowed: true, input: "reports/a.txt" };
  const policy = { allowed_classes: ["internal"], expires_at: new Date(Date.now() - 1000).toISOString() };
  assert.equal(assertCloudAllowed(task, null, "h", policy).code, "policy_expired");
});

test("云端门禁：批次审批匹配 task.batch 时放行", () => {
  const task = { id: "t1", batch: "b1", classification: "internal", cloud_allowed: true };
  const ap = { scope: "batch", batch: "b1", expires_at: new Date(Date.now() + 60000).toISOString() };
  assert.equal(assertCloudAllowed(task, ap, "h").ok, true);
  assert.equal(assertCloudAllowed({ ...task, batch: "b2" }, ap, "h").code, "approval_scope_mismatch");
});

test("云端门禁：分类审批只覆盖同分类，secret 仍需逐任务", () => {
  const ap = { scope: "class", classification: "internal", expires_at: new Date(Date.now() + 60000).toISOString() };
  assert.equal(assertCloudAllowed({ id: "t1", classification: "internal", cloud_allowed: true }, ap, "h").ok, true);
  const secret = { id: "t1", classification: "secret", cloud_allowed: true };
  assert.equal(assertCloudAllowed(secret, ap, "h").code, "approval_scope_mismatch");
  const secretAp = { scope: "class", classification: "secret" };
  assert.equal(assertCloudAllowed(secret, secretAp, "h").code, "secret_needs_approval");
});

test("云端门禁：策略按 kind 限制，review 默认排除", () => {
  const task = { id: "t1", kind: "review", classification: "internal", cloud_allowed: true, input: "reports/a.txt" };
  const policy = { allowed_classes: ["internal"], path_prefixes: ["reports/"] };
  assert.equal(assertCloudAllowed(task, null, "h", policy).code, "policy_kind_denied");
  const ok = { ...task, kind: "summary" };
  assert.equal(assertCloudAllowed(ok, null, "h", policy).ok, true);
});

test("云端门禁：字节上限与 kind 绑定", () => {
  const task = { id: "t1", kind: "summary", classification: "internal", cloud_allowed: true, input: "reports/a.txt" };
  const policy = { allowed_classes: ["internal"], path_prefixes: ["reports/"], max_bytes_per_task: 10 };
  assert.equal(assertCloudAllowed(task, null, "h", policy, { bytes: 11 }).code, "policy_byte_limit");
  assert.equal(assertCloudAllowed(task, null, "h", policy, { bytes: 10 }).ok, true);
  const ap = { scope: "task", id: "t1", sha1: "h", kind: "translate", expires_at: new Date(Date.now() + 60000).toISOString() };
  assert.equal(assertCloudAllowed(task, ap, "h").code, "approval_scope_mismatch");
});

test("云端门禁：未知 scope 拒绝", () => {
  const ap = { scope: "team", id: "t1", sha1: "h" };
  assert.equal(assertCloudAllowed({ id: "t1", classification: "internal", cloud_allowed: true }, ap, "h").code, "approval_scope_invalid");
});

test("云端门禁：secret 需要审批记录", () => {
  const g = assertCloudAllowed({ id: "t1", classification: "secret", cloud_allowed: true }, null, "h");
  assert.equal(g.ok, false);
  assert.equal(g.code, "secret_needs_approval");
});

test("云端门禁：审批必须绑定同一输入哈希", () => {
  const task = { id: "t1", classification: "secret", cloud_allowed: true };
  const ap = { id: "t1", sha1: "other", expires_at: new Date(Date.now() + 60000).toISOString() };
  const g = assertCloudAllowed(task, ap, "h");
  assert.equal(g.ok, false);
  assert.equal(g.code, "approval_scope_mismatch");
});

test("云端门禁：过期审批拒绝，合法审批放行", () => {
  const task = { id: "t1", classification: "secret", cloud_allowed: true };
  const expired = { id: "t1", sha1: "h", expires_at: new Date(Date.now() - 1000).toISOString() };
  assert.equal(assertCloudAllowed(task, expired, "h").code, "approval_expired");
  const ok = { id: "t1", sha1: "h", expires_at: new Date(Date.now() + 60000).toISOString() };
  assert.equal(assertCloudAllowed(task, ok, "h").ok, true);
});

test("egress 默认 L0；任务级优先于 CLI", () => {
  assert.equal(resolveEgressLevel({}).level, "L0");
  assert.equal(resolveEgressLevel({ classification: "internal" }, "L3").level, "L3");
  assert.equal(resolveEgressLevel({ classification: "internal", egress_level: "L2" }, "L3").level, "L2");
});

test("secret 只能 L0，并记降级", () => {
  const r = resolveEgressLevel({ classification: "secret", egress_level: "L2" });
  assert.equal(r.level, "L0");
  assert.equal(r.downgraded, true);
  assert.equal(r.reason, "secret_only_l0");
  assert.equal(resolveEgressLevel({ classification: "internal" }, "L2").downgraded, false);
});

test("未知档位抛错", () => {
  assert.throws(() => resolveEgressLevel({ egress_level: "L9" }), TypeError);
});

test("放宽契约接受 summary 87 / points 169，但仍有上限", () => {
  const task = { kind: "summary", required: ["summary", "points"] };
  const out = { summary: "字".repeat(87), points: ["甲".repeat(169), "乙"] };
  assert.equal(validateOutput(task, out).ok, false);
  const relaxed = validateOutputRelaxed(task, out);
  assert.equal(relaxed.ok, true);

  const tooFar = validateOutputRelaxed(task, { summary: "字".repeat(91), points: ["甲", "乙"] });
  assert.equal(tooFar.ok, false);
  assert.equal(tooFar.errors[0].code, "too_long");

  const badPoints = validateOutputRelaxed(task, { summary: "s", points: ["甲".repeat(181), "乙"] });
  assert.equal(badPoints.ok, false);
  assert.equal(badPoints.errors[0].code, "points_too_long");
});

test("放宽契约不放过 points 拼接", () => {
  const task = { kind: "summary", required: ["summary", "points"] };
  const r = validateOutputRelaxed(task, { summary: "s", points: ["a','b", "c"] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, "points_concat");
});

test("relaxedLimitsFor 只抬高已有上限，不给 limits:null 造上限", () => {
  assert.deepEqual(relaxedLimitsFor({ kind: "summary" }), { summary: 90 });
  assert.deepEqual(relaxedLimitsFor({ kind: "rewrite" }), { text: 150 });
  assert.equal(relaxedLimitsFor({ kind: "summary", limits: null }), null);
});
