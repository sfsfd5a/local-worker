import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// 熔断接线：只有模型/环境级失败（timeout、5xx）计数；任务级失败（context_overflow）不计数。
async function boot(mode) {
  const server = http.createServer((req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.url === "/api/show") return send(200, { parameters: "num_ctx 4096", model_info: { "llama.context_length": 4096 } });
    if (req.url === "/api/generate") return send(200, { response: "" });
    if (req.url !== "/api/chat") return send(404, { error: "not found" });
    if (mode === "timeout") {
      setTimeout(() => send(200, { message: { content: "late" }, prompt_eval_count: 20, eval_count: 5, eval_duration: 100000000 }), 2000);
      return;
    }
    send(400, { error: "request (5000 tokens) exceeds the available context size (4096 tokens)" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-breaker-"));
  await fs.mkdir(path.join(root, "in"), { recursive: true });
  await fs.writeFile(path.join(root, "in", "t.txt"), "Hello world", "utf8");
  const lines = [];
  for (let i = 1; i <= 5; i++) {
    lines.push(JSON.stringify({ id: "b-" + i, kind: "translate", model: "mock:latest", input: "in/t.txt", params: { num_predict: 32 } }));
  }
  await fs.writeFile(path.join(root, "tasks.jsonl"), lines.join("\n") + "\n", "utf8");
  return { server, root, url: "http://127.0.0.1:" + server.address().port };
}

async function runWorker(env) {
  const oldEnv = process.env.OLLAMA_URL;
  const oldArgv = process.argv.slice();
  process.env.OLLAMA_URL = env.url;
  try {
    process.argv = [process.execPath, "run.mjs", "--root", env.root, "--tasks", "tasks.jsonl", "--out", "out", "--timeout", "200", "--force"];
    const mod = await import("../src/worker.mjs?breaker=" + Date.now());
    await mod.main();
    const exit = process.exitCode ?? 0;
    process.exitCode = 0;
    return exit;
  } finally {
    process.argv = oldArgv;
    if (oldEnv === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = oldEnv;
  }
}

test("模型级失败（timeout）累计 3 条后熔断：deferred + exit 11", async () => {
  const env = await boot("timeout");
  try {
    const exit = await runWorker(env);
    assert.equal(exit, 11);
    const summary = JSON.parse(await fs.readFile(path.join(env.root, "out", "run-summary.json"), "utf8"));
    assert.equal(summary.breaker.open, true);
    assert.equal(summary.breaker.deferred, 2);
    assert.equal(summary.error, 3);
    const d = JSON.parse(await fs.readFile(path.join(env.root, "out", "b-4.json"), "utf8"));
    assert.equal(d.status, "deferred");
    assert.equal(d.error.code, "breaker_open");
  } finally {
    await new Promise((r) => env.server.close(r));
    await fs.rm(env.root, { recursive: true, force: true });
  }
});

test("任务级失败（context_overflow）不熔断：5 条全跑、exit 1、无 deferred", async () => {
  const env = await boot("overflow");
  try {
    const exit = await runWorker(env);
    assert.equal(exit, 1);
    const summary = JSON.parse(await fs.readFile(path.join(env.root, "out", "run-summary.json"), "utf8"));
    assert.equal(summary.breaker, undefined);
    assert.equal(summary.error, 5);
    const r = JSON.parse(await fs.readFile(path.join(env.root, "out", "b-5.json"), "utf8"));
    assert.equal(r.status, "error");
    assert.equal(r.error.code, "context_overflow");
  } finally {
    await new Promise((r) => env.server.close(r));
    await fs.rm(env.root, { recursive: true, force: true });
  }
});

test("重启后熔断保持：第二次运行直接全部 deferred，不再打模型", async () => {
  const env = await boot("timeout");
  try {
    assert.equal(await runWorker(env), 11);
    const exit2 = await runWorker(env);
    assert.equal(exit2, 11, "重启后仍应 exit 11");
    const summary = JSON.parse(await fs.readFile(path.join(env.root, "out", "run-summary.json"), "utf8"));
    assert.equal(summary.breaker.deferred, 5, "第二次运行 5 条全部未执行");
    assert.equal(summary.error, 0, "没有新的失败");
    const r = JSON.parse(await fs.readFile(path.join(env.root, "out", "b-1.json"), "utf8"));
    assert.equal(r.status, "deferred");
  } finally {
    await new Promise((r) => env.server.close(r));
    await fs.rm(env.root, { recursive: true, force: true });
  }
});

test("embed 组遇到持久化 open：整批 deferred，零 embed 请求，exit 11", async () => {
  let embedCalls = 0;
  const server = http.createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/api/show") return send(200, { parameters: "num_ctx 4096", model_info: { "llama.context_length": 4096 } });
    if (req.url === "/api/embed") { embedCalls++; return send(200, { embeddings: [[0.1, 0.2]] }); }
    send(404, { error: "not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-embbrk-"));
  await fs.mkdir(path.join(root, "in"), { recursive: true });
  await fs.writeFile(path.join(root, "in", "e.txt"), "hello", "utf8");
  await fs.writeFile(path.join(root, "tasks.jsonl"),
    JSON.stringify({ id: "e-1", kind: "embed", model: "bge-test", input: "in/e.txt" }) + "\n", "utf8");
  await fs.mkdir(path.join(root, "out", "state"), { recursive: true });
  await fs.writeFile(path.join(root, "out", "state", "breaker-embed_bge-test.json"), JSON.stringify({
    state: "open", consecutive: 3, threshold: 3, trips: 1,
    opened_at: new Date().toISOString(), last_code: "timeout", not_counted: 0, cooldown_ms: 1800000,
  }), "utf8");

  const oldEnv = process.env.OLLAMA_URL;
  const oldArgv = process.argv.slice();
  process.env.OLLAMA_URL = "http://127.0.0.1:" + server.address().port;
  try {
    process.argv = [process.execPath, "run.mjs", "--root", root, "--tasks", "tasks.jsonl", "--out", "out"];
    const mod = await import("../src/worker.mjs?embbrk=" + Date.now());
    await mod.main();
    const exit = process.exitCode ?? 0;
    process.exitCode = 0;
    assert.equal(exit, 11);
    assert.equal(embedCalls, 0, "熔断打开时不得发起 embed 请求");
    const rec = JSON.parse(await fs.readFile(path.join(root, "out", "e-1.json"), "utf8"));
    assert.equal(rec.status, "deferred");
  } finally {
    process.argv = oldArgv;
    if (oldEnv === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = oldEnv;
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
});
