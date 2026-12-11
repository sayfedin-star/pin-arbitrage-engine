/**
 * src/modules/related-pins/seed-writer.mjs
 *
 * Layer-3 Related Pins Cluster Seed Bulk Writer.
 * Shared by Newborn promotions, Related Pins auto-trigger, and workspace-scoped
 * `campaign_pin_graph_seeds` enrollment.
 */

import { parseStrictPositiveInt as parseClusterWorkspaceId } from '../../lib/validators.mjs';
import { activeCampaignFolderFilterSql } from '../../lib/sql-guards.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';

const VALID_SEED_SOURCE_TYPES = new Set(['manual', 'trigger', 'newborn', 'search']);
const VALID_SEED_STATUSES = new Set(['queued', 'crawled', 'failed']);

/**
 * Bulk Create or Update Cluster Seeds.
 * Uses `jsonb_to_recordset` via `jsonbParam(tx, uniqueSeeds)` for atomic bulk ingestion,
 * preserves cross-workspace `WHERE NOT EXISTS` ownership protection, and links
 * ascending deduplicated `UNNEST` pin IDs into `universal_master_pins` and
 * `campaign_pin_graph_seeds`.
 */
export async function bulkCreateClusterSeedsService(
  targetSql,
  uniqueSeeds,
  {
    workspaceId = null,
    folderId = null,
    sourceType = 'manual',
    status = 'queued'
  } = {}
) {
  const wid = parseClusterWorkspaceId(workspaceId);
  const fid = parseClusterWorkspaceId(folderId);
  const cleanSourceType = VALID_SEED_SOURCE_TYPES.has(String(sourceType || '').trim().toLowerCase())
    ? String(sourceType).trim().toLowerCase()
    : 'manual';
  const cleanStatus = VALID_SEED_STATUSES.has(String(status || '').trim().toLowerCase())
    ? String(status).trim().toLowerCase()
    : 'queued';

  const dedupedByPin = new Map();
  for (const seed of (Array.isArray(uniqueSeeds) ? uniqueSeeds : [])) {
    const pinId = String(seed?.pin_id || '').trim().replace(/^seed:/i, '').trim();
    if (!pinId) continue;
    dedupedByPin.set(pinId, {
      pin_id: pinId,
      label: String(seed?.label || `Pin ${pinId}`).slice(0, 255),
      is_competitor: Boolean(seed?.is_competitor)
    });
  }
  const sortedSeeds = Array.from(dedupedByPin.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  if (sortedSeeds.length === 0) return [];

  return await runInTx(targetSql, async (tx) => {
    const upserted = await tx`
      INSERT INTO cluster_seeds (pin_id, label, is_competitor, created_at)
      SELECT u.pin_id, u.label, u.is_competitor, NOW()
      FROM jsonb_to_recordset(${jsonbParam(tx, sortedSeeds)}) AS u(
        pin_id text,
        label text,
        is_competitor boolean
      )
      ORDER BY u.pin_id ASC
      ON CONFLICT (pin_id) DO UPDATE SET
        label = EXCLUDED.label,
        is_competitor = EXCLUDED.is_competitor
      WHERE NOT EXISTS (
        SELECT 1
        FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.seed_pin_id = cluster_seeds.pin_id
          AND cpgs.status = 'crawled'
          AND (${wid}::int IS NOT NULL AND cpgs.workspace_id <> ${wid})
      )
      AND NOT EXISTS (
        SELECT 1
        FROM competitor_seed_pins csp
        WHERE csp.pin_id = cluster_seeds.pin_id
          AND csp.last_crawled_at IS NOT NULL
          AND (${wid}::int IS NOT NULL AND csp.workspace_id <> ${wid})
      )
      AND NOT EXISTS (
        SELECT 1
        FROM workspace_watchlist ww
        WHERE ww.entity_type = 'pin'
          AND ww.entity_key = cluster_seeds.pin_id
          AND ww.last_swept_at IS NOT NULL
          AND (${wid}::int IS NOT NULL AND ww.workspace_id <> ${wid})
      )
      RETURNING pin_id, label, is_competitor, last_crawled_at;
    `;

    const allPinIds = sortedSeeds.map((s) => s.pin_id);

    if (wid !== null && fid !== null && allPinIds.length > 0) {
      await tx`
        INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
        SELECT p.pin_id, 'related', NOW(), NULL
        FROM UNNEST(${allPinIds}::text[]) AS p(pin_id)
        ORDER BY p.pin_id ASC
        ON CONFLICT (pin_id) DO NOTHING;
      `;
      await tx`
        WITH target_seeds AS (
          SELECT
            ${fid}::int AS folder_id,
            ${wid}::int AS workspace_id,
            p.pin_id
          FROM UNNEST(${allPinIds}::text[]) AS p(pin_id)
          ORDER BY p.pin_id ASC
        )
        INSERT INTO campaign_pin_graph_seeds (
          folder_id, workspace_id, seed_pin_id, source_type, status, last_crawled_at, created_at
        )
        SELECT
          ts.folder_id,
          ts.workspace_id,
          ts.pin_id,
          ${cleanSourceType},
          ${cleanStatus},
          CASE WHEN ${cleanStatus} = 'crawled' THEN NOW() ELSE NULL END,
          NOW()
        FROM target_seeds ts
        ORDER BY ts.pin_id ASC
        ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
          status = CASE
            WHEN ${cleanStatus} = 'crawled' THEN 'crawled'
            WHEN campaign_pin_graph_seeds.status = 'failed' OR ${cleanStatus} = 'queued' THEN ${cleanStatus}
            ELSE campaign_pin_graph_seeds.status
          END,
          last_crawled_at = CASE
            WHEN ${cleanStatus} = 'crawled' THEN NOW()
            ELSE campaign_pin_graph_seeds.last_crawled_at
          END;
      `;
    }

    if (Array.isArray(upserted) && upserted.length === allPinIds.length) {
      return upserted;
    }

    const existingRows = allPinIds.length > 0
      ? await tx`
          SELECT pin_id, label, is_competitor, last_crawled_at
          FROM cluster_seeds
          WHERE pin_id = ANY(${allPinIds}::text[]);
        `
      : [];
    return (Array.isArray(existingRows) && existingRows.length > 0) ? existingRows : (upserted || []);
  });
}

/**
 * Automatically links owning active campaigns in `workspaceId` into `campaign_pin_graph_seeds`
 * for the given `pinIds` (discovering membership via `campaign_tracked_pins`, campaign SERP
 * `keyword_folder_items` + `keyword_serp_positions`, and `workspace_newborn_pins`).
 * When `status === 'crawled'`, stamps `status = 'crawled'` and `last_crawled_at = NOW()`.
 */
export async function linkOwningWorkspaceCampaignSeedsTx(tx, {
  workspaceId,
  pinIds = [],
  sourceType = 'manual',
  status = 'queued'
} = {}) {
  const wid = parseClusterWorkspaceId(workspaceId);
  const cleanIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds])
      .map((id) => String(id || '').trim().replace(/^seed:/i, '').trim())
      .filter((id) => /^\d{10,30}$/.test(id))
  )).sort((a, b) => a.localeCompare(b));
  if (!wid || cleanIds.length === 0 || typeof tx !== 'function') return 0;

  const cleanSource = VALID_SEED_SOURCE_TYPES.has(String(sourceType || '').trim().toLowerCase())
    ? String(sourceType).trim().toLowerCase()
    : 'manual';
  const cleanStatus = VALID_SEED_STATUSES.has(String(status || '').trim().toLowerCase())
    ? String(status).trim().toLowerCase()
    : 'queued';

  await tx`
    INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
    SELECT p.pin_id, 'related', NOW(), NULL
    FROM UNNEST(${cleanIds}::text[]) AS p(pin_id)
    ORDER BY p.pin_id ASC
    ON CONFLICT (pin_id) DO NOTHING;
  `;

  const linkedRows = await tx`
    WITH owning_pairs AS (
      SELECT DISTINCT ctp.folder_id, ctp.pin_id
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ${wid}
      WHERE ctp.workspace_id = ${wid}
        AND ctp.pin_id = ANY(${cleanIds}::text[])
        AND ctp.is_active = TRUE
        AND ${activeCampaignFolderFilterSql(tx, 'kf')}
      UNION
      SELECT DISTINCT kfi.folder_id, ksp.pin_id
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi ON kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ${wid}
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = ${wid}
      WHERE ksp.workspace_id = ${wid}
        AND ksp.pin_id = ANY(${cleanIds}::text[])
        AND ${activeCampaignFolderFilterSql(tx, 'kf')}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION
      SELECT DISTINCT wnp.folder_id, wnp.pin_id
      FROM workspace_newborn_pins wnp
      JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = ${wid}
      WHERE wnp.workspace_id = ${wid}
        AND wnp.folder_id IS NOT NULL
        AND wnp.pin_id = ANY(${cleanIds}::text[])
        AND wnp.stage <> 'discarded'
        AND ${activeCampaignFolderFilterSql(tx, 'kf')}
    )
    INSERT INTO campaign_pin_graph_seeds (
      folder_id, workspace_id, seed_pin_id, source_type, status, last_crawled_at, created_at
    )
    SELECT
      op.folder_id,
      ${wid},
      op.pin_id,
      ${cleanSource},
      ${cleanStatus},
      CASE WHEN ${cleanStatus} = 'crawled' THEN NOW() ELSE NULL END,
      NOW()
    FROM owning_pairs op
    ORDER BY op.folder_id ASC, op.pin_id ASC
    ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
      status = CASE
        WHEN ${cleanStatus} = 'crawled' THEN 'crawled'
        WHEN campaign_pin_graph_seeds.status = 'failed' THEN ${cleanStatus}
        ELSE campaign_pin_graph_seeds.status
      END,
      last_crawled_at = CASE
        WHEN ${cleanStatus} = 'crawled' THEN NOW()
        ELSE campaign_pin_graph_seeds.last_crawled_at
      END
    WHERE campaign_pin_graph_seeds.workspace_id = ${wid}
    RETURNING folder_id, seed_pin_id;
  `;

  return Array.isArray(linkedRows) ? linkedRows.length : 0;
}
