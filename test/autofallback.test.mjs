import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { decorateAutoFallback } from "../src/autofallback.mjs";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "lw-auto-"));

async function fixture(policy) {
  const root = await tmp();
  await fs.mkdir(path.join(root, "in"), { recursive: true });
  await fs.writeFile(path.join(root, "in", "a.txt"), "一段需要处理的原文。", "utf8");
  const task = {
    id: "a", kind: "rewrite", model: "m", input: "in/a.txt",
    classification: "internal", cloud_allowed: true, egress_level: "L3",
    params: { num_predict: 100 },
  };
  const entries = [{ id: "a", kind: "rewrite", executed: true, bytes: 30, input_sha1: null }];
  return { root, task, entries, policy };
}

const basePolicy = (af = {}) => ({
  enabled: true,
  allowed_classes: ["internal"],
  allowed_kinds: ["rewrite"],
  auto_fallback: { enabled: true, require_approval: false, budget_tokens: 100000, max_tasks: 5, ...af },
});

test("默认关闭时全部 auto=false", async () => {
  const { root, task, entries } = await fixture(null);
  const out = await decorateAutoFallback(entries, { root, tasksById: { a: task }, policy: null });
  assert.equal(out[0].auto, false);
  assert.equal(out[0].auto_reason, "disabled");
});

test("policy + 预算内时 auto=true", async () => {
  const { root, task, entries } = await fixture(basePolicy());
  const out = await decorateAutoFallback(entries, { root, tasksById: { a: task }, policy: basePolicy() });
  assert.equal(out[0].auto, true);
  assert.equal(out[0].auto_reason, "policy");
  assert.ok(out[0].est_cloud_tokens > 0);
});

test("预算不足时不自动入队", async () => {
  const { root, task, entries } = await fixture(basePolicy({ budget_tokens: 10 }));
  const out = await decorateAutoFallback(entries, { root, tasksById: { a: task }, policy: basePolicy({ budget_tokens: 10 }) });
  assert.equal(out[0].auto, false);
  assert.equal(out[0].auto_reason, "budget_exceeded");
});

test("熔断未执行的任务 B 不得补位", async () => {
  const { root, task, entries } = await fixture(basePolicy());
  const out = await decorateAutoFallback([{ ...entries[0], executed: false }], { root, tasksById: { a: task }, policy: basePolicy() });
  assert.equal(out[0].auto_reason, "not_executed");
});

test("要求审批但没有审批时不自动入队", async () => {
  const { root, task, entries } = await fixture(basePolicy({ require_approval: true }));
  const out = await decorateAutoFallback(entries, { root, tasksById: { a: task }, policy: basePolicy({ require_approval: true }) });
  assert.equal(out[0].auto, false);
  assert.equal(out[0].auto_reason, "pending_approval");
});

test("未声明 cloud_allowed 的任务被拦", async () => {
  const { root, entries } = await fixture(basePolicy());
  const task = { id: "a", kind: "rewrite", model: "m", input: "in/a.txt", classification: "internal", cloud_allowed: false };
  const out = await decorateAutoFallback(entries, { root, tasksById: { a: task }, policy: basePolicy() });
  assert.equal(out[0].auto_reason, "cloud_not_allowed");
});
