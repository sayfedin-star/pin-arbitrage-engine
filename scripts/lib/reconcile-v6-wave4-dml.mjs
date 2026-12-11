/**
 * scripts/lib/reconcile-v6-wave4-dml.mjs
 *
 * Wave 4 Authorized Transactional Zero-DDL DML Cleanups & Safety Guards (`< 330 LOC`).
 * Runs exclusively inside an active `runInTx` transaction from `scripts/reconcile-v6-overhaul-dml.mjs`.
 *
 * Cleanups implemented here (with Cleanup #3 in `./reconcile-v6-graph-seeds.mjs`):
 *  (1) Purge redundant `source_type = 'search'` organic-search clones from `campaign_tracked_pins`
 *      while preserving 100% of genuine `newborn`, `related`, and explicit manual rows.
 *  (2) Purge blank `NULL`-metric rows (`save_count IS NULL AND repin_count IS NULL`) from `pins_daily_metrics`.
 *  (4) Heal `domain_facts` rows marked resolved while missing `domain_created_at` timestamps
 *      without wiping valid timestamps or resolved `ad_network` / `ads_txt_status` values.
 *  (5) Prune dead `(0,0)` and `(1,1)` synced creator tracking entries per workspace
 *      (`folder_competitor_items`, `workspace_watchlist` `entity_type='creator'`,
 *      `workspace_creator_tracked_pins`, plus unowned orphan `competitor_profiles` with 0 workspace links)
 *      while strictly preserving 100% of pins in `universal_master_pins`, `keyword_serp_positions`,
 *      and `workspace_newborn_pins`.
 *
 * Safety Guards:
 *  - Before/after `workspace_settings.pinterest_cookie_enc` per-workspace MD5 parity assertion.
 *  - Before/after pin preservation counts across `universal_master_pins`, `keyword_serp_positions`,
 *    and `workspace_newborn_pins`.
 */

import crypto from 'node:crypto';
import { creatorReferencedByActiveDiscoverySurfaceSql } from '../../src/modules/workspaces/entity-lifecycle.mjs';
import { reconcileCampaignGraphSeedsAndPrefixesTx } from './reconcile-v6-graph-seeds.mjs';

const ORGANIC_CLONE_SOURCE_REF_RE = '^(kw:[0-9]+|serp_top_[0-9]+|auto_serp)$';

