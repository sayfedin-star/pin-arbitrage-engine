/**
 * src/modules/domains/whois-age-service.mjs
 *
 * Domain Age & WHOIS Registration Resolver (Authoritative RDAP, Socket WHOIS, Domainee, crt.sh)
 * and Batch Enrichment Pipeline.
 *
 * Thin public barrel & batch/stats orchestrator:
 *   pin-intelligence-domain.mjs -> whois-transport.mjs -> whois-resolver.mjs -> whois-age-service.mjs
 */

import { sleep } from '../../core/pinterest/index.mjs';
import { Semaphore } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactDomain, redactText } from '../../lib/ci-redaction.mjs';
import {
  normalizeExternalDomain,
  PINTEREST_INTERNAL_DOMAIN_SQL_REGEX
} from '../../domain/pin-intelligence-domain.mjs';
import { sqlFrag, execComposedSql } from '../../lib/sql-fragments.mjs';
import {
  buildWorkspaceExternalDomainsCteSql,
  buildWhoisDueWhereFrag,
  runDomainCandidateBatch,
  runNextUncheckedDomainBatch
} from './enrichment-scope-sql.mjs';
import { escapeSqlLike } from './whois-transport.mjs';
import { fetchAndCacheDomainAge } from './whois-resolver.mjs';
import {
  loadDomainFactsWhoisBatchSql,
  upsertDomainFactsWhoisBatchSql
} from './whois-batch-upsert.mjs';

export {
  escapeSqlLike,
  fetchAndCacheDomainAge
};

/**
 * Enriches a bounded batch of unchecked domains with safe jitter
 */
export async function enrichMissingDomainsBatch(
  sql,
  candidateDomains = [],
  maxBatch = 8,
  { forceRefresh = false, throwOnDbError = false, workspaceId = null, delayFn = sleep, fetchAgeFn = fetchAndCacheDomainAge } = {}
) {
  return runDomainCandidateBatch(sql, candidateDomains, {
    maxBatch,
    defaultMaxBatch: 8,
    jitterRangeMs: [350, 750],
    delayFn,
    enrichOne: (db, dom) => fetchAgeFn(db, dom, { forceRefresh, throwOnDbError, workspaceId })
  });
}

/**
 * Database Enrichment Statistics (workspace-scoped when `workspaceId` is passed, else global):
 * Counts external domains belonging to the workspace (or all workspaces) joined to shared `domain_facts`.
 */
