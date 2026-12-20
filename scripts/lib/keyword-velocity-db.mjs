/**
 * scripts/lib/keyword-velocity-db.mjs
 *
 * Phase 1A SERP Orchestration Helpers, Top-N Inheritance, Workspace Ownership Resolvers,
 * & Shared Auth Session Coordination.
 */

import {
  jsonbParam,
  withDbRetry,
  isTransientPgConnectionError,
  isStatementTimeoutError
} from '../../src/db/client.mjs';
import { crawlKeywordSERP } from '../../src/modules/keywords/serp-crawler.mjs';
import { fetchSerpSearchPages } from '../../src/modules/keywords/serp-crawler-fetch.mjs';
import { createShardWorkspaceContextCache } from '../../src/modules/keywords/serp-crawler-shard-ctx.mjs';
import { getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
import { getWorkspaceAuthGuardState } from '../../src/modules/workspaces/auth-session-guard.mjs';
import { activeSerpCampaignFilterSql } from '../../src/lib/sql-guards.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

const AUTH_STATE_CACHE_TTL_MS = 15_000;
const UNHEALTHY_COOKIE_STATES = new Set(['expired', 'missing', 'decrypt_failed']);

/**
 * Resolves dynamic Daily Pulse SERP fetch depth for a keyword via
 * `MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25))`
 * across all active SERP campaigns containing it, clamped strictly within `[5, 50]`.
 */
export async function resolveKeywordMaxSerpTopN(targetSql, keywordId, { min = 5, max = 50, workspaceId = null } = {}) {
  const kid = Number(keywordId);
  if (!targetSql || typeof targetSql !== 'function' || !kid) return null;
  const lo = Math.max(1, Number(min) || 5);
  const hi = Math.min(50, Math.max(lo, Number(max) || 50));
  const cleanWid = toPositiveIntOrNull(workspaceId);
  const rows = await targetSql`
    SELECT MAX(top_n)::int AS max_top_n
    FROM (
      SELECT COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)::int AS top_n
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kfi.keyword_id = ${kid}
        AND kfi.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
        AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}
      UNION ALL
      SELECT COALESCE(ws_u.default_serp_top_n, 25)::int AS top_n
      FROM workspace_keywords wk_u
      LEFT JOIN workspace_settings ws_u ON ws_u.workspace_id = wk_u.workspace_id
      WHERE wk_u.keyword_id = ${kid}
        AND wk_u.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR wk_u.workspace_id = ${cleanWid})
        AND NOT EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_u
          JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
          WHERE kfi_u.keyword_id = wk_u.keyword_id
            AND kf_u.workspace_id = wk_u.workspace_id
        )
    ) effective_quotas;
  `;
  const raw = rows?.[0]?.max_top_n;
  if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) return null;
  return Math.min(hi, Math.max(lo, Math.round(Number(raw))));
}

/**
 * Organic SERP Top-N pins live canonically in `keyword_serp_positions` and are NEVER
 * auto-cloned into manual `campaign_tracked_pins` (`source_type = 'search'`).
 */
function syncKeywordTopNIntoCampaigns(targetSql, keywordId, { workspaceId = null } = {}) {
  const kid = Number(keywordId);
  if (!targetSql || typeof targetSql !== 'function' || !kid) {
    return { campaigns: 0, synced: 0, auto_clone_disabled: true };
  }
  return { campaigns: 0, synced: 0, workspace_id: toPositiveIntOrNull(workspaceId), keyword_id: kid, auto_clone_disabled: true };
}

async function resolveKeywordOwnerWorkspaces(
  targetSql,
  keywordId,
  { explicitFolderId = null, explicitWorkspaceId = null, activeOnly = false } = {}
) {
  const widExplicit = toPositiveIntOrNull(explicitWorkspaceId);
  if (widExplicit !== null) return [widExplicit];
  if (!targetSql || typeof targetSql !== 'function') return [];

  const fid = toPositiveIntOrNull(explicitFolderId);
  if (fid !== null) {
    const rows = await targetSql`
      SELECT workspace_id::int AS workspace_id
      FROM keyword_folders
      WHERE id = ${fid}
      LIMIT 1;
    `;
    return (rows || []).map((r) => toPositiveIntOrNull(r.workspace_id)).filter((n) => n !== null);
  }

  const kid = toPositiveIntOrNull(keywordId);
  if (kid === null) return [];
  const kfiActiveClause = activeOnly
    ? targetSql`AND kfi.is_active = TRUE AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}`
    : targetSql``;
  const wkActiveClause = activeOnly
    ? targetSql`
        AND wk.is_active = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_u
          WHERE kfi_u.workspace_id = wk.workspace_id AND kfi_u.keyword_id = wk.keyword_id
        )
      `
    : targetSql``;
  const rows = await targetSql`
    SELECT DISTINCT ws_id::int AS workspace_id
    FROM (
      SELECT kf.workspace_id AS ws_id
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kfi.keyword_id = ${kid} ${kfiActiveClause}
      UNION
      SELECT wk.workspace_id AS ws_id
      FROM workspace_keywords wk
      WHERE wk.keyword_id = ${kid} ${wkActiveClause}
    ) owners
    ORDER BY workspace_id ASC;
  `;
  return (rows || []).map((r) => toPositiveIntOrNull(r.workspace_id)).filter((n) => n !== null);
}

