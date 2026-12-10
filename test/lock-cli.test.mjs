import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

// 进程级断言：同目录第二个实例必须 exit 10，不是报错重跑。
test("第二个 worker 实例退出 10", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-lockcli-"));
  await fs.mkdir(path.join(root, "in"), { recursive: true });
  await fs.writeFile(path.join(root, "in", "t.txt"), "hi", "utf8");
  await fs.writeFile(path.join(root, "tasks.jsonl"),
    JSON.stringify({ id: "x-1", kind: "translate", model: "mock:latest", input: "in/t.txt" }) + "\n", "utf8");

  const lockUrl = pathToFileURL(path.resolve("src/lock.mjs")).href;
  const dir = path.join(root, "out").replace(/\\/g, "/");
  const code = "import { acquire } from " + JSON.stringify(lockUrl) + ";"
    + "const l = await acquire(" + JSON.stringify(dir) + ");"
    + "console.log('HELD');"
    + "setTimeout(() => { l.release(); }, 6000);";
  const holder = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });

  const started = await new Promise((resolve, reject) => {
    let out = "";
    holder.stdout.on("data", (d) => { out += d; if (out.includes("HELD")) resolve(true); });
    holder.on("exit", () => reject(new Error("holder exited early: " + out)));
    setTimeout(() => reject(new Error("holder 超时未拿到锁")), 4000);
  });
  assert.equal(started, true);

  try {
    const child = spawn(process.execPath, [path.resolve("src/worker.mjs"),
      "--root", root, "--tasks", "tasks.jsonl", "--out", "out"], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    const code2 = await new Promise((r) => child.on("exit", r));
    assert.equal(code2, 10, "第二个实例应 exit 10；stderr=" + stderr);
    assert.match(stderr, /run\.lock|正被 pid/);
  } finally {
    holder.kill();
    await new Promise((r) => setTimeout(r, 50));
    await fs.rm(root, { recursive: true, force: true });
  }
});
