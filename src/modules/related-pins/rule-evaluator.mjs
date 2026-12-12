/**
 * src/modules/related-pins/rule-evaluator.mjs
 *
 * Shared Smart Related Pins Rule Evaluator & 14-Day Seed Deduplication Engine (L3/L4 leaf).
 * Used by `cluster-intelligence.mjs`, `serp-crawler.mjs`, `harvester.mjs`, and `intake-orchestrator.mjs`.
 *
 * Enforces:
 * - Age (`max_pin_age_days` via verified `created_at_pinterest` / `pin_created_at` / `age_days`)
 * - Engagement (`min_saves`, `min_repins`, `match_mode: 'any' | 'all'`)
 * - Linkless filtering (`linkless_only`)
 * - 14-day seed deduplication (`seed_dedup_days`) scoped strictly to active `workspace_id`
 *   across `campaign_pin_graph_seeds` & `competitor_seed_pins` with cached `candidate_graph_nodes` reuse.
 */

import { runInTx } from '../../db/client.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  normalizePinGraphRules,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { enrollCampaignTrackedPinsTx } from '../keywords/campaign-enrollment.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';
import {
  buildMasterRecordFromRelatedCandidate,
  resolvePinVerifiedAgeDays,
  mergeCampaignPinGraphRules,
  evaluatePinGraphCandidateRules
} from './rule-evaluator-helpers.mjs';

export {
  buildMasterRecordFromRelatedCandidate,
  resolvePinVerifiedAgeDays,
  mergeCampaignPinGraphRules,
  evaluatePinGraphCandidateRules
};

/**
 * Workspace-scoped 14-Day Seed Deduplication & Cached Graph Edge Reuse Planner.
 * Checks caller workspace's own crawled `campaign_pin_graph_seeds` and `competitor_seed_pins`
 * within `seed_dedup_days` (default `14`). Never grants reuse from another workspace's crawl.
 */
