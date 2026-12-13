// lock.mjs - 单机 run.lock：wx 创建 + 心跳 + 过期抢占（读—校验—rename）+ fencing + drain。
// fencing 只防"旧持有者在被抢占后继续写"；跨机共享盘上的原子性仍受文件系统限制，
// 多机场景见 docs/roadmap/supervisor-v1.md（B2 契约），不要把本模块当分布式锁。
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

async function readLock(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; }
}

async function writeLock(file, rec) {
  const tmp = file + ".hb-" + crypto.randomBytes(4).toString("hex");
  await fs.writeFile(tmp, JSON.stringify(rec), "utf8");
  await fs.rename(tmp, file);
}

export async function acquire(dir, { ttlMs = 10 * 60_000, now = Date.now, host = os.hostname(), pid = process.pid } = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs < 1000) throw new TypeError("ttlMs 必须 >= 1000");
  const file = path.join(dir, FILE);
  const token = crypto.randomBytes(8).toString("hex");
  const rec = { pid, host, token, fencing: 1,
    started_at: new Date(now()).toISOString(),
    heartbeat_at: new Date(now()).toISOString(),
    ttl_s: Math.round(ttlMs / 1000) };
  await fs.mkdir(dir, { recursive: true });
  try {
    await createExclusive(file, rec);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    const holder = await readLock(file);
    const beat = holder && Date.parse(holder.heartbeat_at);
    const holderTtl = (holder && Number(holder.ttl_s) * 1000) || ttlMs;
    if (Number.isFinite(beat) && now() - beat < holderTtl) throw new LockHeld(holder);
    rec.fencing = Number(holder && holder.fencing || 0) + 1;
    rec.supersedes = holder ? holder.token : null;
    const stale = file + ".stale-" + token;
    try { await fs.rename(file, stale); } catch (e2) { throw e2.code === "ENOENT" ? new LockHeld(holder) : e2; }
    await fs.rm(stale, { force: true }).catch(() => {});
    try { await createExclusive(file, rec); } catch (e3) { throw e3.code === "EEXIST" ? new LockHeld(holder) : e3; }
  }
  const out = { file, token, fencing: rec.fencing, ttlMs };
  const timer = setInterval(() => { heartbeat(out).catch(() => {}); }, Math.max(1000, Math.floor(ttlMs / 3)));
  timer.unref();
  out.release = async () => { clearInterval(timer); await release(out); };
  out.releaseSync = () => { clearInterval(timer); releaseSync(out); };
  out.isOwner = async () => {
    const cur = await readLock(out.file);
    return !!cur && cur.token === out.token;
  };
  out.isDraining = async () => {
    const cur = await readLock(out.file);
    return !!cur && cur.token === out.token && cur.drain === true;
  };
  out.drain = async () => {
    const cur = await readLock(out.file);
    if (!cur || cur.token !== out.token) return false;
    cur.drain = true;
    cur.drain_at = new Date().toISOString();
    await writeLock(out.file, cur);
    return true;
  };
  return out;
}

export async function markDrain(dir) {
  const file = path.join(dir, FILE);
  const rec = await readLock(file);
  if (!rec) return false;
  rec.drain = true;
  rec.drain_at = new Date().toISOString();
  await writeLock(file, rec);
  return true;
}

export async function heartbeat(lock) {
  const rec = await readLock(lock.file);
  if (!rec || rec.token !== lock.token) return false; // 锁已被接管，停止续租
  rec.heartbeat_at = new Date().toISOString();
  await writeLock(lock.file, rec);
  return true;
}

export async function release(lock) {
  try {
    const rec = await readLock(lock.file);
    if (rec && rec.token === lock.token) await fs.rm(lock.file, { force: true });
  } catch { /* 已不存在 */ }
}

function releaseSync(lock) {
  try {
    const rec = JSON.parse(fsSync.readFileSync(lock.file, "utf8"));
    if (rec.token === lock.token) fsSync.rmSync(lock.file, { force: true });
  } catch { /* 已不存在 */ }
}

const isDirect = process.argv[1] && path.basename(process.argv[1]) === "lock.mjs";
if (isDirect) {
  const argv = process.argv.slice(2);
  let out = ".";
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--out") out = argv[++i];
  const ok = await markDrain(path.resolve(out));
  console.log(ok ? "[drain] 已标记 " + path.resolve(out) + "/run.lock" : "[drain] 没有活动锁");
  process.exitCode = ok ? 0 : 2;
}
