// semantic-audit.mjs - 语义三态：pass / fail / unchecked。
// 只读任务里的 expected（事实、限定词、禁用表达），没有 expected 一律 unchecked。
// 默认不阻塞；strict 由调用方决定是否计入失败。
import { scoreCase } from "./eval.mjs";

export const PASS = "pass";
export const FAIL = "fail";
export const UNCHECKED = "unchecked";

export function hasExpectations(task) {
  const e = task && task.expected;
  if (!e || typeof e !== "object") return false;
  return ["facts", "may", "qualifiers", "forbidden"].some((k) => {
    const v = e[k];
    return Array.isArray(v) ? v.length > 0 : v != null;
  });
}

export function auditSemantic(task, result) {
  if (!result || result.status !== "ok") {
    return { status: UNCHECKED, reason: "not_ok" };
  }
  if (!hasExpectations(task)) {
    return { status: UNCHECKED, reason: "no_expected" };
  }
  const s = scoreCase(task, result);
  if (s.unchecked) {
    return { status: UNCHECKED, reason: "no_must_facts", checked: false, coverage: null };
  }
  return {
    status: s.passed ? PASS : FAIL,
    reason: s.unchecked ? "no_must_facts" : (s.passed ? null : "threshold"),
    checked: !s.unchecked,
    coverage: s.coverage,
    missing_facts: s.missingFacts,
    missing_qualifiers: s.missingQualifiers,
    forbidden: s.forbidden,
  };
}

export function countSemantic(audits) {
  const out = { pass: 0, fail: 0, unchecked: 0 };
  for (const a of audits || []) {
    if (!a || !a.status) continue;
    out[a.status] = (out[a.status] || 0) + 1;
  }
  return out;
}
