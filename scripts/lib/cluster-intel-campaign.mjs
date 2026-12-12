/**
 * scripts/lib/cluster-intel-campaign.mjs
 *
 * Campaign Pin Graph Seed Queue, 14-Day Seed Deduplication & Reuse Planner,
 * and Smart Rule-Evaluated Campaign Related Pin Tracking.
 *
 * Delegates all rule merging, candidate evaluation, and 14-day dedup reuse to
 * canonical `src/modules/related-pins/rule-evaluator.mjs`.
 */

import { parseStrictPositiveInt as parsePositiveWorkspaceId } from '../../src/lib/validators.mjs';
import { runInTx } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { isPinTombstoned, liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { enrollCampaignTrackedPinsTx } from '../../src/modules/keywords/campaign-enrollment.mjs';
import {
  mergeCampaignPinGraphRules,
  evaluatePinGraphCandidateRules,
  planSeedDedupAndReuse,
  buildMasterRecordFromRelatedCandidate
} from '../../src/modules/related-pins/rule-evaluator.mjs';
import { normalizeRelatedPinEngineMode } from '../../src/modules/workspaces/settings-helpers.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  evaluateStandaloneSeedDedup,
  stampWatchlistPinLastSwept
} from './cluster-intel-staging.mjs';

export {
  fetchDueOwnedClusterSeeds,
  fetchRecentlyCrawledOwnedSeeds,
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus
} from './cluster-intel-campaign-seeds.mjs';

export function parseShardConfig(env = process.env) {
  const shardNumberRaw = env.SHARD_NUMBER;
  const shardIndexRaw = env.SHARD_INDEX;
  const shardTotalRaw = env.SHARD_TOTAL;
  let shardIdx = null;
  let shardTot = null;

  if (shardNumberRaw !== undefined && shardNumberRaw !== '') {
    const parsedNum = parseInt(shardNumberRaw, 10);
    if (!isNaN(parsedNum) && parsedNum > 0) shardIdx = parsedNum - 1;
  } else if (shardIndexRaw !== undefined && shardIndexRaw !== '') {
    const parsedIdx = parseInt(shardIndexRaw, 10);
    if (!isNaN(parsedIdx) && parsedIdx >= 0) shardIdx = parsedIdx;
  } else if (env.WORKER_INDEX !== undefined && env.WORKER_INDEX !== '') {
    const parsedWorker = parseInt(env.WORKER_INDEX, 10);
    if (!isNaN(parsedWorker) && parsedWorker >= 0) shardIdx = parsedWorker;
  }

  if (shardTotalRaw !== undefined && shardTotalRaw !== '') {
    shardTot = parseInt(shardTotalRaw, 10);
  } else if (env.WORKER_TOTAL !== undefined && env.WORKER_TOTAL !== '') {
    shardTot = parseInt(env.WORKER_TOTAL, 10);
  }
  return { shardIdx, shardTot };
}

export function parseTargetPinIdsInput(argv = process.argv, env = process.env) {
  let targetPinArg = null;
  const seedIdx = argv.indexOf('--seed');
  if (seedIdx !== -1 && argv[seedIdx + 1]) {
    targetPinArg = argv[seedIdx + 1];
  } else if (argv[2] && !argv[2].startsWith('--')) {
    targetPinArg = argv[2];
  } else {
    targetPinArg = env.TARGET_PIN_ID;
  }
  if (!targetPinArg || targetPinArg === 'undefined') return [];
  return [...new Set(
    String(targetPinArg)
      .split(',')
      .map((s) => {
        const m = String(s).match(/\d{10,30}/);
        return m ? m[0] : s.trim();
      })
      .filter((id) => /^\d{10,30}$/.test(id))
  )];
}

export function resolveSeedCrawlMaxPages(seed, rawEnvMaxPages = process.env.MAX_PAGES) {
  const rawMaxPages = parseInt(rawEnvMaxPages, 10);
  const seedRuleMaxPages = Number(seed?.pin_graph_rules?.max_pages);
  return Number.isFinite(seedRuleMaxPages) && seedRuleMaxPages > 0
    ? Math.min(Math.max(1, Math.round(seedRuleMaxPages)), 200)
    : ((!isNaN(rawMaxPages) && rawMaxPages > 0) ? Math.min(Math.max(1, rawMaxPages), 200) : 60);
}