export async function getDatabaseEnrichmentStats(sql, { workspaceId = null, throwOnError = false } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  try {
    // [INVARIANT: FAST-ENRICHMENT-STATS-ROLLUP] Query workspace rollup + domain_facts first for fast O(1) stats
    const rollupStatsRows = wid !== null
      ? await sql`
          SELECT
            COUNT(*)::int AS total_domains,
            COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::int AS checked_domains,
            COUNT(*) FILTER (WHERE df.age_status = 'resolved' OR df.lookup_status = 'resolved' OR (COALESCE(df.age_status, '') <> 'failed' AND df.age_days IS NOT NULL))::int AS resolved_domains,
            COUNT(*) FILTER (WHERE df.age_status = 'failed' OR (COALESCE(df.age_status, '') <> 'resolved' AND df.lookup_status = 'failed'))::int AS failed_domains,
            (COUNT(*) - COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL))::int AS unchecked_domains,
            ROUND((COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::numeric / GREATEST(1, COUNT(*))) * 100, 1) AS percent_complete,
            (
              EXISTS (SELECT 1 FROM workspace_settings ws WHERE ws.workspace_id = ${wid} AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = FALSE)
              OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.is_paused = TRUE)
            ) AS has_watchlist_restriction
          FROM domain_intelligence_rollup r
          LEFT JOIN domain_facts df ON df.domain = r.domain
          WHERE r.workspace_id = ${wid}
            AND NOT (POSITION('pin' IN r.domain) > 0 AND r.domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX});
        `
      : await sql`
          WITH distinct_rollup AS (
            SELECT DISTINCT domain
            FROM domain_intelligence_rollup
            WHERE NOT (POSITION('pin' IN domain) > 0 AND domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
          )
          SELECT
            COUNT(*)::int AS total_domains,
            COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::int AS checked_domains,
            COUNT(*) FILTER (WHERE df.age_status = 'resolved' OR df.lookup_status = 'resolved' OR (COALESCE(df.age_status, '') <> 'failed' AND df.age_days IS NOT NULL))::int AS resolved_domains,
            COUNT(*) FILTER (WHERE df.age_status = 'failed' OR (COALESCE(df.age_status, '') <> 'resolved' AND df.lookup_status = 'failed'))::int AS failed_domains,
            (COUNT(*) - COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL))::int AS unchecked_domains,
            ROUND((COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::numeric / GREATEST(1, COUNT(*))) * 100, 1) AS percent_complete,
            (
              EXISTS (SELECT 1 FROM workspace_settings ws WHERE COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = FALSE)
              OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.is_paused = TRUE)
            ) AS has_watchlist_restriction
          FROM distinct_rollup dr
          LEFT JOIN domain_facts df ON df.domain = dr.domain;
        `;

    const rollupStats = rollupStatsRows?.[0];
    if (rollupStats && Number(rollupStats.total_domains) > 0 && rollupStats.has_watchlist_restriction !== true) {
      return {
        total_domains: Number(rollupStats.total_domains || 0),
        checked_domains: Number(rollupStats.checked_domains || 0),
        resolved_domains: Number(rollupStats.resolved_domains || 0),
        failed_domains: Number(rollupStats.failed_domains || 0),
        unchecked_domains: Number(rollupStats.unchecked_domains || 0),
        percent_complete: Number(rollupStats.percent_complete || 0)
      };
    }

    const scopeCte = buildWorkspaceExternalDomainsCteSql(wid);
    const selectTail = sqlFrag`
      SELECT
        COUNT(*)::int AS total_domains,
        COUNT(df.domain) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::int AS checked_domains,
        COUNT(df.domain) FILTER (WHERE df.age_status = 'resolved' OR df.lookup_status = 'resolved' OR (COALESCE(df.age_status, '') <> 'failed' AND df.age_days IS NOT NULL))::int AS resolved_domains,
        COUNT(df.domain) FILTER (WHERE df.age_status = 'failed' OR (COALESCE(df.age_status, '') <> 'resolved' AND df.lookup_status = 'failed'))::int AS failed_domains,
        (COUNT(*) - COUNT(df.domain) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL))::int AS unchecked_domains,
        ROUND((COUNT(df.domain) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::numeric / GREATEST(1, COUNT(*))) * 100, 1) AS percent_complete
      FROM scoped_external_domains sed
      LEFT JOIN domain_facts df ON df.domain = sed.domain;
    `;
    const [stats] = await execComposedSql(sql, ['', ' ', ''], scopeCte, selectTail);
    return {
      total_domains: Number(stats?.total_domains || 0),
      checked_domains: Number(stats?.checked_domains || 0),
      resolved_domains: Number(stats?.resolved_domains || 0),
      failed_domains: Number(stats?.failed_domains || 0),
      unchecked_domains: Number(stats?.unchecked_domains || 0),
      percent_complete: Number(stats?.percent_complete || 0)
    };
  } catch (err) {
    if (throwOnError || isFatalPgSqlError(err)) throw err;
    return {
      total_domains: 0,
      checked_domains: 0,
      resolved_domains: 0,
      failed_domains: 0,
      unchecked_domains: 0,
      percent_complete: 0,
      error: redactSecrets(err?.message || 'Failed to load enrichment stats')
    };
  }
}

async function runBatchedWhoisDomainList(sql, domainList, {
  workspaceId = null,
  forceRefresh = false,
  concurrency = 4,
  signal = null,
  fetchAgeFn = fetchAndCacheDomainAge,
  onExternalError = null
} = {}) {
  const cleanList = [...new Set((Array.isArray(domainList) ? domainList : []).map((d) => normalizeExternalDomain(d)).filter(Boolean))];
  if (cleanList.length === 0) return [];
  const useBatchedDb = fetchAgeFn === fetchAndCacheDomainAge;
  const existingByDomain = useBatchedDb ? await loadDomainFactsWhoisBatchSql(sql, cleanList) : new Map();
  const conc = Math.max(1, Math.min(5, Number(concurrency) || 4));
  const sem = new Semaphore(conc);
  const outcomes = await Promise.all(cleanList.map((dom) => sem.run(async () => {
    if (signal?.aborted) return null;
    try {
      return await fetchAgeFn(sql, dom, {
        forceRefresh,
        throwOnDbError: true,
        workspaceId,
        preverifiedEligible: true,
        ...(useBatchedDb ? { deferPersist: true, existingRow: existingByDomain.get(dom) ?? null } : {})
      });
    } catch (err) {
      if (err?.isDbError || isFatalPgSqlError(err)) throw err;
      if (typeof onExternalError === 'function') return onExternalError(dom, err);
      console.warn(`[whois-age-service] External lookup error for ${redactDomain(dom)}:`, redactSecrets(redactText(err?.message || String(err), { domains: [dom] })));
      return { domain: dom, lookup_status: 'failed', age_years: null };
    }
  })));
  const validOutcomes = outcomes.filter(Boolean);
  if (useBatchedDb) {
    const toPersist = validOutcomes.filter((r) => r && r._persistRow && !r.cached).map((r) => r._persistRow);
    if (toPersist.length > 0) {
      await upsertDomainFactsWhoisBatchSql(sql, toPersist, { forceRefresh });
    }
  }
  return validOutcomes;
}

