import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// 优雅停机与中断恢复：不依赖真模型，用本地 mock Ollama。
async function boot(delayMs = 400) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/api/show") return send(200, { parameters: "num_ctx 4096", model_info: { "llama.context_length": 4096 } });
      if (req.url === "/api/generate") return send(200, { response: "" });
      if (req.url !== "/api/chat") return send(404, { error: "not found" });
      setTimeout(() => send(200, {
        message: { content: "这是译文。" }, prompt_eval_count: 20, eval_count: 5,
        eval_duration: 100000000, load_duration: 1000000, done_reason: "stop",
      }), delayMs);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: "http://127.0.0.1:" + server.address().port };
}

async function makeRoot(tasks) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-grace-"));
  await fs.mkdir(path.join(root, "in"), { recursive: true });
  await fs.writeFile(path.join(root, "in", "t.txt"), "Hello world", "utf8");
  await fs.writeFile(path.join(root, "tasks.jsonl"), tasks.map((t) => JSON.stringify(t)).join("\n") + "\n", "utf8");
  return root;
}

async function run(root, url, moduleTag) {
  const oldEnv = process.env.OLLAMA_URL;
  const oldArgv = process.argv.slice();
  process.env.OLLAMA_URL = url;
  process.argv = [process.execPath, "run.mjs", "--root", root, "--tasks", "tasks.jsonl", "--out", "out", "--timeout", "5000", "--force"];
  globalThis.__LW_STOP_STATE__ = { stopping: false, lockLost: false, drained: false };
  try {
    const mod = await import("../src/worker.mjs?grace=" + moduleTag + "-" + Date.now());
    const p = mod.main();
    return { p, mod };
  } finally {
    process.argv = oldArgv;
    if (oldEnv === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = oldEnv;
  }
}

test("SIGTERM 完成当前任务后退出，退出码 130", async () => {
  const { server, url } = await boot(300);
  const root = await makeRoot([1, 2, 3].map((i) => ({ id: "g-" + i, kind: "translate", model: "mock:latest", input: "in/t.txt", params: { num_predict: 32 } })));
  const { p } = await run(root, url, "sigterm");
  setTimeout(() => process.emit("SIGTERM"), 80);
  await p;
  const exit = process.exitCode ?? 0;
  process.exitCode = 0;
  const summary = JSON.parse(await fs.readFile(path.join(root, "out", "run-summary.json"), "utf8"));
  assert.equal(exit, 130);
  assert.equal(summary.interrupted, true);
  assert.ok(summary.ok >= 1);
  assert.ok(summary.ok <= 2);
  server.close();
});

test("SIGKILL 后下一次运行读 inflight.json 并记 recovered", async () => {
  const { server, url } = await boot(10);
  const root = await makeRoot([{ id: "r-1", kind: "translate", model: "mock:latest", input: "in/t.txt", params: { num_predict: 32 } }]);
  await fs.mkdir(path.join(root, "out", "state"), { recursive: true });
  await fs.writeFile(path.join(root, "out", "state", "inflight.json"), JSON.stringify({ id: "r-1", started_at: new Date().toISOString() }));
  const { p } = await run(root, url, "recover");
  await p;
  process.exitCode = 0;
  const recovered = await fs.readFile(path.join(root, "out", "recovered.jsonl"), "utf8");
  assert.match(recovered, /r-1/);
  await assert.rejects(() => fs.access(path.join(root, "out", "state", "inflight.json")));
  server.close();
});