export function classifyFatalSerpSqlError(err) {
  if (isTransientPgConnectionError(err) || isStatementTimeoutError(err)) return false;
  const sqlState = String(err?.code || '');
  return /^(22|42|23)/.test(sqlState) || /jsonb_to_recordset|syntax error|column .* does not exist/i.test(String(err?.message || ''));
}

export async function stampPhase1ABarrierToken(sql, kid, token, leaseToken, workspaceId = null) {
  const barrierSql = sql?.noRetry || sql;
  const cleanWid = toPositiveIntOrNull(workspaceId);
  const cleanToken = String(token || 'default').trim() || 'default';
  const entryPatch = { [cleanToken]: { completed_at: new Date().toISOString() } };
  await withDbRetry(async () => {
    await barrierSql`
      UPDATE tracked_keywords
      SET metadata = jsonb_set(
            (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END),
            '{phase1a_runs}',
            COALESCE(
              (
                SELECT jsonb_object_agg(k, v)
                FROM jsonb_each(
                  CASE WHEN jsonb_typeof(metadata->'phase1a_runs') = 'object' THEN metadata->'phase1a_runs' ELSE '{}'::jsonb END
                ) AS e(k, v)
                WHERE k <> ${cleanToken}
                  AND jsonb_typeof(v) = 'object'
                  AND (v->>'completed_at') ~ '^\\d{4}-\\d{2}-\\d{2}T'
                  AND (v->>'completed_at')::timestamptz >= NOW() - INTERVAL '24 hours'
              ),
              '{}'::jsonb
            ) || ${jsonbParam(barrierSql, entryPatch)},
            true
          ),
          updated_at = NOW()
      WHERE id = ${kid};
    `;
    await barrierSql`
      UPDATE workspace_keywords
      SET crawl_lease_token = NULL,
          crawl_lease_until = NULL,
          updated_at = NOW()
      WHERE keyword_id = ${kid}
        AND crawl_lease_token = ${leaseToken}::uuid
        AND (${cleanWid}::int IS NULL OR workspace_id = ${cleanWid});
    `;
  }, { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 2000 });
}

/**
 * Resolves a Zone-A cookie strictly per workspace from `workspace_cookie_pool`
 * with a 15-second TTL guard check (`cookie_health`, `auth_cooldown_until`, `is_enabled`)
 * so cooldowns or expiry across the pool degrade cleanly to Guest `_auth=0`.
 */
