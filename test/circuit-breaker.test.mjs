import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CLOSED, HALF_OPEN, OPEN, createBreaker, isCountableFailure } from "../src/circuit-breaker.mjs";

function clock(start = 0) { let t = start; return { now: () => t, advance: (ms) => { t += ms; } }; }

test("连续 3 条可计数失败打开熔断，冷却前不放行", () => {
  const c = clock();
  const b = createBreaker({ threshold: 3, cooldownMs: 30_000, now: c.now });
  assert.equal(b.record(false, { code: "timeout", countable: true }).state, CLOSED);
  assert.equal(b.record(false, { code: "http_503", countable: true }).state, CLOSED);
  assert.equal(b.allow(), true);
  const s = b.record(false, { code: "network", countable: true });
  assert.equal(s.state, OPEN);
  assert.equal(s.trips, 1);
  assert.equal(s.consecutive, 3);
  assert.equal(s.last_code, "network");
  assert.equal(b.allow(), false);
});

test("任务级失败不计数：3 条 context_overflow 不停批", () => {
  const b = createBreaker({ threshold: 3 });
  for (let i = 0; i < 3; i++) b.record(false, { code: "context_overflow", countable: false });
  const s = b.state();
  assert.equal(s.state, CLOSED);
  assert.equal(s.consecutive, 0);
  assert.equal(s.not_counted, 3);
  assert.equal(s.last_code, "context_overflow");
});

test("可计数与不可计数混合：只数可计数的那些", () => {
  const b = createBreaker({ threshold: 3 });
  b.record(false, { code: "context_overflow", countable: false });
  b.record(false, { code: "schema_invalid", countable: false });
  b.record(false, { code: "timeout", countable: true });
  b.record(false, { code: "input_missing", countable: false });
  assert.equal(b.state().state, CLOSED);
  assert.equal(b.state().consecutive, 1);
  b.record(false, { code: "timeout", countable: true });
  b.record(false, { code: "http_500", countable: true });
  assert.equal(b.state().state, OPEN);
});

test("中间成功一次清零，不清零就会误熔断", () => {
  const b = createBreaker({ threshold: 3 });
  b.record(false); b.record(false); b.record(true);
  assert.equal(b.record(false).state, CLOSED);
  assert.equal(b.record(false).state, CLOSED);
  assert.equal(b.record(false).state, OPEN);
});

test("冷却后 half_open 放一条试探；成功回 closed", () => {
  const c = clock();
  const b = createBreaker({ threshold: 2, cooldownMs: 1000, now: c.now });
  b.record(false); b.record(false);
  assert.equal(b.state().state, OPEN);
  c.advance(999); assert.equal(b.allow(), false);
  c.advance(1); assert.equal(b.allow(), true);
  assert.equal(b.state().state, HALF_OPEN);
  assert.equal(b.allow(), false, "试探进行中不再放行");
  assert.equal(b.record(true).state, CLOSED);
  assert.equal(b.allow(), true);
});

test("试探失败重新打开，trips 递增", () => {
  const c = clock();
  const b = createBreaker({ threshold: 1, cooldownMs: 10, now: c.now });
  b.record(false, { code: "e1", countable: true });
  c.advance(10); b.allow();
  const s = b.record(false, { code: "e2", countable: true });
  assert.equal(s.state, OPEN);
  assert.equal(s.trips, 2);
  assert.equal(s.last_code, "e2");
});

test("half_open 试探遇到任务级失败：不重开，可再试探", () => {
  const c = clock();
  const b = createBreaker({ threshold: 1, cooldownMs: 10, now: c.now });
  b.record(false, { code: "timeout", countable: true });
  c.advance(10); assert.equal(b.allow(), true);
  const s = b.record(false, { code: "context_overflow", countable: false });
  assert.equal(s.state, HALF_OPEN);
  assert.equal(s.trips, 1);
  assert.equal(b.allow(), true, "任务级失败不算试探失败");
});

test("reset 回到初始态", () => {
  const b = createBreaker({ threshold: 1 });
  b.record(false);
  assert.equal(b.state().state, OPEN);
  assert.equal(b.reset().state, CLOSED);
  assert.equal(b.state().trips, 0);
});

test("isCountableFailure 分类", () => {
  for (const c of ["timeout", "network", "http_429", "http_500", "http_502", "http_503", "oom"]) {
    assert.equal(isCountableFailure(c), true, c);
  }
  for (const c of ["context_overflow", "schema_invalid", "input_missing", "model_missing", "output_invalid", "empty_output", undefined]) {
    assert.equal(isCountableFailure(c), false, String(c));
  }
});

test("参数校验", () => {
  assert.throws(() => createBreaker({ threshold: 0 }), TypeError);
  assert.throws(() => createBreaker({ threshold: 1.5 }), TypeError);
  assert.throws(() => createBreaker({ cooldownMs: -1 }), TypeError);
});

test("重启后 open 状态保持，冷却未到不放行", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lw-brk-"));
  try {
    const b1 = createBreaker({ threshold: 1, cooldownMs: 60_000, stateDir: dir, model: "m:1" });
    b1.record(false, { code: "timeout", countable: true });
    assert.equal(b1.state().state, OPEN);
    const b2 = createBreaker({ threshold: 1, cooldownMs: 60_000, stateDir: dir, model: "m:1" });
    assert.equal(b2.state().state, OPEN);
    assert.equal(b2.state().trips, 1);
    assert.equal(b2.allow(), false, "重启后冷却未到，不应放行");
    assert.ok(b2.file.endsWith("breaker-m_1.json"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("冷却后重启保持 half_open，仍只放一条试探", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lw-brk-"));
  try {
    let t = 0;
    const now = () => t;
    const b1 = createBreaker({ threshold: 1, cooldownMs: 1000, stateDir: dir, model: "m", now });
    b1.record(false, { code: "timeout", countable: true });
    t = 1000;
    assert.equal(b1.allow(), true);
    assert.equal(b1.state().state, HALF_OPEN);
    const b2 = createBreaker({ threshold: 1, cooldownMs: 1000, stateDir: dir, model: "m", now });
    assert.equal(b2.state().state, HALF_OPEN);
    assert.equal(b2.allow(), true);
    assert.equal(b2.allow(), false, "试探进行中不再放行");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
