/**
 * scripts/lib/taxonomy-harvester-core.mjs
 *
 * Zero-Cookie Pinterest Interest Taxonomy Harvester Core (`< 240 LOC`).
 * - Concurrency 2 with gentle 180-360ms jittered pacing.
 * - Early rate-limit stop on consecutive 429/403 WITHOUT writing transient errors to `trends_cache`.
 * - Persists `'mapped'` & definitively `'unmapped'` into `trends_cache ('interest_taxonomy', 'US')`
 *   with 100-year retention (`writeInterestTaxonomyCache`), syncs domain tables, and stamps folder metadata.
 */

import { sleepAbortable } from '../../src/utils.mjs';
import {
  checkPinterestCircuitBreaker,
  createHttpError,
  redactSecrets
} from '../../src/http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../src/http/github-workflow.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import { fetchPinterestInterestTaxonomyOutcome } from '../../src/modules/keywords/trends-interest.mjs';
import { setInterestTaxonomyCacheEntry, isPgProgrammingError } from '../../src/modules/keywords/trends-cache.mjs';
import {
  resolveHarvestScopes,
  collectPriorityTermsForScope,
  syncMappedTaxonomyToDomainTables,
  stampFolderTaxonomySyncMetadata
} from './taxonomy-harvester-queries.mjs';

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_JITTER_MIN_MS = 180;
const DEFAULT_JITTER_MAX_MS = 360;
const MAX_CONSECUTIVE_RATE_LIMITS = 3;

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

async function writeInterestTaxonomyCache(sql, slug, outcome) {
  if (typeof sql !== 'function' || !slug || !outcome || outcome.transient_error) return false;
  if (outcome.outcome === 'mapped' && outcome.data) {
    return await setInterestTaxonomyCacheEntry(sql, slug, buildMappedCachePayload(slug, outcome.data), { country: 'US' });
  }
  if (outcome.outcome === 'unmapped') {
    return await setInterestTaxonomyCacheEntry(sql, slug, {
      mapped: false,
      slug,
      reason: outcome.reason || 'not_found'
    }, { country: 'US' });
  }
  return false;
}

/**
 * Executes Zero-Cookie taxonomy harvesting across resolved scope(s) with bounded concurrency,
 * gentle pacing, anti-poisoning cache writes, domain table back-sync, and early 429/403 stop.
 */
