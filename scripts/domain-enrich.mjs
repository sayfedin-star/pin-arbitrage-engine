#!/usr/bin/env node

/**
 * scripts/domain-enrich.mjs
 *
 * Prong 2 Unified Zero-Cookie Domain Intelligence CLI & Dynamic Shard Planner (1..20 shards):
 *   --mode=whois        -> Multi-tier RDAP / Port-43 WHOIS / CT Log domain age verification
 *   --mode=ads|ads_txt  -> IAB ads.txt & publisher monetization network classification
 *   --mode=rollup       -> Recompute domain_intelligence_rollup
 *   --mode=all|full     -> Execute whois -> ads -> rollup sequentially (or skip rollup via --skip-rollup)
 *   --plan              -> Plan due WHOIS/ads.txt workload & emit 0..20 shards to GITHUB_OUTPUT
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseStrictPositiveInt } from '../src/lib/validators.mjs';
import { closeSafeExternalFetch } from '../src/lib/net-guard.mjs';
import { sqlFrag, execComposedSql } from '../src/lib/sql-fragments.mjs';
import {
  buildWorkspaceExternalDomainsCteSql,
  buildWhoisDueWhereFrag,
  buildAdsDueWhereFrag
} from '../src/modules/domains/enrichment-scope-sql.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { redactText } from '../src/lib/ci-redaction.mjs';
import { clampInt, parseBoolFlag } from './lib/fleet-matrix.mjs';
import {
  runFleetLifecycle,
  parseCliFlags,
  writeGitHubOutput
} from './lib/fleet-runner.mjs';
import {
  checkPinBackedRollupDue,
  runDomainWhoisEnrich,
  runDomainAdsEnrich,
  runDomainRollupRefresh
} from './lib/domain-enrich-runners.mjs';

export const MAX_DOMAIN_SHARDS = 20;
const MODE_ALIASES = Object.freeze({
  whois: 'whois',
  ads: 'ads',
  ads_txt: 'ads',
  rollup: 'rollup',
  all: 'all',
  full: 'all'
});

const DOMAINS_PER_SHARD = 25;

export function computeDomainShardCount(dueCount) {
  const parsed = Number(dueCount);
  if (!Number.isFinite(parsed)) return 0;
  const n = Math.floor(parsed);
  if (n <= 0) return 0;
  return Math.min(MAX_DOMAIN_SHARDS, Math.ceil(n / DOMAINS_PER_SHARD));
}

/**
 * Splits a global `MAX_LIMIT` budget evenly across `workerTotal` shards without 20x multiplication.
 * Sum across `workerIndex = 0..workerTotal-1` equals `Math.floor(maxTotal)` exactly.
 */
export function computeShardMaxTotal(maxTotal, workerIndex = 0, workerTotal = 1) {
  if (!Number.isFinite(maxTotal)) return Infinity;
  const cap = Math.max(0, Math.floor(maxTotal));
  const total = Math.max(1, Math.floor(Number(workerTotal) || 1));
  const idx = Math.max(0, Math.min(total - 1, Math.floor(Number(workerIndex) || 0)));
  if (total <= 1) return cap;
  const base = Math.floor(cap / total);
  const rem = cap % total;
  return base + (idx < rem ? 1 : 0);
}

function parseScopedIdArg(rawValue, label) {
  if (rawValue === undefined || rawValue === null) return null;
  const trimmed = String(rawValue).trim();
  if (!trimmed || trimmed.toLowerCase() === 'all') return null;
  const parsed = parseStrictPositiveInt(trimmed);
  if (parsed === null) {
    throw new Error(`Invalid ${label}="${rawValue}" for domain-enrich.mjs. Expected "all" or a positive integer.`);
  }
  return parsed;
}

/**
 * Parses and validates `--mode=full|all|whois|ads|ads_txt|rollup` plus `--plan`, `--skip-rollup`,
 * `--batch`, `--concurrency`, `--max`/`--max-limit`, `--force`/`--force-refresh`,
 * `--workspace-id`, `--folder-id`, `--worker-index`/`--shard-index`, `--worker-total`/`--shard-total`,
 * and `--trigger-source`. Fails closed if an explicit workspace or folder ID is malformed.
 */
