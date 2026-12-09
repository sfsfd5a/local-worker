import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appendAudit, readKey, signApproval, signRecord, verifyApproval } from "../src/audit.mjs";

test("审计记录带 HMAC 签名且可复算", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lw-audit-"));
  await appendAudit(dir, { at: "2026-12-09T00:00:00.000Z", action: "imported", id: "t1", sha1: "abc", classification: "secret" });
  const lines = (await fs.readFile(path.join(dir, "audit.jsonl"), "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  const key = await readKey(dir);
  const { sig, ...body } = rec;
  assert.equal(sig, signRecord(body, key));
  assert.equal(rec.action, "imported");
  assert.equal(rec.id, "t1");
});

test("审批签名用独立 token.key，篡改可检出", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lw-token-"));
  const rec = { id: "t1", sha1: "h", scope: "task", kind: "summary" };
  const signed = await signApproval(dir, rec);
  assert.equal(await verifyApproval(dir, signed), true);
  assert.equal(await verifyApproval(dir, { ...signed, id: "t2" }), false);
  const auditKey = await readKey(dir);
  const tokenKey = await readKey(dir, "token.key");
  assert.notEqual(auditKey, tokenKey);
});

test("审计日志不含正文与输出字段", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lw-audit-"));
  await appendAudit(dir, { at: "x", action: "show", id: "t2", sha1: "def", classification: "internal" });
  const txt = await fs.readFile(path.join(dir, "audit.jsonl"), "utf8");
  assert.equal(txt.includes("output"), false);
  assert.equal(txt.includes("text"), false);
});
