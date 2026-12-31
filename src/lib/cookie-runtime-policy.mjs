/**
 * src/lib/cookie-runtime-policy.mjs
 *
 * Layer-0 Pure SSOT Runtime Policy for Adaptive 1..N Multi-Cookie Pools (`0` imports, `0` I/O):
 * - Canonical Auto Adaptive (`null`) vs Manual (`[1..20]`) per-cookie shard cap bounds
 * - Anti-ban recommended IP concurrency threshold (`> 4` IPs per cookie warning)
 * - Zone-A WWW Auth AIMD concurrency & RPS policy, graduated 429 & soft-block cooldown ladders
 */

export const DEFAULT_GUARD_TTL_MS = 2_500;
export const AUTO_ADAPTIVE_SHARDS_PER_COOKIE = null;
export const MANUAL_SHARDS_PER_COOKIE_MIN = 1;
export const MANUAL_SHARDS_PER_COOKIE_MAX = 20;
export const MANUAL_SHARDS_PER_COOKIE_BOUNDS = Object.freeze([
  MANUAL_SHARDS_PER_COOKIE_MIN,
  MANUAL_SHARDS_PER_COOKIE_MAX
]);
export const ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE = 4;

export const WWW_AUTH_AIMD_PROFILE = Object.freeze({
  start: 1,
  min: 1,
  max: 2
});

export const AIMD_RPS_POLICY = Object.freeze({
  minRps: 0.25,
  latencyFloorRps: 1.0,
  defaultRps: 2.0,
  maxRps: 6.0,
  additiveStepRps: 0.15,
  healthyWindow: 20,
  p95HealthyCeilingMs: 3500,
  p95RecoveryMaxMs: 4500,
  latencyWindow: 20,
  p95StepDownMs: 5000,
  proactiveFactor: 0.75,
  backoffFactor: 0.5,
  strikeDecayHealthyWindow: 60
});

export const GRADUATED_429_COOLDOWN_LADDER_SEC = Object.freeze([15, 45, 120, 300]);
export const SOFT_BLOCK_COOLDOWN_LADDER_SEC = Object.freeze([180, 360, 600]);

export const PHASE1A_PARETO_POLICY = Object.freeze({
  shardsPerCookie: 2,
  concurrency: 1,
  targetRpsPerCookie: 1.15,
  singleCookieMaxRps: 1.5,
  multiCookieMaxRps: 2.0,
  maxInShardCooldownWaitMs: 20_000
});
export const PHASE1B_ENVOY_MAX_SHARDS = 12;

export function parseStrictFiniteNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function isValidManualShardCap(raw) {
  const n = parseStrictFiniteNumber(raw);
  return n !== null && Number.isInteger(n) && n >= MANUAL_SHARDS_PER_COOKIE_MIN && n <= MANUAL_SHARDS_PER_COOKIE_MAX;
}

/**
 * Normalizes a manual `auth_max_concurrent_shards_per_cookie` setting into `null` (Auto Adaptive)
 * or an integer in `[1..20]`. Invalid, non-integer, or out-of-range values resolve to `fallback`
 * (validated to `null` or `[1..20]`, never clamping `0 -> 1` or `25 -> 20`).
 */
export function normalizeManualShardsPerCookie(raw, fallback = AUTO_ADAPTIVE_SHARDS_PER_COOKIE) {
  if (raw === null) return AUTO_ADAPTIVE_SHARDS_PER_COOKIE;
  if (isValidManualShardCap(raw)) return parseStrictFiniteNumber(raw);
  if (fallback === null) return AUTO_ADAPTIVE_SHARDS_PER_COOKIE;
  return isValidManualShardCap(fallback) ? parseStrictFiniteNumber(fallback) : AUTO_ADAPTIVE_SHARDS_PER_COOKIE;
}

/**
 * Computes the adaptive per-cookie concurrent shard allowance when manual override is `null`:
 * - `K <= 0`: returns `20` (guest / uncapped fallback)
 * - `K === 1`: returns `4` on deep queues (`queueDepth > 200`) with healthy AIMD (`minTargetRps >= 2.0`), else `2`
 * - `K >= 2`: returns `3` when constrained (`minTargetRps < 1.25`), else `4`
 */
export function computeAutoAdaptiveShardsPerCookie({
  healthyCookieCount = 0,
  queueDepth = 0,
  minTargetRps = AIMD_RPS_POLICY.defaultRps
} = {}) {
  const rawK = parseStrictFiniteNumber(healthyCookieCount);
  const k = rawK !== null ? Math.floor(rawK) : 0;
  if (k <= 0) return MANUAL_SHARDS_PER_COOKIE_MAX;
  const rawQ = parseStrictFiniteNumber(queueDepth);
  const q = rawQ !== null ? Math.max(0, Math.floor(rawQ)) : 0;
  const rps = parseStrictFiniteNumber(minTargetRps) ?? AIMD_RPS_POLICY.defaultRps;
  if (k === 1) return (q > 200 && rps >= 2.0) ? 4 : 2;
  return rps < 1.25 ? 3 : 4;
}

/**
 * Resolves the effective Zone-A shard cap:
 * - Clamps `plannedShards` into `[1, repoCap]`.
 * - Pure Guest (`guestOnly === true`) or `healthyCookieCount <= 0` returns `planned` unchanged.
 * - Otherwise computes `perCookie = manual ?? computeAutoAdaptiveShardsPerCookie(...)` and
 *   returns `Math.max(1, Math.min(planned, repoCap, healthyCookieCount * perCookie))`.
 */
