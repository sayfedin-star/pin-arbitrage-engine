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
import {
  normalizeExternalDomain,
  canonicalExternalDomainSqlExpr,
  eligibleExternalDomainWhereSql
} from '../../src/domain/pin-intelligence-domain.mjs';
import { parseStrictPositiveInt } from '../../src/lib/validators.mjs';
import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../src/lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../src/lib/live-pin-sql.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { buildCampaignPinMembershipUnionSql } from '../../src/modules/workspaces/campaign-scope-sql.mjs';
import {
  creatorNotPersonalStatusSql,
  creatorNotRemoved404StatusSql
} from '../../src/modules/workspaces/entity-status-sql.mjs';
import {
  sqlFrag,
  fragSqlAdapter,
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

const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);
const WCTP_K2_CREATOR_FRAG = sqlFrag`(${creatorNotPersonalStatusSql(fragSqlAdapter, 'cp')} AND ${creatorNotRemoved404StatusSql(fragSqlAdapter, 'cp')})`;
const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);
const UMP_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ump.clean_domain')]);
const ELIGIBLE_ED_DOMAIN_FRAG = sqlFrag([eligibleExternalDomainWhereSql('ed.domain')]);

/**
 * Checks whether any active discovery-pin external domain (`has_pin = TRUE`, strictly
 * excluding pin-less `folder_pinned_domains` and `workspace_watchlist(entity_type='domain')`)
 * is missing or older than 60 minutes in `domain_intelligence_rollup`, matching `probeDomainsDue`.
 */
