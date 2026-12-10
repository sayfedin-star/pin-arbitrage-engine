/**
 * scripts/lib/taxonomy-harvester-core.mjs
 *
 * Zero-Cookie Pinterest Interest Taxonomy Harvester Core (`< 440 LOC`):
 * - `harvestTaxonomyForScope`: scoped harvest with optional DB release (`reconnectSqlFn`).
 * - `harvestTermsFromManifest`: Stage-1 shard worker (0 discovery SQL, 0 DB during HTTP, cache-only write).
 * - `finalizeTaxonomyHarvest`: Stage-2 consolidated domain back-sync & true folder summary stamping.
 * - `notifyVpsCacheInvalidate`: non-fatal retried VPS `/api/cache/invalidate` webhook.
 * - `dispatchOrRunTaxonomySync`: shared HTTP route orchestration for campaign/keyword sync.
 */

import { sleepAbortable } from '../../src/utils.mjs';
import { checkPinterestCircuitBreaker, createHttpError, redactSecrets } from '../../src/http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../src/http/github-workflow.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import { fetchPinterestInterestTaxonomyOutcome } from '../../src/modules/keywords/trends-interest.mjs';
import { getInterestTaxonomyCacheEntries, setInterestTaxonomyCacheBatch, isPgProgrammingError } from '../../src/modules/keywords/trends-cache.mjs';
import {
  resolveHarvestScopes,
  collectShardedGlobalDueTerms,
  syncMappedTaxonomyToDomainTables,
  syncMappedTaxonomyBatchToDomainTables,
  queryFolderTaxonomyTotals,
  stampFolderTaxonomySyncMetadata
} from './taxonomy-harvester-queries.mjs';
import { decodeHarvestManifest, sliceManifestForShard } from './taxonomy-harvester-tunnel.mjs';

const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const MAX_TERMS_CAP = 5000;
const DEFAULT_JITTER_MIN_MS = 100;
const DEFAULT_JITTER_MAX_MS = 220;
const MAX_CONSECUTIVE_RATE_LIMITS = 3;
const DEFAULT_BATCH_FLUSH_SIZE = 100;
const DEFAULT_APP_PUBLIC_URL = 'https://app.hymum.com';

