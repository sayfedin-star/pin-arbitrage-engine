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
import { sleepAbortable } from '../src/utils.mjs';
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
import { normalizeExternalDomain } from '../src/domain/pin-intelligence-domain.mjs';
import { clampInt, parseBoolFlag, resolveOptionAShardCount } from './lib/fleet-matrix.mjs';
import { resolveFleetLaneBudget } from './lib/fleet-lane-budget.mjs';
import { syncStage0OvernightHeartbeatOrCap } from '../src/modules/overnight/overnight-collision-guard.mjs';
import {
  runFleetLifecycle,
  parseCliFlags,
  writeGitHubOutput
} from './lib/fleet-runner.mjs';
import { isFatalPgSqlError } from '../src/db/retry.mjs';
import {
  DOMAIN_SOFT_WALL_CLOCK_MS,
  buildDomainManifestKey,
  saveDomainManifestSnapshot,
  loadDomainManifestSnapshot,
  sliceDomainsForShard,
  finalizeDomainManifestShard
} from './lib/domain-enrich-manifest.mjs';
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

const DOMAINS_PER_SHARD = 75;

export function computeDomainShardCount(dueCount, optionsOrMax = {}) {
  const opts = (typeof optionsOrMax === 'number' || typeof optionsOrMax === 'string')
    ? { maxShards: optionsOrMax }
    : (optionsOrMax && typeof optionsOrMax === 'object' ? optionsOrMax : {});
  const { triggerSource = '', lane = '', maxShards = null, env = process.env } = opts;
  const parsed = Number(dueCount);
  if (!Number.isFinite(parsed)) return 0;
  const n = Math.floor(parsed);
  if (n <= 0) return 0;
  const budget = resolveFleetLaneBudget({
    workflow: 'domain_intel', lane, triggerSource, requestedMaxShards: maxShards, env
  });
  return resolveOptionAShardCount({ workload: n, itemsPerShard: DOMAINS_PER_SHARD, minShards: 1, maxShards: budget.maxShards });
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
  const manifestKey = String(flags['manifest-key'] ?? flags.manifest_key ?? env?.MANIFEST_KEY ?? '').trim();
  const softWallClockMs = clampInt(
    flags['soft-wall-clock-ms'] ?? flags.soft_wall_clock_ms ?? env?.DOMAIN_SOFT_WALL_CLOCK_MS ?? env?.SOFT_WALL_CLOCK_MS,
    DOMAIN_SOFT_WALL_CLOCK_MS, 1000, 120 * 60 * 1000
  );

  const workerTotal = clampInt(flags['worker-total'] ?? flags['shard-total'] ?? flags.worker_total ?? env?.WORKER_TOTAL, 1, 1, MAX_DOMAIN_SHARDS);
  const workerIndex = clampInt(flags['worker-index'] ?? flags['shard-index'] ?? flags.worker_index ?? env?.WORKER_INDEX, 0, 0, workerTotal - 1);

  const maxTotal = Number.isFinite(parsedMax) && parsedMax >= 1 ? parsedMax : Infinity;
  const shardMaxTotal = computeShardMaxTotal(maxTotal, workerIndex, workerTotal);
  const maxWhoisConcurrency = workerTotal >= 16 ? 3 : Math.max(1, Math.min(5, Math.floor(60 / workerTotal)));
  const defaultWhoisConcurrency = workerTotal >= 16 ? 3 : Math.min(4, maxWhoisConcurrency);

  return {
    mode, plan, skipRollup, workspaceId, folderId, triggerSource, manifestKey, softWallClockMs,
    workerIndex, workerTotal, env,
    whoisBatchSize: clampInt(flags.batch, 25, 5, 50),
    adsBatchSize: clampInt(flags.batch, 200, 5, 500),
    whoisConcurrency: clampInt(flags.concurrency, defaultWhoisConcurrency, 1, maxWhoisConcurrency),
    adsConcurrency: clampInt(flags.concurrency, 3, 1, 5),
    maxTotal,
    shardMaxTotal,
    forceRefresh,
    flags
  };
}

