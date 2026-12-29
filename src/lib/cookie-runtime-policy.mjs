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

function isValidManualShardCap(raw) {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') return false;
  if (typeof raw !== 'number' && typeof raw !== 'string') return false;
  if (typeof raw === 'string' && raw.trim() === '') return false;
  const n = Number(raw);
  return Number.isInteger(n) && n >= MANUAL_SHARDS_PER_COOKIE_MIN && n <= MANUAL_SHARDS_PER_COOKIE_MAX;
}

/**
 * Normalizes a manual `auth_max_concurrent_shards_per_cookie` setting into `null` (Auto Adaptive)
 * or an integer in `[1..20]`. Invalid, non-integer, or out-of-range values resolve to `fallback`
 * (validated to `null` or `[1..20]`, never clamping `0 -> 1` or `25 -> 20`).
 */
export function normalizeManualShardsPerCookie(raw, fallback = AUTO_ADAPTIVE_SHARDS_PER_COOKIE) {
  if (raw === null) return AUTO_ADAPTIVE_SHARDS_PER_COOKIE;
  if (isValidManualShardCap(raw)) return Number(raw);
  if (fallback === null) return AUTO_ADAPTIVE_SHARDS_PER_COOKIE;
  return isValidManualShardCap(fallback) ? Number(fallback) : AUTO_ADAPTIVE_SHARDS_PER_COOKIE;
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
  const k = Number.isFinite(Number(healthyCookieCount)) ? Math.floor(Number(healthyCookieCount)) : 0;
  if (k <= 0) return MANUAL_SHARDS_PER_COOKIE_MAX;
  const q = Number.isFinite(Number(queueDepth)) ? Math.max(0, Math.floor(Number(queueDepth))) : 0;
  const rawRps = (minTargetRps === null || minTargetRps === undefined || minTargetRps === '' || typeof minTargetRps === 'boolean')
    ? AIMD_RPS_POLICY.defaultRps
    : Number(minTargetRps);
  const rps = Number.isFinite(rawRps) ? rawRps : AIMD_RPS_POLICY.defaultRps;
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
  const safeRepoCap = Number.isFinite(Number(repoCap)) && Number(repoCap) >= MANUAL_SHARDS_PER_COOKIE_MIN
    ? Math.floor(Number(repoCap))
    : MANUAL_SHARDS_PER_COOKIE_MAX;
  const rawPlanned = Number(plannedShards);
  const planned = Number.isFinite(rawPlanned)
    ? Math.max(MANUAL_SHARDS_PER_COOKIE_MIN, Math.min(safeRepoCap, Math.floor(rawPlanned)))
    : MANUAL_SHARDS_PER_COOKIE_MIN;
  const k = Number.isFinite(Number(healthyCookieCount)) ? Math.max(0, Math.floor(Number(healthyCookieCount))) : 0;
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
  return manual !== null && manual > recommendedMaxIps;
}