function randomJitterMs(minMs, maxMs) {
  const lo = Math.max(0, Number(minMs) || 0);
  const hi = Math.max(lo, Number(maxMs) || lo);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function buildMappedCachePayload(slug, data) {
  const rawVol = data.internal_search_count !== undefined ? data.internal_search_count : data.search_volume;
  const parsedVol = (rawVol !== null && rawVol !== undefined && !(typeof rawVol === 'string' && rawVol.trim() === '') && Number.isFinite(Number(rawVol)) && Number(rawVol) >= 0)
    ? Math.round(Number(rawVol))
    : null;
  const hasExplicitVolume = data.has_explicit_volume === true || (parsedVol !== null && parsedVol > 0);
  const searchVolume = (parsedVol === 0 && !hasExplicitVolume) ? null : parsedVol;
  return {
    mapped: true,
    slug,
    interest_id: data.interest_id || data.id || null,
    name: data.name || data.key || slug,
    url_name: data.url_name || slug,
    search_volume: searchVolume,
    has_explicit_volume: hasExplicitVolume,
    feed_update_time: data.feed_update_time || null,
    canonical_url: data.canonical_url || null,
    seo_breadcrumbs: Array.isArray(data.seo_breadcrumbs) ? data.seo_breadcrumbs : [],
    seo_breadcrumb_links: Array.isArray(data.seo_breadcrumb_links) ? data.seo_breadcrumb_links : [],
    related_interests: Array.isArray(data.seo_related_objects) ? data.seo_related_objects : [],
    ideas_pivots: Array.isArray(data.ideas_pivots) ? data.ideas_pivots : []
  };
}

async function flushCacheEntries(writeSql, cacheEntries, batchSize) {
  const safeChunk = Math.max(1, Math.min(500, Math.trunc(Number(batchSize) || DEFAULT_BATCH_FLUSH_SIZE)));
  let written = 0;
  for (let i = 0; i < cacheEntries.length; i += safeChunk) {
    written += Number(await setInterestTaxonomyCacheBatch(writeSql, cacheEntries.slice(i, i + safeChunk), { country: 'US' }) || 0);
  }
  return written;
}

async function flushDomainSyncItems(writeSql, mappedItems, { batchSize, workspaceId }) {
  let keywordsSynced = 0;
  let expansionsSynced = 0;
  const safeChunk = Math.max(1, Math.min(500, Math.trunc(Number(batchSize) || DEFAULT_BATCH_FLUSH_SIZE)));
  for (let i = 0; i < mappedItems.length; i += safeChunk) {
    const slice = mappedItems.slice(i, i + safeChunk);
    const synced = slice.length === 1
      ? await syncMappedTaxonomyToDomainTables(writeSql, slice[0])
      : await syncMappedTaxonomyBatchToDomainTables(writeSql, slice, { workspaceId });
    keywordsSynced += Number(synced?.keywordsUpdated || 0);
    expansionsSynced += Number(synced?.expansionsUpdated || 0);
  }
  return { keywordsSynced, expansionsSynced };
}

async function runHttpHarvestLoop(queue, {
  concurrency = DEFAULT_CONCURRENCY, jitterMinMs = DEFAULT_JITTER_MIN_MS, jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS, workspaceId = null,
  signal = null, fetchImpl = undefined, fetchOutcomeFn = null, logger = console, onItemEvent = null
} = {}) {
  const safeConc = Math.max(1, Math.min(MAX_CONCURRENCY, Math.trunc(Number(concurrency) || DEFAULT_CONCURRENCY)));
  const rateLimitThreshold = Math.max(1, Math.trunc(Number(maxConsecutiveRateLimits) || MAX_CONSECUTIVE_RATE_LIMITS));
  const resolver = typeof fetchOutcomeFn === 'function' ? fetchOutcomeFn : fetchPinterestInterestTaxonomyOutcome;
  const stats = { processed: 0, mapped: 0, unmapped: 0, transient_errors: 0, rate_limited: false, aborted: false };
  const cacheEntries = [];
  const mappedItems = [];
  let cursor = 0;
  let consecutiveRateLimits = 0;
  let consecutiveTransient = 0;
  let stopEarly = false;

  const workerLoop = async () => {
    while (!stopEarly && !signal?.aborted) {
      const idx = cursor++;
      if (idx >= queue.length) break;
      const item = queue[idx];
      const delayMs = randomJitterMs(jitterMinMs, jitterMaxMs) + (consecutiveTransient > 0 ? Math.min(1200, consecutiveTransient * 250) : 0);
      if (delayMs > 0 && idx > 0) {
        try { await sleepAbortable(delayMs, signal); } catch (_) { stats.aborted = true; stopEarly = true; break; }
      }
      if (stopEarly || signal?.aborted) break;

      let outcome;
      try {
        outcome = await resolver(item.term, { sql: null, force: true, skipCacheWrite: true, persistExpansions: false, signal, fetchImpl });
      } catch (err) {
        if (isPgProgrammingError(err)) throw err;
        outcome = { outcome: 'transient_error', found: false, transient_error: true, http_status: err?.status || null, reason: redactSecrets(err?.message || 'fetch_error') };
      }

      stats.processed += 1;
      onItemEvent?.(item, 'processed');
      const status = outcome?.http_status ?? outcome?.status ?? null;
      const isRateLimited = Boolean(outcome?.transient_error && (status === 429 || status === 403 || outcome?.reason === 'circuit_breaker_open'));

      if (outcome?.transient_error || outcome?.outcome === 'transient_error') {
        stats.transient_errors += 1;
        consecutiveTransient += 1;
        onItemEvent?.(item, 'transient_error');
        if (isRateLimited) {
          consecutiveRateLimits += 1;
          if (consecutiveRateLimits >= rateLimitThreshold) {
            stats.rate_limited = true;
            onItemEvent?.(item, 'rate_limited');
            stopEarly = true;
            logger?.warn?.(`[taxonomy-harvester] Rate-limit guard tripped after ${consecutiveRateLimits} consecutive 429/403 responses — stopping early without cache poisoning.`);
            break;
          }
          try { await sleepAbortable(Math.min(4000, consecutiveRateLimits * 850), signal); } catch (_) { stats.aborted = true; stopEarly = true; break; }
        } else if (jitterMaxMs > 0) {
          try { await sleepAbortable(Math.min(1800, consecutiveTransient * 350), signal); } catch (_) { stats.aborted = true; stopEarly = true; break; }
        }
        continue;
      }

      consecutiveRateLimits = 0;
      consecutiveTransient = 0;
      if (outcome?.outcome === 'mapped' && outcome.data) {
        stats.mapped += 1;
        onItemEvent?.(item, 'mapped');
        cacheEntries.push({ slug: item.slug, payload: buildMappedCachePayload(item.slug, outcome.data) });
        mappedItems.push({ slug: item.slug, term: item.term, mappedData: outcome.data, workspaceId: item.workspaceId ?? workspaceId });
      } else if (outcome?.outcome === 'unmapped') {
        stats.unmapped += 1;
        onItemEvent?.(item, 'unmapped');
        cacheEntries.push({ slug: item.slug, payload: { mapped: false, slug: item.slug, reason: outcome.reason || 'not_found' } });
      }
    }
  };

  if (queue.length > 0) {
    await Promise.all(Array.from({ length: Math.min(safeConc, queue.length) }, () => workerLoop()));
  }
  if (signal?.aborted) stats.aborted = true;
  return { stats, cacheEntries, mappedItems };
}

/** Scoped Zero-Cookie harvester with optional DB release during HTTP polling (`reconnectSqlFn`). */
export async function harvestTaxonomyForScope(sql, {
  mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null,
  forceRefresh = false, maxTerms = null, workerIndex = 0, workerTotal = 1,
  concurrency = DEFAULT_CONCURRENCY, jitterMinMs = DEFAULT_JITTER_MIN_MS, jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS, batchSize = DEFAULT_BATCH_FLUSH_SIZE,
  skipDomainSync = false, skipFolderSummary = false,
  reconnectSqlFn = null, signal = null, fetchImpl = undefined, fetchOutcomeFn = null, logger = console
} = {}) {
  const startedAt = Date.now();
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase() || 'scheduled_due';
  const hasExplicitMax = maxTerms !== null && maxTerms !== undefined && maxTerms !== '' && Number.isFinite(Number(maxTerms)) && Number(maxTerms) > 0;
  const safeMaxTerms = hasExplicitMax ? Math.max(1, Math.min(MAX_TERMS_CAP, Math.trunc(Number(maxTerms)))) : null;
  const collected = await collectShardedGlobalDueTerms(sql, {
    mode: cleanMode, workspaceId, folderId, keywordId, forceRefresh, maxTerms: safeMaxTerms, workerIndex, workerTotal
  });

  const summary = {
    mode: cleanMode, worker_index: collected.workerIndex, worker_total: collected.workerTotal,
    scopes_total: collected.scopes.length, scopes_processed: collected.scopes.length,
    skipped_manual_scopes: collected.skippedManual, candidates_seen: collected.totalCandidates,
    fresh_skipped: collected.freshSkipped, global_due_count: collected.globalDueCount,
    shard_due_count: collected.shardDue.length, processed: 0, mapped: 0, unmapped: 0,
    transient_errors: 0, keywords_synced: 0, expansions_synced: 0, rate_limited: false, aborted: false, duration_ms: 0
  };
  const campaignScopes = collected.scopes.filter((s) => s.kind === 'campaign' && s.folderId);
  if (collected.scopes.length === 0) { summary.duration_ms = Date.now() - startedAt; return summary; }

  const hasReconnect = typeof reconnectSqlFn === 'function';
  if (hasReconnect && sql && typeof sql.end === 'function') await sql.end({ timeout: 3 }).catch(() => {});

  const folderStatsMap = new Map();
  for (const s of campaignScopes) {
    folderStatsMap.set(s.folderId, { workspaceId: s.workspaceId, folderId: s.folderId, processed: 0, mapped: 0, unmapped: 0, transient_errors: 0, rate_limited: false });
  }
  const onItemEvent = (item, kind) => {
    const fids = Array.isArray(item.folderIds) && item.folderIds.length > 0 ? item.folderIds : (item.folderId ? [item.folderId] : []);
    for (const fid of fids) {
      const st = folderStatsMap.get(fid);
      if (st) { if (kind === 'rate_limited') st.rate_limited = true; else st[kind] += 1; }
    }
  };

  const { stats, cacheEntries, mappedItems } = await runHttpHarvestLoop(collected.shardDue, {
    concurrency, jitterMinMs, jitterMaxMs, maxConsecutiveRateLimits, workspaceId, signal, fetchImpl, fetchOutcomeFn, logger, onItemEvent
  });
  Object.assign(summary, stats);

  const foldersToStamp = (!skipFolderSummary && !summary.aborted && collected.workerIndex === 0) ? Array.from(folderStatsMap.values()) : [];
  const needDomainSync = !skipDomainSync && mappedItems.length > 0;
  if (cacheEntries.length > 0 || needDomainSync || foldersToStamp.length > 0) {
    let writeSql = sql;
    let reopened = false;
    try {
      if (hasReconnect) { writeSql = await reconnectSqlFn(); reopened = true; }
      if (cacheEntries.length > 0) await flushCacheEntries(writeSql, cacheEntries, batchSize);
      if (needDomainSync) {
        const flushed = await flushDomainSyncItems(writeSql, mappedItems, { batchSize, workspaceId });
        summary.keywords_synced = flushed.keywordsSynced;
        summary.expansions_synced = flushed.expansionsSynced;
      }
      for (const st of foldersToStamp) {
        await stampFolderTaxonomySyncMetadata(writeSql, { workspaceId: st.workspaceId, folderId: st.folderId, summary: st }).catch((err) => {
          if (isPgProgrammingError(err)) throw err;
          logger?.warn?.(`[taxonomy-harvester] folder metadata stamp failed (${st.folderId}):`, redactSecrets(err?.message || String(err)));
        });
      }
    } finally {
      if (reopened && writeSql && typeof writeSql.end === 'function') await writeSql.end({ timeout: 3 }).catch(() => {});
    }
  }
  summary.duration_ms = Date.now() - startedAt;
  return summary;
}

/** Stage-1 shard worker (`--from-manifest`): 0 discovery SQL, 0 DB during HTTP, cache-only write. */
export async function harvestTermsFromManifest(manifestOrItems, {
  workerIndex = 0, workerTotal = 1, concurrency = DEFAULT_CONCURRENCY,
  jitterMinMs = DEFAULT_JITTER_MIN_MS, jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS, batchSize = DEFAULT_BATCH_FLUSH_SIZE,
  withWriteSqlFn = null, writeSql = null, signal = null, fetchImpl = undefined, fetchOutcomeFn = null, logger = console
} = {}) {
  const startedAt = Date.now();
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  const items = typeof manifestOrItems === 'string' ? decodeHarvestManifest(manifestOrItems) : (Array.isArray(manifestOrItems) ? manifestOrItems : []);
  const shardQueue = sliceManifestForShard(items, safeIndex, safeTotal);

  const { stats, cacheEntries } = await runHttpHarvestLoop(shardQueue, {
    concurrency, jitterMinMs, jitterMaxMs, maxConsecutiveRateLimits, signal, fetchImpl, fetchOutcomeFn, logger
  });

  let cacheWritten = 0;
  if (cacheEntries.length > 0) {
    if (typeof withWriteSqlFn === 'function') {
      cacheWritten = await withWriteSqlFn(async (sqlConn) => flushCacheEntries(sqlConn, cacheEntries, batchSize), stats);
    } else if (typeof writeSql === 'function') {
      cacheWritten = await flushCacheEntries(writeSql, cacheEntries, batchSize);
    }
  }
  return {
    worker_index: safeIndex, worker_total: safeTotal, manifest_total: items.length,
    shard_due_count: shardQueue.length, ...stats, cache_written: cacheWritten,
    keywords_synced: 0, expansions_synced: 0, duration_ms: Date.now() - startedAt
  };
}

/** Stage-2 finalizer: 1 consolidated set-based domain back-sync + true aggregated folder totals. */
export async function finalizeTaxonomyHarvest(sql, {
  slugs = [], mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null,
  processed = null, transientErrors = 0, rateLimited = false, batchSize = 500, logger = console
} = {}) {
  const uniqueSlugs = Array.from(new Set(
    (Array.isArray(slugs) ? slugs : []).map((s) => String(typeof s === 'string' ? s : (s?.slug ?? '')).trim()).filter(Boolean)
  ));
  let keywordsSynced = 0;
  let expansionsSynced = 0;
  const safeChunk = Math.max(1, Math.min(500, Math.trunc(Number(batchSize) || 500)));

  if (uniqueSlugs.length > 0) {
    const mappedItems = [];
    for (let i = 0; i < uniqueSlugs.length; i += safeChunk) {
      const entries = await getInterestTaxonomyCacheEntries(sql, uniqueSlugs.slice(i, i + safeChunk), { country: 'US' });
      for (const [slug, entry] of entries.entries()) {
        if (!entry?.hit || !entry.payload || entry.payload.mapped === false) continue;
        mappedItems.push({ slug, term: entry.payload.name || slug, mappedData: entry.payload, workspaceId });
      }
    }
    if (mappedItems.length > 0) {
      const synced = await flushDomainSyncItems(sql, mappedItems, { batchSize: safeChunk, workspaceId });
      keywordsSynced = synced.keywordsSynced;
      expansionsSynced = synced.expansionsSynced;
    }
  }

  const { scopes } = await resolveHarvestScopes(sql, { mode, workspaceId, folderId, keywordId });
  const campaignScopes = scopes.filter((sc) => sc.kind === 'campaign' && sc.folderId);
  const isSingleFolderScope = campaignScopes.length === 1 && Boolean(folderId);
  const folderTotals = [];
  let foldersStamped = 0;
  for (const s of campaignScopes) {
    try {
      const totals = await queryFolderTaxonomyTotals(sql, { workspaceId: s.workspaceId, folderId: s.folderId, includeRelated: s.includeRelated });
      const folderProcessed = (isSingleFolderScope && processed !== null && processed !== undefined)
        ? Number(processed)
        : (totals.mapped + totals.standalone + totals.unmapped);
      await stampFolderTaxonomySyncMetadata(sql, {
        workspaceId: s.workspaceId,
        folderId: s.folderId,
        summary: {
          total: totals.total, processed: folderProcessed,
          mapped: totals.mapped, standalone: totals.standalone, unmapped: totals.unmapped, pending: totals.pending,
          transient_errors: Number(transientErrors || 0), rate_limited: Boolean(rateLimited)
        }
      });
      foldersStamped += 1;
      folderTotals.push({ folder_id: s.folderId, workspace_id: s.workspaceId, ...totals });
    } catch (err) {
      if (isPgProgrammingError(err)) throw err;
      logger?.warn?.(`[taxonomy-harvester] finalize folder stamp failed (${s.folderId}):`, redactSecrets(err?.message || String(err)));
    }
  }
  return { slugs_checked: uniqueSlugs.length, keywords_synced: keywordsSynced, expansions_synced: expansionsSynced, folders_stamped: foldersStamped, folder_totals: folderTotals };
}

/** Non-fatal retried VPS `POST /api/cache/invalidate` webhook. */
export async function notifyVpsCacheInvalidate({
  appPublicUrl = process.env.APP_PUBLIC_URL || DEFAULT_APP_PUBLIC_URL,
  apiSecretKey = process.env.API_SECRET_KEY || process.env.PAE_INTERNAL_SECRET || '',
  workspaceId = null, folderId = null, event = 'taxonomy_harvest_complete',
  fetchImpl = globalThis.fetch, retryBaseMs = 3000, logger = console
} = {}) {
  const key = String(apiSecretKey || '').trim();
  if (!key || typeof fetchImpl !== 'function') {
    logger?.log?.('[taxonomy-harvester] API_SECRET_KEY not configured — skipping VPS cache invalidation.');
    return { ok: true, skipped: true, status: 0 };
  }
  const baseUrl = String(appPublicUrl || DEFAULT_APP_PUBLIC_URL).trim().replace(/\/+$/, '');
  const payload = {
    scope: 'all_folders', event,
    ...(workspaceId ? { workspace_id: Number(workspaceId) } : {}),
    ...(folderId ? { folder_id: Number(folderId) } : {})
  };
  let lastStatus = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetchImpl(`${baseUrl}/api/cache/invalidate`, {
        method: 'POST',
        headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(25_000)
      });
      lastStatus = Number(res?.status || 0);
      if (lastStatus >= 200 && lastStatus < 300) {
        logger?.log?.(`[taxonomy-harvester] VPS cache invalidation returned HTTP ${lastStatus} (attempt ${attempt}/3).`);
        return { ok: true, skipped: false, status: lastStatus };
      }
      if (![502, 503, 504].includes(lastStatus) || attempt === 3) break;
    } catch (err) {
      lastStatus = 0;
      if (attempt === 3) {
        logger?.warn?.('[taxonomy-harvester] VPS cache invalidation failed (non-fatal):', redactSecrets(err?.message || String(err)));
        return { ok: false, skipped: false, status: 0 };
      }
    }
    if (retryBaseMs > 0) await sleepAbortable(attempt * retryBaseMs).catch(() => {});
  }
  logger?.warn?.(`[taxonomy-harvester] Non-2xx response from VPS cache invalidate (non-fatal): HTTP ${lastStatus}`);
  return { ok: false, skipped: false, status: lastStatus };
}