export async function resolveSerpCookieForKeyword(
  targetSql,
  keywordId,
  {
    explicitFolderId = null,
    explicitWorkspaceId = null,
    cookieCache = null,
    shardIndex = 0,
    nowMs = Date.now(),
    ttlMs = AUTH_STATE_CACHE_TTL_MS
  } = {}
) {
  const cache = cookieCache instanceof Map ? cookieCache : new Map();
  const workspaceIds = await resolveKeywordOwnerWorkspaces(targetSql, keywordId, {
    explicitFolderId,
    explicitWorkspaceId,
    activeOnly: false
  });
  if (workspaceIds.length === 0) return { cookie: '', cookieId: null, cookieSource: '', workspaceId: null };

  const targetWorkspaceId = workspaceIds[0];
  const safeTtlMs = Math.max(0, Number(ttlMs) || 0);
  const existing = cache.get(targetWorkspaceId);
  if (existing) {
    if (existing.__ttlEntry === true) {
      if ((nowMs - existing.fetchedAt) < safeTtlMs) return existing.result;
    } else {
      return existing;
    }
  }

  let rawCookie = existing?.__ttlEntry === true ? String(existing.rawCookie || '') : '';
  let cookieId = existing?.__ttlEntry === true ? (existing.cookieId ?? null) : null;
  let cookieSource = existing?.__ttlEntry === true ? String(existing.cookieSource || '') : '';
  let authBlockedReason = null;

  if (targetSql && typeof targetSql === 'function') {
    if (!existing) {
      const bundle = await getWorkspaceSettingsBundle(targetSql, targetWorkspaceId, {
        includeCookieEnc: true,
        shardIndex,
        env: typeof process !== 'undefined' ? process.env : null
      });
      rawCookie = String(bundle?.resolvedCookie?.rawCookie || '').trim();
      cookieId = bundle?.resolvedCookie?.cookieId ?? null;
      cookieSource = String(bundle?.resolvedCookie?.source || '');
    }

    if (rawCookie) {
      const guardState = await getWorkspaceAuthGuardState(targetSql, targetWorkspaceId, { cookieId, nowMs });
      if (guardState?.rowFound) {
        if (guardState.cookieHealth && UNHEALTHY_COOKIE_STATES.has(guardState.cookieHealth)) {
          authBlockedReason = 'cookie_unhealthy';
        } else if (guardState.cooldownActive) {
          authBlockedReason = 'cooldown_active';
        }
      }
    }
  }

  const result = authBlockedReason
    ? { cookie: '', cookieId, cookieSource, workspaceId: targetWorkspaceId, authBlockedReason }
    : { cookie: rawCookie || '', cookieId, cookieSource, workspaceId: targetWorkspaceId };

  cache.set(targetWorkspaceId, { __ttlEntry: true, rawCookie, cookieId, cookieSource, result, fetchedAt: nowMs });
  return result;
}

export function createPhase1AShardContextCache(sql, opts = {}) {
  const defaultShardIdx = opts.shardIndex ?? opts.workerIndex ?? (typeof process !== 'undefined' ? process.env?.WORKER_INDEX : null);
  return createShardWorkspaceContextCache(sql, {
    env: typeof process !== 'undefined' ? process.env : null,
    ...opts,
    ...(defaultShardIdx !== null && defaultShardIdx !== undefined ? { shardIndex: defaultShardIdx } : {})
  });
}

/**
 * Shared Phase 1A SERP harvest + Top-N campaign sync executor across Modes A, B, and C.
 * Hoists per-workspace `{ wsSettings, resolvedCookie, authHooks }` once per shard via `shardContextCache`
 * to eliminate per-keyword `workspace_settings` SELECT/decrypt/UPDATE lock cycles.
 */