export async function planSeedDedupAndReuse(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  seedPins = [],
  rules = {},
  linkReusedToCampaign = true,
  nowMs = Date.now()
} = {}) {
  const wid = workspaceId === undefined ? DEFAULT_WORKSPACE_ID : parsePositiveWorkspaceId(workspaceId);
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const mergedRules = normalizePinGraphRules(rules, DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules);
  const dedupDays = Math.max(1, Math.min(365, Number(mergedRules.seed_dedup_days) || 14));

  const normalizedSeeds = new Map();
  for (const item of (Array.isArray(seedPins) ? seedPins : [])) {
    const rawPid = typeof item === 'string'
      ? item.trim()
      : String(item?.pin_id || item?.seed_pin_id || '').trim();
    const pid = rawPid.replace(/^seed:/i, '').trim();
    if (!isValidPinId(pid)) continue;
    if (!normalizedSeeds.has(pid)) {
      normalizedSeeds.set(pid, typeof item === 'string'
        ? { pin_id: pid, label: `Pin ${pid}`, is_competitor: false }
        : {
            pin_id: pid,
            label: String(item.label || item.title || `Pin ${pid}`).slice(0, 250),
            is_competitor: Boolean(item.is_competitor)
          });
    }
  }

  const allSeedIds = Array.from(normalizedSeeds.keys()).sort((a, b) => a.localeCompare(b));
  if (allSeedIds.length === 0) {
    return {
      dedup_days: dedupDays,
      fresh_seeds_to_reuse: [],
      seeds_to_crawl: [],
      reused_edges_count: 0,
      qualified_reused_pin_ids: [],
      linked_campaign_count: 0
    };
  }
  if (!wid) {
    return {
      dedup_days: dedupDays,
      fresh_seeds_to_reuse: [],
      seeds_to_crawl: allSeedIds.map((pid) => normalizedSeeds.get(pid)),
      reused_edges_count: 0,
      reused_edges: [],
      qualified_reused_pin_ids: [],
      linked_campaign_count: 0
    };
  }

  const freshRows = typeof sql === 'function'
    ? await sql`
        WITH seed_history AS (
          SELECT REGEXP_REPLACE(cpgs.seed_pin_id, '^seed:', '') AS pin_id, MAX(cpgs.last_crawled_at) AS last_crawled_at
          FROM campaign_pin_graph_seeds cpgs
          WHERE cpgs.workspace_id = ${wid}
            AND cpgs.status = 'crawled'
            AND REGEXP_REPLACE(cpgs.seed_pin_id, '^seed:', '') = ANY(${allSeedIds}::text[])
            AND cpgs.last_crawled_at IS NOT NULL
            AND cpgs.last_crawled_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (
              SELECT 1 FROM candidate_graph_nodes cgn_chk
              WHERE cgn_chk.seed_pin_id = REGEXP_REPLACE(cpgs.seed_pin_id, '^seed:', '')
            )
          GROUP BY REGEXP_REPLACE(cpgs.seed_pin_id, '^seed:', '')
          UNION ALL
          SELECT csp.pin_id, MAX(csp.last_crawled_at) AS last_crawled_at
          FROM competitor_seed_pins csp
          WHERE csp.workspace_id = ${wid}
            AND csp.pin_id = ANY(${allSeedIds}::text[])
            AND csp.last_crawled_at IS NOT NULL
            AND csp.last_crawled_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (
              SELECT 1 FROM candidate_graph_nodes cgn_chk
              WHERE cgn_chk.seed_pin_id = csp.pin_id
            )
          GROUP BY csp.pin_id
          UNION ALL
          SELECT ww.entity_key AS pin_id, MAX(ww.last_swept_at) AS last_crawled_at
          FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid}
            AND ww.entity_type = 'pin'
            AND ww.entity_key = ANY(${allSeedIds}::text[])
            AND ww.last_swept_at IS NOT NULL
            AND ww.last_swept_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (
              SELECT 1 FROM candidate_graph_nodes cgn_chk
              WHERE cgn_chk.seed_pin_id = ww.entity_key
            )
          GROUP BY ww.entity_key
        )
        SELECT pin_id, MAX(last_crawled_at) AS last_crawled_at
        FROM seed_history
        GROUP BY pin_id
        ORDER BY pin_id ASC;
      `
    : [];

  const freshMap = new Map();
  for (const row of (Array.isArray(freshRows) ? freshRows : [])) {
    const pid = String(row?.pin_id || '').trim();
    if (pid) freshMap.set(pid, row.last_crawled_at);
  }

  const freshSeedsToReuse = [];
  const seedsToCrawl = [];
  for (const pid of allSeedIds) {
    const meta = normalizedSeeds.get(pid);
    if (freshMap.has(pid)) {
      freshSeedsToReuse.push({ ...meta, last_crawled_at: freshMap.get(pid) });
    } else {
      seedsToCrawl.push(meta);
    }
  }

  let reusedEdges = [];
  const qualifiedReusedPinIds = [];
  let linkedCampaignCount = 0;

  if (freshSeedsToReuse.length > 0 && typeof sql === 'function') {
    const freshIds = freshSeedsToReuse.map((s) => s.pin_id);
    const cachedNodes = await sql`
      SELECT
        cgn.seed_pin_id,
        cgn.candidate_pin_id,
        COALESCE(NULLIF(BTRIM(ump.title), ''), NULLIF(BTRIM(cgn.title), '')) AS title,
        COALESCE(ump.image_url, cgn.image_url) AS image_url,
        COALESCE(ump.dominant_color, cgn.dominant_color) AS dominant_color,
        COALESCE(ump.creator_username, cgn.creator_username) AS creator_username,
        cgn.provenance_engine,
        COALESCE(ump.is_product, cgn.is_product, FALSE) AS is_product,
        COALESCE(ump.is_video, cgn.is_video, FALSE) AS is_video,
        COALESCE(ump.save_count, cgn.saves) AS saves,
        COALESCE(ump.repin_count, cgn.repins) AS repins,
        COALESCE(ump.created_at_pinterest, cgn.pin_created_at) AS pin_created_at,
        CASE WHEN COALESCE(ump.created_at_pinterest, cgn.pin_created_at) IS NOT NULL THEN cgn.age_days ELSE NULL END AS age_days,
        COALESCE(ump.clean_domain, cgn.domain) AS domain,
        ump.clean_domain,
        COALESCE(ump.destination_url, cgn.destination_url) AS destination_url,
        COALESCE(ump.is_linkless, FALSE) AS is_linkless
      FROM candidate_graph_nodes cgn
      LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
      WHERE cgn.seed_pin_id = ANY(${freshIds}::text[])
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
      ORDER BY cgn.seed_pin_id ASC, cgn.candidate_pin_id ASC;
    `;
    reusedEdges = Array.isArray(cachedNodes) ? cachedNodes : [];

    const qualifiedEdgesByPin = new Map();
    for (const edge of reusedEdges) {
      const candPinId = String(edge?.candidate_pin_id || '').trim();
      if (!isValidPinId(candPinId) || candPinId === String(edge?.seed_pin_id || '').trim()) continue;
      if (evaluatePinGraphCandidateRules(edge, mergedRules, { nowMs }) && !qualifiedEdgesByPin.has(candPinId)) {
        qualifiedEdgesByPin.set(candPinId, edge);
      }
    }
    qualifiedReusedPinIds.push(...Array.from(qualifiedEdgesByPin.keys()).sort((a, b) => a.localeCompare(b)));

    if (fid !== null && linkReusedToCampaign) {
      // Stamp caller workspace's own NOW() crawl timestamp and atomically enroll qualifying
      // non-discarded candidates via UMP-first `ingestPinsBatch` + `enrollCampaignTrackedPinsTx`.
      linkedCampaignCount = await runInTx(sql, async (tx) => {
        await tx`
          INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
          SELECT p.pin_id, 'related', NOW(), NULL
          FROM UNNEST(${freshIds}::text[]) AS p(pin_id)
          ORDER BY p.pin_id ASC
          ON CONFLICT (pin_id) DO NOTHING;
        `;
        await tx`
          INSERT INTO campaign_pin_graph_seeds (
            folder_id, workspace_id, seed_pin_id, source_type, status, last_crawled_at, created_at
          )
          SELECT
            ${fid},
            ${wid},
            p.pin_id,
            'trigger',
            'crawled',
            NOW(),
            NOW()
          FROM UNNEST(${freshIds}::text[]) AS p(pin_id)
          ORDER BY p.pin_id ASC
          ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
            status = 'crawled',
            last_crawled_at = NOW()
          WHERE campaign_pin_graph_seeds.workspace_id = ${wid};
        `;

        if (qualifiedReusedPinIds.length === 0) return 0;

        const discardedRows = await tx`
          SELECT pin_id
          FROM workspace_newborn_pins
          WHERE workspace_id = ${wid}
            AND pin_id = ANY(${qualifiedReusedPinIds}::text[])
            AND stage = 'discarded'
          UNION
          SELECT pin_id
          FROM campaign_tracked_pins
          WHERE workspace_id = ${wid}
            AND folder_id = ${fid}
            AND pin_id = ANY(${qualifiedReusedPinIds}::text[])
            AND is_active = FALSE
          UNION
          SELECT ump.pin_id
          FROM universal_master_pins ump
          WHERE ump.pin_id = ANY(${qualifiedReusedPinIds}::text[])
            AND NOT ${liveMasterPinPredicateSql(tx, 'ump')};
        `;
        const discardedSet = new Set((Array.isArray(discardedRows) ? discardedRows : []).map((r) => String(r?.pin_id || '').trim()));
        const activePinIds = qualifiedReusedPinIds.filter((pid) => !discardedSet.has(pid));
        if (activePinIds.length === 0) return 0;

        const masterBatch = activePinIds.map((pid) => buildMasterRecordFromRelatedCandidate(qualifiedEdgesByPin.get(pid)));
        await ingestPinsBatch(tx, masterBatch, { pillar: 'related', inTransaction: true });
        return await enrollCampaignTrackedPinsTx(tx, {
          folderId: fid,
          workspaceId: wid,
          pinIds: activePinIds,
          sourceType: 'related',
          sourceRef: 'pin_graph_cache_reuse'
        });
      });
    }
  }

  return {
    dedup_days: dedupDays,
    fresh_seeds_to_reuse: freshSeedsToReuse,
    seeds_to_crawl: seedsToCrawl,
    reused_edges_count: reusedEdges.length,
    reused_edges: reusedEdges,
    qualified_reused_pin_ids: qualifiedReusedPinIds,
    linked_campaign_count: linkedCampaignCount
  };
}
