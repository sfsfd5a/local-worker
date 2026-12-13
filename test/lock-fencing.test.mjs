import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LockHeld, acquire } from "../src/lock.mjs";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "lw-fence-"));

async function plant(dir, rec) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "run.lock"), JSON.stringify(rec));
}

test("抢占过期锁时 fencing 递增", async () => {
  const dir = await tmp();
  await plant(dir, {
    pid: 999999, host: "ghost", token: "dead", fencing: 3,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_at: new Date(Date.now() - 60_000).toISOString(), ttl_s: 1,
  });
  const a = await acquire(dir, { ttlMs: 60_000 });
  assert.equal(a.fencing, 4);
  assert.equal(await a.isOwner(), true);
  await a.release();
});

test("旧持有者在锁被接管后 isOwner=false", async () => {
  const dir = await tmp();
  const a = await acquire(dir, { ttlMs: 60_000 });
  // 模拟另一个进程抢占成功后写入新 token。
  await plant(dir, { token: "other", fencing: 9, heartbeat_at: new Date().toISOString(), ttl_s: 60 });
  assert.equal(await a.isOwner(), false);
  // 旧持有者 release 不得删掉新锁。
  await a.release();
  const rec = JSON.parse(await fs.readFile(path.join(dir, "run.lock"), "utf8"));
  assert.equal(rec.token, "other");
});

test("drain 只对自己的锁生效，并持久化", async () => {
  const dir = await tmp();
  const a = await acquire(dir, { ttlMs: 60_000 });
  assert.equal(await a.drain(), true);
  assert.equal(await a.isDraining(), true);
  const rec = JSON.parse(await fs.readFile(path.join(dir, "run.lock"), "utf8"));
  assert.equal(rec.drain, true);
  await a.release();
});

test("未过期的锁仍拒绝第二个实例", async () => {
  const dir = await tmp();
  const a = await acquire(dir, { ttlMs: 60_000 });
  await assert.rejects(() => acquire(dir, { ttlMs: 60_000 }), (e) => e instanceof LockHeld);
  await a.release();
});
