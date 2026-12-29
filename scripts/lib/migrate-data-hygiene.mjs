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
 *  3. Drops ONLY the 9 verified dead/retired indexes (3 PR-42 dead graph indexes +
 *     4 PR-13 obsolete Phase-1B `% 20` indexes + 2 PR-14 retired HOT-hostile indexes;
 *     preserving `public.idx_cbp_hashtext_mod20` and `public.idx_wctp_active_mod20`
 *     intact) non-blockingly via `DROP INDEX CONCURRENTLY IF EXISTS` (outside any
 *     transaction, `SHARE UPDATE EXCLUSIVE`, 1 table at a time), falling back to
 *     non-concurrent `DROP INDEX` only inside an active transaction (`0` DDL on repeat).
 *  4. Creates `public.idx_wk_top_pin_ws` non-blockingly via `CREATE INDEX CONCURRENTLY
 *     IF NOT EXISTS` outside transactions (falling back to non-concurrent inside tx)
 *     so `other_ws_links` `workspace_keywords.top_pin_id` probes hit an index seek.
 */

import { FORBIDDEN_UMP_METADATA_KEYS } from '../../src/domain/pin-intelligence-meta.mjs';

const FORBIDDEN_KEYS_ARRAY = Object.freeze(Array.from(FORBIDDEN_UMP_METADATA_KEYS));
const DEAD_RETIRED_INDEX_DROPS = Object.freeze([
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
  },
  {
    col: 'has_idx_pdm_pin_date_desc_cov', name: 'public.idx_pdm_pin_date_desc_cov',
    dropConcurrent: (db) => db`DROP INDEX CONCURRENTLY IF EXISTS public.idx_pdm_pin_date_desc_cov;`,
    dropTx: (db) => db`DROP INDEX IF EXISTS public.idx_pdm_pin_date_desc_cov;`
  },
  {
    col: 'has_idx_ksp_ws_active_pin', name: 'public.idx_ksp_ws_active_pin',
    dropConcurrent: (db) => db`DROP INDEX CONCURRENTLY IF EXISTS public.idx_ksp_ws_active_pin;`,
    dropTx: (db) => db`DROP INDEX IF EXISTS public.idx_ksp_ws_active_pin;`
  }
]);

const CONCURRENT_INDEX_CREATES = Object.freeze([
  {
    col: 'needs_idx_wk_top_pin_ws',
    name: 'public.idx_wk_top_pin_ws',
    createConcurrent: (db) => db`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wk_top_pin_ws
        ON public.workspace_keywords (top_pin_id, workspace_id)
        WHERE top_pin_id IS NOT NULL;
    `,
    createTx: (db) => db`
      CREATE INDEX IF NOT EXISTS idx_wk_top_pin_ws
        ON public.workspace_keywords (top_pin_id, workspace_id)
        WHERE top_pin_id IS NOT NULL;
    `
  }
]);

function isInsideTransaction(sql) {
  return Boolean(typeof sql.savepoint === 'function' && typeof sql.begin !== 'function');
}

async function dropDeadRetiredIndexes(sql, drops) {
  if (drops.length === 0) return [];
  const inTx = isInsideTransaction(sql);
  for (const item of drops) {
    if (inTx) await item.dropTx(sql);
    else await item.dropConcurrent(sql);
  }
  return drops.map((item) => item.name);
}

async function createHygieneIndexes(sql, creates) {
  if (creates.length === 0) return [];
  const inTx = isInsideTransaction(sql);
  for (const item of creates) {
    if (inTx) await item.createTx(sql);
    else await item.createConcurrent(sql);
  }
  return creates.map((item) => item.name);
}

export async function runPostMigrationDataHygiene(sql) {
  if (typeof sql !== 'function') {
    return { strippedWnpRows: 0, dirtiedFolders: 0, droppedDeadIndexes: [], createdIndexes: [] };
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
      to_regclass('public.idx_ww_pin_active_mod20') IS NOT NULL AS has_idx_ww_pin_active_mod20,
      to_regclass('public.idx_pdm_pin_date_desc_cov') IS NOT NULL AS has_idx_pdm_pin_date_desc_cov,
      to_regclass('public.idx_ksp_ws_active_pin') IS NOT NULL AS has_idx_ksp_ws_active_pin,
      (to_regclass('public.workspace_keywords') IS NOT NULL AND to_regclass('public.idx_wk_top_pin_ws') IS NULL) AS needs_idx_wk_top_pin_ws;
  `;
  const probe = Array.isArray(probeRows) ? probeRows[0] : null;
  const deadDropsToRun = probe
    ? DEAD_RETIRED_INDEX_DROPS.filter(({ col }) => Boolean(probe[col]))
    : [];
  const createsToRun = probe
    ? CONCURRENT_INDEX_CREATES.filter(({ col }) => Boolean(probe[col]))
    : [];
  if (!probe || (!probe.has_wnp && !probe.has_fss && deadDropsToRun.length === 0 && createsToRun.length === 0)) {
    return { strippedWnpRows: 0, dirtiedFolders: 0, droppedDeadIndexes: [], createdIndexes: [] };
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

  const droppedDeadIndexes = await dropDeadRetiredIndexes(sql, deadDropsToRun);
  if (droppedDeadIndexes.length > 0) {
    console.log(`  [*] Post-migration hygiene: dropped ${droppedDeadIndexes.length} dead/retired index(es): ${droppedDeadIndexes.join(', ')}.`);
  }

  const createdIndexes = await createHygieneIndexes(sql, createsToRun);
  if (createdIndexes.length > 0) {
    console.log(`  [*] Post-migration hygiene: created ${createdIndexes.length} index(es): ${createdIndexes.join(', ')}.`);
  }

  return { strippedWnpRows, dirtiedFolders, droppedDeadIndexes, createdIndexes };
}
