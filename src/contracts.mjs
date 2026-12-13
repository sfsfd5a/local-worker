// 共享契约：各脚本必须用同一张表，否则预检预算会不一致。
// 数值为各模型的"模板基座" token 数（chat 模板本身的开销），单位 tok。
// 未知模型统一用 80，宁严勿宽。
import fs from "node:fs";
import path from "node:path";

export const OVERHEAD = {
  "gpt-oss-20b:4k": 68,
  "gpt-oss-20b:latest": 68,
  "qwen2.5-coder:14b-16k": 30,
  "qwen2.5-coder:14b": 30,
  "qwen3.5:9b": 40,
  "qwen3-vl:8b": 40,
};

// 可选的运行时配置。校准命令会生成 local-worker.config.json；
// 不在仓库里提交，换机器/换模型后重新生成即可。
const CONFIG_PATH = process.env.LW_CONFIG || path.resolve(process.cwd(), "local-worker.config.json");
let USER_CONFIG = {};
try {
  USER_CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
} catch {
  // 没有配置文件时使用下面的默认值，CI 和首次运行都不需要额外文件。
}
if (!USER_CONFIG || typeof USER_CONFIG !== "object" || Array.isArray(USER_CONFIG)) USER_CONFIG = {};

const positive = (v, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

// 安全系数必须在 (0, 1] 内；配置成 1.5 会让预检直接放行超限请求。
const fraction = (v, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : dflt;
};

// 经验比例（同机实测，见 docs/benchmarks.md）：汉字 0.75 tok/字，其他 0.22 tok/字符。
// 校准命令会按当前模型改写这两个值；这是上界估计，用于预检，不用于计费。
export const RATIOS = {
  cjk: positive(USER_CONFIG.token_ratios && USER_CONFIG.token_ratios.cjk, 0.75),
  ascii: positive(USER_CONFIG.token_ratios && USER_CONFIG.token_ratios.ascii, 0.22),
};
export const CONTEXT_SAFETY = fraction(USER_CONFIG.context_safety, 0.9);
export const CHUNK_SAFETY = fraction(USER_CONFIG.chunk_safety, 0.92);

export function modelCalibration(model) {
  return (USER_CONFIG.models && USER_CONFIG.models[model]) || null;
}

export function overheadFor(model) {
  const c = modelCalibration(model);
  return positive(c && c.overhead, OVERHEAD[model] || 80);
}

export function tokenWeight(ch) {
  return ch.codePointAt(0) > 0x2e80 ? RATIOS.cjk : RATIOS.ascii;
}

export function estTokens(s) {
  let sum = 0;
  for (const ch of s) sum += tokenWeight(ch);
  return Math.ceil(sum);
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

// 任务级 required 与 JSON Schema required 合并。
// 只写 schema.required 的用户也应该得到必填字段校验，而不是静默跳过。
export function requiredFieldsFor(task) {
  const schemaRequired = task && task.schema && Array.isArray(task.schema.required)
    ? task.schema.required
    : [];
  const taskRequired = task && Array.isArray(task.required) ? task.required : [];
  return [...new Set([...taskRequired, ...schemaRequired])];
}

export const POINTS_MAX_CHARS = 80;

// points 不是普通字符串字段：数组长度、每项独立性和是否被拼接，
// 都必须单独校验，否则"一个字符串装 5 条要点"仍会被判合法。
export function validatePoints(output, maxChars = POINTS_MAX_CHARS) {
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
    if (chars > maxChars) {
      errors.push({ field: "points", code: "points_too_long", chars, maxChars,
        message: "points[" + i + "] " + chars + " 字，超过 " + maxChars + " 字" });
    }
    if (text.includes("','") || text.includes("\n") || text.includes('summary":"') || text.includes('{"')) {
      errors.push({ field: "points", code: "points_concat",
        message: "points[" + i + "] 含拼接/嵌套内容，可能把多条要点塞进一项" });
    }
  }
  return errors;
}

export function validateOutput(task, output, opts = {}) {
  const limits = Object.prototype.hasOwnProperty.call(opts, "limits") ? opts.limits : outputLimitFor(task);
  const pointsMax = opts.pointsMax || POINTS_MAX_CHARS;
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
      (requiredFieldsFor(task).includes("points") || (output && "points" in output))) {
    errors.push(...validatePoints(output, pointsMax));
  }

  return { ok: errors.length === 0, errors };
}

// 放宽契约只抬高已有上限，不新增字段；用于“先放宽、再重排、最后云端”中的第一档。
export function relaxedLimitsFor(task, { summary = 90 } = {}) {
  const limits = outputLimitFor(task);
  if (!limits) return null;
  const out = { ...limits };
  if (typeof out.summary === "number") out.summary = Math.max(out.summary, summary);
  return out;
}

