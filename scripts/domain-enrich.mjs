#!/usr/bin/env node

/**
 * scripts/domain-enrich.mjs
 *
 * Prong 2 Unified Zero-Cookie Domain Intelligence CLI & Dynamic Shard Planner (1..4 shards):
 *   --mode=whois        -> Multi-tier RDAP / Port-43 WHOIS / CT Log domain age verification
 *   --mode=ads|ads_txt  -> IAB ads.txt & publisher monetization network classification
 *   --mode=rollup       -> Recompute domain_intelligence_rollup
 *   --mode=all|full     -> Execute whois -> ads -> rollup sequentially (or skip rollup via --skip-rollup)
 *   --plan              -> Plan due WHOIS/ads.txt workload & emit 0..4 shards to GITHUB_OUTPUT
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWhoisEnrichBatchLoop } from '../src/modules/domains/whois-age-service.mjs';
import {
  fetchAndCacheDomainAdNetwork,
  getDatabaseMonetizationStats,
  AD_NETWORK_DISPLAY_CONFIG
} from '../src/modules/domains/ad-network-service.mjs';
import { normalizeExternalDomain } from '../src/domain/pin-intelligence.mjs';
import { parseStrictPositiveInt } from '../src/lib/validators.mjs';
import { closeSafeExternalFetch } from '../src/lib/net-guard.mjs';
import { sqlFrag, execComposedSql } from '../src/modules/domains/rollup-workspace-scope.mjs';
import {
  buildWorkspaceExternalDomainsCteSql,
  buildWhoisDueWhereFrag,
  buildAdsDueWhereFrag
} from '../src/modules/domains/enrichment-scope-sql.mjs';
import { refreshDomainIntelligenceRollup } from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { sleep, randomJitterMs } from '../src/core/pinterest/index.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import {
  runFleetLifecycle,
  renderProgressBar,
  parseCliFlags,
  writeGitHubOutput
} from './lib/fleet-runner.mjs';
import { redactDomain, redactText } from '../src/lib/ci-redaction.mjs';

const MAX_DOMAIN_SHARDS = 4;
const MODE_ALIASES = Object.freeze({
  whois: 'whois',
  ads: 'ads',
  ads_txt: 'ads',
  rollup: 'rollup',
  all: 'all',
  full: 'all'
});

function parseBoolArg(val) {
  if (val === true) return true;
  const s = String(val ?? '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

function computeDomainShardCount(dueCount) {
  const n = Math.max(0, Math.floor(Number(dueCount) || 0));
  if (n === 0) return 0;
  if (n <= 40) return 1;
  return Math.min(MAX_DOMAIN_SHARDS, Math.max(1, Math.ceil(n / 45)));
}

/**
 * Parses and validates `--mode=full|all|whois|ads|ads_txt|rollup` plus `--plan`, `--skip-rollup`,
 * `--batch`, `--concurrency`, `--max`/`--max-limit`, `--force`/`--force-refresh`,
 * `--workspace-id`, `--folder-id`, `--worker-index`/`--shard-index`, `--worker-total`/`--shard-total`,
 * and `--trigger-source`.
 */