/** Shared HTTP route orchestration for campaign & keyword taxonomy sync. */
export async function dispatchOrRunTaxonomySync(sql, {
  mode = 'campaign_sync', workspaceId = 1, folderId = null, keywordId = null, body = {}, env = null, directMaxTermsCap = 100
} = {}) {
  if (body !== null && body !== undefined && (typeof body !== 'object' || Array.isArray(body))) {
    throw createHttpError(400, 'Request body must be a JSON object.', { code: 'BAD_REQUEST' });
  }
  const b = body || {};
  let requestedMode = null;
  if (b.execution_mode !== undefined && b.execution_mode !== null && b.execution_mode !== '') {
    if (typeof b.execution_mode !== 'string') throw createHttpError(400, 'execution_mode must be a string.', { code: 'BAD_REQUEST' });
    const norm = b.execution_mode.trim().toLowerCase();
    if (norm !== 'fleet' && norm !== 'direct' && norm !== 'auto') {
      throw createHttpError(400, `Invalid execution_mode "${b.execution_mode}". Expected fleet, direct, or auto.`, { code: 'BAD_REQUEST' });
    }
    requestedMode = norm === 'auto' ? 'fleet' : norm;
  }
  const forceRefresh = Boolean(b.force_refresh ?? b.forceRefresh ?? b.force ?? false);
  const rawMax = b.max_terms ?? b.maxTerms;
  let parsedMax = null;
  if (rawMax !== undefined && rawMax !== null && rawMax !== '') {
    const n = Number(rawMax);
    if (!Number.isInteger(n) || n < 1 || n > MAX_TERMS_CAP) {
      throw createHttpError(400, `max_terms must be an integer between 1 and ${MAX_TERMS_CAP}.`, { code: 'BAD_REQUEST' });
    }
    parsedMax = n;
  }

  const wsSettings = await getWorkspaceSettings(sql, workspaceId);
  const wsMode = typeof wsSettings?.execution_mode === 'string' ? wsSettings.execution_mode.trim().toLowerCase() : 'fleet';
  const effectiveMode = requestedMode || (wsMode === 'direct' ? 'direct' : 'fleet');

  if (effectiveMode === 'fleet') {
    const dispatch = await dispatchGitHubWorkflow(env, {
      workflowFile: 'taxonomy-harvester.yml',
      allowPat: true,
      inputs: {
        mode, workspace_id: String(workspaceId), folder_id: folderId ? String(folderId) : '',
        keyword_id: keywordId ? String(keywordId) : '', force_refresh: forceRefresh ? 'true' : 'false',
        max_terms: parsedMax ? String(parsedMax) : ''
      }
    });
    if (!dispatch.ok) {
      return dispatch.missingToken
        ? { status: 503, payload: { success: false, error: 'FLEET_DISPATCH_UNCONFIGURED', message: 'GitHub Fleet dispatch requires GITHUB_PAT or GITHUB_TOKEN to be configured on the server.' } }
        : { status: dispatch.status || 502, payload: { success: false, error: dispatch.code || 'DISPATCH_FAILED', message: redactSecrets(dispatch.error || 'Failed to dispatch taxonomy-harvester.yml.') } };
    }
    return {
      status: 202,
      payload: {
        success: true, queued: true, execution_mode: 'fleet', workflow: 'taxonomy-harvester.yml', mode, workspace_id: workspaceId,
        ...(folderId ? { folder_id: folderId } : {}), ...(keywordId ? { keyword_id: keywordId } : {}),
        force_refresh: forceRefresh, max_terms: parsedMax
      }
    };
  }

  const cb = await checkPinterestCircuitBreaker(env, 'www');
  if (cb?.active) return { status: 429, circuitBreaker: cb };
  const boundedMax = Math.min(directMaxTermsCap, parsedMax || directMaxTermsCap);
  const summary = await harvestTaxonomyForScope(sql, { mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms: boundedMax });
  return {
    status: 200,
    payload: {
      success: true, execution_mode: 'direct', mode, workspace_id: workspaceId,
      ...(folderId ? { folder_id: folderId } : {}), ...(keywordId ? { keyword_id: keywordId } : {}), summary
    }
  };
}
