import test from "node:test";
import assert from "node:assert/strict";
import { canRelax, parseRepair, repairPlan } from "../src/repair.mjs";

test("repair 默认只重排，不放松契约", () => {
  assert.deepEqual(parseRepair(undefined), ["reformat"]);
  const p = repairPlan(undefined);
  assert.equal(p.relax, false);
  assert.equal(p.reformat, true);
  assert.equal(p.cloud, false);
});

test("relax,reformat,cloud 按顺序去重", () => {
  const p = repairPlan("relax, reformat,cloud,relax");
  assert.deepEqual(p.chain, ["relax", "reformat", "cloud"]);
  assert.equal(p.relax, true);
  assert.equal(p.reformat, true);
  assert.equal(p.cloud, true);
  assert.equal(p.relaxBeforeReformat, true);
});

test("reformat,relax 是“先重试、最后放宽”", () => {
  const p = repairPlan("reformat,relax");
  assert.equal(p.relaxBeforeReformat, false);
  assert.equal(p.reformat, true);
});

test("cloud-only 不做本地修复", () => {
  const p = repairPlan("cloud");
  assert.equal(p.relax, false);
  assert.equal(p.reformat, false);
  assert.equal(p.cloud, true);
});

test("未知策略直接报错，避免拼错后静默退回", () => {
  assert.throws(() => parseRepair("relax,cloudy"), /未知 repair 策略/);
});

test("只有长度超限可放宽", () => {
  assert.equal(canRelax([{ code: "too_long" }]), true);
  assert.equal(canRelax([{ code: "too_long" }, { code: "points_too_long" }]), true);
  assert.equal(canRelax([{ code: "points_concat" }]), false);
  assert.equal(canRelax([{ code: "too_long" }, { code: "points_concat" }]), false);
  assert.equal(canRelax([]), false);
});