export async function checkPinBackedRollupDue(sql, { workspaceId = null, folderId = null } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const fid = parseStrictPositiveInt(folderId);
  let surfacePinsFrag;
  if (fid !== null && wid !== null) {
    const k1Union = buildCampaignPinMembershipUnionSql(fragSqlAdapter, {
      fid, wid, surface: 'all', includeRelated: true
    });
    surfacePinsFrag = sqlFrag`
      SELECT ${wid}::int AS workspace_id, cpm.pin_id
      FROM (${k1Union}) cpm
      UNION ALL
      SELECT ww.workspace_id, ww.entity_key AS pin_id
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.workspace_id = ${wid}
        AND ww.entity_type = 'pin'
        AND ww.is_paused = FALSE
        AND ww.added_from_folder_id = ${fid}
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      UNION ALL
      SELECT wctp.workspace_id, wctp.pin_id
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.workspace_id = ${wid}
        AND wctp.is_active = TRUE
        AND wctp.source_folder_id = ${fid}
        AND ${WCTP_K2_CREATOR_FRAG}
        AND ${WCTP_WATCHLIST_GUARD_FRAG}
    `;
  } else {
    const serpOwn = fid !== null
      ? sqlFrag`EXISTS (
          SELECT 1 FROM keyword_folder_items kfi
          WHERE kfi.workspace_id = ksp.workspace_id
            AND kfi.folder_id = ${fid}
            AND kfi.keyword_id = ksp.keyword_id
            AND kfi.is_active = TRUE
        )`
      : sqlFrag`(
          EXISTS (
            SELECT 1 FROM workspace_keywords wk
            WHERE wk.workspace_id = ksp.workspace_id
              AND wk.keyword_id = ksp.keyword_id
              AND wk.is_active = TRUE
          )
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            WHERE kfi.workspace_id = ksp.workspace_id
              AND kfi.keyword_id = ksp.keyword_id
              AND kfi.is_active = TRUE
          )
        )`;
    const wnpDismissedGuard = fid !== null
      ? sqlFrag` AND NOT EXISTS (SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp.workspace_id = wnp.workspace_id AND cdp.folder_id = ${fid} AND cdp.pin_id = wnp.pin_id)`
      : sqlFrag``;
    surfacePinsFrag = sqlFrag`
      SELECT ksp.workspace_id, ksp.pin_id
      FROM keyword_serp_positions ksp
      WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
        AND ${serpOwn}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ctp.workspace_id, ctp.pin_id
      FROM campaign_tracked_pins ctp
      WHERE (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
        AND ctp.is_active = TRUE
        AND (${fid}::int IS NULL OR ctp.folder_id = ${fid})
      UNION ALL
      SELECT wnp.workspace_id, wnp.pin_id
      FROM workspace_newborn_pins wnp
      WHERE (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
        AND wnp.stage <> 'discarded'
        AND (${fid}::int IS NULL OR wnp.folder_id = ${fid})${wnpDismissedGuard}
      UNION ALL
      SELECT ww.workspace_id, ww.entity_key AS pin_id
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE (${wid}::int IS NULL OR ww.workspace_id = ${wid})
        AND ww.entity_type = 'pin'
        AND ww.is_paused = FALSE
        AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid})
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      UNION ALL
      SELECT wctp.workspace_id, wctp.pin_id
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE (${wid}::int IS NULL OR wctp.workspace_id = ${wid})
        AND wctp.is_active = TRUE
        AND (${fid}::int IS NULL OR wctp.source_folder_id = ${fid})
        AND ${WCTP_K2_CREATOR_FRAG}
        AND ${WCTP_WATCHLIST_GUARD_FRAG}
    `;
  }
  const queryFrag = sqlFrag`
    WITH surface_pins AS MATERIALIZED (
      SELECT DISTINCT sp_raw.workspace_id, sp_raw.pin_id
      FROM (${surfacePinsFrag}) sp_raw
    ),
    ext_domains AS (
      SELECT
        sp.workspace_id,
        ${UMP_CANON_DOMAIN_FRAG} AS domain,
        TRUE AS has_pin
      FROM surface_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      WHERE ${LIVE_UMP_FRAG}
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> ''
      GROUP BY 1, 2
    )
    SELECT EXISTS (
      SELECT 1
      FROM ext_domains ed
      LEFT JOIN domain_intelligence_rollup dir
        ON dir.workspace_id = ed.workspace_id AND dir.domain = ed.domain
      WHERE ed.has_pin = TRUE
        AND ${ELIGIBLE_ED_DOMAIN_FRAG}
        AND (dir.domain IS NULL OR dir.refreshed_at < NOW() - INTERVAL '60 minutes')
    ) AS needs_rollup;
  `;
  const [row] = await execComposedSql(sql, ['', ''], queryFrag);
  return Boolean(row?.needs_rollup);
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
  signal = null,
  sleepFn = sleep,
  skipStats = undefined,
  enrichBatchFn = null,
  getStatsFn = null
} = {}) {
  console.log(
    `[*] [DomainWhois] ws=${workspaceId ?? 'all'} folder=${folderId ?? 'all'} shard=${workerIndex + 1}/${workerTotal} ` +
    `batch=${batchSize} conc=${concurrency} force=${forceRefresh}`
  );

  const effSkipStats = skipStats !== undefined ? Boolean(skipStats) : (typeof getStatsFn !== 'function');
  const startTime = Date.now();
  const loopRes = await runWhoisEnrichBatchLoop(sql, {
    workspaceId,
    folderId,
    forceRefresh,
    workerIndex,
    workerTotal,
    batchSize,
    concurrency,
    maxTotal,
    skipStats: effSkipStats,
    signal,
    sleepFn,
    ...(typeof enrichBatchFn === 'function' ? { enrichBatchFn } : {}),
    ...(typeof getStatsFn === 'function' ? { getStatsFn } : {}),
    onProgress: ({ processed, resolved, failed, stats }) => {
      const elapsedSec = Math.max(1, (Date.now() - startTime) / 1000);
      const rate = (processed / elapsedSec).toFixed(1);
      const prefix = stats ? `${renderProgressBar(stats.checked_domains, stats.total_domains)} | ` : '';
      process.stdout.write(`\r${prefix}WHOIS +${processed} (ok=${resolved}, shielded=${failed}) | ${rate} dom/s`);
    }
  });

  const totalElapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(
    `\n[✓] [DomainWhois] Done in ${totalElapsed}s: processed=${loopRes.processed}, ` +
    `resolved=${loopRes.resolved}, failed=${loopRes.failed}`
  );
  return { processed: loopRes.processed, resolved: loopRes.resolved, failed: loopRes.failed };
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
  signal = null,
  fetchAdNetworkFn = fetchAndCacheDomainAdNetwork,
  sleepFn = sleep
} = {}) {
  const effBatch = Math.max(1, Math.min(500, Number(batchSize) || 200));
  const conc = Math.max(1, Math.min(10, Number(concurrency) || 3));
  const useBatchedPersist = fetchAdNetworkFn === fetchAndCacheDomainAdNetwork;
  console.log(
    `[*] [DomainAds] ws=${workspaceId ?? 'all'} folder=${folderId ?? 'all'} shard=${workerIndex + 1}/${workerTotal} ` +
    `batch=${effBatch} conc=${conc} force=${forceRefresh}`
  );

  const scopeCte = buildWorkspaceExternalDomainsCteSql(workspaceId, { folderId });
  const adsWhere = buildAdsDueWhereFrag({ forceRefresh, workerIndex, workerTotal });

  let processedCount = 0;
  let batchCount = 0;
  const detectedCounts = {
    raptive: 0, mediavine: 0, journey: 0, ezoic: 0,
    adsense: 0, affiliate_only: 0, protected: 0, failed: 0, other: 0, switches: 0
  };
  const seenDomains = new Set();
  const startTime = Date.now();

  while (!signal?.aborted && processedCount < maxTotal) {
    const remaining = Number.isFinite(maxTotal) ? Math.max(1, maxTotal - processedCount) : effBatch;
    const lim = Math.min(effBatch, remaining);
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
    const rawCount = Array.isArray(candidateRows) ? candidateRows.length : 0;
    if (rawCount === 0) break;

    batchCount += 1;
    const prevSeenSize = seenDomains.size;
    const domainList = [];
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
          ads_txt_status, raw_header_snippet, ads_checked_at AS checked_at, ads_checked_at,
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
          return { domain, current_ad_network: 'failed' };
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
      if (detectedCounts[net] !== undefined) detectedCounts[net] += 1;
      else detectedCounts.other += 1;
      if (r.previous_ad_network) detectedCounts.switches += 1;
      const conf = AD_NETWORK_DISPLAY_CONFIG[net] || AD_NETWORK_DISPLAY_CONFIG.failed;
      const switchNotice = r.previous_ad_network ? ` (Ex-${r.previous_ad_network})` : '';
      console.log(`  [${processedCount}] ${redactDomain(r.domain).padEnd(28)} -> ${conf.badge}${switchNotice}`);
    }

    if (rawCount < lim || (domainList.length === 0 && seenDomains.size === prevSeenSize) || signal?.aborted) {
      break;
    }
    if (typeof sleepFn === 'function') {
      await sleepFn(200);
    }
  }

  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[✓] [DomainAds] Done in ${elapsedSec}s: processed=${processedCount}, batches=${batchCount}, switches=${detectedCounts.switches}`);
  return { processed: processedCount, batches: batchCount, detectedCounts };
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
