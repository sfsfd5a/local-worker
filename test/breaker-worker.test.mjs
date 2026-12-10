import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// 熔断接线测试：mock Ollama 连续返回 400，验证 deferred、run-summary.breaker 与退出码 11。
test("连续 3 条失败后熔断，剩余任务标 deferred，退出码 11", async () => {
  const server = http.createServer((req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.url === "/api/show") return send(200, { parameters: "num_ctx 4096", model_info: { "llama.context_length": 4096 } });
    if (req.url === "/api/generate") return send(200, { response: "" });
    if (req.url === "/api/chat") return send(400, { error: "request (5000 tokens) exceeds the available context size (4096 tokens)" });
    send(404, { error: "not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + server.address().port;

  const oldEnv = process.env.OLLAMA_URL;
  const oldArgv = process.argv.slice();
  process.env.OLLAMA_URL = url;

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-breaker-"));
  await fs.mkdir(path.join(root, "in"), { recursive: true });
  await fs.writeFile(path.join(root, "in", "t.txt"), "Hello world", "utf8");
  const lines = [];
  for (let i = 1; i <= 5; i++) {
    lines.push(JSON.stringify({ id: "b-" + i, kind: "translate", model: "mock:latest", input: "in/t.txt", params: { num_predict: 32 } }));
  }
  await fs.writeFile(path.join(root, "tasks.jsonl"), lines.join("\n") + "\n", "utf8");

  try {
    process.argv = [process.execPath, "run.mjs", "--root", root, "--tasks", "tasks.jsonl", "--out", "out", "--timeout", "5000", "--force"];
    const mod = await import("../src/worker.mjs?breaker=" + Date.now());
    await mod.main();
    const exit = process.exitCode ?? 0;
    process.exitCode = 0;

    assert.equal(exit, 11, "熔断打开应退出 11");
    const summary = JSON.parse(await fs.readFile(path.join(root, "out", "run-summary.json"), "utf8"));
    assert.equal(summary.breaker.open, true);
    assert.equal(summary.breaker.deferred, 2, "3 条失败后剩余 2 条 deferred");
    assert.equal(summary.error, 3);

    const d1 = JSON.parse(await fs.readFile(path.join(root, "out", "b-4.json"), "utf8"));
    const d2 = JSON.parse(await fs.readFile(path.join(root, "out", "b-5.json"), "utf8"));
    assert.equal(d1.status, "deferred");
    assert.equal(d1.error.code, "breaker_open");
    assert.equal(d2.status, "deferred");

    const e1 = JSON.parse(await fs.readFile(path.join(root, "out", "b-1.json"), "utf8"));
    assert.equal(e1.status, "error");
    assert.equal(e1.error.code, "context_overflow");

    const ok = JSON.parse(await fs.readFile(path.join(root, "out", "b-1.json"), "utf8"));
    assert.equal(ok.meta.egress_level, undefined, "错误记录不写 egress_level");
  } finally {
    process.argv = oldArgv;
    if (oldEnv === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = oldEnv;
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
});