export function parseDomainEnrichArgs(argv = process.argv.slice(2), env = process.env) {
  const { flags } = parseCliFlags(argv, {
    booleanFlags: ['plan', 'skip-rollup', 'force', 'force-refresh']
  });
  const plan = parseBoolFlag(flags.plan, false);
  const rawModeInput = String(flags.mode ?? env?.ENRICH_MODE ?? (plan ? 'full' : '')).trim().toLowerCase();
  const mode = MODE_ALIASES[rawModeInput] || '';
  if (!mode) {
    throw new Error(
      `Invalid or missing --mode="${rawModeInput}" for domain-enrich.mjs. Expected full, all, whois, ads, ads_txt, or rollup.`
    );
  }

  const rawMax = flags['max-limit'] ?? flags.max_limit ?? flags.max ?? env?.MAX_LIMIT;
  const parsedMax = rawMax !== undefined && String(rawMax).trim() !== '' ? parseInt(String(rawMax), 10) : NaN;
  const workspaceId = parseScopedIdArg(
    flags['workspace-id'] ?? flags.workspace_id ?? env?.WORKSPACE_ID ?? env?.ENRICH_WORKSPACE_ID,
    '--workspace-id'
  );
  const folderId = parseScopedIdArg(
    flags['folder-id'] ?? flags.folder_id ?? env?.FOLDER_ID,
    '--folder-id'
  );
  const forceRefresh = parseBoolFlag(flags['force-refresh'] ?? flags.force_refresh ?? flags.force ?? env?.FORCE_REFRESH, false);
  const skipRollup = parseBoolFlag(flags['skip-rollup'] ?? flags.skip_rollup ?? env?.SKIP_ROLLUP, false);
  const triggerSource = String(flags['trigger-source'] ?? flags.trigger_source ?? env?.TRIGGER_SOURCE ?? 'manual').trim().toLowerCase() || 'manual';

  const workerTotal = clampInt(flags['worker-total'] ?? flags['shard-total'] ?? flags.worker_total ?? env?.WORKER_TOTAL, 1, 1, MAX_DOMAIN_SHARDS);
  const workerIndex = clampInt(flags['worker-index'] ?? flags['shard-index'] ?? flags.worker_index ?? env?.WORKER_INDEX, 0, 0, workerTotal - 1);

  const maxTotal = Number.isFinite(parsedMax) && parsedMax >= 1 ? parsedMax : Infinity;
  const shardMaxTotal = computeShardMaxTotal(maxTotal, workerIndex, workerTotal);

  return {
    mode, plan, skipRollup, workspaceId, folderId, triggerSource, workerIndex, workerTotal,
    whoisBatchSize: clampInt(flags.batch, 25, 5, 50),
    adsBatchSize: clampInt(flags.batch, 200, 5, 500),
    whoisConcurrency: clampInt(flags.concurrency, 4, 1, 5),
    adsConcurrency: clampInt(flags.concurrency, 3, 1, 5),
    maxTotal,
    shardMaxTotal,
    forceRefresh,
    flags
  };
}

async function countDueDomainsByClause(sql, scopeCte, dueWhereFrag) {
  const tail = sqlFrag`
    SELECT COUNT(*)::int AS cnt
    FROM scoped_external_domains sed
    LEFT JOIN domain_facts df ON df.domain = sed.domain
    WHERE ${dueWhereFrag};
  `;
  const [row] = await execComposedSql(sql, ['', ' ', ''], scopeCte, tail);
  return Number(row?.cnt || 0);
}

/**
 * Stage 0 Planner (`--plan`): counts due WHOIS & ads.txt domains under the unified 24-hour
 * failed/shielded cooldown and emits 0..20 shards to `GITHUB_OUTPUT`.
 */
