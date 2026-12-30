/**
 * scripts/lib/keyword-velocity-db.mjs
 *
 * Phase 1A SERP Orchestration Helpers, Top-N Inheritance, Chunked Shard Preload,
 * Workspace Ownership Resolvers & Shared Auth Session Coordination (`<= 418 NL`).
 */

import { withDbRetry, isTransientPgConnectionError, isStatementTimeoutError } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { isAbortError } from '../../src/lib/validators.mjs';
import { DEFAULT_GUARD_TTL_MS } from '../../src/lib/cookie-runtime-policy.mjs';
import { crawlKeywordSERP } from '../../src/modules/keywords/serp-crawler.mjs';
import { fetchSerpSearchPages } from '../../src/modules/keywords/serp-crawler-fetch.mjs';
import { createShardWorkspaceContextCache } from '../../src/modules/keywords/serp-crawler-shard-ctx.mjs';
import { getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
import { getWorkspaceAuthGuardState } from '../../src/modules/workspaces/auth-session-guard.mjs';
import { activeNewbornCampaignFilterSql, activeSerpCampaignFilterSql, effectiveSerpTopNSql } from '../../src/lib/sql-guards.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

const UNHEALTHY_COOKIE_STATES = new Set(['expired', 'missing', 'decrypt_failed']);
const PHASE1A_PRELOAD_CHUNK_SIZE = 500;
const RFC4122_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function chunkIntArray(list, size = PHASE1A_PRELOAD_CHUNK_SIZE) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
async function runChunkedFatalSafe(chunks, fn) {
  for (const chunk of chunks) { try { await fn(chunk); } catch (err) { if (isFatalPgSqlError(err)) throw err; return false; } }
  return true;
}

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
  const topNSql = effectiveSerpTopNSql(targetSql, { kfiAlias: 'kfi', kfAlias: 'kf', wsAlias: 'ws' });
  const wsTopNSql = effectiveSerpTopNSql(targetSql, { wsAlias: 'ws_u' });
  const rows = await targetSql`
    SELECT MAX(top_n)::int AS max_top_n FROM (
      SELECT ${topNSql}::int AS top_n
      FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kfi.keyword_id = ${kid} AND kfi.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid}) AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}
      UNION ALL
      SELECT ${wsTopNSql}::int AS top_n
      FROM workspace_keywords wk_u LEFT JOIN workspace_settings ws_u ON ws_u.workspace_id = wk_u.workspace_id
      WHERE wk_u.keyword_id = ${kid} AND wk_u.is_active = TRUE AND (${cleanWid}::int IS NULL OR wk_u.workspace_id = ${cleanWid})
        AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_u WHERE kfi_u.keyword_id = wk_u.keyword_id AND kfi_u.workspace_id = wk_u.workspace_id)
    ) effective_quotas;
  `;
  const raw = rows?.[0]?.max_top_n;
  return (raw == null || !Number.isFinite(Number(raw))) ? null : Math.min(hi, Math.max(lo, Math.round(Number(raw))));
}

async function resolveKeywordOwnerWorkspaces(targetSql, keywordId, { explicitFolderId = null, explicitWorkspaceId = null, activeOnly = false } = {}) {
  const widExplicit = toPositiveIntOrNull(explicitWorkspaceId);
  if (widExplicit !== null) return [widExplicit];
  if (!targetSql || typeof targetSql !== 'function') return [];
  const fid = toPositiveIntOrNull(explicitFolderId);
  if (fid !== null) {
    const rows = await targetSql`SELECT workspace_id::int AS workspace_id FROM keyword_folders WHERE id = ${fid} LIMIT 1;`;
    return (rows || []).map((r) => toPositiveIntOrNull(r.workspace_id)).filter((n) => n !== null);
  }
  const kid = toPositiveIntOrNull(keywordId);
  if (kid === null) return [];
  const kfiActive = activeOnly ? targetSql`AND kfi.is_active = TRUE AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}` : targetSql``;
  const wkActive = activeOnly
    ? targetSql`AND wk.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_u WHERE kfi_u.workspace_id = wk.workspace_id AND kfi_u.keyword_id = wk.keyword_id)`
    : targetSql``;
  const rows = await targetSql`
    SELECT DISTINCT ws_id::int AS workspace_id FROM (
      SELECT kf.workspace_id AS ws_id FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ${kid} ${kfiActive}
      UNION
      SELECT wk.workspace_id AS ws_id FROM workspace_keywords wk WHERE wk.keyword_id = ${kid} ${wkActive}
    ) owners ORDER BY workspace_id ASC;
  `;
  return (rows || []).map((r) => toPositiveIntOrNull(r.workspace_id)).filter((n) => n !== null);
}

