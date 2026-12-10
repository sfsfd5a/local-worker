// circuit-breaker.mjs - 熔断：连续失败止损。纯逻辑，无 I/O、无网络，now 可注入。
// 个人档默认阈值 3（平台常用 5）；冷却后进入 half_open，只放一条试探。
export const CLOSED = "closed";
export const OPEN = "open";
export const HALF_OPEN = "half_open";

export function createBreaker({ threshold = 3, cooldownMs = 30 * 60_000, now = Date.now } = {}) {
  if (!Number.isInteger(threshold) || threshold < 1) throw new TypeError("threshold 必须是 >= 1 的整数");
  if (!Number.isFinite(cooldownMs) || cooldownMs < 0) throw new TypeError("cooldownMs 必须是非负数");

  let state = CLOSED;
  let consecutive = 0;
  let trips = 0;
  let openedAt = null;
  let lastCode = null;
  let probing = false;

  function snapshot() {
    return { state, consecutive, threshold, trips,
      opened_at: openedAt === null ? null : new Date(openedAt).toISOString(),
      last_code: lastCode, cooldown_ms: cooldownMs };
  }

  function trip(code) {
    state = OPEN; openedAt = now(); trips += 1; probing = false;
    if (code !== undefined) lastCode = code === null ? null : String(code);
    return snapshot();
  }

  return {
    // 记一条结果；返回快照。open 状态下不叠加计数（未冷却前不重复触发）。
    record(ok, code) {
      if (state === HALF_OPEN) {
        if (ok) { state = CLOSED; consecutive = 0; openedAt = null; probing = false; }
        else trip(code);
        return snapshot();
      }
      if (state === OPEN) return snapshot();
      if (ok) { consecutive = 0; return snapshot(); }
      consecutive += 1;
      if (code !== undefined) lastCode = code === null ? null : String(code);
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
    reset() { state = CLOSED; consecutive = 0; trips = 0; openedAt = null; lastCode = null; probing = false; return snapshot(); },
  };
}
