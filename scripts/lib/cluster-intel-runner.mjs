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
import {
  parseShardConfig,
  parseTargetPinIdsInput,
  mergePinGraphCrawlDepth,
  parseOptionalWorkspaceIdEnv,
  fetchDueOwnedClusterSeeds,
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus,
  recordCampaignRelatedPins,
  evaluateSeedDedupBeforeCrawl
} from './cluster-intel-campaign.mjs';
import { crawlSeed } from './cluster-intel-crawl.mjs';
import {
  fetchDueWatchlistPinSeeds,
  finalizeCrawledSeedStaging
} from './cluster-intel-staging.mjs';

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

/**
 * Main Cluster Intelligence Orchestrator
 */
export async function runClusterIntelligenceMain({
  getSql,
  sql,
  noRetrySql,
  sqlWithRetry,
  signal = null,
  dispatcher = null,
  enrichCandidatesWithPinMetrics,
  buildTargetPinSeeds
}) {
  console.log('=============================================================');
  console.log('  Pinterest Algorithmic Arbitrage Engine (P2P Cluster Core)  ');
  console.log('=============================================================');

  getSql();

  const workspaceFilterId = parseOptionalWorkspaceIdEnv(process.env.WORKSPACE_ID);
  const folderFilterId = parseOptionalWorkspaceIdEnv(process.env.FOLDER_ID);
  const crawlMode = String(process.env.CRAWL_MODE || 'seed_deep').trim().toLowerCase();
  if (workspaceFilterId !== null) {
    console.log(`[*] Workspace filter active: WORKSPACE_ID=${workspaceFilterId}`);
  }
  const forceRecrawl = ['true', '1'].includes(String(process.env.FORCE_RECRAWL || '').trim().toLowerCase());

  let seedsToProcess = [];
  const { shardIdx, shardTot } = parseShardConfig();
  const rawIdsAll = parseTargetPinIdsInput();

  let rawIds = rawIdsAll;
  if (rawIdsAll.length > 0 && shardIdx !== null) {
    const effectiveTotal = (shardTot && shardTot > 0) ? shardTot : 20;
    rawIds = rawIdsAll.filter((_, idx) => (idx % effectiveTotal) === shardIdx);
    if (rawIds.length === 0) {
      console.log(`[+] Target pin override (${rawIdsAll.length} seed(s)) assigned to other runners; runner ${shardIdx + 1}/${effectiveTotal} exiting cleanly.`);
      return;
    }
  }

  if (rawIds.length > 0) {
    console.log(`[*] Target pin(s) override specified (${rawIds.length}): ${rawIds.join(', ')}`);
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
      FROM cluster_seeds
      WHERE pin_id = ANY(${rawIds});
    `);

    const existingMap = new Map((existing || []).map((s) => [String(s.pin_id), s]));
    const matchedCampaignSeeds = crawlMode === 'watchlist_pins'
      ? []
      : await fetchQueuedCampaignPinGraphSeeds(sql, {
          pinIds: rawIds,
          workspaceId: workspaceFilterId,
          folderId: folderFilterId,
          includeAllStatuses: true,
          limit: Math.min(500, Math.max(20, rawIds.length * 5))
        });
    const campaignLinksByPin = new Map();
    for (const cs of matchedCampaignSeeds) {
      const list = campaignLinksByPin.get(cs.pin_id) || [];
      list.push(cs);
      campaignLinksByPin.set(cs.pin_id, list);
    }
    seedsToProcess = buildTargetPinSeeds(rawIds, {
      existingMap,
      campaignLinksByPin,
      workspaceFilterId,
      folderFilterId
    });
  } else if (crawlMode === 'watchlist_pins') {
    const effectiveShardTot = (shardTot !== null && !isNaN(shardTot) && shardTot > 0) ? shardTot : 20;
    console.log('[*] Querying due active Watchlist Pins needing related extraction...');
    seedsToProcess = await sqlWithRetry(() => fetchDueWatchlistPinSeeds(sql, {
      workspaceId: workspaceFilterId,
      shardIdx,
      shardTotal: effectiveShardTot,
      limit: 100
    }));
    if (shardIdx !== null && seedsToProcess.length === 0) {
      console.log(`[+] Shard ${shardIdx + 1}/${effectiveShardTot}: No Watchlist Pins assigned to this shard index. Exiting cleanly.`);
      return;
    }
  } else {
    const effectiveShardTot = (shardTot !== null && !isNaN(shardTot) && shardTot > 0) ? shardTot : 20;
    console.log('[*] Querying seeds needing crawl (gated by 14-day seed_dedup_days)...');
    if (workspaceFilterId === null && folderFilterId === null) {
      seedsToProcess = await sqlWithRetry(() => fetchDueOwnedClusterSeeds(sql, {
        shardIdx,
        shardTotal: effectiveShardTot,
        limit: 100
      }));
    }

    const campaignSeeds = await fetchQueuedCampaignPinGraphSeeds(sql, {
      shardIdx,
      shardTotal: effectiveShardTot,
      workspaceId: workspaceFilterId,
      folderId: folderFilterId,
      limit: 100
    });

    if (campaignSeeds.length > 0) {
      const existingByPin = new Map(seedsToProcess.map((s) => [String(s.pin_id), s]));
      for (const cs of campaignSeeds) {
        await sqlWithRetry(() => sql`
          INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
          VALUES (${cs.pin_id}, ${cs.label}, false, 0)
          ON CONFLICT (pin_id) DO NOTHING;
        `).catch((insErr) => {
          console.warn(`[!] Warning registering campaign seed ${cs.pin_id}: ${redactSecrets(insErr?.message || String(insErr))}`);
          if (isFatalPgSqlError(insErr)) throw insErr;
        });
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
      console.log(`[+] Merged ${campaignSeeds.length} queued campaign_pin_graph_seeds into crawl queue.`);
    }

    if (shardIdx !== null && seedsToProcess.length === 0) {
      console.log(`[+] Shard ${shardIdx + 1}/${effectiveShardTot}: No seeds assigned to this shard index. Exiting cleanly.`);
      return;
    }
  }

  if (seedsToProcess.length === 0) {
    console.log('[+] All cluster seeds have fresh crawl timestamps.');
    const effectiveShardTot = (shardTot !== null && !isNaN(shardTot) && shardTot > 0) ? shardTot : 20;
    try {
      const seedsNeedingEnrichment = await sqlWithRetry(() => sql`
        SELECT cgn.seed_pin_id
        FROM candidate_graph_nodes cgn
        INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
        WHERE (cgn.repins IS NULL OR cgn.saves IS NULL)
          AND (${shardIdx}::int IS NULL OR ${shardModSql(sql, 'cgn.seed_pin_id', shardIdx ?? 0, effectiveShardTot)})
        GROUP BY cgn.seed_pin_id
        ORDER BY COUNT(*) DESC, cgn.seed_pin_id ASC;
      `);
      if (seedsNeedingEnrichment.length > 0) {
        const baseHeaders = {
          accept: 'application/json, text/javascript, */*, q=0.01',
          'accept-language': 'en-US,en;q=0.9',
          'user-agent': CANONICAL_FINGERPRINT.USER_AGENT,
          'x-app-version': CANONICAL_FINGERPRINT.APP_VERSION
        };
        for (const row of seedsNeedingEnrichment) {
          if (signal?.aborted) break;
          await enrichCandidatesWithPinMetrics(row.seed_pin_id, baseHeaders, null, { signal });
        }
      }
    } catch (e) {
      console.warn('[!] Auto-enrichment sweep error:', redactSecrets(e?.message || String(e)));
      if (isFatalPgSqlError(e)) throw e;
    }
    return;
  }

  console.log(`[+] Found ${seedsToProcess.length} seed(s) queued for crawling.`);
  const authStateByWorkspace = new Map();
  let stagingFailureCount = 0;

  for (const seed of seedsToProcess) {
    if (signal?.aborted) break;

    // 14-day seed dedup gate: reuse cached candidate_graph_nodes & skip redundant Pinterest HTTP calls
    const dedupOutcome = await evaluateSeedDedupBeforeCrawl(sql, seed, { forceRecrawl });
    if (dedupOutcome.skipHttpCrawl) {
      continue;
    }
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
      console.log(`[RowLease] Seed pin ${seed.pin_id} is actively being crawled by a peer worker. Non-blocking skip ✅`);
      continue;
    }

    heartbeatTimer = setInterval(async () => {
      try {
        await sqlWithRetry(() => sql`
          UPDATE cluster_seeds
          SET crawl_lease_until = NOW() + INTERVAL '15 minutes'
          WHERE pin_id = ${seed.pin_id} AND crawl_lease_token = ${leaseToken};
        `);
      } catch (hbErr) {
        console.warn(`  [Heartbeat] Lease renewal warning for seed ${seed.pin_id}:`, redactSecrets(hbErr?.message || String(hbErr)));
      }
    }, 3 * 60 * 1000);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

    try {
      const crawlRes = await crawlSeed(sql, { ...seed, campaign_links: activeLinks }, {
        signal,
        dispatcher,
        sqlWithRetry,
        noRetrySql,
        authStateByWorkspace
      });
      const wasAborted = Boolean(signal?.aborted);
      if (wasAborted && (!crawlRes || crawlRes.totalCandidates === 0)) {
        console.log(`[*] Seed ${seed.pin_id} aborted before completion — keeping queued status.`);
        continue;
      }
      stagingFailureCount += await finalizeCrawledSeedStaging(sql, {
        seed,
        crawlRes,
        activeLinks,
        workspaceFilterId,
        folderFilterId,
        markCampaignPinGraphSeedStatus,
        recordCampaignRelatedPins,
        markSeedLinkFailed
      });
    } catch (err) {
      console.error(`[-] Error crawling seed ${seed.pin_id}: ${redactSecrets(err?.message || String(err))}`);
      if (!signal?.aborted) {
        for (const link of activeLinks) {
          await markSeedLinkFailed(sql, link);
        }
      }
      if (isFatalPgSqlError(err)) throw err;
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (leaseToken) {
        await sqlWithRetry(() => sql`
          UPDATE cluster_seeds
          SET crawl_lease_token = NULL,
              crawl_lease_until = NULL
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
