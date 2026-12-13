/**
 * src/modules/keywords/serp-crawler-creator-gate.mjs
 *
 * Pillar 4-1.4 Zero-Cookie SERP Creator Gate-Before-Insert leaf module (`< 260 LOC`).
 * Enforces zero-cookie profile header classification, host circuit-breaker protection,
 * bounded per-crawl probing, mid-batch 429/403 short-circuiting, and 30-day
 * `trends_cache` (`creator_non_business`, `GL`) stamping BEFORE any SERP-discovered
 * creator can be inserted into `competitor_profiles` or `folder_competitor_items`.
 *
 * Guarantees:
 * - Zero workspace cookie required or forwarded (`''` always enforced).
 * - Personal Accounts, `0/0` & `1/1` dead shells, and `404`/`410` handles are blocked
 *   and stamped into 30-day `trends_cache` (`creator_non_business`, `GL`).
 * - Transient `429`/`403`/`5xx`/circuit-breaker errors NEVER stamp 30-day negative
 *   cache entries and NEVER admit unverified creators into `competitor_profiles`.
 * - Zero `workspace_watchlist` writes (100% Personal Watchlist isolation).
 */

import { Semaphore } from '../../utils.mjs';
import { fetchUserResource } from '../../core/pinterest/index.mjs';
import { isValidCreatorHandle, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import {
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker
} from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  classifyFetchedCreatorProfile,
  lookupCreatorNonBusinessCacheBatch,
  upsertCreatorNonBusinessCacheBatch
} from '../fanout/creator-metrics-due-sql.mjs';
import { autoDiscoverFolderCreatorsForKeyword } from './folders-crud.mjs';

const DEFAULT_SERP_CREATOR_GATE_MAX_PROBES = 25;
const DEFAULT_SERP_CREATOR_GATE_TIMEOUT_MS = 4000;

/**
 * Extracts normalized, valid, deduplicated Pinterest creator handles from SERP pins.
 */
export function extractDiscoveredSerpCreatorHandles(pins = []) {
  if (!Array.isArray(pins) || pins.length === 0) return [];
  const handles = new Set();
  for (const pin of pins) {
    if (!pin || typeof pin !== 'object') continue;
    const candidates = [
      pin.creator_username,
      pin.origin_creator_username,
      pin.pinner_username,
      pin.metadata?.pinner?.username
    ];
    for (const raw of candidates) {
      const clean = normalizePinterestUsername(raw);
      if (clean && isValidCreatorHandle(clean)) {
        handles.add(clean);
      }
    }
  }
  return Array.from(handles).sort();
}

/**
 * Classifies a zero-cookie SERP creator profile header response using the canonical
 * classifier with an explicit transient rate-limit / circuit-breaker / 5xx guard so
 * transient upstream failures NEVER write false-positive 30-day negative cache entries.
 */
export function classifySerpCreatorProfileHeader(res, fallbackHandle = '') {
  const handle = normalizePinterestUsername(res?.username || fallbackHandle) || '';
  if (!res || typeof res !== 'object') {
    return {
      handle,
      classification: 'transient_error',
      is_personal_account: false,
      eligible: false,
      shouldCache30d: false,
      httpStatus: null,
      payload: null
    };
  }
  const rawStatus = Number(res.httpStatus ?? res.status ?? 0) || null;
  if (
    res.circuit_breaker_open === true ||
    res.probe_cap_reached === true ||
    res.batch_halted === true ||
    res.rate_limited === true ||
    rawStatus === 429 ||
    rawStatus === 403 ||
    (rawStatus !== null && rawStatus >= 500 && rawStatus <= 599)
  ) {
    return {
      handle,
      classification: 'transient_error',
      is_personal_account: false,
      eligible: false,
      shouldCache30d: false,
      httpStatus: rawStatus,
      payload: null
    };
  }
  return classifyFetchedCreatorProfile(res, handle);
}

/**
 * Wraps `fetchUserResourceFn` in a strict zero-cookie, circuit-breaker-guarded,
 * probe-capped, batch-halt-safe fetcher for post-SERP creator gate probes.
 */