export async function harvestTaxonomyForScope(sql, {
  mode = 'scheduled_due',
  workspaceId = null,
  folderId = null,
  keywordId = null,
  forceRefresh = false,
  maxTerms = 500,
  concurrency = DEFAULT_CONCURRENCY,
  jitterMinMs = DEFAULT_JITTER_MIN_MS,
  jitterMaxMs = DEFAULT_JITTER_MAX_MS,
  maxConsecutiveRateLimits = MAX_CONSECUTIVE_RATE_LIMITS,
  signal = null,
  fetchImpl = undefined,
  fetchOutcomeFn = null,
  logger = console
} = {}) {
  const startedAt = Date.now();
  const safeMaxTerms = Math.max(1, Math.min(2000, Number(maxTerms) || 500));
  const safeConc = Math.max(1, Math.min(4, Number(concurrency) || DEFAULT_CONCURRENCY));
  const rateLimitThreshold = Math.max(1, Number(maxConsecutiveRateLimits) || MAX_CONSECUTIVE_RATE_LIMITS);
  const resolver = typeof fetchOutcomeFn === 'function' ? fetchOutcomeFn : fetchPinterestInterestTaxonomyOutcome;

  const { scopes, skippedManual } = await resolveHarvestScopes(sql, { mode, workspaceId, folderId, keywordId });
  const summary = {
    mode: String(mode || 'scheduled_due').trim().toLowerCase(),
    scopes_total: scopes.length,
    scopes_processed: 0,
    skipped_manual_scopes: skippedManual,
    candidates_seen: 0,
    fresh_skipped: 0,
    processed: 0,
    mapped: 0,
    unmapped: 0,
    transient_errors: 0,
    keywords_synced: 0,
    expansions_synced: 0,
    rate_limited: false,
    aborted: false,
    duration_ms: 0
  };

  if (scopes.length === 0) {
    summary.duration_ms = Date.now() - startedAt;
    return summary;
  }

  let remainingBudget = safeMaxTerms;
  let consecutiveRateLimits = 0;
  let stopEarly = false;

  for (const scope of scopes) {
    if (stopEarly || remainingBudget <= 0 || signal?.aborted) break;

    const collected = await collectPriorityTermsForScope(sql, scope, {
      forceRefresh,
      limit: remainingBudget
    });
    summary.candidates_seen += collected.totalCandidates;
    summary.fresh_skipped += collected.freshSkipped;
    summary.scopes_processed += 1;

    const scopeStats = { processed: 0, mapped: 0, unmapped: 0, transient_errors: 0, rate_limited: false };
    let cursor = 0;

    const workerLoop = async () => {
      while (!stopEarly && !signal?.aborted) {
        const idx = cursor++;
        if (idx >= collected.due.length || remainingBudget <= 0) break;
        remainingBudget -= 1;
        const item = collected.due[idx];

        const delayMs = randomJitterMs(jitterMinMs, jitterMaxMs);
        if (delayMs > 0 && idx > 0) {
          try {
            await sleepAbortable(delayMs, signal);
          } catch (_) {
            summary.aborted = true;
            stopEarly = true;
            break;
          }
        }
        if (stopEarly || signal?.aborted) break;

        let outcome;
        try {
          outcome = await resolver(item.term, {
            sql: null,
            force: true,
            skipCacheWrite: true,
            persistExpansions: false,
            signal,
            fetchImpl
          });
        } catch (err) {
          if (isPgProgrammingError(err)) throw err;
          outcome = {
            outcome: 'transient_error',
            found: false,
            transient_error: true,
            http_status: err?.status || null,
            reason: redactSecrets(err?.message || 'fetch_error')
          };
        }

        summary.processed += 1;
        scopeStats.processed += 1;

        const isRateLimited = Boolean(
          outcome?.transient_error &&
          (outcome.http_status === 429 || outcome.http_status === 403 || outcome.status === 429 || outcome.status === 403)
        );

        if (outcome?.transient_error || outcome?.outcome === 'transient_error') {
          summary.transient_errors += 1;
          scopeStats.transient_errors += 1;
          if (isRateLimited) {
            consecutiveRateLimits += 1;
            if (consecutiveRateLimits >= rateLimitThreshold) {
              summary.rate_limited = true;
              scopeStats.rate_limited = true;
              stopEarly = true;
              logger?.warn?.(`[taxonomy-harvester] Rate-limit guard tripped after ${consecutiveRateLimits} consecutive 429/403 responses — stopping early without cache poisoning.`);
              break;
            }
            const backoffMs = Math.min(4000, consecutiveRateLimits * 850);
            try { await sleepAbortable(backoffMs, signal); } catch (_) { summary.aborted = true; stopEarly = true; break; }
          }
          continue;
        }

        consecutiveRateLimits = 0;
        await writeInterestTaxonomyCache(sql, item.slug, outcome);

        if (outcome?.outcome === 'mapped' && outcome.data) {
          summary.mapped += 1;
          scopeStats.mapped += 1;
          const synced = await syncMappedTaxonomyToDomainTables(sql, {
            slug: item.slug,
            term: item.term,
            mappedData: outcome.data,
            workspaceId: scope.workspaceId
          });
          summary.keywords_synced += synced.keywordsUpdated;
          summary.expansions_synced += synced.expansionsUpdated;
        } else {
          summary.unmapped += 1;
          scopeStats.unmapped += 1;
        }
      }
    };

    const workers = Array.from({ length: Math.min(safeConc, Math.max(1, collected.due.length)) }, () => workerLoop());
    await Promise.all(workers);

    if (scope.kind === 'campaign' && scope.folderId && !summary.aborted) {
      await stampFolderTaxonomySyncMetadata(sql, {
        workspaceId: scope.workspaceId,
        folderId: scope.folderId,
        summary: scopeStats
      }).catch((err) => {
        if (isPgProgrammingError(err)) throw err;
        logger?.warn?.(`[taxonomy-harvester] folder metadata stamp failed (${scope.folderId}):`, redactSecrets(err?.message || String(err)));
      });
    }
  }

  if (signal?.aborted) summary.aborted = true;
  summary.duration_ms = Date.now() - startedAt;
  return summary;
}

