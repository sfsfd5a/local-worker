// lock.mjs - 单机 run.lock：wx 创建 + 心跳 + 过期抢占（读—校验—rename）。
// 只防同目录并发；多机租约与 fencing 属于 B 侧，不在本模块。
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const FILE = "run.lock";

export class LockHeld extends Error {
  constructor(holder) {
    super("run.lock 被占用: " + JSON.stringify(holder));
    this.name = "LockHeld";
    this.code = "lock_held";
    this.holder = holder;
  }
}

async function createExclusive(file, rec) {
  const fh = await fs.open(file, "wx");
  try { await fh.writeFile(JSON.stringify(rec), "utf8"); } finally { await fh.close(); }
}

export async function acquire(dir, { ttlMs = 10 * 60_000, now = Date.now, host = os.hostname(), pid = process.pid } = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs < 1000) throw new TypeError("ttlMs 必须 >= 1000");
  const file = path.join(dir, FILE);
  const token = crypto.randomBytes(8).toString("hex");
  const rec = { pid, host, token,
    started_at: new Date(now()).toISOString(),
    heartbeat_at: new Date(now()).toISOString(),
    ttl_s: Math.round(ttlMs / 1000) };
  await fs.mkdir(dir, { recursive: true });
  try {
    await createExclusive(file, rec);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    let holder = null;
    try { holder = JSON.parse(await fs.readFile(file, "utf8")); } catch { /* 坏锁文件按过期处理 */ }
    const beat = holder && Date.parse(holder.heartbeat_at);
    const holderTtl = (holder && Number(holder.ttl_s) * 1000) || ttlMs;
    if (Number.isFinite(beat) && now() - beat < holderTtl) throw new LockHeld(holder);
    const stale = file + ".stale-" + token;
    try { await fs.rename(file, stale); } catch (e2) { throw e2.code === "ENOENT" ? new LockHeld(holder) : e2; }
    await fs.rm(stale, { force: true }).catch(() => {});
    try { await createExclusive(file, rec); } catch (e3) { throw e3.code === "EEXIST" ? new LockHeld(holder) : e3; }
  }
  const out = { file, token, ttlMs };
  const timer = setInterval(() => { heartbeat(out).catch(() => {}); }, Math.max(1000, Math.floor(ttlMs / 3)));
  timer.unref();
  out.release = async () => { clearInterval(timer); await release(out); };
  out.releaseSync = () => { clearInterval(timer); releaseSync(out); };
  return out;
}

async function heartbeat(lock) {
  let rec;
  try { rec = JSON.parse(await fs.readFile(lock.file, "utf8")); } catch { return; }
  if (rec.token !== lock.token) return; // 锁已被接管，停止续租
  rec.heartbeat_at = new Date().toISOString();
  const tmp = lock.file + ".hb-" + lock.token;
  await fs.writeFile(tmp, JSON.stringify(rec), "utf8");
  await fs.rename(tmp, lock.file);
}

async function release(lock) {
  try {
    const rec = JSON.parse(await fs.readFile(lock.file, "utf8"));
    if (rec.token === lock.token) await fs.rm(lock.file, { force: true });
  } catch { /* 已不存在 */ }
}

function releaseSync(lock) {
  try {
    const rec = JSON.parse(fsSync.readFileSync(lock.file, "utf8"));
    if (rec.token === lock.token) fsSync.rmSync(lock.file, { force: true });
  } catch { /* 已不存在 */ }
}