async function collectDueDomainManifest(sql, { workspaceId, folderId, mode, forceRefresh, useRollupSource = false }) {
  const scopeCte = buildWorkspaceExternalDomainsCteSql(workspaceId, { folderId, useRollupSource });
  const wantWhois = mode === 'whois' || mode === 'all';
  const wantAds = mode === 'ads' || mode === 'all';
  const whoisWhere = wantWhois ? buildWhoisDueWhereFrag({ forceRefresh }) : sqlFrag`FALSE`;
  const adsWhere = wantAds ? buildAdsDueWhereFrag({ forceRefresh }) : sqlFrag`FALSE`;
  const tail = sqlFrag`
    SELECT
      sed.domain,
      (${whoisWhere}) AS is_whois_due,
      (${adsWhere}) AS is_ads_due
    FROM scoped_external_domains sed
    LEFT JOIN domain_facts df ON df.domain = sed.domain
    WHERE (${whoisWhere}) OR (${adsWhere})
    ORDER BY sed.visibility_score DESC, sed.total_saves DESC, sed.domain ASC;
  `;
  const rows = await execComposedSql(sql, ['', ' ', ''], scopeCte, tail);
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 1 && list[0]?.domain === undefined && list[0]?.cnt !== undefined) {
    const cnt = Number(list[0].cnt || 0);
    return { whoisDomains: [], adsDomains: [], whoisDue: wantWhois ? cnt : 0, adsDue: wantAds ? cnt : 0 };
  }
  const whoisDomains = [];
  const adsDomains = [];
  const seenWhois = new Set();
  const seenAds = new Set();
  for (const r of list) {
    const dom = normalizeExternalDomain(r?.domain);
    if (!dom) continue;
    if (wantWhois && r.is_whois_due !== false && !seenWhois.has(dom)) { seenWhois.add(dom); whoisDomains.push(dom); }
    if (wantAds && r.is_ads_due !== false && !seenAds.has(dom)) { seenAds.add(dom); adsDomains.push(dom); }
  }
  return { whoisDomains, adsDomains, whoisDue: whoisDomains.length, adsDue: adsDomains.length };
}

/**
 * Stage 0 Rollup-First Planner (`--plan`): refreshes `domain_intelligence_rollup` first when
 * due/forced/nightly so the manifest scan reads directly from the fresh rollup (`useRollupSource: true`
 * when `folderId === null`), saves a deterministic `trends_cache` snapshot manifest, enforces
 * 2-regime lane budgets (`20` overnight/cron, `12` interactive/manual, `6` fanout), and emits
 * `manifest_key`, `rollup_ran`, and `0..20` shards.
 */
