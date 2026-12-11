/**
 * scripts/lib/cluster-intel-runner.mjs
 *
 * Main CLI seed queue orchestration, auto-enrichment sweep, and leased crawl loop
 * extracted from `scripts/cluster-intelligence.mjs`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { CANONICAL_FINGERPRINT } from '../../src/core/pinterest/index.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';
import { getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
import {
  resolveDynamicFleetWorkerCount,
  writeGitHubOutput
} from './fleet-runner.mjs';
import {
  parseShardConfig,
  parseTargetPinIdsInput,
  mergePinGraphCrawlDepth,
  parseOptionalWorkspaceIdEnv,
  fetchDueOwnedClusterSeeds,
  fetchRecentlyCrawledOwnedSeeds,
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus,
  recordCampaignRelatedPins,
  evaluateSeedDedupBeforeCrawl
} from './cluster-intel-campaign.mjs';
import { crawlSeed } from './cluster-intel-crawl.mjs';
import { loadShardedCandidatesForSeed } from './cluster-intel-candidate-merge.mjs';
import {
  fetchDueWatchlistPinSeeds,
  finalizeCrawledSeedStaging,
  finalizeRelatedSeedStatuses
} from './cluster-intel-staging.mjs';

const VALID_CLUSTER_JOBS = new Set(['plan-crawl', 'crawl', 'plan-enrich', 'enrich', 'finalize', 'all']);

export function parseClusterJobMode(argv = process.argv, env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  const eq = args.find((a) => String(a).startsWith('--job='));
  const idx = args.indexOf('--job');
  const raw = String(
    (eq ? eq.slice('--job='.length) : (idx !== -1 && args[idx + 1] ? args[idx + 1] : '')) ||
    env?.RELATED_JOB ||
    'all'
  ).trim().toLowerCase();
  return VALID_CLUSTER_JOBS.has(raw) ? raw : 'all';
}

const DEFAULT_GUEST_HEADERS = Object.freeze({
  accept: 'application/json, text/javascript, */*, q=0.01',
  'accept-language': 'en-US,en;q=0.9',
  'user-agent': CANONICAL_FINGERPRINT.USER_AGENT,
  'x-app-version': CANONICAL_FINGERPRINT.APP_VERSION
});

async function markSeedLinkFailed(dbSql, link) {
  try {
    await markCampaignPinGraphSeedStatus(dbSql, {
      folderId: link.folder_id, workspaceId: link.workspace_id, seedPinId: link.pin_id, status: 'failed'
    });
  } catch (markErr) {
    console.warn(`[!] Failed marking campaign seed failed (${link.folder_id}/${link.pin_id}): ${redactSecrets(markErr?.message || String(markErr))}`);
    if (isFatalPgSqlError(markErr)) throw markErr;
  }
}

