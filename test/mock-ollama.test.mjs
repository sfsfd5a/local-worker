import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// 用本地 HTTP server 模拟 Ollama，覆盖 worker 的 HTTP 解析、错误映射和超时路径。
// 不需要 GPU，也不依赖真实模型，因此可以放进 CI。
test("worker 对 mock Ollama 的成功/400/坏 JSON/超时", async (t) => {
  let mode = "ok";
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(typeof obj === "string" ? obj : JSON.stringify(obj));
      };
      if (req.url === "/api/show") return send(200, { parameters: "num_ctx 4096", model_info: { "llama.context_length": 4096 } });
      if (req.url === "/api/generate") return send(200, { response: "" });
      if (req.url !== "/api/chat") return send(404, { error: "not found" });
      if (mode === "overflow") return send(400, { error: "request (5000 tokens) exceeds the available context size (4096 tokens)" });
      if (mode === "badjson") return send(200, "not-json");
      if (mode === "timeout") {
        setTimeout(() => send(200, { message: { content: "late" }, prompt_eval_count: 20, eval_count: 5, eval_duration: 100000000 }), 1500);
        return;
      }
      send(200, { message: { content: "这是译文。" }, prompt_eval_count: 20, eval_count: 5, eval_duration: 100000000, load_duration: 1000000 });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + server.address().port;

  const oldEnv = process.env.OLLAMA_URL;
  const oldArgv = process.argv.slice();
  process.env.OLLAMA_URL = url;

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-mock-"));
  await fs.mkdir(path.join(root, "in"), { recursive: true });
  await fs.writeFile(path.join(root, "in", "t.txt"), "Hello world", "utf8");
  await fs.writeFile(path.join(root, "tasks.jsonl"), JSON.stringify({
    id: "mock-1", kind: "translate", model: "mock:latest", input: "in/t.txt", params: { num_predict: 32 },
  }) + "\n", "utf8");

  async function runOnce(m) {
    mode = m;
    process.argv = [process.execPath, "mock-run.mjs", "--root", root, "--tasks", "tasks.jsonl", "--out", "out-" + m, "--timeout", "300", "--force"];
    const mod = await import("../src/worker.mjs?mock=" + m + "-" + Date.now());
    await mod.main();
    const exit = process.exitCode ?? 0;
    process.exitCode = 0;
    const file = path.join(root, "out-" + m, "mock-1.json");
    const result = JSON.parse(await fs.readFile(file, "utf8"));
    return { exit, result };
  }

  try {
    await t.test("成功任务写出 ok", async () => {
      const { exit, result } = await runOnce("ok");
      assert.equal(exit, 0);
      assert.equal(result.status, "ok");
      assert.equal(result.output.text, "这是译文。");
    });

    await t.test("400 上下文溢出映射为 context_overflow", async () => {
      const { exit, result } = await runOnce("overflow");
      assert.equal(exit, 1);
      assert.equal(result.status, "error");
      assert.equal(result.error.code, "context_overflow");
      assert.equal(result.error.needed, 5000);
      assert.equal(result.error.available, 4096);
    });

    await t.test("非 JSON 响应映射为 invalid_json_response", async () => {
      const { exit, result } = await runOnce("badjson");
      assert.equal(exit, 1);
      assert.equal(result.status, "error");
      assert.equal(result.error.code, "invalid_json_response");
    });

    await t.test("超时映射为 timeout 并带 timeout_ms", async () => {
      const { exit, result } = await runOnce("timeout");
      assert.equal(exit, 1);
      assert.equal(result.status, "error");
      assert.equal(result.error.code, "timeout");
      assert.equal(result.error.timeout_ms, 300);
    });
  } finally {
    process.argv = oldArgv;
    if (oldEnv === undefined) delete process.env.OLLAMA_URL;
    else process.env.OLLAMA_URL = oldEnv;
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
});
