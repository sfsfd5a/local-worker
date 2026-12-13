import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { batchExitCode, summarize, verify } from "../src/orchestrator.mjs";

test("批次退出码以最终 fallback 行数为准", () => {
  assert.equal(batchExitCode({ error: 0 }), 0);
  assert.equal(batchExitCode({ error: 1 }), 1);
});

test("embedding 维度不再硬编码 1024，且 schema.required 会校验", () => {
  const v768 = { status: "ok", output: { vector: new Array(768).fill(0) }, meta: {} };
  assert.equal(verify({ id: "e", kind: "embed" }, v768).status, "ok");

  const vBad = { status: "ok", output: { vector: new Array(768).fill(0) }, meta: {} };
  assert.equal(verify({ id: "e", kind: "embed", dim: 1024 }, vBad).status, "error");

  const missing = { status: "ok", output: { summary: "只有摘要" }, meta: {} };
  const task = { id: "s", kind: "summary", schema: { required: ["summary", "points"] }, limits: null };
  const rec = verify(task, missing);
  assert.equal(rec.status, "error");
  assert.equal(rec.error.code, "schema_invalid");
});

test("失败任务写出 fallback 后 orchestrator 退出码为 1", async () => {
  let mode = "fail";
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/api/show") {
        return send(200, { parameters: "num_ctx 4096", model_info: { "llama.context_length": 4096 } });
      }
      if (req.url === "/api/chat") {
        return send(mode === "fail" ? 500 : 200, mode === "fail"
          ? { error: "mock 500" }
          : { message: { content: "ok" }, eval_count: 1, eval_duration: 1000000 });
      }
      send(404, { error: "not found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const oldEnv = process.env.OLLAMA_URL;
  const oldArgv = process.argv.slice();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-orch-"));
  process.env.OLLAMA_URL = "http://127.0.0.1:" + server.address().port;
  try {
    await fs.mkdir(path.join(root, "in"), { recursive: true });
    await fs.writeFile(path.join(root, "in", "t.txt"), "Hello world", "utf8");
    await fs.writeFile(path.join(root, "tasks.jsonl"), JSON.stringify({
      id: "fail-1", kind: "translate", model: "mock:latest", input: "in/t.txt", params: { num_predict: 32 },
    }) + "\n", "utf8");
    process.argv = [process.execPath, "orchestrator-test.mjs", "--root", root, "--tasks", "tasks.jsonl", "--out", "out"];
    const mod = await import("../src/orchestrator.mjs?exit=" + Date.now());
    await mod.main();
    const code = process.exitCode ?? 0;
    process.exitCode = 0;
    const report = JSON.parse(await fs.readFile(path.join(root, "out", "report.json"), "utf8"));
    assert.equal(code, 1);
    assert.equal(report.stats.error, 1);
    assert.ok(await fs.stat(path.join(root, "out", "fallback.jsonl")));
  } finally {
    process.argv = oldArgv;
    if (oldEnv === undefined) delete process.env.OLLAMA_URL;
    else process.env.OLLAMA_URL = oldEnv;
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
});


test("一个坏模型只失败该条，不会终止整批", async () => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/api/show") {
        const model = JSON.parse(body || "{}").model;
        if (model === "missing:latest") return send(404, { error: "model not found" });
        return send(200, { parameters: "num_ctx 4096", model_info: { "llama.context_length": 4096 } });
      }
      if (req.url === "/api/chat") {
        return send(200, { message: { content: "this is a valid translation" }, eval_count: 7, eval_duration: 1000000 });
      }
      send(404, { error: "not found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const oldEnv = process.env.OLLAMA_URL;
  const oldArgv = process.argv.slice();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-orch-model-"));
  process.env.OLLAMA_URL = "http://127.0.0.1:" + server.address().port;
  try {
    await fs.mkdir(path.join(root, "in"), { recursive: true });
    await fs.writeFile(path.join(root, "in", "t.txt"), "Hello world", "utf8");
    await fs.writeFile(path.join(root, "tasks.jsonl"), [
      { id: "good", kind: "translate", model: "mock:latest", input: "in/t.txt", params: { num_predict: 32 } },
      { id: "bad", kind: "translate", model: "missing:latest", input: "in/t.txt", params: { num_predict: 32 } },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    process.argv = [process.execPath, "orchestrator-test.mjs", "--root", root, "--tasks", "tasks.jsonl", "--out", "out"];
    const mod = await import("../src/orchestrator.mjs?badmodel=" + Date.now());
    await mod.main();
    const code = process.exitCode ?? 0;
    process.exitCode = 0;
    const report = JSON.parse(await fs.readFile(path.join(root, "out", "report.json"), "utf8"));
    const bad = JSON.parse(await fs.readFile(path.join(root, "out", "bad.json"), "utf8"));
    assert.equal(report.stats.ok, 1);
    assert.equal(report.stats.error, 1);
    assert.equal(bad.error.code, "model_missing");
    assert.equal(code, 1);
  } finally {
    process.argv = oldArgv;
    if (oldEnv === undefined) delete process.env.OLLAMA_URL;
    else process.env.OLLAMA_URL = oldEnv;
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
});


test("负预算只失败该条，不会在 splitText 抛 TypeError", async () => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/api/show") {
        return send(200, { parameters: "num_ctx 100", model_info: { "llama.context_length": 100 } });
      }
      if (req.url === "/api/chat") {
        return send(200, { message: { content: "this is a valid translation" }, eval_count: 7, eval_duration: 1000000 });
      }
      send(404, { error: "not found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const oldEnv = process.env.OLLAMA_URL;
  const oldArgv = process.argv.slice();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-orch-budget-"));
  process.env.OLLAMA_URL = "http://127.0.0.1:" + server.address().port;
  try {
    await fs.mkdir(path.join(root, "in"), { recursive: true });
    await fs.writeFile(path.join(root, "in", "t.txt"), "字".repeat(500), "utf8");
    await fs.writeFile(path.join(root, "tasks.jsonl"), JSON.stringify({
      id: "tiny", kind: "translate", model: "tiny:latest", input: "in/t.txt", params: { num_predict: 900 },
    }) + "\n", "utf8");
    process.argv = [process.execPath, "orchestrator-test.mjs", "--root", root, "--tasks", "tasks.jsonl", "--out", "out"];
    const mod = await import("../src/orchestrator.mjs?budget=" + Date.now());
    await mod.main();
    const code = process.exitCode ?? 0;
    process.exitCode = 0;
    const report = JSON.parse(await fs.readFile(path.join(root, "out", "report.json"), "utf8"));
    const rec = JSON.parse(await fs.readFile(path.join(root, "out", "tiny.json"), "utf8"));
    assert.equal(report.stats.error, 1);
    assert.equal(rec.error.code, "context_overflow");
    assert.equal(code, 1);
  } finally {
    process.argv = oldArgv;
    if (oldEnv === undefined) delete process.env.OLLAMA_URL;
    else process.env.OLLAMA_URL = oldEnv;
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
});


test("长 rewrite 切块后用模型合并，不直接拼接超限", async () => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/api/show") {
        return send(200, { parameters: "num_ctx 4096", model_info: { "llama.context_length": 4096 } });
      }
      if (req.url === "/api/chat") {
        return send(200, { message: { content: "改写片段".repeat(30) }, eval_count: 120, eval_duration: 1000000 });
      }
      send(404, { error: "not found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const oldEnv = process.env.OLLAMA_URL;
  const oldArgv = process.argv.slice();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-orch-merge-"));
  process.env.OLLAMA_URL = "http://127.0.0.1:" + server.address().port;
  try {
    await fs.mkdir(path.join(root, "in"), { recursive: true });
    await fs.writeFile(path.join(root, "in", "long.txt"), "这是一段需要改写的长文。".repeat(400), "utf8");
    await fs.writeFile(path.join(root, "tasks.jsonl"), JSON.stringify({
      id: "long", kind: "rewrite", model: "mock:latest", input: "in/long.txt",
      limits: { text: 150 }, params: { num_predict: 900 },
    }) + "\n", "utf8");
    process.argv = [process.execPath, "orchestrator-test.mjs", "--root", root, "--tasks", "tasks.jsonl", "--out", "out"];
    const mod = await import("../src/orchestrator.mjs?merge=" + Date.now());
    await mod.main();
    const code = process.exitCode ?? 0;
    process.exitCode = 0;
    const report = JSON.parse(await fs.readFile(path.join(root, "out", "report.json"), "utf8"));
    const rec = JSON.parse(await fs.readFile(path.join(root, "out", "long.json"), "utf8"));
    assert.equal(report.stats.ok, 1);
    assert.equal(rec.status, "ok");
    assert.equal(rec.meta.merged, true);
    assert.ok(rec.output.text.length <= 150);
    assert.equal(code, 0);
  } finally {
    process.argv = oldArgv;
    if (oldEnv === undefined) delete process.env.OLLAMA_URL;
    else process.env.OLLAMA_URL = oldEnv;
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("deferred 不计入 stats.error，单独计数", () => {
  const rows = [
    { task: { kind: "rewrite" }, rec: { status: "ok", meta: { eval_tokens: 10, eval_ms: 100 } } },
    { task: { kind: "rewrite" }, rec: { status: "deferred", error: { code: "breaker_open" }, meta: {} } },
    { task: { kind: "rewrite" }, rec: { status: "error", error: { code: "timeout" }, meta: {} } },
  ];
  const s = summarize(rows);
  assert.equal(s.ok, 1);
  assert.equal(s.deferred, 1);
  assert.equal(s.error, 1);
  assert.equal(s.errors.timeout, 1);
  assert.equal(s.errors.breaker_open, undefined);
});

test("放宽接受的结果不会被 orchestrator 二次判死", () => {
  const task = { id: "r", kind: "summary", format: "json", limits: { summary: 60 }, required: ["summary", "points"] };
  const output = { summary: "字".repeat(87), points: ["甲".repeat(169), "乙"] };
  const rec = { status: "ok", output, meta: { repair: "relax", repair_detail: { summary: 90, points: 180 } } };
  const out = verify(task, rec);
  assert.equal(out.status, "ok");
  assert.equal(out.meta.verified, true);
});
