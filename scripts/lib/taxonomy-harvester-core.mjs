/**
 * scripts/lib/taxonomy-harvester-core.mjs
 *
 * Uncapped Zero-Cookie Pinterest Interest Taxonomy & `cluster_sync` Harvester Core (`<= 418 NL`):
 * - `harvestTaxonomyForScope`: scoped harvest with optional DB release (`reconnectSqlFn`).
 * - `harvestTermsFromManifest`: Stage-1 shard worker (0 discovery SQL, 0 DB during HTTP, cache + predicted_peaks write).
 * - `finalizeTaxonomyHarvest`: Stage-2 consolidated domain & cluster back-sync & folder stamping.
 * - `notifyVpsCacheInvalidate`: non-fatal retried VPS `/api/cache/invalidate` webhook.
 * - `dispatchOrRunTaxonomySync`: shared HTTP route orchestration for campaign/keyword/cluster sync.
 */

import { sleepAbortable } from '../../src/utils.mjs';
import { fetchTrendsMetricsBatch } from '../../src/core/pinterest/trends-metrics.mjs';
import { normalizePinterestInterestId } from '../../src/domain/interest-slug.mjs';
import { checkPinterestCircuitBreaker, createHttpError, redactSecrets } from '../../src/http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../src/http/github-workflow.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import { fetchPinterestInterestTaxonomyOutcome } from '../../src/modules/keywords/trends-interest.mjs';
import { persistTermKnowledgeWriteThrough } from '../../src/modules/keywords/taxonomy-knowledge-ssot.mjs';
import {
  invalidateTaxonomyCache,
  isPgProgrammingError
} from '../../src/modules/keywords/trends-cache.mjs';
import {
  normalizeHarvestCountry,
  collectShardedGlobalDueTerms,
  stampFolderTaxonomySyncMetadata
} from './taxonomy-harvester-queries.mjs';
import { decodeHarvestManifest, sliceManifestForShard } from './taxonomy-manifest-planner.mjs';
import {
  flushCacheEntries,
  flushDomainSyncItems,
  finalizeTaxonomyHarvest,
  notifyVpsCacheInvalidate
} from './taxonomy-harvester-sync.mjs';

export { finalizeTaxonomyHarvest, notifyVpsCacheInvalidate };

const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const DEFAULT_JITTER_MIN_MS = 100;
const DEFAULT_JITTER_MAX_MS = 220;
const MAX_CONSECUTIVE_RATE_LIMITS = 3;
const DEFAULT_BATCH_FLUSH_SIZE = 100;

