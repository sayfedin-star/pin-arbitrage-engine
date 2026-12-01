/**
 * Cluster Intelligence & Graph Analytics Domain Service
 * 
 * Provides domain-level querying and state management for:
 * - cluster_seeds
 * - candidate_graph_nodes
 * - cluster_arbitrage_metrics
 * - seed_guided_search_capsules
 * - Discovery typeahead and Pinterest trend acceleration
 */

import { escapeSqlWildcards, getCulinaryColorName, formatAge, normalizeCleanDomain, Semaphore } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { computeCrossPillarConvictionScore } from '../../lib/math.mjs';
import { fetchKeywordTypeahead } from '../keywords/typeahead.mjs';
import { fetchPinterestBatchVelocity, fetchPinterestInterestVolume } from '../keywords/trends-service.mjs';
import {
  extractCreatorAndLinkMeta,
  upsertCandidateGraphEdges,
  pruneOrphanCandidateGraphNodes
} from '../related-pins/graph-writer.mjs';

function parseClusterWorkspaceId(workspaceId) {
  const n = Number(workspaceId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Verifies that a seed_pin_id belongs to the specified workspace via campaign_pin_graph_seeds.
 * Throws HTTP 404 when unowned/foreign.
 */
export async function assertClusterSeedInWorkspace(targetSql, seedPinId, workspaceId) {
  const wid = parseClusterWorkspaceId(workspaceId);
  const cleanSeed = String(seedPinId || '').trim();
  if (!cleanSeed) {
    const err = new Error('seed_pin_id is required.');
    err.status = 400;
    throw err;
  }
  if (wid === null || !targetSql || typeof targetSql !== 'function') {
    return { owned: true, otherWorkspaceCount: 0 };
  }
  const rows = await targetSql`
    SELECT
      BOOL_OR(workspace_id = ${wid}) AS owned,
      COUNT(DISTINCT workspace_id) FILTER (WHERE workspace_id <> ${wid})::int AS other_workspace_count
    FROM campaign_pin_graph_seeds
    WHERE seed_pin_id = ${cleanSeed};
  `;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row?.owned) {
    const err = new Error(`Seed pin ${cleanSeed} not found in current workspace`);
    err.status = 404;
    throw err;
  }
  return { owned: true, otherWorkspaceCount: Number(row.other_workspace_count || 0) };
}

/**
 * 1. Fetch Cluster Executive Overview
 * // [INVARIANT: ARCHITECTURAL-METRICS-INTEGRITY]
 * Aggregates seed metrics, candidate node counts, shopping presence, and cluster vulnerability index.
 */
export async function getClusterOverviewService(targetSql, { workspaceId = null } = {}) {
  const wid = parseClusterWorkspaceId(workspaceId);
  const overviewRows = wid !== null
    ? await targetSql`
        WITH ws_seeds AS (
          SELECT DISTINCT cs.pin_id, cs.last_crawled_at
          FROM cluster_seeds cs
          WHERE EXISTS (
            SELECT 1 FROM campaign_pin_graph_seeds cpgs
            WHERE cpgs.seed_pin_id = cs.pin_id
              AND cpgs.workspace_id = ${wid}
          )
        )
        SELECT
          (SELECT COUNT(*) FROM ws_seeds) AS total_seeds,
          (SELECT COUNT(*) FROM ws_seeds WHERE last_crawled_at IS NOT NULL) AS indexed_seeds,
          (SELECT COUNT(*) FROM ws_seeds WHERE last_crawled_at IS NULL) AS queued_seeds,
          (
            SELECT COUNT(*)
            FROM candidate_graph_nodes cgn
            INNER JOIN ws_seeds cs ON cs.pin_id = cgn.seed_pin_id
          ) AS total_candidates,
          (
            SELECT COUNT(*)
            FROM candidate_graph_nodes cgn
            INNER JOIN ws_seeds cs ON cs.pin_id = cgn.seed_pin_id
            WHERE cgn.is_product = true
          ) AS total_products,
          (
            SELECT COALESCE(ROUND(AVG(cam.commercial_gap_ratio)::numeric, 2), 0)
            FROM cluster_arbitrage_metrics cam
            INNER JOIN ws_seeds cs ON cs.pin_id = cam.seed_pin_id
          ) AS avg_commercial_gap,
          (SELECT COUNT(*) FROM (
            SELECT cgn.candidate_pin_id
            FROM candidate_graph_nodes cgn
            INNER JOIN ws_seeds cs ON cs.pin_id = cgn.seed_pin_id
            GROUP BY cgn.candidate_pin_id
            HAVING COUNT(DISTINCT cgn.seed_pin_id) >= 2
          ) sub) AS intersecting_hubs_count;
      `
    : await targetSql`
        SELECT 
          (SELECT COUNT(*) FROM cluster_seeds) AS total_seeds,
          (SELECT COUNT(*) FROM cluster_seeds WHERE last_crawled_at IS NOT NULL) AS indexed_seeds,
          (SELECT COUNT(*) FROM cluster_seeds WHERE last_crawled_at IS NULL) AS queued_seeds,
          (
            SELECT COUNT(*)
            FROM candidate_graph_nodes cgn
            INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
          ) AS total_candidates,
          (
            SELECT COUNT(*)
            FROM candidate_graph_nodes cgn
            INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
            WHERE cgn.is_product = true
          ) AS total_products,
          (SELECT COALESCE(ROUND(AVG(commercial_gap_ratio)::numeric, 2), 0) FROM cluster_arbitrage_metrics) AS avg_commercial_gap,
          (SELECT COUNT(*) FROM (
              SELECT cgn.candidate_pin_id 
              FROM candidate_graph_nodes cgn
              INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
              GROUP BY cgn.candidate_pin_id 
              HAVING COUNT(DISTINCT cgn.seed_pin_id) >= 2
          ) sub) AS intersecting_hubs_count;
      `;

  const overview = overviewRows[0] || {};
  const totalCandidates = Number(overview.total_candidates || 0);
  const totalProducts = Number(overview.total_products || 0);
  const avgCommercialGap = Number(overview.avg_commercial_gap || 0);
  const intersectingHubsCount = Number(overview.intersecting_hubs_count || 0);

  const shoppingPresencePct = totalCandidates > 0
    ? Number(((totalProducts / totalCandidates) * 100).toFixed(1))
    : 0;

  const vulnerabilityIndex = Number(Math.min(99.9, Math.max(15, (avgCommercialGap * 0.75 + (intersectingHubsCount > 0 ? 25 : 10)))).toFixed(1));

  return {
    total_seeds: Number(overview.total_seeds || 0),
    indexed_seeds: Number(overview.indexed_seeds || 0),
    queued_seeds: Number(overview.queued_seeds || 0),
    total_candidates: totalCandidates,
    total_products: totalProducts,
    shopping_presence_pct: shoppingPresencePct,
    avg_commercial_gap: avgCommercialGap,
    intersecting_hubs_count: intersectingHubsCount,
    cluster_vulnerability_index: vulnerabilityIndex,
    utility_advantage_multiplier: 5.12,
    expected_prod_utility: 383.34,
    organic_peak_utility: -74.91,
    semantically_aligned: true
  };
}

/**
 * 2. Fetch Cluster Seeds with Lateral Metrics & Capsule Counts
 */
export async function getClusterSeedsService(targetSql, { workspaceId = null } = {}) {
  const wid = parseClusterWorkspaceId(workspaceId);
  return await targetSql`
    SELECT 
        s.pin_id,
        s.label,
        s.is_competitor,
        s.created_at,
        s.last_crawled_at,
        COALESCE(m.total_candidates, c_count.count, 0) AS total_candidates,
        COALESCE(m.total_candidates, c_count.count, 0) AS candidate_count,
        COALESCE(cap_count.count, 0) AS total_capsules,
        COALESCE(cap_count.count, 0) AS capsule_count,
        m.total_candidates AS metrics_candidates,
        m.recgpt_count,
        m.navboost_count,
        m.randomwalk_count,
        m.two_tower_count,
        m.fresh_candidate_count,
        m.product_count,
        m.commercial_gap_ratio,
        m.winning_color_centroids,
        m.high_save_tokens,
        m.utility_snapshot,
        m.analyzed_at
    FROM cluster_seeds s
    LEFT JOIN LATERAL (
        SELECT * FROM cluster_arbitrage_metrics 
        WHERE seed_pin_id = s.pin_id 
        ORDER BY analyzed_at DESC 
        LIMIT 1
    ) m ON true
    LEFT JOIN LATERAL (
        SELECT COUNT(*) AS count
        FROM candidate_graph_nodes
        WHERE seed_pin_id = s.pin_id
          AND m.total_candidates IS NULL
    ) c_count ON m.total_candidates IS NULL
    LEFT JOIN LATERAL (
        SELECT COUNT(*) AS count
        FROM seed_guided_search_capsules
        WHERE seed_pin_id = s.pin_id
    ) cap_count ON true
    WHERE (${wid}::int IS NULL OR EXISTS (
      SELECT 1 FROM campaign_pin_graph_seeds cpgs
      WHERE cpgs.seed_pin_id = s.pin_id
        AND cpgs.workspace_id = ${wid}
    ))
    ORDER BY s.created_at DESC;
  `;
}

/**
 * 3. Create or Update a Single Cluster Seed (workspace-scoped via campaign_pin_graph_seeds)
 */
export async function createClusterSeedService(targetSql, { pinId, label, isCompetitor, workspaceId = null, folderId = null }) {
  const wid = parseClusterWorkspaceId(workspaceId);
  const fid = parseClusterWorkspaceId(folderId);
  const runInTx = async (fn) => (typeof targetSql?.begin === 'function' ? targetSql.begin(fn) : fn(targetSql));

  return await runInTx(async (tx) => {
    const upserted = await tx`
      INSERT INTO cluster_seeds (pin_id, label, is_competitor, created_at)
      VALUES (${pinId}, ${label}, ${isCompetitor}, NOW())
      ON CONFLICT (pin_id) DO UPDATE SET
        label = EXCLUDED.label,
        is_competitor = EXCLUDED.is_competitor
      WHERE NOT EXISTS (
        SELECT 1
        FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.seed_pin_id = cluster_seeds.pin_id
          AND (${wid}::int IS NOT NULL AND cpgs.workspace_id <> ${wid})
      )
      RETURNING pin_id, label, is_competitor, last_crawled_at;
    `;
    let row = upserted?.[0] || null;
    if (!row) {
      const existing = await tx`
        SELECT pin_id, label, is_competitor, last_crawled_at
        FROM cluster_seeds
        WHERE pin_id = ${pinId}
        LIMIT 1;
      `;
      row = existing?.[0] || { pin_id: pinId, label, is_competitor: isCompetitor, last_crawled_at: null };
    }
    if (wid !== null && fid !== null) {
      await tx`
        INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
        VALUES (${pinId}, 'related', NOW(), NOW())
        ON CONFLICT (pin_id) DO NOTHING;
      `;
      await tx`
        INSERT INTO campaign_pin_graph_seeds (
          folder_id, workspace_id, seed_pin_id, source_type, status, created_at
        )
        VALUES (${fid}, ${wid}, ${pinId}, 'manual', 'queued', NOW())
        ON CONFLICT (folder_id, seed_pin_id) DO NOTHING;
      `;
    }
    return row;
  });
}

/**
 * 4. Bulk Create or Update Cluster Seeds
 * Uses jsonb_to_recordset for atomic bulk ingestion and links campaign_pin_graph_seeds.
 */
export async function bulkCreateClusterSeedsService(targetSql, uniqueSeeds, { workspaceId = null, folderId = null } = {}) {
  const wid = parseClusterWorkspaceId(workspaceId);
  const fid = parseClusterWorkspaceId(folderId);
  const runInTx = async (fn) => (typeof targetSql?.begin === 'function' ? targetSql.begin(fn) : fn(targetSql));

  return await runInTx(async (tx) => {
    const upserted = await tx`
      INSERT INTO cluster_seeds (pin_id, label, is_competitor, created_at)
      SELECT u.pin_id, u.label, u.is_competitor, NOW()
      FROM jsonb_to_recordset(${jsonbParam(tx, uniqueSeeds)}) AS u(
        pin_id text,
        label text,
        is_competitor boolean
      )
      ON CONFLICT (pin_id) DO UPDATE SET
        label = EXCLUDED.label,
        is_competitor = EXCLUDED.is_competitor
      WHERE NOT EXISTS (
        SELECT 1
        FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.seed_pin_id = cluster_seeds.pin_id
          AND (${wid}::int IS NOT NULL AND cpgs.workspace_id <> ${wid})
      )
      RETURNING pin_id, label, is_competitor, last_crawled_at;
    `;
    const allPinIds = Array.from(
      new Set((Array.isArray(uniqueSeeds) ? uniqueSeeds : []).map((s) => String(s?.pin_id || '').trim()).filter(Boolean))
    ).sort();
    if (wid !== null && fid !== null && allPinIds.length > 0) {
      await tx`
        INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
        SELECT p.pin_id, 'related', NOW(), NOW()
        FROM UNNEST(${allPinIds}::text[]) AS p(pin_id)
        ON CONFLICT (pin_id) DO NOTHING;
      `;
      await tx`
        INSERT INTO campaign_pin_graph_seeds (
          folder_id, workspace_id, seed_pin_id, source_type, status, created_at
        )
        SELECT ${fid}, ${wid}, p.pin_id, 'manual', 'queued', NOW()
        FROM UNNEST(${allPinIds}::text[]) AS p(pin_id)
        ON CONFLICT (folder_id, seed_pin_id) DO NOTHING;
      `;
    }
    if (Array.isArray(upserted) && upserted.length === allPinIds.length) {
      return upserted;
    }
    const existingRows = allPinIds.length > 0
      ? await tx`
          SELECT pin_id, label, is_competitor, last_crawled_at
          FROM cluster_seeds
          WHERE pin_id = ANY(${allPinIds});
        `
      : [];
    return (Array.isArray(existingRows) && existingRows.length > 0) ? existingRows : (upserted || []);
  });
}

/**
 * 5. Bulk Delete Cluster Seeds (with workspace-scoped unlink & orphan-safe graph edge pruning)
 */
export async function bulkDeleteClusterSeedsService(targetSql, { pinIds, purgeDatabase, workspaceId = null }) {
  const wid = parseClusterWorkspaceId(workspaceId);
  let purgeableIds = pinIds;
  if (wid !== null) {
    const ownedRows = await targetSql`
      SELECT DISTINCT seed_pin_id
      FROM campaign_pin_graph_seeds
      WHERE workspace_id = ${wid}
        AND seed_pin_id = ANY(${pinIds});
    `;
    const ownedIds = (ownedRows || []).map((r) => String(r.seed_pin_id));
    if (ownedIds.length === 0) {
      const err = new Error('No matching seeds found in current workspace');
      err.status = 404;
      throw err;
    }
    await targetSql`
      DELETE FROM campaign_pin_graph_seeds
      WHERE workspace_id = ${wid}
        AND seed_pin_id = ANY(${ownedIds});
    `;
    const stillSharedRows = await targetSql`
      SELECT DISTINCT seed_pin_id
      FROM campaign_pin_graph_seeds
      WHERE seed_pin_id = ANY(${ownedIds});
    `;
    const sharedSet = new Set((stillSharedRows || []).map((r) => String(r.seed_pin_id)));
    purgeableIds = ownedIds.filter((id) => !sharedSet.has(id));
    if (purgeableIds.length === 0) {
      return [];
    }
  }
  if (purgeDatabase) {
    await Promise.all([
      targetSql`DELETE FROM seed_guided_search_capsules WHERE seed_pin_id = ANY(${purgeableIds});`,
      targetSql`DELETE FROM cluster_arbitrage_metrics WHERE seed_pin_id = ANY(${purgeableIds});`
    ]);
  }
  const deleted = await targetSql`DELETE FROM cluster_seeds WHERE pin_id = ANY(${purgeableIds});`;
  if (purgeDatabase) {
    // Only purge candidate_graph_nodes edges not still referenced by competitor_seed_pins
    await pruneOrphanCandidateGraphNodes(targetSql, purgeableIds);
  }
  return deleted;
}

/**
 * 6. Delete a Single Cluster Seed (with workspace-scoped unlink & orphan-safe graph edge pruning)
 */
export async function deleteClusterSeedService(targetSql, { pinId, purgeData, workspaceId = null }) {
  const wid = parseClusterWorkspaceId(workspaceId);
  if (wid !== null) {
    const ownership = await assertClusterSeedInWorkspace(targetSql, pinId, wid);
    await targetSql`
      DELETE FROM campaign_pin_graph_seeds
      WHERE workspace_id = ${wid}
        AND seed_pin_id = ${pinId};
    `;
    if (ownership.otherWorkspaceCount > 0) {
      return [];
    }
  }
  if (purgeData) {
    await Promise.all([
      targetSql`DELETE FROM seed_guided_search_capsules WHERE seed_pin_id = ${pinId};`,
      targetSql`DELETE FROM cluster_arbitrage_metrics WHERE seed_pin_id = ${pinId};`
    ]);
  }
  const deleted = await targetSql`DELETE FROM cluster_seeds WHERE pin_id = ${pinId};`;
  if (purgeData) {
    // Only purge candidate_graph_nodes edges not still referenced by competitor_seed_pins
    await pruneOrphanCandidateGraphNodes(targetSql, [pinId]);
  }
  return deleted;
}

/**
 * 7. Delete Candidate Graph Nodes (Strictly requires seedPinId + workspace ownership check)
 */
export async function deleteCandidatesService(targetSql, { candIds, seedPinId, workspaceId = null }) {
  const cleanSeed = String(seedPinId || '').trim();
  if (!cleanSeed) {
    const err = new Error('seed_pin_id is required to delete candidate graph nodes.');
    err.status = 400;
    throw err;
  }
  const wid = parseClusterWorkspaceId(workspaceId);
  if (wid !== null) {
    await assertClusterSeedInWorkspace(targetSql, cleanSeed, wid);
  }
  return await targetSql`DELETE FROM candidate_graph_nodes WHERE candidate_pin_id = ANY(${candIds}) AND seed_pin_id = ${cleanSeed};`;
}

/**
 * 8. Fetch and Enrich Candidate Graph Nodes
 */
export async function getCandidatesService(targetSql, { seedPinId, limit, offset, query, sort, scope = 'cluster', workspaceId = null }) {
  let rows;
  const wid = parseClusterWorkspaceId(workspaceId);
  const cleanQuery = (query && typeof query === 'string' && query.trim()) ? escapeSqlWildcards(query.toLowerCase().trim()) : null;
  const includeAllScopes = scope === 'all';
  if (seedPinId && wid !== null) {
    await assertClusterSeedInWorkspace(targetSql, seedPinId, wid);
  }
  if (seedPinId && cleanQuery) {
    const qPattern = `%${cleanQuery}%`;
    rows = sort === 'velocity' ? await targetSql`
      SELECT * FROM candidate_graph_nodes
      WHERE seed_pin_id = ${seedPinId}
        AND (LOWER(title) LIKE ${qPattern} ESCAPE '\\' OR LOWER(domain) LIKE ${qPattern} ESCAPE '\\' OR LOWER(COALESCE(ocr_text, '')) LIKE ${qPattern} ESCAPE '\\' OR candidate_pin_id LIKE ${qPattern} ESCAPE '\\')
      ORDER BY daily_velocity DESC NULLS LAST, saves DESC
      LIMIT ${limit} OFFSET ${offset};
    ` : await targetSql`
      SELECT * FROM candidate_graph_nodes
      WHERE seed_pin_id = ${seedPinId}
        AND (LOWER(title) LIKE ${qPattern} ESCAPE '\\' OR LOWER(domain) LIKE ${qPattern} ESCAPE '\\' OR LOWER(COALESCE(ocr_text, '')) LIKE ${qPattern} ESCAPE '\\' OR candidate_pin_id LIKE ${qPattern} ESCAPE '\\')
      ORDER BY saves DESC NULLS LAST, daily_velocity DESC
      LIMIT ${limit} OFFSET ${offset};
    `;
  } else if (seedPinId) {
    rows = sort === 'velocity' ? await targetSql`
      SELECT * FROM candidate_graph_nodes
      WHERE seed_pin_id = ${seedPinId}
      ORDER BY daily_velocity DESC NULLS LAST, saves DESC
      LIMIT ${limit} OFFSET ${offset};
    ` : await targetSql`
      SELECT * FROM candidate_graph_nodes
      WHERE seed_pin_id = ${seedPinId}
      ORDER BY saves DESC NULLS LAST, daily_velocity DESC
      LIMIT ${limit} OFFSET ${offset};
    `;
  } else if (cleanQuery && includeAllScopes) {
    const qPattern = `%${cleanQuery}%`;
    rows = sort === 'velocity' ? await targetSql`
      SELECT * FROM candidate_graph_nodes cgn
      WHERE (LOWER(cgn.title) LIKE ${qPattern} ESCAPE '\\' OR LOWER(cgn.domain) LIKE ${qPattern} ESCAPE '\\' OR LOWER(COALESCE(cgn.ocr_text, '')) LIKE ${qPattern} ESCAPE '\\' OR cgn.candidate_pin_id LIKE ${qPattern} ESCAPE '\\')
        AND (${wid}::int IS NULL OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cgn.seed_pin_id AND cpgs.workspace_id = ${wid}))
      ORDER BY cgn.daily_velocity DESC NULLS LAST, cgn.saves DESC
      LIMIT ${limit} OFFSET ${offset};
    ` : await targetSql`
      SELECT * FROM candidate_graph_nodes cgn
      WHERE (LOWER(cgn.title) LIKE ${qPattern} ESCAPE '\\' OR LOWER(cgn.domain) LIKE ${qPattern} ESCAPE '\\' OR LOWER(COALESCE(cgn.ocr_text, '')) LIKE ${qPattern} ESCAPE '\\' OR cgn.candidate_pin_id LIKE ${qPattern} ESCAPE '\\')
        AND (${wid}::int IS NULL OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cgn.seed_pin_id AND cpgs.workspace_id = ${wid}))
      ORDER BY cgn.saves DESC NULLS LAST, cgn.daily_velocity DESC
      LIMIT ${limit} OFFSET ${offset};
    `;
  } else if (cleanQuery) {
    const qPattern = `%${cleanQuery}%`;
    rows = sort === 'velocity' ? await targetSql`
      SELECT cgn.*
      FROM candidate_graph_nodes cgn
      INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
      WHERE (LOWER(cgn.title) LIKE ${qPattern} ESCAPE '\\' OR LOWER(cgn.domain) LIKE ${qPattern} ESCAPE '\\' OR LOWER(COALESCE(cgn.ocr_text, '')) LIKE ${qPattern} ESCAPE '\\' OR cgn.candidate_pin_id LIKE ${qPattern} ESCAPE '\\')
        AND (${wid}::int IS NULL OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cgn.seed_pin_id AND cpgs.workspace_id = ${wid}))
      ORDER BY cgn.daily_velocity DESC NULLS LAST, cgn.saves DESC
      LIMIT ${limit} OFFSET ${offset};
    ` : await targetSql`
      SELECT cgn.*
      FROM candidate_graph_nodes cgn
      INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
      WHERE (LOWER(cgn.title) LIKE ${qPattern} ESCAPE '\\' OR LOWER(cgn.domain) LIKE ${qPattern} ESCAPE '\\' OR LOWER(COALESCE(cgn.ocr_text, '')) LIKE ${qPattern} ESCAPE '\\' OR cgn.candidate_pin_id LIKE ${qPattern} ESCAPE '\\')
        AND (${wid}::int IS NULL OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cgn.seed_pin_id AND cpgs.workspace_id = ${wid}))
      ORDER BY cgn.saves DESC NULLS LAST, cgn.daily_velocity DESC
      LIMIT ${limit} OFFSET ${offset};
    `;
  } else if (includeAllScopes) {
    rows = sort === 'velocity' ? await targetSql`
      SELECT * FROM candidate_graph_nodes cgn
      WHERE (${wid}::int IS NULL OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cgn.seed_pin_id AND cpgs.workspace_id = ${wid}))
      ORDER BY cgn.daily_velocity DESC NULLS LAST, cgn.saves DESC
      LIMIT ${limit} OFFSET ${offset};
    ` : await targetSql`
      SELECT * FROM candidate_graph_nodes cgn
      WHERE (${wid}::int IS NULL OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cgn.seed_pin_id AND cpgs.workspace_id = ${wid}))
      ORDER BY cgn.saves DESC NULLS LAST, cgn.daily_velocity DESC
      LIMIT ${limit} OFFSET ${offset};
    `;
  } else {
    rows = sort === 'velocity' ? await targetSql`
      SELECT cgn.*
      FROM candidate_graph_nodes cgn
      INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
      WHERE (${wid}::int IS NULL OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cgn.seed_pin_id AND cpgs.workspace_id = ${wid}))
      ORDER BY cgn.daily_velocity DESC NULLS LAST, cgn.saves DESC
      LIMIT ${limit} OFFSET ${offset};
    ` : await targetSql`
      SELECT cgn.*
      FROM candidate_graph_nodes cgn
      INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
      WHERE (${wid}::int IS NULL OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cgn.seed_pin_id AND cpgs.workspace_id = ${wid}))
      ORDER BY cgn.saves DESC NULLS LAST, cgn.daily_velocity DESC
      LIMIT ${limit} OFFSET ${offset};
    `;
  }

  return rows.map((r) => {
    const saves = Number(r.saves || 0);
    const ar = Number(r.aspect_ratio || 0.56);
    let format = 'ORGANIC PIN';
    if (r.is_product) format = 'PRODUCT CARD';
    else if (r.is_video) format = 'VIDEO PIN';
    else if (ar > 1.3) format = 'IDEA PIN';

    let engine = r.provenance_engine;
    if (!engine) {
      const age = Number(r.age_days || 180);
      const role = r.sequence_role || '';
      const vel = Number(r.daily_velocity || 0);
      if (r.is_product) engine = 'P2P_SHOPPING_CORPUS';
      else if (age <= 22 && saves < 800) engine = 'FRESH_COLD_START';
      else if (saves >= 6500 || vel >= 20.0) engine = 'P2P_NAVBOOST';
      else if (['DESSERT_HERO', 'BEVERAGE_PAIRING', 'PASTRY_BITES', 'SESSION_FINISHER'].includes(role) && saves >= 350) engine = 'P2P_RECGPT';
      else if (saves >= 1200) engine = 'P2P_RANDOMWALK';
      else engine = 'P2P_TWO_TOWER';
    }

    const velocity = Number(r.daily_velocity || 0);
    let velocityTier = 'stagnant';
    if (velocity >= 50) velocityTier = 'explosive';
    else if (velocity >= 10) velocityTier = 'trending';

    const prodScore = Number(r.individual_prod_score != null ? r.individual_prod_score : (r.is_product ? 203.29 : -17.58));
    const prodSpread = Number((203.29 - prodScore).toFixed(1));

    return {
      ...r,
      total_saves: saves,
      total_repins: Number(r.repins || 0),
      avg_save_rate: Number(r.save_rate || 0),
      daily_velocity: velocity,
      age_days: Number(r.age_days || 1),
      age_display: formatAge(r.age_days),
      velocity_tier: velocityTier,
      individual_prod_score: prodScore,
      prod_spread: prodSpread,
      sequence_role: r.sequence_role || 'DIRECT_MATCH',
      recgpt_transition_score: Number(r.recgpt_transition_score || 0),
      is_recgpt_candidate: Boolean(r.is_recgpt_candidate),
      culinary_color_name: getCulinaryColorName(r.dominant_color),
      winning_color: r.dominant_color || '#888888',
      format_type: format,
      is_vacuum_target: !r.is_product && saves >= 5000,
      engine_source: engine,
      image_url: r.image_url || '',
      is_video: Boolean(r.is_video),
      ingestion_method: r.ingestion_method || 'uploaded'
    };
  });
}

const BAKERY_SEED_LABEL_RE = /\b(muffin|muffins|cake|cakes|cookie|cookies|brownie|brownies|roll|rolls|cinnamon|pie|pies|tart|bread|cupcake|cupcakes|donut|donuts|pastry|pastries|bake|baking|dessert|sweet|chocolate|caramel|pumpkin spice)\b/i;

function selectRecgptPlaybookTriplet(rows = [], { isBakerySeed = false } = {}) {
  const ordered = [...(Array.isArray(rows) ? rows : [])].sort(
    (a, b) => Number(b?.saves || 0) - Number(a?.saves || 0) || String(a?.candidate_pin_id || '').localeCompare(String(b?.candidate_pin_id || ''))
  );
  const pickedIds = new Set();
  const pickedIndices = new Set();

  const pickByRoles = (preferredRoles) => {
    for (const role of preferredRoles) {
      for (let i = 0; i < ordered.length; i++) {
        const row = ordered[i];
        if (!row || row.sequence_role !== role) continue;
        const cid = String(row.candidate_pin_id || '');
        if (cid && pickedIds.has(cid)) continue;
        if (pickedIndices.has(i)) continue;
        if (cid) pickedIds.add(cid);
        pickedIndices.add(i);
        return row;
      }
    }
    return null;
  };

  const pickFallback = () => {
    for (let i = 0; i < ordered.length; i++) {
      const row = ordered[i];
      if (!row || pickedIndices.has(i)) continue;
      const cid = String(row.candidate_pin_id || '');
      if (cid && pickedIds.has(cid)) continue;
      if (cid) pickedIds.add(cid);
      pickedIndices.add(i);
      return row;
    }
    return null;
  };

  let dinnerAnchor = pickByRoles(isBakerySeed ? ['DESSERT_HERO', 'DINNER_ANCHOR'] : ['DINNER_ANCHOR']);
  let navboostSide = pickByRoles(isBakerySeed ? ['BEVERAGE_PAIRING', 'NAVBOOST_CO_VISITOR'] : ['NAVBOOST_CO_VISITOR']);
  let sessionFinisher = pickByRoles(isBakerySeed ? ['PASTRY_BITES', 'SESSION_FINISHER'] : ['SESSION_FINISHER']);

  if (!dinnerAnchor) dinnerAnchor = pickFallback();
  if (!navboostSide) navboostSide = pickFallback();
  if (!sessionFinisher) sessionFinisher = pickFallback();

  return { dinnerAnchor, navboostSide, sessionFinisher };
}

/**
 * 9. Fetch RecGPT Playbook Recommendation Triplet (single ROW_NUMBER() window query)
 */
export async function getRecgptPlaybookService(targetSql, { seedPinId, workspaceId = null }) {
  const wid = parseClusterWorkspaceId(workspaceId);
  if (seedPinId && wid !== null) {
    await assertClusterSeedInWorkspace(targetSql, seedPinId, wid);
  }
  const rankedRows = seedPinId
    ? await targetSql`
        WITH ranked AS (
          SELECT
            cgn.*,
            cs.label AS seed_label,
            ROW_NUMBER() OVER (
              PARTITION BY cgn.sequence_role
              ORDER BY cgn.saves DESC NULLS LAST, cgn.candidate_pin_id ASC
            ) AS role_rn,
            ROW_NUMBER() OVER (
              ORDER BY cgn.saves DESC NULLS LAST, cgn.candidate_pin_id ASC
            ) AS overall_rn
          FROM candidate_graph_nodes cgn
          LEFT JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
          WHERE cgn.seed_pin_id = ${seedPinId}
        )
        SELECT *
        FROM ranked
        WHERE role_rn <= 3 OR overall_rn <= 6
        ORDER BY overall_rn ASC;
      `
    : await targetSql`
        WITH ranked AS (
          SELECT
            cgn.*,
            ROW_NUMBER() OVER (
              PARTITION BY cgn.sequence_role
              ORDER BY cgn.saves DESC NULLS LAST, cgn.candidate_pin_id ASC
            ) AS role_rn,
            ROW_NUMBER() OVER (
              ORDER BY cgn.saves DESC NULLS LAST, cgn.candidate_pin_id ASC
            ) AS overall_rn
          FROM candidate_graph_nodes cgn
          INNER JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id
          WHERE (${wid}::int IS NULL OR EXISTS (
            SELECT 1 FROM campaign_pin_graph_seeds cpgs
            WHERE cpgs.seed_pin_id = cgn.seed_pin_id AND cpgs.workspace_id = ${wid}
          ))
        )
        SELECT *
        FROM ranked
        WHERE role_rn <= 3 OR overall_rn <= 6
        ORDER BY overall_rn ASC;
      `;

  const seedLabel = seedPinId ? String(rankedRows?.[0]?.seed_label || '') : '';
  const isBakerySeed = Boolean(seedPinId && BAKERY_SEED_LABEL_RE.test(seedLabel));
  const { dinnerAnchor, navboostSide, sessionFinisher } = selectRecgptPlaybookTriplet(rankedRows, { isBakerySeed });

  const formatCard = (node, defaultTitle, defaultRole, defaultPrep) => {
    if (!node) {
      return {
        title: defaultTitle,
        candidate_pin_id: '',
        saves: 0,
        save_rate: 0,
        daily_velocity: 0,
        recgpt_transition_score: 0,
        prep_time: defaultPrep,
        sequence_role: defaultRole,
        winning_color: '#888888',
        culinary_color_name: 'Pending Crawl Data',
        provenance_engine: 'P2P_RECGPT',
        is_pending_data: true
      };
    }
    return {
      title: node.title,
      candidate_pin_id: node.candidate_pin_id,
      saves: Number(node.saves || 0),
      save_rate: Number(node.save_rate || 0),
      daily_velocity: Number(node.daily_velocity || 0),
      recgpt_transition_score: Number(node.recgpt_transition_score || (Number(node.save_rate || 0) * 0.95).toFixed(1)),
      prep_time: defaultPrep,
      sequence_role: node.sequence_role || defaultRole,
      winning_color: node.dominant_color || '#888888',
      culinary_color_name: getCulinaryColorName(node.dominant_color),
      provenance_engine: node.provenance_engine || 'P2P_RECGPT',
      ocr_text: node.ocr_text || '',
      image_url: node.image_url || '',
      is_video: Boolean(node.is_video),
      ingestion_method: node.ingestion_method || 'uploaded'
    };
  };

  return {
    seed_pin_id: seedPinId,
    dinner_anchor: formatCard(dinnerAnchor, 'Slow Cooker Garlic Herb Butter Chicken & Red Potatoes', 'DINNER_ANCHOR', '15m'),
    navboost_co_visitor: formatCard(navboostSide, 'Cast Iron Skillet Garlic Cheddar Honey Biscuits', 'NAVBOOST_CO_VISITOR', '20m'),
    session_finisher: formatCard(sessionFinisher, 'Warm Skillet Salted Caramel Chocolate Chip Cookie with Vanilla Ice Cream', 'SESSION_FINISHER', '10m')
  };
}

/**
 * 10. Fetch Cluster Telemetry & Engine Quotas
 */
export async function getClusterTelemetryService(targetSql, { seedPinIdParam, workspaceId = null }) {
  const wid = parseClusterWorkspaceId(workspaceId);
  let seedPinId = seedPinIdParam;
  if (seedPinId && wid !== null) {
    await assertClusterSeedInWorkspace(targetSql, seedPinId, wid);
  }
  if (!seedPinId) {
    const latestSeed = await targetSql`
      SELECT cs.pin_id FROM cluster_seeds cs
      WHERE cs.last_crawled_at IS NOT NULL
        AND (${wid}::int IS NULL OR EXISTS (
          SELECT 1 FROM campaign_pin_graph_seeds cpgs
          WHERE cpgs.seed_pin_id = cs.pin_id AND cpgs.workspace_id = ${wid}
        ))
      ORDER BY cs.last_crawled_at DESC
      LIMIT 1;
    `;
    if (latestSeed.length > 0) {
      seedPinId = latestSeed[0].pin_id;
    }
  }

  if (!seedPinId) {
    return {
      recgpt_count: 0,
      navboost_count: 0,
      randomwalk_count: 0,
      two_tower_count: 0,
      fresh_candidate_count: 0,
      product_count: 0,
      total_engine_quota: 0,
      color_centroids: [],
      high_save_tokens: []
    };
  }

  const metricsRows = await targetSql`
    SELECT *
    FROM cluster_arbitrage_metrics
    WHERE seed_pin_id = ${seedPinId}
    ORDER BY analyzed_at DESC
    LIMIT 1;
  `;

  const m = metricsRows[0] || {};
  const recgpt = Number(m.recgpt_count || 0);
  const navboost = Number(m.navboost_count || 0);
  const randomwalk = Number(m.randomwalk_count || 0);
  const twoTower = Number(m.two_tower_count || 0);
  const fresh = Number(m.fresh_candidate_count || 0);
  const productCount = Number(m.product_count || 0);

  const totalEngineQuota = recgpt + navboost + randomwalk + twoTower + fresh || 1;
  const calcPct = (val) => Number(((val / totalEngineQuota) * 100).toFixed(1));

  const countRows = await targetSql`
    SELECT COUNT(*) AS count
    FROM candidate_graph_nodes
    WHERE seed_pin_id = ${seedPinId};
  `;
  const extractedCount = Number(countRows[0]?.count || 0);

  return {
    seed_pin_id: seedPinId,
    recgpt_count: recgpt,
    recgpt_pct: calcPct(recgpt),
    navboost_count: navboost,
    navboost_pct: calcPct(navboost),
    randomwalk_count: randomwalk,
    randomwalk_pct: calcPct(randomwalk),
    two_tower_count: twoTower,
    two_tower_pct: calcPct(twoTower),
    fresh_candidate_count: fresh,
    fresh_pct: calcPct(fresh),
    fresh_candidate_pct: calcPct(fresh),
    product_count: productCount,
    product_pct: calcPct(productCount),
    total_engine_quota: (totalEngineQuota > 1 ? totalEngineQuota : 0),
    extracted_count: extractedCount,
    commercial_gap_ratio: Number(m.commercial_gap_ratio || 0),
    color_centroids: m.winning_color_centroids || [],
    high_save_tokens: m.high_save_tokens || [],
    utility_snapshot: m.utility_snapshot || null,
    analyzed_at: m.analyzed_at || null
  };
}

/**
 * 11. Fetch Guided Search Capsules
 */
export async function getGuidedSearchService(targetSql, { seedPinId, workspaceId = null }) {
  const wid = parseClusterWorkspaceId(workspaceId);
  if (seedPinId && seedPinId !== 'all') {
    if (wid !== null) {
      await assertClusterSeedInWorkspace(targetSql, seedPinId, wid);
    }
    return await targetSql`
      SELECT g.*, s.label AS seed_label
      FROM seed_guided_search_capsules g
      LEFT JOIN cluster_seeds s ON s.pin_id = g.seed_pin_id
      WHERE g.seed_pin_id = ${seedPinId}
      ORDER BY g.discovered_at DESC;
    `;
  }
  return await targetSql`
    SELECT g.*, s.label AS seed_label
    FROM seed_guided_search_capsules g
    LEFT JOIN cluster_seeds s ON s.pin_id = g.seed_pin_id
    WHERE (${wid}::int IS NULL OR EXISTS (
      SELECT 1 FROM campaign_pin_graph_seeds cpgs
      WHERE cpgs.seed_pin_id = g.seed_pin_id AND cpgs.workspace_id = ${wid}
    ))
    ORDER BY g.discovered_at DESC;
  `;
}

/**
 * Computes Cross-Pillar Conviction Score and Pillar Convergence Count.
 * Integrates P2P candidate graph overlap, daily velocity growth, organic SERP presence, and domain arbitrage.
 */


/**
 * 12. Pixie Multi-Hit Intersections Ranking
 */
export async function getIntersectionsService(targetSql, { minOverlap = 2, limit = 1000, workspaceId = null }) {
  const wid = parseClusterWorkspaceId(workspaceId);
  const allSeeds = await targetSql`
    SELECT cs.pin_id, cs.label, cs.is_competitor
    FROM cluster_seeds cs
    WHERE (${wid}::int IS NULL OR EXISTS (
      SELECT 1 FROM campaign_pin_graph_seeds cpgs
      WHERE cpgs.seed_pin_id = cs.pin_id AND cpgs.workspace_id = ${wid}
    ));
  `.catch(() => []);
  const seedMap = new Map();
  for (const s of allSeeds) seedMap.set(s.pin_id, s);

  const rows = await targetSql`
    SELECT 
        c.candidate_pin_id,
        MAX(c.title) AS title,
        MAX(c.domain) AS domain,
        BOOL_OR(c.is_product) AS is_product,
        MAX(c.dominant_color) AS winning_color,
        MAX(c.ocr_text) AS ocr_text,
        MAX(c.aspect_ratio) AS aspect_ratio,
        MAX(c.daily_velocity) AS daily_velocity,
        MAX(c.pin_created_at) AS pin_created_at,
        MAX(c.sequence_role) AS sequence_role,
        MAX(c.provenance_engine) AS provenance_engine,
        MAX(c.repins) AS total_repins,
        MAX(c.image_url) AS image_url,
        BOOL_OR(c.is_video) AS is_video,
        MAX(c.ingestion_method) AS ingestion_method,
        ROUND(AVG(c.save_rate)::numeric, 2) AS avg_save_rate,
        COUNT(DISTINCT c.seed_pin_id) AS seed_overlap_count,
        ROUND(POWER(SUM(SQRT(GREATEST(c.saves, 1))), 2)::numeric, 2) AS pixie_multihit_score,
        MAX(c.saves) AS total_saves,
        ARRAY_AGG(DISTINCT c.seed_pin_id) AS originating_seeds
    FROM candidate_graph_nodes c
    INNER JOIN cluster_seeds cs ON cs.pin_id = c.seed_pin_id
    WHERE (${wid}::int IS NULL OR EXISTS (
      SELECT 1 FROM campaign_pin_graph_seeds cpgs
      WHERE cpgs.seed_pin_id = c.seed_pin_id AND cpgs.workspace_id = ${wid}
    ))
    GROUP BY c.candidate_pin_id
    HAVING COUNT(DISTINCT c.seed_pin_id) >= ${minOverlap}
    ORDER BY pixie_multihit_score DESC
    LIMIT ${limit};
  `.catch(() => []);

  const totalSeedsCount = Math.max((allSeeds || []).length, 1);
  const computedCouplings = (rows || []).map((r) => {
    const overlap = Number(r.seed_overlap_count || 1);
    const saves = Number(r.total_saves || 0);
    const multihitWeight = Math.sqrt(Math.max(saves, 1)) * overlap;
    const nodeStrength = Math.max(saves, 1);
    return multihitWeight / Math.sqrt(totalSeedsCount * nodeStrength);
  });
  const meanRho = computedCouplings.reduce((acc, v) => acc + v, 0) / Math.max(computedCouplings.length, 1);

  return (rows || []).map((r, idx) => {
    const saves = Number(r.total_saves || 0);
    const engine = r.provenance_engine || 'P2P_TWO_TOWER';
    const couplingRho = Number((computedCouplings[idx] || 0).toFixed(4));
    const passesRelativeThreshold = couplingRho >= (0.5 * meanRho);

    const ar = Number(r.aspect_ratio || 0.56);
    let format = 'ORGANIC PIN';
    if (r.is_product) format = 'PRODUCT CARD';
    else if (r.is_video) format = 'VIDEO PIN';
    else if (ar > 1.3) format = 'IDEA PIN';

    const seedDetails = (r.originating_seeds || []).map((sid) => {
      const found = seedMap.get(sid);
      return {
        pin_id: sid,
        label: found ? found.label : `Seed ${sid}`,
        is_competitor: found ? found.is_competitor : false
      };
    });

    const conviction = computeCrossPillarConvictionScore({
      seedOverlapCount: r.seed_overlap_count,
      dailyVelocity: r.daily_velocity,
      saves: r.total_saves,
      pixieScore: r.pixie_multihit_score,
      isProduct: r.is_product
    });

    return {
      ...r,
      engine_source: engine,
      coupling_rho: couplingRho,
      coupling_drift: !passesRelativeThreshold,
      format_type: format,
      culinary_color_name: getCulinaryColorName(r.winning_color),
      is_vacuum_target: !r.is_product && saves >= 5000,
      originating_seed_details: seedDetails,
      image_url: r.image_url || '',
      is_video: Boolean(r.is_video),
      ingestion_method: r.ingestion_method || 'uploaded',
      conviction_score: conviction.conviction_score,
      pillar_convergence_count: conviction.pillar_convergence_count,
      conviction_details: conviction
    };
  });
}

/**
 * 13. Import Raw JSON Payload into Graph Capsules and Candidates
 */
export async function importRawJsonClusterDataService(targetSql, { seedPinId, parsedBlocks }) {
  const items = [];
  for (const block of parsedBlocks) {
    const resp = block?.resource_response || block;
    if (Array.isArray(resp?.data)) {
      items.push(...resp.data);
    } else if (Array.isArray(resp)) {
      items.push(...resp);
    }
  }

  if (items.length === 0) {
    throw new Error('No data items found in JSON (expected resource_response.data array)');
  }

  let authoritativeCounts = null;
  for (const item of items) {
    if (!authoritativeCounts && item?.aux_fields?.candidate_counts) {
      try {
        const rawCounts = typeof item.aux_fields.candidate_counts === 'string'
          ? JSON.parse(item.aux_fields.candidate_counts)
          : item.aux_fields.candidate_counts;
        authoritativeCounts = {
          navboost: Number(rawCounts["P2P_NAVBOOST_CAND"] || 0),
          recgpt: Number(rawCounts["P2P_RECGPT"] || 0),
          randomwalk: Number(rawCounts["P2P_RANDOMWALK_CAND"] || 0),
          two_tower: Number(rawCounts["P2P_TWO_TOWER_EMBEDDING_CAND"] || 0),
          fresh: Number(rawCounts["P2P_TWO_TOWER_MID_FUNNEL_FRESH_EMBEDDING_CAND"] || 0)
        };
      } catch (e) {}
    }
  }

  const capturedCapsules = [];
  const inspectAndCapture = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    const hasExplore = (
      obj.type === 'explorearticle' ||
      obj.story_type === 'BUBBLE_ONE_COL' ||
      obj.story_type === 'explore_article' ||
      obj.story_type === 'guide' ||
      Boolean(obj.cover_images && (obj.title?.format || obj.title)) ||
      Boolean(obj.cover_image && (obj.title?.format || obj.title)) ||
      Boolean(obj.node_id && String(obj.node_id).startsWith('RXhwbG9yZ'))
    );
    if (hasExplore) {
      const titleVal = obj.title?.format || obj.title?.text || obj.title?.title || obj.title || obj.copy?.title || obj.query || obj.label;
      const qTerm = typeof titleVal === 'string' ? titleVal.trim() : (titleVal?.format || '');
      if (qTerm && !['more to explore', 'related pins', 'ideas', 'explore'].includes(qTerm.toLowerCase())) {
        const imgUrl = (
          obj.cover_images?.[0]?.['750x']?.url ||
          obj.cover_images?.[0]?.url ||
          obj.cover_image?.['750x']?.url ||
          obj.cover_image?.url ||
          obj.images?.['750x']?.url ||
          obj.images?.['474x']?.url ||
          obj.images?.orig?.url ||
          obj.image_large_url ||
          ''
        );
        const searchUrl = obj.link || obj.action_link || obj.url || `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(qTerm)}`;
        capturedCapsules.push({
          seed_pin_id: seedPinId,
          query_term: qTerm,
          normalized_query: qTerm.toLowerCase().trim(),
          image_url: imgUrl,
          search_url: searchUrl,
          node_id: String(obj.node_id || obj.id || '')
        });
      }
    }
    if (Array.isArray(obj.objects)) for (const s of obj.objects) inspectAndCapture(s);
    if (Array.isArray(obj.items)) for (const s of obj.items) inspectAndCapture(s);
    if (Array.isArray(obj.bubbles)) for (const s of obj.bubbles) inspectAndCapture(s);
    if (Array.isArray(obj.expanded_viewport_objects)) for (const s of obj.expanded_viewport_objects) inspectAndCapture(s);
  };

  for (const item of items) inspectAndCapture(item);

  if (seedPinId) {
    await targetSql`
      INSERT INTO cluster_seeds (pin_id, label)
      VALUES (${seedPinId}, ${'Seed ' + seedPinId})
      ON CONFLICT (pin_id) DO NOTHING;
    `;
  }

  if (capturedCapsules.length > 0) {
    const dedupCapMap = new Map();
    for (const cap of capturedCapsules) {
      if (cap?.normalized_query) dedupCapMap.set(`${cap.seed_pin_id}_${cap.normalized_query}`, cap);
    }
    const uniqueCaps = Array.from(dedupCapMap.values());
    await targetSql`
      INSERT INTO seed_guided_search_capsules (
        seed_pin_id, query_term, normalized_query, image_url, search_url, node_id, discovered_at
      )
      SELECT
        u.seed_pin_id, u.query_term, u.normalized_query, u.image_url, u.search_url, u.node_id, NOW()
      FROM jsonb_to_recordset(${jsonbParam(targetSql, uniqueCaps)}) AS u(
        seed_pin_id text,
        query_term text,
        normalized_query text,
        image_url text,
        search_url text,
        node_id text
      )
      ON CONFLICT (seed_pin_id, normalized_query) DO UPDATE SET
        image_url = EXCLUDED.image_url,
        search_url = EXCLUDED.search_url,
        node_id = EXCLUDED.node_id;
    `;
  }

  const rawCandidates = [];
  for (const item of items) {
    const list = [];
    if (item.type === 'pin' || item.images || item.story_pin_data) list.push(item);
    if (Array.isArray(item.pins)) list.push(...item.pins);
    if (Array.isArray(item.objects)) list.push(...item.objects.filter(o => o.type === 'pin' || o.images));

    for (const p of list) {
      const candidatePinId = String(p.id || p.pin_id || '').trim();
      if (!candidatePinId || candidatePinId === seedPinId || candidatePinId.startsWith('-') || !/^\d+$/.test(candidatePinId)) continue;

      const creatorLinkMeta = extractCreatorAndLinkMeta(p);
      const title = (p.title || p.grid_title || p.auto_alt_text || p.description || '').slice(0, 255).trim() || `Pin ${candidatePinId}`;
      const rawDomain = p.domain || p.link_domain?.id || p.link || '';
      const cleanDomain = creatorLinkMeta.clean_domain || normalizeCleanDomain(rawDomain, { strictFqdn: true }) || null;
      const fallbackDom = String(p.domain || p.link_domain?.id || '').trim();
      const normalizedFallbackDom = fallbackDom && !['uploaded by user', 'uploaded-by-user', 'organic'].includes(fallbackDom.toLowerCase())
        ? fallbackDom.toLowerCase()
        : '';
      const domain = cleanDomain || normalizedFallbackDom || 'uploaded by user';
      const rawColor = (p.dominant_color && typeof p.dominant_color === 'string') ? p.dominant_color.trim() : '';
      const dominantColor = (rawColor && rawColor.toLowerCase() !== '#888888') ? rawColor : null;
      const saves = Number(p.aggregated_pin_data?.aggregated_stats?.saves ?? p.save_count ?? p.saves ?? 0);
      const repins = Number(p.repin_count || 0);
      const saveRate = saves > 0 ? Number(((repins / saves) * 100).toFixed(2)) : 0;
      const isProduct = Boolean(p.is_eligible_for_pdp || (p.price_value && Number(p.price_value) > 0) || p.product_metadata || (Array.isArray(p.shopping_flags) && p.shopping_flags.length > 0));
      const ocrText = p.auto_alt_text || '';
      const imageUrl = p.images?.['236x']?.url || p.images?.['474x']?.url || p.images?.orig?.url || p.image_large_url || '';
      const isVideo = Boolean(p.is_video || p.videos != null);
      const ingestionMethod = p.method || 'RAW_PAYLOAD_DIRECT_IMPORT';

      let pinCreatedAt = p.created_at ? new Date(p.created_at).toISOString() : new Date(Date.now() - 180 * 86400000).toISOString();
      const ageDays = Math.max(1, Math.floor((Date.now() - new Date(pinCreatedAt).getTime()) / 86400000));
      const dailyVelocity = Number((saves / ageDays).toFixed(2));
      const provenanceEngine = saves >= 30000 ? 'P2P_NAVBOOST' : (saves >= 8000 ? 'P2P_RANDOMWALK' : 'P2P_TWO_TOWER');

      rawCandidates.push({
        seed_pin_id: seedPinId,
        candidate_pin_id: candidatePinId,
        title,
        dominant_color: dominantColor,
        aspect_ratio: 0.56,
        saves,
        repins,
        save_rate: saveRate,
        domain,
        clean_domain: cleanDomain,
        destination_url: creatorLinkMeta.destination_url,
        creator_username: creatorLinkMeta.creator_username,
        creator_name: creatorLinkMeta.creator_name,
        is_product: isProduct,
        ocr_text: ocrText,
        pin_created_at: pinCreatedAt,
        age_days: ageDays,
        daily_velocity: dailyVelocity,
        provenance_engine: provenanceEngine,
        individual_prod_score: isProduct ? 203.29 : -17.58,
        recgpt_transition_score: Number((saveRate * 0.9).toFixed(1)),
        sequence_role: 'DIRECT_MATCH',
        is_recgpt_candidate: false,
        visual_entropy_score: 0.5,
        image_url: imageUrl,
        is_video: isVideo,
        ingestion_method: ingestionMethod
      });
    }
  }

  if (rawCandidates.length > 0) {
    await upsertCandidateGraphEdges(targetSql, rawCandidates, {
      mode: 'deep',
      chunkSize: 250,
      defaultSeedPinId: seedPinId
    });
  }

  if (authoritativeCounts) {
    const existingMetrics = await targetSql`
      SELECT id FROM cluster_arbitrage_metrics
      WHERE seed_pin_id = ${seedPinId}
      ORDER BY analyzed_at DESC
      LIMIT 1;
    `;

    if (existingMetrics.length > 0) {
      await targetSql`
        UPDATE cluster_arbitrage_metrics
        SET
          recgpt_count = ${authoritativeCounts.recgpt},
          navboost_count = ${authoritativeCounts.navboost},
          randomwalk_count = ${authoritativeCounts.randomwalk},
          two_tower_count = ${authoritativeCounts.two_tower},
          fresh_candidate_count = ${authoritativeCounts.fresh},
          analyzed_at = NOW()
        WHERE id = ${existingMetrics[0].id};
      `;
    }
  }

  return {
    candidates_imported: rawCandidates.length,
    capsules_imported: capturedCapsules.length,
    authoritative_counts: authoritativeCounts
  };
}

