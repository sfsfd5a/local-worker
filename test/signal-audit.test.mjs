import test from "node:test";
import assert from "node:assert/strict";
import { auditSignals, crossSectionConflicts, extractQuantities, splitSections, tenseViolations } from "../src/signal-audit.mjs";

const sections = [
  { title: "一、电费", text: "延长一小时，额外电费 150元，占当月总电费 12%。\n" },
  { title: "二、安保", text: "夜间增派一人，月增 4680元，与电费无关。\n" },
  { title: "三、电费复核", text: "延长一小时，额外电费 80元，占当月总电费 18%。\n" },
];

test("S-a：同一对象跨节给出两个值才命中", () => {
  const c = crossSectionConflicts(sections);
  assert.ok(c.some((x) => x.unit === "元" && [x.a.value, x.b.value].sort((a, b) => a - b).join(",") === "80,150"));
  assert.ok(c.some((x) => x.unit === "%" && [x.a.value, x.b.value].sort((a, b) => a - b).join(",") === "12,18"));
});

test("同节里出现多个同类量不算跨节矛盾", () => {
  const c = crossSectionConflicts([{ title: "一", text: "电费 10.81元，人工 4680元，合计 4690.81元。" }]);
  assert.equal(c.length, 0);
});

test("S-c：方案类文本出现既成事实与效果数据才命中", () => {
  const hits = tenseViolations("调查显示，延长后借阅量提升约 20%，学习满意度提升约 15%。", "plan");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].metric.includes("20"), true);
});

test("S-c：带未来标记或非方案体裁不命中", () => {
  assert.equal(tenseViolations("预计延长后借阅量提升约 20%。", "plan").length, 0);
  assert.equal(tenseViolations("调查显示，借阅量提升约 20%。", "commentary").length, 0);
});

test("按小标题切节", () => {
  const s = splitSections("一、甲\n内容一\n二、乙\n内容二\n");
  assert.equal(s.length, 2);
  assert.match(s[0].title, /一、甲/);
  assert.match(s[1].text, /内容二/);
});

test("量化抽取保留对象上下文", () => {
  const q = extractQuantities("额外电费 10.81元，占 7.14%。");
  assert.equal(q.length, 2);
  assert.equal(q[0].unit, "元");
  assert.ok(q[0].ctx.includes("电费"));
});

test("auditSignals 汇总两条信号", () => {
  const r = auditSignals({ text: "一、甲\n调查显示，借阅量提升约 20%。\n二、乙\n额外电费 80元。\n", genre: "plan" });
  assert.equal(r.ok, false);
  assert.ok(r.tense.length >= 1);
  assert.equal(r.section_count, 2);
});
