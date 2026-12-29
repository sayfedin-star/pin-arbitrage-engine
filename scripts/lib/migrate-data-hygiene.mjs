/**
 * scripts/lib/migrate-data-hygiene.mjs
 *
 * Idempotent post-migration data-hygiene pass executed inside `scripts/migrate.mjs`
 * under `MIGRATION_ADVISORY_LOCK_ID` for canonical V6 databases (`<= 418 NL`, 0 SCCs):
 *  1. Strips all 25 `FORBIDDEN_UMP_METADATA_KEYS` (including legacy `root_pin_id`)
 *     from `public.workspace_newborn_pins.metadata` (strictly 0-row no-op once clean).
 *  2. Bumps `dirty_version` on synced `public.folder_summary_stats` rows
 *     (`WHERE synced_version >= dirty_version`, 100% PG16 HOT PK update) so deploys
 *     never serve stale pre-deploy materialized header counters and immediate repeat
 *     runs are 0-row no-ops.
 *  3. Drops ONLY the 7 verified dead/obsolete `mod20` indexes (3 PR-42 dead graph
 *     indexes + 4 PR-13 obsolete Phase-1B `% 20` indexes; preserving
 *     `public.idx_cbp_hashtext_mod20` and `public.idx_wctp_active_mod20` intact)
 *     non-blockingly via `DROP INDEX CONCURRENTLY IF EXISTS` (outside any transaction,
 *     `SHARE UPDATE EXCLUSIVE`, 1 table at a time) when called on a top-level
 *     pool/connection, falling back to non-concurrent `DROP INDEX` only inside an
 *     active transaction (`0` DDL on repeat runs).
 */

import { FORBIDDEN_UMP_METADATA_KEYS } from '../../src/domain/pin-intelligence-meta.mjs';

const FORBIDDEN_KEYS_ARRAY = Object.freeze(Array.from(FORBIDDEN_UMP_METADATA_KEYS));
const DEAD_MOD20_INDEX_DROPS = Object.freeze([
  {
    col: 'has_idx_cgn_seed_mod20', name: 'public.idx_cgn_seed_mod20',
    dropConcurrent: (db) => db`DROP INDEX CONCURRENTLY IF EXISTS public.idx_cgn_seed_mod20;`,
    dropTx: (db) => db`DROP INDEX IF EXISTS public.idx_cgn_seed_mod20;`
  },
  {
    col: 'has_idx_cgn_candidate_mod20', name: 'public.idx_cgn_candidate_mod20',
    dropConcurrent: (db) => db`DROP INDEX CONCURRENTLY IF EXISTS public.idx_cgn_candidate_mod20;`,
    dropTx: (db) => db`DROP INDEX IF EXISTS public.idx_cgn_candidate_mod20;`
  },
  {
    col: 'has_idx_cpgs_queued_mod20', name: 'public.idx_cpgs_queued_mod20',
    dropConcurrent: (db) => db`DROP INDEX CONCURRENTLY IF EXISTS public.idx_cpgs_queued_mod20;`,
    dropTx: (db) => db`DROP INDEX IF EXISTS public.idx_cpgs_queued_mod20;`
  },
  {
    col: 'has_idx_ksp_hashtext_mod20', name: 'public.idx_ksp_hashtext_mod20',
    dropConcurrent: (db) => db`DROP INDEX CONCURRENTLY IF EXISTS public.idx_ksp_hashtext_mod20;`,
    dropTx: (db) => db`DROP INDEX IF EXISTS public.idx_ksp_hashtext_mod20;`
  },
  {
    col: 'has_idx_ctp_active_mod20', name: 'public.idx_ctp_active_mod20',
    dropConcurrent: (db) => db`DROP INDEX CONCURRENTLY IF EXISTS public.idx_ctp_active_mod20;`,
    dropTx: (db) => db`DROP INDEX IF EXISTS public.idx_ctp_active_mod20;`
  },
  {
    col: 'has_idx_wnp_active_mod20', name: 'public.idx_wnp_active_mod20',
    dropConcurrent: (db) => db`DROP INDEX CONCURRENTLY IF EXISTS public.idx_wnp_active_mod20;`,
    dropTx: (db) => db`DROP INDEX IF EXISTS public.idx_wnp_active_mod20;`
  },
  {
    col: 'has_idx_ww_pin_active_mod20', name: 'public.idx_ww_pin_active_mod20',
    dropConcurrent: (db) => db`DROP INDEX CONCURRENTLY IF EXISTS public.idx_ww_pin_active_mod20;`,
    dropTx: (db) => db`DROP INDEX IF EXISTS public.idx_ww_pin_active_mod20;`
  }
]);

async function dropDeadMod20Indexes(sql, drops) {
  if (drops.length === 0) return [];
  const isInsideTx = Boolean(typeof sql.savepoint === 'function' && typeof sql.begin !== 'function');
  for (const item of drops) {
    if (isInsideTx) await item.dropTx(sql);
    else await item.dropConcurrent(sql);
  }
  return drops.map((item) => item.name);
}

export async function runPostMigrationDataHygiene(sql) {
  if (typeof sql !== 'function') {
    return { strippedWnpRows: 0, dirtiedFolders: 0, droppedDeadIndexes: [] };
  }

  const probeRows = await sql`
    SELECT
      to_regclass('public.workspace_newborn_pins') IS NOT NULL AS has_wnp,
      to_regclass('public.folder_summary_stats') IS NOT NULL AS has_fss,
      to_regclass('public.idx_cgn_seed_mod20') IS NOT NULL AS has_idx_cgn_seed_mod20,
      to_regclass('public.idx_cgn_candidate_mod20') IS NOT NULL AS has_idx_cgn_candidate_mod20,
      to_regclass('public.idx_cpgs_queued_mod20') IS NOT NULL AS has_idx_cpgs_queued_mod20,
      to_regclass('public.idx_ksp_hashtext_mod20') IS NOT NULL AS has_idx_ksp_hashtext_mod20,
      to_regclass('public.idx_ctp_active_mod20') IS NOT NULL AS has_idx_ctp_active_mod20,
      to_regclass('public.idx_wnp_active_mod20') IS NOT NULL AS has_idx_wnp_active_mod20,
      to_regclass('public.idx_ww_pin_active_mod20') IS NOT NULL AS has_idx_ww_pin_active_mod20;
  `;
  const probe = Array.isArray(probeRows) ? probeRows[0] : null;
  const deadDropsToRun = probe
    ? DEAD_MOD20_INDEX_DROPS.filter(({ col }) => Boolean(probe[col]))
    : [];
  if (!probe || (!probe.has_wnp && !probe.has_fss && deadDropsToRun.length === 0)) {
    return { strippedWnpRows: 0, dirtiedFolders: 0, droppedDeadIndexes: [] };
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

  const droppedDeadIndexes = await dropDeadMod20Indexes(sql, deadDropsToRun);
  if (droppedDeadIndexes.length > 0) {
    console.log(`  [*] Post-migration hygiene: dropped ${droppedDeadIndexes.length} dead mod20 index(es): ${droppedDeadIndexes.join(', ')}.`);
  }

  return { strippedWnpRows, dirtiedFolders, droppedDeadIndexes };
}