/**
 * 14. Discovery Typeahead with Volume & Trend Enrichment
 * // [INVARIANT: DISCOVERY-ENRICHMENT]
 */
export async function getDiscoveryTypeaheadService({ cleanQ }) {
  const result = await fetchKeywordTypeahead(cleanQ);

  // Prepend root seed keyword at index 0 so user sees the searched term's volume & taxonomy
  let targetSuggestions = Array.isArray(result?.suggestions) ? [...result.suggestions] : [];
  if (cleanQ.length >= 2) {
    const lowerQ = cleanQ.toLowerCase();
    const exists = targetSuggestions.some(item => {
      const s = typeof item === 'string' ? item : (item.term || item.query || '');
      return s.trim().toLowerCase() === lowerQ;
    });
    if (!exists) {
      targetSuggestions.unshift({ term: cleanQ, is_seed: true });
    } else {
      targetSuggestions = targetSuggestions.map(item => {
        const s = typeof item === 'string' ? item : (item.term || item.query || '');
        if (s.trim().toLowerCase() === lowerQ) {
          return { term: s.trim(), is_seed: true };
        }
        return item;
      });
      const seedIdx = targetSuggestions.findIndex(item => (typeof item === 'object' && item.is_seed));
      if (seedIdx > 0) {
        const [seedItem] = targetSuggestions.splice(seedIdx, 1);
        targetSuggestions.unshift(seedItem);
      }
    }
  }

  if (targetSuggestions.length > 0) {
    // Bound live suggestion lookups to <= 8 terms to keep latency low and avoid Pinterest rate-limiting
    const boundedSuggestions = targetSuggestions.slice(0, 8);
    const suggestionTerms = boundedSuggestions.map(item => 
      typeof item === 'string' ? item : (item.term || item.query || '')
    ).filter(Boolean);

    const interestSem = new Semaphore(4);
    const [velocityMapResult, enriched] = await Promise.all([
      fetchPinterestBatchVelocity(cleanQ, suggestionTerms).catch(() => new Map()),
      Promise.allSettled(boundedSuggestions.map((item) => interestSem.run(async () => {
        const termStr = typeof item === 'string' ? item : (item.term || item.query || '');
        const isSeed = (typeof item === 'object' && Boolean(item.is_seed)) || (termStr.toLowerCase() === cleanQ.toLowerCase());
        try {
          const interest = await fetchPinterestInterestVolume(termStr);
          const hasAnno = interest && interest.id && String(interest.id) !== '0' && (interest.internal_search_count > 0);
          const breadcrumbs = (hasAnno && Array.isArray(interest.seo_breadcrumbs)) ? interest.seo_breadcrumbs : [];
          return {
            term: termStr,
            is_seed: isSeed,
            search_volume: hasAnno ? interest.internal_search_count : null,
            annotation_id: hasAnno ? interest.id : null,
            category_tree: breadcrumbs,
            category_path: breadcrumbs.length > 0 ? breadcrumbs.join(' > ') : '',
            url: hasAnno && interest.url_name ? `https://www.pinterest.com/ideas/${interest.url_name}/${interest.id}/` : null
          };
        } catch (_) {
          return { term: termStr, is_seed: isSeed, search_volume: null, annotation_id: null, category_tree: [], category_path: '', url: null };
        }
      })))
    ]);

    const velocityMap = (velocityMapResult instanceof Map) ? velocityMapResult : new Map();

    result.success = true;
    result.term = cleanQ;
    result.suggestions = suggestionTerms;
    result.enriched_suggestions = enriched.map((r, i) => {
      const base = r.status === 'fulfilled' ? r.value : { 
        term: suggestionTerms[i] || '', 
        is_seed: (suggestionTerms[i] || '').toLowerCase() === cleanQ.toLowerCase(), 
        search_volume: null, 
        category_tree: [], 
        category_path: '', 
        url: null 
      };
      const cleanT = String(base.term || '').trim().toLowerCase();
      const velData = velocityMap.get(cleanT);
      return {
        ...base,
        weekly_change: (velData && typeof velData.weekly_change === 'number') ? velData.weekly_change : null,
        monthly_change: (velData && typeof velData.monthly_change === 'number') ? velData.monthly_change : null,
        yearly_change: (velData && typeof velData.yearly_change === 'number') ? velData.yearly_change : null,
        velocity_30d: (velData && typeof velData.velocity_30d === 'number') ? velData.velocity_30d : null,
        counts: Array.isArray(velData?.counts) ? velData.counts : [],
        has_prediction: Boolean(velData?.hasPrediction)
      };
    });
  }

  return result;
}

