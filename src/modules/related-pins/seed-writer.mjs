/**
 * src/modules/related-pins/seed-writer.mjs
 *
 * Layer-3 Related Pins Cluster Seed Bulk Writer.
 * Extracted from legacy `src/modules/cluster/service.mjs` for Newborn promotions
 * and workspace-scoped `campaign_pin_graph_seeds` enrollment.
 */

import { jsonbParam } from '../../db/client.mjs';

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
      new Set(
        (Array.isArray(uniqueSeeds) ? uniqueSeeds : [])
          .map((s) => String(s?.pin_id || '').trim())
          .filter(Boolean)
      )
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