/**
 * Enriches the next priority batch of unchecked domains (workspace-scoped when `workspaceId` is passed):
 * Selects domains ordered by visibility_score DESC and total_saves DESC,
 * resolves them using the multi-tier engine and persists via batched `domain_facts` SELECT/UPSERT.
 */
async function enrichNextUncheckedBatch(sql, {
  workspaceId = null,
  folderId = null,
  batchSize = 25,
  concurrency = 4,
  forceRefresh = false,
  workerIndex = 0,
  workerTotal = 1,
  excludeDomains = [],
  skipStats = false,
  signal = null,
  fetchAgeFn = fetchAndCacheDomainAge
} = {}) {
  const stalenessWhereFrag = buildWhoisDueWhereFrag({ forceRefresh, workerIndex, workerTotal });
  return runNextUncheckedDomainBatch(sql, {
    workspaceId,
    folderId,
    batchSize,
    defaultBatchSize: 25,
    concurrency,
    defaultConcurrency: 4,
    maxConcurrency: 5,
    excludeDomains,
    skipStats,
    stalenessWhereFrag,
    enrichOne: (db, dom) => fetchAgeFn(db, dom, { forceRefresh, throwOnDbError: true, workspaceId }),
    processDomainList: (db, list, { concurrency: conc, onExternalError }) => runBatchedWhoisDomainList(db, list, {
      workspaceId, forceRefresh, concurrency: conc, signal, fetchAgeFn, onExternalError
    }),
    getStats: getDatabaseEnrichmentStats,
    onExternalError: (dom, err) => {
      console.warn(`[whois-age-service] External lookup error for ${redactDomain(dom)}:`, redactSecrets(redactText(err?.message || String(err), { domains: [dom] })));
      return { domain: dom, lookup_status: 'failed', age_years: null };
    },
    logTag: 'whois-age-service',
    formatExtra: (results) => ({
      resolved: results.filter((r) => r.lookup_status === 'resolved').length,
      failed: results.filter((r) => r.lookup_status === 'failed').length
    })
  });
}

async function hasWhoisDueDomains(sql, {
  workspaceId = null,
  folderId = null,
  forceRefresh = false,
  workerIndex = 0,
  workerTotal = 1
} = {}) {
  const scopeCte = buildWorkspaceExternalDomainsCteSql(workspaceId, { folderId });
  const dueWhere = buildWhoisDueWhereFrag({ forceRefresh, workerIndex, workerTotal });
  const existsTail = sqlFrag`
    SELECT EXISTS (
      SELECT 1
      FROM scoped_external_domains sed
      LEFT JOIN domain_facts df ON df.domain = sed.domain
      WHERE ${dueWhere}
    ) AS has_due;
  `;
  const [row] = await execComposedSql(sql, ['', ' ', ''], scopeCte, existsTail);
  return Boolean(row?.has_due);
}

/**
 * Fail-closed WHOIS batch loop used by `scripts/domain-enrich.mjs`:
 * - Propagates DB errors fail-closed (never treats DB error stats as `0` unchecked domains)
 * - Gates early exit on actual WHOIS due rows (`buildWhoisDueWhereFrag`) so 24h+ `'failed'` retries execute
 * - Accumulates `enriched` / `resolved` / `failed` counters BEFORE checking loop termination
 *   so final and single-batch runs (`<= batchSize` domains) report exact totals.
 */
