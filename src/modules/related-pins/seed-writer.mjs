/**
 * src/modules/related-pins/seed-writer.mjs
 *
 * Layer-3 Related Pins Cluster Seed Bulk Writer.
 * Shared by Newborn promotions, Related Pins auto-trigger, and workspace-scoped
 * `campaign_pin_graph_seeds` enrollment.
 */

import { jsonbParam } from '../../db/client.mjs';

const VALID_SEED_SOURCE_TYPES = new Set(['manual', 'trigger', 'newborn', 'search']);
const VALID_SEED_STATUSES = new Set(['queued', 'crawled', 'failed']);

function parseClusterWorkspaceId(workspaceId) {
  const n = Number(workspaceId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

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
  const runInTx = async (fn) => (typeof targetSql?.begin === 'function' ? targetSql.begin(fn) : fn(targetSql));

  const dedupedByPin = new Map();
  for (const seed of (Array.isArray(uniqueSeeds) ? uniqueSeeds : [])) {
    const pinId = String(seed?.pin_id || '').trim();
    if (!pinId) continue;
    dedupedByPin.set(pinId, {
      pin_id: pinId,
      label: String(seed?.label || `Pin ${pinId}`).slice(0, 255),
      is_competitor: Boolean(seed?.is_competitor)
    });
  }
  const sortedSeeds = Array.from(dedupedByPin.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  if (sortedSeeds.length === 0) return [];

  return await runInTx(async (tx) => {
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
          AND (${wid}::int IS NOT NULL AND cpgs.workspace_id <> ${wid})
      )
      RETURNING pin_id, label, is_competitor, last_crawled_at;
    `;

    const allPinIds = sortedSeeds.map((s) => s.pin_id);
    const allLabels = sortedSeeds.map((s) => s.label);
    const allCompFlags = sortedSeeds.map((s) => s.is_competitor);

    if (wid !== null && fid !== null && allPinIds.length > 0) {
      await tx`
        INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
        SELECT p.pin_id, 'related', NOW(), NOW()
        FROM UNNEST(${allPinIds}::text[]) AS p(pin_id)
        ORDER BY p.pin_id ASC
        ON CONFLICT (pin_id) DO NOTHING;
      `;
      await tx`
        WITH target_seeds AS (
          SELECT
            ${fid}::int AS folder_id,
            ${wid}::int AS workspace_id,
            p.pin_id,
            p.label,
            p.is_competitor
          FROM UNNEST(${allPinIds}::text[], ${allLabels}::text[], ${allCompFlags}::boolean[])
            AS p(pin_id, label, is_competitor)
          ORDER BY p.pin_id ASC
        )
        INSERT INTO campaign_pin_graph_seeds (
          folder_id, workspace_id, seed_pin_id, label, is_competitor, source_type, status, created_at
        )
        SELECT
          ts.folder_id,
          ts.workspace_id,
          ts.pin_id,
          ts.label,
          ts.is_competitor,
          ${cleanSourceType},
          ${cleanStatus},
          NOW()
        FROM target_seeds ts
        ORDER BY ts.pin_id ASC
        ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
          label = CASE WHEN EXCLUDED.label <> '' THEN EXCLUDED.label ELSE campaign_pin_graph_seeds.label END,
          status = CASE
            WHEN campaign_pin_graph_seeds.status = 'failed' OR ${cleanStatus} = 'queued' THEN ${cleanStatus}
            ELSE campaign_pin_graph_seeds.status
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