function parseDomainEnrichArgs(argv = process.argv.slice(2), env = process.env) {
  const { flags } = parseCliFlags(argv, {
    booleanFlags: ['plan', 'skip-rollup', 'force', 'force-refresh']
  });
  const plan = parseBoolArg(flags.plan);
  const rawModeInput = String(flags.mode ?? env?.ENRICH_MODE ?? (plan ? 'full' : '')).trim().toLowerCase();
  const mode = MODE_ALIASES[rawModeInput] || '';
  if (!mode) {
    throw new Error(
      `Invalid or missing --mode="${rawModeInput}" for domain-enrich.mjs. Expected full, all, whois, ads, ads_txt, or rollup.`
    );
  }

  const parsedBatch = flags.batch !== undefined ? parseInt(String(flags.batch), 10) : NaN;
  const parsedConcurrency = flags.concurrency !== undefined ? parseInt(String(flags.concurrency), 10) : NaN;
  const rawMax = flags['max-limit'] ?? flags.max_limit ?? flags.max ?? env?.MAX_LIMIT;
  const parsedMax = rawMax !== undefined && String(rawMax).trim() !== '' ? parseInt(String(rawMax), 10) : NaN;
  const workspaceId = parseStrictPositiveInt(
    flags['workspace-id'] ?? flags.workspace_id ?? env?.WORKSPACE_ID ?? env?.ENRICH_WORKSPACE_ID
  );
  const folderId = parseStrictPositiveInt(flags['folder-id'] ?? flags.folder_id ?? env?.FOLDER_ID);
  const forceRefresh = parseBoolArg(flags['force-refresh'] ?? flags.force_refresh ?? flags.force ?? env?.FORCE_REFRESH);
  const skipRollup = parseBoolArg(flags['skip-rollup'] ?? flags.skip_rollup ?? env?.SKIP_ROLLUP);
  const triggerSource = String(flags['trigger-source'] ?? flags.trigger_source ?? env?.TRIGGER_SOURCE ?? 'manual').trim().toLowerCase() || 'manual';

  const rawTotal = flags['worker-total'] ?? flags['shard-total'] ?? flags.worker_total ?? env?.WORKER_TOTAL ?? '1';
  const workerTotal = Math.max(1, Math.min(MAX_DOMAIN_SHARDS, parseInt(String(rawTotal), 10) || 1));
  const rawIndex = flags['worker-index'] ?? flags['shard-index'] ?? flags.worker_index ?? env?.WORKER_INDEX ?? '0';
  const workerIndex = Math.max(0, Math.min(workerTotal - 1, parseInt(String(rawIndex), 10) || 0));

  return {
    mode,
    plan,
    skipRollup,
    workspaceId,
    folderId,
    triggerSource,
    workerIndex,
    workerTotal,
    whoisBatchSize: Number.isFinite(parsedBatch) ? Math.max(5, Math.min(50, parsedBatch)) : 25,
    adsBatchSize: Number.isFinite(parsedBatch) ? Math.max(5, Math.min(50, parsedBatch)) : 15,
    whoisConcurrency: Number.isFinite(parsedConcurrency) ? Math.max(1, Math.min(5, parsedConcurrency)) : 4,
    adsConcurrency: Number.isFinite(parsedConcurrency) ? Math.max(1, Math.min(5, parsedConcurrency)) : 3,
    maxTotal: Number.isFinite(parsedMax) && parsedMax >= 1 ? parsedMax : Infinity,
    forceRefresh,
    flags
  };
}

/**
 * Stage 0 Planner (`--plan`): counts due WHOIS & ads.txt domains under the exact 60-minute
 * cooldown and emits 0..4 shards to `GITHUB_OUTPUT`.
 */
async function runDomainEnrichPlan(sql, parsed) {
  let whoisDue = 0;
  let adsDue = 0;
  const scopeCte = parsed.mode !== 'rollup'
    ? buildWorkspaceExternalDomainsCteSql(parsed.workspaceId, { folderId: parsed.folderId })
    : null;

  if (scopeCte) {
    if (parsed.mode === 'whois' || parsed.mode === 'all') {
      const wWhere = buildWhoisDueWhereFrag({ forceRefresh: parsed.forceRefresh });
      const wTail = sqlFrag`
        SELECT COUNT(*)::int AS cnt
        FROM scoped_external_domains sed
        LEFT JOIN domain_facts df ON df.domain = sed.domain
        WHERE ${wWhere};
      `;
      const [wRow] = await execComposedSql(sql, ['', ' ', ''], scopeCte, wTail);
      whoisDue = Number(wRow?.cnt || 0);
    }
    if (parsed.mode === 'ads' || parsed.mode === 'all') {
      const aWhere = buildAdsDueWhereFrag({ forceRefresh: parsed.forceRefresh, retryFailedDays: 14 });
      const aTail = sqlFrag`
        SELECT COUNT(*)::int AS cnt
        FROM scoped_external_domains sed
        LEFT JOIN domain_facts df ON df.domain = sed.domain
        WHERE ${aWhere};
      `;
      const [aRow] = await execComposedSql(sql, ['', ' ', ''], scopeCte, aTail);
      adsDue = Number(aRow?.cnt || 0);
    }
  }

  const rawDue = parsed.mode === 'whois'
    ? whoisDue
    : (parsed.mode === 'ads' ? adsDue : Math.max(whoisDue, adsDue));
  const dueCount = Number.isFinite(parsed.maxTotal) ? Math.min(rawDue, parsed.maxTotal) : rawDue;
  const shardCount = computeDomainShardCount(dueCount);
  const shards = Array.from({ length: shardCount }, (_, idx) => ({
    worker_index: idx,
    worker_total: shardCount,
    shard_slot: idx + 1
  }));
  const hasWork = dueCount > 0 && shardCount > 0;
  let rollupDue = false;
  if (scopeCte && parsed.mode === 'all' && !hasWork && parsed.triggerSource !== 'cron') {
    const rTail = parsed.workspaceId !== null
      ? sqlFrag`SELECT EXISTS (SELECT 1 FROM scoped_external_domains sed LEFT JOIN domain_intelligence_rollup dir ON dir.workspace_id = ${parsed.workspaceId} AND dir.domain = sed.domain WHERE dir.domain IS NULL OR dir.refreshed_at < NOW() - INTERVAL '60 minutes') AS needs_rollup;`
      : sqlFrag`SELECT EXISTS (SELECT 1 FROM scoped_external_domains sed WHERE NOT EXISTS (SELECT 1 FROM domain_intelligence_rollup dir WHERE dir.domain = sed.domain AND dir.refreshed_at >= NOW() - INTERVAL '60 minutes')) AS needs_rollup;`;
    const [rRow] = await execComposedSql(sql, ['', ' ', ''], scopeCte, rTail);
    rollupDue = Boolean(rRow?.needs_rollup);
  }
  const needsRollup = parsed.mode === 'rollup' || hasWork || rollupDue || (parsed.mode === 'all' && parsed.triggerSource === 'cron');

  await writeGitHubOutput('has_work', hasWork ? 'true' : 'false');
  await writeGitHubOutput('due_count', String(dueCount));
  await writeGitHubOutput('whois_due', String(whoisDue));
  await writeGitHubOutput('ads_due', String(adsDue));
  await writeGitHubOutput('shard_count', String(shardCount));
  await writeGitHubOutput('shards', JSON.stringify(shards));
  await writeGitHubOutput('needs_rollup', needsRollup ? 'true' : 'false');

  console.log(
    `[DomainEnrich:Plan] mode=${parsed.mode} ws=${parsed.workspaceId ?? 'all'} folder=${parsed.folderId ?? 'all'} ` +
    `trigger=${parsed.triggerSource} force=${parsed.forceRefresh} whoisDue=${whoisDue} adsDue=${adsDue} ` +
    `due=${dueCount} shards=${shardCount}/${MAX_DOMAIN_SHARDS} needsRollup=${needsRollup}`
  );
  return { hasWork, dueCount, whoisDue, adsDue, shardCount, shards, needsRollup };
}