function extractCount(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const n = Number(rows[0]?.cnt ?? rows.length);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function buildOrganicSearchClonePredSql(tx) {
  return tx`
    ctp.source_type = 'search'
    AND (
      COALESCE(BTRIM(ctp.source_ref), '') ~* ${ORGANIC_CLONE_SOURCE_REF_RE}
      OR (
        COALESCE(BTRIM(ctp.source_ref), '') = ''
        AND EXISTS (
          SELECT 1
          FROM keyword_folder_items kfi
          JOIN keyword_serp_positions ksp
            ON ksp.workspace_id = kfi.workspace_id
           AND ksp.keyword_id = kfi.keyword_id
          WHERE kfi.folder_id = ctp.folder_id
            AND kfi.workspace_id = ctp.workspace_id
            AND ksp.pin_id = ctp.pin_id
        )
      )
    )
  `;
}

function buildDeadSyncedCreatorPredSql(tx) {
  return tx`
    cp.last_synced_at IS NOT NULL
    AND (
      (COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0)
      OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
    )
  `;
}

function buildOrphanCreatorPredSql(tx) {
  return tx`(
    NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id)
    AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username))
    AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id = cp.id)
    AND NOT ${creatorReferencedByActiveDiscoverySurfaceSql(tx, 'cp')}
  )`;
}

/**
 * Captures a deterministic MD5 snapshot of `workspace_settings.pinterest_cookie_enc` per workspace
 * without ever reading, printing, or returning raw ciphertext/plaintext cookies.
 */
export async function captureCookieVaultMd5SnapshotTx(tx) {
  const rows = await tx`
    SELECT workspace_id::int AS workspace_id, md5(COALESCE(pinterest_cookie_enc, '')) AS cookie_md5
    FROM workspace_settings
    ORDER BY workspace_id ASC;
  `;
  const entries = (Array.isArray(rows) ? rows : [])
    .map((r) => ({ workspace_id: Number(r.workspace_id), cookie_md5: String(r.cookie_md5 || '') }))
    .filter((r) => Number.isInteger(r.workspace_id) && r.workspace_id > 0)
    .sort((a, b) => a.workspace_id - b.workspace_id);
  const digest = crypto.createHash('md5').update(JSON.stringify(entries)).digest('hex');
  return { workspaces_checked: entries.length, digest, entries };
}

/**
 * Asserts 100% before/after MD5 parity on `workspace_settings.pinterest_cookie_enc`.
 * Throws inside `runInTx` if any workspace's cookie digest changed, guaranteeing full rollback.
 */
export function assertCookieVaultMd5Parity(beforeSnap, afterSnap) {
  const same = beforeSnap.digest === afterSnap.digest
    && beforeSnap.entries.length === afterSnap.entries.length
    && beforeSnap.entries.every((b, idx) => (
      afterSnap.entries[idx]?.workspace_id === b.workspace_id
      && afterSnap.entries[idx]?.cookie_md5 === b.cookie_md5
    ));
  if (!same) {
    throw new Error(
      `COOKIE_VAULT_MD5_PARITY_VIOLATION: workspace_settings.pinterest_cookie_enc digest changed (${beforeSnap.digest} -> ${afterSnap.digest})`
    );
  }
  return {
    verified: true,
    workspaces_checked: afterSnap.workspaces_checked,
    md5_before: beforeSnap.digest,
    md5_after: afterSnap.digest
  };
}

/**
 * Captures row counts of the three strictly-preserved pin tables.
 */
export async function capturePreservedPinCountsTx(tx) {
  const [umpRows, kspRows, wnpRows] = await Promise.all([
    tx`SELECT COUNT(*)::int AS cnt FROM universal_master_pins;`,
    tx`SELECT COUNT(*)::int AS cnt FROM keyword_serp_positions;`,
    tx`SELECT COUNT(*)::int AS cnt FROM workspace_newborn_pins;`
  ]);
  return {
    universal_master_pins: extractCount(umpRows),
    keyword_serp_positions: extractCount(kspRows),
    workspace_newborn_pins: extractCount(wnpRows)
  };
}

/**
 * Asserts zero pin deletions across `universal_master_pins`, `keyword_serp_positions`,
 * and `workspace_newborn_pins`. Throws inside `runInTx` on any regression.
 */
export function assertPreservedPinCounts(beforeCounts, afterCounts) {
  const umpOk = afterCounts.universal_master_pins >= beforeCounts.universal_master_pins;
  const kspOk = afterCounts.keyword_serp_positions === beforeCounts.keyword_serp_positions;
  const wnpOk = afterCounts.workspace_newborn_pins === beforeCounts.workspace_newborn_pins;
  if (!umpOk || !kspOk || !wnpOk) {
    throw new Error(
      `PIN_PRESERVATION_VIOLATION: before=${JSON.stringify(beforeCounts)}, after=${JSON.stringify(afterCounts)}`
    );
  }
  return { verified: true, before: beforeCounts, after: afterCounts };
}

/**
 * Cleanup 1: Purge redundant `source_type = 'search'` organic-search clones from `campaign_tracked_pins`
 * while preserving 100% of genuine `newborn`, `related`, and explicit manual rows.
 */
async function purgeOrganicSearchClonesTx(tx, { dryRun = false } = {}) {
  const preRows = await tx`
    SELECT COUNT(*)::int AS cnt FROM campaign_tracked_pins ctp WHERE ${buildOrganicSearchClonePredSql(tx)};
  `;
  const preCount = extractCount(preRows);
  if (dryRun || preCount === 0) {
    return { pre_count: preCount, post_count: preCount, purged: 0 };
  }
  const delRows = await tx`
    WITH deleted AS (
      DELETE FROM campaign_tracked_pins ctp
      WHERE ${buildOrganicSearchClonePredSql(tx)}
      RETURNING 1
    )
    SELECT COUNT(*)::int AS cnt FROM deleted;
  `;
  const postRows = await tx`
    SELECT COUNT(*)::int AS cnt FROM campaign_tracked_pins ctp WHERE ${buildOrganicSearchClonePredSql(tx)};
  `;
  return { pre_count: preCount, post_count: extractCount(postRows), purged: extractCount(delRows) };
}

/**
 * Cleanup 2: Purge blank `NULL`-metric rows (`save_count IS NULL AND repin_count IS NULL`)
 * from `pins_daily_metrics`.
 */
async function purgeNullDailyMetricRowsTx(tx, { dryRun = false } = {}) {
  const preRows = await tx`
    SELECT COUNT(*)::int AS cnt FROM pins_daily_metrics WHERE save_count IS NULL AND repin_count IS NULL;
  `;
  const preCount = extractCount(preRows);
  if (dryRun || preCount === 0) {
    return { pre_count: preCount, post_count: preCount, purged: 0 };
  }
  const delRows = await tx`
    WITH deleted AS (
      DELETE FROM pins_daily_metrics
      WHERE save_count IS NULL AND repin_count IS NULL
      RETURNING 1
    )
    SELECT COUNT(*)::int AS cnt FROM deleted;
  `;
  const postRows = await tx`
    SELECT COUNT(*)::int AS cnt FROM pins_daily_metrics WHERE save_count IS NULL AND repin_count IS NULL;
  `;
  return { pre_count: preCount, post_count: extractCount(postRows), purged: extractCount(delRows) };
}

/**
 * Cleanup 4: Heal `domain_facts` rows marked resolved while missing `domain_created_at`
 * timestamps so WHOIS re-enriches cleanly without wiping valid timestamps or `ad_network`.
 */
async function healStaleDomainWhoisFlagsTx(tx, { dryRun = false } = {}) {
  const preRows = await tx`
    SELECT COUNT(*)::int AS cnt
    FROM domain_facts
    WHERE domain_created_at IS NULL
      AND (lookup_status = 'resolved' OR age_status = 'resolved');
  `;
  const preCount = extractCount(preRows);
  if (dryRun || preCount === 0) {
    return { pre_count: preCount, post_count: preCount, healed: 0 };
  }
  const updRows = await tx`
    WITH updated AS (
      UPDATE domain_facts
      SET
        lookup_status = 'pending',
        age_status = 'unchecked',
        whois_checked_at = NULL,
        age_days = NULL,
        age_years = NULL,
        lookup_source = NULL,
        updated_at = NOW()
      WHERE domain_created_at IS NULL
        AND (lookup_status = 'resolved' OR age_status = 'resolved')
      RETURNING 1
    )
    SELECT COUNT(*)::int AS cnt FROM updated;
  `;
  const postRows = await tx`
    SELECT COUNT(*)::int AS cnt
    FROM domain_facts
    WHERE domain_created_at IS NULL
      AND (lookup_status = 'resolved' OR age_status = 'resolved');
  `;
  return { pre_count: preCount, post_count: extractCount(postRows), healed: extractCount(updRows) };
}

/**
 * Cleanup 5: Prune dead `(0,0)` and `(1,1)` synced creator tracking entries per workspace
 * (`folder_competitor_items`, `workspace_watchlist` `entity_type='creator'`,
 * `workspace_creator_tracked_pins`) plus genuinely unowned orphan `competitor_profiles`
 * with 0 direct links AND 0 accepted/active discovery-surface references (1-to-1 parity
 * with Prong 1; excludes raw unpromoted `candidate_graph_nodes`).
 */
async function pruneDeadZeroOneAndOrphanCreatorsTx(tx, { dryRun = false } = {}) {
  const countState = async () => {
    const [fciRows, wwRows, wctpRows, orphanRows] = await Promise.all([
      tx`
        SELECT COUNT(*)::int AS cnt
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        WHERE ${buildDeadSyncedCreatorPredSql(tx)};
      `,
      tx`
        SELECT COUNT(*)::int AS cnt
        FROM workspace_watchlist ww
        JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww.entity_key)
        WHERE ww.entity_type = 'creator' AND ${buildDeadSyncedCreatorPredSql(tx)};
      `,
      tx`
        SELECT COUNT(*)::int AS cnt
        FROM workspace_creator_tracked_pins wctp
        JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
        WHERE ${buildDeadSyncedCreatorPredSql(tx)};
      `,
      tx`
        SELECT COUNT(*)::int AS cnt
        FROM competitor_profiles cp
        WHERE (
          ${buildDeadSyncedCreatorPredSql(tx)}
          OR ${buildOrphanCreatorPredSql(tx)}
        );
      `
    ]);
    return {
      folder_competitor_items: extractCount(fciRows),
      workspace_watchlist_creators: extractCount(wwRows),
      workspace_creator_tracked_pins: extractCount(wctpRows),
      orphan_or_dead_profiles: extractCount(orphanRows)
    };
  };

  const pre = await countState();
  if (dryRun) {
    return {
      pre_counts: pre,
      post_counts: pre,
      folder_competitor_items_pruned: 0,
      workspace_watchlist_creators_pruned: 0,
      workspace_creator_tracked_pins_pruned: 0,
      orphan_competitor_profiles_pruned: 0,
      total_pruned: 0
    };
  }

  await tx`
    SELECT cp.id
    FROM competitor_profiles cp
    WHERE ${buildDeadSyncedCreatorPredSql(tx)}
       OR ${buildOrphanCreatorPredSql(tx)}
    ORDER BY cp.id ASC
    FOR UPDATE;
  `;

  const fciDel = await tx`
    WITH deleted AS (
      DELETE FROM folder_competitor_items fci
      USING competitor_profiles cp
      WHERE fci.competitor_id = cp.id AND ${buildDeadSyncedCreatorPredSql(tx)}
      RETURNING 1
    ) SELECT COUNT(*)::int AS cnt FROM deleted;
  `;
  const wwDel = await tx`
    WITH deleted AS (
      DELETE FROM workspace_watchlist ww
      USING competitor_profiles cp
      WHERE ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username) AND ${buildDeadSyncedCreatorPredSql(tx)}
      RETURNING 1
    ) SELECT COUNT(*)::int AS cnt FROM deleted;
  `;
  const wctpDel = await tx`
    WITH deleted AS (
      DELETE FROM workspace_creator_tracked_pins wctp
      USING competitor_profiles cp
      WHERE wctp.competitor_id = cp.id AND ${buildDeadSyncedCreatorPredSql(tx)}
      RETURNING 1
    ) SELECT COUNT(*)::int AS cnt FROM deleted;
  `;
  const cpDel = await tx`
    WITH deleted AS (
      DELETE FROM competitor_profiles cp
      WHERE ${buildOrphanCreatorPredSql(tx)}
         OR (
           ${buildDeadSyncedCreatorPredSql(tx)}
           AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id)
           AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username))
           AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id = cp.id)
         )
      RETURNING 1
    ) SELECT COUNT(*)::int AS cnt FROM deleted;
  `;

  const post = await countState();
  const fciPruned = extractCount(fciDel);
  const wwPruned = extractCount(wwDel);
  const wctpPruned = extractCount(wctpDel);
  const cpPruned = extractCount(cpDel);
  return {
    pre_counts: pre,
    post_counts: post,
    folder_competitor_items_pruned: fciPruned,
    workspace_watchlist_creators_pruned: wwPruned,
    workspace_creator_tracked_pins_pruned: wctpPruned,
    orphan_competitor_profiles_pruned: cpPruned,
    total_pruned: fciPruned + wwPruned + wctpPruned + cpPruned
  };
}

/**
 * Orchestrates all 5 authorized Wave 4 Zero-DDL DML cleanups sequentially inside an active
 * `runInTx` transaction and returns structured pre/post counts and totals.
 */
export async function runWave4CleanupsTx(tx, { dryRun = false } = {}) {
  const organicSearchClones = await purgeOrganicSearchClonesTx(tx, { dryRun });
  const nullDailyMetrics = await purgeNullDailyMetricRowsTx(tx, { dryRun });
  const graphSeedsAndPrefixes = await reconcileCampaignGraphSeedsAndPrefixesTx(tx, { dryRun });
  const staleDomainWhois = await healStaleDomainWhoisFlagsTx(tx, { dryRun });
  const deadAndOrphanCreators = await pruneDeadZeroOneAndOrphanCreatorsTx(tx, { dryRun });

  const totalMutated =
    organicSearchClones.purged +
    nullDailyMetrics.purged +
    graphSeedsAndPrefixes.prefixes_stripped +
    graphSeedsAndPrefixes.seeds_backfilled +
    staleDomainWhois.healed +
    deadAndOrphanCreators.total_pruned;

  return {
    organic_search_clones: organicSearchClones,
    null_daily_metrics: nullDailyMetrics,
    graph_seeds_and_prefixes: graphSeedsAndPrefixes,
    stale_domain_whois: staleDomainWhois,
    dead_and_orphan_creators: deadAndOrphanCreators,
    total_mutated: totalMutated
  };
}
