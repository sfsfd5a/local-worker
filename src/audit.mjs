// audit.mjs - 追加式审计日志：HMAC 签名 + 按大小轮转。
// 只记录元数据（id / sha1 / classification / code），不记录正文。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const MAX_BYTES = 5 * 1024 * 1024;

async function loadKey(dir, name = "audit.key") {
  const p = path.join(dir, name);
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

export async function readKey(dir, name = "audit.key") {
  return loadKey(dir, name);
}

export async function signApproval(dir, rec) {
  const key = await loadKey(dir, "token.key");
  return { ...rec, sig: signRecord(rec, key) };
}

export async function verifyApproval(dir, rec) {
  if (!rec || typeof rec.sig !== "string") return false;
  let key;
  try { key = (await fs.readFile(path.join(dir, "token.key"), "utf8")).trim(); } catch { return false; }
  if (!key) return false;
  const { sig, ...body } = rec;
  const want = signRecord(body, key);
  return sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}