export async function runDomainEnrichPlan(sql, parsed) {
  const isNightlyTrigger = parsed.triggerSource === 'cron' || parsed.triggerSource === 'overnight';
  let rollupRan = false;
  let rollupMutated = false;

  if (parsed.mode === 'rollup') {
    const rollupRes = await runDomainRollupRefresh(sql, { workspaceId: parsed.workspaceId });
    rollupRan = Boolean(rollupRes?.success && rollupRes?.completed !== false && !rollupRes?.skipped);
    rollupMutated = rollupRan || Boolean(rollupRes?.success && Number(rollupRes?.workspaces_refreshed || 0) > 0);
  } else if (parsed.mode === 'all') {
    const shouldRunRollup = isNightlyTrigger
      || parsed.forceRefresh
      || await checkPinBackedRollupDue(sql, { workspaceId: parsed.workspaceId, folderId: parsed.folderId });
    if (shouldRunRollup) {
      const rollupRes = await runDomainRollupRefresh(sql, { workspaceId: parsed.workspaceId });
      rollupRan = Boolean(rollupRes?.success && rollupRes?.completed !== false && !rollupRes?.skipped);
      rollupMutated = rollupRan || Boolean(rollupRes?.success && Number(rollupRes?.workspaces_refreshed || 0) > 0);
    }
  }

  let whoisDue = 0;
  let adsDue = 0;
  let whoisDomains = [];
  let adsDomains = [];
  const useRollupSource = Boolean(rollupRan && parsed.folderId === null);

  if (parsed.mode !== 'rollup') {
    const collected = await collectDueDomainManifest(sql, {
      workspaceId: parsed.workspaceId,
      folderId: parsed.folderId,
      mode: parsed.mode,
      forceRefresh: parsed.forceRefresh,
      useRollupSource
    });
    whoisDue = collected.whoisDue;
    adsDue = collected.adsDue;
    whoisDomains = Number.isFinite(parsed.maxTotal) ? collected.whoisDomains.slice(0, parsed.maxTotal) : collected.whoisDomains;
    adsDomains = Number.isFinite(parsed.maxTotal) ? collected.adsDomains.slice(0, parsed.maxTotal) : collected.adsDomains;
  }

  const rawDue = parsed.mode === 'whois'
    ? whoisDue
    : (parsed.mode === 'ads' ? adsDue : Math.max(whoisDue, adsDue));
  const dueCount = Number.isFinite(parsed.maxTotal) ? Math.min(rawDue, parsed.maxTotal) : rawDue;
  const effEnv = parsed.env || process.env;
  const baseBudget = resolveFleetLaneBudget({
    workflow: 'domain_intel',
    triggerSource: parsed.triggerSource,
    env: effEnv
  });
  const shouldSyncOvernight = parsed.triggerSource === 'overnight' || dueCount > 0;
  const overnightSync = shouldSyncOvernight
    ? await syncStage0OvernightHeartbeatOrCap(sql, {
        stage: 'domain_intelligence', workflowFile: 'domain-intelligence.yml',
        triggerSource: parsed.triggerSource, workspaceScope: parsed.workspaceId ?? 'all',
        githubRunId: effEnv.GITHUB_RUN_ID || null, baseMaxShards: baseBudget.maxShards
      })
    : { maxShards: baseBudget.maxShards, capped: false };
  const budget = { ...baseBudget, maxShards: overnightSync.maxShards };
  const shardCount = computeDomainShardCount(dueCount, {
    triggerSource: parsed.triggerSource, maxShards: overnightSync.capped ? overnightSync.maxShards : null, env: effEnv
  });
  const shards = Array.from({ length: shardCount }, (_, idx) => ({
    worker_index: idx, worker_total: shardCount, shard_slot: idx + 1
  }));
  const hasWork = dueCount > 0 && shardCount > 0;
  let manifestKey = '';
  if (hasWork && (whoisDomains.length > 0 || adsDomains.length > 0)) {
    manifestKey = buildDomainManifestKey({ mode: parsed.mode, workspaceId: parsed.workspaceId, folderId: parsed.folderId });
    await saveDomainManifestSnapshot(sql, {
      key: manifestKey, mode: parsed.mode, workspaceId: parsed.workspaceId, folderId: parsed.folderId,
      whoisDomains, adsDomains, expectedShards: shardCount
    });
  }

  const githubOutputPath = effEnv?.GITHUB_OUTPUT || null;
  await writeGitHubOutput('has_work', hasWork ? 'true' : 'false', githubOutputPath);
  await writeGitHubOutput('due_count', String(dueCount), githubOutputPath);
  await writeGitHubOutput('whois_due', String(whoisDue), githubOutputPath);
  await writeGitHubOutput('ads_due', String(adsDue), githubOutputPath);
  await writeGitHubOutput('shard_count', String(shardCount), githubOutputPath);
  await writeGitHubOutput('shards', JSON.stringify(shards), githubOutputPath);
  await writeGitHubOutput('manifest_key', manifestKey, githubOutputPath);
  await writeGitHubOutput('rollup_ran', rollupRan ? 'true' : 'false', githubOutputPath);
  await writeGitHubOutput('rollup_mutated', rollupMutated ? 'true' : 'false', githubOutputPath);

  console.log(
    `[DomainEnrich:Plan] mode=${parsed.mode} ws=${parsed.workspaceId ?? 'all'} folder=${parsed.folderId ?? 'all'} ` +
    `trigger=${parsed.triggerSource} lane=${budget.lane} force=${parsed.forceRefresh} whoisDue=${whoisDue} adsDue=${adsDue} ` +
    `due=${dueCount} shards=${shardCount}/${budget.maxShards} manifest=${manifestKey || 'none'} rollupRan=${rollupRan} rollupMutated=${rollupMutated} useRollupSource=${useRollupSource}`
  );
  return { hasWork, dueCount, whoisDue, adsDue, shardCount, shards, manifestKey, lane: budget.lane, maxShards: budget.maxShards, rollupRan, rollupMutated, useRollupSource };
}

