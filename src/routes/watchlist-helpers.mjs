/**
 * src/routes/watchlist-helpers.mjs
 *
 * Extracted workflow, gate-before-insert pulse, inline sync, cache invalidation,
 * and bulk mutation helpers for `src/routes/watchlist.mjs` (`<= 418 NL`, 0 SCCs).
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import {
  redactSecrets, jsonResponse, checkPinterestCircuitBreaker, tripPinterestCircuitBreaker,
  invalidateEdgeCache, sendPinterestCircuitBreakerResponse
} from '../http/security-and-response.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../http/github-workflow.mjs';
import { TtlSingleflightCache } from '../lib/ttl-cache.mjs';
import {
  domainIntelligenceCache, creatorIntelligenceCache, registerWorkspaceCache,
  invalidateFolderCache, invalidateGlobalPulseCache
} from '../lib/cache-registry.mjs';
import { invalidateWorkspaceMutation } from '../modules/workspaces/workspace-invalidation.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { fetchUserResource } from '../core/pinterest/index.mjs';
import {
  markCompetitorRemoved404,
  markExistingCreatorsPersonalChurn,
  pruneDeadZeroOneCreators,
  syncCompetitorProfile
} from '../modules/creators/competitors-crud.mjs';
import { isNonActiveProfileSyncResult } from '../modules/creators/competitors-profile-sync-helpers.mjs';
import { quickPulseCreator } from '../modules/creators/creator-harvest-and-archive.mjs';
import {
  classifyFetchedCreatorProfile,
  isExistingBusinessProfileRow,
  upsertCreatorNonBusinessCacheBatch
} from '../modules/workspaces/creator-metrics-due-sql.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { bulkUpdateWatchlistItems } from '../modules/workspaces/watchlist-service.mjs';
import { parseBulkWatchlistIds, normalizeBulkUpdatePayload, ensureWatchlistCompetitorProfileRow } from '../modules/workspaces/watchlist-bulk.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { resolveEffectiveWorkspaceId } from './route-helpers.mjs';
import { createDisconnectAbortController } from './route-bounds-helpers.mjs';

const INITIAL_GLOBAL_FETCH = globalThis.fetch;
const MAX_INLINE_METRICS_SYNC = 10;

export const watchlistListCache = registerWorkspaceCache(
  'watchlistListCache',
  new TtlSingleflightCache({ maxEntries: 150, maxBytes: 8 * 1024 * 1024, defaultTtlMs: 15_000 }),
  { scope: 'watchlist', epochScopes: ['watchlist', 'creators', 'domains', 'pins', 'folders'], workspaceScoped: true }
);

function isUnmockedOfflineTestMode(env) {
  return String(env?.NODE_ENV ?? process.env.NODE_ENV ?? '').trim().toLowerCase() === 'test'
    && globalThis.fetch === INITIAL_GLOBAL_FETCH;
}

export async function bustAllWorkspaceStudioCaches(workspaceId, pinId = null) {
  const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
  invalidateWorkspaceMutation(effectiveWid, {
    ...(pinId ? { pinId } : {}),
    scopes: ['watchlist', 'creators', 'domains', 'pins', 'folders', 'pulse', 'search', 'taxonomy'],
    edgePrefixes: ['domains:leaderboard', 'domains:dossier', 'pinarchive']
  });
  domainIntelligenceCache.invalidateWorkspace(effectiveWid, '');
  creatorIntelligenceCache.invalidateWorkspace(effectiveWid, '');
  invalidateFolderCache(null, effectiveWid);
  await Promise.all([
    Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:`)).catch(() => {}),
    invalidateGlobalPulseCache(effectiveWid).catch(() => {})
  ]);
}

export function sendBreaker429(reply, cb) {
  const retrySec = Math.max(1, Number(cb?.remaining_seconds ?? cb?.remainingSeconds) || 60);
  return sendPinterestCircuitBreakerResponse({
    active: true,
    host: cb?.host || 'www',
    remaining_seconds: retrySec,
    reason: cb?.reason || `Pinterest www host circuit breaker active (${retrySec}s remaining).`
  }, reply);
}

export async function errJson(err, fallbackStatus = 500, { env = null, reply = null } = {}) {
  const safeFallback = Number(fallbackStatus) >= 500 ? Number(fallbackStatus) : 500;
  return await handleRouteContractError(err, {
    env,
    reply,
    allowedStatuses: [400, 404, 409, 422, 502, 503],
    fallbackStatus: safeFallback,
    cacheSeconds: -1
  });
}

export async function dispatchCreatorFullSweepWorkflow(sql, env, workspaceId, username) {
  await ensureWatchlistCompetitorProfileRow(sql, username, { clearPulseOnly: true });
  return dispatchGitHubWorkflow(env, {
    workflowFile: 'crawler-pipeline.yml', allowPat: true,
    inputs: { target_account: username, crawl_mode: 'sharded_boards', workspace_id: String(workspaceId) }
  });
}

function isItemEligibleForFullSweepFleet(item) {
  return Boolean(
    item
    && String(item.entity_type || '').toLowerCase() === 'creator'
    && item.sweep_mode === 'full_sweep'
    && !item.is_paused
    && item.should_dispatch_full_sweep !== false
  );
}

async function dispatchCreatorsFullSweepBatch(sql, env, workspaceId, usernames, { signal = null } = {}) {
  const uniqueUsers = [...new Set(
    (Array.isArray(usernames) ? usernames : [])
      .map((u) => String(u || '').trim())
      .filter(Boolean)
  )];
  if (uniqueUsers.length === 0) return { ok: false, skipped: true };
  if (!resolveGitHubAuth(env, { allowPat: true })?.token) return { ok: false, error: 'GITHUB_TOKEN_MISSING' };
  for (const username of uniqueUsers) {
    if (signal?.aborted) return { ok: false, aborted: true };
    await ensureWatchlistCompetitorProfileRow(sql, username, { clearPulseOnly: true });
  }
  if (signal?.aborted) return { ok: false, aborted: true };
  return dispatchGitHubWorkflow(env, {
    workflowFile: 'crawler-pipeline.yml', allowPat: true,
    inputs: { target_account: uniqueUsers.join(','), crawl_mode: 'sharded_boards', workspace_id: String(workspaceId) }
  });
}

export async function maybeDispatchCreatorFullSweepFleet(sql, env, workspaceId, item) {
  if (!isItemEligibleForFullSweepFleet(item)) return false;
  if (!resolveGitHubAuth(env, { allowPat: true })?.token) return false;
  const dRes = await dispatchCreatorFullSweepWorkflow(sql, env, workspaceId, item.entity_key)
    .catch((err) => { if (isFatalPgSqlError(err)) throw err; return { ok: false }; });
  return Boolean(dRes?.ok);
}

export function parseWatchlistItemId(request) {
  const id = parseStrictPositiveInt(String(request.params?.id || ''));
  return id
    ? { ok: true, id }
    : { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer watchlist item ID is required.' }, 400, -1) };
}

export async function runGateBeforeInsertCreatorPulse(sql, env, reply, workspaceId, cleanKey) {
  const existingRows = await sql`
    SELECT id, username, display_name, avatar_url, website_url, monthly_reach, profile_views,
           total_pins, total_boards, follower_count, delta_reach_24h, delta_views_24h,
           profile_status, last_synced_at, metadata
    FROM competitor_profiles WHERE username = ${cleanKey} LIMIT 1;
  `;
  const existingProf = Array.isArray(existingRows) ? (existingRows[0] || null) : null;
  const isAlreadyHydrated = Boolean(existingProf?.id && existingProf.last_synced_at && (Number(existingProf.monthly_reach || 0) > 0 || Number(existingProf.profile_views || 0) > 0));
  if (isAlreadyHydrated || isUnmockedOfflineTestMode(env)) return { ok: true, profile: existingProf, pulsed: false };

  const cb = await checkPinterestCircuitBreaker(env, 'www');
  if (cb?.active) return { ok: false, response: sendBreaker429(reply, cb) };

  const liveRes = await fetchUserResource(cleanKey, '', { timeoutMs: 6500 });
  const isExistingBiz = isExistingBusinessProfileRow(existingProf);
  const classified = classifyFetchedCreatorProfile(liveRes, cleanKey, {
    isExistingBusinessProfile: isExistingBiz
  });
  if (classified.classification === 'not_found') {
    let tombRes = null;
    if (existingProf?.id) {
      tombRes = await markCompetitorRemoved404(sql, {
        entries: [{ id: existingProf.id, username: cleanKey, httpStatus: classified.httpStatus || 404 }]
      });
    }
    if (classified.shouldCache30d && (!existingProf?.id || Number(tombRes?.tombstoned_count || 0) > 0)) {
      await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
    }
    return { ok: false, response: jsonResponse({ success: false, error: 'CREATOR_NOT_FOUND', message: `@${cleanKey} does not exist on Pinterest and was not added to Watchlist.` }, 404, -1) };
  }
  if (classified.classification === 'personal' || classified.classification === 'dead_shell') {
    const isPersonal = classified.classification === 'personal';
    if (isPersonal) {
      if (existingProf?.id && isExistingBiz) {
        const churnRes = await markExistingCreatorsPersonalChurn(sql, [existingProf.id]);
        if (classified.shouldCache30d && Number(churnRes?.churned_count || 0) > 0) {
          await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
        }
      } else if (classified.shouldCache30d) {
        await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
      }
    } else if (classified.shouldCache30d) {
      await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
    } else if (existingProf?.id) {
      await pruneDeadZeroOneCreators(sql, {
        competitorIds: [existingProf.id],
        includeUnsynced: true,
        confirmedDead: true,
        deadReason: 'inactive',
        workspaceId
      });
    }
    return {
      ok: false,
      response: jsonResponse({
        success: false, error: isPersonal ? 'PERSONAL_ACCOUNT_NOT_ELIGIBLE' : 'CREATOR_NOT_ELIGIBLE',
        ...(isPersonal ? { is_personal_account: true } : {}),
        message: isPersonal
          ? `@${cleanKey} is a Pinterest Personal Account lacking business reach metrics and cannot be watchlisted.`
          : `@${cleanKey} is an inactive or empty Pinterest account and cannot be watchlisted.`
      }, 422, -1)
    };
  }
  if (classified.classification === 'transient_error') {
    if (classified.httpStatus === 429) {
      await tripPinterestCircuitBreaker(env, `Rate limit during watchlist creator pulse (@${cleanKey})`, 900, 'www').catch(() => {});
      return { ok: false, response: sendBreaker429(reply, { remaining_seconds: 60 }) };
    }
    return { ok: false, response: jsonResponse({ success: false, error: 'CREATOR_VERIFICATION_UNAVAILABLE', message: `Unable to verify @${cleanKey} on Pinterest right now (HTTP ${classified.httpStatus || 503}).` }, 503, -1) };
  }

  const synced = await syncCompetitorProfile(sql, cleanKey, '', {
    workspaceId, pulseOnly: true, forceRefresh: true, skipBoardsMetadata: true, fetchUserResource: async () => liveRes
  });
  return { ok: true, profile: synced || liveRes, pulsed: true };
}

export async function runInlineZeroCookieMetricsSync(sql, workspaceId, username, { signal = null } = {}) {
  const profileId = await ensureWatchlistCompetitorProfileRow(sql, username);
  let capturedProfile = null;
  const pulse = await quickPulseCreator(sql, profileId, '', {
    workspaceId, pulseOnly: true,
    syncCompetitorProfileFn: async (s, u, _c, opts) => {
      const synced = await syncCompetitorProfile(s, u, '', {
        ...opts, forceRefresh: true, skipBoardsMetadata: true,
        fetchUserResource: (handle) => fetchUserResource(handle, '', { timeoutMs: 6500, ...(signal ? { signal } : {}) })
      });
      capturedProfile = synced || null;
      return synced;
    }
  });
  if (isNonActiveProfileSyncResult(pulse) || isNonActiveProfileSyncResult(capturedProfile) || !capturedProfile) return pulse;
  const pickNum = (a, b) => (Number(a || 0) > 0 ? Number(a) : Number(b || 0));
  return {
    ...pulse, monthly_reach: pickNum(pulse.monthly_reach, capturedProfile.monthly_reach),
    profile_views: pickNum(pulse.profile_views, capturedProfile.profile_views),
    follower_count: pickNum(pulse.follower_count, capturedProfile.follower_count),
    total_pins: pickNum(pulse.total_pins, capturedProfile.total_pins),
    total_boards: Number(capturedProfile.total_boards || 0), website_url: capturedProfile.website_url || null,
    profile: capturedProfile || pulse.profile
  };
}

export async function handleBulkWatchlistPost(sql, env, ctx, reply, workspaceId, body, request = null) {
  const rawIds = Array.isArray(body?.ids) ? body.ids : body?.item_ids;
  const parsed = normalizeBulkUpdatePayload(body);
  const { controller, cleanup } = createDisconnectAbortController(request, reply);

  try {
    if (parsed.bulkAction === 'sync') {
      const cleanIds = parseBulkWatchlistIds(rawIds);
      const targetRows = await sql`
        SELECT id, entity_type, entity_key, sweep_mode, is_paused FROM workspace_watchlist
        WHERE workspace_id = ${workspaceId} AND id = ANY(${cleanIds}::bigint[]) AND entity_type = 'creator'
        ORDER BY id ASC;
      `;
      const list = Array.isArray(targetRows) ? targetRows : [];
      const metricsRows = list.filter((r) => String(r.sweep_mode || '').toLowerCase() !== 'full_sweep');
      const fullRows = list.filter((r) => String(r.sweep_mode || '').toLowerCase() === 'full_sweep');
      const inlineMetricsRows = metricsRows.slice(0, MAX_INLINE_METRICS_SYNC);
      const deferredMetricsRows = metricsRows.slice(MAX_INLINE_METRICS_SYNC);

      if (inlineMetricsRows.length > 0) {
        const cb = await checkPinterestCircuitBreaker(env, 'www');
        if (cb?.active) return sendBreaker429(reply, cb);
      }

      const results = [];
      let breakerTripped = false;
      for (const r of inlineMetricsRows) {
        if (controller.signal.aborted) {
          results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'metrics_only', ok: false, aborted: true, error: 'CLIENT_DISCONNECTED' });
          continue;
        }
        if (breakerTripped) {
          results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'metrics_only', ok: false, error: 'CIRCUIT_BREAKER_OPEN' });
          continue;
        }
        try {
          const res = await runInlineZeroCookieMetricsSync(sql, workspaceId, String(r.entity_key), { signal: controller.signal });
          results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'metrics_only', ok: true, is_paused: Boolean(r.is_paused), ...res });
        } catch (err) {
          if (isFatalPgSqlError(err)) throw err;
          if (controller.signal.aborted || err?.name === 'AbortError') {
            results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'metrics_only', ok: false, aborted: true, error: 'CLIENT_DISCONNECTED' });
            continue;
          }
          const msg = redactSecrets(err?.message || String(err));
          if (err?.status === 429 || err?.statusCode === 429 || msg.includes('429')) {
            breakerTripped = true;
            await tripPinterestCircuitBreaker(env, `Rate limit in bulk watchlist sync: ${msg}`, 900, 'www').catch(() => {});
          }
          results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'metrics_only', ok: false, error: msg });
        }
      }
      for (const r of deferredMetricsRows) {
        results.push({
          id: Number(r.id), username: r.entity_key, crawl_mode: 'metrics_only',
          ok: false, deferred: true, error: 'INLINE_SYNC_CAP_EXCEEDED'
        });
      }

      let dispatchedCount = 0;
      if (fullRows.length > 0) {
        const hasGh = Boolean(resolveGitHubAuth(env, { allowPat: true })?.token);
        if (!hasGh) {
          for (const r of fullRows) {
            results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'full_sweep', ok: false, error: 'GITHUB_TOKEN_MISSING' });
          }
        } else if (controller.signal.aborted) {
          for (const r of fullRows) {
            results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'full_sweep', ok: false, dispatched: false, aborted: true, error: 'CLIENT_DISCONNECTED' });
          }
        } else {
          const dRes = await dispatchCreatorsFullSweepBatch(
            sql, env, workspaceId, fullRows.map((r) => String(r.entity_key)), { signal: controller.signal }
          ).catch((err) => { if (isFatalPgSqlError(err)) throw err; return { ok: false }; });
          const ok = Boolean(dRes?.ok);
          if (ok) dispatchedCount = fullRows.length;
          for (const r of fullRows) {
            results.push({
              id: Number(r.id), username: r.entity_key, crawl_mode: 'full_sweep',
              ok, dispatched: ok, is_paused: Boolean(r.is_paused),
              ...(dRes?.aborted ? { aborted: true, error: 'CLIENT_DISCONNECTED' } : {})
            });
          }
        }
      }
      await bustAllWorkspaceStudioCaches(workspaceId);
      schedulePostCrawlFanout({ sql, env, ctx, workspaceId, source: 'watchlist_bulk_sync', scopes: ['watchlist', 'creators', 'domains'] });
      return jsonResponse({
        success: true, bulk: true, action: 'sync',
        synced_count: results.filter((x) => x.crawl_mode === 'metrics_only' && x.ok).length,
        dispatched_count: dispatchedCount,
        ...(deferredMetricsRows.length > 0 ? { deferred_count: deferredMetricsRows.length, inline_sync_limit: MAX_INLINE_METRICS_SYNC } : {}),
        ...(controller.signal.aborted ? { aborted: true } : {}),
        results
      }, 200, -1);
    }

    const bulkRes = await bulkUpdateWatchlistItems(sql, { workspaceId, ids: rawIds, ...parsed });
    const eligibleFullItems = bulkRes.items.filter(isItemEligibleForFullSweepFleet);
    let fleetDispatchedCount = 0;
    if (eligibleFullItems.length > 0 && !controller.signal.aborted) {
      const dRes = await dispatchCreatorsFullSweepBatch(
        sql, env, workspaceId, eligibleFullItems.map((item) => String(item.entity_key)), { signal: controller.signal }
      ).catch((err) => { if (isFatalPgSqlError(err)) throw err; return { ok: false }; });
      if (dRes?.ok) fleetDispatchedCount = eligibleFullItems.length;
    }
    await bustAllWorkspaceStudioCaches(workspaceId);
    schedulePostCrawlFanout({ sql, env, ctx, workspaceId, source: 'watchlist_bulk_update', scopes: ['watchlist', 'creators', 'domains', 'pins'] });
    return jsonResponse({
      success: true, bulk: true, action: parsed.bulkAction || 'update',
      updated_count: bulkRes.updated_count, fleet_dispatched: fleetDispatchedCount > 0,
      fleet_dispatched_count: fleetDispatchedCount, items: bulkRes.items
    }, 200, -1);
  } finally {
    cleanup();
  }
}
