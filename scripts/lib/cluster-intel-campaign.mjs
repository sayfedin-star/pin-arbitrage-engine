/**
 * scripts/lib/cluster-intel-campaign.mjs
 *
 * Campaign Pin Graph Seed Queue, Due-Owned Cluster Seed Queries,
 * 14-Day Seed Deduplication & Reuse Planner, and Smart Rule-Evaluated Campaign Related Pin Tracking.
 *
 * Delegates all rule merging, candidate evaluation, and 14-day dedup reuse to
 * canonical `src/modules/related-pins/rule-evaluator.mjs`.
 */

import { parseStrictPositiveInt as parsePositiveWorkspaceId } from '../../src/lib/validators.mjs';
import { runInRetryableTx } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { isPinTombstoned, liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { activeCampaignFolderFilterSql, shardModSql } from '../../src/lib/sql-guards.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { enrollCampaignTrackedPinsTx } from '../../src/modules/keywords/campaign-enrollment.mjs';
import {
  mergeCampaignPinGraphRules,
  evaluatePinGraphCandidateRules,
  planSeedDedupAndReuse,
  buildMasterRecordFromRelatedCandidate
} from '../../src/modules/related-pins/rule-evaluator.mjs';
import {
  WORKSPACE_OPERATIONAL_DEFAULTS,
  normalizeRelatedPinEngineMode,
  normalizeWorkspacePinGraphRules
} from '../../src/modules/workspaces/settings-helpers.mjs';
import { buildCampaignDismissedPinIdsSelectSql } from '../../src/modules/workspaces/campaign-dismissals-sql.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { clampInt, toIsoOrNull, toPositiveIntOrNull } from './fleet-matrix.mjs';
import {
  evaluateStandaloneSeedDedup,
  stampWatchlistPinLastSwept
} from './cluster-intel-staging.mjs';

export function parseShardConfig(env = process.env) {
  let shardIdx = null;
  if (env.SHARD_NUMBER !== undefined && env.SHARD_NUMBER !== '') {
    const parsedNum = parseInt(env.SHARD_NUMBER, 10);
    if (!Number.isNaN(parsedNum) && parsedNum > 0) shardIdx = parsedNum - 1;
  } else {
    const rawIdx = (env.SHARD_INDEX !== undefined && env.SHARD_INDEX !== '') ? env.SHARD_INDEX : env.WORKER_INDEX;
    if (rawIdx !== undefined && rawIdx !== '') {
      const parsedIdx = parseInt(rawIdx, 10);
      if (!Number.isNaN(parsedIdx) && parsedIdx >= 0) shardIdx = parsedIdx;
    }
  }
  const rawTot = (env.SHARD_TOTAL !== undefined && env.SHARD_TOTAL !== '') ? env.SHARD_TOTAL : env.WORKER_TOTAL;
  const shardTot = (rawTot !== undefined && rawTot !== '') ? parseInt(rawTot, 10) : null;
  return { shardIdx, shardTot };
}

export function parseTargetPinIdsInput(argv = process.argv, env = process.env) {
  const seedIdx = argv.indexOf('--seed');
  const targetPinArg = (seedIdx !== -1 && argv[seedIdx + 1])
    ? argv[seedIdx + 1]
    : ((argv[2] && !argv[2].startsWith('--')) ? argv[2] : env.TARGET_PIN_ID);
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
  const defaultMaxPages = WORKSPACE_OPERATIONAL_DEFAULTS.pin_graph_rules.max_pages;
  const seedRuleMaxPages = Number(seed?.pin_graph_rules?.max_pages);
  if (Number.isFinite(seedRuleMaxPages) && seedRuleMaxPages > 0) {
    return clampInt(Math.round(seedRuleMaxPages), defaultMaxPages, 1, 200);
  }
  const rawMaxPages = parseInt(rawEnvMaxPages, 10);
  return (!Number.isNaN(rawMaxPages) && rawMaxPages > 0) ? clampInt(rawMaxPages, defaultMaxPages, 1, 200) : defaultMaxPages;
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
  const mergedEngineMode = (modeA === 'personalized' || modeB === 'personalized') ? 'personalized' : (modeA || modeB);
  return {
    ...existingRules,
    ...(bestMaxPages > 0 ? { max_pages: bestMaxPages } : {}),
    ...(mergedEngineMode ? { engine_mode: mergedEngineMode } : {})
  };
}

export function parseOptionalWorkspaceIdEnv(raw = process.env.WORKSPACE_ID) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'all' || !/^\d+$/.test(s)) return null;
  return toPositiveIntOrNull(s);
}