/**
 * Batch-preloads per-shard Phase 1A metadata (`ownerWorkspaces`, `maxSerpTopN`,
 * `keywordCrawlContext`, `ignoredPins`) via chunked `ANY($1::int[])` queries.
 */
export async function preloadPhase1AShardData(targetSql, keywordIds, {
  explicitFolderId = null, explicitWorkspaceId = null, explicitMaxSerpPins = null, chunkSize = PHASE1A_PRELOAD_CHUNK_SIZE
} = {}) {
  const ownerWorkspacesByKw = new Map(), maxSerpTopNByWsKw = new Map(), crawlContextByWsKw = new Map(), ignoredPinsByWsKw = new Map();
  const cleanKids = Array.from(new Set((Array.isArray(keywordIds) ? keywordIds : []).map(toPositiveIntOrNull).filter((n) => n !== null))).sort((a, b) => a - b);
  if (!targetSql || typeof targetSql !== 'function' || cleanKids.length === 0) {
    return { ownerWorkspacesByKw, ownerWorkspacesReliable: false, maxSerpTopNByWsKw, maxTopNReliable: false, crawlContextByWsKw, ignoredPinsByWsKw, ignoredPinsReliable: false };
  }
  const widExplicit = toPositiveIntOrNull(explicitWorkspaceId);
  const fid = toPositiveIntOrNull(explicitFolderId);
  const safeChunk = Math.max(1, Math.min(1000, Math.trunc(Number(chunkSize) || PHASE1A_PRELOAD_CHUNK_SIZE)));
  const kidChunks = chunkIntArray(cleanKids, safeChunk);

  let ownerWorkspacesReliable = true;
  if (widExplicit !== null) {
    for (const kid of cleanKids) ownerWorkspacesByKw.set(kid, [widExplicit]);
  } else if (fid !== null) {
    ownerWorkspacesReliable = await runChunkedFatalSafe([fid], async (folderId) => {
      const rows = await targetSql`SELECT workspace_id::int AS workspace_id FROM keyword_folders WHERE id = ${folderId} LIMIT 1;`;
      const wids = (rows || []).map((r) => toPositiveIntOrNull(r.workspace_id)).filter((n) => n !== null);
      for (const kid of cleanKids) ownerWorkspacesByKw.set(kid, wids);
    });
  } else {
    const activeMap = new Map(), allMap = new Map();
    const ok = await runChunkedFatalSafe(kidChunks, async (chunk) => {
      const rows = await targetSql`
        SELECT keyword_id::int AS keyword_id, ws_id::int AS workspace_id, BOOL_OR(is_active_owner) AS is_active_owner FROM (
          SELECT kfi.keyword_id, kf.workspace_id AS ws_id, (kfi.is_active = TRUE AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}) AS is_active_owner
          FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ANY(${chunk}::int[])
          UNION ALL
          SELECT wk.keyword_id, wk.workspace_id AS ws_id,
            (wk.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_u WHERE kfi_u.workspace_id = wk.workspace_id AND kfi_u.keyword_id = wk.keyword_id)) AS is_active_owner
          FROM workspace_keywords wk WHERE wk.keyword_id = ANY(${chunk}::int[])
        ) owners GROUP BY keyword_id, ws_id ORDER BY keyword_id ASC, ws_id ASC;
      `;
      for (const r of (rows || [])) {
        const w = toPositiveIntOrNull(r?.workspace_id);
        const k = toPositiveIntOrNull(r?.keyword_id) ?? (chunk.length === 1 ? chunk[0] : null);
        if (w === null) continue;
        if (k === null) { ownerWorkspacesReliable = false; continue; }
        (allMap.get(k) || allMap.set(k, new Set()).get(k)).add(w);
        if (r?.is_active_owner !== false) (activeMap.get(k) || activeMap.set(k, new Set()).get(k)).add(w);
      }
    });
    ownerWorkspacesReliable = ownerWorkspacesReliable && ok;
    if (ownerWorkspacesReliable) {
      for (const kid of cleanKids) {
        const src = activeMap.get(kid)?.size ? activeMap.get(kid) : (allMap.get(kid) || new Set());
        ownerWorkspacesByKw.set(kid, Array.from(src).sort((a, b) => a - b));
      }
    }
  }

  const kidsByWorkspace = new Map();
  if (widExplicit !== null) kidsByWorkspace.set(widExplicit, cleanKids);
  else if (ownerWorkspacesReliable) {
    for (const kid of cleanKids) {
      for (const w of (ownerWorkspacesByKw.get(kid) || [])) (kidsByWorkspace.get(w) || kidsByWorkspace.set(w, []).get(w)).push(kid);
    }
  }

  let maxTopNReliable = explicitMaxSerpPins === null;
  let ignoredPinsReliable = true;

  const preloadMaxTopN = async () => {
    if (explicitMaxSerpPins !== null) return;
    const topNSql = effectiveSerpTopNSql(targetSql, { kfiAlias: 'kfi', kfAlias: 'kf', wsAlias: 'ws' });
    const wsTopNSql = effectiveSerpTopNSql(targetSql, { wsAlias: 'ws_u' });
    const ok = await runChunkedFatalSafe(kidChunks, async (chunk) => {
      const rows = await targetSql`
        SELECT keyword_id::int AS keyword_id, workspace_id::int AS workspace_id, MAX(top_n)::int AS max_top_n FROM (
          SELECT kfi.keyword_id, kf.workspace_id, ${topNSql}::int AS top_n
          FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
          WHERE kfi.keyword_id = ANY(${chunk}::int[]) AND kfi.is_active = TRUE AND (${widExplicit}::int IS NULL OR kf.workspace_id = ${widExplicit}) AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}
          UNION ALL
          SELECT wk_u.keyword_id, wk_u.workspace_id, ${wsTopNSql}::int AS top_n
          FROM workspace_keywords wk_u LEFT JOIN workspace_settings ws_u ON ws_u.workspace_id = wk_u.workspace_id
          WHERE wk_u.keyword_id = ANY(${chunk}::int[]) AND wk_u.is_active = TRUE AND (${widExplicit}::int IS NULL OR wk_u.workspace_id = ${widExplicit})
            AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_u WHERE kfi_u.keyword_id = wk_u.keyword_id AND kfi_u.workspace_id = wk_u.workspace_id)
        ) effective_quotas GROUP BY keyword_id, workspace_id;
      `;
      for (const r of (rows || [])) {
        const k = toPositiveIntOrNull(r?.keyword_id), w = toPositiveIntOrNull(r?.workspace_id);
        if (k === null || w === null) { maxTopNReliable = false; continue; }
        const raw = r?.max_top_n;
        maxSerpTopNByWsKw.set(`${w}:${k}`, (raw != null && Number.isFinite(Number(raw))) ? Math.min(50, Math.max(5, Math.round(Number(raw)))) : null);
      }
    });
    maxTopNReliable = maxTopNReliable && ok;
  };

  const preloadCrawlContexts = async () => {
    const folderTopNSql = effectiveSerpTopNSql(targetSql, { kfiAlias: 'kfi', kfAlias: 'kf', fallback: null });
    for (const [wid, wsKids] of kidsByWorkspace.entries()) {
      await runChunkedFatalSafe(chunkIntArray(wsKids, safeChunk), async (chunk) => {
        const rows = await targetSql`
          SELECT tk.id, tk.keyword, tk.category, tk.interest_id, tk.taxonomy_checked_at,
            COALESCE((SELECT MAX(${folderTopNSql}) FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${wid}), ws.default_serp_top_n, 25)::int AS target_pin_count,
            COALESCE(ws.capture_promoted_ads, FALSE) AS capture_promoted_ads,
            (SELECT kfi_n.folder_id FROM keyword_folder_items kfi_n JOIN keyword_folders kf_n ON kf_n.id = kfi_n.folder_id AND kf_n.workspace_id = kfi_n.workspace_id
             WHERE kfi_n.keyword_id = tk.id AND kfi_n.workspace_id = ${wid} AND kfi_n.is_active = TRUE AND ${activeNewbornCampaignFilterSql(targetSql, 'kf_n')}
               AND (${fid}::int IS NULL OR kfi_n.folder_id = ${fid}::int) ORDER BY kfi_n.folder_id ASC LIMIT 1) AS newborn_enabled_folder_id,
            EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = tk.id AND kfi_any.workspace_id = ${wid}) AS has_any_campaign_folder,
            COALESCE(wk.metadata, tk.metadata, '{}'::jsonb) AS metadata,
            wk.top_pin_id, wk.top_pin_title, wk.top_pin_image, wk.last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at, wk.first_tracked_at
          FROM tracked_keywords tk LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${wid} AND wk.keyword_id = tk.id
          LEFT JOIN workspace_settings ws ON ws.workspace_id = ${wid} WHERE tk.id = ANY(${chunk}::int[]);
        `;
        for (const r of (rows || [])) {
          const k = toPositiveIntOrNull(r?.id);
          if (k !== null) crawlContextByWsKw.set(`${wid}:${k}`, r);
        }
      });
    }
  };

  const preloadIgnoredPins = async () => {
    const ok = await runChunkedFatalSafe(kidChunks, async (chunk) => {
      const rows = await targetSql`
        SELECT workspace_id::int AS workspace_id, keyword_id::int AS keyword_id, pin_id FROM keyword_ignored_pins
        WHERE keyword_id = ANY(${chunk}::int[]) AND (${widExplicit}::int IS NULL OR workspace_id = ${widExplicit});
      `;
      for (const r of (rows || [])) {
        const w = toPositiveIntOrNull(r?.workspace_id), k = toPositiveIntOrNull(r?.keyword_id);
        if (w === null || k === null) { ignoredPinsReliable = false; continue; }
        const key = `${w}:${k}`;
        if (r?.pin_id != null) (ignoredPinsByWsKw.get(key) || ignoredPinsByWsKw.set(key, new Set()).get(key)).add(String(r.pin_id));
      }
    });
    ignoredPinsReliable = ignoredPinsReliable && ok;
  };

  await Promise.all([preloadMaxTopN(), preloadCrawlContexts(), preloadIgnoredPins()]);
  return { ownerWorkspacesByKw, ownerWorkspacesReliable, maxSerpTopNByWsKw, maxTopNReliable, crawlContextByWsKw, ignoredPinsByWsKw, ignoredPinsReliable };
}