export async function runWhoisEnrichBatchLoop(sql, {
  workspaceId = null,
  folderId = null,
  forceRefresh = false,
  workerIndex = 0,
  workerTotal = 1,
  batchSize = 25,
  concurrency = 4,
  maxTotal = Infinity,
  candidateDomains = null,
  deadlineMs = null,
  skipStats = false,
  signal = null,
  sleepFn = sleep,
  onStartStats = null,
  onProgress = null,
  getStatsFn = getDatabaseEnrichmentStats,
  enrichBatchFn = enrichNextUncheckedBatch,
  fetchAgeFn = fetchAndCacheDomainAge
} = {}) {
  let startStats = null;
  const hasManifestList = Array.isArray(candidateDomains);
  if (!skipStats) {
    startStats = await getStatsFn(sql, { workspaceId, throwOnError: true });
    if (startStats?.error) {
      throw new Error(startStats.error);
    }
    if (typeof onStartStats === 'function') onStartStats(startStats);

    if (!hasManifestList && !forceRefresh && Number(startStats?.unchecked_domains || 0) === 0 && !folderId) {
      const hasDue = typeof sql === 'function'
        ? await hasWhoisDueDomains(sql, { workspaceId, folderId, forceRefresh, workerIndex, workerTotal })
        : Number(startStats?.failed_domains || 0) > 0;
      if (!hasDue) {
        return { processed: 0, resolved: 0, failed: 0, softWallClockHit: false, startStats, finalStats: startStats };
      }
    }
  }

  let totalProcessed = 0;
  let totalResolved = 0;
  let totalFailed = 0;
  let softWallClockHit = false;
  let lastStats = startStats;
  const seenDomains = new Set();
  const effBatch = Math.max(1, Math.min(50, Math.trunc(Number(batchSize) || 25)));

  if (hasManifestList) {
    const queue = Number.isFinite(maxTotal) ? candidateDomains.slice(0, Math.max(0, Math.floor(maxTotal))) : candidateDomains;
    for (let i = 0; i < queue.length && !signal?.aborted; i += effBatch) {
      if (deadlineMs && Date.now() >= deadlineMs) { softWallClockHit = true; break; }
      const outcomes = await runBatchedWhoisDomainList(sql, queue.slice(i, i + effBatch), {
        workspaceId, forceRefresh, concurrency, signal, fetchAgeFn
      });
      totalProcessed += outcomes.length;
      totalResolved += outcomes.filter((r) => r.lookup_status === 'resolved').length;
      totalFailed += outcomes.filter((r) => r.lookup_status === 'failed').length;
      if (typeof onProgress === 'function') {
        onProgress({ processed: totalProcessed, resolved: totalResolved, failed: totalFailed, stats: lastStats });
      }
      if (i + effBatch < queue.length && !signal?.aborted && typeof sleepFn === 'function') {
        await sleepFn(200);
      }
    }
  } else {
    while (!signal?.aborted && totalProcessed < maxTotal) {
      if (deadlineMs && Date.now() >= deadlineMs) { softWallClockHit = true; break; }
      const remaining = Number.isFinite(maxTotal) ? Math.max(1, maxTotal - totalProcessed) : effBatch;
      const effectiveBatchSize = Math.min(effBatch, remaining);
      const batchRes = await enrichBatchFn(sql, {
        workspaceId,
        folderId,
        forceRefresh,
        workerIndex,
        workerTotal,
        batchSize: effectiveBatchSize,
        concurrency,
        excludeDomains: Array.from(seenDomains),
        skipStats,
        signal,
        fetchAgeFn
      });
      const rawCandidateCount = Number(
        batchRes?.raw_candidate_count !== undefined
          ? batchRes.raw_candidate_count
          : (batchRes?.batch_size || 0)
      );
      if (!batchRes || rawCandidateCount === 0) break;

      const prevSeenSize = seenDomains.size;
      for (const rawDom of (Array.isArray(batchRes.raw_candidates) ? batchRes.raw_candidates : [])) {
        const cleanRaw = String(rawDom || '').trim().toLowerCase();
        if (cleanRaw) seenDomains.add(cleanRaw);
      }
      for (const r of (Array.isArray(batchRes.results) ? batchRes.results : [])) {
        if (r?.domain) seenDomains.add(String(r.domain).trim().toLowerCase());
      }
      totalProcessed += Number(batchRes.enriched || 0);
      totalResolved += Number(batchRes.resolved || 0);
      totalFailed += Number(batchRes.failed || 0);

      let currentStats = batchRes.stats || null;
      if (!skipStats && !currentStats) {
        currentStats = await getStatsFn(sql, { workspaceId, throwOnError: true });
      }
      if (currentStats?.error) throw new Error(currentStats.error);
      lastStats = currentStats;

      if (typeof onProgress === 'function') {
        onProgress({ processed: totalProcessed, resolved: totalResolved, failed: totalFailed, stats: currentStats });
      }
      if (
        rawCandidateCount < effectiveBatchSize
        || (Number(batchRes.enriched || 0) === 0 && seenDomains.size === prevSeenSize)
        || signal?.aborted
      ) {
        break;
      }
      if (typeof sleepFn === 'function') await sleepFn(400);
    }
  }

  let finalStats = lastStats;
  if (!skipStats) {
    finalStats = await getStatsFn(sql, { workspaceId, throwOnError: true });
    if (finalStats?.error) throw new Error(finalStats.error);
  }

  return {
    processed: totalProcessed,
    resolved: totalResolved,
    failed: totalFailed,
    softWallClockHit,
    startStats,
    finalStats: finalStats || lastStats
  };
}