/**
 * Fetches due `cluster_seeds` (`last_crawled_at IS NULL` or older than `seed_dedup_days`) that still
 * have an active owning workspace across all 6 canonical ownership paths.
 */
export async function fetchDueOwnedClusterSeeds(dbSql, { shardIdx = null, shardTotal = 20, limit = 5000 } = {}) {
  if (!dbSql || typeof dbSql !== 'function') return [];
  const effectiveShardTot = Math.max(1, Number(shardTotal) || 20);
  const safeLimit = clampInt(limit, 5000, 1, 10000);
  const dedupDays = WORKSPACE_OPERATIONAL_DEFAULTS.pin_graph_rules.seed_dedup_days;
  const rows = await dbSql`
    SELECT cs.pin_id, cs.label, cs.is_competitor, cs.velocity, cs.last_crawled_at,
           owner_ws.workspace_id::int AS workspace_id,
           ws.pin_graph_rules AS workspace_pin_graph_rules
    FROM cluster_seeds cs
    INNER JOIN LATERAL (
      SELECT workspace_id
      FROM (
        SELECT cpgs.workspace_id, 1 AS pri, cpgs.created_at
        FROM campaign_pin_graph_seeds cpgs
        JOIN keyword_folders kf ON kf.id = cpgs.folder_id AND kf.workspace_id = cpgs.workspace_id
        WHERE cpgs.seed_pin_id = cs.pin_id AND cpgs.status = 'crawled' AND ${activeCampaignFolderFilterSql(dbSql, 'kf')}
        UNION ALL
        SELECT ww.workspace_id, 2 AS pri, ww.created_at FROM workspace_watchlist ww
        WHERE ww.entity_type = 'pin' AND ww.entity_key = cs.pin_id AND ww.last_swept_at IS NOT NULL AND ww.is_paused = FALSE
        UNION ALL
        SELECT ctp.workspace_id, 3 AS pri, ctp.added_at AS created_at
        FROM campaign_tracked_pins ctp
        JOIN keyword_folders kf_ctp ON kf_ctp.id = ctp.folder_id AND kf_ctp.workspace_id = ctp.workspace_id
        WHERE ctp.pin_id = cs.pin_id AND ctp.is_active = TRUE AND ${activeCampaignFolderFilterSql(dbSql, 'kf_ctp')}
        UNION ALL
        SELECT ksp.workspace_id, 4 AS pri, ksp.first_seen_at AS created_at
        FROM keyword_serp_positions ksp
        WHERE ksp.pin_id = cs.pin_id
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
          AND (EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id)
            OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ksp.workspace_id))
        UNION ALL
        SELECT wnp.workspace_id, 5 AS pri, wnp.first_seen_at AS created_at FROM workspace_newborn_pins wnp WHERE wnp.pin_id = cs.pin_id AND wnp.stage <> 'discarded'
        UNION ALL
        SELECT wctp.workspace_id, 6 AS pri, wctp.enrolled_at AS created_at FROM workspace_creator_tracked_pins wctp WHERE wctp.pin_id = cs.pin_id AND wctp.is_active = TRUE
        UNION ALL
        SELECT fci.workspace_id, 7 AS pri, fci.added_at AS created_at FROM competitor_board_pins cbp_f
        JOIN folder_competitor_items fci ON fci.competitor_id = cbp_f.competitor_id AND fci.tracking_mode = 'full_sweep' AND fci.is_active = TRUE WHERE cbp_f.pin_id = cs.pin_id
        UNION ALL
        SELECT ww_c.workspace_id, 8 AS pri, ww_c.created_at FROM competitor_board_pins cbp_w
        JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
        JOIN workspace_watchlist ww_c ON ww_c.entity_type = 'creator' AND ww_c.sweep_mode = 'full_sweep' AND ww_c.is_paused = FALSE AND ww_c.entity_key = cp_w.username WHERE cbp_w.pin_id = cs.pin_id
      ) ws_links
      ORDER BY pri ASC, created_at ASC, workspace_id ASC
      LIMIT 1
    ) owner_ws ON TRUE
    LEFT JOIN workspace_settings ws ON ws.workspace_id = owner_ws.workspace_id
    WHERE (cs.last_crawled_at IS NULL OR cs.last_crawled_at < NOW() - MAKE_INTERVAL(days => ${dedupDays}::int))
      AND (cs.crawl_lease_until IS NULL OR cs.crawl_lease_until < NOW())
      AND (${shardIdx}::int IS NULL OR ${shardModSql(dbSql, 'cs.pin_id', shardIdx ?? 0, effectiveShardTot)})
    ORDER BY cs.last_crawled_at ASC NULLS FIRST, cs.pin_id ASC
    LIMIT ${safeLimit};
  `;
  return (Array.isArray(rows) ? rows : [])
    .map((r) => {
      const wsRules = r?.workspace_pin_graph_rules && typeof r.workspace_pin_graph_rules === 'object'
        ? normalizeWorkspacePinGraphRules(r.workspace_pin_graph_rules)
        : {};
      return {
        ...r,
        workspace_id: parsePositiveWorkspaceId(r?.workspace_id),
        workspace_pin_graph_rules: wsRules,
        pin_graph_rules: wsRules
      };
    })
    .filter((r) => r.workspace_id !== null);
}

