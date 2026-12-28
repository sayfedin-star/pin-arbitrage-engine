/**
 * scripts/lib/cluster-intel-runner.mjs
 *
 * Main CLI seed queue orchestration, auto-enrichment sweep, and leased crawl loop
 * extracted from `scripts/cluster-intelligence.mjs`.
 */

import crypto from 'node:crypto';
import { sleepAbortable } from '../../src/utils.mjs';
import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { CANONICAL_FINGERPRINT } from '../../src/core/pinterest/index.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';
import { WORKSPACE_OPERATIONAL_DEFAULTS } from '../../src/modules/workspaces/context.mjs';
import { clampInt, parseBoolFlag, resolveOptionAShardCount, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { resolveFleetLaneBudget } from '../../src/lib/fleet-lane-budget.mjs';
import { syncStage0OvernightHeartbeatOrCap } from '../../src/modules/overnight/overnight-collision-guard.mjs';
import { parseCliFlags, writeGitHubOutput } from './fleet-runner.mjs';
import { parseShardConfig, parseTargetPinIdsInput, parseOptionalWorkspaceIdEnv, markCampaignPinGraphSeedStatus, recordCampaignRelatedPins, evaluateSeedDedupBeforeCrawl } from './cluster-intel-campaign.mjs';
import { crawlSeed } from './cluster-intel-crawl.mjs';
import { loadShardedCandidatesForSeed } from './cluster-intel-candidate-merge.mjs';
import { finalizeCrawledSeedStaging, finalizeRelatedSeedStatuses } from './cluster-intel-staging.mjs';
import { markSeedLinkFailed, resolveSeedsQueue, loadCachedWorkspaceSettings, parseDispatchLeaseToken, claimSeedCrawlLease, releaseSeedCrawlLeases, resolveRelatedCrawlCookieCap } from './cluster-intel-seeds-queue.mjs';

const VALID_CLUSTER_JOBS = new Set(['plan-crawl', 'crawl', 'plan-enrich', 'enrich', 'finalize', 'all']);
const RELATED_MANIFEST_CACHE_KIND = 'related_pins_manifest';
const RELATED_CRAWL_SOFT_WALL_CLOCK_MS = 50 * 60 * 1000;
const RELATED_ENRICH_SOFT_WALL_CLOCK_MS = 35 * 60 * 1000;
const RELATED_SHARD_PINRESOURCE_CEILING = 400;
const RELATED_SEED_PINRESOURCE_DEFAULT = 80;
const isTestEnv = () => process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);

async function saveRelatedSeedManifest(sql, { crawlMode, workspaceFilterId, folderFilterId, pinIds = [], seeds = [] }) {
  const cleanIds = [...new Set((Array.isArray(pinIds) ? pinIds : []).map((id) => String(id || '').trim()).filter((id) => /^\d{10,30}$/.test(id)))];
  if (typeof sql !== 'function' || cleanIds.length === 0) return '';
  const workspaceByPin = {};
  for (const s of (Array.isArray(seeds) ? seeds : [])) {
    const pid = String(s?.pin_id || '').trim();
    const wid = toPositiveIntOrNull(s?.workspace_id)
      ?? (Array.isArray(s?.campaign_links) ? s.campaign_links.map((l) => toPositiveIntOrNull(l?.workspace_id)).find((id) => id !== null) ?? null : null);
    if (/^\d{10,30}$/.test(pid) && wid !== null && workspaceByPin[pid] === undefined) workspaceByPin[pid] = wid;
  }
  const scopeTag = folderFilterId ? `f${folderFilterId}` : (workspaceFilterId ? `w${workspaceFilterId}` : 'all');
  const key = `related-manifest:${String(crawlMode || 'seed_deep')}:${scopeTag}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`.slice(0, 255);
  const payload = {
    version: 1, crawl_mode: crawlMode, count: cleanIds.length, pin_ids: cleanIds,
    ...(Object.keys(workspaceByPin).length > 0 ? { workspace_by_pin: workspaceByPin } : {}),
    created_at: new Date().toISOString()
  };
  await sql`INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${RELATED_MANIFEST_CACHE_KIND}, 'GL', ${key}, ${jsonbParam(sql, payload)}, NOW() + INTERVAL '6 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();`;
  return key;
}