async function resolveSeedsQueue({
  sql, sqlWithRetry, crawlMode, workspaceFilterId, folderFilterId,
  rawIdsAll, shardIdx, shardTot, buildTargetPinSeeds,
  applySeedSharding = true, runStartedAt = null, includeRecentlyCrawled = false
}) {
  const effectiveShardTot = (shardTot !== null && !isNaN(shardTot) && shardTot > 0) ? shardTot : 20;
  const effShardIdx = applySeedSharding ? shardIdx : null;

  let rawIds = rawIdsAll;
  if (rawIdsAll.length > 0 && effShardIdx !== null) {
    rawIds = rawIdsAll.filter((_, idx) => (idx % effectiveShardTot) === effShardIdx);
    if (rawIds.length === 0) return { seeds: [], emptyForShard: true, effectiveShardTot };
  }

  if (rawIds.length > 0) {
    const chunkSize = 25;
    for (let i = 0; i < rawIds.length; i += chunkSize) {
      const chunk = rawIds.slice(i, i + chunkSize);
      await Promise.all(chunk.map((cleanId) => sqlWithRetry(() => sql`
        INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
        VALUES (${cleanId}, 'Target Pin Override', false, 0)
        ON CONFLICT (pin_id) DO NOTHING;
      `)));
    }
    const existing = await sqlWithRetry(() => sql`
      SELECT pin_id, label, is_competitor, velocity, last_crawled_at
      FROM cluster_seeds WHERE pin_id = ANY(${rawIds});
    `);
    const existingMap = new Map((existing || []).map((s) => [String(s.pin_id), s]));
    const matchedCampaignSeeds = crawlMode === 'watchlist_pins'
      ? []
      : await fetchQueuedCampaignPinGraphSeeds(sql, {
          pinIds: rawIds, workspaceId: workspaceFilterId, folderId: folderFilterId,
          includeAllStatuses: true, limit: Math.min(500, Math.max(20, rawIds.length * 5))
        });
    const campaignLinksByPin = new Map();
    for (const cs of matchedCampaignSeeds) {
      const list = campaignLinksByPin.get(cs.pin_id) || [];
      list.push(cs);
      campaignLinksByPin.set(cs.pin_id, list);
    }
    return {
      seeds: buildTargetPinSeeds(rawIds, { existingMap, campaignLinksByPin, workspaceFilterId, folderFilterId }),
      emptyForShard: false,
      effectiveShardTot
    };
  }

  if (crawlMode === 'watchlist_pins') {
    const seeds = await sqlWithRetry(() => fetchDueWatchlistPinSeeds(sql, {
      workspaceId: workspaceFilterId, shardIdx: effShardIdx, shardTotal: effectiveShardTot, limit: 200
    }));
    return { seeds, emptyForShard: effShardIdx !== null && seeds.length === 0, effectiveShardTot };
  }

  let seedsToProcess = [];
  if (workspaceFilterId === null && folderFilterId === null) {
    seedsToProcess = await sqlWithRetry(() => fetchDueOwnedClusterSeeds(sql, {
      shardIdx: effShardIdx, shardTotal: effectiveShardTot, limit: 200
    }));
    if (includeRecentlyCrawled && runStartedAt) {
      const recent = await sqlWithRetry(() => fetchRecentlyCrawledOwnedSeeds(sql, { runStartedAt, limit: 200 }));
      const seen = new Set(seedsToProcess.map((s) => String(s.pin_id)));
      for (const r of recent) {
        if (r?.pin_id && !seen.has(String(r.pin_id))) {
          seen.add(String(r.pin_id));
          seedsToProcess.push(r);
        }
      }
    }
  }

  const campaignSeeds = await fetchQueuedCampaignPinGraphSeeds(sql, {
    shardIdx: effShardIdx, shardTotal: effectiveShardTot,
    workspaceId: workspaceFilterId, folderId: folderFilterId, limit: 200
  });
  if (campaignSeeds.length > 0) {
    const existingByPin = new Map(seedsToProcess.map((s) => [String(s.pin_id), s]));
    for (const cs of campaignSeeds) {
      await sqlWithRetry(() => sql`
        INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
        VALUES (${cs.pin_id}, ${cs.label}, false, 0)
        ON CONFLICT (pin_id) DO NOTHING;
      `).catch((insErr) => { if (isFatalPgSqlError(insErr)) throw insErr; });
      const existingSeed = existingByPin.get(cs.pin_id);
      if (existingSeed) {
        existingSeed.campaign_links = [...(existingSeed.campaign_links || []), cs];
        existingSeed.workspace_id = existingSeed.workspace_id || cs.workspace_id;
        existingSeed.pin_graph_rules = mergePinGraphCrawlDepth(existingSeed.pin_graph_rules, cs.pin_graph_rules);
      } else {
        const wrapped = { ...cs, campaign_links: [cs] };
        existingByPin.set(cs.pin_id, wrapped);
        seedsToProcess.push(wrapped);
      }
    }
  }
  return { seeds: seedsToProcess, emptyForShard: effShardIdx !== null && seedsToProcess.length === 0, effectiveShardTot };
}

