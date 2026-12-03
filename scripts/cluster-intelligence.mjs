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
import {
  CANONICAL_FINGERPRINT,
  setDefaultDispatcher
} from '../src/core/pinterest/index.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { shardModSql } from '../src/lib/sql-guards.mjs';
import { evaluatePinGraphCandidateRules } from '../src/modules/related-pins/rule-evaluator.mjs';
import { runFleetLifecycle } from './lib/fleet-runner.mjs';
import {
  createSqlRetryContext,
  fetchWithRetry
} from './lib/cluster-intel-http.mjs';
import { parsePinCandidate } from './lib/cluster-intel-parser.mjs';
import { enrichCandidatesWithPinMetrics as enrichCandidatesCore } from './lib/cluster-intel-enrichment.mjs';
import {
  mergePinGraphCrawlDepth,
  parseOptionalWorkspaceIdEnv,
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus,
  recordCampaignRelatedPins,
  evaluateSeedDedupBeforeCrawl
} from './lib/cluster-intel-campaign.mjs';
import { crawlSeed } from './lib/cluster-intel-crawl.mjs';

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

function parseShardConfig() {
  const shardNumberRaw = process.env.SHARD_NUMBER;
  const shardIndexRaw = process.env.SHARD_INDEX;
  const shardTotalRaw = process.env.SHARD_TOTAL;
  let shardIdx = null;
  let shardTot = null;

  if (shardNumberRaw !== undefined && shardNumberRaw !== '') {
    const parsedNum = parseInt(shardNumberRaw, 10);
    if (!isNaN(parsedNum) && parsedNum > 0) shardIdx = parsedNum - 1;
  } else if (shardIndexRaw !== undefined && shardIndexRaw !== '') {
    const parsedIdx = parseInt(shardIndexRaw, 10);
    if (!isNaN(parsedIdx) && parsedIdx >= 0) shardIdx = parsedIdx;
  } else if (process.env.WORKER_INDEX !== undefined && process.env.WORKER_INDEX !== '') {
    const parsedWorker = parseInt(process.env.WORKER_INDEX, 10);
    if (!isNaN(parsedWorker) && parsedWorker >= 0) shardIdx = parsedWorker;
  }

  if (shardTotalRaw !== undefined && shardTotalRaw !== '') {
    shardTot = parseInt(shardTotalRaw, 10);
  } else if (process.env.WORKER_TOTAL !== undefined && process.env.WORKER_TOTAL !== '') {
    shardTot = parseInt(process.env.WORKER_TOTAL, 10);
  }
  return { shardIdx, shardTot };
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
  if (workspaceFilterId !== null) {
    console.log(`[*] Workspace filter active: WORKSPACE_ID=${workspaceFilterId}`);
  }
  const forceRecrawl = ['true', '1'].includes(String(process.env.FORCE_RECRAWL || '').trim().toLowerCase());

  let targetPinArg = null;
  const seedIdx = process.argv.indexOf('--seed');
  if (seedIdx !== -1 && process.argv[seedIdx + 1]) {
    targetPinArg = process.argv[seedIdx + 1];
  } else if (process.argv[2] && !process.argv[2].startsWith('--')) {
    targetPinArg = process.argv[2];
  } else {
    targetPinArg = process.env.TARGET_PIN_ID;
  }

  let seedsToProcess = [];
  const { shardIdx, shardTot } = parseShardConfig();

  const rawIdsAll = (targetPinArg && targetPinArg !== 'undefined')
    ? [...new Set(
        String(targetPinArg)
          .split(',')
          .map((s) => {
            const m = String(s).match(/\d{10,30}/);
            return m ? m[0] : s.trim();
          })
          .filter((id) => /^\d{10,30}$/.test(id))
      )]
    : [];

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
      limit: Math.min(500, Math.max(20, rawIds.length * 5))
    }).catch((err) => {
      console.warn('[!] Warning loading campaign_pin_graph_seeds for TARGET_PIN_ID override:', redactSecrets(err?.message || String(err)));
      return [];
    });
    const campaignLinksByPin = new Map();
    for (const cs of matchedCampaignSeeds) {
      const list = campaignLinksByPin.get(cs.pin_id) || [];
      list.push(cs);
      campaignLinksByPin.set(cs.pin_id, list);
    }
    seedsToProcess = rawIds.map((id) => {
      const baseSeed = existingMap.get(id) || {
        pin_id: id,
        label: 'Target Pin Override',
        is_competitor: false,
        velocity: 0,
        last_crawled_at: null
      };
      const links = campaignLinksByPin.get(String(id)) || [];
      if (links.length === 0) return baseSeed;
      const mergedRules = links.reduce((acc, link) => mergePinGraphCrawlDepth(acc, link.pin_graph_rules), baseSeed.pin_graph_rules || null);
      return {
        ...baseSeed,
        workspace_id: baseSeed.workspace_id || workspaceFilterId || links[0].workspace_id,
        pin_graph_rules: mergedRules,
        campaign_links: links
      };
    });
  } else {
    const effectiveShardTot = (shardTot !== null && !isNaN(shardTot) && shardTot > 0) ? shardTot : 20;
    console.log('[*] Querying seeds needing crawl (gated by 14-day seed_dedup_days)...');
    if (workspaceFilterId === null) {
      seedsToProcess = await sqlWithRetry(() => sql`
        SELECT pin_id, label, is_competitor, velocity, last_crawled_at
        FROM cluster_seeds
        WHERE (last_crawled_at IS NULL OR last_crawled_at < NOW() - INTERVAL '24 HOURS')
          AND (crawl_lease_until IS NULL OR crawl_lease_until < NOW())
          AND (${shardIdx}::int IS NULL OR ${shardModSql(sql, 'pin_id', shardIdx ?? 0, effectiveShardTot)})
        ORDER BY last_crawled_at ASC NULLS FIRST, pin_id ASC
        LIMIT 100;
      `);
    }

    const campaignSeeds = await fetchQueuedCampaignPinGraphSeeds(sql, {
      shardIdx,
      shardTotal: effectiveShardTot,
      workspaceId: workspaceFilterId,
      limit: 100
    }).catch((err) => {
      console.warn('[!] Warning loading campaign_pin_graph_seeds:', redactSecrets(err?.message || String(err)));
      return [];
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
    }
    return;
  }

  console.log(`[+] Found ${seedsToProcess.length} seed(s) queued for crawling.`);
  const authStateByWorkspace = new Map();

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
      for (const link of activeLinks) {
        const nextStatus = (crawlRes && crawlRes.totalCandidates > 0) ? 'crawled' : 'failed';
        await markCampaignPinGraphSeedStatus(sql, {
          folderId: link.folder_id,
          seedPinId: link.pin_id,
          status: nextStatus
        }).catch((err) => {
          console.warn(`[!] Warning updating campaign seed status (${link.folder_id}/${link.pin_id}): ${redactSecrets(err?.message || String(err))}`);
        });
        if (nextStatus === 'crawled') {
          const trackRes = await recordCampaignRelatedPins(sql, {
            folderId: link.folder_id,
            workspaceId: link.workspace_id,
            seedPinId: link.pin_id,
            candidates: crawlRes.candidates || [],
            rules: link.pin_graph_rules || {},
            workspaceRules: link.workspace_pin_graph_rules
          }).catch((err) => {
            console.warn(`[!] Warning recording campaign related pins (${link.folder_id}/${link.pin_id}): ${redactSecrets(err?.message || String(err))}`);
            return { tracked: 0 };
          });
          if (trackRes.tracked > 0) {
            console.log(`[+] Auto-tracked ${trackRes.tracked} related pin(s) into Campaign #${link.folder_id} (auto_trigger_enabled=true).`);
          }
        }
      }
    } catch (err) {
      console.error(`[-] Error crawling seed ${seed.pin_id}: ${redactSecrets(err?.message || String(err))}`);
      for (const link of activeLinks) {
        await markCampaignPinGraphSeedStatus(sql, {
          folderId: link.folder_id,
          seedPinId: link.pin_id,
          status: 'failed'
        }).catch(() => {});
      }
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (leaseToken) {
        await sqlWithRetry(() => sql`
          UPDATE cluster_seeds
          SET crawl_lease_token = NULL,
              crawl_lease_until = NULL
          WHERE pin_id = ${seed.pin_id} AND crawl_lease_token = ${leaseToken};
        `).catch(() => {});
      }
    }
  }

  console.log('\n[+] Cluster intelligence run finished.');
}

async function runClusterIntelligenceLifecycle(runFn = main, options = {}) {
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
