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
import { activeCampaignFolderFilterSql, shardModSql } from '../../src/lib/sql-guards.mjs';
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
 * Fetches due `cluster_seeds` (`last_crawled_at IS NULL` or older than `seed_dedup_days`) that still
 * have an active owning workspace across all 6 canonical ownership paths (`campaign_pin_graph_seeds`,
 * `competitor_seed_pins`, `workspace_watchlist`, `campaign_tracked_pins`, `keyword_serp_positions`,
 * `workspace_newborn_pins`), attaching `workspace_id` so global sweeps never lease unowned rows.
 */
export async function fetchDueOwnedClusterSeeds(
  dbSql,
  { shardIdx = null, shardTotal = 20, limit = 100 } = {}
) {
  if (!dbSql || typeof dbSql !== 'function') return [];
  const effectiveShardTot = Math.max(1, Number(shardTotal) || 20);
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const rows = await dbSql`
    SELECT
      cs.pin_id,
      cs.label,
      cs.is_competitor,
      cs.velocity,
      cs.last_crawled_at,
      owner_ws.workspace_id::int AS workspace_id
    FROM cluster_seeds cs
    INNER JOIN LATERAL (
      SELECT workspace_id
      FROM (
        SELECT cpgs.workspace_id, 1 AS pri, cpgs.created_at
        FROM campaign_pin_graph_seeds cpgs
        JOIN keyword_folders kf ON kf.id = cpgs.folder_id AND kf.workspace_id = cpgs.workspace_id
        WHERE cpgs.seed_pin_id IN (cs.pin_id, 'seed:' || cs.pin_id)
          AND cpgs.status = 'crawled'
          AND ${activeCampaignFolderFilterSql(dbSql, 'kf')}
        UNION ALL
        SELECT csp.workspace_id, 2 AS pri, csp.created_at
        FROM competitor_seed_pins csp
        WHERE csp.pin_id = cs.pin_id
        UNION ALL
        SELECT ww.workspace_id, 3 AS pri, ww.created_at
        FROM workspace_watchlist ww
        WHERE ww.entity_type = 'pin'
          AND LOWER(ww.entity_key) = LOWER(cs.pin_id)
          AND ww.last_swept_at IS NOT NULL
          AND ww.is_paused = FALSE
        UNION ALL
        SELECT ctp.workspace_id, 4 AS pri, ctp.added_at AS created_at
        FROM campaign_tracked_pins ctp
        JOIN keyword_folders kf_ctp ON kf_ctp.id = ctp.folder_id AND kf_ctp.workspace_id = ctp.workspace_id
        WHERE ctp.pin_id = cs.pin_id
          AND ctp.is_active = TRUE
          AND ${activeCampaignFolderFilterSql(dbSql, 'kf_ctp')}
        UNION ALL
        SELECT ksp.workspace_id, 5 AS pri, ksp.first_seen_at AS created_at
        FROM keyword_serp_positions ksp
        WHERE ksp.pin_id = cs.pin_id
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
          AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id)
            OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf_s ON kf_s.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ksp.workspace_id AND kf_s.workspace_id = ksp.workspace_id)
          )
        UNION ALL
        SELECT wnp.workspace_id, 6 AS pri, wnp.first_seen_at AS created_at
        FROM workspace_newborn_pins wnp
        WHERE wnp.pin_id = cs.pin_id
          AND wnp.stage <> 'discarded'
      ) ws_links
      ORDER BY pri ASC, created_at ASC, workspace_id ASC
      LIMIT 1
    ) owner_ws ON TRUE
    LEFT JOIN workspace_settings ws ON ws.workspace_id = owner_ws.workspace_id
    WHERE (cs.last_crawled_at IS NULL OR cs.last_crawled_at < NOW() - MAKE_INTERVAL(days => CASE WHEN (ws.pin_graph_rules->>'seed_dedup_days') ~ '^[0-9]+$' THEN GREATEST(1, LEAST(365, COALESCE(NULLIF((ws.pin_graph_rules->>'seed_dedup_days')::int, 0), 14))) ELSE 14 END))
      AND (cs.crawl_lease_until IS NULL OR cs.crawl_lease_until < NOW())
      AND (${shardIdx}::int IS NULL OR ${shardModSql(dbSql, 'cs.pin_id', shardIdx ?? 0, effectiveShardTot)})
    ORDER BY cs.last_crawled_at ASC NULLS FIRST, cs.pin_id ASC
    LIMIT ${safeLimit};
  `;
  return (Array.isArray(rows) ? rows : [])
    .map((r) => ({ ...r, workspace_id: parsePositiveWorkspaceId(r?.workspace_id) }))
    .filter((r) => r.workspace_id !== null);
}

/**
 * Fetches queued `campaign_pin_graph_seeds` merged with workspace & campaign `pin_graph_rules`
 * (via `mergeCampaignPinGraphRules`), shard-partitioned across the 20-runner matrix.
 */
