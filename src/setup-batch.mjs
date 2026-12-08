import fs from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(".");
const IN = path.join(ROOT, "in");

// 换模型只需改这三个环境变量，不用动代码。
const M_TEXT = process.env.MODEL_TEXT || "gpt-oss-20b:4k";
const M_CODE = process.env.MODEL_CODE || "qwen2.5-coder:14b-16k";
const M_EMBED = process.env.MODEL_EMBED || "bge-m3:latest";
await fs.mkdir(IN, { recursive: true });

const pool = [
  "上下文窗口决定了单次请求能携带多少 token。当系统提示、工具定义与历史记录之和超过窗口时，服务端会直接拒绝请求，并给出请求与可用上下文的精确数字。工程上应据此做切块，而不是按字符数拍脑袋。",
  "模型切换的代价主要来自显存。两个十吉字节的模型无法同时驻留在十二吉字节的显卡上，每次切换都要重新加载权重；把同一模型的任务集中处理，可以把切换次数从任务数降到模型数。",
  "批量任务的价值在于机械重复的部分完全不需要人来判断。只要契约明确、输出可校验，几百条改写或翻译的边际成本几乎为零，真正贵的是设计契约与验收标准的那几个小时。",
  "日志不是越多越好。每条日志都应该能回答一个问题：出事时它能否把定位范围缩小一半。带请求标识、阶段标记与耗时的三行日志，通常比两百行调试输出更有用。",
  "缓存失效比缓存命中更难设计。常见错误是只设过期时间，不考虑写入顺序，于是旧值可能覆盖新值。正确做法是给每次写入一个单调递增的版本号，读取时比较版本而不是时间。",
  "数据库索引不是越多越快。每个二级索引都会拖慢写入，并占用额外空间；对低选择性的列建索引，优化器往往干脆不用它。评估索引应该看它能否把扫描行数降低一个数量级。",
  "测试的价值取决于它失败时你有多相信它。一个偶尔失败的测试会训练团队忽略红色结果，这比没有测试更糟。因此先修不稳定测试，再谈覆盖率。",
  "网络超时应该分层设置。连接超时、首字节超时与整体超时对应不同的故障模式；只设一个总超时，会把慢但正常的请求和已经死掉的连接混为一谈。",
  "电源管理对性能的影响常被低估。笔记本在电池模式下会限制持续功耗，同一段推理代码插电与不插电可能差出一半速度，因此任何基准测试都要记录供电状态。",
  "编译器优化与可观测性存在张力。过度内联会让性能剖析的调用栈失去意义，因此在做性能归因时应关闭部分优化，再用生产配置复核结论。",
  "内存泄漏在长时间运行的服务里比崩溃更难查。堆快照要对比两个时间点才有意义，单张快照只能告诉你谁占得多，不能告诉你谁在增长。",
  "并发不等于并行。异步 IO 适合等待密集的任务，CPU 密集的任务在单线程事件循环里只会互相拖慢；把两者混在一个进程里，延迟的尾部会明显变差。",
  "文档的价值在于它是唯一能跨越人员变动的接口说明。注释解释为什么，文档解释怎么用；两者混写的结果通常是既没人更新注释，也没人相信文档。",
  "监控指标要能对应到用户感受。CPU 使用率高不一定意味着用户受影响，而首屏时间变慢一定会。选择指标时先问：它变差时，用户会先抱怨什么。",
  "版本升级的风险集中在隐式契约上。语义化版本只约束公开 API，运行时行为、默认配置与错误码的变化常常不在承诺范围内，升级前应读变更日志而不是只看版本号。",
  "数据备份的关键不是备份频率，而是恢复演练。没有演练过的备份，在真正需要时往往缺少依赖、证书或配置，恢复时间会远超预期。",
  "权限设计应默认拒绝。白名单维护成本高，但黑名单永远漏；把默认放行改成默认拒绝，虽然初期会暴露大量隐藏依赖，却能在之后避免整类越权问题。",
  "批处理脚本最重要的是可重入。中断后能安全重跑，比跑得快更重要；为此需要幂等写入、断点记录与明确的完成标记，而不是靠人记住跑到哪了。",
];

const SUMMARY_SCHEMA = {
  type: "object",
  properties: { summary: { type: "string" }, points: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 5 } },
  required: ["summary", "points"], additionalProperties: false,
};
const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "request_changes"] },
    issues: { type: "array", items: { type: "object", properties: {
      line: { type: "integer" }, severity: { type: "string", enum: ["high", "medium", "low"] },
      issue: { type: "string" }, fix: { type: "string" } }, required: ["line", "severity", "issue"], additionalProperties: false } },
  },
  required: ["verdict", "issues"], additionalProperties: false,
};

const tasks = [];
const write = async (name, text) => { await fs.writeFile(path.join(IN, name), text, "utf8"); return "in/" + name; };

// 80 摘要（含 6 篇超长，用来触发切块）
for (let i = 0; i < 80; i++) {
  const ids = [i % 18, (i * 5 + 3) % 18, (i * 11 + 7) % 18, (i * 7 + 1) % 18];
  let body = ids.map((k) => pool[k]).join("\n\n");
  if (i < 6) {
    const reps = 34 + i;
    const parts = [];
    for (let r = 0; r < reps; r++) parts.push("第 " + (r + 1) + " 节。 " + ids.map((k) => pool[(k + r) % 18]).join(" "));
    body = parts.join("\n\n");
  }
  const id = "bs-" + String(i + 1).padStart(3, "0");
  const p = await write(id + ".txt", body);
  tasks.push({ id, kind: "summary", model: M_TEXT, input: p,
    system: "你是中文技术编辑。只输出 JSON：summary 不超过 60 字，points 给 3 条要点。",
    format: "json", schema: SUMMARY_SCHEMA, required: ["summary", "points"],
    limits: { summary: 60 },
    params: { num_predict: 900, temperature: 0 }, think: "low" });
}

