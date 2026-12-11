#!/usr/bin/env node

/**
 * scripts/domain-enrich.mjs
 *
 * Unified Global Domain Intelligence CLI Engine:
 *   --mode=whois  -> Multi-tier RDAP / Port-43 WHOIS / CT Log domain age verification
 *   --mode=ads    -> IAB ads.txt & publisher monetization network classification
 *   --mode=rollup -> Recompute domain_intelligence_rollup
 *   --mode=all    -> Execute whois -> ads -> rollup sequentially
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runWhoisEnrichBatchLoop
} from '../src/modules/domains/whois-age-service.mjs';
import {
  fetchAndCacheDomainAdNetwork,
  getDatabaseMonetizationStats,
  AD_NETWORK_DISPLAY_CONFIG
} from '../src/modules/domains/ad-network-service.mjs';
import { normalizeExternalDomain } from '../src/domain/pin-intelligence.mjs';
import { parseStrictPositiveInt } from '../src/lib/validators.mjs';
import {
  sqlFrag,
  execComposedSql
} from '../src/modules/domains/rollup-workspace-scope.mjs';
import { buildWorkspaceExternalDomainsCteSql } from '../src/modules/domains/enrichment-scope-sql.mjs';
import { refreshDomainIntelligenceRollup } from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { sleep, randomJitterMs } from '../src/core/pinterest/index.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import {
  runFleetLifecycle,
  renderProgressBar,
  parseCliFlags
} from './lib/fleet-runner.mjs';
import { redactDomain, redactText } from '../src/lib/ci-redaction.mjs';

const VALID_DOMAIN_ENRICH_MODES = Object.freeze(['whois', 'ads', 'rollup', 'all']);

/**
 * Parses and validates `--mode=whois|ads|rollup|all` plus `--batch`, `--concurrency`, `--max`, `--force`.
 */
function parseDomainEnrichArgs(argv = process.argv.slice(2), env = process.env) {
  const { flags } = parseCliFlags(argv);
  const rawMode = String(flags.mode ?? env?.ENRICH_MODE ?? '').trim().toLowerCase();
  if (!VALID_DOMAIN_ENRICH_MODES.includes(rawMode)) {
    throw new Error(
      `Invalid or missing --mode="${rawMode}" for domain-enrich.mjs. Expected --mode=whois, --mode=ads, --mode=rollup, or --mode=all.`
    );
  }

  const parsedBatch = flags.batch !== undefined ? parseInt(String(flags.batch), 10) : NaN;
  const parsedConcurrency = flags.concurrency !== undefined ? parseInt(String(flags.concurrency), 10) : NaN;
  const parsedMax = flags.max !== undefined ? parseInt(String(flags.max), 10) : NaN;
  const workspaceId = parseStrictPositiveInt(flags['workspace-id'] ?? flags.workspace_id ?? env?.ENRICH_WORKSPACE_ID);

  return {
    mode: rawMode,
    workspaceId,
    whoisBatchSize: Number.isFinite(parsedBatch) ? Math.max(5, Math.min(50, parsedBatch)) : 25,
    adsBatchSize: Number.isFinite(parsedBatch) ? Math.max(5, Math.min(50, parsedBatch)) : 15,
    whoisConcurrency: Number.isFinite(parsedConcurrency) ? Math.max(1, Math.min(5, parsedConcurrency)) : 4,
    adsConcurrency: Number.isFinite(parsedConcurrency) ? Math.max(1, Math.min(5, parsedConcurrency)) : 3,
    maxTotal: Number.isFinite(parsedMax) && parsedMax >= 1 ? parsedMax : Infinity,
    forceRefresh: flags.force === true || flags.force === 'true' || flags.force === '1',
    flags
  };
}

/**
 * Mode `whois`: Multi-tier RDAP / Port-43 WHOIS / CT Log domain age verification
 */
