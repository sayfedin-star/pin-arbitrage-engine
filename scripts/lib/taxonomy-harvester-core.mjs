/**
 * scripts/lib/taxonomy-harvester-core.mjs
 *
 * Zero-Cookie Pinterest Interest Taxonomy Harvester Core (`< 400 LOC`).
 * Phase 1: Sharded due collection (Choice 3A / 5B).
 * Phase 2: Optional DB release (`reconnectSqlFn`) + bounded HTTP polling (`conc 1..8`, default `4`).
 * Phase 3: Brief DB reconnect + batched HOT `trends_cache` upserts + set-based domain sync.
 */

import { sleepAbortable } from '../../src/utils.mjs';
import { checkPinterestCircuitBreaker, createHttpError, redactSecrets } from '../../src/http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../src/http/github-workflow.mjs';
import { getWorkspaceSettings, normalizeTaxonomyInteractiveSyncLimit } from '../../src/modules/workspaces/context.mjs';
import { fetchPinterestInterestTaxonomyOutcome } from '../../src/modules/keywords/trends-interest.mjs';
import { setInterestTaxonomyCacheBatch, isPgProgrammingError } from '../../src/modules/keywords/trends-cache.mjs';
import {
  collectShardedGlobalDueTerms,
  syncMappedTaxonomyToDomainTables,
  syncMappedTaxonomyBatchToDomainTables,
  stampFolderTaxonomySyncMetadata
} from './taxonomy-harvester-queries.mjs';

const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const MAX_TERMS_CAP = 5000;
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
  return {
    mapped: true,
    slug,
    interest_id: data.interest_id || data.id || null,
    name: data.name || data.key || slug,
    search_volume: data.internal_search_count ?? data.search_volume ?? null,
    canonical_url: data.canonical_url || null,
    seo_breadcrumbs: Array.isArray(data.seo_breadcrumbs) ? data.seo_breadcrumbs : [],
    seo_breadcrumb_links: Array.isArray(data.seo_breadcrumb_links) ? data.seo_breadcrumb_links : [],
    related_interests: Array.isArray(data.seo_related_objects) ? data.seo_related_objects : [],
    ideas_pivots: Array.isArray(data.ideas_pivots) ? data.ideas_pivots : []
  };
}

