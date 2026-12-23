/**
 * scripts/lib/domain-enrich-runners.mjs
 *
 * Extracted WHOIS, ads.txt, and rollup execution runners for `scripts/domain-enrich.mjs`
 * (`< 200 LOC`, 0 SCCs).
 */

import { runWhoisEnrichBatchLoop } from '../../src/modules/domains/whois-age-service.mjs';
import {
  fetchAndCacheDomainAdNetwork,
  AD_NETWORK_DISPLAY_CONFIG
} from '../../src/modules/domains/ad-network-service.mjs';
import { upsertDomainFactsAdsBatchSql } from '../../src/modules/domains/domain-facts-batch-upsert.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { normalizeExternalDomain } from '../../src/domain/pin-intelligence-domain.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { SsrfBlockedError } from '../../src/lib/net-guard.mjs';
import {
  sqlFrag,
  execComposedSql
} from '../../src/lib/sql-fragments.mjs';
import {
  buildWorkspaceExternalDomainsCteSql,
  buildAdsDueWhereFrag
} from '../../src/modules/domains/enrichment-scope-sql.mjs';
import { refreshDomainIntelligenceRollup } from '../../src/modules/domains/rollup-leaderboard-service.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { renderProgressBar } from './fleet-runner.mjs';
import { redactDomain, redactText } from '../../src/lib/ci-redaction.mjs';
import { checkPinBackedRollupDue } from './domain-enrich-manifest.mjs';

export { checkPinBackedRollupDue };

const STAGE5_TRANSPORT_OUTAGE_MIN_ZERO_DOMAINS = 5;

function isExcludedStage5OutageError(err) {
  if (!err) return true;
  if (err instanceof SsrfBlockedError || err?.code === 'SSRF_BLOCKED' || err?.name === 'SsrfBlockedError') return true;
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (code === 'ENETUNREACH' || code === 'ENOTFOUND' || code === 'EAI_NONAME' || code === 'ENODATA') return true;
  if (err.name === 'AbortError' && code !== 'ETIMEDOUT') return true;
  return false;
}

function assertStage5NoTransportOutage(tag, { zeroResponseDomains, shardTotalResponses, aborted, softWallClockHit }) {
  if (aborted || softWallClockHit) return;
  if (zeroResponseDomains >= STAGE5_TRANSPORT_OUTAGE_MIN_ZERO_DOMAINS && shardTotalResponses === 0) {
    throw new Error(
      `[${tag}] Stage 5 transport outage detected: ${zeroResponseDomains} domains failed with zero responses and 0 shard responses.`
    );
  }
}

/**
 * Mode `whois`: Multi-tier RDAP / Port-43 WHOIS / CT Log domain age verification
 */
