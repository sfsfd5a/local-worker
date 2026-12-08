// 共享契约：各脚本必须用同一张表，否则预检预算会不一致。
// 数值为各模型的"模板基座" token 数（chat 模板本身的开销），单位 tok。
// 未知模型统一用 80，宁严勿宽。
export const OVERHEAD = {
  "gpt-oss-20b:4k": 68,
  "gpt-oss-20b:latest": 68,
  "qwen2.5-coder:14b-16k": 30,
  "qwen2.5-coder:14b": 30,
  "qwen3.5:9b": 40,
  "qwen3-vl:8b": 40,
};

// 经验比例（同机实测，见 docs/benchmarks.md）：汉字 0.75 tok/字，其他 0.22 tok/字符。
// 这是上界估计，用于预检，不用于计费。
export function estTokens(s) {
  let cjk = 0, other = 0;
  for (const ch of s) {
    if (ch.codePointAt(0) > 0x2e80) cjk++; else other++;
  }
  return Math.ceil(cjk * 0.75 + other * 0.22);
}

// 输出长度契约：按 Unicode 码点计数，避免 emoji/代理对被算成 2 个字符。
// 任务可用 limits 覆盖，例如 { summary: 60 } 或 { text: 150 }。
export const OUTPUT_LIMITS = {
  summary: { summary: 60 },
  rewrite: { text: 150 },
};

export function charCount(s) {
  return Array.from(String(s)).length;
}

export function outputLimitFor(task) {
  if (task && task.limits === null) return null;
  if (task && task.limits && typeof task.limits === "object") return task.limits;
  return (task && OUTPUT_LIMITS[task.kind]) || null;
}

export const POINTS_MAX_CHARS = 80;

// points 不是普通字符串字段：数组长度、每项独立性和是否被拼接，
// 都必须单独校验，否则"一个字符串装 5 条要点"仍会被判合法。
export function validatePoints(output) {
  const points = output ? output.points : undefined;
  const errors = [];
  if (!Array.isArray(points)) {
    errors.push({ field: "points", code: "points_not_array", message: "points 必须是数组" });
    return errors;
  }
  if (points.length < 2 || points.length > 5) {
    errors.push({ field: "points", code: "points_count", message: "points 必须是 2–5 条，实际 " + points.length });
  }
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (typeof p !== "string") {
      errors.push({ field: "points", code: "points_not_string", message: "points[" + i + "] 不是字符串" });
      continue;
    }
    const text = p.trim();
    if (!text) {
      errors.push({ field: "points", code: "points_empty", message: "points[" + i + "] 为空" });
      continue;
    }
    const chars = charCount(text);
    if (chars > POINTS_MAX_CHARS) {
      errors.push({ field: "points", code: "points_too_long", chars, maxChars: POINTS_MAX_CHARS,
        message: "points[" + i + "] " + chars + " 字，超过 " + POINTS_MAX_CHARS + " 字" });
    }
    if (text.includes("','") || text.includes("\n") || text.includes('summary":"') || text.includes('{"')) {
      errors.push({ field: "points", code: "points_concat",
        message: "points[" + i + "] 含拼接/嵌套内容，可能把多条要点塞进一项" });
    }
  }
  return errors;
}

export function validateOutput(task, output) {
  const limits = outputLimitFor(task);
  const errors = [];
  if (limits) for (const [field, maxChars] of Object.entries(limits)) {
    const value = output ? output[field] : undefined;
    if (typeof value !== "string") {
      errors.push({ field, code: "missing_text", message: "字段 " + field + " 不是字符串" });
      continue;
    }
    const chars = charCount(value);
    if (chars > maxChars) {
      errors.push({ field, code: "too_long", chars, maxChars,
        message: field + " " + chars + " 字，超过 " + maxChars + " 字上限" });
    }
  }
  if (task && task.kind === "summary" &&
      ((task.required || []).includes("points") || (output && "points" in output))) {
    errors.push(...validatePoints(output));
  }
  return { ok: errors.length === 0, errors };
}

// 限定词保真：压缩时最容易被"优化"掉的是概率、条件与适用范围。
// 这里的检测只做报告标记，不直接判失败；是否重试由编排层决定。
export const QUALIFIER_RULE = "保留原文的限定词、概率、条件和适用范围（可能/通常/往往/有时/不一定/取决于/在……情况下）。不得把概率或条件改成绝对结论，不得删除限定词；压缩时先删例子和重复，不删限定词。";
export const QUALIFIER_HEDGES = ["可能","通常","往往","常常","有时","偶尔","不一定","取决于","建议","应当","应该","大约","左右","至少","部分","某些","相对","未必","容易","倾向于","原则上","视情况"];
export const QUALIFIER_ABSOLUTES = ["一定","必然","总是","所有","完全","绝不","永远","肯定"];

export function qualifierRuleFor(task) {
  if (!task || task.preserveQualifiers === false) return "";
  return task.kind === "rewrite" || task.kind === "summary" ? QUALIFIER_RULE : "";
}

export function withQualifierRule(task, system) {
  const rule = qualifierRuleFor(task);
  const base = system ? String(system) : "";
  if (!rule || base.includes(rule)) return base;
  return base ? base + "\n\n" + rule : rule;
}

export function qualifierRisk(input, output) {
  const src = String(input ?? "");
  const out = String(output ?? "");
  const inHedges = QUALIFIER_HEDGES.filter((w) => src.includes(w));
  const outHedges = QUALIFIER_HEDGES.filter((w) => out.includes(w));
  // 先遮蔽"不一定/未必"这类否定限定词，避免把其中的"一定"误判成新增绝对结论。
  const absoluteScan = out.replace(/不一定|未必|不总是|不都|不全是/g, " ");
  const addedAbsolutes = QUALIFIER_ABSOLUTES.filter((w) => absoluteScan.includes(w) && !src.includes(w));
  const reasons = [];
  if (inHedges.length && !outHedges.length) reasons.push("hedges_lost");
  if (addedAbsolutes.length) reasons.push("absolute_added");
  return { risk: reasons.length > 0, reasons, inHedges, outHedges, addedAbsolutes };
}
