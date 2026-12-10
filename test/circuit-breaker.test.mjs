import test from "node:test";
import assert from "node:assert/strict";
import { CLOSED, HALF_OPEN, OPEN, createBreaker } from "../src/circuit-breaker.mjs";

function clock(start = 0) { let t = start; return { now: () => t, advance: (ms) => { t += ms; } }; }

test("连续 3 条失败打开熔断，冷却前不放行", () => {
  const c = clock();
  const b = createBreaker({ threshold: 3, cooldownMs: 30_000, now: c.now });
  assert.equal(b.record(false, "timeout").state, CLOSED);
  assert.equal(b.record(false, "timeout").state, CLOSED);
  assert.equal(b.allow(), true);
  const s = b.record(false, "context_overflow");
  assert.equal(s.state, OPEN);
  assert.equal(s.trips, 1);
  assert.equal(s.consecutive, 3);
  assert.equal(s.last_code, "context_overflow");
  assert.equal(b.allow(), false);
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
  const s = b.record(true);
  assert.equal(s.state, CLOSED);
  assert.equal(s.consecutive, 0);
  assert.equal(b.allow(), true);
});

test("试探失败重新打开，trips 递增", () => {
  const c = clock();
  const b = createBreaker({ threshold: 1, cooldownMs: 10, now: c.now });
  b.record(false, "e1");
  c.advance(10); b.allow();
  const s = b.record(false, "e2");
  assert.equal(s.state, OPEN);
  assert.equal(s.trips, 2);
  assert.equal(s.last_code, "e2");
});

test("reset 回到初始态", () => {
  const b = createBreaker({ threshold: 1 });
  b.record(false);
  assert.equal(b.state().state, OPEN);
  assert.equal(b.reset().state, CLOSED);
  assert.equal(b.state().trips, 0);
});

test("参数校验", () => {
  assert.throws(() => createBreaker({ threshold: 0 }), TypeError);
  assert.throws(() => createBreaker({ threshold: 1.5 }), TypeError);
  assert.throws(() => createBreaker({ cooldownMs: -1 }), TypeError);
});