export function classifyFatalSerpSqlError(err) {
  return (isTransientPgConnectionError(err) || isStatementTimeoutError(err)) ? false : isFatalPgSqlError(err);
}

export async function releaseKeywordCrawlLease(sql, kid, leaseToken, workspaceId = null) {
  if (leaseToken != null && (typeof leaseToken !== 'string' || !RFC4122_UUID_RE.test(leaseToken))) {
    throw new TypeError('releaseKeywordCrawlLease requires a valid RFC-4122 UUID leaseToken');
  }
  const leaseSql = sql?.noRetry || sql, cleanWid = toPositiveIntOrNull(workspaceId);
  if (typeof leaseSql !== 'function' || !kid || !leaseToken) return;
  await withDbRetry(() => leaseSql`
    UPDATE workspace_keywords SET crawl_lease_token = NULL, crawl_lease_until = NULL, updated_at = NOW()
    WHERE keyword_id = ${kid} AND crawl_lease_token = ${leaseToken}::uuid AND (${cleanWid}::int IS NULL OR workspace_id = ${cleanWid});`, { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 2000 });
}

export async function resolveSerpCookieForKeyword(targetSql, keywordId, {
  explicitFolderId = null, explicitWorkspaceId = null, cookieCache = null,
  shardIndex = 0, nowMs = Date.now(), ttlMs = DEFAULT_GUARD_TTL_MS
} = {}) {
  const cache = cookieCache instanceof Map ? cookieCache : new Map();
  const workspaceIds = await resolveKeywordOwnerWorkspaces(targetSql, keywordId, { explicitFolderId, explicitWorkspaceId, activeOnly: false });
  if (workspaceIds.length === 0) return { cookie: '', cookieId: null, cookieSource: '', workspaceId: null };
  const targetWorkspaceId = workspaceIds[0], safeTtlMs = Math.max(0, Number(ttlMs) || 0), existing = cache.get(targetWorkspaceId);
  if (existing) {
    if (existing.__ttlEntry !== true) return existing;
    if ((nowMs - existing.fetchedAt) < safeTtlMs) return existing.result;
  }

  let rawCookie = existing?.__ttlEntry === true ? String(existing.rawCookie || '') : '';
  let cookieId = existing?.__ttlEntry === true ? (existing.cookieId ?? null) : null;
  let cookieSource = existing?.__ttlEntry === true ? String(existing.cookieSource || '') : '', authBlockedReason = null;
  if (targetSql && typeof targetSql === 'function') {
    if (!existing) {
      const bundle = await getWorkspaceSettingsBundle(targetSql, targetWorkspaceId, { includeCookieEnc: true, shardIndex, env: typeof process !== 'undefined' ? process.env : null });
      rawCookie = String(bundle?.resolvedCookie?.rawCookie || '').trim();
      cookieId = bundle?.resolvedCookie?.cookieId ?? null;
      cookieSource = String(bundle?.resolvedCookie?.source || '');
    }
    if (rawCookie) {
      const guardState = await getWorkspaceAuthGuardState(targetSql, targetWorkspaceId, { cookieId, nowMs });
      if (guardState?.rowFound) {
        if (guardState.cookieHealth && UNHEALTHY_COOKIE_STATES.has(guardState.cookieHealth)) authBlockedReason = 'cookie_unhealthy';
        else if (guardState.cooldownActive) authBlockedReason = 'cooldown_active';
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
  const rawTotal = opts.activeWorkersOnWorkspace ?? opts.workerTotal ?? opts.activeShards ?? (typeof process !== 'undefined' ? process.env?.WORKER_TOTAL : null);
  const activeShards = Math.max(1, Math.trunc(Number(rawTotal) || 1));
  const fleetPacing = opts.fleetPacing !== undefined ? opts.fleetPacing : { enabled: true, activeShards, activeWorkersOnCookie: activeShards };
  const resolvedAuthLane = opts.authLane
    || ((opts.explicitFolderId || opts.folderId || opts.intakeBatchId || (typeof process !== 'undefined' && (process.env?.FOLDER_ID || process.env?.INTAKE_BATCH_ID))) ? 'folder_intake' : 'stage1a_serp');
  const cache = createShardWorkspaceContextCache(sql, {
    env: typeof process !== 'undefined' ? process.env : null, guardTtlMs: opts.guardTtlMs ?? DEFAULT_GUARD_TTL_MS,
    ...opts, authLane: resolvedAuthLane, fleetPacing,
    ...(opts.enabledCookieCount !== undefined ? { enabledCookieCount: opts.enabledCookieCount } : {}),
    ...(defaultShardIdx !== null && defaultShardIdx !== undefined ? { shardIndex: defaultShardIdx } : {})
  });
  const loadedEntries = new Map();
  const getOrLoad = async (workspaceId) => {
    const entry = await cache.getOrLoad(workspaceId);
    const wid = toPositiveIntOrNull(workspaceId);
    if (wid !== null && entry) loadedEntries.set(wid, entry);
    return entry;
  };
  return {
    getOrLoad, flushAll: cache.flushAll, get size() { return cache.size; },
    peek: (workspaceId) => loadedEntries.get(toPositiveIntOrNull(workspaceId)) || null,
    async getActiveAimdTargetRps(workspaceId) {
      const rps = Number((await getOrLoad(workspaceId))?.poolSession?.getActiveAimdTargetRps?.());
      return Number.isFinite(rps) && rps > 0 ? rps : 2.0;
    }
  };
}

export async function runPhase1ASerpHarvestForKeyword(targetSql, keywordId, {
  cookie = null, explicitMaxSerpPins = null, leaseToken = null, preClaimedLeaseToken = null, skipLeaseRelease = false,
  crawlFn = crawlKeywordSERP, explicitFolderId = null, explicitWorkspaceId = null, cookieCache = null,
  shardContextCache = null, preloadedShardData = null, resolveWorkspaceCookie = false,
  claimMode = null, hasEnabledPoolCookie = undefined, skipTier3Pidgets = undefined,
  authLeaseMode = 'fleet', nowMs = Date.now(), signal = null
} = {}) {
  if (signal?.aborted) throw signal.reason || new DOMException('The operation was aborted.', 'AbortError');
  const fid = toPositiveIntOrNull(explicitFolderId), kidNum = Number(keywordId);
  const hasPreloadedOwners = Boolean(preloadedShardData?.ownerWorkspacesReliable && preloadedShardData.ownerWorkspacesByKw?.has(kidNum));
  let ownerWorkspaces = hasPreloadedOwners
    ? preloadedShardData.ownerWorkspacesByKw.get(kidNum)
    : await resolveKeywordOwnerWorkspaces(targetSql, keywordId, { explicitFolderId: fid, explicitWorkspaceId, activeOnly: true });
  if (ownerWorkspaces.length === 0 && !hasPreloadedOwners) ownerWorkspaces = await resolveKeywordOwnerWorkspaces(targetSql, keywordId, { explicitFolderId: fid, explicitWorkspaceId, activeOnly: false });
  if (ownerWorkspaces.length === 0) return { crawlRes: null, workspaceResults: [], dynamicMaxTopN: null, resolvedSerpQuota: explicitMaxSerpPins };

  const workspaceResults = [];
  let lastDynamicMaxTopN = null, lastResolvedSerpQuota = explicitMaxSerpPins, sharedGuestFetchResult = null;
  const refNow = Number.isFinite(Number(nowMs)) ? new Date(Number(nowMs)) : new Date();
  const todayUtcStartMs = Date.UTC(refNow.getUTCFullYear(), refNow.getUTCMonth(), refNow.getUTCDate());
  const allOwnersGuestFreshToday = authLeaseMode === 'fleet' && claimMode === 'dual' && ownerWorkspaces.length > 0 && ownerWorkspaces.every((w) => {
    const rawTs = preloadedShardData?.crawlContextByWsKw?.get(`${w}:${kidNum}`)?.last_guest_crawled_at;
    const ms = rawTs instanceof Date ? rawTs.getTime() : (rawTs != null && rawTs !== '' ? Date.parse(String(rawTs)) : Number.NaN);
    return Number.isFinite(ms) && ms >= todayUtcStartMs;
  });
  if (ownerWorkspaces.length > 1 && crawlFn === crawlKeywordSERP && typeof targetSql === 'function' && claimMode !== 'auth_only' && !allOwnersGuestFreshToday) {
    try {
      let kwText = ownerWorkspaces.map((w) => preloadedShardData?.crawlContextByWsKw?.get(`${w}:${kidNum}`)?.keyword).find(Boolean) || '';
      if (!kwText) { const [kwRow] = await targetSql`SELECT keyword FROM tracked_keywords WHERE id = ${keywordId} LIMIT 1;`; kwText = kwRow?.keyword ? String(kwRow.keyword) : ''; }
      if (kwText) sharedGuestFetchResult = await fetchSerpSearchPages({ query: encodeURIComponent(kwText), rawCookie: '', mode: 'guest', targetCount: explicitMaxSerpPins || 25, skipTopEnrich: true, ...(signal ? { signal } : {}) });
    } catch (err) {
      if (isFatalPgSqlError(err) || isAbortError(err, signal)) throw err;
      sharedGuestFetchResult = null;
    }
  }

  for (const wid of ownerWorkspaces) {
    if (signal?.aborted) throw signal.reason || new DOMException('The operation was aborted.', 'AbortError');
    const wsKwKey = `${wid}:${kidNum}`;
    const dynamicMaxTopN = explicitMaxSerpPins === null
      ? (preloadedShardData?.maxTopNReliable ? (preloadedShardData.maxSerpTopNByWsKw?.get(wsKwKey) ?? null) : await resolveKeywordMaxSerpTopN(targetSql, keywordId, { min: 5, max: 50, workspaceId: wid }))
      : null;
    const resolvedSerpQuota = explicitMaxSerpPins !== null ? explicitMaxSerpPins : dynamicMaxTopN;
    lastDynamicMaxTopN = dynamicMaxTopN;
    lastResolvedSerpQuota = resolvedSerpQuota;
    const hoistedCtx = shardContextCache && typeof shardContextCache.getOrLoad === 'function' ? await shardContextCache.getOrLoad(wid) : null;
    const hasCallerCookieOverride = cookie !== null && cookie !== undefined && !resolveWorkspaceCookie;
    let effectiveCookie = '', effectiveCookieId = null, effectiveCookieSource = '';
    if (hasCallerCookieOverride) {
      effectiveCookie = String(cookie).trim(); effectiveCookieSource = 'override';
    } else if (hoistedCtx) {
      effectiveCookieId = hoistedCtx.resolvedCookie?.cookieId ?? null; effectiveCookieSource = hoistedCtx.cookieSource || '';
    } else {
      const cookieResolution = await resolveSerpCookieForKeyword(targetSql, keywordId, { explicitFolderId: fid, explicitWorkspaceId: wid, cookieCache, nowMs });
      effectiveCookie = cookieResolution.cookie || ''; effectiveCookieId = cookieResolution.cookieId ?? null; effectiveCookieSource = cookieResolution.cookieSource || '';
    }
    const canReuseSharedGuest = Boolean(sharedGuestFetchResult) && (resolvedSerpQuota === null || resolvedSerpQuota <= 25);
    const preloadedKeywordRow = preloadedShardData?.crawlContextByWsKw?.get(wsKwKey) || null;
    const preloadedIgnoredPins = preloadedShardData?.ignoredPinsReliable ? (preloadedShardData.ignoredPinsByWsKw?.get(wsKwKey) || new Set()) : undefined;
    const effectiveLeaseToken = preClaimedLeaseToken || leaseToken || null;
    const liveAimdRps = Number(hoistedCtx?.poolSession?.getActiveAimdTargetRps?.());
    const aimdTargetRps = Number.isFinite(liveAimdRps) && liveAimdRps > 0 ? liveAimdRps : null;
    const crawlRes = await crawlFn(targetSql, keywordId, {
      ...(hasCallerCookieOverride || !hoistedCtx ? { cookie: effectiveCookie } : {}),
      ...(effectiveCookieId ? { cookieId: effectiveCookieId } : {}),
      ...(effectiveCookieSource ? { cookieSource: effectiveCookieSource } : {}),
      workspaceId: wid,
      ...(hoistedCtx ? { wsSettings: hoistedCtx.wsSettings, resolvedCookie: hoistedCtx.resolvedCookie, ...(!hasCallerCookieOverride ? { poolSession: hoistedCtx.poolSession, authHooks: hoistedCtx.authHooks } : {}) } : {}),
      ...(preloadedKeywordRow ? { preloadedKeywordRow } : {}),
      ...(preloadedIgnoredPins !== undefined ? { preloadedIgnoredPins } : {}),
      ...(fid !== null ? { folderId: fid } : {}),
      ...(resolvedSerpQuota !== null ? { max_serp_pins: resolvedSerpQuota } : {}),
      ...(canReuseSharedGuest ? { sharedGuestFetchResult } : {}),
      ...(claimMode ? { claimMode } : {}),
      ...(typeof hasEnabledPoolCookie === 'boolean' ? { hasEnabledPoolCookie } : {}),
      ...(skipTier3Pidgets !== undefined ? { skipTier3Pidgets: Boolean(skipTier3Pidgets) } : (authLeaseMode === 'fleet' ? { skipTier3Pidgets: true } : {})),
      ...(signal ? { signal } : {}),
      authLeaseMode, skip_top_enrich: true, force: true,
      ...(effectiveLeaseToken ? { lease_token: effectiveLeaseToken } : {}),
      ...(skipLeaseRelease ? { skip_lease_release: true } : {})
    });
    workspaceResults.push({ workspaceId: wid, crawlRes, dynamicMaxTopN, resolvedSerpQuota, ...(aimdTargetRps !== null ? { aimdTargetRps } : {}) });
  }
  return { crawlRes: workspaceResults[0]?.crawlRes || null, workspaceResults, dynamicMaxTopN: lastDynamicMaxTopN, resolvedSerpQuota: lastResolvedSerpQuota };
}
