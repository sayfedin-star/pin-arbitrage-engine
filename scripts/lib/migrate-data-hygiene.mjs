/**
 * scripts/lib/migrate-data-hygiene.mjs
 *
 * Idempotent post-migration data-hygiene pass executed inside `scripts/migrate.mjs`
 * under `MIGRATION_ADVISORY_LOCK_ID` for canonical V6 databases (`< 70 LOC`, 0 SCCs):
 *  1. Strips all 25 `FORBIDDEN_UMP_METADATA_KEYS` (including legacy `root_pin_id`)
 *     from `public.workspace_newborn_pins.metadata` (strictly 0-row no-op once clean).
 *  2. Bumps `dirty_version` on synced `public.folder_summary_stats` rows
 *     (`WHERE synced_version >= dirty_version`, 100% PG16 HOT PK update) so deploys
 *     never serve stale pre-deploy materialized header counters and immediate repeat
 *     runs are 0-row no-ops.
 */

import { FORBIDDEN_UMP_METADATA_KEYS } from '../../src/domain/pin-intelligence-meta.mjs';

const FORBIDDEN_KEYS_ARRAY = Object.freeze(Array.from(FORBIDDEN_UMP_METADATA_KEYS));

export async function runPostMigrationDataHygiene(sql) {
  if (typeof sql !== 'function') {
    return { strippedWnpRows: 0, dirtiedFolders: 0 };
  }

  const probeRows = await sql`
    SELECT
      to_regclass('public.workspace_newborn_pins') IS NOT NULL AS has_wnp,
      to_regclass('public.folder_summary_stats') IS NOT NULL AS has_fss;
  `;
  const probe = Array.isArray(probeRows) ? probeRows[0] : null;
  if (!probe || (!probe.has_wnp && !probe.has_fss)) {
    return { strippedWnpRows: 0, dirtiedFolders: 0 };
  }

  let strippedWnpRows = 0;
  if (probe.has_wnp) {
    const cleaned = await sql`
      UPDATE public.workspace_newborn_pins
      SET metadata = metadata - ${FORBIDDEN_KEYS_ARRAY}::text[],
          updated_at = NOW()
      WHERE jsonb_typeof(metadata) = 'object'
        AND metadata ?| ${FORBIDDEN_KEYS_ARRAY}::text[]
      RETURNING pin_id;
    `;
    strippedWnpRows = Array.isArray(cleaned) ? cleaned.length : 0;
    if (strippedWnpRows > 0) {
      console.log(`  [*] Post-migration hygiene: stripped forbidden metadata keys from ${strippedWnpRows} workspace_newborn_pins row(s).`);
    }
  }

  let dirtiedFolders = 0;
  if (probe.has_fss) {
    const dirtied = await sql`
      UPDATE public.folder_summary_stats
      SET dirty_version = dirty_version + 1
      WHERE synced_version >= dirty_version
      RETURNING folder_id;
    `;
    dirtiedFolders = Array.isArray(dirtied) ? dirtied.length : 0;
    if (dirtiedFolders > 0) {
      console.log(`  [*] Post-migration hygiene: marked ${dirtiedFolders} synced folder_summary_stats row(s) dirty for fresh recomputation.`);
    }
  }

  return { strippedWnpRows, dirtiedFolders };
}
