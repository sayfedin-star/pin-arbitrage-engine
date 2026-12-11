/**
 * scripts/lib/cluster-intel-campaign-seeds.mjs
 *
 * Due-owned cluster seed, queued campaign pin-graph seed query, and seed status mutation
 * helpers extracted from `scripts/lib/cluster-intel-campaign.mjs`.
 */

import { parseStrictPositiveInt as parsePositiveWorkspaceId } from '../../src/lib/validators.mjs';
import { activeCampaignFolderFilterSql, shardModSql } from '../../src/lib/sql-guards.mjs';
import { mergeCampaignPinGraphRules } from '../../src/modules/related-pins/rule-evaluator.mjs';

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
 * Fetches owned `cluster_seeds` crawled since `runStartedAt` that already have `candidate_graph_nodes`
 * so Job 2 (`--job=enrich`) and Stage 2 (`--job=finalize`) process all seeds crawled in Job 1.
 */
export async function fetchRecentlyCrawledOwnedSeeds(dbSql, { runStartedAt, limit = 200 } = {}) {
  if (!dbSql || typeof dbSql !== 'function' || !runStartedAt) return [];
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
  const rows = await dbSql`
    SELECT cs.pin_id, cs.label, cs.is_competitor, cs.velocity, cs.last_crawled_at,
      COALESCE(
        (SELECT cpgs.workspace_id FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id IN (cs.pin_id, 'seed:' || cs.pin_id) ORDER BY cpgs.created_at ASC LIMIT 1),
        (SELECT csp.workspace_id FROM competitor_seed_pins csp WHERE csp.pin_id = cs.pin_id ORDER BY csp.created_at ASC LIMIT 1),
        (SELECT ww.workspace_id FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND LOWER(ww.entity_key) = LOWER(cs.pin_id) ORDER BY ww.created_at ASC LIMIT 1)
      )::int AS workspace_id
    FROM cluster_seeds cs
    WHERE cs.last_crawled_at >= ${runStartedAt}::timestamptz
      AND EXISTS (SELECT 1 FROM candidate_graph_nodes cgn WHERE cgn.seed_pin_id = cs.pin_id)
    ORDER BY cs.pin_id ASC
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