export async function fetchQueuedCampaignPinGraphSeeds(
  dbSql,
  { shardIdx = null, shardTotal = 20, limit = 100, pinIds = null, workspaceId = null, folderId = null, includeAllStatuses = false } = {}
) {
  if (!dbSql || typeof dbSql !== 'function') return [];
  const effectiveShardTot = Math.max(1, Number(shardTotal) || 20);
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const cleanPinIds = Array.isArray(pinIds) && pinIds.length > 0
    ? Array.from(new Set(pinIds.map((id) => String(id || '').trim().replace(/^seed:/i, '').trim()).filter(Boolean)))
    : null;
  const pinIdVariants = cleanPinIds && cleanPinIds.length > 0
    ? Array.from(new Set(cleanPinIds.flatMap((id) => [id, `seed:${id}`])))
    : null;
  const cleanWorkspaceId = (workspaceId !== null && workspaceId !== undefined && Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0)
    ? Number(workspaceId)
    : null;
  const cleanFolderId = (folderId !== null && folderId !== undefined && Number.isInteger(Number(folderId)) && Number(folderId) > 0)
    ? Number(folderId)
    : null;
  const rows = await dbSql`
    WITH normalized_seeds AS (
      SELECT
        cpgs.folder_id,
        cpgs.workspace_id::int AS workspace_id,
        REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AS pin_id,
        cpgs.source_type,
        cpgs.status,
        cpgs.last_crawled_at,
        cpgs.created_at,
        kf.name AS folder_name,
        kf.pin_graph_rules AS folder_pin_graph_rules,
        ws.pin_graph_rules AS workspace_pin_graph_rules
      FROM campaign_pin_graph_seeds cpgs
      JOIN keyword_folders kf ON kf.id = cpgs.folder_id AND kf.workspace_id = cpgs.workspace_id
      LEFT JOIN workspace_settings ws ON ws.workspace_id = cpgs.workspace_id
      WHERE (${Boolean(includeAllStatuses)}::boolean = TRUE OR cpgs.status = 'queued')
        AND ${activeCampaignFolderFilterSql(dbSql, 'kf')}
        AND (${cleanWorkspaceId}::int IS NULL OR cpgs.workspace_id = ${cleanWorkspaceId}::int)
        AND (${cleanFolderId}::int IS NULL OR cpgs.folder_id = ${cleanFolderId}::int)
        AND (${pinIdVariants}::text[] IS NULL OR cpgs.seed_pin_id = ANY(${pinIdVariants}::text[]))
    )
    SELECT
      ns.folder_id, ns.workspace_id, ns.pin_id, ns.source_type, ns.status,
      ns.last_crawled_at, ns.folder_name, ns.folder_pin_graph_rules, ns.workspace_pin_graph_rules
    FROM normalized_seeds ns
    WHERE (${shardIdx}::int IS NULL OR ${shardModSql(dbSql, 'ns.pin_id', shardIdx ?? 0, effectiveShardTot)})
    ORDER BY ns.created_at ASC, ns.pin_id ASC
    LIMIT ${safeLimit};
  `;
  return (rows || []).map((r) => ({
    folder_id: Number(r.folder_id),
    workspace_id: parsePositiveWorkspaceId(r.workspace_id),
    pin_id: String(r.pin_id || '').trim().replace(/^seed:/i, '').trim(),
    label: r.folder_name ? `Campaign: ${r.folder_name}` : 'Campaign Pin Graph Seed',
    source_type: String(r.source_type || 'manual'),
    status: String(r.status || 'queued'),
    last_crawled_at: r.last_crawled_at || null,
    is_campaign_seed: true,
    workspace_pin_graph_rules: r.workspace_pin_graph_rules || {},
    folder_pin_graph_rules: r.folder_pin_graph_rules || {},
    pin_graph_rules: mergeCampaignPinGraphRules(r.workspace_pin_graph_rules, r.folder_pin_graph_rules)
  }));
}

/**
 * Updates `campaign_pin_graph_seeds.status` strictly within `'queued' | 'crawled' | 'failed'`.
 * When `lastCrawledAt` or `preserveExistingTimestamp` is supplied (e.g., `< 14d` cache reuse),
 * preserves the original crawl timestamp rather than resetting `last_crawled_at = NOW()`.
 */
export async function markCampaignPinGraphSeedStatus(dbSql, {
  folderId,
  workspaceId = null,
  seedPinId,
  status = 'crawled',
  lastCrawledAt = null,
  preserveExistingTimestamp = false
} = {}) {
  const fid = Number(folderId);
  const wid = (workspaceId !== null && workspaceId !== undefined && Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0)
    ? Number(workspaceId)
    : null;
  const pid = String(seedPinId || '').trim().replace(/^seed:/i, '').trim();
  const safeStatus = ['queued', 'crawled', 'failed'].includes(String(status)) ? String(status) : 'failed';
  if (!dbSql || typeof dbSql !== 'function' || !fid || !pid) return false;
  const prefixedPid = `seed:${pid}`;
  const crawledAt = lastCrawledAt ? new Date(lastCrawledAt).toISOString() : null;
  if (preserveExistingTimestamp || crawledAt) {
    await dbSql`
      UPDATE campaign_pin_graph_seeds cpgs
      SET status = ${safeStatus},
          last_crawled_at = CASE
            WHEN ${safeStatus} = 'crawled' THEN COALESCE(${crawledAt}::timestamptz, cpgs.last_crawled_at, NOW())
            ELSE cpgs.last_crawled_at
          END
      WHERE cpgs.folder_id = ${fid}
        AND cpgs.seed_pin_id IN (${pid}, ${prefixedPid})
        AND (${wid}::int IS NULL OR cpgs.workspace_id = ${wid}::int);
    `;
    return true;
  }
  await dbSql`
    UPDATE campaign_pin_graph_seeds cpgs
    SET status = ${safeStatus},
        last_crawled_at = CASE WHEN ${safeStatus} = 'crawled' THEN NOW() ELSE cpgs.last_crawled_at END
    WHERE cpgs.folder_id = ${fid}
      AND cpgs.seed_pin_id IN (${pid}, ${prefixedPid})
      AND (${wid}::int IS NULL OR cpgs.workspace_id = ${wid}::int);
  `;
  return true;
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
        AND is_active = FALSE;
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