export function mergePinGraphCrawlDepth(existingRules, incomingRules) {
  if (!existingRules) return incomingRules || undefined;
  if (!incomingRules) return existingRules;
  const maxPagesA = Number(existingRules.max_pages);
  const maxPagesB = Number(incomingRules.max_pages);
  const bestMaxPages = Math.max(
    Number.isFinite(maxPagesA) && maxPagesA > 0 ? maxPagesA : 0,
    Number.isFinite(maxPagesB) && maxPagesB > 0 ? maxPagesB : 0
  );
  const modeA = existingRules.engine_mode ? normalizeRelatedPinEngineMode(existingRules.engine_mode, 'seo_pure') : null;
  const modeB = incomingRules.engine_mode ? normalizeRelatedPinEngineMode(incomingRules.engine_mode, 'seo_pure') : null;
  let mergedEngineMode = modeA || modeB;
  if (modeA && modeB && modeA !== modeB) {
    mergedEngineMode = 'both';
  }
  return {
    ...existingRules,
    ...(bestMaxPages > 0 ? { max_pages: bestMaxPages } : {}),
    ...(mergedEngineMode ? { engine_mode: mergedEngineMode } : {})
  };
}

export function parseOptionalWorkspaceIdEnv(raw = process.env.WORKSPACE_ID) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'all') return null;
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export async function pruneClusterArbitrageMetrics(dbSql, seedPinId, keepLimit = 90) {
  const limit = Math.max(1, Number(keepLimit) || 90);
  const cleanSeedId = String(seedPinId || '').trim();
  if (!cleanSeedId) return;

  await dbSql`
    DELETE FROM cluster_arbitrage_metrics
    WHERE seed_pin_id = ${cleanSeedId}
      AND id NOT IN (
        SELECT id
        FROM cluster_arbitrage_metrics
        WHERE seed_pin_id = ${cleanSeedId}
        ORDER BY analyzed_at DESC NULLS LAST, id DESC
        LIMIT ${limit}
      );
  `;
}

/**
 * Unconditionally enrolls qualifying Related Pins for a crawled Campaign seed directly into
 * `campaign_tracked_pins` (`source_type = 'related'`, `is_active = TRUE`) inside `runInTx` via
 * UMP-first `ingestPinsBatch` + `enrollCampaignTrackedPinsTx`, permanently respecting BOTH
 * `workspace_newborn_pins.stage = 'discarded'` AND deactivated `campaign_tracked_pins (is_active = FALSE)`.
 */
export async function recordCampaignRelatedPins(dbSql, {
  folderId,
  workspaceId = null,
  seedPinId,
  candidates = [],
  rules = {},
  workspaceRules = undefined
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId);
  const seedId = String(seedPinId || '').trim().replace(/^seed:/i, '').trim();
  if (!dbSql || typeof dbSql !== 'function' || !fid || wid === null || !seedId) {
    return { tracked: 0, skippedReason: 'invalid_args' };
  }
  const evalRules = mergeCampaignPinGraphRules(workspaceRules || {}, rules);

  const matchedByPin = new Map();
  for (const cand of (Array.isArray(candidates) ? candidates : [])) {
    if (isPinTombstoned(cand) || isPinTombstoned(cand?.ump_metadata)) continue;
    const pid = String(cand?.candidate_pin_id || cand?.pin_id || '').trim();
    if (!/^\d{10,30}$/.test(pid) || pid === seedId || matchedByPin.has(pid)) continue;
    if (evaluatePinGraphCandidateRules({ ...cand, candidate_pin_id: pid }, evalRules)) {
      matchedByPin.set(pid, { ...cand, candidate_pin_id: pid, seed_pin_id: cand?.seed_pin_id || seedId });
    }
  }
  const matchingIds = Array.from(matchedByPin.keys()).sort((a, b) => a.localeCompare(b));
  if (matchingIds.length === 0) {
    return { tracked: 0, skippedReason: 'no_matching_candidates' };
  }

  const sourceRef = seedId;
  const tracked = await runInTx(dbSql, async (tx) => {
    const discardedRows = await tx`
      SELECT pin_id
      FROM workspace_newborn_pins
      WHERE workspace_id = ${wid}
        AND pin_id = ANY(${matchingIds}::text[])
        AND stage = 'discarded'
      UNION
      SELECT pin_id
      FROM campaign_tracked_pins
      WHERE workspace_id = ${wid}
        AND folder_id = ${fid}
        AND pin_id = ANY(${matchingIds}::text[])
        AND is_active = FALSE
      UNION
      SELECT ump.pin_id
      FROM universal_master_pins ump
      WHERE ump.pin_id = ANY(${matchingIds}::text[])
        AND NOT ${liveMasterPinPredicateSql(tx, 'ump')};
    `;
    const discardedSet = new Set((Array.isArray(discardedRows) ? discardedRows : []).map((r) => String(r?.pin_id || '').trim()));
    const activeIds = matchingIds.filter((pid) => !discardedSet.has(pid));
    if (activeIds.length === 0) return 0;

    const masterBatch = activeIds.map((pid) => buildMasterRecordFromRelatedCandidate(matchedByPin.get(pid)));
    await ingestPinsBatch(tx, masterBatch, { pillar: 'related', inTransaction: true });
    return await enrollCampaignTrackedPinsTx(tx, {
      folderId: fid,
      workspaceId: wid,
      pinIds: activeIds,
      sourceType: 'related',
      sourceRef
    });
  });
  return { tracked: Number(tracked || 0), skippedReason: tracked > 0 ? null : 'all_discarded' };
}

