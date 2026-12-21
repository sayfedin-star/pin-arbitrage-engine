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

import { checkPinterestCircuitBreaker, createHttpError, redactSecrets } from '../../src/http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../src/http/github-workflow.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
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
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_JITTER_MIN_MS,
  DEFAULT_JITTER_MAX_MS,
  MAX_CONSECUTIVE_RATE_LIMITS,
  DEFAULT_BATCH_FLUSH_SIZE,
  TAXONOMY_SOFT_WALL_CLOCK_MS,
  fetchPredictedPeaksMetricsZeroCookie,
  runHttpHarvestLoop
} from './taxonomy-harvester-loop.mjs';

export { TAXONOMY_SOFT_WALL_CLOCK_MS, finalizeTaxonomyHarvest, notifyVpsCacheInvalidate };

/** Scoped Zero-Cookie harvester with optional DB release during HTTP polling (`reconnectSqlFn`). */
export async function harvestTaxonomyForScope(sql, {
  mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, clusterId = null, country = '',
  forceRefresh = false, workerIndex = 0, workerTotal = 1,
  concurrency = DEFAULT_CONCURRENCY, jitterMinMs = DEFAULT_JITTER_MIN_MS, jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS, batchSize = DEFAULT_BATCH_FLUSH_SIZE,
  softWallClockMs = TAXONOMY_SOFT_WALL_CLOCK_MS,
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
    flushed_batches: 0, remaining_unprocessed: 0, soft_wall_clock_hit: false,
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
  const runScopedWrite = async (writeCb) => {
    let writeSql = sql;
    let reopened = false;
    try {
      if (hasReconnect) { writeSql = await reconnectSqlFn(); reopened = true; }
      return await writeCb(writeSql);
    } finally {
      if (reopened && writeSql && typeof writeSql.end === 'function') await writeSql.end({ timeout: 3 }).catch(() => {});
    }
  };

  let totalFlushedCache = 0;
  const { stats, touchedSlugs } = await runHttpHarvestLoop(collected.shardDue, {
    concurrency, jitterMinMs, jitterMaxMs, maxConsecutiveRateLimits, workspaceId, country: effCountry,
    startedAt, softWallClockMs, flushEvery: batchSize, signal, fetchImpl, fetchOutcomeFn, logger, onItemEvent,
    onFlushBatch: async (batchCache, batchMapped) => {
      await runScopedWrite(async (writeSql) => {
        if (batchCache.length > 0) totalFlushedCache += await flushCacheEntries(writeSql, batchCache, batchSize, { country: effCountry });
        if (!skipDomainSync && batchMapped.length > 0) {
          const synced = await flushDomainSyncItems(writeSql, batchMapped, { batchSize, workspaceId });
          summary.keywords_synced += synced.keywordsSynced;
          summary.expansions_synced += synced.expansionsSynced;
        }
      });
    }
  });
  let peakEntries = [];
  if (cleanMode === 'cluster_sync' && !stats.aborted && !stats.soft_wall_clock_hit) {
    const touchedSet = new Set(touchedSlugs.map((e) => e.slug));
    const peakTargets = collected.shardDue.filter((it) => it.needsPeak !== false && (!stats.rate_limited || touchedSet.has(it.slug)));
    if (peakTargets.length > 0) {
      peakEntries = await fetchPredictedPeaksMetricsZeroCookie(peakTargets, { country: effCountry, signal, fetchImpl, logger });
    }
  }
  Object.assign(summary, stats);

  const foldersToStamp = (!skipFolderSummary && !summary.aborted && collected.workerIndex === 0) ? Array.from(folderStatsMap.values()) : [];
  const needClusterFinalize = !skipDomainSync && cleanMode === 'cluster_sync' && Boolean(clusterId);
  if (peakEntries.length > 0 || needClusterFinalize || foldersToStamp.length > 0) {
    await runScopedWrite(async (writeSql) => {
      if (peakEntries.length > 0) {
        const wt = await persistTermKnowledgeWriteThrough(writeSql, peakEntries, { country: effCountry, workspaceId, folderId, clusterId });
        summary.predicted_peaks_written = Number(wt.predictedPeaksUpdated || 0);
      }
      if (needClusterFinalize) {
        await finalizeTaxonomyHarvest(writeSql, {
          slugs: touchedSlugs, mode: cleanMode, workspaceId, folderId, clusterId, country: effCountry,
          transientErrors: summary.transient_errors, rateLimited: summary.rate_limited, batchSize, logger
        });
      }
      for (const st of foldersToStamp) {
        await stampFolderTaxonomySyncMetadata(writeSql, { workspaceId: st.workspaceId, folderId: st.folderId, summary: st }).catch((err) => {
          if (isPgProgrammingError(err)) throw err;
          logger?.warn?.(`[taxonomy-harvester] folder metadata stamp failed (${st.folderId}):`, redactSecrets(err?.message || String(err)));
        });
      }
    });
  }
  if (totalFlushedCache > 0 || peakEntries.length > 0 || needClusterFinalize || foldersToStamp.length > 0) {
    invalidateTaxonomyCache(workspaceId, { folderId, keywordId });
  }
  if (notifyCache && !summary.aborted) {
    await notifyVpsCacheInvalidate({ workspaceId, folderId, scope: 'taxonomy', event: 'taxonomy_harvester', logger });
  }
  summary.duration_ms = Date.now() - startedAt;
  return summary;
}

/** Stage-1 shard worker (`--from-manifest`): 0 discovery SQL, streaming 100-term flush, 35m soft wall-clock. */
export async function harvestTermsFromManifest(manifestOrItems, {
  workerIndex = 0, workerTotal = 1, concurrency = DEFAULT_CONCURRENCY,
  mode = 'scheduled_due', workspaceId = null, folderId = null, clusterId = null, country = 'US',
  jitterMinMs = DEFAULT_JITTER_MIN_MS, jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS, batchSize = DEFAULT_BATCH_FLUSH_SIZE,
  softWallClockMs = TAXONOMY_SOFT_WALL_CLOCK_MS,
  withWriteSqlFn = null, writeSql = null, signal = null, fetchImpl = undefined, fetchOutcomeFn = null, logger = console
} = {}) {
  const startedAt = Date.now();
  const effCountry = normalizeHarvestCountry(country);
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase();
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  const items = typeof manifestOrItems === 'string' ? decodeHarvestManifest(manifestOrItems) : (Array.isArray(manifestOrItems) ? manifestOrItems : []);
  const shardQueue = sliceManifestForShard(items, safeIndex, safeTotal);

  let cacheWritten = 0;
  let predictedPeaksWritten = 0;
  const runWrite = async (persistFn, statsSnap = null) => {
    if (typeof withWriteSqlFn === 'function') return withWriteSqlFn(persistFn, statsSnap);
    if (typeof writeSql === 'function') return persistFn(writeSql);
    return 0;
  };
  const hasWriter = typeof withWriteSqlFn === 'function' || typeof writeSql === 'function';

  const { stats, touchedSlugs } = await runHttpHarvestLoop(shardQueue, {
    concurrency, jitterMinMs, jitterMaxMs, maxConsecutiveRateLimits, country: effCountry,
    startedAt, softWallClockMs, flushEvery: batchSize, signal, fetchImpl, fetchOutcomeFn, logger,
    onFlushBatch: hasWriter
      ? async (batchCache) => {
          if (batchCache.length === 0) return;
          await runWrite(async (sqlConn) => {
            cacheWritten += await flushCacheEntries(sqlConn, batchCache, batchSize, { country: effCountry });
            return cacheWritten;
          });
        }
      : null
  });
  let peakEntries = [];
  if (cleanMode === 'cluster_sync' && !stats.aborted && !stats.soft_wall_clock_hit) {
    const touchedSet = new Set(touchedSlugs.map((e) => e.slug));
    const peakTargets = shardQueue.filter((it) => it.needsPeak !== false && (!stats.rate_limited || touchedSet.has(it.slug)));
    if (peakTargets.length > 0) {
      peakEntries = await fetchPredictedPeaksMetricsZeroCookie(peakTargets, { country: effCountry, signal, fetchImpl, logger });
    }
  }
  if (peakEntries.length > 0 && hasWriter) {
    await runWrite(async (sqlConn) => {
      const wt = await persistTermKnowledgeWriteThrough(sqlConn, peakEntries, { country: effCountry, workspaceId, folderId, clusterId });
      predictedPeaksWritten = Number(wt.predictedPeaksUpdated || 0);
      return predictedPeaksWritten;
    }, stats);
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