async function runDomainWhoisEnrich(sql, {
  workspaceId = null,
  batchSize = 25,
  concurrency = 4,
  maxTotal = Infinity,
  signal = null
} = {}) {
  console.log('==============================================================');
  console.log('🚀 Universal Domain Intelligence Global Age Verification Engine');
  console.log('==============================================================');
  console.log(`[*] Configuration: workspaceId=${workspaceId ?? 'all'}, batchSize=${batchSize}, concurrency=${concurrency}`);

  const startTime = Date.now();
  const loopRes = await runWhoisEnrichBatchLoop(sql, {
    workspaceId,
    batchSize,
    concurrency,
    maxTotal,
    signal,
    sleepFn: sleep,
    onStartStats: (startStats) => {
      console.log('[*] Database Status:');
      console.log(`    Total Unique Domains: ${startStats.total_domains}`);
      console.log(`    Already Checked:     ${startStats.checked_domains} (${startStats.percent_complete}%)`);
      console.log(`    - Resolved:          ${startStats.resolved_domains}`);
      console.log(`    - Privacy Shielded:  ${startStats.failed_domains}`);
      console.log(`    Unchecked Remaining: ${startStats.unchecked_domains}`);
      console.log('--------------------------------------------------------------');
      if (Number(startStats.unchecked_domains || 0) === 0) {
        console.log('[✓] All domains in the database are already verified!');
      }
    },
    onProgress: ({ processed, resolved, failed, stats }) => {
      const elapsedSec = Math.max(1, (Date.now() - startTime) / 1000);
      const rate = (processed / elapsedSec).toFixed(1);
      const pBar = renderProgressBar(stats.checked_domains, stats.total_domains);
      process.stdout.write(
        `\r${pBar} | Run: +${processed} (🌱 ${resolved} / 🔒 ${failed}) | ${rate} dom/s`
      );
    }
  });

  if (Number(loopRes.startStats?.unchecked_domains || 0) === 0) {
    return { processed: 0, resolved: 0, failed: 0 };
  }

  console.log('\n--------------------------------------------------------------');
  const finalStats = loopRes.finalStats;
  const totalElapsed = ((Date.now() - startTime) / 1000).toFixed(1);

  console.log('[✓] Verification Run Completed:');
  console.log(`    Time Elapsed:       ${totalElapsed}s`);
  console.log(`    Domains Checked:    ${loopRes.processed}`);
  console.log(`    - Newly Resolved:   ${loopRes.resolved}`);
  console.log(`    - Privacy Shielded: ${loopRes.failed}`);
  console.log(`    Global Complete:    ${finalStats.checked_domains} / ${finalStats.total_domains} (${finalStats.percent_complete}%)`);
  console.log(`    Unchecked Left:     ${finalStats.unchecked_domains}`);
  console.log('==============================================================');

  return {
    processed: loopRes.processed,
    resolved: loopRes.resolved,
    failed: loopRes.failed
  };
}

/**
 * Mode `ads`: IAB ads.txt & publisher monetization network classification
 */
async function runDomainAdsEnrich(sql, {
  workspaceId = null,
  concurrency = 3,
  maxTotal = Infinity,
  forceRefresh = false,
  signal = null
} = {}) {
  console.log('='.repeat(80));
  console.log(`💰 AD NETWORK & MONETIZATION INTELLIGENCE RUNNER (workspaceId=${workspaceId ?? 'all'})`);
  console.log('='.repeat(80));

  const initialStats = await getDatabaseMonetizationStats(sql, { workspaceId, throwOnError: true });
  if (initialStats?.error) {
    throw new Error(initialStats.error);
  }
  console.log('[*] Initial Database Monetization Status:');
  console.log(`    Total Scanned:  ${initialStats.total_checked}`);
  console.log(`    💎 Raptive:     ${initialStats.raptive_count}`);
  console.log(`    🍇 Mediavine:   ${initialStats.mediavine_count}`);
  console.log(`    🚀 Journey:     ${initialStats.journey_count}`);
  console.log(`    ⚡ Ezoic:       ${initialStats.ezoic_count}`);
  console.log(`    🟡 AdSense:     ${initialStats.adsense_count}`);
  console.log(`    🛒 Affiliate:   ${initialStats.affiliate_count}`);
  console.log(`    🔄 Switched:    ${initialStats.switched_count}`);
  console.log('-'.repeat(80));

  const scopeCte = buildWorkspaceExternalDomainsCteSql(workspaceId);
  const selectTail = sqlFrag`
    SELECT sed.domain
    FROM scoped_external_domains sed
    LEFT JOIN domain_facts df ON df.domain = sed.domain
    WHERE (
      ${forceRefresh} = TRUE
      OR df.domain IS NULL
      OR df.ad_network IS NULL
      OR df.ad_network = 'unchecked'
      OR (df.ad_network = 'failed' AND COALESCE(df.ads_checked_at, df.updated_at) < NOW() - INTERVAL '14 days')
    )
    ORDER BY sed.visibility_score DESC, sed.total_saves DESC
    LIMIT ${Number.isFinite(maxTotal) ? maxTotal : 500};
  `;
  const candidateRows = await execComposedSql(sql, ['', ' ', ''], scopeCte, selectTail);

  const domainList = Array.from(new Set(
    candidateRows
      .map(r => normalizeExternalDomain(r.domain))
      .filter(Boolean)
  ));

  const totalToEnrich = domainList.length;
  console.log(`[*] Discovered ${totalToEnrich} candidate domains pending ad network enrichment.`);
  if (totalToEnrich === 0) {
    console.log('[+] All domains in the database already have up-to-date monetization data!');
    return { processed: 0, detectedCounts: {} };
  }

  let processedCount = 0;
  const detectedCounts = {
    raptive: 0,
    mediavine: 0,
    journey: 0,
    ezoic: 0,
    adsense: 0,
    affiliate_only: 0,
    other: 0,
    switches: 0
  };

  const startTime = Date.now();

  for (let i = 0; i < domainList.length; i += concurrency) {
    if (signal?.aborted) {
      console.log('[!] Shutdown signal received — pausing ad network enrichment cleanly.');
      break;
    }
    const chunk = domainList.slice(i, i + concurrency);
    const chunkResults = await Promise.all(
      chunk.map(async (domain) => {
        try {
          return await fetchAndCacheDomainAdNetwork(sql, domain, { forceRefresh, workspaceId });
        } catch (err) {
          console.warn(`  [!] Ad network check failed for ${redactDomain(domain)}: ${redactSecrets(redactText(err?.message || String(err), { domains: [domain] }))}`);
          return { domain, current_ad_network: 'failed' };
        }
      })
    );

    for (const r of chunkResults) {
      if (!r) continue;
      processedCount++;
      const net = r.current_ad_network;
      if (detectedCounts[net] !== undefined) {
        detectedCounts[net]++;
      } else {
        detectedCounts.other++;
      }
      if (r.previous_ad_network) {
        detectedCounts.switches++;
      }

      const conf = AD_NETWORK_DISPLAY_CONFIG[net] || AD_NETWORK_DISPLAY_CONFIG.failed;
      const switchNotice = r.previous_ad_network ? ` (🔄 Ex-${r.previous_ad_network})` : '';
      console.log(`  [${processedCount}/${totalToEnrich}] ${redactDomain(r.domain).padEnd(28)} ➔ ${conf.badge}${switchNotice}`);
    }

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
    const bar = renderProgressBar(processedCount, totalToEnrich);
    process.stdout.write(`\r[*] Progress: ${bar} | Elapsed: ${elapsedSec}s\n`);

    if (i + concurrency < domainList.length && !signal?.aborted) {
      await sleep(randomJitterMs(200, 450));
    }
  }

  const finalStats = await getDatabaseMonetizationStats(sql, { workspaceId, throwOnError: true });
  if (finalStats?.error) {
    throw new Error(finalStats.error);
  }
  console.log('\n' + '='.repeat(80));
  console.log('✅ AD NETWORK INTELLIGENCE RUN COMPLETE');
  console.log('='.repeat(80));
  console.log(`Processed This Run:   ${processedCount} domains`);
  console.log(`New Raptive Sites:    ${detectedCounts.raptive}`);
  console.log(`New Mediavine Sites:  ${detectedCounts.mediavine}`);
  console.log(`New Journey Sites:    ${detectedCounts.journey}`);
  console.log(`New Ezoic Sites:      ${detectedCounts.ezoic}`);
  console.log(`AdSense Publishers:   ${detectedCounts.adsense}`);
  console.log(`Affiliate Only:       ${detectedCounts.affiliate_only}`);
  console.log(`Network Switches:     ${detectedCounts.switches}`);
  console.log('-'.repeat(80));
  console.log(`Database Total Checked: ${finalStats.total_checked} domains`);
  console.log('='.repeat(80));

  return { processed: processedCount, detectedCounts };
}