// 20 翻译
for (let i = 0; i < 20; i++) {
  const id = "bt-" + String(i + 1).padStart(3, "0");
  const text = "把下面这段中文译成英文，保留技术术语，不要加解释。\n\n" + pool[(i * 3) % 18];
  const p = await write(id + ".txt", text);
  tasks.push({ id, kind: "translate", model: M_TEXT, input: p, params: { num_predict: 1200, temperature: 0 }, think: "low" });
}

// 20 改写
for (let i = 0; i < 20; i++) {
  const id = "bw-" + String(i + 1).padStart(3, "0");
  const text = "把下面这段改写成面向初学者的口语化说明，不超过 150 字。\n\n" + pool[(i * 7 + 2) % 18];
  const p = await write(id + ".txt", text);
  tasks.push({ id, kind: "rewrite", model: M_TEXT, input: p, limits: { text: 150 },
    params: { num_predict: 1000, temperature: 0 }, think: "low" });
}

// 4 个内联的待评审代码模板（原始 bug 都是刻意埋的）。
// 用 String.raw 保留正则里的反斜杠，避免模板字面量把 \d 吃掉。
const TEMPLATES = [
String.raw`function sumPrices(items) {
  return items.reduce((acc, it) => acc + it.price);
}

function pageSlice(list, page, size) {
  const start = page * size;
  return list.slice(start, start + size - 1);
}

async function loadAll(ids) {
  const out = [];
  ids.forEach(async (id) => {
    const r = await fetch('/api/item/' + id);
    out.push(await r.json());
  });
  return out;
}

module.exports = { sumPrices, pageSlice, loadAll };`,

String.raw`const cache = new Map();

async function getUser(id) {
  if (cache.has(id)) return cache.get(id);
  const res = await fetch('/users/' + id);
  const user = await res.json();
  cache.set(id, user);
  return user;
}

function isSameUser(a, b) {
  return a.id == b.id && a.name == b.name;
}

function retry(fn, times) {
  for (let i = 0; i < times; i++) {
    try { return fn(); } catch (e) { }
  }
}

module.exports = { getUser, isSameUser, retry };`,

String.raw`function parseRange(header, total) {
  const m = /bytes=(\d+)-(\d*)/.exec(header);
  if (!m) return { start: 0, end: total };
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : total;
  return { start, end };
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i <= arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function debounce(fn, wait) {
  let t;
  return function () {
    clearTimeout(t);
    t = setTimeout(fn, wait);
  };
}

module.exports = { parseRange, chunk, debounce };`,

String.raw`class Pool {
  constructor(size) { this.size = size; this.free = []; this.busy = 0; }
  async acquire() {
    if (this.free.length) return this.free.pop();
    if (this.busy < this.size) { this.busy++; return this.create(); }
    while (this.busy >= this.size) await new Promise(r => setTimeout(r, 10));
    return this.acquire();
  }
  release(conn) { this.free.push(conn); }
  create() { return { id: Math.random() }; }
}

async function withPool(pool, fn) {
  const c = await pool.acquire();
  const r = await fn(c);
  pool.release(c);
  return r;
}

module.exports = { Pool, withPool };`,
];

// 60 代码评审：4 个内联模板 × 15 个变体
const templates = TEMPLATES;
const names = ["items", "list", "size", "page", "start", "ids", "cache", "header", "total", "arr", "fn", "conn", "pool", "user"];
let rc = 0;
for (let t = 0; t < 4; t++) {
  for (let v = 0; v < 15; v++) {
    rc++;
    let code = templates[t];
    for (const nm of names) {
      const re = new RegExp("\\b" + nm + "\\b", "g");
      code = code.replace(re, nm + "_v" + v);
    }
    code = code.replace(/\b(10|200|1000)\b/g, String(10 + v));
    code = code + "\n\n// variant " + v;
    const id = "br-" + String(rc).padStart(3, "0");
    const p = await write(id + ".js", code);
    tasks.push({ id, kind: "review", model: M_CODE, input: p,
      system: "你是严格的代码评审员。逐条指出真实缺陷（不要风格意见），给出所在行号与修复建议。只输出 JSON。",
      format: "json", schema: REVIEW_SCHEMA, required: ["verdict", "issues"],
      params: { num_predict: 1200, temperature: 0 } });
  }
}

// 20 嵌入
for (let i = 0; i < 20; i++) {
  const id = "be-" + String(i + 1).padStart(3, "0");
  const p = await write(id + ".txt", pool[(i * 5 + 4) % 18] + " " + pool[(i * 3 + 11) % 18]);
  tasks.push({ id, kind: "embed", model: M_EMBED, input: p });
}

await fs.writeFile(path.join(ROOT, "tasks-batch.jsonl"), tasks.map((t) => JSON.stringify(t)).join("\n") + "\n", "utf8");
console.log("tasks:", tasks.length, "summary:", 80, "translate:", 20, "rewrite:", 20, "review:", rc, "embed:", 20);
console.log("models:", "text=" + M_TEXT, "code=" + M_CODE, "embed=" + M_EMBED);
console.log("done. next: node src/orchestrator.mjs --tasks tasks-batch.jsonl --out out-batch");
