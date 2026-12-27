/**
 * src/modules/domains/enrichment-batch-runner.mjs
 *
 * Layer L3 shared batch enrichment runners extracted from `enrichment-scope-sql.mjs` (`< 150 LOC`, 0 SCCs):
 * - `runDomainCandidateBatch`: bounded candidate-list runner with deduplication & jitter pacing
 * - `runNextUncheckedDomainBatchCore`: workspace-or-global priority unchecked domain batch runner
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { sleep, randomJitterMs } from '../../core/pinterest/index.mjs';
import { Semaphore } from '../../utils.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactDomain, redactText } from '../../lib/ci-redaction.mjs';
import { sqlFrag, execComposedSql } from '../../lib/sql-fragments.mjs';
import { queryEligibleDomainFactsBatch } from './enrichment-due-sql.mjs';

const batchEligibilityStore = new AsyncLocalStorage();

/**
 * Returns true strictly when `cleanDomain` was pre-verified for the exact same `workspaceId`
 * in the active `runDomainCandidateBatch` / `runNextUncheckedDomainBatchCore` async call tree.
 */
export function isBatchPreverifiedEligible(cleanDomain, workspaceId = null) {
  const ctx = batchEligibilityStore.getStore();
  if (!ctx || !(ctx.eligibleSet instanceof Set) || ctx.eligibleSet.size === 0) return false;
  const reqWid = parseStrictPositiveInt(workspaceId);
  if (ctx.workspaceId !== reqWid) return false;
  const norm = normalizeExternalDomain(cleanDomain);
  return Boolean(norm && ctx.eligibleSet.has(norm));
}

/**
 * Shared bounded candidate-list domain enrichment runner (`enrichMissingAdNetworksBatch`,
 * `enrichMissingDomainsBatch`) with strict external-domain deduplication and jitter pacing.
 */
export async function runDomainCandidateBatch(
  sql,
  candidateDomains = [],
  { maxBatch, defaultMaxBatch = 10, jitterRangeMs = [250, 600], workspaceId, enrichOne, delayFn = sleep } = {}
) {
  if (!Array.isArray(candidateDomains)) return { enriched: 0, results: [] };
  const safeMax = Math.max(1, Math.min(Number(maxBatch) || defaultMaxBatch, 50));
  const safeCandidates = candidateDomains.slice(0, 100);
  const unique = [...new Set(safeCandidates.map((d) => normalizeExternalDomain(d)).filter(Boolean))].slice(0, safeMax);
  if (unique.length === 0) return { enriched: 0, results: [] };

  const [minJitter, maxJitter] = jitterRangeMs;
  const runLoop = async () => {
    const results = [];
    for (let i = 0; i < unique.length; i++) {
      const res = await enrichOne(sql, unique[i]);
      if (res) results.push(res);
      if (i < unique.length - 1 && !res?.cached) {
        await delayFn(randomJitterMs(minJitter, maxJitter));
      }
    }
    return { enriched: results.length, results };
  };
  if (workspaceId !== undefined && unique.length > 1) {
    const wid = parseStrictPositiveInt(workspaceId);
    const eligibleSet = await queryEligibleDomainFactsBatch(sql, unique, { workspaceId: wid });
    return batchEligibilityStore.run({ workspaceId: wid, eligibleSet }, runLoop);
  }
  return runLoop();
}

/**
 * Shared workspace-or-global priority unchecked domain batch runner core with fail-closed DB error
 * propagation (`if (err?.isDbError) throw err`) and `getStats(sql, { workspaceId: wid, throwOnError: true })`.
 */