async function loadCachedWorkspaceSettings(sql, workspaceId, cache) {
  const wid = Number.isSafeInteger(Number(workspaceId)) && Number(workspaceId) > 0
    ? Number(workspaceId)
    : null;
  if (wid === null) return null;
  if (!cache.has(wid)) {
    const bundle = await getWorkspaceSettingsBundle(sql, wid, { includeCookieEnc: false }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      return null;
    });
    cache.set(wid, bundle?.wsSettings || null);
  }
  return cache.get(wid);
}

async function runJob2EnrichAndStage({
  sql, signal, dispatcher, targetSeeds, shardIdx, shardTot,
  workspaceFilterId, folderFilterId, enrichCandidatesWithPinMetrics
}) {
  const workerTotal = (shardTot !== null && !isNaN(shardTot) && shardTot > 0) ? shardTot : 1;
  const workerIndex = (shardIdx !== null && !isNaN(shardIdx) && shardIdx >= 0) ? shardIdx : 0;
  const wsSettingsCache = new Map();
  let failureCount = 0;

  for (const seed of targetSeeds) {
    if (signal?.aborted) break;
    const firstLinkWid = Array.isArray(seed.campaign_links)
      ? seed.campaign_links.map((l) => Number(l?.workspace_id)).find((id) => Number.isSafeInteger(id) && id > 0) ?? null
      : null;
    const wid = workspaceFilterId
      ?? (Number.isSafeInteger(Number(seed.workspace_id)) && Number(seed.workspace_id) > 0 ? Number(seed.workspace_id) : null)
      ?? firstLinkWid;
    const wsSettings = await loadCachedWorkspaceSettings(sql, wid, wsSettingsCache);

    await enrichCandidatesWithPinMetrics(seed.pin_id, DEFAULT_GUEST_HEADERS, null, {
      sql,
      signal,
      dispatcher,
      workerIndex,
      workerTotal,
      emptyAnnotationRetryEnabled: wsSettings?.empty_annotation_retry_enabled ?? true,
      emptyAnnotationRetryDays: wsSettings?.empty_annotation_retry_days ?? 7
    });

    const shardCandidates = await loadShardedCandidatesForSeed(sql, {
      pinId: seed.pin_id,
      workerIndex,
      workerTotal
    });
    if (shardCandidates.length === 0) continue;

    failureCount += await finalizeCrawledSeedStaging(sql, {
      seed,
      crawlRes: {
        totalCandidates: shardCandidates.length,
        candidates: shardCandidates,
        workspacePinGraphRules: wsSettings?.pin_graph_rules || seed.workspace_pin_graph_rules || null,
        aborted: Boolean(signal?.aborted),
        authFailed: false,
        rateLimited: false,
        failed: false
      },
      activeLinks: Array.isArray(seed.campaign_links) ? seed.campaign_links : [],
      workspaceFilterId,
      folderFilterId,
      markCampaignPinGraphSeedStatus,
      recordCampaignRelatedPins,
      markSeedLinkFailed,
      deferStatusMutation: true
    });
  }
  if (failureCount > 0) {
    throw new Error(`Related Pins Job-2 enrich/staging completed with ${failureCount} failure(s).`);
  }
}

/**
 * Main Cluster Intelligence Orchestrator
 * Supports `--job=plan-crawl | crawl | plan-enrich | enrich | finalize | all` (default `'all'`).
 */