/**
 * Cross-Pillar P2P-to-SERP Convergence Engine
 * 
 * Joins Candidate Graph Nodes (Pillar 1 P2P graph) with Universal Master Pins,
 * Organic Keyword SERP Positions (Pillar 2 SERP monopoly), and Domain Intelligence Rollup (Pillar 4 WHOIS & monetization)
 * to rank viral organic arbitrage targets.
 */
export async function getCrossPillarArbitrageTargets(sql, options = {}) {
  const sp = options.searchParams;
  const rawLimit = options.limit ?? sp?.get?.('limit');
  const rawOffset = options.offset ?? sp?.get?.('offset');
  const rawMinVel = options.minVelocity ?? sp?.get?.('min_velocity') ?? sp?.get?.('minVelocity');
  const rawMinScore = options.minScore ?? sp?.get?.('min_score') ?? sp?.get?.('minScore');
  const rawMaxAge = options.maxDomainAgeDays ?? sp?.get?.('max_domain_age_days') ?? sp?.get?.('maxDomainAgeDays');
  const rawSeedId = options.seedPinId ?? sp?.get?.('seed_pin_id') ?? sp?.get?.('seedPinId');

  const parsedLim = Number(rawLimit);
  const parsedOff = Number(rawOffset);
  const parsedMinVel = Number(rawMinVel);
  const parsedMinScore = Number(rawMinScore);
  const parsedMaxAge = rawMaxAge != null && String(rawMaxAge).trim() !== '' ? Number(rawMaxAge) : null;

  const lim = Math.max(1, Math.min(Number.isFinite(parsedLim) && parsedLim > 0 ? Math.floor(parsedLim) : 50, 200));
  const off = Math.max(0, Number.isFinite(parsedOff) && parsedOff >= 0 ? Math.floor(parsedOff) : 0);
  const minVel = Math.max(0, Number.isFinite(parsedMinVel) ? parsedMinVel : 0);
  const minScore = Math.max(0, Number.isFinite(parsedMinScore) ? parsedMinScore : 0);
  const maxAge = parsedMaxAge !== null && Number.isFinite(parsedMaxAge) && parsedMaxAge >= 0 ? Math.floor(parsedMaxAge) : null;
  const seedId = rawSeedId && String(rawSeedId).trim() !== '' ? String(rawSeedId).trim() : null;
  const wid = parseClusterWorkspaceId(options.workspaceId ?? options.workspace_id);

  try {
    const rows = await sql`
      WITH scored AS (
        SELECT
          cgn.candidate_pin_id AS pin_id,
          COALESCE(NULLIF(ump.title, ''), NULLIF(cgn.title, ''), '') AS title,
          COALESCE(NULLIF(ump.clean_domain, ''), NULLIF(cgn.domain, ''), '') AS clean_domain,
          COALESCE(NULLIF(ump.destination_url, ''), NULLIF(cgn.destination_url, ''), '') AS destination_url,
          COALESCE(NULLIF(ump.image_url, ''), NULLIF(cgn.image_url, ''), '') AS image_url,
          COALESCE(NULLIF(ump.creator_username, ''), NULLIF(cgn.creator_username, ''), '') AS creator_username,
          COALESCE(ump.board_name, '') AS board_name,
          COALESCE(ump.save_count, cgn.saves, 0)::bigint AS save_count,
          COALESCE(ump.repin_count, cgn.repins, 0)::bigint AS repin_count,
          COALESCE(ump.daily_save_velocity, cgn.daily_velocity, 0)::numeric AS velocity,
          MAX(cgn.recgpt_transition_score)::numeric AS p2p_transition_score,
          COUNT(DISTINCT cgn.seed_pin_id)::int AS seed_clusters_count,
          COUNT(DISTINCT ksp.keyword_id) FILTER (WHERE ksp.is_displaced = FALSE)::int AS organic_keywords_count,
          MIN(ksp.rank_position) FILTER (WHERE ksp.is_displaced = FALSE)::int AS best_serp_rank,
          dir.age_days::int AS domain_age_days,
          dir.age_years::numeric AS domain_age_years,
          COALESCE(dir.ad_network, 'unchecked') AS ad_network,
          COALESCE(dir.arbitrage_score, 0)::numeric AS domain_arbitrage_score,
          ROUND(
            (
              (COALESCE(MAX(cgn.recgpt_transition_score), 0) * 30.0) +
              (LN(GREATEST(1.0, 1.0 + COALESCE(ump.daily_save_velocity, cgn.daily_velocity, 0))) * 15.0) +
              (COUNT(DISTINCT ksp.keyword_id) FILTER (WHERE ksp.is_displaced = FALSE) * 10.0) +
              (CASE 
                WHEN dir.age_days IS NOT NULL AND dir.age_days <= 365 THEN 25.0
                WHEN dir.age_days IS NOT NULL AND dir.age_days <= 730 THEN 15.0
                WHEN dir.age_days IS NOT NULL AND dir.age_days <= 1095 THEN 5.0
                ELSE 0.0
              END)
            )::numeric,
            2
          ) AS convergence_score
        FROM candidate_graph_nodes cgn
        JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
        LEFT JOIN keyword_serp_positions ksp ON ksp.pin_id = cgn.candidate_pin_id
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
              AND (${wid}::int IS NULL OR kip.workspace_id = ${wid})
          )
          AND (${wid}::int IS NULL OR EXISTS (
            SELECT 1
            FROM keyword_folder_items kfi_ws
            JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
            WHERE kfi_ws.keyword_id = ksp.keyword_id
              AND kf_ws.workspace_id = ${wid}
          ))
        LEFT JOIN domain_intelligence_rollup dir ON dir.domain = COALESCE(NULLIF(ump.clean_domain, ''), NULLIF(cgn.domain, ''))
        WHERE cgn.is_product = FALSE
          AND COALESCE(ump.is_product, FALSE) = FALSE
          AND (${wid}::int IS NULL OR EXISTS (
            SELECT 1 FROM campaign_pin_graph_seeds cpgs
            WHERE cpgs.seed_pin_id = cgn.seed_pin_id AND cpgs.workspace_id = ${wid}
          ))
          AND (${seedId}::text IS NULL OR cgn.seed_pin_id = ${seedId})
          AND COALESCE(ump.daily_save_velocity, cgn.daily_velocity, 0) >= ${minVel}
          AND (${maxAge}::int IS NULL OR (dir.age_days IS NOT NULL AND dir.age_days <= ${maxAge}))
        GROUP BY 
          cgn.candidate_pin_id,
          ump.title, cgn.title,
          ump.clean_domain, cgn.domain,
          ump.destination_url, cgn.destination_url,
          ump.image_url, cgn.image_url,
          ump.creator_username, cgn.creator_username,
          ump.board_name,
          ump.save_count, cgn.saves,
          ump.repin_count, cgn.repins,
          ump.daily_save_velocity, cgn.daily_velocity,
          dir.age_days, dir.age_years, dir.ad_network, dir.arbitrage_score
      ),
      filtered AS (
        SELECT *
        FROM scored
        WHERE (${minScore}::numeric <= 0 OR convergence_score >= ${minScore}::numeric)
      )
      SELECT
        f.*,
        COUNT(*) OVER()::int AS full_count
      FROM filtered f
      ORDER BY f.convergence_score DESC, f.velocity DESC, f.p2p_transition_score DESC
      LIMIT ${lim} OFFSET ${off};
    `;

    const total = rows.length > 0 ? Number(rows[0].full_count || 0) : 0;
    const items = rows.map(r => ({
      pin_id: r.pin_id,
      title: r.title,
      clean_domain: r.clean_domain,
      destination_url: r.destination_url,
      image_url: r.image_url,
      creator_username: r.creator_username,
      board_name: r.board_name,
      save_count: Number(r.save_count || 0),
      repin_count: Number(r.repin_count || 0),
      velocity: Number(r.velocity || 0),
      p2p_transition_score: Number(r.p2p_transition_score || 0),
      seed_clusters_count: Number(r.seed_clusters_count || 0),
      organic_keywords_count: Number(r.organic_keywords_count || 0),
      best_serp_rank: r.best_serp_rank != null ? Number(r.best_serp_rank) : null,
      domain_age_days: r.domain_age_days != null ? Number(r.domain_age_days) : null,
      domain_age_years: r.domain_age_years != null ? Number(r.domain_age_years) : null,
      ad_network: r.ad_network,
      domain_arbitrage_score: Number(r.domain_arbitrage_score || 0),
      convergence_score: Number(r.convergence_score || 0)
    }));

    return {
      success: true,
      total,
      count: items.length,
      limit: lim,
      offset: off,
      targets: items,
      items
    };
  } catch (err) {
    console.warn(`[getCrossPillarArbitrageTargets] Error querying convergence targets:`, err.message);
    return {
      success: false,
      error: err.message,
      total: 0,
      count: 0,
      targets: [],
      items: []
    };
  }
}