/**
 * Mode `whois`: Multi-tier RDAP / Port-43 WHOIS / CT Log domain age verification
 */
async function runDomainWhoisEnrich(sql, {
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
async function runDomainAdsEnrich(sql, {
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
  const needsExtendedTimeout = parsed.plan || parsed.mode === 'ads' || parsed.mode === 'rollup' || parsed.mode === 'all';
  const sqlOptions = needsExtendedTimeout ? { connection: { statement_timeout: 120000 } } : undefined;

  return runFleetLifecycle(
    `domain-enrich-${parsed.plan ? 'plan' : parsed.mode}`,
    async ({ sql, signal }) => {
      try {
        if (parsed.plan) {
          return await runDomainEnrichPlan(sql, parsed);
        }
        if (parsed.mode === 'whois') {
          return await runDomainWhoisEnrich(sql, {
            workspaceId: parsed.workspaceId,
            folderId: parsed.folderId,
            forceRefresh: parsed.forceRefresh,
            workerIndex: parsed.workerIndex,
            workerTotal: parsed.workerTotal,
            batchSize: parsed.whoisBatchSize,
            concurrency: parsed.whoisConcurrency,
            maxTotal: parsed.maxTotal,
            signal
          });
        }
        if (parsed.mode === 'ads') {
          return await runDomainAdsEnrich(sql, {
            workspaceId: parsed.workspaceId,
            folderId: parsed.folderId,
            workerIndex: parsed.workerIndex,
            workerTotal: parsed.workerTotal,
            concurrency: parsed.adsConcurrency,
            maxTotal: parsed.maxTotal,
            forceRefresh: parsed.forceRefresh,
            signal
          });
        }
        if (parsed.mode === 'rollup') {
          return await runDomainRollupRefresh(sql, { workspaceId: parsed.workspaceId });
        }

        const whois = await runDomainWhoisEnrich(sql, {
          workspaceId: parsed.workspaceId,
          folderId: parsed.folderId,
          forceRefresh: parsed.forceRefresh,
          workerIndex: parsed.workerIndex,
          workerTotal: parsed.workerTotal,
          batchSize: parsed.whoisBatchSize,
          concurrency: parsed.whoisConcurrency,
          maxTotal: parsed.maxTotal,
          signal
        });
        const ads = signal?.aborted
          ? { processed: 0, detectedCounts: {} }
          : await runDomainAdsEnrich(sql, {
              workspaceId: parsed.workspaceId,
              folderId: parsed.folderId,
              workerIndex: parsed.workerIndex,
              workerTotal: parsed.workerTotal,
              concurrency: parsed.adsConcurrency,
              maxTotal: parsed.maxTotal,
              forceRefresh: parsed.forceRefresh,
              signal
            });
        const rollup = (signal?.aborted || parsed.skipRollup)
          ? { success: true, skipped: true }
          : await runDomainRollupRefresh(sql, { workspaceId: parsed.workspaceId });
        return { whois, ads, rollup };
      } finally {
        await closeSafeExternalFetch();
        if (sql && typeof sql.end === 'function') {
          await sql.end({ timeout: 5 });
        }
      }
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