export async function runDomainWhoisEnrich(sql, {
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
  signal = null,
  sleepFn = sleep,
  skipStats = undefined,
  enrichBatchFn = null,
  getStatsFn = null,
  fetchAgeFn = null
} = {}) {
  const safeWorkerTotal = Math.max(1, Math.floor(Number(workerTotal) || 1));
  const maxWhoisConcurrency = safeWorkerTotal >= 16 ? 3 : Math.max(1, Math.min(5, Math.floor(60 / safeWorkerTotal)));
  const effectiveConcurrency = Math.max(1, Math.min(maxWhoisConcurrency, Math.floor(Number(concurrency) || maxWhoisConcurrency)));
  console.log(
    `[*] [DomainWhois] ws=${workspaceId ?? 'all'} folder=${folderId ?? 'all'} shard=${workerIndex + 1}/${safeWorkerTotal} ` +
    `batch=${batchSize} conc=${effectiveConcurrency} force=${forceRefresh} manifest=${Array.isArray(candidateDomains) ? candidateDomains.length : 'live'}`
  );

  const effSkipStats = skipStats !== undefined ? Boolean(skipStats) : (typeof getStatsFn !== 'function');
  const startTime = Date.now();
  const loopRes = await runWhoisEnrichBatchLoop(sql, {
    workspaceId,
    folderId,
    forceRefresh,
    workerIndex,
    workerTotal: safeWorkerTotal,
    batchSize,
    concurrency: effectiveConcurrency,
    maxTotal,
    candidateDomains,
    deadlineMs,
    skipStats: effSkipStats,
    signal,
    sleepFn,
    ...(typeof enrichBatchFn === 'function' ? { enrichBatchFn } : {}),
    ...(typeof getStatsFn === 'function' ? { getStatsFn } : {}),
    ...(typeof fetchAgeFn === 'function' ? { fetchAgeFn } : {}),
    onProgress: ({ processed, resolved, failed, stats }) => {
      const elapsedSec = Math.max(1, (Date.now() - startTime) / 1000);
      const rate = (processed / elapsedSec).toFixed(1);
      const prefix = stats ? `${renderProgressBar(stats.checked_domains, stats.total_domains)} | ` : '';
      process.stdout.write(`\r${prefix}WHOIS +${processed} (ok=${resolved}, shielded=${failed}) | ${rate} dom/s`);
    }
  });

  const zeroResponseDomains = Number(loopRes.zeroResponseDomains || 0);
  const shardTotalResponses = Number(loopRes.shardTotalResponses || 0);
  assertStage5NoTransportOutage('DomainWhois', {
    zeroResponseDomains,
    shardTotalResponses,
    aborted: Boolean(signal?.aborted),
    softWallClockHit: Boolean(loopRes.softWallClockHit)
  });

  const totalElapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(
    `\n[✓] [DomainWhois] Done in ${totalElapsed}s: processed=${loopRes.processed}, ` +
    `resolved=${loopRes.resolved}, failed=${loopRes.failed}${loopRes.softWallClockHit ? ' [soft-wall-clock]' : ''}`
  );
  return {
    processed: loopRes.processed,
    resolved: loopRes.resolved,
    failed: loopRes.failed,
    zeroResponseDomains,
    shardTotalResponses,
    softWallClockHit: Boolean(loopRes.softWallClockHit)
  };
}

/**
 * Mode `ads` / `ads_txt`: IAB ads.txt & publisher monetization network classification.
 * Drains the entire shard iteratively using a `seenDomains` cursor guard until
 * `candidateRows.length === 0` (or `candidateRows.length < batchSize` / `maxTotal`),
 * guaranteeing `2,500+` due domains across 20 shards converge to `postProbeDue === 0` in 1 pass.
 */
