/**
 * src/modules/keywords/serp-crawler-shard-ctx.mjs — Layer-4 Hoisted Per-Workspace Multi-Cookie Shard Context
 * & Unified `createCookiePoolSession` Zone-A Failover Helper (`<= 395 NL`, 0 SCCs, `DEFAULT_GUARD_TTL_MS = 2_500`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { isCircuitBreakerOpenError } from '../../http/circuit-breaker-guard.mjs';
import { isAbortError } from '../../lib/validators.mjs';
import {
  DEFAULT_GUARD_TTL_MS,
  PHASE1A_PARETO_POLICY,
  parseStrictFiniteNumber,
  resolvePhase1ACookieMaxRps
} from '../../lib/cookie-runtime-policy.mjs';
import { WORKSPACE_OPERATIONAL_DEFAULTS, getWorkspaceSettingsBundle, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { loadWorkspaceCookiePool } from '../workspaces/cookie-pool.mjs';
import { resolvePoolCookieId } from '../workspaces/auth-session-sql.mjs';
import { createCookiePoolSession } from '../workspaces/cookie-pool-session.mjs';

const standaloneRuntimesBySql = new WeakMap();
const PHASE1A_PARETO_LANES = new Set(['stage1a_serp', 'folder_intake']);

function isHoistedAuthHooks(hooks) {
  return Boolean(hooks && typeof hooks === 'object' && typeof hooks.beforeAuthRequest === 'function' && typeof hooks.onAuthCooldown === 'function' && typeof hooks.flushTelemetry === 'function');
}

function isPoolSession(session) {
  return Boolean(session && typeof session === 'object' && typeof session.runWithCookieFailover === 'function' && typeof session.flushTelemetry === 'function');
}

function resolveShardIndex(explicitIndex) {
  const env = typeof process !== 'undefined' ? process.env : null;
  for (const raw of [explicitIndex, env?.WORKER_INDEX, env?.SHARD_INDEX]) {
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return 0;
}

function isRateLimitedAuthError(err, errStatus) {
  if (errStatus === 429) return true;
  return errStatus === 403 && Boolean(err?.rateLimited === true || (err?.retryAfter !== undefined && err?.retryAfter !== null && String(err.retryAfter).trim() !== ''));
}

function resolvePhase1AFleetPacing(fleetPacing, { authLane = null, enabledCookieCount = null, poolLength = 1 } = {}) {
  const lane = typeof authLane === 'string' ? authLane.trim().toLowerCase() : '';
  if (!PHASE1A_PARETO_LANES.has(lane)) return fleetPacing;
  const rawCount = parseStrictFiniteNumber(enabledCookieCount);
  const resolvedEnabledCount = rawCount !== null ? Math.max(0, Math.floor(rawCount)) : Math.max(0, Math.floor(Number(poolLength) || 0));
  const base = fleetPacing && typeof fleetPacing === 'object' ? fleetPacing : null;
  const hasSafeRps = Boolean(base && parseStrictFiniteNumber(base.safeRpsPerCookie) !== null);
  const hasMaxRps = Boolean(base && parseStrictFiniteNumber(base.maxRpsPerCookie) !== null);
  return {
    ...(base || {}),
    enabled: Boolean(base?.enabled === true),
    safeRpsPerCookie: hasSafeRps ? base.safeRpsPerCookie : PHASE1A_PARETO_POLICY.targetRpsPerCookie,
    maxRpsPerCookie: hasMaxRps ? base.maxRpsPerCookie : resolvePhase1ACookieMaxRps(resolvedEnabledCount)
  };
}

function getOrCreateStandaloneSerpSession(sql, {
  workspaceId = null,
  cookieId = null,
  cookieSource = '',
  rawCookie = '',
  shardIndex = null,
  fleetPacing = null,
  authLane = null,
  guardTtlMs = DEFAULT_GUARD_TTL_MS
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || 0;
  const cid = resolvePoolCookieId(cookieId, cookieSource);
  const canCacheBySql = typeof sql === 'function' || (sql !== null && typeof sql === 'object');
  const cacheKey = `${wid}:${cid ?? (String(cookieSource || '').trim() || 'raw')}`;

  if (canCacheBySql) {
    let byCookie = standaloneRuntimesBySql.get(sql);
    if (!byCookie) {
      byCookie = new Map();
      standaloneRuntimesBySql.set(sql, byCookie);
    }
    const existing = byCookie.get(cacheKey);
    const activeCookie = existing?.getActiveCookie?.();
    const cookieChanged = Boolean(rawCookie && activeCookie && activeCookie !== rawCookie);
    if (existing && existing.size > 0 && !cookieChanged) {
      return existing;
    }
    const created = createCookiePoolSession(typeof sql === 'function' ? sql : null, wid || null, {
      rawCookie,
      cookieId: cid,
      cookieSource,
      shardIndex: resolveShardIndex(shardIndex),
      guardTtlMs,
      checkSharedGuard: Boolean(typeof sql === 'function' && wid && cid),
      ...(authLane ? { authLane } : {}),
      ...(fleetPacing ? { fleetPacing } : {})
    });
    byCookie.set(cacheKey, created);
    return created;
  }

  return createCookiePoolSession(null, wid || null, {
    rawCookie,
    cookieId: cid,
    cookieSource,
    shardIndex: resolveShardIndex(shardIndex),
    guardTtlMs,
    checkSharedGuard: false,
    ...(authLane ? { authLane } : {}),
    ...(fleetPacing ? { fleetPacing } : {})
  });
}

/**
 * Resolves effective capsule mode honoring explicit per-run override, else internalized SSOT default.
 */
