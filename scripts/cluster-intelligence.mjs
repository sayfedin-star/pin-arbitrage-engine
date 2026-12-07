#!/usr/bin/env node

/**
 * Pinterest Algorithmic Arbitrage Engine
 * Cluster Intelligence & Macro Graph Synthesis Pipeline
 *
 * - Shares `evaluatePinGraphCandidateRules`, `mergeCampaignPinGraphRules`, and
 *   14-day `planSeedDedupAndReuse` with `src/modules/related-pins/rule-evaluator.mjs`.
 * - Persists Guided Search Capsules into `public.keyword_expansions` (`source_type = 'pin_graph_capsule'`).
 */

import { fileURLToPath } from 'node:url';
import { createSqlClient } from '../src/db/client.mjs';
import { isFatalPgSqlError } from '../src/db/retry.mjs';
import {
  CANONICAL_FINGERPRINT,
  setDefaultDispatcher
} from '../src/core/pinterest/index.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { shardModSql } from '../src/lib/sql-guards.mjs';
import { evaluatePinGraphCandidateRules } from '../src/modules/related-pins/rule-evaluator.mjs';
import { stageRelatedCandidatesToNewbornInbox } from '../src/modules/related-pins/inbox-writer.mjs';
import { runFleetLifecycle } from './lib/fleet-runner.mjs';
import {
  createSqlRetryContext,
  fetchWithRetry
} from './lib/cluster-intel-http.mjs';
import { parsePinCandidate } from './lib/cluster-intel-parser.mjs';
import { enrichCandidatesWithPinMetrics as enrichCandidatesCore } from './lib/cluster-intel-enrichment.mjs';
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
} from './lib/cluster-intel-campaign.mjs';
import { crawlSeed } from './lib/cluster-intel-crawl.mjs';

export function buildTargetPinSeeds(rawIds, {
  existingMap = new Map(),
  campaignLinksByPin = new Map(),
  workspaceFilterId = null,
  folderFilterId = null
} = {}) {
  const validWsId = Number.isSafeInteger(Number(workspaceFilterId)) && Number(workspaceFilterId) > 0
    ? Number(workspaceFilterId)
    : null;
  const validFolderId = Number.isSafeInteger(Number(folderFilterId)) && Number(folderFilterId) > 0
    ? Number(folderFilterId)
    : null;
  return (Array.isArray(rawIds) ? rawIds : []).map((id) => {
    const baseSeed = existingMap.get(id) || {
      pin_id: id,
      label: 'Target Pin Override',
      is_competitor: false,
      velocity: 0,
      last_crawled_at: null
    };
    const links = campaignLinksByPin.get(String(id)) || [];
    if (links.length === 0) {
      return {
        ...baseSeed,
        ...(validWsId !== null ? { workspace_id: validWsId } : {}),
        ...(validFolderId !== null ? { folder_id: validFolderId } : {})
      };
    }
    const mergedRules = links.reduce((acc, link) => mergePinGraphCrawlDepth(acc, link.pin_graph_rules), baseSeed.pin_graph_rules || null);
    const resolvedWsId = validWsId
      ?? (Number.isSafeInteger(Number(baseSeed.workspace_id)) && Number(baseSeed.workspace_id) > 0 ? Number(baseSeed.workspace_id) : null)
      ?? (Number.isSafeInteger(Number(links[0]?.workspace_id)) && Number(links[0].workspace_id) > 0 ? Number(links[0].workspace_id) : null);
    return {
      ...baseSeed,
      ...(resolvedWsId !== null ? { workspace_id: resolvedWsId } : {}),
      ...(validFolderId !== null ? { folder_id: validFolderId } : {}),
      pin_graph_rules: mergedRules,
      campaign_links: links
    };
  });
}

export {
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus,
  recordCampaignRelatedPins,
  fetchWithRetry,
  parsePinCandidate,
  evaluatePinGraphCandidateRules
};

const isTestEnv = process.env.NODE_ENV === 'test' || process.env.ENVIRONMENT === 'test';
let undiciAgent = null;
let _sql = null;

function getSql() {
  if (!_sql) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error('CRITICAL: DATABASE_URL environment variable is missing.');
    }
    _sql = createSqlClient(url, { applicationName: 'pae-cluster-intelligence' });
  }
  return _sql;
}

const { sql, noRetrySql, sqlWithRetry } = createSqlRetryContext(getSql);

export async function enrichCandidatesWithPinMetrics(seedPinId, baseHeaders, candidatesOverride = null, options = {}) {
  return enrichCandidatesCore(seedPinId, baseHeaders, candidatesOverride, {
    ...options,
    sql: options.sql || sql,
    dispatcher: options.dispatcher !== undefined ? options.dispatcher : (undiciAgent || undefined)
  });
}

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
 * Main Orchestrator
 */