/**
 * 14-Day Seed Deduplication & Cached Graph Edge Reuse Gate:
 * Calls `planSeedDedupAndReuse` before issuing any Pinterest HTTP calls for `seed`.
 * Fresh seeds crawled within `seed_dedup_days` skip redundant HTTP calls and immediately
 * evaluate/link cached `candidate_graph_nodes` into qualifying campaigns.
 */
export async function evaluateSeedDedupBeforeCrawl(dbSql, seed, { forceRecrawl = false, nowMs = Date.now() } = {}) {
  const campaignLinks = Array.isArray(seed?.campaign_links) ? seed.campaign_links : [];
  if (forceRecrawl || !dbSql || typeof dbSql !== 'function') {
    return { skipHttpCrawl: false, linksNeedingCrawl: campaignLinks, reusedLinksCount: 0, linkedCampaignPinsCount: 0 };
  }

  if (campaignLinks.length > 0) {
    const linksNeedingCrawl = [];
    const stampedWatchlistWids = new Set();
    let reusedLinksCount = 0;
    let linkedCampaignPinsCount = 0;

    for (const link of campaignLinks) {
      const linkWid = parsePositiveWorkspaceId(link.workspace_id)
        ?? (campaignLinks.length === 1 ? parsePositiveWorkspaceId(seed.workspace_id) : null);
      if (linkWid === null) {
        linksNeedingCrawl.push(link);
        continue;
      }
      const mergedRules = mergeCampaignPinGraphRules(
        link.workspace_pin_graph_rules || {},
        link.folder_pin_graph_rules || link.pin_graph_rules || {}
      );
      let plan = null;
      try {
        plan = await planSeedDedupAndReuse(dbSql, {
          workspaceId: linkWid,
          folderId: link.folder_id,
          seedPins: [{ pin_id: String(seed.pin_id), label: seed.label || link.label || `Pin ${seed.pin_id}`, is_competitor: Boolean(seed.is_competitor) }],
          rules: mergedRules,
          linkReusedToCampaign: true,
          nowMs
        });
      } catch (dedupErr) {
        if (isFatalPgSqlError(dedupErr)) throw dedupErr;
        console.warn(`[Dedup] Warning evaluating dedup for seed ${seed.pin_id} / folder ${link.folder_id}: ${redactSecrets(dedupErr?.message || String(dedupErr))}`);
        linksNeedingCrawl.push(link);
        continue;
      }
      if (plan.fresh_seeds_to_reuse.length > 0) {
        if (!stampedWatchlistWids.has(linkWid)) {
          stampedWatchlistWids.add(linkWid);
          await stampWatchlistPinLastSwept(dbSql, linkWid, link.pin_id || seed.pin_id);
        }
        reusedLinksCount++;
        linkedCampaignPinsCount += Number(plan.linked_campaign_count || 0);
        console.log(
          `[Dedup] Seed ${seed.pin_id} (Campaign #${link.folder_id}) crawled within ${plan.dedup_days}d window -> reused ${plan.reused_edges_count} cached edge(s) (${plan.linked_campaign_count} linked).`
        );
      } else {
        linksNeedingCrawl.push(link);
      }
    }

    return {
      skipHttpCrawl: linksNeedingCrawl.length === 0,
      linksNeedingCrawl,
      reusedLinksCount,
      linkedCampaignPinsCount
    };
  }

  return evaluateStandaloneSeedDedup(dbSql, seed, { nowMs });
}
