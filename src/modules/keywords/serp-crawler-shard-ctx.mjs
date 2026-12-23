/**
 * src/modules/keywords/serp-crawler-shard-ctx.mjs
 *
 * Hoisted Per-Workspace Multi-Cookie Shard Context & Lock-Free Zone-A Failover Helper (`<= 240 NL`, 0 SCCs).
 * Loads all enabled `workspace_cookie_pool` cookies once per workspace per shard, assigns primary slot
 * `pool[shardIndex % pool.length]` with hash-sorted anti-stampede backups, and flushes batched
 * per-cookie telemetry (`WHERE id = $cookieId`) once in shard `finally`.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  getWorkspaceSettingsBundle,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { loadWorkspaceCookiePool } from '../workspaces/cookie-pool.mjs';
import { resolvePoolCookieId } from '../workspaces/auth-session-sql.mjs';
import {
  runWorkspaceAuthSession,
  createWorkspacePinterestAuthHooks,
  createShardCookiePoolSession,
  recordWorkspaceAuthCooldown
} from '../workspaces/auth-session-guard.mjs';
import { readStandaloneSerp412Count, writeStandaloneSerp412Count } from './serp-crawler-fetch.mjs';

const AUTH_GUARD_TTL_MS = 15_000;

function isHoistedAuthHooks(hooks) {
  return Boolean(
    hooks &&
    typeof hooks === 'object' &&
    typeof hooks.beforeAuthRequest === 'function' &&
    typeof hooks.onAuthCooldown === 'function' &&
    typeof hooks.flushTelemetry === 'function'
  );
}

function isPoolSession(session) {
  return Boolean(
    session &&
    typeof session === 'object' &&
    typeof session.runWithCookieFailover === 'function' &&
    typeof session.flushTelemetry === 'function'
  );
}

function resolveShardIndex(explicitIndex) {
  const candidates = [
    explicitIndex,
    typeof process !== 'undefined' ? process.env?.WORKER_INDEX : null,
    typeof process !== 'undefined' ? process.env?.SHARD_INDEX : null
  ];
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return 0;
}

/**
 * Resolves effective capsule mode honoring `workspace_settings.default_capsule_mode`.
 */
export function resolveEffectiveCapsuleMode(explicitMode, wsSettings = null) {
  const rawExplicit = typeof explicitMode === 'string' ? explicitMode.trim().toLowerCase() : '';
  if (rawExplicit === 'raw_capsule') return 'raw_capsule';
  if (rawExplicit === 'smart_compound') return 'smart_compound';
  return wsSettings?.default_capsule_mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
}

/**
 * Creates a shard-scoped per-workspace `{ wsSettings, resolvedCookie, poolSession, authHooks }` cache.
 * Deduplicates concurrent first-time loads across semaphore slots and flushes telemetry once via `flushAll()`.
 */
