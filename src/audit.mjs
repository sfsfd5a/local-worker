// audit.mjs - 追加式审计日志：HMAC 签名 + 按大小轮转。
// 只记录元数据（id / sha1 / classification / code），不记录正文。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const MAX_BYTES = 5 * 1024 * 1024;

async function loadKey(dir) {
  const p = path.join(dir, "audit.key");
  try {
    const k = (await fs.readFile(p, "utf8")).trim();
    if (k) return k;
  } catch { /* 首次运行 */ }
  const k = crypto.randomBytes(32).toString("hex");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(p, k + "\n", { encoding: "utf8", mode: 0o600 });
  return k;
}

export function signRecord(rec, key) {
  return crypto.createHmac("sha256", key).update(JSON.stringify(rec)).digest("hex");
}

export async function appendAudit(dir, rec) {
  const key = await loadKey(dir);
  const full = { ...rec, sig: signRecord(rec, key) };
  const p = path.join(dir, "audit.jsonl");
  const st = await fs.stat(p).catch(() => null);
  if (st && st.size > MAX_BYTES) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await fs.rename(p, path.join(dir, "audit-" + stamp + ".jsonl"));
  }
  await fs.appendFile(p, JSON.stringify(full) + "\n", "utf8");
}

export async function readKey(dir) {
  return loadKey(dir);
}
