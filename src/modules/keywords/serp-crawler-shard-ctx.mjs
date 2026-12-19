/**
 * src/modules/keywords/serp-crawler-shard-ctx.mjs
 *
 * Hoisted Per-Workspace Shard Context & Zone-A Auth Burst Helper (`<= 160 NL`, 0 SCCs).
 * Eliminates Phase 1A per-keyword `workspace_settings` SELECT/decrypt/UPDATE lock storms by
 * hoisting ONE `{ wsSettings, resolvedCookie, authHooks }` bundle per workspace per shard and
 * flushing Zone-A telemetry ONCE in the shard's `finally` block.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  getWorkspaceSettingsBundle,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import {
  runWorkspaceAuthSession,
  createWorkspacePinterestAuthHooks,
  recordWorkspaceAuthCooldown
} from '../workspaces/auth-session-guard.mjs';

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
 * Creates a shard-scoped per-workspace `{ wsSettings, resolvedCookie, authHooks }` cache.
 * Deduplicates concurrent first-time loads across semaphore slots and flushes telemetry once via `flushAll()`.
 */
export function createShardWorkspaceContextCache(sql, { env = null, guardTtlMs = AUTH_GUARD_TTL_MS } = {}) {
  const entries = new Map();
  const inflight = new Map();
  const safeTtlMs = Math.max(1000, Number(guardTtlMs) || AUTH_GUARD_TTL_MS);

  async function getOrLoad(workspaceId) {
    const wid = parsePositiveWorkspaceId(workspaceId);
    if (!wid || typeof sql !== 'function') {
      return { workspaceId: wid, wsSettings: null, resolvedCookie: null, authHooks: null };
    }
    if (entries.has(wid)) return entries.get(wid);
    if (inflight.has(wid)) return inflight.get(wid);

    const loadPromise = (async () => {
      const bundle = await getWorkspaceSettingsBundle(sql, wid, {
        includeCookieEnc: true,
        env
      });
      const cookieSource = `workspace:${wid}:pinterest_cookie_enc`;
      const authHooks = createWorkspacePinterestAuthHooks({
        sql,
        workspaceId: wid,
        cookieSource,
        checkSharedGuard: true,
        guardTtlMs: safeTtlMs
      });
      const entry = {
        workspaceId: wid,
        wsSettings: bundle?.wsSettings || null,
        resolvedCookie: bundle?.resolvedCookie || null,
        authHooks,
        cookieSource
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
      if (isHoistedAuthHooks(entry?.authHooks)) {
        tasks.push(
          Promise.resolve(entry.authHooks.flushTelemetry()).catch((err) => {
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
 * Executes a Zone-A SERP auth burst using either a caller-hoisted `authHooks` instance
 * (0 per-keyword `workspace_settings` SELECT/UPDATE cycles; telemetry flushed once by shard `finally`)
 * or a standalone `runWorkspaceAuthSession` for interactive/single-keyword callers.
 */
export async function executeZoneASerpAuthBurst(sql, {
  workspaceId,
  keywordId,
  cookieSource,
  hoistedAuthHooks = null,
  runBurstFn
}) {
  let authLeaseReason = null;

  if (isHoistedAuthHooks(hoistedAuthHooks)) {
    const pre = await hoistedAuthHooks.beforeAuthRequest();
    if (pre?.blocked) {
      authLeaseReason = pre.status === 429 ? 'cooldown_active' : 'cookie_unhealthy';
      return { authLeaseReason };
    }
    try {
      await runBurstFn(
        hoistedAuthHooks,
        (reason) => hoistedAuthHooks.onAuthExpired?.({ status: 401, reason })
      );
    } catch (authErr) {
      if (isFatalPgSqlError(authErr)) throw authErr;
      if (authErr?.httpStatus === 429 && !authErr?._authCooldownRecorded) {
        if (authErr && typeof authErr === 'object') authErr._authCooldownRecorded = true;
        await hoistedAuthHooks.onAuthCooldown({
          status: 429,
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
    const sessionOut = await runWorkspaceAuthSession(
      sql,
      workspaceId,
      async ({ authHooks, markExpired }) => runBurstFn(authHooks, markExpired),
      { cookieSource }
    );
    if (sessionOut && sessionOut.blocked) {
      authLeaseReason = sessionOut.reason || 'auth_blocked';
    }
    return { authLeaseReason };
  }

  const authHooks = createWorkspacePinterestAuthHooks({ sql, workspaceId, cookieSource });
  try {
    await runBurstFn(authHooks, (reason) => authHooks.onAuthExpired?.({ status: 401, reason }));
  } catch (authErr) {
    if (isFatalPgSqlError(authErr)) throw authErr;
    if (authErr?.httpStatus === 429 && authErr?.retryAfter) {
      await recordWorkspaceAuthCooldown(sql, workspaceId, {
        status: 429,
        retryAfterSec: authErr.retryAfterSec || 90,
        reason: 'serp_auth_rate_limit'
      });
    }
    console.warn(`[crawlKeywordSERP] Auth pass warning for keyword ${keywordId} (degrading to Guest pass):`, authErr?.message || authErr);
  } finally {
    await authHooks.flushTelemetry();
  }
  return { authLeaseReason };
}
