/**
 * scripts/lib/domain-enrich-runners.mjs
 *
 * Extracted WHOIS, ads.txt, and rollup execution runners for `scripts/domain-enrich.mjs`
 * (`< 200 LOC`, 0 SCCs).
 */

import { runWhoisEnrichBatchLoop } from '../../src/modules/domains/whois-age-service.mjs';
import {
  fetchAndCacheDomainAdNetwork,
  getDatabaseMonetizationStats,
  AD_NETWORK_DISPLAY_CONFIG
} from '../../src/modules/domains/ad-network-service.mjs';
import { normalizeExternalDomain } from '../../src/domain/pin-intelligence.mjs';
import { parseStrictPositiveInt } from '../../src/lib/validators.mjs';
import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../src/lib/sql-guards.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../../src/modules/domains/domain-constants.mjs';
import { sqlFrag, execComposedSql } from '../../src/modules/domains/rollup-workspace-scope.mjs';
import {
  buildWorkspaceExternalDomainsCteSql,
  buildAdsDueWhereFrag
} from '../../src/modules/domains/enrichment-scope-sql.mjs';
import { refreshDomainIntelligenceRollup } from '../../src/modules/domains/rollup-leaderboard-service.mjs';
import { sleep, randomJitterMs } from '../../src/core/pinterest/index.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { renderProgressBar } from './fleet-runner.mjs';
import { redactDomain, redactText } from '../../src/lib/ci-redaction.mjs';

const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);

/**
 * Checks whether any active discovery-pin external domain (`has_pin = TRUE`, strictly
 * excluding pin-less `folder_pinned_domains` and `workspace_watchlist(entity_type='domain')`)
 * is missing or older than 60 minutes in `domain_intelligence_rollup`, matching `probeDomainsDue`.
 */
