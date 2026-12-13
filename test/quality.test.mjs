import test from "node:test";
import assert from "node:assert/strict";
import { crossChunkRisk, difficultyScore, pointsSummaryGap, qualityScore, rewriteFidelityRisk } from "../src/quality.mjs";

test("改写保真：限定词丢失与数字丢失都能标出", () => {
  const r = rewriteFidelityRisk(
    { kind: "rewrite" },
    "系统可能失败，应保留 30% 余量，通常不要一次跑满。",
    { text: "系统一定失败，保留余量。" },
  );
  assert.equal(r.risk, true);
  assert.ok(r.reasons.includes("hedges_lost"));
  assert.ok(r.reasons.includes("absolute_added"));
  assert.ok(r.reasons.includes("numbers_lost"));
});

test("改写保真：短输出塌缩单独标记", () => {
  const r = rewriteFidelityRisk({ kind: "rewrite" }, "这是一段".repeat(60), { text: "太短" });
  assert.equal(r.risk, true);
  assert.ok(r.reasons.includes("length_collapse"));
});

test("非改写任务不算改写保真", () => {
  assert.equal(rewriteFidelityRisk({ kind: "summary" }, "原文", { text: "结果" }), null);
});

test("points 与 summary 脱节", () => {
  const gap = pointsSummaryGap({
    summary: "缓存失效有 TTL 和主动删除两种做法。",
    points: ["TTL 实现简单，但过期瞬间仍可能读到旧值", "依赖数据库变更通知可以做到近实时失效，但需要额外订阅组件"],
  });
  assert.equal(gap.risk, true);
  assert.ok(gap.gaps.length >= 1);
});

test("points 与 summary 一致时不报", () => {
  const gap = pointsSummaryGap({
    summary: "TTL 简单；主动删除实时；变更通知近实时。",
    points: ["TTL 简单", "主动删除实时", "变更通知近实时"],
  });
  assert.equal(gap.risk, false);
});

test("跨块合并丢数字", () => {
  const r = crossChunkRisk([{ text: "电费 10.81 元，占 7.14%" }, { text: "增派一人 4680 元" }], { text: "电费 10.81 元。" });
  assert.equal(r.risk, true);
  assert.ok(r.reasons.includes("numbers_lost"));
});

test("质量分：语义 fail 与风险叠加后下降，最低为 0", () => {
  const score = qualityScore({
    semantic: { status: "fail" },
    auditResult: { rewrite_fidelity_risk: { risk: true }, points_summary_gap: { risk: true }, cross_chunk_risk: { risk: true } },
    truncated: true,
  });
  assert.equal(score, 0);
});

test("难度分随规模上升并在 0–1 内", () => {
  const small = difficultyScore({ kind: "rewrite" }, 100, 1);
  const big = difficultyScore({ kind: "review" }, 12000, 3);
  assert.ok(small >= 0 && small <= 1);
  assert.ok(big > small);
  assert.ok(big <= 1);
});
