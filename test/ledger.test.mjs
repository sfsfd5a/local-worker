import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appendLedger, costOf, readLedger, summarize, writeReport } from "../src/ledger.mjs";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "lw-ledger-"));

test("账本追加与读回", async () => {
  const dir = await tmp();
  await appendLedger(dir, { id: "a", kind: "rewrite", source: "local", prompt_tokens: 100, completion_tokens: 20 });
  await appendLedger(dir, { id: "b", kind: "summary", source: "cloud", prompt_tokens: 50, completion_tokens: 10 });
  const rows = await readLedger(dir);
  assert.equal(rows.length, 2);
});

test("全云端 vs 本地+补位对照", () => {
  const s = summarize([
    { id: "a", kind: "rewrite", source: "local", prompt_tokens: 100, completion_tokens: 20 },
    { id: "b", kind: "summary", source: "cloud", prompt_tokens: 50, completion_tokens: 10 },
  ], {});
  assert.equal(s.all_cloud.tokens, 180);
  assert.equal(s.actual.cloud_tokens, 60);
  assert.equal(s.saved.tokens, 120);
  assert.equal(s.calls, 2);
});

test("配置价格后给出费用", () => {
  assert.equal(costOf(1_000_000, 0, { input_per_1m: 2 }), 2);
  const s = summarize([{ source: "cloud", prompt_tokens: 1_000_000, completion_tokens: 0 }], { input_per_1m: 2 });
  assert.equal(s.cloud.cost, 2);
});

test("写报告生成 md 与 json", async () => {
  const dir = await tmp();
  await appendLedger(dir, { id: "a", kind: "rewrite", source: "local", prompt_tokens: 10, completion_tokens: 5 });
  const { summary } = await writeReport(dir, { pricing: {} });
  assert.equal(summary.all_cloud.tokens, 15);
  const md = await fs.readFile(path.join(dir, "ledger-summary.md"), "utf8");
  assert.match(md, /token 账本/);
  await fs.access(path.join(dir, "ledger-summary.json"));
});

test("writeReport 合并 chunk 账本", async () => {
  const dir = await tmp();
  const chunks = path.join(dir, "chunks");
  await appendLedger(dir, { id: "a", kind: "summary", source: "local", prompt_tokens: 10, completion_tokens: 5 });
  await appendLedger(chunks, { id: "a-c1", kind: "summary", source: "local", prompt_tokens: 7, completion_tokens: 3 });
  const { summary } = await writeReport(dir, { pricing: {}, extraDirs: [chunks] });
  assert.equal(summary.calls, 2);
  assert.equal(summary.all_cloud.tokens, 25);
  assert.equal(summary.local.prompt_tokens, 17);
});