export function validateOutputRelaxed(task, output, { summary = 90, points = 180 } = {}) {
  return validateOutput(task, output, {
    limits: relaxedLimitsFor(task, { summary }),
    pointsMax: points,
  });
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

// ── egress 四档（0.5.0） ──────────────────────────────────
// 默认 L0；任务级 egress_level 优先于 CLI；secret 只能 L0。
export const EGRESS_LEVELS = ["L0", "L1", "L2", "L3"];

export function resolveEgressLevel(task, cliLevel) {
  const requested = String((task && task.egress_level) || cliLevel || "L0").toUpperCase();
  if (!EGRESS_LEVELS.includes(requested)) throw new TypeError("未知 egress_level: " + requested);
  const cls = (task && task.classification) || "secret";
  if (cls === "secret" && requested !== "L0") {
    return { level: "L0", downgraded: true, reason: "secret_only_l0", requested };
  }
  return { level: requested, downgraded: false, requested };
}

// ── 云端门禁（0.4.1） ───────────────────────────────────────
// 所有云端入口（fallback.mjs、cloud-fallback.example.mjs、未来的插件）都必须调用本函数，
// 而不是各自判断。默认拒绝：没有显式 cloud_allowed=true 就不放行。
export const CLASS_RANK = { public: 0, internal: 1, secret: 2 };

export function assertCloudAllowed(task, approval, sha, policy, opts = {}) {
  if (!task || task.cloud_allowed !== true) {
    return { ok: false, code: "cloud_not_allowed", reason: "任务未声明 cloud_allowed=true" };
  }
  if (approval) {
    const scope = approval.scope || "task";
    if (scope === "task") {
      if (approval.id !== task.id) {
        return { ok: false, code: "approval_scope_mismatch", reason: "审批记录与任务 id 不符" };
      }
      if (!sha || !approval.sha1 || approval.sha1 !== sha) {
        return { ok: false, code: "approval_scope_mismatch", reason: "审批绑定的输入哈希与当前内容不符" };
      }
    } else if (scope === "batch") {
      if (!approval.batch || !task.batch || approval.batch !== task.batch) {
        return { ok: false, code: "approval_scope_mismatch", reason: "批次审批与任务 batch 不符" };
      }
      if (approval.sha1 && sha && approval.sha1 !== sha) {
        return { ok: false, code: "approval_scope_mismatch", reason: "批次审批绑定的哈希与当前输入不符" };
      }
    } else if (scope === "class") {
      if (!approval.classification || approval.classification !== (task.classification || "secret")) {
        return { ok: false, code: "approval_scope_mismatch", reason: "分类审批与任务分类不符" };
      }
    } else {
      return { ok: false, code: "approval_scope_invalid", reason: "未知的审批 scope: " + scope };
    }
    if (approval.expires_at && Date.parse(approval.expires_at) < Date.now()) {
      return { ok: false, code: "approval_expired", reason: "审批已过期" };
    }
    if (approval.kind && approval.kind !== task.kind) {
      return { ok: false, code: "approval_scope_mismatch", reason: "审批绑定的 kind 与任务不符" };
    }
    if ((task.classification || "secret") === "secret" && scope !== "task") {
      return { ok: false, code: "secret_needs_approval", reason: "secret 只接受逐任务审批" };
    }
    return { ok: true, via: "approval", approval };
  }
  if ((task.classification || "secret") === "secret") {
    return { ok: false, code: "secret_needs_approval", reason: "secret 任务需要逐条审批记录" };
  }
  if (policy) {
    const cls = task.classification || "secret";
    const classes = Array.isArray(policy.allowed_classes) ? policy.allowed_classes : [];
    const prefixes = Array.isArray(policy.path_prefixes) ? policy.path_prefixes : [];
    const kinds = Array.isArray(policy.allowed_kinds) ? policy.allowed_kinds : ["summary", "translate", "rewrite"];
    if (!kinds.includes(task.kind)) {
      return { ok: false, code: "policy_kind_denied", reason: "策略不允许该任务类型: " + task.kind };
    }
    const byteLimit = (policy.bytes_by_kind && policy.bytes_by_kind[task.kind]) || policy.max_bytes_per_task || 0;
    if (byteLimit && Number.isFinite(opts.bytes) && opts.bytes > byteLimit) {
      return { ok: false, code: "policy_byte_limit", reason: "任务 " + opts.bytes + " 字节，超过上限 " + byteLimit, needed_bytes: opts.bytes, limit: byteLimit };
    }
    if (!classes.includes(cls)) {
      return { ok: false, code: "policy_class_denied", reason: "策略不允许该分类: " + cls };
    }
    if (prefixes.length && !prefixes.some((p) => String(task.input || "").startsWith(p))) {
      return { ok: false, code: "policy_path_denied", reason: "策略不允许该路径: " + (task.input || "") };
    }
    if (policy.expires_at && Date.parse(policy.expires_at) < Date.now()) {
      return { ok: false, code: "policy_expired", reason: "策略已过期" };
    }
    return { ok: true, via: "policy", policy };
  }
  return { ok: false, code: "policy_not_covered", reason: "无逐条审批，也没有覆盖该任务的策略" };
}