export function createCircuitSafeZeroCookieCreatorFetcher({
  env = null,
  fetchUserResourceFn = fetchUserResource,
  maxProbes = DEFAULT_SERP_CREATOR_GATE_MAX_PROBES,
  timeoutMs = DEFAULT_SERP_CREATOR_GATE_TIMEOUT_MS
} = {}) {
  const safeMaxProbes = Math.max(1, Math.min(100, Math.floor(Number(maxProbes) || DEFAULT_SERP_CREATOR_GATE_MAX_PROBES)));
  const safeTimeoutMs = Math.max(500, Math.min(15000, Math.floor(Number(timeoutMs) || DEFAULT_SERP_CREATOR_GATE_TIMEOUT_MS)));
  const memoByHandle = new Map();
  let cbCheckPromise = null;
  let haltedStatus = null;
  let probesIssued = 0;

  const isCircuitOpen = async () => {
    if (!cbCheckPromise) {
      cbCheckPromise = checkPinterestCircuitBreaker(env || {}, 'www')
        .then((cb) => Boolean(cb?.active));
    }
    return cbCheckPromise;
  };

  const stats = {
    probed: 0,
    admitted: 0,
    rejected_personal: 0,
    rejected_dead_shell: 0,
    rejected_not_found: 0,
    deferred_transient: 0,
    circuit_breaker_blocked: 0,
    probe_cap_deferred: 0,
    batch_halted_status: null
  };

  const recordOutcome = (outcome) => {
    const cls = outcome?.classification || 'transient_error';
    if (cls === 'business') stats.admitted += 1;
    else if (cls === 'personal') stats.rejected_personal += 1;
    else if (cls === 'dead_shell') stats.rejected_dead_shell += 1;
    else if (cls === 'not_found') stats.rejected_not_found += 1;
    else stats.deferred_transient += 1;
  };

  const fetcher = async (rawHandle, _ignoredCookie = '', _ignoredOpts = null) => {
    const handle = normalizePinterestUsername(rawHandle);
    if (!handle || !isValidCreatorHandle(handle)) {
      return { ok: false, status: 400, error: 'invalid_handle' };
    }
    if (memoByHandle.has(handle)) {
      return memoByHandle.get(handle);
    }

    const work = (async () => {
      if (await isCircuitOpen()) {
        stats.circuit_breaker_blocked += 1;
        stats.deferred_transient += 1;
        return { ok: false, status: 429, rate_limited: true, circuit_breaker_open: true };
      }
      if (haltedStatus !== null) {
        stats.deferred_transient += 1;
        return { ok: false, status: haltedStatus, rate_limited: true, batch_halted: true };
      }
      if (probesIssued >= safeMaxProbes) {
        stats.probe_cap_deferred += 1;
        stats.deferred_transient += 1;
        return { ok: false, status: 503, probe_cap_reached: true };
      }

      probesIssued += 1;
      stats.probed += 1;
      let res;
      try {
        // Strict zero-cookie invariant: NEVER pass any workspace cookie to SERP gate probes.
        res = await fetchUserResourceFn(handle, '', { timeoutMs: safeTimeoutMs });
      } catch (err) {
        const status = Number(err?.status ?? err?.statusCode ?? 0) || 503;
        res = { ok: false, status, error: err?.message || 'probe_failed' };
      }

      const status = Number(res?.httpStatus ?? res?.status ?? 0) || null;
      if (res?.rate_limited === true || status === 429 || status === 403) {
        haltedStatus = status === 403 ? 403 : 429;
        stats.batch_halted_status = haltedStatus;
        if (haltedStatus === 429) {
          await tripPinterestCircuitBreaker(env || {}, `SERP creator gate HTTP 429 on @${handle}`, 300, 'www');
        }
      }

      const outcome = classifySerpCreatorProfileHeader(res, handle);
      recordOutcome(outcome);
      return res;
    })();

    memoByHandle.set(handle, work);
    return work;
  };

  return {
    fetcher,
    getStats: () => ({ ...stats })
  };
}

/**
 * Evaluates a batch of SERP-discovered handles BEFORE any `competitor_profiles` insert:
 * - Reuses existing `competitor_profiles` rows and 30-day `trends_cache` (`creator_non_business`, `GL`)
 * - Probes only net-new handles with the circuit-safe zero-cookie fetcher
 * - Stamps confirmed Personal / `0/0` & `1/1` dead / `404` handles into 30-day `trends_cache`
 * - Performs ZERO `competitor_profiles` inserts and ZERO `workspace_watchlist` writes.
 */