/**
 * Fetches owned `cluster_seeds` crawled since `runStartedAt` that already have `candidate_graph_nodes`
 * so Job 2 (`--job=enrich`) and Stage 2 (`--job=finalize`) process all seeds crawled in Job 1.
 */
export async function fetchRecentlyCrawledOwnedSeeds(dbSql, { runStartedAt, workspaceFilterId = null, limit = 5000 } = {}) {
  if (!dbSql || typeof dbSql !== 'function' || !runStartedAt) return [];
  const safeLimit = clampInt(limit, 5000, 1, 10000);
  const filterWid = toPositiveIntOrNull(workspaceFilterId);
  const rows = await dbSql`
    SELECT cs.pin_id, cs.label, cs.is_competitor, cs.velocity, cs.last_crawled_at,
      owner_ws.workspace_id::int AS workspace_id,
      ws.pin_graph_rules AS workspace_pin_graph_rules
    FROM cluster_seeds cs
    INNER JOIN LATERAL (
      SELECT COALESCE(
        ${filterWid}::int,
        (SELECT cpgs.workspace_id FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cs.pin_id ORDER BY cpgs.created_at ASC LIMIT 1),
        (SELECT ww.workspace_id FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND ww.entity_key = cs.pin_id ORDER BY ww.created_at ASC LIMIT 1),
        (SELECT ctp.workspace_id FROM campaign_tracked_pins ctp WHERE ctp.pin_id = cs.pin_id AND ctp.is_active = TRUE ORDER BY ctp.added_at ASC LIMIT 1),
        (SELECT ksp.workspace_id FROM keyword_serp_positions ksp WHERE ksp.pin_id = cs.pin_id AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id) AND (EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id) OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ksp.workspace_id)) ORDER BY ksp.first_seen_at ASC LIMIT 1),
        (SELECT wnp.workspace_id FROM workspace_newborn_pins wnp WHERE wnp.pin_id = cs.pin_id AND wnp.stage <> 'discarded' ORDER BY wnp.first_seen_at ASC LIMIT 1),
        (SELECT wctp.workspace_id FROM workspace_creator_tracked_pins wctp WHERE wctp.pin_id = cs.pin_id AND wctp.is_active = TRUE ORDER BY wctp.enrolled_at ASC LIMIT 1),
        (SELECT fci.workspace_id FROM competitor_board_pins cbp_f JOIN folder_competitor_items fci ON fci.competitor_id = cbp_f.competitor_id AND fci.tracking_mode = 'full_sweep' AND fci.is_active = TRUE WHERE cbp_f.pin_id = cs.pin_id ORDER BY fci.added_at ASC LIMIT 1),
        (SELECT ww_c.workspace_id FROM competitor_board_pins cbp_w JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id JOIN workspace_watchlist ww_c ON ww_c.entity_type = 'creator' AND ww_c.sweep_mode = 'full_sweep' AND ww_c.is_paused = FALSE AND ww_c.entity_key = cp_w.username WHERE cbp_w.pin_id = cs.pin_id ORDER BY ww_c.created_at ASC LIMIT 1)
      ) AS workspace_id
    ) owner_ws ON owner_ws.workspace_id IS NOT NULL
    LEFT JOIN workspace_settings ws ON ws.workspace_id = owner_ws.workspace_id
    WHERE cs.last_crawled_at >= ${runStartedAt}::timestamptz
      AND EXISTS (SELECT 1 FROM candidate_graph_nodes cgn WHERE cgn.seed_pin_id = cs.pin_id)
    ORDER BY cs.pin_id ASC
    LIMIT ${safeLimit};
  `;
  return (Array.isArray(rows) ? rows : [])
    .map((r) => {
      const wsRules = r?.workspace_pin_graph_rules && typeof r.workspace_pin_graph_rules === 'object'
        ? normalizeWorkspacePinGraphRules(r.workspace_pin_graph_rules)
        : {};
      return {
        ...r,
        workspace_id: parsePositiveWorkspaceId(r?.workspace_id),
        workspace_pin_graph_rules: wsRules,
        pin_graph_rules: wsRules
      };
    })
    .filter((r) => r.workspace_id !== null);
}

