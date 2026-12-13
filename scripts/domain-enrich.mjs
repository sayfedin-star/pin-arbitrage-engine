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
import { parseStrictPositiveInt } from '../src/lib/validators.mjs';
import { closeSafeExternalFetch } from '../src/lib/net-guard.mjs';
import { sqlFrag, execComposedSql } from '../src/modules/domains/rollup-workspace-scope.mjs';
import {
  buildWorkspaceExternalDomainsCteSql,
  buildWhoisDueWhereFrag,
  buildAdsDueWhereFrag
} from '../src/modules/domains/enrichment-scope-sql.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import {
  runFleetLifecycle,
  parseCliFlags,
  writeGitHubOutput
} from './lib/fleet-runner.mjs';
import { redactText } from '../src/lib/ci-redaction.mjs';
import {
  checkPinBackedRollupDue,
  runDomainWhoisEnrich,
  runDomainAdsEnrich,
  runDomainRollupRefresh
} from './lib/domain-enrich-runners.mjs';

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
  const workspaceId = parseScopedIdArg(
    flags['workspace-id'] ?? flags.workspace_id ?? env?.WORKSPACE_ID ?? env?.ENRICH_WORKSPACE_ID,
    '--workspace-id'
  );
  const folderId = parseScopedIdArg(
    flags['folder-id'] ?? flags.folder_id ?? env?.FOLDER_ID,
    '--folder-id'
  );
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
    adsBatchSize: Number.isFinite(parsedBatch) ? Math.max(5, Math.min(500, parsedBatch)) : 200,
    whoisConcurrency: Number.isFinite(parsedConcurrency) ? Math.max(1, Math.min(5, parsedConcurrency)) : 4,
    adsConcurrency: Number.isFinite(parsedConcurrency) ? Math.max(1, Math.min(5, parsedConcurrency)) : 3,
    maxTotal: Number.isFinite(parsedMax) && parsedMax >= 1 ? parsedMax : Infinity,
    forceRefresh,
    flags
  };
}

/**
 * Stage 0 Planner (`--plan`): counts due WHOIS & ads.txt domains under the unified 24-hour
 * failed/shielded cooldown and emits 0..4 shards to `GITHUB_OUTPUT`.
 */
export async function runDomainEnrichPlan(sql, parsed) {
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
      const aWhere = buildAdsDueWhereFrag({ forceRefresh: parsed.forceRefresh });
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
    rollupDue = await checkPinBackedRollupDue(sql, {
      workspaceId: parsed.workspaceId,
      folderId: parsed.folderId
    });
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
            batchSize: parsed.adsBatchSize,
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
              batchSize: parsed.adsBatchSize,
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
        try {
          await closeSafeExternalFetch();
        } catch (_) {}
        try {
          if (sql && typeof sql.end === 'function') {
            await sql.end({ timeout: 5 });
          }
        } catch (_) {}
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