async function flushResolvedBatches(writeSql, { cacheEntries, mappedItems, batchSize, workspaceId }) {
  let keywordsSynced = 0;
  let expansionsSynced = 0;
  const safeChunk = Math.max(1, Math.min(500, Math.trunc(Number(batchSize) || DEFAULT_BATCH_FLUSH_SIZE)));

  for (let i = 0; i < cacheEntries.length; i += safeChunk) {
    await setInterestTaxonomyCacheBatch(writeSql, cacheEntries.slice(i, i + safeChunk), { country: 'US' });
  }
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

/**
 * Executes Zero-Cookie taxonomy harvesting across resolved scope(s) with deterministic sharding,
 * optional DB release during Phase-2 HTTP polling (`reconnectSqlFn`), adaptive pacing,
 * anti-poisoning batched cache writes, set-based domain sync, and early 429/403 stop.
 */
export async function harvestTaxonomyForScope(sql, {
  mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null,
  forceRefresh = false, maxTerms = null, workerIndex = 0, workerTotal = 1,
  concurrency = DEFAULT_CONCURRENCY, jitterMinMs = DEFAULT_JITTER_MIN_MS, jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS, batchSize = DEFAULT_BATCH_FLUSH_SIZE,
  reconnectSqlFn = null, signal = null, fetchImpl = undefined, fetchOutcomeFn = null, logger = console
} = {}) {
  const startedAt = Date.now();
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase() || 'scheduled_due';
  const hasExplicitMax = maxTerms !== null && maxTerms !== undefined && maxTerms !== '' && Number.isFinite(Number(maxTerms)) && Number(maxTerms) > 0;
  const safeMaxTerms = hasExplicitMax ? Math.max(1, Math.min(MAX_TERMS_CAP, Math.trunc(Number(maxTerms)))) : null;
  const safeConc = Math.max(1, Math.min(MAX_CONCURRENCY, Math.trunc(Number(concurrency) || DEFAULT_CONCURRENCY)));
  const rateLimitThreshold = Math.max(1, Math.trunc(Number(maxConsecutiveRateLimits) || MAX_CONSECUTIVE_RATE_LIMITS));
  const resolver = typeof fetchOutcomeFn === 'function' ? fetchOutcomeFn : fetchPinterestInterestTaxonomyOutcome;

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
  if (collected.scopes.length === 0) {
    summary.duration_ms = Date.now() - startedAt;
    return summary;
  }

  const hasReconnect = typeof reconnectSqlFn === 'function';
  if (hasReconnect && sql && typeof sql.end === 'function') {
    await sql.end({ timeout: 3 }).catch(() => {});
  }

  const queue = collected.shardDue;
  const cacheEntries = [];
  const mappedItems = [];
  const folderStatsMap = new Map();
  for (const s of campaignScopes) {
    folderStatsMap.set(s.folderId, { workspaceId: s.workspaceId, folderId: s.folderId, processed: 0, mapped: 0, unmapped: 0, transient_errors: 0, rate_limited: false });
  }
  const bumpFolderStats = (item, fn) => {
    const fids = Array.isArray(item.folderIds) && item.folderIds.length > 0 ? item.folderIds : (item.folderId ? [item.folderId] : []);
    for (const fid of fids) { const st = folderStatsMap.get(fid); if (st) fn(st); }
  };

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
        try { await sleepAbortable(delayMs, signal); } catch (_) { summary.aborted = true; stopEarly = true; break; }
      }
      if (stopEarly || signal?.aborted) break;

      let outcome;
      try {
        outcome = await resolver(item.term, { sql: null, force: true, skipCacheWrite: true, persistExpansions: false, signal, fetchImpl });
      } catch (err) {
        if (isPgProgrammingError(err)) throw err;
        outcome = { outcome: 'transient_error', found: false, transient_error: true, http_status: err?.status || null, reason: redactSecrets(err?.message || 'fetch_error') };
      }

      summary.processed += 1;
      bumpFolderStats(item, (st) => { st.processed += 1; });

      const status = outcome?.http_status ?? outcome?.status ?? null;
      const isRateLimited = Boolean(outcome?.transient_error && (status === 429 || status === 403 || outcome?.reason === 'circuit_breaker_open'));

      if (outcome?.transient_error || outcome?.outcome === 'transient_error') {
        summary.transient_errors += 1;
        consecutiveTransient += 1;
        bumpFolderStats(item, (st) => { st.transient_errors += 1; });
        if (isRateLimited) {
          consecutiveRateLimits += 1;
          if (consecutiveRateLimits >= rateLimitThreshold) {
            summary.rate_limited = true;
            bumpFolderStats(item, (st) => { st.rate_limited = true; });
            stopEarly = true;
            logger?.warn?.(`[taxonomy-harvester] Rate-limit guard tripped after ${consecutiveRateLimits} consecutive 429/403 responses — stopping early without cache poisoning.`);
            break;
          }
          try { await sleepAbortable(Math.min(4000, consecutiveRateLimits * 850), signal); } catch (_) { summary.aborted = true; stopEarly = true; break; }
        } else if (jitterMaxMs > 0) {
          try { await sleepAbortable(Math.min(1800, consecutiveTransient * 350), signal); } catch (_) { summary.aborted = true; stopEarly = true; break; }
        }
        continue;
      }

      consecutiveRateLimits = 0;
      consecutiveTransient = 0;
      if (outcome?.outcome === 'mapped' && outcome.data) {
        summary.mapped += 1;
        bumpFolderStats(item, (st) => { st.mapped += 1; });
        cacheEntries.push({ slug: item.slug, payload: buildMappedCachePayload(item.slug, outcome.data) });
        mappedItems.push({ slug: item.slug, term: item.term, mappedData: outcome.data, workspaceId: item.workspaceId ?? workspaceId });
      } else if (outcome?.outcome === 'unmapped') {
        summary.unmapped += 1;
        bumpFolderStats(item, (st) => { st.unmapped += 1; });
        cacheEntries.push({ slug: item.slug, payload: { mapped: false, slug: item.slug, reason: outcome.reason || 'not_found' } });
      }
    }
  };

  if (queue.length > 0) {
    await Promise.all(Array.from({ length: Math.min(safeConc, queue.length) }, () => workerLoop()));
  }
  if (signal?.aborted) summary.aborted = true;

  const foldersToStamp = (!summary.aborted && collected.workerIndex === 0) ? Array.from(folderStatsMap.values()) : [];
  if (cacheEntries.length > 0 || mappedItems.length > 0 || foldersToStamp.length > 0) {
    let writeSql = sql;
    let reopened = false;
    try {
      if (hasReconnect) { writeSql = await reconnectSqlFn(); reopened = true; }
      if (cacheEntries.length > 0 || mappedItems.length > 0) {
        const flushed = await flushResolvedBatches(writeSql, { cacheEntries, mappedItems, batchSize, workspaceId });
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

/**
 * Shared HTTP route orchestration for `POST /api/keywords/:keywordId/taxonomy/sync`
 * and `POST /api/folders/:id/taxonomy/sync`.
 */
export async function dispatchOrRunTaxonomySync(sql, {
  mode = 'campaign_sync', workspaceId = 1, folderId = null, keywordId = null, body = {}, env = null, directMaxTermsCap = 60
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
    const fleetMaxTerms = parsedMax || normalizeTaxonomyInteractiveSyncLimit(wsSettings?.taxonomy_interactive_sync_limit, 500);
    const dispatch = await dispatchGitHubWorkflow(env, {
      workflowFile: 'taxonomy-harvester.yml',
      allowPat: true,
      inputs: {
        mode,
        workspace_id: String(workspaceId),
        folder_id: folderId ? String(folderId) : '',
        keyword_id: keywordId ? String(keywordId) : '',
        force_refresh: forceRefresh ? 'true' : 'false',
        max_terms: String(fleetMaxTerms)
      }
    });
    if (!dispatch.ok) {
      if (dispatch.missingToken) {
        return {
          status: 503,
          payload: { success: false, error: 'FLEET_DISPATCH_UNCONFIGURED', message: 'GitHub Fleet dispatch requires GITHUB_PAT or GITHUB_TOKEN to be configured on the server.' }
        };
      }
      return {
        status: dispatch.status || 502,
        payload: { success: false, error: dispatch.code || 'DISPATCH_FAILED', message: redactSecrets(dispatch.error || 'Failed to dispatch taxonomy-harvester.yml.') }
      };
    }
    return {
      status: 202,
      payload: {
        success: true, queued: true, execution_mode: 'fleet', workflow: 'taxonomy-harvester.yml', mode, workspace_id: workspaceId,
        ...(folderId ? { folder_id: folderId } : {}), ...(keywordId ? { keyword_id: keywordId } : {}),
        force_refresh: forceRefresh, max_terms: fleetMaxTerms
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
