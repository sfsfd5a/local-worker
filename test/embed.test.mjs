import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("不同 embedding 模型分开请求，且按输入哈希续跑", async () => {
  const requests = [];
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
      if (req.url === "/api/embed") {
        const j = JSON.parse(body || "{}");
        requests.push(j.model);
        const base = j.model === "embed-a:latest" ? 1 : 2;
        return send(200, { embeddings: j.input.map(() => new Array(1024).fill(base)) });
      }
      send(404, { error: "not found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const oldEnv = process.env.OLLAMA_URL;
  const oldArgv = process.argv.slice();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lw-embed-"));
  process.env.OLLAMA_URL = "http://127.0.0.1:" + server.address().port;
  try {
    await fs.mkdir(path.join(root, "in"), { recursive: true });
    await fs.writeFile(path.join(root, "in", "a.txt"), "alpha input", "utf8");
    await fs.writeFile(path.join(root, "in", "b.txt"), "beta input", "utf8");
    await fs.writeFile(path.join(root, "tasks.jsonl"), [
      { id: "e-a", kind: "embed", model: "embed-a:latest", input: "in/a.txt" },
      { id: "e-b", kind: "embed", model: "embed-b:latest", input: "in/b.txt" },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");

    const run = async (args) => {
      process.argv = [process.execPath, "embed-test.mjs", "--root", root, "--tasks", "tasks.jsonl", "--out", "out", ...args];
      const mod = await import("../src/worker.mjs?embed=" + Date.now() + "-" + Math.random());
      await mod.main();
      process.exitCode = 0;
    };

    await run(["--force"]);
    assert.deepEqual(requests, ["embed-a:latest", "embed-b:latest"]);
    const a1 = JSON.parse(await fs.readFile(path.join(root, "out", "e-a.json"), "utf8"));
    const b1 = JSON.parse(await fs.readFile(path.join(root, "out", "e-b.json"), "utf8"));
    assert.equal(a1.output.vector[0], 1);
    assert.equal(b1.output.vector[0], 2);
    assert.match(a1.input_sha1, /^[0-9a-f]{40}$/);
    assert.notEqual(a1.input_sha1, b1.input_sha1);

    await fs.writeFile(path.join(root, "in", "a.txt"), "alpha input changed", "utf8");
    await run([]);
    assert.deepEqual(requests, ["embed-a:latest", "embed-b:latest", "embed-a:latest"]);
    const a2 = JSON.parse(await fs.readFile(path.join(root, "out", "e-a.json"), "utf8"));
    const b2 = JSON.parse(await fs.readFile(path.join(root, "out", "e-b.json"), "utf8"));
    assert.notEqual(a2.input_sha1, a1.input_sha1);
    assert.equal(b2.input_sha1, b1.input_sha1);
  } finally {
    process.argv = oldArgv;
    if (oldEnv === undefined) delete process.env.OLLAMA_URL;
    else process.env.OLLAMA_URL = oldEnv;
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
});
