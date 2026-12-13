import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { signApproval } from "../src/audit.mjs";
import { runExecutor } from "../src/cloud-executor.mjs";

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");

async function setup({ egress = "L3", extraEntry = null } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-exec-"));
  await fs.mkdir(path.join(root, "in"), { recursive: true });
  await fs.mkdir(path.join(root, "out"), { recursive: true });
  await fs.mkdir(path.join(root, "approvals"), { recursive: true });
  const text = "一段需要云端处理的原文，含 30% 的数字。";
  await fs.writeFile(path.join(root, "in", "a.txt"), text, "utf8");
  const task = {
    id: "c1", kind: "summary", model: "local-m", input: "in/a.txt",
    format: "json", required: ["summary"], classification: "internal",
    cloud_allowed: true, egress_level: egress, params: { num_predict: 50 },
  };
  await fs.writeFile(path.join(root, "tasks.jsonl"), JSON.stringify(task) + "\n", "utf8");
  const entry = { id: "c1", kind: "summary", model: "local-m", executed: true, stage: "task",
    bytes: Buffer.byteLength(text), input_sha1: sha1(text), ...(extraEntry || {}) };
  await fs.writeFile(path.join(root, "out", "fallback.jsonl"), JSON.stringify(entry) + "\n", "utf8");
  const approval = await signApproval(path.join(root, "approvals"), {
    scope: "task", id: "c1", sha1: sha1(text), approved_by: "tester",
    approved_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  await fs.writeFile(path.join(root, "approvals", "c1.json"), JSON.stringify(approval), "utf8");
  return { root, text, task };
}

const mockFetch = (calls) => async (url, init) => {
  calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
  return {
    ok: true,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify({ summary: "短摘要", points: ["甲要点", "乙要点"] }) } }],
      usage: { prompt_tokens: 12, completion_tokens: 6 },
    }),
  };
};

test("dry-run 只给计划，不写回、不调云", async () => {
  const { root } = await setup();
  const calls = [];
  const r = await runExecutor({ root, tasks: "tasks.jsonl", out: "out", dryRun: true, fetchImpl: mockFetch(calls) });
  assert.equal(r.planned.length, 1);
  assert.equal(r.planned[0].egress, "L3");
  assert.equal(calls.length, 0);
  await assert.rejects(() => fs.access(path.join(root, "out", "c1.json")));
  const queue = await fs.readFile(path.join(root, "out", "fallback.jsonl"), "utf8");
  assert.match(queue, /c1/);
});

test("execute 写回结果、清队列并记账", async () => {
  const { root, text } = await setup();
  const calls = [];
  const r = await runExecutor({
    root, tasks: "tasks.jsonl", out: "out", dryRun: false, fetchImpl: mockFetch(calls),
    baseUrl: "http://mock", apiKey: "k", model: "cloud-m",
  });
  assert.equal(r.ok, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.messages[1].content, new RegExp(text.slice(0, 6)));
  const rec = JSON.parse(await fs.readFile(path.join(root, "out", "c1.json"), "utf8"));
  assert.equal(rec.status, "ok");
  assert.equal(rec.provenance, "cloud");
  assert.equal(rec.meta.cloud_model, "cloud-m");
  assert.equal(rec.meta.prompt_tokens, 12);
  assert.equal(rec.meta.egress_level, "L3");
  const queue = await fs.readFile(path.join(root, "out", "fallback.jsonl"), "utf8");
  assert.equal(queue.trim(), "");
  const ledger = await fs.readFile(path.join(root, "out", "ledger.jsonl"), "utf8");
  assert.match(ledger, /"source":"cloud"/);
});

test("L0 不发正文，直接阻断", async () => {
  const { root } = await setup({ egress: "L0" });
  const r = await runExecutor({ root, tasks: "tasks.jsonl", out: "out", dryRun: true, fetchImpl: mockFetch([]) });
  assert.equal(r.blocked, 1);
  assert.equal(r.details[0].code, "egress_insufficient");
});

test("stage=merge 用 merge_input_path，不拿原任务重摘要", async () => {
  const { root } = await setup();
  await fs.mkdir(path.join(root, "work"), { recursive: true });
  await fs.writeFile(path.join(root, "work", "c1.merge.txt"), "片段一：甲\n片段二：乙\n", "utf8");
  const entry = JSON.parse((await fs.readFile(path.join(root, "out", "fallback.jsonl"), "utf8")).trim());
  entry.stage = "merge";
  entry.merge_input_path = "work/c1.merge.txt";
  await fs.writeFile(path.join(root, "out", "fallback.jsonl"), JSON.stringify(entry) + "\n", "utf8");
  const calls = [];
  const r = await runExecutor({
    root, tasks: "tasks.jsonl", out: "out", dryRun: false, fetchImpl: mockFetch(calls),
    baseUrl: "http://mock", model: "cloud-m",
  });
  assert.equal(r.ok, 1);
  assert.match(calls[0].body.messages[0].content, /合并/);
  assert.match(calls[0].body.messages[1].content, /片段一/);
});
