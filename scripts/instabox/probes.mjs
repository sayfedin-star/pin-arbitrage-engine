/**
 * scripts/instabox/probes.mjs
 *
 * Layer-1 self-contained capsule helpers (100% Node core, depends ONLY on `./http-client.mjs`):
 * - Shard-indexed staggered jitter for 20-shard `recover` thundering-herd taming.
 * - Lightweight authenticated origin HTTP `/api/health` probe (preferred over remote-exec PG probes).
 * - Read-only unauthenticated Edge Wake-Shield protocol revision (`x-pae-wake-shield-rev`) drift check.
 */

import {
  INSTABOX_DEFAULTS,
  fetchInstaBoxJson,
  parseOptionalShardIndex,
  redactCapsuleSecrets
} from './http-client.mjs';

export const WAKE_SHIELD_REV_HEADER = 'x-pae-wake-shield-rev';
export const WAKE_SHIELD_PROTOCOL_REV = '2026-04-ws-v2';

const LEADER_JITTER_MAX_MS = 400;
const UNSPECIFIED_JITTER_MIN_MS = 400;
const UNSPECIFIED_JITTER_MAX_MS = 1500;
const FOLLOWER_JITTER_MIN_MS = 2000;
const FOLLOWER_JITTER_MAX_MS = 18_000;
const FOLLOWER_SHARD_SLOTS = 19;

/**
 * Computes shard-indexed staggered jitter in whole milliseconds:
 * - Explicit leader shard `0`: `0..400ms`
 * - Unspecified shard index (`null`/`undefined`): `400..1500ms`
 * - Follower shards `1..19` (clamped `<= 19`): monotonically staggered across `2000..18000ms`
 */
export function computeShardJitterMs(shardIndex, randomFn = Math.random) {
  const rawRand = typeof randomFn === 'function' ? Number(randomFn()) : Math.random();
  const r = Number.isFinite(rawRand) ? Math.min(0.999999999, Math.max(0, rawRand)) : 0;
  const idx = parseOptionalShardIndex(shardIndex);

  if (idx === null) {
    return UNSPECIFIED_JITTER_MIN_MS + Math.floor(r * (UNSPECIFIED_JITTER_MAX_MS - UNSPECIFIED_JITTER_MIN_MS + 1));
  }
  if (idx === 0) {
    return Math.floor(r * (LEADER_JITTER_MAX_MS + 1));
  }

  const slot = Math.min(idx, FOLLOWER_SHARD_SLOTS) - 1; // 0..18
  const span = FOLLOWER_JITTER_MAX_MS - FOLLOWER_JITTER_MIN_MS;
  const slotMin = FOLLOWER_JITTER_MIN_MS + Math.round((slot * span) / FOLLOWER_SHARD_SLOTS);
  const slotMax = FOLLOWER_JITTER_MIN_MS + Math.round(((slot + 1) * span) / FOLLOWER_SHARD_SLOTS);
  const width = Math.max(1, slotMax - slotMin);
  return Math.min(FOLLOWER_JITTER_MAX_MS, slotMin + Math.floor(r * width));
}

/**
 * Lightweight authenticated origin HTTP health check (`GET <appPublicUrl>/api/health`).
 * Succeeds ONLY on HTTP 200 with healthy/ok status (PAE `/api/health` executes `SELECT 1`).
 */
export async function probeOriginHttpHealth({
  appPublicUrl,
  apiSecretKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = INSTABOX_DEFAULTS.originHealthTimeoutMs
} = {}) {
  const cleanUrl = String(appPublicUrl || '').trim().replace(/\/+$/, '');
  const cleanKey = String(apiSecretKey || '').trim();
  if (!cleanUrl || !cleanKey) {
    return { ready: false, skipped: true, status: 0, bodyStatus: '', error: '' };
  }

  const res = await fetchInstaBoxJson(fetchImpl, `${cleanUrl}/api/health`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'x-api-key': cleanKey
    },
    timeoutMs
  });
  const bodyStatus = String(res.data?.status || '').trim().toLowerCase();
  const ready = Boolean(res.ok && res.status === 200 && (!bodyStatus || bodyStatus === 'healthy' || bodyStatus === 'ok'));
  return {
    ready,
    skipped: false,
    status: res.status,
    bodyStatus,
    error: ready ? '' : redactCapsuleSecrets(res.error || '', [cleanKey])
  };
}

function readHeaderCaseInsensitive(headers, targetName) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const val = headers.get(targetName);
    return val === null || val === undefined ? '' : String(val).trim();
  }
  const lowerTarget = String(targetName).toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === lowerTarget) {
      return v === null || v === undefined ? '' : String(v).trim();
    }
  }
  return '';
}

/**
 * Issues a strictly read-only, unauthenticated HTTP GET to `<appPublicUrl>/api/health`
 * and fails closed unless `x-pae-wake-shield-rev` matches the repository protocol revision.
 */
export async function probeWakeShieldRevision({
  appPublicUrl,
  expectedRev = WAKE_SHIELD_PROTOCOL_REV,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000
} = {}) {
  const cleanUrl = String(appPublicUrl || '').trim().replace(/\/+$/, '');
  const expected = String(expectedRev || WAKE_SHIELD_PROTOCOL_REV).trim();
  if (!cleanUrl) {
    return { checked: false, pass: true, status: 0, expectedRev: expected, actualRev: '', error: '' };
  }

  let res = null;
  try {
    const init = {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/json' }
    };
    if (typeof AbortSignal?.timeout === 'function' && timeoutMs > 0) {
      init.signal = AbortSignal.timeout(timeoutMs);
    }
    res = await fetchImpl(`${cleanUrl}/api/health`, init);
    const status = Number(res?.status || 0);
    const actualRev = readHeaderCaseInsensitive(res?.headers, WAKE_SHIELD_REV_HEADER);
    try {
      if (res?.body && !res.bodyUsed && typeof res.body.cancel === 'function') {
        await res.body.cancel();
      }
    } catch (_) {}
    const pass = Boolean(status > 0 && status < 500 && actualRev && actualRev === expected);
    return { checked: true, pass, status, expectedRev: expected, actualRev, error: '' };
  } catch (err) {
    try {
      if (res?.body && !res.bodyUsed && typeof res.body.cancel === 'function') {
        await res.body.cancel();
      }
    } catch (_) {}
    return {
      checked: true,
      pass: false,
      status: 0,
      expectedRev: expected,
      actualRev: '',
      error: redactCapsuleSecrets(err?.message || err || 'edge_rev_probe_error')
    };
  }
}