export async function runPhase1ASerpHarvestForKeyword(
  targetSql,
  keywordId,
  {
    cookie = null,
    explicitMaxSerpPins = null,
    leaseToken = null,
    crawlFn = crawlKeywordSERP,
    explicitFolderId = null,
    explicitWorkspaceId = null,
    cookieCache = null,
    shardContextCache = null,
    resolveWorkspaceCookie = false,
    authLeaseMode = 'fleet',
    nowMs = Date.now()
  } = {}
) {
  const fid = toPositiveIntOrNull(explicitFolderId);
  let ownerWorkspaces = await resolveKeywordOwnerWorkspaces(targetSql, keywordId, {
    explicitFolderId: fid,
    explicitWorkspaceId,
    activeOnly: true
  });
  if (ownerWorkspaces.length === 0) {
    ownerWorkspaces = await resolveKeywordOwnerWorkspaces(targetSql, keywordId, {
      explicitFolderId: fid,
      explicitWorkspaceId,
      activeOnly: false
    });
  }
  if (ownerWorkspaces.length === 0) {
    return {
      crawlRes: null,
      workspaceResults: [],
      dynamicMaxTopN: null,
      resolvedSerpQuota: explicitMaxSerpPins,
      syncRes: { campaigns: 0, synced: 0 },
      syncWarning: null
    };
  }

  const workspaceResults = [];
  let totalCampaigns = 0;
  let totalSynced = 0;
  let firstSyncWarning = null;
  let lastDynamicMaxTopN = null;
  let lastResolvedSerpQuota = explicitMaxSerpPins;

  let sharedGuestFetchResult = null;
  if (ownerWorkspaces.length > 1 && crawlFn === crawlKeywordSERP && typeof targetSql === 'function') {
    try {
      const [kwRow] = await targetSql`SELECT keyword FROM tracked_keywords WHERE id = ${keywordId} LIMIT 1;`;
      if (kwRow?.keyword) {
        sharedGuestFetchResult = await fetchSerpSearchPages({
          query: encodeURIComponent(String(kwRow.keyword)),
          rawCookie: '',
          mode: 'guest',
          targetCount: explicitMaxSerpPins || 25,
          maxPages: 1,
          skipTopEnrich: true
        });
      }
    } catch (_) {
      sharedGuestFetchResult = null;
    }
  }

  for (const wid of ownerWorkspaces) {
    const dynamicMaxTopN = explicitMaxSerpPins === null
      ? await resolveKeywordMaxSerpTopN(targetSql, keywordId, { min: 5, max: 50, workspaceId: wid })
      : null;
    const resolvedSerpQuota = explicitMaxSerpPins !== null ? explicitMaxSerpPins : dynamicMaxTopN;
    lastDynamicMaxTopN = dynamicMaxTopN;
    lastResolvedSerpQuota = resolvedSerpQuota;

    const useHoistedShardCtx = Boolean(shardContextCache && typeof shardContextCache.getOrLoad === 'function');
    const hoistedCtx = useHoistedShardCtx ? await shardContextCache.getOrLoad(wid) : null;
    const hasCallerCookieOverride = cookie !== null && cookie !== undefined && !resolveWorkspaceCookie;
    let effectiveCookie = '';
    let effectiveCookieId = null;
    let effectiveCookieSource = '';
    if (hasCallerCookieOverride) {
      effectiveCookie = String(cookie).trim();
      effectiveCookieSource = 'override';
    } else if (hoistedCtx) {
      effectiveCookieId = hoistedCtx.resolvedCookie?.cookieId ?? null;
      effectiveCookieSource = hoistedCtx.cookieSource || '';
    } else {
      const cookieResolution = await resolveSerpCookieForKeyword(targetSql, keywordId, {
        explicitFolderId: fid,
        explicitWorkspaceId: wid,
        cookieCache,
        nowMs
      });
      effectiveCookie = cookieResolution.cookie || '';
      effectiveCookieId = cookieResolution.cookieId ?? null;
      effectiveCookieSource = cookieResolution.cookieSource || '';
    }

    const canReuseSharedGuest = Boolean(sharedGuestFetchResult) && (resolvedSerpQuota === null || resolvedSerpQuota <= 25);
    const crawlRes = await crawlFn(targetSql, keywordId, {
      ...(hasCallerCookieOverride || !hoistedCtx ? { cookie: effectiveCookie } : {}),
      ...(effectiveCookieId ? { cookieId: effectiveCookieId } : {}),
      ...(effectiveCookieSource ? { cookieSource: effectiveCookieSource } : {}),
      workspaceId: wid,
      ...(hoistedCtx ? {
        wsSettings: hoistedCtx.wsSettings,
        resolvedCookie: hoistedCtx.resolvedCookie,
        ...(!hasCallerCookieOverride ? { poolSession: hoistedCtx.poolSession, authHooks: hoistedCtx.authHooks } : {})
      } : {}),
      ...(fid !== null ? { folderId: fid } : {}),
      ...(resolvedSerpQuota !== null ? { max_serp_pins: resolvedSerpQuota } : {}),
      ...(canReuseSharedGuest ? { sharedGuestFetchResult } : {}),
      authLeaseMode,
      skip_top_enrich: true,
      force: true,
      ...(leaseToken ? { lease_token: leaseToken } : {})
    });

    let syncRes = { campaigns: 0, synced: 0 };
    let syncWarning = null;
    try {
      syncRes = syncKeywordTopNIntoCampaigns(targetSql, keywordId, { workspaceId: wid });
      totalCampaigns += Number(syncRes?.campaigns || 0);
      totalSynced += Number(syncRes?.synced || 0);
    } catch (syncErr) {
      syncWarning = syncErr?.message || String(syncErr);
      if (!firstSyncWarning) firstSyncWarning = syncWarning;
    }
    workspaceResults.push({ workspaceId: wid, crawlRes, dynamicMaxTopN, resolvedSerpQuota, syncRes, syncWarning });
  }

  return {
    crawlRes: workspaceResults[0]?.crawlRes || null,
    workspaceResults,
    dynamicMaxTopN: lastDynamicMaxTopN,
    resolvedSerpQuota: lastResolvedSerpQuota,
    syncRes: { campaigns: totalCampaigns, synced: totalSynced },
    syncWarning: firstSyncWarning
  };
}