async function runDomainEnrich(argv = process.argv.slice(2), options = {}) {
  const env = options.env || process.env;
  const parsed = parseDomainEnrichArgs(argv, env);
  const poolMax = clampInt(env?.PG_POOL_MAX, 1, 1, 4);
  const sqlOptions = { max: poolMax, connection: { statement_timeout: 120000 } };

  return runFleetLifecycle(
    `domain-enrich-${parsed.plan ? 'plan' : parsed.mode}`,
    async ({ sql, signal }) => {
      if (parsed.plan) return await runDomainEnrichPlan(sql, parsed);
      const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
      if (!isTestEnv && parsed.mode !== 'rollup' && parsed.workerTotal > 1 && parsed.workerIndex > 0) {
        await sleepAbortable(Math.min(15000, parsed.workerIndex * 750), signal);
        if (signal?.aborted) return { aborted: true };
      }
      const deadlineMs = parsed.softWallClockMs > 0 ? (Date.now() + parsed.softWallClockMs) : null;
      let whoisCandidates = null;
      let adsCandidates = null;
      let usedManifest = false;
      if (parsed.manifestKey && parsed.mode !== 'rollup') {
        const snap = await loadDomainManifestSnapshot(sql, { key: parsed.manifestKey });
        if (snap) {
          usedManifest = true;
          whoisCandidates = sliceDomainsForShard(snap.whoisDomains, parsed.workerIndex, parsed.workerTotal);
          adsCandidates = sliceDomainsForShard(snap.adsDomains, parsed.workerIndex, parsed.workerTotal);
        }
      }
      const finalizeManifestIfUsed = async () => {
        if (!parsed.manifestKey || !usedManifest) return;
        try {
          await finalizeDomainManifestShard(sql, {
            key: parsed.manifestKey, workerIndex: parsed.workerIndex, workerTotal: parsed.workerTotal
          });
        } catch (err) {
          if (isFatalPgSqlError(err)) throw err;
          console.warn('[DomainEnrich] Manifest finalize warning:', redactSecrets(redactText(err?.message || String(err))));
        }
      };
      const commonOpts = {
        workspaceId: parsed.workspaceId,
        folderId: parsed.folderId,
        forceRefresh: parsed.forceRefresh,
        workerIndex: parsed.workerIndex,
        workerTotal: parsed.workerTotal,
        maxTotal: parsed.shardMaxTotal,
        deadlineMs,
        signal
      };
      const whoisOpts = { ...commonOpts, batchSize: parsed.whoisBatchSize, concurrency: parsed.whoisConcurrency, candidateDomains: whoisCandidates };
      const adsOpts = { ...commonOpts, batchSize: parsed.adsBatchSize, concurrency: parsed.adsConcurrency, candidateDomains: adsCandidates };
      const shardHasBudget = !Number.isFinite(parsed.shardMaxTotal) || parsed.shardMaxTotal > 0;

      try {
        if (parsed.mode === 'whois') {
          const out = shardHasBudget ? await runDomainWhoisEnrich(sql, whoisOpts) : { processed: 0, skipped: true };
          await finalizeManifestIfUsed();
          return out;
        }
        if (parsed.mode === 'ads') {
          const out = shardHasBudget ? await runDomainAdsEnrich(sql, adsOpts) : { processed: 0, detectedCounts: {}, skipped: true };
          await finalizeManifestIfUsed();
          return out;
        }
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
        await finalizeManifestIfUsed();
        return { whois, ads, rollup };
      } finally {
        await closeSafeExternalFetch().catch(() => {});
      }
    },
    {
      ...options,
      sqlOptions: options.sqlOptions ?? sqlOptions,
      worker: { workerIndex: parsed.workerIndex, workerTotal: parsed.workerTotal, defaultTotal: 1 },
      overnightHeartbeat: options.overnightHeartbeat === false
        ? false
        : {
            triggerSource: parsed.triggerSource,
            workspaceScope: parsed.workspaceId ?? 'all',
            ...(options.overnightHeartbeat && typeof options.overnightHeartbeat === 'object' ? options.overnightHeartbeat : {})
          },
      skipStartupJitter: true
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
