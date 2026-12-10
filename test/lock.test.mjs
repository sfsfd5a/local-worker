import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LockHeld, acquire } from "../src/lock.mjs";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "lw-lock-"));

test("双实例：第二个拿不到锁", async () => {
  const dir = await tmp();
  const a = await acquire(dir);
  await assert.rejects(() => acquire(dir), (e) => e instanceof LockHeld && e.code === "lock_held");
  assert.equal((await fs.readFile(path.join(dir, "run.lock"), "utf8")).includes(a.token), true);
  await a.release();
  const b = await acquire(dir);
  await b.release();
});

test("释放后锁文件消失，别人能拿到", async () => {
  const dir = await tmp();
  const a = await acquire(dir);
  await a.release();
  await assert.rejects(() => fs.access(path.join(dir, "run.lock")));
  const b = await acquire(dir);
  await b.release();
});

test("过期锁可被抢占（kill -9 后恢复）", async () => {
  const dir = await tmp();
  await fs.mkdir(dir, { recursive: true });
  const old = { pid: 999999, host: "ghost", token: "dead",
    started_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_at: new Date(Date.now() - 60_000).toISOString(), ttl_s: 1 };
  await fs.writeFile(path.join(dir, "run.lock"), JSON.stringify(old));
  const a = await acquire(dir, { ttlMs: 10_000 });
  assert.notEqual(a.token, "dead");
  await a.release();
});

test("心跳在续租，未过期时不被抢", async () => {
  const dir = await tmp();
  const a = await acquire(dir, { ttlMs: 2000, now: () => Date.now() });
  await new Promise((r) => setTimeout(r, 1200));
  const rec = JSON.parse(await fs.readFile(path.join(dir, "run.lock"), "utf8"));
  assert.equal(rec.token, a.token);
  await assert.rejects(() => acquire(dir, { ttlMs: 2000 }), LockHeld);
  await a.release();
});
