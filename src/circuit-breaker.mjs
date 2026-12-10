// circuit-breaker.mjs - 熔断：连续失败止损。纯逻辑，无 I/O、无网络，now 可注入。
// 个人档默认阈值 3（平台常用 5）；冷却后进入 half_open，只放一条试探。
// 只有模型/环境级故障（timeout / network / 5xx / 429 / oom）计入计数；
// 任务级问题（context_overflow / schema_invalid / input_missing / model_missing）不计入，
// 否则连续几条超长任务就会把整批停掉。
export const CLOSED = "closed";
export const OPEN = "open";
export const HALF_OPEN = "half_open";

export const COUNTABLE_CODES = new Set(["timeout", "network", "http_429", "http_500", "http_502", "http_503", "oom"]);

export function isCountableFailure(code) {
  return COUNTABLE_CODES.has(String(code || "").toLowerCase());
}

export function createBreaker({ threshold = 3, cooldownMs = 30 * 60_000, now = Date.now } = {}) {
  if (!Number.isInteger(threshold) || threshold < 1) throw new TypeError("threshold 必须是 >= 1 的整数");
  if (!Number.isFinite(cooldownMs) || cooldownMs < 0) throw new TypeError("cooldownMs 必须是非负数");

  let state = CLOSED;
  let consecutive = 0;
  let trips = 0;
  let openedAt = null;
  let lastCode = null;
  let notCounted = 0;
  let probing = false;

  function snapshot() {
    return { state, consecutive, threshold, trips,
      opened_at: openedAt === null ? null : new Date(openedAt).toISOString(),
      last_code: lastCode, not_counted: notCounted, cooldown_ms: cooldownMs };
  }

  function trip(code) {
    state = OPEN; openedAt = now(); trips += 1; probing = false;
    if (code !== undefined && code !== null) lastCode = String(code);
    return snapshot();
  }

  return {
    // ok=false 时只有 countable 的失败才累加连续计数；任务级失败只更新 last_code。
    // 兼容旧写法：第二个参数传字符串等价于 { code }。
    record(ok, opts = {}) {
      const { code = null, countable = true } = typeof opts === "string" ? { code: opts } : opts;
      if (state === HALF_OPEN) {
        if (ok) { state = CLOSED; consecutive = 0; openedAt = null; probing = false; }
        else if (countable) trip(code);
        else { probing = false; if (code !== null) lastCode = String(code); }
        return snapshot();
      }
      if (state === OPEN) return snapshot();
      if (ok) { consecutive = 0; return snapshot(); }
      if (code !== null) lastCode = String(code);
      if (!countable) { notCounted += 1; return snapshot(); }
      consecutive += 1;
      if (consecutive >= threshold) trip(code);
      return snapshot();
    },
    // 是否可以继续执行：closed 是；open 冷却后转 half_open 并放行一次试探；half_open 只放一次。
    allow() {
      if (state === CLOSED) return true;
      if (state === OPEN) {
        if (now() - openedAt >= cooldownMs) { state = HALF_OPEN; probing = true; return true; }
        return false;
      }
      if (state === HALF_OPEN) { if (probing) return false; probing = true; return true; }
      return false;
    },
    state: snapshot,
    reset() { state = CLOSED; consecutive = 0; trips = 0; openedAt = null; lastCode = null; notCounted = 0; probing = false; return snapshot(); },
  };
}