export async function gateSerpDiscoveredCreatorsBeforeInsert(sql, {
  handles = [],
  pins = [],
  env = null,
  fetchUserResourceFn = fetchUserResource,
  concurrency = 4,
  maxProbes = DEFAULT_SERP_CREATOR_GATE_MAX_PROBES,
  timeoutMs = DEFAULT_SERP_CREATOR_GATE_TIMEOUT_MS
} = {}) {
  const fromHandles = (Array.isArray(handles) ? handles : [])
    .map((h) => normalizePinterestUsername(h))
    .filter((h) => h && isValidCreatorHandle(h));
  const candidateHandles = Array.from(new Set([
    ...fromHandles,
    ...extractDiscoveredSerpCreatorHandles(pins)
  ])).sort();

  const emptyResult = {
    admitted_handles: [],
    existing_handles: [],
    blocked_handles: [],
    rejected_personal: [],
    rejected_dead_shell: [],
    rejected_not_found: [],
    deferred_transient: [],
    cached_30d_count: 0,
    stats: {
      probed: 0, admitted: 0, rejected_personal: 0, rejected_dead_shell: 0,
      rejected_not_found: 0, deferred_transient: 0, circuit_breaker_blocked: 0,
      probe_cap_deferred: 0, batch_halted_status: null
    }
  };
  if (candidateHandles.length === 0) return emptyResult;

  const existingSet = new Set();
  let nonBizCacheMap = new Map();
  if (typeof sql === 'function') {
    const [existingRows, cachedMap] = await Promise.all([
      sql`
        SELECT LOWER(username) AS username
        FROM competitor_profiles
        WHERE LOWER(username) = ANY(${candidateHandles}::text[]);
      `,
      lookupCreatorNonBusinessCacheBatch(sql, candidateHandles)
    ]);
    for (const row of (Array.isArray(existingRows) ? existingRows : [])) {
      const u = normalizePinterestUsername(row?.username);
      if (u) existingSet.add(u);
    }
    nonBizCacheMap = cachedMap;
  }

  const existingHandles = [];
  const admittedHandles = [];
  const rejectedPersonal = [];
  const rejectedDeadShell = [];
  const rejectedNotFound = [];
  const deferredTransient = [];
  const toProbe = [];

  for (const handle of candidateHandles) {
    if (existingSet.has(handle)) {
      existingHandles.push(handle);
      continue;
    }
    const cached = nonBizCacheMap.get(handle);
    if (cached) {
      const cls = String(cached.classification || '').toLowerCase();
      if (cls === 'not_found') rejectedNotFound.push(handle);
      else if (cls === 'dead_shell') rejectedDeadShell.push(handle);
      else rejectedPersonal.push(handle);
      continue;
    }
    toProbe.push(handle);
  }

  const { fetcher, getStats } = createCircuitSafeZeroCookieCreatorFetcher({
    env,
    fetchUserResourceFn,
    maxProbes,
    timeoutMs
  });
  const cacheToWrite = [];
  if (toProbe.length > 0 && typeof fetchUserResourceFn === 'function') {
    const safeConcurrency = Math.max(1, Math.min(8, Math.floor(Number(concurrency) || 4)));
    const sem = new Semaphore(safeConcurrency);
    await Promise.all(toProbe.map((handle) => sem.run(async () => {
      const res = await fetcher(handle, '');
      const outcome = classifySerpCreatorProfileHeader(res, handle);
      if (outcome.eligible) {
        admittedHandles.push(handle);
        return;
      }
      if (outcome.classification === 'personal') rejectedPersonal.push(handle);
      else if (outcome.classification === 'dead_shell') rejectedDeadShell.push(handle);
      else if (outcome.classification === 'not_found') rejectedNotFound.push(handle);
      else deferredTransient.push(handle);
      if (outcome.shouldCache30d) cacheToWrite.push(outcome);
    })));
  }

  let cached30dCount = 0;
  if (cacheToWrite.length > 0 && typeof sql === 'function') {
    cached30dCount = await upsertCreatorNonBusinessCacheBatch(sql, cacheToWrite);
  }

  admittedHandles.sort();
  existingHandles.sort();
  rejectedPersonal.sort();
  rejectedDeadShell.sort();
  rejectedNotFound.sort();
  deferredTransient.sort();
  const blockedHandles = Array.from(new Set([
    ...rejectedPersonal,
    ...rejectedDeadShell,
    ...rejectedNotFound,
    ...deferredTransient
  ])).sort();

  return {
    admitted_handles: admittedHandles,
    existing_handles: existingHandles,
    blocked_handles: blockedHandles,
    rejected_personal: rejectedPersonal,
    rejected_dead_shell: rejectedDeadShell,
    rejected_not_found: rejectedNotFound,
    deferred_transient: deferredTransient,
    cached_30d_count: cached30dCount,
    stats: getStats()
  };
}

/**
 * Post-SERP crawl entry point executed by `serp-crawler.mjs`.
 * Wraps `autoDiscoverFolderCreatorsForKeyword` with the circuit-safe zero-cookie
 * profile header classifier so Personal Accounts, `0/0` & `1/1` dead shells, `404`
 * accounts, and unverified transient-error handles are NEVER inserted into
 * `competitor_profiles` or `folder_competitor_items`, with zero Watchlist writes.
 */
export async function runPostSerpCreatorAutoDiscovery(sql, {
  keywordId,
  workspaceId = DEFAULT_WORKSPACE_ID,
  env = null,
  fetchUserResourceFn = fetchUserResource,
  probeNewCreators = true,
  maxProbes = DEFAULT_SERP_CREATOR_GATE_MAX_PROBES,
  timeoutMs = DEFAULT_SERP_CREATOR_GATE_TIMEOUT_MS,
  autoDiscoverFn = autoDiscoverFolderCreatorsForKeyword
} = {}) {
  const kid = Number(keywordId);
  if (!Number.isInteger(kid) || kid <= 0) {
    return { discovered: 0, gate: null };
  }
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const { fetcher, getStats } = createCircuitSafeZeroCookieCreatorFetcher({
    env,
    fetchUserResourceFn,
    maxProbes,
    timeoutMs
  });
  const res = await autoDiscoverFn(sql, kid, {
    workspaceId: wid,
    fetchUserResourceFn: fetcher,
    probeNewCreators: probeNewCreators !== false
  });
  return {
    discovered: Number(res?.discovered || 0),
    gate: getStats()
  };
}