/**
 * Mode `rollup`: Recompute domain_intelligence_rollup
 */
async function runDomainRollupRefresh(sql, { workspaceId = null } = {}) {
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

async function runDomainEnrich(argv = process.argv.slice(2), options = {}) {
  const env = options.env || process.env;
  const parsed = parseDomainEnrichArgs(argv, env);
  const needsExtendedTimeout = parsed.mode === 'ads' || parsed.mode === 'rollup' || parsed.mode === 'all';
  const sqlOptions = needsExtendedTimeout
    ? { connection: { statement_timeout: 120000 } }
    : undefined;

  return runFleetLifecycle(
    `domain-enrich-${parsed.mode}`,
    async ({ sql, signal }) => {
      if (parsed.mode === 'whois') {
        return runDomainWhoisEnrich(sql, {
          workspaceId: parsed.workspaceId,
          batchSize: parsed.whoisBatchSize,
          concurrency: parsed.whoisConcurrency,
          maxTotal: parsed.maxTotal,
          signal
        });
      }
      if (parsed.mode === 'ads') {
        return runDomainAdsEnrich(sql, {
          workspaceId: parsed.workspaceId,
          concurrency: parsed.adsConcurrency,
          maxTotal: parsed.maxTotal,
          forceRefresh: parsed.forceRefresh,
          signal
        });
      }
      if (parsed.mode === 'rollup') {
        return runDomainRollupRefresh(sql, { workspaceId: parsed.workspaceId });
      }

      const whois = await runDomainWhoisEnrich(sql, {
        workspaceId: parsed.workspaceId,
        batchSize: parsed.whoisBatchSize,
        concurrency: parsed.whoisConcurrency,
        maxTotal: parsed.maxTotal,
        signal
      });
      const ads = signal?.aborted
        ? { processed: 0, detectedCounts: {} }
        : await runDomainAdsEnrich(sql, {
            workspaceId: parsed.workspaceId,
            concurrency: parsed.adsConcurrency,
            maxTotal: parsed.maxTotal,
            forceRefresh: parsed.forceRefresh,
            signal
          });
      const rollup = signal?.aborted
        ? { success: true, skipped: true }
        : await runDomainRollupRefresh(sql, { workspaceId: parsed.workspaceId });
      return { whois, ads, rollup };
    },
    {
      ...options,
      sqlOptions: options.sqlOptions ?? sqlOptions
    }
  );
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  runDomainEnrich().catch((err) => {
    console.error('[-] Fatal Domain Enrich Error:', redactSecrets(redactText(err?.message || String(err))));
    process.exit(1);
  });
}