async function main({ signal = null, dispatcher = null } = {}) {
  console.log('=============================================================');
  console.log('  Pinterest Algorithmic Arbitrage Engine (P2P Cluster Core)  ');
  console.log('=============================================================');

  getSql();

  const workspaceFilterId = parseOptionalWorkspaceIdEnv(process.env.WORKSPACE_ID);
  const folderFilterId = parseOptionalWorkspaceIdEnv(process.env.FOLDER_ID);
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
    const matchedCampaignSeeds = await fetchQueuedCampaignPinGraphSeeds(sql, {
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
        dispatcher: dispatcher || undiciAgent,
        sqlWithRetry,
        noRetrySql,
        authStateByWorkspace
      });
      const wasAborted = Boolean(signal?.aborted);
      if (wasAborted && (!crawlRes || crawlRes.totalCandidates === 0)) {
        console.log(`[*] Seed ${seed.pin_id} aborted before completion — keeping queued status.`);
        continue;
      }
      const standaloneWid = workspaceFilterId
        ?? (Number.isSafeInteger(Number(seed.workspace_id)) && Number(seed.workspace_id) > 0 ? Number(seed.workspace_id) : null);
      if (crawlRes && crawlRes.totalCandidates > 0 && activeLinks.length === 0 && standaloneWid !== null) {
        try {
          await stageRelatedCandidatesToNewbornInbox(sql, {
            workspaceId: standaloneWid,
            folderId: folderFilterId ?? seed.folder_id ?? null,
            seedPinId: seed.pin_id,
            seedQuery: seed.label || null,
            candidates: crawlRes.candidates || []
          });
        } catch (nbErr) {
          stagingFailureCount++;
          console.error(`[-] Failed staging standalone seed ${seed.pin_id} to Newborn Inbox: ${redactSecrets(nbErr?.message || String(nbErr))}`);
          if (isFatalPgSqlError(nbErr)) throw nbErr;
        }
      }
      for (const link of activeLinks) {
        const nextStatus = (crawlRes && crawlRes.totalCandidates > 0) ? 'crawled' : 'failed';
        let linkStagingFailed = false;
        if (nextStatus === 'crawled') {
          try {
            const inboxRes = await stageRelatedCandidatesToNewbornInbox(sql, {
              workspaceId: link.workspace_id,
              folderId: link.folder_id,
              seedPinId: link.pin_id,
              seedQuery: link.label || seed.label || null,
              candidates: crawlRes.candidates || [],
              rules: link.folder_pin_graph_rules || link.pin_graph_rules || {},
              workspaceRules: link.workspace_pin_graph_rules || {}
            });
            if (inboxRes.staged_count > 0) {
              console.log(`[+] Staged ${inboxRes.staged_count} qualifying related pin(s) into Campaign #${link.folder_id} Newborn Inbox.`);
            }
          } catch (err) {
            linkStagingFailed = true;
            stagingFailureCount++;
            console.error(`[-] Failed staging related pins to Newborn Inbox (${link.folder_id}/${link.pin_id}): ${redactSecrets(err?.message || String(err))}`);
            await markSeedLinkFailed(sql, link);
            if (isFatalPgSqlError(err)) throw err;
          }
          if (!linkStagingFailed) {
            try {
              const trackRes = await recordCampaignRelatedPins(sql, {
                folderId: link.folder_id,
                workspaceId: link.workspace_id,
                seedPinId: link.pin_id,
                candidates: crawlRes.candidates || [],
                rules: link.pin_graph_rules || {},
                workspaceRules: link.workspace_pin_graph_rules
              });
              if (trackRes.tracked > 0) {
                console.log(`[+] Auto-tracked ${trackRes.tracked} related pin(s) into Campaign #${link.folder_id} (auto_trigger_enabled=true).`);
              }
            } catch (err) {
              linkStagingFailed = true;
              stagingFailureCount++;
              console.error(`[-] Failed recording campaign related pins (${link.folder_id}/${link.pin_id}): ${redactSecrets(err?.message || String(err))}`);
              await markSeedLinkFailed(sql, link);
              if (isFatalPgSqlError(err)) throw err;
            }
          }
        }
        if (!linkStagingFailed) {
          await markCampaignPinGraphSeedStatus(sql, {
            folderId: link.folder_id,
            workspaceId: link.workspace_id,
            seedPinId: link.pin_id,
            status: nextStatus
          });
        }
      }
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

export async function runClusterIntelligenceLifecycle(runFn = main, options = {}) {
  const hasInjectedHandles = Boolean(options.sqlClient || options.lease);
  return runFleetLifecycle(
    'cluster-intelligence',
    async ({ sql: fleetSql, dispatcher, signal }) => {
      _sql = fleetSql;
      undiciAgent = dispatcher || null;
      try {
        return await runFn({ sql: fleetSql, signal, dispatcher });
      } finally {
        _sql = null;
        undiciAgent = null;
      }
    },
    {
      sqlClient: options.sqlClient || null,
      sqlOptions: { applicationName: 'pae-cluster-intelligence' },
      lease: options.lease || null,
      setDefaultDispatcher: (!isTestEnv && !hasInjectedHandles) ? setDefaultDispatcher : null,
      loadEnv: !isTestEnv && !hasInjectedHandles,
      registerSignalHandlers: !hasInjectedHandles
    }
  );
}

const isDirectRun = process.argv[1] && (
  fileURLToPath(import.meta.url) === process.argv[1] ||
  process.argv[1].endsWith('cluster-intelligence.mjs')
);

if (isDirectRun) {
  (async () => {
    try {
      await runClusterIntelligenceLifecycle(main);
    } catch (err) {
      console.error('[-] Fatal orchestrator error:', redactSecrets(err?.message || String(err)));
      process.exitCode = 1;
    }
    if (process.exitCode) process.exit(process.exitCode);
  })();
}