export function resolveEffectiveZoneAShardCap({
  plannedShards,
  guestOnly = false,
  healthyCookieCount = 0,
  manualShardsPerCookie = AUTO_ADAPTIVE_SHARDS_PER_COOKIE,
  queueDepth = 0,
  minTargetRps = AIMD_RPS_POLICY.defaultRps,
  repoCap = MANUAL_SHARDS_PER_COOKIE_MAX
} = {}) {
  const rawRepoCap = parseStrictFiniteNumber(repoCap);
  const safeRepoCap = rawRepoCap !== null && rawRepoCap >= MANUAL_SHARDS_PER_COOKIE_MIN
    ? Math.floor(rawRepoCap)
    : MANUAL_SHARDS_PER_COOKIE_MAX;
  const rawPlanned = parseStrictFiniteNumber(plannedShards);
  const planned = rawPlanned !== null
    ? Math.max(MANUAL_SHARDS_PER_COOKIE_MIN, Math.min(safeRepoCap, Math.floor(rawPlanned)))
    : MANUAL_SHARDS_PER_COOKIE_MIN;
  const rawK = parseStrictFiniteNumber(healthyCookieCount);
  const k = rawK !== null ? Math.max(0, Math.floor(rawK)) : 0;
  if (guestOnly === true || k <= 0) return planned;
  const manual = normalizeManualShardsPerCookie(manualShardsPerCookie, AUTO_ADAPTIVE_SHARDS_PER_COOKIE);
  const perCookie = manual ?? computeAutoAdaptiveShardsPerCookie({
    healthyCookieCount: k,
    queueDepth,
    minTargetRps
  });
  return Math.max(MANUAL_SHARDS_PER_COOKIE_MIN, Math.min(planned, safeRepoCap, k * perCookie));
}

/**
 * Returns `true` when an explicit manual per-cookie shard cap exceeds the recommended
 * anti-ban concurrency ceiling (`> 4` concurrent IPs per Pinterest session cookie).
 */
export function shouldWarnManualShardCapAntiBan({
  healthyCookieCount: _healthyCookieCount = 0,
  manualShardsPerCookie = AUTO_ADAPTIVE_SHARDS_PER_COOKIE,
  recommendedMaxIps = ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE
} = {}) {
  const manual = normalizeManualShardsPerCookie(manualShardsPerCookie, AUTO_ADAPTIVE_SHARDS_PER_COOKIE);
  const rawMaxIps = parseStrictFiniteNumber(recommendedMaxIps);
  const maxIps = rawMaxIps !== null && rawMaxIps >= 0 ? rawMaxIps : ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE;
  return manual !== null && manual > maxIps;
}

/**
 * Resolves the Phase 1A Pareto per-cookie max RPS cap (`1.5 RPS` for `K_enabled <= 1`, `2.0 RPS` for `K_enabled >= 2`).
 */
export function resolvePhase1ACookieMaxRps(enabledCookieCount = 1) {
  const k = Math.max(0, Math.floor(parseStrictFiniteNumber(enabledCookieCount) ?? 0));
  return k <= 1 ? PHASE1A_PARETO_POLICY.singleCookieMaxRps : PHASE1A_PARETO_POLICY.multiCookieMaxRps;
}

/**
 * Resolves the Phase 1A idle-reset target RPS (`1.15` for `K <= 1`, `2.0` for `K >= 2`).
 */
export function resolvePhase1AIdleResetRps(enabledCookieCount = 1) {
  const k = Math.max(0, Math.floor(parseStrictFiniteNumber(enabledCookieCount) ?? 0));
  return k <= 1 ? PHASE1A_PARETO_POLICY.targetRpsPerCookie : PHASE1A_PARETO_POLICY.multiCookieMaxRps;
}

/**
 * Resolves the Phase 1A Pareto Zone-A shard cap (`2 shards/cookie` default, honoring explicit manual overrides
 * and clamping cooled pools by `Math.max(healthyCookieCount, enabledCookieCount)` so `K_enabled >= 1, K_healthy = 0`
 * never fans out to `18..20` guest shards).
 */
export function resolvePhase1AZoneAShardCap({
  plannedShards,
  guestOnly = false,
  enabledCookieCount = 0,
  healthyCookieCount = 0,
  manualShardsPerCookie = AUTO_ADAPTIVE_SHARDS_PER_COOKIE,
  repoCap = MANUAL_SHARDS_PER_COOKIE_MAX
} = {}) {
  const rawRepoCap = parseStrictFiniteNumber(repoCap);
  const safeRepoCap = rawRepoCap !== null && rawRepoCap >= MANUAL_SHARDS_PER_COOKIE_MIN
    ? Math.min(MANUAL_SHARDS_PER_COOKIE_MAX, Math.floor(rawRepoCap))
    : MANUAL_SHARDS_PER_COOKIE_MAX;
  const rawPlanned = parseStrictFiniteNumber(plannedShards);
  const planned = rawPlanned !== null
    ? Math.max(MANUAL_SHARDS_PER_COOKIE_MIN, Math.min(safeRepoCap, Math.floor(rawPlanned)))
    : MANUAL_SHARDS_PER_COOKIE_MIN;
  const kHealthy = Math.max(0, Math.floor(parseStrictFiniteNumber(healthyCookieCount) ?? 0));
  const kEnabled = Math.max(0, Math.floor(parseStrictFiniteNumber(enabledCookieCount) ?? 0));
  const kPool = Math.max(kHealthy, kEnabled);
  if (guestOnly === true || kPool <= 0) return planned;
  const manual = normalizeManualShardsPerCookie(manualShardsPerCookie, AUTO_ADAPTIVE_SHARDS_PER_COOKIE);
  const perCookie = manual ?? PHASE1A_PARETO_POLICY.shardsPerCookie;
  return Math.max(MANUAL_SHARDS_PER_COOKIE_MIN, Math.min(planned, safeRepoCap, kPool * perCookie));
}
