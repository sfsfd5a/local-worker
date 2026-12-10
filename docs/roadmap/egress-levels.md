# egress 四档（契约）

> 日期：2026-12-10　｜　状态：字段进契约，实现随 0.5.0 落地
> 依据：笔记 §3.4 四档表 + A 侧边界契约 v0.4 §4.2（白名单构造，禁止序列化后删字段）。

## 1. 档位

| 档 | 出境载荷 | 云端关系 | 适用 |
|---|---|---|---|
| L0 | 无正文、无信号（id / kind / 错误码 / 计数） | `replace` | 默认；`secret` 只能 L0 |
| L1 | L0 + 覆盖率分数 / `qualifier_risk` / `done_reason` / `attempts` | `replace` | 本地跑完但质量存疑 |
| L2 | L1 + 本地 output 全文 | `refine` | 需要云端在草稿上改 |
| L3 | L2 + 原文 | `rewrite_with_source` | 草稿与原文都要 |

## 2. 字段（`out/<id>.json` 的 `meta` 内）

| 字段 | 含义 | 出现时机 |
|---|---|---|
| `provenance` | `local` / `cloud` | 始终 |
| `egress_level` | `L0`–`L3` | 始终（本地写实际使用的档） |
| `supersedes` | 被替换的本地结果的 sha1 | L0/L1 且存在本地草稿 |
| `local_draft_sha1` | 本地草稿的 sha1 | L2/L3 |
| `egress_downgraded` | 降级原因（如 `secret_only_l0`） | 请求档被强制下调时 |

`supersedes` 与 `local_draft_sha1` 二选一，不并存。

## 3. 判定顺序

1. 任务级 `egress_level` 优先；没有则用 CLI `--egress-level`；都没有则 `L0`。
2. `classification === "secret"` 且请求档 > L0 → 强制 L0，记 `egress_downgraded: "secret_only_l0"`。
3. L2/L3 出境前做 leak scan；命中则降到 L1，记 `egress_downgraded: "leak_scan_hit"`。
4. 云端覆盖率低于本地时不自动回退，report 同时记 `local_coverage` 与 `cloud_coverage`。

## 4. 接口

```js
// contracts.mjs
resolveEgressLevel(task, cliLevel) -> { level, downgraded, reason?, requested }
```
- 纯函数、无 I/O；未知档位 `throw TypeError`，不静默回退。
- `buildPayload(task, result, level)` 属于 B 侧出境构造，不在 A 内实现；A 只写字段。

## 5. 验收断言

1. 默认任务：`meta.egress_level === "L0"`，无 `supersedes`、无 `local_draft_sha1`。
2. `classification:"secret"` + `egress_level:"L2"`：落盘为 L0，带 `egress_downgraded`。
3. L2 导入：`meta.local_draft_sha1` 等于本地草稿 sha1，且无 `supersedes`。
4. 未知档位：抛错，不落盘。
