// repair.mjs - 长度超限的三种处置策略。
// 顺序由 --repair 决定，例如 relax,reformat,cloud：
//   relax    放宽上限（summary / points）后接受，不重调模型
//   reformat 用纠正指令重试，仍按严格上限验收
//   cloud    本地不再修，留给 fallback.jsonl 的云端补位队列
// 未指定时保持旧行为：只重排（reformat），不放松契约。
export const REPAIR_STRATEGIES = ["relax", "reformat", "cloud"];
export const DEFAULT_RELAX = { summary: 90, points: 180 };

export function parseRepair(value) {
  const chain = [];
  for (const raw of String(value || "").split(",")) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    if (!REPAIR_STRATEGIES.includes(name)) {
      throw new Error("未知 repair 策略: " + name + "（可选 " + REPAIR_STRATEGIES.join("/") + "）");
    }
    if (!chain.includes(name)) chain.push(name);
  }
  return chain.length ? chain : ["reformat"];
}

export function repairPlan(value) {
  const chain = Array.isArray(value) ? value.slice() : parseRepair(value);
  const relaxAt = chain.indexOf("relax");
  const reformatAt = chain.indexOf("reformat");
  return {
    chain,
    relax: relaxAt >= 0,
    reformat: reformatAt >= 0,
    cloud: chain.includes("cloud"),
    // relax 排在 reformat 前面就先放宽；排在后面则先重试、最后才放宽。
    relaxBeforeReformat: relaxAt >= 0 && (reformatAt < 0 || relaxAt < reformatAt),
  };
}

// 只有“长度超限”能放宽；points 数量、拼接、缺字段等结构性错误不在此列。
export function canRelax(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return false;
  return errors.every((e) => e && (e.code === "too_long" || e.code === "points_too_long"));
}
