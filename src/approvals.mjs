// approvals.mjs - 审批与 policy 的唯一读取入口。
// fallback.mjs、orchestrator.mjs、cloud-executor.mjs 共用，避免三处各写一套。
import fs from "node:fs/promises";
import path from "node:path";
import { verifyApproval } from "./audit.mjs";

export async function readJson(p, dflt = null) {
  try { return JSON.parse(await fs.readFile(p, "utf8")); } catch { return dflt; }
}

export async function resolveApproval(approvalsDir, task) {
  if (!task || !task.id) return null;
  const candidates = [
    path.join(approvalsDir, task.id + ".json"),
    task.batch ? path.join(approvalsDir, "batch-" + task.batch + ".json") : null,
    path.join(approvalsDir, "class-" + (task.classification || "secret") + ".json"),
  ].filter(Boolean);
  for (const p of candidates) {
    const rec = await readJson(p, null);
    if (!rec) continue;
    if (await verifyApproval(approvalsDir, rec)) return rec;
  }
  return null;
}

// policy 必须同时存在且 enabled=true，并显式传 allowPolicy，才生效。
export async function loadPolicy({ root = ".", policyPath = null, allowPolicy = false } = {}) {
  const p = policyPath ? path.resolve(root, policyPath) : path.join(path.resolve(root), "approvals", "policy.json");
  const raw = await readJson(p, null);
  if (!allowPolicy || !raw || raw.enabled !== true) return null;
  return raw;
}