function randomJitterMs(minMs, maxMs) {
  const lo = Math.max(0, Number(minMs) || 0);
  const hi = Math.max(lo, Number(maxMs) || lo);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function buildMappedCachePayload(slug, data) {
  const interestId = normalizePinterestInterestId(data.interest_id ?? data.id);
  const rawVol = data.internal_search_count !== undefined ? data.internal_search_count : data.search_volume;
  const parsedVol = (rawVol !== null && rawVol !== undefined && !(typeof rawVol === 'string' && rawVol.trim() === '') && Number.isFinite(Number(rawVol)) && Number(rawVol) >= 0)
    ? Math.round(Number(rawVol))
    : null;
  const hasExplicitVolume = data.has_explicit_volume === true || (parsedVol !== null && parsedVol > 0);
  const searchVolume = (parsedVol === 0 && !hasExplicitVolume) ? null : parsedVol;
  return {
    mapped: Boolean(interestId), slug, interest_id: interestId, name: data.name || data.key || slug,
    url_name: data.url_name || slug, search_volume: interestId ? searchVolume : null,
    has_explicit_volume: Boolean(interestId && hasExplicitVolume),
    feed_update_time: data.feed_update_time || null, canonical_url: interestId ? (data.canonical_url || null) : null,
    seo_breadcrumbs: Array.isArray(data.seo_breadcrumbs) ? data.seo_breadcrumbs : [],
    seo_breadcrumb_links: Array.isArray(data.seo_breadcrumb_links) ? data.seo_breadcrumb_links : [],
    related_interests: Array.isArray(data.seo_related_objects) ? data.seo_related_objects : [],
    ideas_pivots: Array.isArray(data.ideas_pivots) ? data.ideas_pivots : []
  };
}

/** Zero-cookie `/metrics/` batch extractor via L2 `trends-metrics.mjs` (0 DB connections held). */
async function fetchPredictedPeaksMetricsZeroCookie(items = [], { country = 'US', signal = null, fetchImpl = undefined, logger = console } = {}) {
  const terms = Array.from(new Set(
    (Array.isArray(items) ? items : []).map((it) => String(it?.normalizedKeyword || it?.term || '').replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean)
  ));
  if (terms.length === 0 || signal?.aborted) return [];
  const effCountry = normalizeHarvestCountry(country);
  try {
    const batch = await fetchTrendsMetricsBatch(terms, {
      country: effCountry, chunkSize: 12, concurrency: 4, signal, fetchImpl
    });
    const out = [];
    for (const [term, parsed] of batch.results.entries()) {
      if (parsed) out.push({ keyword: term, ...parsed });
    }
    return out;
  } catch (err) {
    logger?.warn?.(`[taxonomy-harvester] /metrics/ batch failed (${effCountry}):`, redactSecrets(err?.message || String(err)));
    return [];
  }
}

async function runHttpHarvestLoop(queue, {
  concurrency = DEFAULT_CONCURRENCY, jitterMinMs = DEFAULT_JITTER_MIN_MS, jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS, workspaceId = null, country = 'US',
  signal = null, fetchImpl = undefined, fetchOutcomeFn = null, logger = console, onItemEvent = null
} = {}) {
  const effCountry = normalizeHarvestCountry(country);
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
        outcome = await resolver(item.term, { sql: null, country: effCountry, force: true, skipCacheWrite: true, persistExpansions: false, signal, fetchImpl });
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
        const mappedPayload = buildMappedCachePayload(item.slug, outcome.data);
        if (mappedPayload.mapped) {
          stats.mapped += 1;
          onItemEvent?.(item, 'mapped');
          cacheEntries.push({ slug: item.slug, term: item.term, payload: mappedPayload });
          mappedItems.push({ slug: item.slug, term: item.term, mappedData: outcome.data, workspaceId: item.workspaceId ?? workspaceId });
        } else {
          stats.unmapped += 1;
          onItemEvent?.(item, 'unmapped');
          cacheEntries.push({ slug: item.slug, term: item.term, payload: { mapped: false, slug: item.slug, reason: 'invalid_interest_id' } });
        }
      } else if (outcome?.outcome === 'unmapped') {
        stats.unmapped += 1;
        onItemEvent?.(item, 'unmapped');
        cacheEntries.push({ slug: item.slug, term: item.term, payload: { mapped: false, slug: item.slug, reason: outcome.reason || 'not_found' } });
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
  mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, clusterId = null, country = '',
  forceRefresh = false, workerIndex = 0, workerTotal = 1,
  concurrency = DEFAULT_CONCURRENCY, jitterMinMs = DEFAULT_JITTER_MIN_MS, jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS, batchSize = DEFAULT_BATCH_FLUSH_SIZE,
  skipDomainSync = false, skipFolderSummary = false, notifyCache = false,
  reconnectSqlFn = null, signal = null, fetchImpl = undefined, fetchOutcomeFn = null, logger = console
} = {}) {
  const startedAt = Date.now();
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase() || 'scheduled_due';
  const collected = await collectShardedGlobalDueTerms(sql, {
    mode: cleanMode, workspaceId, folderId, keywordId, clusterId, country, forceRefresh, workerIndex, workerTotal
  });
  const effCountry = normalizeHarvestCountry(country || collected.country);

  const summary = {
    mode: cleanMode, country: effCountry, worker_index: collected.workerIndex, worker_total: collected.workerTotal,
    scopes_total: collected.scopes.length, scopes_processed: collected.scopes.length,
    skipped_manual_scopes: collected.skippedManual, candidates_seen: collected.totalCandidates,
    fresh_skipped: collected.freshSkipped, global_due_count: collected.globalDueCount,
    shard_due_count: collected.shardDue.length, processed: 0, mapped: 0, unmapped: 0,
    transient_errors: 0, keywords_synced: 0, expansions_synced: 0, predicted_peaks_written: 0,
    rate_limited: false, aborted: false, duration_ms: 0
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
    concurrency, jitterMinMs, jitterMaxMs, maxConsecutiveRateLimits, workspaceId, country: effCountry,
    signal, fetchImpl, fetchOutcomeFn, logger, onItemEvent
  });
  let peakEntries = [];
  if (cleanMode === 'cluster_sync' && !stats.aborted) {
    const touchedSlugs = new Set(cacheEntries.map((e) => e.slug));
    const peakTargets = collected.shardDue.filter((it) => it.needsPeak !== false && (!stats.rate_limited || touchedSlugs.has(it.slug)));
    if (peakTargets.length > 0) {
      peakEntries = await fetchPredictedPeaksMetricsZeroCookie(peakTargets, { country: effCountry, signal, fetchImpl, logger });
    }
  }
  Object.assign(summary, stats);

  const foldersToStamp = (!skipFolderSummary && !summary.aborted && collected.workerIndex === 0) ? Array.from(folderStatsMap.values()) : [];
  const needDomainSync = !skipDomainSync && mappedItems.length > 0;
  const needClusterFinalize = !skipDomainSync && cleanMode === 'cluster_sync' && Boolean(clusterId);
  if (cacheEntries.length > 0 || peakEntries.length > 0 || needDomainSync || needClusterFinalize || foldersToStamp.length > 0) {
    let writeSql = sql;
    let reopened = false;
    try {
      if (hasReconnect) { writeSql = await reconnectSqlFn(); reopened = true; }
      if (cacheEntries.length > 0) await flushCacheEntries(writeSql, cacheEntries, batchSize, { country: effCountry });
      if (peakEntries.length > 0) {
        const wt = await persistTermKnowledgeWriteThrough(writeSql, peakEntries, { country: effCountry, workspaceId, folderId, clusterId });
        summary.predicted_peaks_written = Number(wt.predictedPeaksUpdated || 0);
      }
      if (needDomainSync) {
        const flushed = await flushDomainSyncItems(writeSql, mappedItems, { batchSize, workspaceId });
        summary.keywords_synced = flushed.keywordsSynced;
        summary.expansions_synced = flushed.expansionsSynced;
      }
      if (needClusterFinalize) {
        await finalizeTaxonomyHarvest(writeSql, {
          slugs: cacheEntries.map((e) => ({ slug: e.slug, term: e.term })), mode: cleanMode, workspaceId, folderId, clusterId, country: effCountry,
          transientErrors: summary.transient_errors, rateLimited: summary.rate_limited, batchSize, logger
        });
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
    invalidateTaxonomyCache(workspaceId, { folderId, keywordId });
  }
  if (notifyCache && !summary.aborted) {
    await notifyVpsCacheInvalidate({ workspaceId, folderId, scope: 'taxonomy', event: 'taxonomy_harvester', logger });
  }
  summary.duration_ms = Date.now() - startedAt;
  return summary;
}

/** Stage-1 shard worker (`--from-manifest`): 0 discovery SQL, 0 DB during HTTP, cache + predicted_peaks write. */
export async function harvestTermsFromManifest(manifestOrItems, {
  workerIndex = 0, workerTotal = 1, concurrency = DEFAULT_CONCURRENCY,
  mode = 'scheduled_due', workspaceId = null, folderId = null, clusterId = null, country = 'US',
  jitterMinMs = DEFAULT_JITTER_MIN_MS, jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS, batchSize = DEFAULT_BATCH_FLUSH_SIZE,
  withWriteSqlFn = null, writeSql = null, signal = null, fetchImpl = undefined, fetchOutcomeFn = null, logger = console
} = {}) {
  const startedAt = Date.now();
  const effCountry = normalizeHarvestCountry(country);
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase();
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  const items = typeof manifestOrItems === 'string' ? decodeHarvestManifest(manifestOrItems) : (Array.isArray(manifestOrItems) ? manifestOrItems : []);
  const shardQueue = sliceManifestForShard(items, safeIndex, safeTotal);

  const { stats, cacheEntries } = await runHttpHarvestLoop(shardQueue, {
    concurrency, jitterMinMs, jitterMaxMs, maxConsecutiveRateLimits, country: effCountry, signal, fetchImpl, fetchOutcomeFn, logger
  });
  let peakEntries = [];
  if (cleanMode === 'cluster_sync' && !stats.aborted) {
    const touchedSlugs = new Set(cacheEntries.map((e) => e.slug));
    const peakTargets = shardQueue.filter((it) => it.needsPeak !== false && (!stats.rate_limited || touchedSlugs.has(it.slug)));
    if (peakTargets.length > 0) {
      peakEntries = await fetchPredictedPeaksMetricsZeroCookie(peakTargets, { country: effCountry, signal, fetchImpl, logger });
    }
  }

  let cacheWritten = 0;
  let predictedPeaksWritten = 0;
  if (cacheEntries.length > 0 || peakEntries.length > 0) {
    const persistFn = async (sqlConn) => {
      if (cacheEntries.length > 0) cacheWritten = await flushCacheEntries(sqlConn, cacheEntries, batchSize, { country: effCountry });
      if (peakEntries.length > 0) {
        const wt = await persistTermKnowledgeWriteThrough(sqlConn, peakEntries, { country: effCountry, workspaceId, folderId, clusterId });
        predictedPeaksWritten = Number(wt.predictedPeaksUpdated || 0);
      }
      return cacheWritten;
    };
    if (typeof withWriteSqlFn === 'function') await withWriteSqlFn(persistFn, stats);
    else if (typeof writeSql === 'function') await persistFn(writeSql);
  }
  return {
    worker_index: safeIndex, worker_total: safeTotal, manifest_total: items.length,
    shard_due_count: shardQueue.length, ...stats, cache_written: cacheWritten,
    predicted_peaks_written: predictedPeaksWritten,
    keywords_synced: 0, expansions_synced: 0, duration_ms: Date.now() - startedAt
  };
}

/** Shared HTTP route orchestration for campaign, keyword & cluster taxonomy sync. */
export async function dispatchOrRunTaxonomySync(sql, {
  mode = 'campaign_sync', workspaceId = 1, folderId = null, keywordId = null, clusterId = null, country = '', body = {}, env = null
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

  const wsSettings = await getWorkspaceSettings(sql, workspaceId);
  const wsMode = typeof wsSettings?.execution_mode === 'string' ? wsSettings.execution_mode.trim().toLowerCase() : 'fleet';
  const effectiveMode = requestedMode || (wsMode === 'direct' ? 'direct' : 'fleet');

  if (effectiveMode === 'fleet') {
    const dispatchInputs = {
      mode, workspace_id: String(workspaceId), folder_id: folderId ? String(folderId) : '',
      keyword_id: keywordId ? String(keywordId) : '', force_refresh: forceRefresh ? 'true' : 'false',
      ...(clusterId ? { cluster_id: String(clusterId) } : {}),
      ...(country ? { country: normalizeHarvestCountry(country) } : {})
    };
    const dispatch = await dispatchGitHubWorkflow(env, {
      workflowFile: 'taxonomy-harvester.yml', allowPat: true, inputs: dispatchInputs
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
        ...(clusterId ? { cluster_id: clusterId } : {}), force_refresh: forceRefresh
      }
    };
  }

  const cb = await checkPinterestCircuitBreaker(env, 'www');
  if (cb?.active) return { status: 429, circuitBreaker: cb };
  const summary = await harvestTaxonomyForScope(sql, { mode, workspaceId, folderId, keywordId, clusterId, country, forceRefresh });
  invalidateTaxonomyCache(workspaceId, { folderId, keywordId });
  return {
    status: 200,
    payload: {
      success: true, execution_mode: 'direct', mode, workspace_id: workspaceId,
      ...(folderId ? { folder_id: folderId } : {}), ...(keywordId ? { keyword_id: keywordId } : {}),
      ...(clusterId ? { cluster_id: clusterId } : {}), summary
    }
  };
}