export function resolveEffectiveCapsuleMode(explicitMode) {
  const rawExplicit = typeof explicitMode === 'string' ? explicitMode.trim().toLowerCase() : '';
  if (rawExplicit === 'raw_capsule') return 'raw_capsule';
  if (rawExplicit === 'smart_compound') return 'smart_compound';
  return WORKSPACE_OPERATIONAL_DEFAULTS.default_capsule_mode;
}

/**
 * Creates a shard-scoped per-workspace `{ wsSettings, resolvedCookie, poolSession, authHooks }` cache.
 * Deduplicates concurrent first-time loads across semaphore slots and flushes telemetry once via `flushAll()`.
 */
export function createShardWorkspaceContextCache(sql, {
  env = null, guardTtlMs = DEFAULT_GUARD_TTL_MS, shardIndex = null,
  fleetPacing = null, enabledCookieCount = null, authLane = 'stage1a_serp'
} = {}) {
  const entries = new Map();
  const inflight = new Map();
  const safeTtlMs = Math.max(500, Number(guardTtlMs) || DEFAULT_GUARD_TTL_MS);
  const effectiveShardIndex = resolveShardIndex(shardIndex);

  async function getOrLoad(workspaceId) {
    const wid = parsePositiveWorkspaceId(workspaceId);
    if (!wid || typeof sql !== 'function') {
      return { workspaceId: wid, wsSettings: null, resolvedCookie: null, poolSession: null, authHooks: null, cookieSource: '' };
    }
    if (entries.has(wid)) return entries.get(wid);
    if (inflight.has(wid)) return inflight.get(wid);

    const loadPromise = (async () => {
      const [bundle, pool] = await Promise.all([
        getWorkspaceSettingsBundle(sql, wid, { includeCookieEnc: false, env }),
        loadWorkspaceCookiePool(sql, wid, { env, enabledOnly: true })
      ]);
      const resolvedFleetPacing = resolvePhase1AFleetPacing(fleetPacing, { authLane, enabledCookieCount, poolLength: pool.cookies.length });
      const poolSession = createCookiePoolSession(sql, wid, {
        cookies: pool.cookies, shardIndex: effectiveShardIndex, guardTtlMs: safeTtlMs,
        ...(authLane ? { authLane } : {}), ...(resolvedFleetPacing ? { fleetPacing: resolvedFleetPacing } : {})
      });
      const primarySel = poolSession.size > 0
        ? await poolSession.selectActiveCookie({ allowSleepWhenAllCooling: false })
        : null;
      const firstUsable = primarySel?.ok ? primarySel : null;
      const fallbackSlot = !firstUsable && pool.cookies.length > 0 ? pool.cookies[0] : null;
      const allDecryptFailed = pool.cookies.length === 0 && pool.decryptFailedCount > 0;
      const resolvedCookie = firstUsable
        ? { workspaceId: wid, cookieId: firstUsable.cookieId, rawCookie: firstUsable.cookie, formattedCookie: firstUsable.formattedCookie, hasCookie: true, decryptFailed: false, misconfigured: false, source: firstUsable.cookieSource }
        : (fallbackSlot
            ? { workspaceId: wid, cookieId: fallbackSlot.id, rawCookie: fallbackSlot.rawCookie, formattedCookie: fallbackSlot.formattedCookie, hasCookie: true, decryptFailed: false, misconfigured: false, source: fallbackSlot.source }
            : { workspaceId: wid, cookieId: null, rawCookie: '', formattedCookie: '', hasCookie: false, decryptFailed: allDecryptFailed, misconfigured: allDecryptFailed, ...(allDecryptFailed ? { errorCode: pool.firstDecryptError || 'SECRET_DECRYPT_FAILED' } : {}), source: allDecryptFailed ? 'decrypt_error' : 'none' });
      const entry = {
        workspaceId: wid, wsSettings: bundle?.wsSettings || null, resolvedCookie, poolSession,
        authHooks: firstUsable?.authHooks || poolSession.createAuthHooks?.() || poolSession.getPrimaryAuthHooks(),
        cookieSource: resolvedCookie.source || ''
      };
      entries.set(wid, entry);
      return entry;
    })();

    inflight.set(wid, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (inflight.get(wid) === loadPromise) inflight.delete(wid);
    }
  }

  async function flushAll() {
    let firstFatal = null;
    const tasks = [];
    for (const entry of entries.values()) {
      const flusher = isPoolSession(entry?.poolSession)
        ? entry.poolSession
        : (isHoistedAuthHooks(entry?.authHooks) ? entry.authHooks : null);
      if (flusher) {
        tasks.push(
          Promise.resolve(flusher.flushTelemetry()).catch((err) => {
            if (isFatalPgSqlError(err) && !firstFatal) firstFatal = err;
          })
        );
      }
    }
    if (tasks.length > 0) await Promise.all(tasks);
    if (firstFatal) throw firstFatal;
  }

  return {
    getOrLoad,
    flushAll,
    get size() { return entries.size; }
  };
}

