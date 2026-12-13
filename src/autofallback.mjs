// autofallback.mjs - 自动入队的唯一决策点：policy + 审批 + 预算，三道全过才 auto=true。
// 它不调用云端；真正的调用在 cloud-executor.mjs。默认关。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { assertCloudAllowed, estTokens } from "./contracts.mjs";
import { resolveApproval } from "./approvals.mjs";

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");

export function autoConfig(policy) {
  const af = policy && policy.auto_fallback;
  return {
    enabled: !!(af && af.enabled === true),
    budget_tokens: Number(af && af.budget_tokens) || 0,
    max_tasks: Number(af && af.max_tasks) || 0,
    require_approval: !(af && af.require_approval === false),
  };
}

// entries 是 fallback.jsonl 的条目；tasksById 用于取任务与输入。
// 返回带 auto / auto_reason / est_cloud_tokens 的新数组，不修改入参。
export async function decorateAutoFallback(entries, {
  root = ".", tasksById = {}, approvalsDir = null, policy = null, budgetTokens = 0, maxTasks = 0,
} = {}) {
  const cfg = autoConfig(policy);
  const dir = approvalsDir || path.join(path.resolve(root), "approvals");
  const budget = Number(budgetTokens) || cfg.budget_tokens || 0;
  const cap = Number(maxTasks) || cfg.max_tasks || 0;
  const out = [];
  let used = 0;
  for (const e of entries || []) {
    const task = tasksById[e.id] || null;
    const rec = { ...e };
    const block = (code, reason) => ({ ...rec, auto: false, auto_reason: code, auto_detail: reason || null, est_cloud_tokens: 0 });
    if (!cfg.enabled) { out.push(block("disabled", "auto_fallback 未启用")); continue; }
    if (!task) { out.push(block("task_missing", "找不到任务 " + e.id)); continue; }
    if (e.executed === false) { out.push(block("not_executed", "熔断未执行，B 不得补位")); continue; }
    if (task.cloud_allowed !== true) { out.push(block("cloud_not_allowed", "任务未声明 cloud_allowed=true")); continue; }
    let text = "";
    try {
      const p = e.stage === "merge" && e.merge_input_path ? e.merge_input_path : task.input;
      text = await fs.readFile(path.resolve(root, p), "utf8");
    } catch {
      out.push(block("input_missing", "读取不到输入")); continue;
    }
    // 审批绑定的是原任务输入哈希，与 fallback.mjs --import 保持一致。
    let sha = null;
    try { sha = sha1(await fs.readFile(path.resolve(root, task.input), "utf8")); } catch { /* 无输入 */ }
    const approval = await resolveApproval(dir, task);
    if (cfg.require_approval && !approval) { out.push(block("pending_approval", "没有有效审批")); continue; }
    const gate = assertCloudAllowed(task, approval, sha, policy, { bytes: e.bytes || Buffer.byteLength(text, "utf8") });
    if (!gate.ok) { out.push(block(gate.code, gate.reason)); continue; }
    const est = estTokens(text) + Number(task.params?.num_predict || 900);
    if (budget && used + est > budget) { out.push(block("budget_exceeded", "预算 " + budget + " tokens 不足")); continue; }
    if (cap && out.filter((x) => x.auto).length >= cap) { out.push(block("max_tasks", "超过 max_tasks " + cap)); continue; }
    used += est;
    out.push({ ...rec, auto: true, auto_reason: gate.via === "approval" ? "approval" : "policy", auto_detail: null, est_cloud_tokens: est });
  }
  return out;
}