export async function checkPinBackedRollupDue(sql, { workspaceId = null, folderId = null } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const fid = parseStrictPositiveInt(folderId);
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
  const surfacePinsFrag = sqlFrag`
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
      AND COALESCE(wnp.stage, '') <> 'discarded'
      AND (${fid}::int IS NULL OR wnp.folder_id = ${fid})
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
      AND ${WCTP_WATCHLIST_GUARD_FRAG}
  `;
  const queryFrag = sqlFrag`
    WITH surface_pins AS (
      SELECT DISTINCT sp_raw.workspace_id, sp_raw.pin_id
      FROM (${surfacePinsFrag}) sp_raw
    ),
    ext_domains AS (
      SELECT
        sp.workspace_id,
        REGEXP_REPLACE(LOWER(BTRIM(ump.clean_domain)), '^www\\.', '') AS domain,
        TRUE AS has_pin
      FROM surface_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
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
        AND ed.domain IS NOT NULL
        AND ed.domain <> ''
        AND ed.domain <> 'uploaded by user'
        AND ed.domain LIKE '%.%'
        AND ed.domain NOT LIKE '% %'
        AND LENGTH(ed.domain) >= 4
        AND NOT (ed.domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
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
  signal = null
} = {}) {
  console.log(
    `[*] [DomainWhois] ws=${workspaceId ?? 'all'} folder=${folderId ?? 'all'} shard=${workerIndex + 1}/${workerTotal} ` +
    `batch=${batchSize} conc=${concurrency} force=${forceRefresh}`
  );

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
    signal,
    sleepFn: sleep,
    onProgress: ({ processed, resolved, failed, stats }) => {
      const elapsedSec = Math.max(1, (Date.now() - startTime) / 1000);
      const rate = (processed / elapsedSec).toFixed(1);
      const pBar = renderProgressBar(stats.checked_domains, stats.total_domains);
      process.stdout.write(`\r${pBar} | WHOIS +${processed} (ok=${resolved}, shielded=${failed}) | ${rate} dom/s`);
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
 * Mode `ads` / `ads_txt`: IAB ads.txt & publisher monetization network classification
 */
export async function runDomainAdsEnrich(sql, {
  workspaceId = null,
  folderId = null,
  workerIndex = 0,
  workerTotal = 1,
  concurrency = 3,
  maxTotal = Infinity,
  forceRefresh = false,
  signal = null
} = {}) {
  console.log(
    `[*] [DomainAds] ws=${workspaceId ?? 'all'} folder=${folderId ?? 'all'} shard=${workerIndex + 1}/${workerTotal} ` +
    `conc=${concurrency} force=${forceRefresh}`
  );

  const initialStats = await getDatabaseMonetizationStats(sql, { workspaceId, throwOnError: true });
  if (initialStats?.error) {
    throw new Error(initialStats.error);
  }

  const scopeCte = buildWorkspaceExternalDomainsCteSql(workspaceId, { folderId });
  const adsWhere = buildAdsDueWhereFrag({ forceRefresh, retryFailedDays: 14, workerIndex, workerTotal });
  const selectTail = sqlFrag`
    SELECT sed.domain
    FROM scoped_external_domains sed
    LEFT JOIN domain_facts df ON df.domain = sed.domain
    WHERE ${adsWhere}
    ORDER BY sed.visibility_score DESC, sed.total_saves DESC
    LIMIT ${Number.isFinite(maxTotal) ? maxTotal : 500};
  `;
  const candidateRows = await execComposedSql(sql, ['', ' ', ''], scopeCte, selectTail);

  const domainList = Array.from(new Set(
    candidateRows.map((r) => normalizeExternalDomain(r.domain)).filter(Boolean)
  ));

  const totalToEnrich = domainList.length;
  console.log(`[*] [DomainAds] Discovered ${totalToEnrich} candidate domains pending ads.txt enrichment.`);
  if (totalToEnrich === 0) {
    return { processed: 0, detectedCounts: {} };
  }

  let processedCount = 0;
  const detectedCounts = {
    raptive: 0, mediavine: 0, journey: 0, ezoic: 0,
    adsense: 0, affiliate_only: 0, protected: 0, failed: 0, other: 0, switches: 0
  };
  const startTime = Date.now();

  for (let i = 0; i < domainList.length; i += concurrency) {
    if (signal?.aborted) break;
    const chunk = domainList.slice(i, i + concurrency);
    const chunkResults = await Promise.all(
      chunk.map(async (domain) => {
        try {
          return await fetchAndCacheDomainAdNetwork(sql, domain, { forceRefresh, workspaceId });
        } catch (err) {
          console.warn(
            `  [!] Ad network check failed for ${redactDomain(domain)}: ` +
            `${redactSecrets(redactText(err?.message || String(err), { domains: [domain] }))}`
          );
          return { domain, current_ad_network: 'failed' };
        }
      })
    );

    for (const r of chunkResults) {
      if (!r) continue;
      processedCount += 1;
      const net = r.current_ad_network;
      if (detectedCounts[net] !== undefined) detectedCounts[net] += 1;
      else detectedCounts.other += 1;
      if (r.previous_ad_network) detectedCounts.switches += 1;
      const conf = AD_NETWORK_DISPLAY_CONFIG[net] || AD_NETWORK_DISPLAY_CONFIG.failed;
      const switchNotice = r.previous_ad_network ? ` (Ex-${r.previous_ad_network})` : '';
      console.log(`  [${processedCount}/${totalToEnrich}] ${redactDomain(r.domain).padEnd(28)} -> ${conf.badge}${switchNotice}`);
    }

    if (i + concurrency < domainList.length && !signal?.aborted) {
      await sleep(randomJitterMs(200, 450));
    }
  }

  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[✓] [DomainAds] Done in ${elapsedSec}s: processed=${processedCount}, switches=${detectedCounts.switches}`);
  return { processed: processedCount, detectedCounts };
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
  console.log(`[DomainRollup] Successfully refreshed domain intelligence rollup in ${elapsed}s.`);
  return res;
}