export async function runNextUncheckedDomainBatchCore(sql, scopeCte, {
  workspaceId = null,
  batchSize,
  defaultBatchSize = 15,
  concurrency,
  defaultConcurrency = 2,
  maxConcurrency = 4,
  excludeDomains = [],
  stalenessWhereFrag,
  enrichOne,
  processDomainList = null,
  getStats,
  skipStats = false,
  onExternalError,
  logTag = 'domain-enrichment',
  formatExtra = null
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const lim = Math.max(1, Math.min(Number(batchSize) || defaultBatchSize, 50));
  const conc = Math.max(1, Math.min(Number(concurrency) || defaultConcurrency, maxConcurrency));
  const normalizedExcludes = Array.isArray(excludeDomains)
    ? [...new Set(excludeDomains.flatMap((d) => {
        const raw = String(d || '').trim().toLowerCase();
        const norm = normalizeExternalDomain(raw);
        return [raw, norm].filter(Boolean);
      }))]
    : [];

  const selectTail = sqlFrag`
    SELECT sed.domain
    FROM scoped_external_domains sed
    LEFT JOIN domain_facts df ON df.domain = sed.domain
    WHERE (
      ${normalizedExcludes.length === 0} = TRUE
      OR NOT (sed.domain = ANY(${normalizedExcludes}::text[]))
    )
    AND (${stalenessWhereFrag})
    ORDER BY sed.visibility_score DESC, sed.total_saves DESC
    LIMIT ${lim};
  `;
  const candidateRows = await execComposedSql(sql, ['', ' ', ''], scopeCte, selectTail);
  const rawCandidateCount = Array.isArray(candidateRows) ? candidateRows.length : 0;
  const rawCandidates = (Array.isArray(candidateRows) ? candidateRows : [])
    .map((r) => String(r?.domain || '').trim().toLowerCase())
    .filter(Boolean);
  const domainList = [...new Set(rawCandidates.map((d) => normalizeExternalDomain(d)).filter(Boolean))];

  if (domainList.length === 0) {
    const stats = (!skipStats && typeof getStats === 'function')
      ? await getStats(sql, { workspaceId: wid, throwOnError: true })
      : null;
    const extra = typeof formatExtra === 'function' ? formatExtra([]) : {};
    return {
      batch_size: 0,
      raw_candidate_count: rawCandidateCount,
      raw_candidates: rawCandidates,
      enriched: 0,
      ...extra,
      results: [],
      stats,
      is_complete: (stats ? stats.unchecked_domains === 0 : true) || rawCandidateCount < lim
    };
  }

  const eligibleSet = domainList.length > 1
    ? await queryEligibleDomainFactsBatch(sql, domainList, { workspaceId: wid })
    : new Set();
  const results = [];
  const sem = new Semaphore(conc);
  await batchEligibilityStore.run({ workspaceId: wid, eligibleSet }, async () => {
    if (typeof processDomainList === 'function') {
      const outcomes = await processDomainList(sql, domainList, { concurrency: conc, onExternalError });
      results.push(...(Array.isArray(outcomes) ? outcomes.filter(Boolean) : []));
      return;
    }
    const outcomes = await Promise.all(domainList.map((dom) => sem.run(async () => {
      try {
        return await enrichOne(sql, dom);
      } catch (err) {
        if (err?.isDbError || isFatalPgSqlError(err)) {
          console.error(`[${logTag}] Fatal DB error during batch enrichment of ${redactDomain(dom)}:`, redactSecrets(redactText(err?.message || String(err), { domains: [dom] })));
          throw err;
        }
        return onExternalError(dom, err);
      }
    })));
    results.push(...outcomes.filter(Boolean));
  });

  const stats = (!skipStats && typeof getStats === 'function')
    ? await getStats(sql, { workspaceId: wid, throwOnError: true })
    : null;
  const extra = typeof formatExtra === 'function' ? formatExtra(results) : {};
  return {
    batch_size: domainList.length,
    raw_candidate_count: rawCandidateCount,
    raw_candidates: rawCandidates,
    enriched: results.length,
    ...extra,
    results,
    stats,
    is_complete: (stats ? stats.unchecked_domains === 0 : false) || rawCandidateCount < lim
  };
}