/**
 * Executes a Zone-A SERP auth burst through the unified `createCookiePoolSession` runtime
 * (hoisted shard `poolSession`, caller-injected `hoistedAuthHooks`, DB-backed pool session,
 * or WeakMap-cached standalone single-cookie session).
 */
export async function executeZoneASerpAuthBurst(sql, {
  workspaceId, keywordId, cookieId = null, cookieSource = '', rawCookie = '',
  hoistedAuthHooks = null, poolSession = null, env = null, shardIndex = null,
  fleetPacing = null, enabledCookieCount = null, authLane = null,
  authLeaseMode = null, maxCooldownWaitMs = null, signal = null, runBurstFn
}) {
  if (signal?.aborted) throw signal.reason || new DOMException('The operation was aborted.', 'AbortError');
  let authLeaseReason = null;
  const explicitWait = parseStrictFiniteNumber(maxCooldownWaitMs);
  const effectiveMaxWaitMs = (explicitWait !== null && explicitWait >= 0)
    ? Math.floor(explicitWait)
    : (authLeaseMode === 'fleet' ? PHASE1A_PARETO_POLICY.maxInShardCooldownWaitMs : undefined);

  const execViaPoolSession = async (session) => {
    const out = await session.runWithCookieFailover(async (sel) => {
      try {
        return await runBurstFn({
          rawCookie: sel.cookie,
          cookieId: sel.cookieId,
          cookieSource: sel.cookieSource,
          authHooks: sel.authHooks,
          poolSession: session,
          markExpired: (reason) => sel.authHooks.onAuthExpired({ status: 401, reason })
        });
      } catch (authErr) {
        if (isFatalPgSqlError(authErr) || isAbortError(authErr, signal)) throw authErr;
        if (authErr?.code === 'AUTH_COOKIE_UNAVAILABLE') return { failover: true, status: authErr.status || 429 };
        if (isCircuitBreakerOpenError(authErr)) return { failover: true, circuitBreakerOpen: true };
        const errStatus = Number(authErr?.httpStatus ?? authErr?.status ?? 0);
        if (isRateLimitedAuthError(authErr, errStatus) && !authErr?._authCooldownRecorded) {
          if (authErr && typeof authErr === 'object') authErr._authCooldownRecorded = true;
          const cd = await sel.authHooks.onAuthCooldown({
            status: errStatus,
            retryAfterSec: authErr.retryAfterSec ?? undefined,
            retryAfter: authErr.retryAfter ?? null,
            reason: 'serp_auth_rate_limit'
          });
          if (cd?.triggered) return { failover: true };
        }
        console.warn(`[crawlKeywordSERP] Auth pass warning for keyword ${keywordId} cookie=${sel.cookieId} (degrading/failing over):`, authErr?.message || authErr);
        return { failover: false };
      }
    }, { allowSleepWhenAllCooling: true, ...(effectiveMaxWaitMs !== undefined ? { maxCooldownWaitMs: effectiveMaxWaitMs } : {}), ...(signal ? { signal } : {}) });
    if (signal?.aborted || out.aborted || out.reason === 'aborted') {
      throw signal?.reason || new DOMException('The operation was aborted.', 'AbortError');
    }
    if (!out.ok) {
      authLeaseReason = out.allCooling
        ? 'cooldown_active'
        : (out.lastResult?.circuitBreakerOpen ? 'circuit_breaker_open' : (out.reason || 'cookie_unhealthy'));
    }
    return { authLeaseReason };
  };

  if (isPoolSession(poolSession) && poolSession.size > 0) {
    return execViaPoolSession(poolSession);
  }

  if (isHoistedAuthHooks(hoistedAuthHooks)) {
    const pre = await hoistedAuthHooks.beforeAuthRequest();
    if (pre?.blocked) {
      authLeaseReason = pre.status === 429 ? 'cooldown_active' : 'cookie_unhealthy';
      return { authLeaseReason };
    }
    try {
      const burstOut = await runBurstFn({
        rawCookie,
        cookieId,
        cookieSource,
        authHooks: hoistedAuthHooks,
        markExpired: (reason) => hoistedAuthHooks.onAuthExpired?.({ status: 401, reason })
      });
      if (burstOut?.circuitBreakerOpen) authLeaseReason = 'circuit_breaker_open';
      else if (burstOut?.localAuthBlocked) authLeaseReason = burstOut.status === 429 ? 'cooldown_active' : 'cookie_unhealthy';
    } catch (authErr) {
      if (isFatalPgSqlError(authErr) || isAbortError(authErr, signal)) throw authErr;
      if (isCircuitBreakerOpenError(authErr)) {
        authLeaseReason = 'circuit_breaker_open';
        return { authLeaseReason };
      }
      const errStatus = Number(authErr?.httpStatus ?? authErr?.status ?? 0);
      if (isRateLimitedAuthError(authErr, errStatus) && !authErr?._authCooldownRecorded) {
        if (authErr && typeof authErr === 'object') authErr._authCooldownRecorded = true;
        await hoistedAuthHooks.onAuthCooldown({
          status: errStatus,
          retryAfterSec: authErr.retryAfterSec ?? undefined,
          retryAfter: authErr.retryAfter ?? null,
          reason: 'serp_auth_rate_limit'
        });
      }
      console.warn(`[crawlKeywordSERP] Auth pass warning for keyword ${keywordId} (degrading to Guest pass):`, authErr?.message || authErr);
    }
    return { authLeaseReason };
  }

  if (typeof sql === 'function' && workspaceId) {
    const isPoolBacked = !cookieSource || cookieSource.startsWith(`workspace:${workspaceId}:pool:`);
    if (isPoolBacked) {
      const pool = await loadWorkspaceCookiePool(sql, workspaceId, { env, enabledOnly: true });
      if (pool.cookies.length > 0) {
        const resolvedFleetPacing = resolvePhase1AFleetPacing(fleetPacing, { authLane, enabledCookieCount, poolLength: pool.cookies.length });
        const localSession = createCookiePoolSession(sql, workspaceId, {
          cookies: pool.cookies, shardIndex: resolveShardIndex(shardIndex), guardTtlMs: DEFAULT_GUARD_TTL_MS,
          ...(authLane ? { authLane } : {}), ...(resolvedFleetPacing ? { fleetPacing: resolvedFleetPacing } : {})
        });
        try {
          return await execViaPoolSession(localSession);
        } finally {
          await localSession.flushTelemetry();
        }
      }
    }
  }

  const standaloneFleetPacing = resolvePhase1AFleetPacing(fleetPacing, { authLane, enabledCookieCount, poolLength: 1 });
  const standaloneSession = getOrCreateStandaloneSerpSession(sql, {
    workspaceId, cookieId, cookieSource, rawCookie, shardIndex,
    fleetPacing: standaloneFleetPacing, authLane, guardTtlMs: DEFAULT_GUARD_TTL_MS
  });
  try {
    return await execViaPoolSession(standaloneSession);
  } finally {
    await standaloneSession.flushTelemetry();
  }
}