export function createShardWorkspaceContextCache(sql, {
  env = null,
  guardTtlMs = AUTH_GUARD_TTL_MS,
  shardIndex = null
} = {}) {
  const entries = new Map();
  const inflight = new Map();
  const safeTtlMs = Math.max(1000, Number(guardTtlMs) || AUTH_GUARD_TTL_MS);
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
      const poolSession = createShardCookiePoolSession({
        sql,
        workspaceId: wid,
        cookies: pool.cookies,
        shardIndex: effectiveShardIndex,
        guardTtlMs: safeTtlMs
      });
      const primarySel = poolSession.size > 0
        ? await poolSession.selectActiveCookie({ allowSleepWhenAllCooling: false })
        : null;
      const firstUsable = primarySel?.ok ? primarySel : null;
      const fallbackSlot = !firstUsable && pool.cookies.length > 0 ? pool.cookies[0] : null;
      const allDecryptFailed = pool.cookies.length === 0 && pool.decryptFailedCount > 0;
      const resolvedCookie = firstUsable
        ? {
            workspaceId: wid,
            cookieId: firstUsable.cookieId,
            rawCookie: firstUsable.cookie,
            formattedCookie: firstUsable.formattedCookie,
            hasCookie: true,
            decryptFailed: false,
            misconfigured: false,
            source: firstUsable.cookieSource
          }
        : (fallbackSlot
            ? {
                workspaceId: wid,
                cookieId: fallbackSlot.id,
                rawCookie: fallbackSlot.rawCookie,
                formattedCookie: fallbackSlot.formattedCookie,
                hasCookie: true,
                decryptFailed: false,
                misconfigured: false,
                source: fallbackSlot.source
              }
            : {
                workspaceId: wid,
                cookieId: null,
                rawCookie: '',
                formattedCookie: '',
                hasCookie: false,
                decryptFailed: allDecryptFailed,
                misconfigured: allDecryptFailed,
                ...(allDecryptFailed ? { errorCode: pool.firstDecryptError || 'SECRET_DECRYPT_FAILED' } : {}),
                source: allDecryptFailed ? 'decrypt_error' : 'none'
              });
      const entry = {
        workspaceId: wid,
        wsSettings: bundle?.wsSettings || null,
        resolvedCookie,
        poolSession,
        authHooks: firstUsable?.authHooks || poolSession.getPrimaryAuthHooks(),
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
 * Executes a Zone-A SERP auth burst with deterministic multi-cookie pool failover
 * (hoisted shard `poolSession`, standalone pool failover, or caller-injected `hoistedAuthHooks`).
 */
export async function executeZoneASerpAuthBurst(sql, {
  workspaceId,
  keywordId,
  cookieId = null,
  cookieSource = '',
  rawCookie = '',
  hoistedAuthHooks = null,
  poolSession = null,
  env = null,
  shardIndex = null,
  runBurstFn
}) {
  let authLeaseReason = null;

  const execViaPoolSession = async (session) => {
    const out = await session.runWithCookieFailover(async (sel) => {
      try {
        return await runBurstFn({
          rawCookie: sel.cookie,
          cookieId: sel.cookieId,
          cookieSource: sel.cookieSource,
          authHooks: sel.authHooks,
          markExpired: (reason) => sel.authHooks.onAuthExpired({ status: 401, reason })
        });
      } catch (authErr) {
        if (isFatalPgSqlError(authErr)) throw authErr;
        const errStatus = Number(authErr?.httpStatus ?? authErr?.status ?? 0);
        if ((errStatus === 429 || errStatus === 403) && !authErr?._authCooldownRecorded) {
          if (authErr && typeof authErr === 'object') authErr._authCooldownRecorded = true;
          const cd = await sel.authHooks.onAuthCooldown({
            status: errStatus,
            retryAfterSec: authErr.retryAfterSec || 90,
            retryAfter: authErr.retryAfter,
            reason: 'serp_auth_rate_limit'
          });
          if (cd?.triggered) return { failover: true };
        }
        console.warn(`[crawlKeywordSERP] Auth pass warning for keyword ${keywordId} cookie=${sel.cookieId} (degrading/failing over):`, authErr?.message || authErr);
        return { failover: false };
      }
    }, { allowSleepWhenAllCooling: true });
    if (!out.ok) {
      authLeaseReason = out.allCooling ? 'cooldown_active' : (out.reason || 'cookie_unhealthy');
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
      await runBurstFn({
        rawCookie,
        cookieId,
        cookieSource,
        authHooks: hoistedAuthHooks,
        markExpired: (reason) => hoistedAuthHooks.onAuthExpired?.({ status: 401, reason })
      });
    } catch (authErr) {
      if (isFatalPgSqlError(authErr)) throw authErr;
      const errStatus = Number(authErr?.httpStatus ?? authErr?.status ?? 0);
      if ((errStatus === 429 || errStatus === 403) && !authErr?._authCooldownRecorded) {
        if (authErr && typeof authErr === 'object') authErr._authCooldownRecorded = true;
        await hoistedAuthHooks.onAuthCooldown({
          status: errStatus,
          retryAfterSec: authErr.retryAfterSec || 90,
          retryAfter: authErr.retryAfter,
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
        const localSession = createShardCookiePoolSession({
          sql,
          workspaceId,
          cookies: pool.cookies,
          shardIndex: resolveShardIndex(shardIndex),
          guardTtlMs: AUTH_GUARD_TTL_MS
        });
        try {
          return await execViaPoolSession(localSession);
        } finally {
          await localSession.flushTelemetry();
        }
      }
    }
    const standaloneKey = resolvePoolCookieId(cookieId, cookieSource) ?? (workspaceId ? `ws:${workspaceId}` : null);
    const standaloneState = { consecutive412Count: readStandaloneSerp412Count(standaloneKey) };
    let sessionOut;
    try {
      sessionOut = await runWorkspaceAuthSession(
        sql,
        workspaceId,
        async ({ authHooks, markExpired, cookieId: cid, cookieSource: csrc }) => runBurstFn({
          rawCookie,
          cookieId: cid ?? cookieId,
          cookieSource: csrc || cookieSource,
          authHooks,
          markExpired
        }),
        { cookieId, cookieSource, authState: standaloneState }
      );
    } finally {
      writeStandaloneSerp412Count(standaloneKey, standaloneState.degraded ? 0 : standaloneState.consecutive412Count);
    }
    if (sessionOut && sessionOut.blocked) authLeaseReason = sessionOut.reason || 'auth_blocked';
    return { authLeaseReason };
  }

  const standaloneKey = resolvePoolCookieId(cookieId, cookieSource) ?? (workspaceId ? `ws:${workspaceId}` : null);
  const standaloneState = { consecutive412Count: readStandaloneSerp412Count(standaloneKey) };
  const authHooks = createWorkspacePinterestAuthHooks({ sql, workspaceId, cookieId, cookieSource, authState: standaloneState });
  try {
    await runBurstFn({
      rawCookie,
      cookieId,
      cookieSource,
      authHooks,
      markExpired: (reason) => authHooks.onAuthExpired?.({ status: 401, reason })
    });
  } catch (authErr) {
    if (isFatalPgSqlError(authErr)) throw authErr;
    const errStatus = Number(authErr?.httpStatus ?? authErr?.status ?? 0);
    if ((errStatus === 429 && authErr?.retryAfter) || errStatus === 403) {
      await recordWorkspaceAuthCooldown(sql, workspaceId, {
        cookieId,
        cookieSource,
        status: errStatus,
        retryAfterSec: authErr.retryAfterSec || 90,
        reason: 'serp_auth_rate_limit'
      });
    }
    console.warn(`[crawlKeywordSERP] Auth pass warning for keyword ${keywordId} (degrading to Guest pass):`, authErr?.message || authErr);
  } finally {
    writeStandaloneSerp412Count(standaloneKey, standaloneState.degraded ? 0 : standaloneState.consecutive412Count);
    await authHooks.flushTelemetry();
  }
  return { authLeaseReason };
}