export async function runClusterIntelligenceMain({
  getSql,
  sql,
  noRetrySql,
  sqlWithRetry,
  signal = null,
  dispatcher = null,
  enrichCandidatesWithPinMetrics,
  buildTargetPinSeeds,
  jobMode = parseClusterJobMode()
}) {
  console.log('=============================================================');
  console.log(`  Pinterest Algorithmic Arbitrage Engine (P2P · job=${jobMode})  `);
  console.log('=============================================================');

  getSql();

  const workspaceFilterId = parseOptionalWorkspaceIdEnv(process.env.WORKSPACE_ID);
  const folderFilterId = parseOptionalWorkspaceIdEnv(process.env.FOLDER_ID);
  const crawlMode = String(process.env.CRAWL_MODE || 'seed_deep').trim().toLowerCase();
  const forceRecrawl = ['true', '1'].includes(String(process.env.FORCE_RECRAWL || '').trim().toLowerCase());
  const runStartedAt = String(process.env.RUN_STARTED_AT || '').trim() || null;
  const { shardIdx, shardTot } = parseShardConfig();
  const rawIdsAll = parseTargetPinIdsInput();

  if (jobMode === 'plan-crawl') {
    const nowIso = new Date().toISOString();
    const { seeds } = await resolveSeedsQueue({
      sql, sqlWithRetry, crawlMode, workspaceFilterId, folderFilterId,
      rawIdsAll, shardIdx: null, shardTot: null, buildTargetPinSeeds, applySeedSharding: false
    });
    const seedCount = seeds.length;
    const maxPages = Math.max(1, Math.min(200, Number(process.env.MAX_PAGES) || 60));
    const shardCount = seedCount > 0
      ? resolveDynamicFleetWorkerCount({ itemCount: seedCount, effectivePinWorkload: seedCount * maxPages * 25, maxWorkers: Math.min(20, seedCount), env: { ...process.env, DYNAMIC_SHARD_SIZING: 'true' } })
      : 0;
    await writeGitHubOutput('has_seeds', seedCount > 0 ? 'true' : 'false');
    await writeGitHubOutput('shard_count', String(shardCount));
    await writeGitHubOutput('shards', JSON.stringify(Array.from({ length: shardCount }, (_, i) => i + 1)));
    await writeGitHubOutput('run_started_at', nowIso);
    console.log(`[plan-crawl] seeds=${seedCount}, shards=${shardCount}, run_started_at=${nowIso}`);
    return { seedCount, shardCount, runStartedAt: nowIso };
  }

  if (jobMode === 'plan-enrich') {
    const { seeds } = await resolveSeedsQueue({
      sql, sqlWithRetry, crawlMode, workspaceFilterId, folderFilterId,
      rawIdsAll, shardIdx: null, shardTot: null, buildTargetPinSeeds,
      applySeedSharding: false, runStartedAt, includeRecentlyCrawled: true
    });
    const seedIds = Array.from(new Set(seeds.map((s) => String(s.pin_id || '').trim()).filter(Boolean)));
    const rows = seedIds.length > 0
      ? await sqlWithRetry(() => sql`
          SELECT COUNT(DISTINCT cgn.candidate_pin_id)::int AS cnt
          FROM candidate_graph_nodes cgn
          LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
          WHERE cgn.seed_pin_id = ANY(${seedIds}::text[])
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
            AND COALESCE(ump.metadata->>'status', '') <> 'archived_404';
        `)
      : [];
    const candidateCount = Number(rows?.[0]?.cnt || 0);
    const enrichShardCount = candidateCount > 0
      ? resolveDynamicFleetWorkerCount({ itemCount: candidateCount, effectivePinWorkload: candidateCount, maxWorkers: 20, env: { ...process.env, DYNAMIC_SHARD_SIZING: 'true' } })
      : 0;
    await writeGitHubOutput('has_candidates', candidateCount > 0 ? 'true' : 'false');
    await writeGitHubOutput('enrich_shard_count', String(enrichShardCount));
    await writeGitHubOutput('enrich_shards', JSON.stringify(Array.from({ length: enrichShardCount }, (_, i) => i + 1)));
    console.log(`[plan-enrich] seeds=${seedIds.length}, candidates=${candidateCount}, enrich_shards=${enrichShardCount}`);
    return { seedCount: seedIds.length, candidateCount, enrichShardCount };
  }

  if (jobMode === 'enrich') {
    const { seeds } = await resolveSeedsQueue({
      sql, sqlWithRetry, crawlMode, workspaceFilterId, folderFilterId,
      rawIdsAll, shardIdx: null, shardTot: null, buildTargetPinSeeds,
      applySeedSharding: false, runStartedAt, includeRecentlyCrawled: true
    });
    if (seeds.length === 0) {
      console.log('[enrich] No target seeds to enrich/stage. Exiting cleanly.');
      return;
    }
    await runJob2EnrichAndStage({
      sql, signal, dispatcher, targetSeeds: seeds, shardIdx, shardTot,
      workspaceFilterId, folderFilterId, enrichCandidatesWithPinMetrics
    });
    console.log('[+] Related Pins Job-2 enrich & staging worker finished.');
    return;
  }

  if (jobMode === 'finalize') {
    const { seeds } = await resolveSeedsQueue({
      sql, sqlWithRetry, crawlMode, workspaceFilterId, folderFilterId,
      rawIdsAll, shardIdx: null, shardTot: null, buildTargetPinSeeds,
      applySeedSharding: false, runStartedAt, includeRecentlyCrawled: true
    });
    await finalizeRelatedSeedStatuses(sql, { seeds, workspaceFilterId, markCampaignPinGraphSeedStatus });
    console.log(`[finalize] Finalized status for ${seeds.length} seed(s).`);
    return;
  }

  const { seeds: seedsToProcess, emptyForShard, effectiveShardTot } = await resolveSeedsQueue({
    sql, sqlWithRetry, crawlMode, workspaceFilterId, folderFilterId,
    rawIdsAll, shardIdx, shardTot, buildTargetPinSeeds, applySeedSharding: true
  });
  if (emptyForShard) {
    console.log(`[+] Shard ${(shardIdx ?? 0) + 1}/${effectiveShardTot}: No seeds assigned. Exiting cleanly.`);
    return;
  }

  if (seedsToProcess.length === 0) {
    console.log('[+] All cluster seeds have fresh crawl timestamps.');
    if (jobMode === 'all') {
      try {
        const seedsNeedingEnrichment = await sqlWithRetry(() => sql`
          SELECT
            cgn.seed_pin_id,
            COALESCE(
              ${workspaceFilterId}::int,
              (SELECT cpgs.workspace_id FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id IN (cgn.seed_pin_id, 'seed:' || cgn.seed_pin_id) ORDER BY cpgs.created_at ASC LIMIT 1),
              (SELECT csp.workspace_id FROM competitor_seed_pins csp WHERE csp.pin_id = cgn.seed_pin_id ORDER BY csp.created_at ASC LIMIT 1),
              (SELECT ww.workspace_id FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND LOWER(ww.entity_key) = LOWER(cgn.seed_pin_id) ORDER BY ww.created_at ASC LIMIT 1),
              (SELECT ctp.workspace_id FROM campaign_tracked_pins ctp WHERE ctp.pin_id = cgn.seed_pin_id AND ctp.is_active = TRUE ORDER BY ctp.added_at ASC LIMIT 1)
            )::int AS workspace_id
          FROM candidate_graph_nodes cgn
          INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
          WHERE (cgn.repins IS NULL OR cgn.saves IS NULL)
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
            AND COALESCE(ump.metadata->>'status', '') <> 'archived_404'
            AND (${shardIdx}::int IS NULL OR ${shardModSql(sql, 'cgn.seed_pin_id', shardIdx ?? 0, effectiveShardTot)})
          GROUP BY cgn.seed_pin_id
          ORDER BY COUNT(*) DESC, cgn.seed_pin_id ASC;
        `);
        const wsSettingsCache = new Map();
        for (const row of (seedsNeedingEnrichment || [])) {
          if (signal?.aborted) break;
          const wid = workspaceFilterId
            ?? (Number.isSafeInteger(Number(row.workspace_id)) && Number(row.workspace_id) > 0 ? Number(row.workspace_id) : null);
          const wsSettings = await loadCachedWorkspaceSettings(sql, wid, wsSettingsCache);
          await enrichCandidatesWithPinMetrics(row.seed_pin_id, DEFAULT_GUEST_HEADERS, null, {
            sql,
            signal,
            dispatcher,
            emptyAnnotationRetryEnabled: wsSettings?.empty_annotation_retry_enabled ?? true,
            emptyAnnotationRetryDays: wsSettings?.empty_annotation_retry_days ?? 7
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
  let stagingFailureCount = 0;

  for (const seed of seedsToProcess) {
    if (signal?.aborted) break;
    const dedupOutcome = await evaluateSeedDedupBeforeCrawl(sql, seed, { forceRecrawl });
    if (dedupOutcome.skipHttpCrawl) continue;
    const activeLinks = dedupOutcome.linksNeedingCrawl;

    let leaseToken = null;
    let heartbeatTimer = null;
    try {
      const [leaseRow] = await sqlWithRetry(() => sql`
        UPDATE cluster_seeds
        SET crawl_lease_token = gen_random_uuid(),
            crawl_lease_until = NOW() + INTERVAL '15 minutes'
        WHERE pin_id = ${seed.pin_id}
          AND (crawl_lease_until IS NULL OR crawl_lease_until < NOW())
        RETURNING crawl_lease_token;
      `);
      leaseToken = leaseRow?.crawl_lease_token || null;
    } catch (lErr) {
      console.warn(`[RowLease] Warning acquiring lease for seed ${seed.pin_id}:`, redactSecrets(lErr?.message || String(lErr)));
      if (isFatalPgSqlError(lErr)) throw lErr;
    }
    if (!leaseToken) {
      console.log(`[RowLease] Seed pin ${seed.pin_id} is actively being crawled by a peer worker. Non-blocking skip.`);
      continue;
    }

    heartbeatTimer = setInterval(async () => {
      try {
        await sqlWithRetry(() => sql`
          UPDATE cluster_seeds SET crawl_lease_until = NOW() + INTERVAL '15 minutes'
          WHERE pin_id = ${seed.pin_id} AND crawl_lease_token = ${leaseToken};
        `);
      } catch (hbErr) {
        console.warn(`  [Heartbeat] Lease renewal warning for seed ${seed.pin_id}:`, redactSecrets(hbErr?.message || String(hbErr)));
      }
    }, 3 * 60 * 1000);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

    try {
      const crawlRes = await crawlSeed(sql, { ...seed, campaign_links: activeLinks }, {
        signal, dispatcher, sqlWithRetry, noRetrySql, authStateByWorkspace,
        skipEnrich: jobMode === 'crawl'
      });
      const wasAborted = Boolean(signal?.aborted);
      if (wasAborted && (!crawlRes || crawlRes.totalCandidates === 0)) continue;
      if (jobMode === 'crawl') {
        if (crawlRes?.cleanCompletion && crawlRes.totalCandidates === 0) {
          for (const link of activeLinks) {
            await markCampaignPinGraphSeedStatus(sql, { folderId: link.folder_id, workspaceId: link.workspace_id, seedPinId: link.pin_id, status: 'crawled' });
          }
        }
      } else {
        stagingFailureCount += await finalizeCrawledSeedStaging(sql, {
          seed, crawlRes, activeLinks, workspaceFilterId, folderFilterId,
          markCampaignPinGraphSeedStatus, recordCampaignRelatedPins, markSeedLinkFailed
        });
      }
    } catch (err) {
      console.error(`[-] Error crawling seed ${seed.pin_id}: ${redactSecrets(err?.message || String(err))}`);
      if (!signal?.aborted) {
        for (const link of activeLinks) await markSeedLinkFailed(sql, link);
      }
      if (isFatalPgSqlError(err)) throw err;
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (leaseToken) {
        await sqlWithRetry(() => sql`
          UPDATE cluster_seeds SET crawl_lease_token = NULL, crawl_lease_until = NULL
          WHERE pin_id = ${seed.pin_id} AND crawl_lease_token = ${leaseToken};
        `).catch((relErr) => console.warn('[RowLease] Release warning:', redactSecrets(relErr?.message || String(relErr))));
      }
    }
  }

  if (stagingFailureCount > 0) {
    throw new Error(`Cluster intelligence completed with ${stagingFailureCount} DB/staging failure(s).`);
  }
  console.log('\n[+] Cluster intelligence run finished.');
}