export async function runDomainAdsEnrich(sql, {
  workspaceId = null,
  folderId = null,
  workerIndex = 0,
  workerTotal = 1,
  batchSize = 200,
  concurrency = 3,
  maxTotal = Infinity,
  forceRefresh = false,
  candidateDomains = null,
  deadlineMs = null,
  signal = null,
  fetchAdNetworkFn = fetchAndCacheDomainAdNetwork,
  sleepFn = sleep
} = {}) {
  const effBatch = Math.max(1, Math.min(500, Number(batchSize) || 200));
  const conc = Math.max(1, Math.min(10, Number(concurrency) || 3));
  const useBatchedPersist = fetchAdNetworkFn === fetchAndCacheDomainAdNetwork;
  const hasManifestList = Array.isArray(candidateDomains);
  console.log(
    `[*] [DomainAds] ws=${workspaceId ?? 'all'} folder=${folderId ?? 'all'} shard=${workerIndex + 1}/${workerTotal} ` +
    `batch=${effBatch} conc=${conc} force=${forceRefresh} manifest=${hasManifestList ? candidateDomains.length : 'live'}`
  );

  const scopeCte = hasManifestList ? null : buildWorkspaceExternalDomainsCteSql(workspaceId, { folderId });
  const adsWhere = hasManifestList ? null : buildAdsDueWhereFrag({ forceRefresh, workerIndex, workerTotal });

  let processedCount = 0;
  let batchCount = 0;
  let manifestCursor = 0;
  let zeroResponseDomains = 0;
  let shardTotalResponses = 0;
  let softWallClockHit = false;
  const detectedCounts = {
    raptive: 0, mediavine: 0, journey: 0, ezoic: 0,
    adsense: 0, affiliate_only: 0, protected: 0, failed: 0, other: 0, switches: 0
  };
  const seenDomains = new Set();
  const startTime = Date.now();

  while (!signal?.aborted && processedCount < maxTotal) {
    if (deadlineMs && Date.now() >= deadlineMs) {
      softWallClockHit = true;
      console.warn(`[!] [DomainAds] Soft wall-clock budget reached after ${processedCount} domains — exiting cleanly.`);
      break;
    }
    const remaining = Number.isFinite(maxTotal) ? Math.max(1, maxTotal - processedCount) : effBatch;
    const lim = Math.min(effBatch, remaining);
    let rawCount = 0;
    let domainList = [];
    const prevSeenSize = seenDomains.size;

    if (hasManifestList) {
      const slice = candidateDomains.slice(manifestCursor, manifestCursor + lim);
      manifestCursor += slice.length;
      rawCount = slice.length;
      if (rawCount === 0) break;
      domainList = [...new Set(slice.map((d) => normalizeExternalDomain(d)).filter(Boolean))];
    } else {
      const excludeArr = Array.from(seenDomains);
      const selectTail = sqlFrag`
        SELECT sed.domain
        FROM scoped_external_domains sed
        LEFT JOIN domain_facts df ON df.domain = sed.domain
        WHERE (
          ${excludeArr.length === 0} = TRUE
          OR NOT (sed.domain = ANY(${excludeArr}::text[]))
        )
        AND (${adsWhere})
        ORDER BY sed.visibility_score DESC, sed.total_saves DESC
        LIMIT ${lim};
      `;
      const candidateRows = await execComposedSql(sql, ['', ' ', ''], scopeCte, selectTail);
      rawCount = Array.isArray(candidateRows) ? candidateRows.length : 0;
      if (rawCount === 0) break;
      const batchDedup = new Set();
      for (const r of candidateRows) {
        const rawDom = String(r?.domain || '').trim().toLowerCase();
        if (rawDom) seenDomains.add(rawDom);
        const norm = normalizeExternalDomain(rawDom);
        if (norm) {
          seenDomains.add(norm);
          if (!batchDedup.has(norm)) {
            batchDedup.add(norm);
            domainList.push(norm);
          }
        }
      }
    }

    batchCount += 1;

    if (batchCount === 1) {
      console.log(`[*] [DomainAds] Batch #1 discovered ${domainList.length} candidate domains pending ads.txt enrichment.`);
    }

    const existingByDomain = new Map();
    if (useBatchedPersist && domainList.length > 0) {
      const existingRows = await sql`
        SELECT
          domain, COALESCE(ad_network, 'unchecked') AS current_ad_network, ad_network,
          ad_manager_domain, primary_pub_id, previous_ad_network, ad_switched_at AS switched_at,
          ad_switched_at, ad_network_history AS network_history, ad_network_history,
          ads_txt_status, raw_header_snippet, ads_fail_count, ads_retry_after,
          (ads_retry_after IS NOT NULL AND ads_retry_after > NOW()) AS ads_retry_in_future,
          ads_checked_at AS checked_at, ads_checked_at,
          updated_at, NOW() AS db_now,
          EXTRACT(EPOCH FROM (NOW() - COALESCE(ads_checked_at, CASE WHEN COALESCE(ad_network, 'unchecked') IN ('failed', 'protected') THEN updated_at ELSE NULL END)))::double precision AS ads_elapsed_secs
        FROM domain_facts
        WHERE domain = ANY(${domainList}::text[]);
      `;
      for (const row of (Array.isArray(existingRows) ? existingRows : [])) {
        if (row?.domain) existingByDomain.set(String(row.domain).toLowerCase(), row);
      }
    }

    const sem = new Semaphore(conc);
    const remainingBudget = Number.isFinite(maxTotal) ? Math.max(0, maxTotal - processedCount) : domainList.length;
    const toProcess = domainList.slice(0, remainingBudget);
    const batchResults = await Promise.all(
      toProcess.map((domain) => sem.run(async () => {
        if (signal?.aborted) return null;
        try {
          return await fetchAdNetworkFn(sql, domain, {
            forceRefresh,
            throwOnDbError: true,
            workspaceId,
            preverifiedEligible: true,
            ...(useBatchedPersist ? { deferPersist: true, existingRow: existingByDomain.get(domain) ?? null } : {})
          });
        } catch (err) {
          if (err?.isDbError || isFatalPgSqlError(err)) throw err;
          console.warn(
            `  [!] Ad network check failed for ${redactDomain(domain)}: ` +
            `${redactSecrets(redactText(err?.message || String(err), { domains: [domain] }))}`
          );
          const fallbackOut = { domain, current_ad_network: 'failed' };
          Object.defineProperty(fallbackOut, '_transport', {
            value: { gotResponse: false, zeroResponseTransportError: !isExcludedStage5OutageError(err) },
            enumerable: false
          });
          return fallbackOut;
        }
      }))
    );

    if (useBatchedPersist) {
      const toPersist = batchResults.filter((r) => r && r._persistRow && !r.cached).map((r) => r._persistRow);
      if (toPersist.length > 0) {
        await upsertDomainFactsAdsBatchSql(sql, toPersist, { forceRefresh });
      }
    }

    for (const r of batchResults) {
      if (!r) continue;
      processedCount += 1;
      const net = r.current_ad_network;
      if (r._transport?.zeroResponseTransportError === true) zeroResponseDomains += 1;
      if (
        r._transport?.gotResponse === true ||
        (!r._transport && !r.cached && net && net !== 'failed' && net !== 'unchecked')
      ) {
        shardTotalResponses += 1;
      }
      if (detectedCounts[net] !== undefined) detectedCounts[net] += 1;
      else detectedCounts.other += 1;
      if (r.previous_ad_network) detectedCounts.switches += 1;
      const conf = AD_NETWORK_DISPLAY_CONFIG[net] || AD_NETWORK_DISPLAY_CONFIG.failed;
      const switchNotice = r.previous_ad_network ? ` (Ex-${r.previous_ad_network})` : '';
      console.log(`  [${processedCount}] ${redactDomain(r.domain).padEnd(28)} -> ${conf.badge}${switchNotice}`);
    }

    if (rawCount < lim || (!hasManifestList && domainList.length === 0 && seenDomains.size === prevSeenSize) || signal?.aborted) {
      break;
    }
    if (typeof sleepFn === 'function') {
      await sleepFn(200);
    }
  }

  assertStage5NoTransportOutage('DomainAds', {
    zeroResponseDomains,
    shardTotalResponses,
    aborted: Boolean(signal?.aborted),
    softWallClockHit
  });

  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(
    `[✓] [DomainAds] Done in ${elapsedSec}s: processed=${processedCount}, batches=${batchCount}, ` +
    `switches=${detectedCounts.switches}${softWallClockHit ? ' [soft-wall-clock]' : ''}`
  );
  return { processed: processedCount, batches: batchCount, detectedCounts, zeroResponseDomains, shardTotalResponses, softWallClockHit };
}

/**
 * Mode `rollup`: Recompute domain_intelligence_rollup
 */
export async function runDomainRollupRefresh(sql, { workspaceId = null } = {}) {
  console.log(`[DomainRollup] Starting domain intelligence rollup refresh (workspaceId=${workspaceId ?? 'all'})...`);
  const startTime = Date.now();
  const res = await refreshDomainIntelligenceRollup(sql, { workspaceId });
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
  if (!res?.success) {
    throw new Error(`Domain intelligence rollup refresh failed in ${elapsed}s: ${res?.error || 'unknown error'}`);
  }
  if (res.skipped || res.skip_reason === 'lock_contention' || res.completed === false) {
    console.log(
      `[DomainRollup] Rollup refresh skipped due to lock contention in ${elapsed}s ` +
      `(completed=false, skip_reason=${res.skip_reason || 'lock_contention'}, workspaces_skipped=${res.workspaces_skipped ?? 1}).`
    );
    return res;
  }
  console.log(`[DomainRollup] Successfully refreshed domain intelligence rollup in ${elapsed}s.`);
  return res;
}