async function loadRelatedSeedManifest(sql, manifestKey = '') {
  const cleanKey = String(manifestKey || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) return null;
  const rows = await sql`SELECT payload FROM trends_cache WHERE cache_kind = ${RELATED_MANIFEST_CACHE_KIND} AND country = 'GL' AND filter_key = ${cleanKey} AND expires_at > NOW() LIMIT 1;`;
  const payload = Array.isArray(rows) ? rows[0]?.payload : null;
  const ids = Array.isArray(payload?.pin_ids) ? payload.pin_ids.map((id) => String(id || '').trim()).filter((id) => /^\d{10,30}$/.test(id)) : null;
  if (!ids || ids.length === 0) return null;
  const workspaceByPin = payload?.workspace_by_pin && typeof payload.workspace_by_pin === 'object' ? payload.workspace_by_pin : null;
  return { pinIds: ids, workspaceByPin };
}

export function parseClusterJobMode(argv = process.argv, env = process.env) {
  const { flags } = parseCliFlags(Array.isArray(argv) ? argv : []);
  const raw = String(flags.job || env?.RELATED_JOB || 'all').trim().toLowerCase();
  return VALID_CLUSTER_JOBS.has(raw) ? raw : 'all';
}

const DEFAULT_GUEST_HEADERS = Object.freeze({
  accept: 'application/json, text/javascript, */*, q=0.01', 'accept-language': 'en-US,en;q=0.9',
  'user-agent': CANONICAL_FINGERPRINT.USER_AGENT, 'x-app-version': CANONICAL_FINGERPRINT.APP_VERSION
});

async function runJob2EnrichAndStage({
  sql, signal, deadlineMs = null, dispatcher, targetSeeds, shardIdx, shardTot,
  workspaceFilterId, folderFilterId, enrichCandidatesWithPinMetrics
}) {
  const workerTotal = (shardTot !== null && !Number.isNaN(shardTot) && shardTot > 0) ? shardTot : 1;
  const workerIndex = (shardIdx !== null && !Number.isNaN(shardIdx) && shardIdx >= 0) ? shardIdx : 0;
  const wsSettingsCache = new Map();
  const shardFallbackBudget = { remaining: RELATED_SHARD_PINRESOURCE_CEILING };
  let failureCount = 0;

  for (const seed of targetSeeds) {
    if (signal?.aborted || (deadlineMs && Date.now() >= deadlineMs)) break;
    const firstLinkWid = Array.isArray(seed.campaign_links)
      ? seed.campaign_links.map((l) => toPositiveIntOrNull(l?.workspace_id)).find((id) => id !== null) ?? null
      : null;
    const wid = workspaceFilterId ?? toPositiveIntOrNull(seed.workspace_id) ?? firstLinkWid;
    const wsSettings = await loadCachedWorkspaceSettings(sql, wid, wsSettingsCache);
    await enrichCandidatesWithPinMetrics(seed.pin_id, DEFAULT_GUEST_HEADERS, null, {
      sql, signal, dispatcher, workerIndex, workerTotal,
      maxFallbackCalls: RELATED_SEED_PINRESOURCE_DEFAULT, shardFallbackBudget,
      emptyAnnotationRetryEnabled: WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_enabled,
      emptyAnnotationRetryDays: WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_days
    });

    const shardCandidates = await loadShardedCandidatesForSeed(sql, { pinId: seed.pin_id, workerIndex, workerTotal });
    if (shardCandidates.length === 0) continue;

    failureCount += await finalizeCrawledSeedStaging(sql, {
      seed,
      crawlRes: {
        totalCandidates: shardCandidates.length, candidates: shardCandidates,
        workspacePinGraphRules: wsSettings?.pin_graph_rules || seed.workspace_pin_graph_rules || null,
        aborted: Boolean(signal?.aborted), authFailed: false, rateLimited: false, failed: false
      },
      activeLinks: Array.isArray(seed.campaign_links) ? seed.campaign_links : [],
      workspaceFilterId, folderFilterId,
      markCampaignPinGraphSeedStatus, recordCampaignRelatedPins, markSeedLinkFailed, deferStatusMutation: true
    });
  }
  if (failureCount > 0) throw new Error(`Related Pins Job-2 enrich/staging completed with ${failureCount} failure(s).`);
}