/**
 * Shared HTTP route orchestration for `POST /api/keywords/:keywordId/taxonomy/sync`
 * and `POST /api/folders/:id/taxonomy/sync`:
 * - `'fleet'` mode dispatches `taxonomy-harvester.yml` with Zero VPS Pinterest Egress (`202` or `503 FLEET_DISPATCH_UNCONFIGURED`).
 * - `'direct'` mode checks the circuit breaker (`429`) and executes bounded Zero-Cookie `harvestTaxonomyForScope` (`200`).
 */
export async function dispatchOrRunTaxonomySync(sql, {
  mode = 'campaign_sync',
  workspaceId = 1,
  folderId = null,
  keywordId = null,
  body = {},
  env = null,
  directMaxTermsCap = 60
} = {}) {
  if (body !== null && body !== undefined && (typeof body !== 'object' || Array.isArray(body))) {
    throw createHttpError(400, 'Request body must be a JSON object.', { code: 'BAD_REQUEST' });
  }
  const b = body || {};
  let requestedMode = null;
  if (b.execution_mode !== undefined && b.execution_mode !== null && b.execution_mode !== '') {
    if (typeof b.execution_mode !== 'string') {
      throw createHttpError(400, 'execution_mode must be a string.', { code: 'BAD_REQUEST' });
    }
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
    if (!Number.isInteger(n) || n < 1 || n > 2000) {
      throw createHttpError(400, 'max_terms must be an integer between 1 and 2000.', { code: 'BAD_REQUEST' });
    }
    parsedMax = n;
  }

  const wsSettings = await getWorkspaceSettings(sql, workspaceId);
  const wsMode = typeof wsSettings?.execution_mode === 'string' ? wsSettings.execution_mode.trim().toLowerCase() : 'fleet';
  const effectiveMode = requestedMode || (wsMode === 'direct' ? 'direct' : 'fleet');

  if (effectiveMode === 'fleet') {
    const fleetMaxTerms = parsedMax || 500;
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
          payload: {
            success: false,
            error: 'FLEET_DISPATCH_UNCONFIGURED',
            message: 'GitHub Fleet dispatch requires GITHUB_PAT or GITHUB_TOKEN to be configured on the server.'
          }
        };
      }
      return {
        status: dispatch.status || 502,
        payload: {
          success: false,
          error: dispatch.code || 'DISPATCH_FAILED',
          message: redactSecrets(dispatch.error || 'Failed to dispatch taxonomy-harvester.yml.')
        }
      };
    }
    return {
      status: 202,
      payload: {
        success: true,
        queued: true,
        execution_mode: 'fleet',
        workflow: 'taxonomy-harvester.yml',
        mode,
        workspace_id: workspaceId,
        ...(folderId ? { folder_id: folderId } : {}),
        ...(keywordId ? { keyword_id: keywordId } : {}),
        force_refresh: forceRefresh,
        max_terms: fleetMaxTerms
      }
    };
  }

  const cb = await checkPinterestCircuitBreaker(env, 'www');
  if (cb?.active) return { status: 429, circuitBreaker: cb };

  const boundedMax = Math.min(directMaxTermsCap, parsedMax || directMaxTermsCap);
  const summary = await harvestTaxonomyForScope(sql, {
    mode,
    workspaceId,
    folderId,
    keywordId,
    forceRefresh,
    maxTerms: boundedMax
  });
  return {
    status: 200,
    payload: {
      success: true,
      execution_mode: 'direct',
      mode,
      workspace_id: workspaceId,
      ...(folderId ? { folder_id: folderId } : {}),
      ...(keywordId ? { keyword_id: keywordId } : {}),
      summary
    }
  };
}