/**
 * Fetches queued `campaign_pin_graph_seeds` merged with workspace & campaign `pin_graph_rules`,
 * shard-partitioned across the 20-runner matrix.
 */
export async function fetchQueuedCampaignPinGraphSeeds(
  dbSql,
  { shardIdx = null, shardTotal = 20, limit = 5000, pinIds = null, workspaceId = null, folderId = null, includeAllStatuses = false } = {}
) {
  if (!dbSql || typeof dbSql !== 'function') return [];
  const effectiveShardTot = Math.max(1, Number(shardTotal) || 20);
  const safeLimit = clampInt(limit, 5000, 1, 10000);
  const cleanPinIds = Array.isArray(pinIds) && pinIds.length > 0
    ? Array.from(new Set(pinIds.map((id) => String(id || '').trim()).filter((id) => /^\d{10,30}$/.test(id))))
    : null;
  const cleanWorkspaceId = toPositiveIntOrNull(workspaceId);
  const cleanFolderId = toPositiveIntOrNull(folderId);
  const rows = await dbSql`
    WITH normalized_seeds AS (
      SELECT
        cpgs.folder_id, cpgs.workspace_id::int AS workspace_id,
        cpgs.seed_pin_id AS pin_id,
        cpgs.source_type, cpgs.status, cpgs.last_crawled_at, cpgs.created_at,
        kf.name AS folder_name, kf.pin_graph_rules AS folder_pin_graph_rules,
        ws.pin_graph_rules AS workspace_pin_graph_rules
      FROM campaign_pin_graph_seeds cpgs
      JOIN keyword_folders kf ON kf.id = cpgs.folder_id AND kf.workspace_id = cpgs.workspace_id
      LEFT JOIN workspace_settings ws ON ws.workspace_id = cpgs.workspace_id
      WHERE (${Boolean(includeAllStatuses)}::boolean = TRUE OR cpgs.status = 'queued')
        AND ${activeCampaignFolderFilterSql(dbSql, 'kf')}
        AND (${cleanWorkspaceId}::int IS NULL OR cpgs.workspace_id = ${cleanWorkspaceId}::int)
        AND (${cleanFolderId}::int IS NULL OR cpgs.folder_id = ${cleanFolderId}::int)
        AND (${cleanPinIds}::text[] IS NULL OR cpgs.seed_pin_id = ANY(${cleanPinIds}::text[]))
    )
    SELECT ns.folder_id, ns.workspace_id, ns.pin_id, ns.source_type, ns.status,
           ns.last_crawled_at, ns.folder_name, ns.folder_pin_graph_rules, ns.workspace_pin_graph_rules
    FROM normalized_seeds ns
    WHERE (${shardIdx}::int IS NULL OR ${shardModSql(dbSql, 'ns.pin_id', shardIdx ?? 0, effectiveShardTot)})
    ORDER BY ns.created_at ASC, ns.pin_id ASC
    LIMIT ${safeLimit};
  `;
  return (rows || []).map((r) => ({
    folder_id: Number(r.folder_id),
    workspace_id: parsePositiveWorkspaceId(r.workspace_id),
    pin_id: String(r.pin_id || '').trim(),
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
 * Preserves original crawl timestamp when `lastCrawledAt` or `preserveExistingTimestamp` is supplied.
 */
export async function markCampaignPinGraphSeedStatus(dbSql, {
  folderId, workspaceId = null, seedPinId, status = 'crawled', lastCrawledAt = null, preserveExistingTimestamp = false, skipFailed = false
} = {}) {
  const fid = Number(folderId);
  const wid = toPositiveIntOrNull(workspaceId);
  const pid = String(seedPinId || '').trim();
  const safeStatus = ['queued', 'crawled', 'failed'].includes(String(status)) ? String(status) : 'failed';
  if (!dbSql || typeof dbSql !== 'function' || !fid || !/^\d{10,30}$/.test(pid)) return false;
  const crawledAt = toIsoOrNull(lastCrawledAt);
  const crawledTsExpr = (preserveExistingTimestamp || crawledAt)
    ? dbSql`COALESCE(${crawledAt}::timestamptz, cpgs.last_crawled_at, NOW())`
    : dbSql`NOW()`;
  await dbSql`
    UPDATE campaign_pin_graph_seeds cpgs
    SET status = ${safeStatus},
        last_crawled_at = CASE WHEN ${safeStatus} = 'crawled' THEN ${crawledTsExpr} ELSE cpgs.last_crawled_at END
    WHERE cpgs.folder_id = ${fid}
      AND cpgs.seed_pin_id = ${pid}
      AND (${wid}::int IS NULL OR cpgs.workspace_id = ${wid}::int)
      AND (${Boolean(skipFailed)}::boolean = FALSE OR cpgs.status <> 'failed');
  `;
  return true;
}
markCampaignPinGraphSeedStatus._isCanonicalStatusUpdater = true;

/**
 * Enrolls qualifying Related Pins for a crawled Campaign seed into `campaign_tracked_pins`
 * (`source_type = 'related'`, `is_active = TRUE`) inside `runInRetryableTx` via UMP-first `ingestPinsBatch`.
 */
export async function recordCampaignRelatedPins(dbSql, {
  folderId, workspaceId = null, seedPinId, candidates = [], rules = {}, workspaceRules = undefined
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId);
  const seedId = String(seedPinId || '').trim();
  if (!dbSql || typeof dbSql !== 'function' || !fid || wid === null || !/^\d{10,30}$/.test(seedId)) {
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
  if (matchingIds.length === 0) return { tracked: 0, skippedReason: 'no_matching_candidates' };

  const tracked = await runInRetryableTx(dbSql, async (tx) => {
    const discardedRows = await tx`
      ${buildCampaignDismissedPinIdsSelectSql(tx, { workspaceId: wid, folderId: fid, pinIds: matchingIds })}
      UNION
      SELECT ump.pin_id FROM universal_master_pins ump WHERE ump.pin_id = ANY(${matchingIds}::text[]) AND NOT ${liveMasterPinPredicateSql(tx, 'ump')};
    `;
    const discardedSet = new Set((Array.isArray(discardedRows) ? discardedRows : []).map((r) => String(r?.pin_id || '').trim()));
    const activeIds = matchingIds.filter((pid) => !discardedSet.has(pid));
    if (activeIds.length === 0) return 0;

    const masterBatch = activeIds.map((pid) => buildMasterRecordFromRelatedCandidate(matchedByPin.get(pid)));
    await ingestPinsBatch(tx, masterBatch, { pillar: 'related', inTransaction: true });
    return await enrollCampaignTrackedPinsTx(tx, {
      folderId: fid, workspaceId: wid, pinIds: activeIds, sourceType: 'related', sourceRef: seedId
    });
  });
  return { tracked: Number(tracked || 0), skippedReason: tracked > 0 ? null : 'all_discarded' };
}

/**
 * 14-Day Seed Deduplication & Cached Graph Edge Reuse Gate.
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
          workspaceId: linkWid, folderId: link.folder_id,
          seedPins: [{ pin_id: String(seed.pin_id), label: seed.label || link.label || `Pin ${seed.pin_id}`, is_competitor: Boolean(seed.is_competitor) }],
          rules: mergedRules, linkReusedToCampaign: true, nowMs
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
        console.log(`[Dedup] Seed ${seed.pin_id} (Campaign #${link.folder_id}) crawled within ${plan.dedup_days}d window -> reused ${plan.reused_edges_count} cached edge(s) (${plan.linked_campaign_count} linked).`);
      } else {
        linksNeedingCrawl.push(link);
      }
    }

    return { skipHttpCrawl: linksNeedingCrawl.length === 0, linksNeedingCrawl, reusedLinksCount, linkedCampaignPinsCount };
  }

  return evaluateStandaloneSeedDedup(dbSql, seed, { nowMs });
}