export async function runDomainEnrichPlan(sql, parsed) {
  let whoisDue = 0;
  let adsDue = 0;
  const scopeCte = parsed.mode !== 'rollup'
    ? buildWorkspaceExternalDomainsCteSql(parsed.workspaceId, { folderId: parsed.folderId })
    : null;

  if (scopeCte) {
    if (parsed.mode === 'whois' || parsed.mode === 'all') {
      whoisDue = await countDueDomainsByClause(sql, scopeCte, buildWhoisDueWhereFrag({ forceRefresh: parsed.forceRefresh }));
    }
    if (parsed.mode === 'ads' || parsed.mode === 'all') {
      adsDue = await countDueDomainsByClause(sql, scopeCte, buildAdsDueWhereFrag({ forceRefresh: parsed.forceRefresh }));
    }
  }

  const rawDue = parsed.mode === 'whois'
    ? whoisDue
    : (parsed.mode === 'ads' ? adsDue : Math.max(whoisDue, adsDue));
  const dueCount = Number.isFinite(parsed.maxTotal) ? Math.min(rawDue, parsed.maxTotal) : rawDue;
  const shardCount = computeDomainShardCount(dueCount);
  const shards = Array.from({ length: shardCount }, (_, idx) => ({
    worker_index: idx, worker_total: shardCount, shard_slot: idx + 1
  }));
  const hasWork = dueCount > 0 && shardCount > 0;
  const rollupDue = (scopeCte && parsed.mode === 'all' && !hasWork && parsed.triggerSource !== 'cron')
    ? await checkPinBackedRollupDue(sql, { workspaceId: parsed.workspaceId, folderId: parsed.folderId })
    : false;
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

async function runDomainEnrich(argv = process.argv.slice(2), options = {}) {
  const env = options.env || process.env;
  const parsed = parseDomainEnrichArgs(argv, env);
  const needsExtendedTimeout = parsed.plan || parsed.mode === 'ads' || parsed.mode === 'rollup' || parsed.mode === 'all';
  const poolMax = clampInt(env?.PG_POOL_MAX, 1, 1, 4);
  const sqlOptions = needsExtendedTimeout
    ? { max: poolMax, connection: { statement_timeout: 120000 } }
    : { max: poolMax };

  return runFleetLifecycle(
    `domain-enrich-${parsed.plan ? 'plan' : parsed.mode}`,
    async ({ sql, signal }) => {
      const commonOpts = {
        workspaceId: parsed.workspaceId,
        folderId: parsed.folderId,
        forceRefresh: parsed.forceRefresh,
        workerIndex: parsed.workerIndex,
        workerTotal: parsed.workerTotal,
        maxTotal: parsed.shardMaxTotal,
        signal
      };
      const whoisOpts = { ...commonOpts, batchSize: parsed.whoisBatchSize, concurrency: parsed.whoisConcurrency };
      const adsOpts = { ...commonOpts, batchSize: parsed.adsBatchSize, concurrency: parsed.adsConcurrency };
      const shardHasBudget = !Number.isFinite(parsed.shardMaxTotal) || parsed.shardMaxTotal > 0;

      try {
        if (parsed.plan) return await runDomainEnrichPlan(sql, parsed);
        if (parsed.mode === 'whois') return shardHasBudget ? await runDomainWhoisEnrich(sql, whoisOpts) : { processed: 0, skipped: true };
        if (parsed.mode === 'ads') return shardHasBudget ? await runDomainAdsEnrich(sql, adsOpts) : { processed: 0, detectedCounts: {}, skipped: true };
        if (parsed.mode === 'rollup') return await runDomainRollupRefresh(sql, { workspaceId: parsed.workspaceId });

        const [whois, ads] = shardHasBudget
          ? await Promise.all([
              runDomainWhoisEnrich(sql, whoisOpts),
              signal?.aborted ? Promise.resolve({ processed: 0, detectedCounts: {} }) : runDomainAdsEnrich(sql, adsOpts)
            ])
          : [{ processed: 0, skipped: true }, { processed: 0, detectedCounts: {} }];
        const rollup = (signal?.aborted || parsed.skipRollup)
          ? { success: true, skipped: true }
          : await runDomainRollupRefresh(sql, { workspaceId: parsed.workspaceId });
        return { whois, ads, rollup };
      } finally {
        await closeSafeExternalFetch().catch(() => {});
      }
    },
    { ...options, sqlOptions: options.sqlOptions ?? sqlOptions }
  );
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  runDomainEnrich().catch((err) => {
    console.error('[-] Fatal Domain Enrich Error:', redactSecrets(redactText(err?.message || String(err))));
    process.exit(1);
  });
}