/**
 * Main Cluster Intelligence Orchestrator
 * Supports `--job=plan-crawl | crawl | plan-enrich | enrich | finalize | all` (default `'all'`).
 */
export async function runClusterIntelligenceMain({
  getSql, sql, sqlWithRetry, signal = null, dispatcher = null,
  enrichCandidatesWithPinMetrics, buildTargetPinSeeds, jobMode = parseClusterJobMode(),
  dispatchLeaseToken = null, leaseRenewIntervalMs = 3 * 60 * 1000, maxConsecutiveLeaseFailures = 2, crawlSeedFn = crawlSeed
}) {
  console.log(`=== Pinterest Algorithmic Arbitrage Engine (P2P · job=${jobMode}) ===`);
  getSql();

  const workspaceFilterId = parseOptionalWorkspaceIdEnv(process.env.WORKSPACE_ID);
  const folderFilterId = parseOptionalWorkspaceIdEnv(process.env.FOLDER_ID);
  const crawlMode = String(process.env.CRAWL_MODE || 'seed_deep').trim().toLowerCase();
  const forceRecrawl = parseBoolFlag(process.env.FORCE_RECRAWL, false);
  const runStartedAt = String(process.env.RUN_STARTED_AT || '').trim() || null;
  const manifestKeyInput = String(process.env.MANIFEST_KEY || '').trim();
  const callerLeaseToken = parseDispatchLeaseToken(dispatchLeaseToken, process.argv, process.env);
  const { shardIdx, shardTot } = parseShardConfig();
  let rawIdsAll = parseTargetPinIdsInput();
  let manifestWorkspaceByPin = null;
  let loadedFromManifest = false;
  if (manifestKeyInput && jobMode !== 'plan-crawl') {
    const snap = await loadRelatedSeedManifest(sql, manifestKeyInput).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      return null;
    });
    if (Array.isArray(snap?.pinIds) && snap.pinIds.length > 0) {
      rawIdsAll = snap.pinIds;
      manifestWorkspaceByPin = snap.workspaceByPin || null;
      loadedFromManifest = true;
    }
  }
  const laneBudget = resolveFleetLaneBudget({ workflow: 'related_pins', crawlMode, triggerSource: process.env.TRIGGER_SOURCE || '', env: process.env });
  const resolvePlanMaxShards = async (baseMax, hasWork) => {
    const trig = String(process.env.TRIGGER_SOURCE || '').trim().toLowerCase();
    if (!hasWork && trig !== 'overnight') return baseMax;
    const sync = await syncStage0OvernightHeartbeatOrCap(sql, { stage: 'related_pins', workflowFile: 'related-pins-crawler.yml', triggerSource: trig, workspaceScope: workspaceFilterId ?? 'all', githubRunId: process.env.GITHUB_RUN_ID || null, baseMaxShards: baseMax });
    return sync.maxShards;
  };
  const defaultSoftWallMs = jobMode === 'enrich' ? RELATED_ENRICH_SOFT_WALL_CLOCK_MS : RELATED_CRAWL_SOFT_WALL_CLOCK_MS;
  const softWallClockMs = clampInt(process.env.RELATED_SOFT_WALL_CLOCK_MS ?? process.env.SOFT_WALL_CLOCK_MS, defaultSoftWallMs, 1000, 120 * 60 * 1000);
  const deadlineMs = softWallClockMs > 0 ? (Date.now() + softWallClockMs) : null;

  const resolveQueue = (overrides = {}) => resolveSeedsQueue({
    sql, sqlWithRetry, crawlMode, workspaceFilterId, folderFilterId, rawIdsAll,
    shardIdx: null, shardTot: null, buildTargetPinSeeds, applySeedSharding: false, runStartedAt, includeRecentlyCrawled: true,
    manifestWorkspaceByPin, dispatchLeaseToken: loadedFromManifest ? null : callerLeaseToken,
    ...overrides
  });

  const emitShardPlan = async (flagKey, countKey, shardsKey, count, shardCount, extra = null) => {
    const safeShards = count > 0 ? Math.max(0, Math.floor(Number(shardCount) || 0)) : 0;
    await writeGitHubOutput(flagKey, count > 0 && safeShards > 0 ? 'true' : 'false');
    await writeGitHubOutput(countKey, String(safeShards));
    await writeGitHubOutput(shardsKey, JSON.stringify(Array.from({ length: safeShards }, (_, i) => i + 1)));
    if (extra) for (const [k, v] of Object.entries(extra)) await writeGitHubOutput(k, String(v));
    return safeShards;
  };

  if (jobMode === 'plan-crawl') {
    const nowIso = new Date().toISOString();
    const { seeds } = await resolveQueue({ includeRecentlyCrawled: forceRecrawl, runStartedAt: forceRecrawl ? new Date(0).toISOString() : null });
    const seedCount = seeds.length;
    const manifestKey = seedCount > 0 ? await saveRelatedSeedManifest(sql, { crawlMode, workspaceFilterId, folderFilterId, pinIds: seeds.map((s) => s.pin_id), seeds }) : '';
    const planMaxShards = await resolvePlanMaxShards(laneBudget.maxShards, seedCount > 0);
    const crawlMaxShards = seedCount > 0 ? await resolveRelatedCrawlCookieCap(sql, { plannedMax: planMaxShards, workspaceFilterId, seeds }) : planMaxShards;
    const plannedCrawlShards = seedCount > 0 ? Math.min(seedCount, crawlMaxShards) : 0;
    const shardCount = await emitShardPlan('has_seeds', 'shard_count', 'shards', seedCount, plannedCrawlShards, { run_started_at: nowIso, manifest_key: manifestKey });
    console.log(`[plan-crawl] lane=${laneBudget.lane} maxShards=${crawlMaxShards}/${planMaxShards} seeds=${seedCount}, shards=${shardCount}, manifest=${manifestKey || 'none'}, run_started_at=${nowIso}`);
    return { seedCount, shardCount, lane: laneBudget.lane, maxShards: crawlMaxShards, laneMaxShards: planMaxShards, manifestKey, runStartedAt: nowIso };
  }

  if (jobMode === 'plan-enrich') {
    const { seeds } = await resolveQueue();
    const seedIds = Array.from(new Set(seeds.map((s) => String(s.pin_id || '').trim()).filter(Boolean)));
    const rows = seedIds.length > 0
      ? await sqlWithRetry(() => sql`
          SELECT COUNT(DISTINCT cgn.candidate_pin_id)::int AS cnt FROM candidate_graph_nodes cgn
          LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
          WHERE cgn.seed_pin_id = ANY(${seedIds}::text[]) AND (ump.pin_id IS NULL OR ${liveMasterPinPredicateSql(sql, 'ump')});`)
      : [];
    const candidateCount = Number(rows?.[0]?.cnt || 0);
    const enrichMaxShards = await resolvePlanMaxShards(laneBudget.maxShards, candidateCount > 0);
    const plannedEnrichShards = resolveOptionAShardCount({ workload: candidateCount, itemsPerShard: 1000, minFloorThreshold: 500, minShards: 1, maxShards: enrichMaxShards, snapToDivisorsOf20: true });
    const enrichShardCount = await emitShardPlan('has_candidates', 'enrich_shard_count', 'enrich_shards', candidateCount, plannedEnrichShards);
    console.log(`[plan-enrich] lane=${laneBudget.lane} maxShards=${enrichMaxShards} seeds=${seedIds.length}, candidates=${candidateCount}, enrich_shards=${enrichShardCount}`);
    return { seedCount: seedIds.length, candidateCount, enrichShardCount, lane: laneBudget.lane, maxShards: enrichMaxShards };
  }

  if (jobMode === 'enrich' || jobMode === 'finalize') {
    const { seeds } = await resolveQueue();
    if (jobMode === 'finalize') {
      let finErr = null;
      try { await finalizeRelatedSeedStatuses(sql, { seeds, workspaceFilterId, runStartedAt, markCampaignPinGraphSeedStatus }); } catch (e) { finErr = e; }
      if (callerLeaseToken && seeds.length > 0) await releaseSeedCrawlLeases(sql, { sqlWithRetry, pinIds: seeds.map((s) => s.pin_id), leaseToken: callerLeaseToken, context: 'Finalize pre-lease cleanup' }).catch((e) => { if (isFatalPgSqlError(e) && !finErr) finErr = e; });
      if (finErr) throw finErr;
      console.log(`[finalize] Finalized status for ${seeds.length} seed(s).`);
      return;
    }
    if (seeds.length === 0) { console.log('[enrich] No target seeds to enrich/stage. Exiting cleanly.'); return; }
    if (!isTestEnv() && shardTot > 1 && shardIdx > 0) await sleepAbortable(Math.min(15000, shardIdx * 750), signal);
    if (signal?.aborted) return;
    await runJob2EnrichAndStage({ sql, signal, deadlineMs, dispatcher, targetSeeds: seeds, shardIdx, shardTot, workspaceFilterId, folderFilterId, enrichCandidatesWithPinMetrics });
    console.log('[+] Related Pins Job-2 enrich & staging worker finished.');
    return;
  }

  const { seeds: seedsToProcess, emptyForShard, effectiveShardTot } = await resolveQueue({
    shardIdx, shardTot, applySeedSharding: true, includeRecentlyCrawled: forceRecrawl, runStartedAt: forceRecrawl ? new Date(0).toISOString() : null
  });
  if (emptyForShard) { console.log(`[+] Shard ${(shardIdx ?? 0) + 1}/${effectiveShardTot}: No seeds assigned. Exiting cleanly.`); return; }

  if (seedsToProcess.length === 0) {
    console.log('[+] All cluster seeds have fresh crawl timestamps.');
    if (jobMode === 'all') {
      try {
        const seedsNeedingEnrichment = await sqlWithRetry(() => sql`
          SELECT cgn.seed_pin_id,
            COALESCE(
              ${workspaceFilterId}::int,
              (SELECT cpgs.workspace_id FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cgn.seed_pin_id ORDER BY cpgs.created_at ASC LIMIT 1),
              (SELECT ww.workspace_id FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND ww.entity_key = cgn.seed_pin_id ORDER BY ww.created_at ASC LIMIT 1),
              (SELECT ctp.workspace_id FROM campaign_tracked_pins ctp WHERE ctp.pin_id = cgn.seed_pin_id AND ctp.is_active = TRUE ORDER BY ctp.added_at ASC LIMIT 1),
              (SELECT ksp.workspace_id FROM keyword_serp_positions ksp WHERE ksp.pin_id = cgn.seed_pin_id AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id) AND (EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id) OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ksp.workspace_id)) ORDER BY ksp.first_seen_at ASC LIMIT 1),
              (SELECT wnp.workspace_id FROM workspace_newborn_pins wnp WHERE wnp.pin_id = cgn.seed_pin_id AND wnp.stage <> 'discarded' ORDER BY wnp.first_seen_at ASC LIMIT 1),
              (SELECT wctp.workspace_id FROM workspace_creator_tracked_pins wctp WHERE wctp.pin_id = cgn.seed_pin_id AND wctp.is_active = TRUE ORDER BY wctp.enrolled_at ASC LIMIT 1),
              (SELECT fci.workspace_id FROM competitor_board_pins cbp_f JOIN folder_competitor_items fci ON fci.competitor_id = cbp_f.competitor_id AND fci.tracking_mode = 'full_sweep' AND fci.is_active = TRUE WHERE cbp_f.pin_id = cgn.seed_pin_id ORDER BY fci.added_at ASC LIMIT 1),
              (SELECT ww_c.workspace_id FROM competitor_board_pins cbp_w JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id JOIN workspace_watchlist ww_c ON ww_c.entity_type = 'creator' AND ww_c.sweep_mode = 'full_sweep' AND ww_c.is_paused = FALSE AND ww_c.entity_key = cp_w.username WHERE cbp_w.pin_id = cgn.seed_pin_id ORDER BY ww_c.created_at ASC LIMIT 1)
            )::int AS workspace_id
          FROM candidate_graph_nodes cgn
          INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
          WHERE (cgn.repins IS NULL OR cgn.saves IS NULL) AND (ump.pin_id IS NULL OR ${liveMasterPinPredicateSql(sql, 'ump')})
            AND (${shardIdx}::int IS NULL OR ${shardModSql(sql, 'cgn.seed_pin_id', shardIdx ?? 0, effectiveShardTot)})
          GROUP BY cgn.seed_pin_id ORDER BY COUNT(*) DESC, cgn.seed_pin_id ASC;`);
        const shardFallbackBudget = { remaining: RELATED_SHARD_PINRESOURCE_CEILING };
        for (const row of (seedsNeedingEnrichment || [])) {
          if (signal?.aborted) break;
          await enrichCandidatesWithPinMetrics(row.seed_pin_id, DEFAULT_GUEST_HEADERS, null, {
            sql, signal, dispatcher, maxFallbackCalls: RELATED_SEED_PINRESOURCE_DEFAULT, shardFallbackBudget,
            emptyAnnotationRetryEnabled: WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_enabled,
            emptyAnnotationRetryDays: WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_days
          });
        }
      } catch (e) {
        console.warn('[!] Auto-enrichment sweep error:', redactSecrets(e?.message || String(e)));
        if (isFatalPgSqlError(e)) throw e;
      }
    }
    return;
  }

  console.log(`[+] Found ${seedsToProcess.length} seed(s) queued for crawling (job=${jobMode}).`);
  const authStateByWorkspace = new Map();
  const poolSessionByWorkspace = new Map();
  const handledPinIds = new Set();
  let stagingFailureCount = 0;
  let flushFatalErr = null;

  try {
  if (!isTestEnv() && effectiveShardTot > 1 && (shardIdx ?? 0) > 0) {
    await sleepAbortable(Math.min(15000, (shardIdx ?? 0) * 750), signal);
    if (signal?.aborted) return;
  }
  for (const seed of seedsToProcess) {
    if (signal?.aborted) break;
    if (deadlineMs && Date.now() >= deadlineMs) {
      console.warn('[!] Soft wall-clock budget reached in Related Pins crawl loop — exiting cleanly.');
      break;
    }
    const dedupOutcome = await evaluateSeedDedupBeforeCrawl(sql, seed, { forceRecrawl });
    if (dedupOutcome.skipHttpCrawl) {
      if (callerLeaseToken) await releaseSeedCrawlLeases(sql, { sqlWithRetry, pinIds: [seed.pin_id], leaseToken: callerLeaseToken, context: 'Dedup pre-lease release' });
      handledPinIds.add(String(seed.pin_id));
      continue;
    }
    const activeLinks = dedupOutcome.linksNeedingCrawl;

    let heartbeatTimer = null;
    const leaseToken = await claimSeedCrawlLease(sql, { sqlWithRetry, pinId: seed.pin_id, callerLeaseToken });
    if (!leaseToken) {
      console.log(`[RowLease] Seed pin ${seed.pin_id} is actively being crawled by a peer worker. Non-blocking skip.`);
      continue;
    }
    handledPinIds.add(String(seed.pin_id));

    const effectiveRenewMs = Math.max(5, Math.trunc(Number(leaseRenewIntervalMs) || (3 * 60 * 1000)));
    const effectiveMaxLeaseFails = Math.max(1, Math.trunc(Number(maxConsecutiveLeaseFailures) || 2));
    const leaseAbortCtrl = new AbortController();
    const onOuterAbort = () => { if (!leaseAbortCtrl.signal.aborted) leaseAbortCtrl.abort(signal?.reason); };
    if (signal?.aborted) leaseAbortCtrl.abort(signal.reason);
    else signal?.addEventListener?.('abort', onOuterAbort, { once: true });

    let renewing = false;
    let consecutiveLeaseFailures = 0;
    let leaseAborted = false;
    let crawlFinished = false;
    const abortLease = (reasonMsg) => {
      if (leaseAborted || crawlFinished) return;
      leaseAborted = true;
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      console.warn(`  [Heartbeat] Aborting crawl for seed ${seed.pin_id}: ${reasonMsg}`);
      if (!leaseAbortCtrl.signal.aborted) {
        leaseAbortCtrl.abort(Object.assign(new Error(reasonMsg), { name: 'AbortError', code: 'LEASE_LOST' }));
      }
    };

    heartbeatTimer = setInterval(async () => {
      if (renewing || crawlFinished || leaseAborted || leaseAbortCtrl.signal.aborted) return;
      renewing = true;
      try {
        const renewRes = await sqlWithRetry(() => sql`
          UPDATE cluster_seeds SET crawl_lease_until = NOW() + INTERVAL '15 minutes'
          WHERE pin_id = ${seed.pin_id} AND crawl_lease_token = ${leaseToken}
          RETURNING crawl_lease_token;`);
        if (crawlFinished) return;
        const leaseLost = renewRes?.renewed === false
          || (Array.isArray(renewRes) && (renewRes.length === 0 || renewRes[0]?.renewed === false));
        if (leaseLost) { abortLease('lease lost (token no longer owned)'); return; }
        consecutiveLeaseFailures = 0;
      } catch (hbErr) {
        if (crawlFinished) return;
        consecutiveLeaseFailures += 1;
        console.warn(`  [Heartbeat] Lease renewal warning for seed ${seed.pin_id} (${consecutiveLeaseFailures}/${effectiveMaxLeaseFails}):`, redactSecrets(hbErr?.message || String(hbErr)));
        if (isFatalPgSqlError(hbErr) || consecutiveLeaseFailures >= effectiveMaxLeaseFails) {
          abortLease(`lease renewal failed ${consecutiveLeaseFailures} consecutive time(s)`);
        }
      } finally {
        renewing = false;
      }
    }, effectiveRenewMs);
    heartbeatTimer.unref?.();

    try {
      const crawlRes = await crawlSeedFn(sql, { ...seed, campaign_links: activeLinks }, {
        signal: leaseAbortCtrl.signal, dispatcher, sqlWithRetry, authStateByWorkspace, poolSessionByWorkspace,
        shardIndex: shardIdx ?? 0, shardTotal: (shardTot !== null && !Number.isNaN(shardTot) && shardTot > 0) ? shardTot : 1, skipEnrich: jobMode === 'crawl'
      });
      if (leaseAborted || ((signal?.aborted || leaseAbortCtrl.signal.aborted) && (!crawlRes || crawlRes.totalCandidates === 0))) continue;
      if (jobMode === 'crawl') {
        if (crawlRes?.failed || crawlRes?.authFailed || crawlRes?.rateLimited) { for (const link of activeLinks) await markSeedLinkFailed(sql, link); }
        else if (crawlRes?.cleanCompletion && crawlRes.totalCandidates === 0) {
          for (const link of activeLinks) await markCampaignPinGraphSeedStatus(sql, { folderId: link.folder_id, workspaceId: link.workspace_id, seedPinId: link.pin_id, status: 'crawled' });
        }
      } else {
        stagingFailureCount += await finalizeCrawledSeedStaging(sql, {
          seed, crawlRes, activeLinks, workspaceFilterId, folderFilterId,
          markCampaignPinGraphSeedStatus, recordCampaignRelatedPins, markSeedLinkFailed
        });
      }
    } catch (err) {
      console.error(`[-] Error crawling seed ${seed.pin_id}: ${redactSecrets(err?.message || String(err))}`);
      if (!signal?.aborted && !leaseAbortCtrl.signal.aborted) { for (const link of activeLinks) await markSeedLinkFailed(sql, link); }
      if (isFatalPgSqlError(err)) throw err;
    } finally {
      crawlFinished = true;
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      signal?.removeEventListener?.('abort', onOuterAbort);
      if (leaseToken) await releaseSeedCrawlLeases(sql, { sqlWithRetry, pinIds: [seed.pin_id], leaseToken, context: 'Release' });
    }
  }
  } finally {
    if (callerLeaseToken) {
      const remainingPinIds = seedsToProcess.map((s) => String(s?.pin_id || '').trim()).filter((pid) => pid && !handledPinIds.has(pid));
      if (remainingPinIds.length > 0) {
        await releaseSeedCrawlLeases(sql, { sqlWithRetry, pinIds: remainingPinIds, leaseToken: callerLeaseToken, context: 'Pre-lease cleanup' })
          .catch((err) => { if (isFatalPgSqlError(err) && !flushFatalErr) flushFatalErr = err; });
      }
    }
    for (const session of poolSessionByWorkspace.values()) {
      await session.flushTelemetry().catch((err) => { if (isFatalPgSqlError(err) && !flushFatalErr) flushFatalErr = err; });
    }
  }
  if (flushFatalErr) throw flushFatalErr;
  if (stagingFailureCount > 0) throw new Error(`Cluster intelligence completed with ${stagingFailureCount} DB/staging failure(s).`);
  console.log('\n[+] Cluster intelligence run finished.');
}
