/**
 * scripts/lib/taxonomy-harvester-loop.mjs
 *
 * Extracted HTTP harvest worker loop, mapped payload builder (preserving 100% uncapped
 * `related_interests`), zero-cookie `/metrics/` batch extractor, streaming 100-term flush
 * queue, and 35m soft wall-clock guard for `scripts/lib/taxonomy-harvester-core.mjs` (`<= 210 NL`).
 */

import { sleepAbortable } from '../../src/utils.mjs';
import { fetchTrendsMetricsBatch } from '../../src/core/pinterest/trends-metrics.mjs';
import { normalizePinterestInterestId } from '../../src/domain/interest-slug.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { fetchPinterestInterestTaxonomyOutcome } from '../../src/modules/keywords/trends-interest.mjs';
import { isPgProgrammingError } from '../../src/modules/keywords/trends-cache.mjs';
import { normalizeHarvestCountry } from './taxonomy-harvester-queries.mjs';

export const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
export const DEFAULT_JITTER_MIN_MS = 100;
export const DEFAULT_JITTER_MAX_MS = 220;
export const MAX_CONSECUTIVE_RATE_LIMITS = 3;
export const DEFAULT_BATCH_FLUSH_SIZE = 100;
export const TAXONOMY_SOFT_WALL_CLOCK_MS = 35 * 60 * 1000;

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
export async function fetchPredictedPeaksMetricsZeroCookie(items = [], { country = 'US', signal = null, fetchImpl = undefined, logger = console } = {}) {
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

/**
 * Tier-ordered HTTP harvest loop with streaming DB flushes every `flushEvery` (100) terms
 * and a `35m` soft wall-clock exit (`timeout - 10m`) preserving all completed batches.
 */
export async function runHttpHarvestLoop(queue, {
  concurrency = DEFAULT_CONCURRENCY, jitterMinMs = DEFAULT_JITTER_MIN_MS, jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS, workspaceId = null, country = 'US',
  startedAt = Date.now(), softWallClockMs = TAXONOMY_SOFT_WALL_CLOCK_MS,
  flushEvery = DEFAULT_BATCH_FLUSH_SIZE, onFlushBatch = null,
  signal = null, fetchImpl = undefined, fetchOutcomeFn = null, logger = console, onItemEvent = null
} = {}) {
  const effCountry = normalizeHarvestCountry(country);
  const safeConc = Math.max(1, Math.min(MAX_CONCURRENCY, Math.trunc(Number(concurrency) || DEFAULT_CONCURRENCY)));
  const rateLimitThreshold = Math.max(1, Math.trunc(Number(maxConsecutiveRateLimits) || MAX_CONSECUTIVE_RATE_LIMITS));
  const safeFlushEvery = Math.max(1, Math.min(500, Math.trunc(Number(flushEvery) || DEFAULT_BATCH_FLUSH_SIZE)));
  const wallLimitMs = Number.isFinite(Number(softWallClockMs)) && Number(softWallClockMs) > 0 ? Number(softWallClockMs) : 0;
  const resolver = typeof fetchOutcomeFn === 'function' ? fetchOutcomeFn : fetchPinterestInterestTaxonomyOutcome;
  const stats = {
    processed: 0, mapped: 0, unmapped: 0, transient_errors: 0,
    rate_limited: false, aborted: false, soft_wall_clock_hit: false,
    flushed_batches: 0, remaining_unprocessed: 0
  };
  const cacheEntries = [];
  const mappedItems = [];
  const touchedSlugs = [];
  let cursor = 0;
  let consecutiveRateLimits = 0;
  let consecutiveTransient = 0;
  let stopEarly = false;
  let fatalFlushErr = null;
  let flushChain = Promise.resolve();

  const enqueueFlush = (forceAll = false) => {
    if (typeof onFlushBatch !== 'function') return Promise.resolve();
    if (!forceAll && cacheEntries.length < safeFlushEvery) return flushChain;
    const takeCount = forceAll ? cacheEntries.length : safeFlushEvery;
    if (takeCount === 0 && (!forceAll || mappedItems.length === 0)) return flushChain;
    const batchCache = cacheEntries.splice(0, takeCount);
    const batchMapped = mappedItems.splice(0, mappedItems.length);
    flushChain = flushChain.then(async () => {
      if (batchCache.length === 0 && batchMapped.length === 0) return;
      await onFlushBatch(batchCache, batchMapped);
      stats.flushed_batches += 1;
    }).catch((err) => {
      if (!fatalFlushErr) fatalFlushErr = err;
      stopEarly = true;
      throw err;
    });
    return flushChain;
  };

  const workerLoop = async () => {
    while (!stopEarly && !signal?.aborted) {
      if (wallLimitMs > 0 && (Date.now() - startedAt) >= wallLimitMs) {
        if (!stats.soft_wall_clock_hit) {
          stats.soft_wall_clock_hit = true;
          logger?.warn?.(
            `[taxonomy-harvester] Soft wall-clock budget reached (${Math.round((Date.now() - startedAt) / 1000)}s / ` +
            `${Math.round(wallLimitMs / 1000)}s) — flushing completed batches and exiting cleanly.`
          );
        }
        stopEarly = true;
        break;
      }
      const idx = cursor++;
      if (idx >= queue.length) break;
      const item = queue[idx];
      const delayMs = randomJitterMs(jitterMinMs, jitterMaxMs) + (consecutiveTransient > 0 ? Math.min(1200, consecutiveTransient * 250) : 0);
      if (delayMs > 0 && idx > 0) {
        try { await sleepAbortable(delayMs, signal); } catch (_) { stats.aborted = true; stopEarly = true; break; }
      }
      if (stopEarly || signal?.aborted) break;
      if (wallLimitMs > 0 && (Date.now() - startedAt) >= wallLimitMs) {
        stats.soft_wall_clock_hit = true;
        stopEarly = true;
        break;
      }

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
        touchedSlugs.push({ slug: item.slug, term: item.term });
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
        touchedSlugs.push({ slug: item.slug, term: item.term });
        cacheEntries.push({ slug: item.slug, term: item.term, payload: { mapped: false, slug: item.slug, reason: outcome.reason || 'not_found' } });
      }
      if (typeof onFlushBatch === 'function' && cacheEntries.length >= safeFlushEvery) {
        await enqueueFlush(false).catch(() => {});
      }
    }
  };

  if (queue.length > 0) {
    await Promise.all(Array.from({ length: Math.min(safeConc, queue.length) }, () => workerLoop()));
  }
  if (!fatalFlushErr && typeof onFlushBatch === 'function') {
    await enqueueFlush(true).catch(() => {});
  }
  if (fatalFlushErr) throw fatalFlushErr;
  if (signal?.aborted) stats.aborted = true;
  stats.remaining_unprocessed = Math.max(0, queue.length - stats.processed);
  return { stats, cacheEntries, mappedItems, touchedSlugs };
}
