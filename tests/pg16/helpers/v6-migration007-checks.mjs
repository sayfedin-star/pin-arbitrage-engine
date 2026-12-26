/**
 * tests/pg16/helpers/v6-migration007-checks.mjs
 *
 * Post-commit PostgreSQL 16 verification for Migration 007 (`v6_schema_hardening_and_sargability`):
 *  - Verifies 0 remaining dropped columns/0-scan indexes & VARCHAR(32) image_signature hardening
 *  - Runs post-commit separate-tx EXPLAIN (ANALYZE, FORMAT JSON) (`SET LOCAL enable_seqscan = off`)
 *    proving planner usage of idx_ksdh_ws_sig_date, idx_kpph_image_sig_date, idx_kspp_ws_sig,
 *    idx_kspp_sig_unlinked, and idx_kspp_ws_pin
 *  - Runs negative SAVEPOINT SQLSTATE 23514 proofs for all 8 critical 007 CHECK constraints
 */

import assert from 'node:assert/strict';

import { jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import { getFolder, listFolders } from '../../../src/modules/keywords/folders-read.mjs';
import { refreshFolderSummaryStats } from '../../../src/modules/keywords/folder-summary-stats.mjs';
import { listFolderCreatorsWithDiscovery } from '../../../src/modules/keywords/folders-creators-discovery.mjs';
import { analyzeExplainPlan } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_mig007_checks_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK_SENTINEL;
    });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

function extractPlanRoot(row) {
  const raw = row?.['QUERY PLAN'];
  const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(arr) ? arr[0]?.Plan : null;
}

function collectIndexNames(planNode, acc = []) {
  if (!planNode || typeof planNode !== 'object') return acc;
  if (typeof planNode['Index Name'] === 'string' && planNode['Index Name']) {
    acc.push(planNode['Index Name']);
  }
  if (Array.isArray(planNode.Plans)) {
    for (const child of planNode.Plans) collectIndexNames(child, acc);
  }
  return acc;
}

async function assertCheck23514(tx, spName, constraintName, fn) {
  await assert.rejects(
    () => runInSavepoint(tx, spName, fn),
    (err) => {
      if (String(err?.code || '') !== '23514') return false;
      const seenName = String(err?.constraint_name || err?.constraint || '');
      return !seenName || seenName === constraintName;
    },
    `Expected SQLSTATE 23514 for constraint ${constraintName}`
  );
}

export async function runPg16Migration007Checks(sql) {
  // 1. Verify 0 dropped columns, 0 dropped 0-scan indexes & VARCHAR(32) type hardening
  const droppedCols = await sql`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
        (table_name = 'newborn_run_candidates' AND column_name = 'golden_score_in_run')
        OR (table_name = 'domain_intelligence_rollup' AND column_name = 'arbitrage_score')
        OR (table_name = 'cluster_arbitrage_metrics' AND column_name IN ('product_count', 'commercial_gap_ratio', 'winning_color_centroids', 'high_save_tokens'))
        OR (table_name = 'competitor_profiles' AND column_name = 'activity_status')
      );
  `;
  assert.equal(droppedCols.length, 0, `007 must drop all 7 retired columns, found: ${JSON.stringify(droppedCols)}`);

  const [idxCheck] = await sql`
    SELECT
      to_regclass('public.idx_fpd_domain') AS drop_fpd,
      to_regclass('public.idx_kfi_newborn_due') AS drop_kfi,
      to_regclass('public.idx_wnp_first_run') AS drop_wnp,
      to_regclass('public.idx_nkc_ws_folder') AS drop_nkc,
      to_regclass('public.idx_kspp_ws_sig') AS drop_kspp_ws_sig,
      to_regclass('public.uq_cp_lower_username') AS drop_cp_lower_user,
      to_regclass('public.idx_ww_entity_lookup') AS drop_ww_lookup,
      to_regclass('public.idx_ww_creator_sweep_due') AS drop_ww_sweep,
      to_regclass('public.idx_ww_pin_related_due') AS drop_ww_rel,
      to_regclass('public.idx_cgn_seed_mod20') AS drop_cgn_seed_mod20,
      to_regclass('public.idx_cgn_candidate_mod20') AS drop_cgn_cand_mod20,
      to_regclass('public.idx_cpgs_queued_mod20') AS drop_cpgs_queued_mod20,
      to_regclass('public.idx_kspp_sig_unlinked') AS add_kspp_sig_unlinked,
      to_regclass('public.idx_kspp_ws_pin') AS add_kspp_ws_pin,
      to_regclass('public.idx_cdp_ws_pin') AS add_cdp_ws_pin,
      to_regclass('public.idx_ump_image_signature') AS add_ump_sig,
      to_regclass('public.idx_ksp_keyword_id') AS add_ksp_kw,
      to_regclass('public.idx_ksgu_keyword_id') AS add_ksgu_kw,
      to_regclass('public.idx_kspp_keyword_id') AS add_kspp_kw,
      to_regclass('public.idx_ksdh_keyword_id') AS add_ksdh_kw,
      to_regclass('public.idx_ke_tracked_kw') AS add_ke_tkw,
      to_regclass('public.idx_csp_competitor_id') AS add_csp_comp,
      to_regclass('public.idx_wctp_competitor_id') AS add_wctp_comp,
      to_regclass('public.idx_wnp_ws_first_run') AS add_wnp_first_run,
      to_regclass('public.idx_ke_ws_seed_kw') AS add_ke_seed_kw,
      to_regclass('public.idx_ke_ws_seed_pin') AS add_ke_seed_pin,
      to_regclass('public.idx_ksdh_pin_null_sig') AS add_ksdh_null_sig,
      to_regclass('public.idx_ctp_active_mod20') AS add_ctp_active_mod20,
      to_regclass('public.idx_pit_unmapped_expires') AS add_pit_unmapped;
  `;
  for (const col of ['drop_fpd', 'drop_kfi', 'drop_wnp', 'drop_nkc', 'drop_kspp_ws_sig', 'drop_cp_lower_user', 'drop_ww_lookup', 'drop_ww_sweep', 'drop_ww_rel', 'drop_cgn_seed_mod20', 'drop_cgn_cand_mod20', 'drop_cpgs_queued_mod20']) {
    assert.equal(idxCheck[col], null, `post-hygiene schema must omit dropped index (${col})`);
  }
  for (const col of ['add_kspp_sig_unlinked', 'add_kspp_ws_pin', 'add_cdp_ws_pin', 'add_ump_sig', 'add_ksp_kw', 'add_ksgu_kw', 'add_kspp_kw', 'add_ksdh_kw', 'add_ke_tkw', 'add_csp_comp', 'add_wctp_comp', 'add_wnp_first_run', 'add_ke_seed_kw', 'add_ke_seed_pin', 'add_ksdh_null_sig', 'add_ctp_active_mod20', 'add_pit_unmapped']) {
    assert.ok(idxCheck[col], `001_clean_schema must ensure HOT-safe/FK/live-mod20 index (${col})`);
  }

  const mutableColIndexes = await sql`
    SELECT c.relname AS table_name, a.attname AS column_name, ic.relname AS index_name
    FROM pg_index ix
    JOIN pg_class c ON c.oid = ix.indrelid
    JOIN pg_class ic ON ic.oid = ix.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(ix.indkey)
    WHERE n.nspname = 'public'
      AND (
        (c.relname = 'workspace_newborn_pins' AND a.attname = 'last_run_id' AND ic.relname <> 'idx_wnp_ws_last_run')
        OR (c.relname = 'workspace_creator_tracked_pins' AND a.attname = 'source_folder_id' AND ic.relname <> 'idx_wctp_ws_folder_active')
      );
  `;
  assert.equal(mutableColIndexes.length, 0, `Unapproved mutable FK column indexes must be 0, found: ${JSON.stringify(mutableColIndexes)}`);

  const fkMatrix = await sql`
    SELECT c.relname AS table_name, con.conname
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND con.contype = 'f'
      AND (
        (c.relname = 'campaign_dismissed_pins' AND con.conname <> 'campaign_dismissed_pins_workspace_id_fkey')
        OR (c.relname = 'workspace_newborn_pins' AND con.conname = 'fk_wnp_last_run_ws')
      );
  `;
  assert.deepEqual(fkMatrix.map((r) => [r.table_name, r.conname]), [['campaign_dismissed_pins', 'fk_cdp_folder_workspace']], 'campaign_dismissed_pins must keep only composite fk_cdp_folder_workspace and wnp must omit fk_wnp_last_run_ws');

  const sigTypes = await sql`
    SELECT table_name, data_type, character_maximum_length
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN ('keyword_serp_daily_history', 'keyword_popular_pins_history')
      AND column_name = 'image_signature'
    ORDER BY table_name ASC;
  `;
  assert.deepEqual(
    sigTypes.map((r) => [r.table_name, r.data_type, Number(r.character_maximum_length)]),
    [
      ['keyword_popular_pins_history', 'character varying', 32],
      ['keyword_serp_daily_history', 'character varying', 32]
    ],
    '007 must harden image_signature on kpph & ksdh from CHAR(32) to VARCHAR(32)'
  );

  // 2. Post-commit separate-tx EXPLAIN (ANALYZE, FORMAT JSON) index proofs + negative SAVEPOINT 23514 proofs
  await withRolledBackTx(sql, async (tx) => {
    const [ws] = await tx`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES ('PG16 Mig007 Checks', 'pg16-mig007-checks', 'shield', FALSE)
      RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
    const [kw] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      VALUES ('mig007 explain check kw', 'mig007-explain-check-kw')
      RETURNING id;
    `;

    const sigResolved = '007aabbccddeeff00112233445566778';
    const sigUnlinked = '007ffeeddccbbaa99887766554433221';
    const pinLive = '990700000000000001';

    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, image_signature, pin_status, deleted_at)
      VALUES (${pinLive}, 'Mig007 Valid Pin', ${sigResolved}, 'live', NULL);
    `;
    await tx`
      INSERT INTO public.keyword_serp_daily_history (
        workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank
      ) VALUES (
        ${ws.id}, ${kw.id}, CURRENT_DATE, ${pinLive}, ${pinLive}, ${sigResolved}, 1
      );
    `;
    await tx`
      INSERT INTO public.keyword_serp_daily_history (
        workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank
      )
      SELECT
        ${ws.id}::int, ${kw.id}::int, (CURRENT_DATE - (1 + ((g - 1) / 25))::int),
        '9907000000003' || lpad(g::text, 5, '0'), '9907000000003' || lpad(g::text, 5, '0'),
        md5('mig007-ksdh-' || g::text), (1 + ((g - 1) % 25))::smallint
      FROM generate_series(1, 400) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_popular_pins_history (
        keyword_id, country, recorded_date, slot_rank, image_signature, image_url, resolved_pin_id
      ) VALUES (
        ${kw.id}, 'US', CURRENT_DATE, 1, ${sigResolved}, 'https://i.pinimg.com/736x/00/7a/ab/test.jpg', ${pinLive}
      );
    `;
    const [wsOther] = await tx`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES ('PG16 Mig007 Other WS', 'pg16-mig007-other-ws', 'shield', FALSE)
      RETURNING id;
    `;
    await tx`
      INSERT INTO public.keyword_popular_pins_history (
        keyword_id, country, recorded_date, slot_rank, image_signature, image_url, resolved_pin_id
      )
      SELECT
        ${kw.id}, 'US', (CURRENT_DATE - (1 + ((g - 1) / 25))::int), (1 + ((g - 1) % 25))::smallint,
        md5('mig007-filler-' || g::text), 'https://i.pinimg.com/736x/00/7a/ab/f.jpg', ${pinLive}
      FROM generate_series(1, 2000) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_promoted_pins (
        workspace_id, keyword_id, ad_identity_key, pin_id, image_signature
      ) VALUES
        (${ws.id}, ${kw.id}, 'ad_007_linked', ${pinLive}, ${sigResolved}),
        (${ws.id}, ${kw.id}, 'ad_007_unlinked', NULL, ${sigUnlinked});
    `;
    await tx`
      INSERT INTO public.keyword_serp_promoted_pins (
        workspace_id, keyword_id, ad_identity_key, pin_id, image_signature
      )
      SELECT ${ws.id}, ${kw.id}, 'ad_007_ws_' || g::text, '9907000000002' || lpad(g::text, 5, '0'), md5('mig007-ws-' || g::text)
      FROM generate_series(1, 250) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_promoted_pins (
        workspace_id, keyword_id, ad_identity_key, pin_id, image_signature
      )
      SELECT ${wsOther.id}, ${kw.id}, 'ad_007_other_' || g::text, ${pinLive}, ${sigResolved}
      FROM generate_series(1, 200) AS g;
    `;

    await tx`ANALYZE public.keyword_serp_daily_history, public.keyword_popular_pins_history, public.keyword_serp_promoted_pins;`;
    await tx`SET LOCAL enable_seqscan = off;`;

    const [ksdhExplain] = await tx`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT workspace_id, keyword_id, recorded_date, image_signature
      FROM public.keyword_serp_daily_history
      WHERE workspace_id = ${ws.id}
        AND image_signature = ANY(${[sigResolved, sigUnlinked]}::text[])
        AND image_signature IS NOT NULL
      ORDER BY recorded_date DESC
      LIMIT 10;
    `;
    const ksdhIndexes = collectIndexNames(extractPlanRoot(ksdhExplain));
    assert.ok(ksdhIndexes.includes('idx_ksdh_ws_sig_date'), `Expected idx_ksdh_ws_sig_date, got [${ksdhIndexes.join(', ')}]`);

    const [kpphExplain] = await tx`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT keyword_id, recorded_date, slot_rank, image_signature
      FROM public.keyword_popular_pins_history
      WHERE image_signature = ANY(${[sigResolved, sigUnlinked]}::text[])
      ORDER BY recorded_date DESC
      LIMIT 10;
    `;
    const kpphIndexes = collectIndexNames(extractPlanRoot(kpphExplain));
    assert.ok(kpphIndexes.includes('idx_kpph_image_sig_date'), `Expected idx_kpph_image_sig_date, got [${kpphIndexes.join(', ')}]`);

    const [ksppUnlinkedExplain] = await tx`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT workspace_id, keyword_id, ad_identity_key
      FROM public.keyword_serp_promoted_pins
      WHERE image_signature = ${sigUnlinked}
        AND image_signature IS NOT NULL
        AND pin_id IS NULL;
    `;
    const ksppUnlinkedIndexes = collectIndexNames(extractPlanRoot(ksppUnlinkedExplain));
    assert.ok(ksppUnlinkedIndexes.includes('idx_kspp_sig_unlinked'), `Expected idx_kspp_sig_unlinked, got [${ksppUnlinkedIndexes.join(', ')}]`);

    const ksppWsPinExplainRows = await tx`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT workspace_id, keyword_id, ad_identity_key, pin_id
      FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${ws.id}
        AND pin_id = ${pinLive}
        AND pin_id IS NOT NULL;
    `;
    const ksppWsPinPlan = analyzeExplainPlan(ksppWsPinExplainRows);
    assert.equal(
      ksppWsPinPlan.seqScanRelations.includes('keyword_serp_promoted_pins'),
      false,
      `Expected 0 Seq Scans on keyword_serp_promoted_pins, got [${ksppWsPinPlan.seqScanRelations.join(', ')}]`
    );
    assert.ok(
      ksppWsPinPlan.indexNames.some((n) => n === 'idx_kspp_ws_pin' || n === 'idx_kspp_pin_ws'),
      `Expected idx_kspp_ws_pin or idx_kspp_pin_ws, got [${ksppWsPinPlan.indexNames.join(', ')}]`
    );

    const ksppWsOrderExplainRows = await tx`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT workspace_id, keyword_id, ad_identity_key, pin_id
      FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${ws.id}
        AND pin_id IS NOT NULL
      ORDER BY pin_id ASC
      LIMIT 10;
    `;
    const ksppWsOrderPlan = analyzeExplainPlan(ksppWsOrderExplainRows);
    assert.equal(
      ksppWsOrderPlan.seqScanRelations.includes('keyword_serp_promoted_pins'),
      false,
      `Expected 0 Seq Scans on keyword_serp_promoted_pins order probe, got [${ksppWsOrderPlan.seqScanRelations.join(', ')}]`
    );
    assert.ok(
      ksppWsOrderPlan.indexNames.includes('idx_kspp_ws_pin'),
      `Expected idx_kspp_ws_pin for leading (workspace_id, pin_id) order probe, got [${ksppWsOrderPlan.indexNames.join(', ')}]`
    );

    await tx`SET LOCAL enable_seqscan = on;`;

    // 3. Negative SAVEPOINT SQLSTATE 23514 proofs
    await assertCheck23514(tx, 'sp_chk_self_root', 'chk_ump_no_self_root', (sp) => sp`
      INSERT INTO public.universal_master_pins (pin_id, root_pin_id)
      VALUES ('990700000000000011', '990700000000000011');
    `);

    const tenTags = Array.from({ length: 10 }, (_, i) => `tag_${i}`);
    await assertCheck23514(tx, 'sp_chk_va_max9', 'chk_ump_va_max9', (sp) => sp`
      INSERT INTO public.universal_master_pins (pin_id, visual_annotations)
      VALUES ('990700000000000012', ${jsonbParam(sp, tenTags)});
    `);

    await assertCheck23514(tx, 'sp_chk_mirror_meta', 'chk_ump_no_mirror_meta', (sp) => sp`
      INSERT INTO public.universal_master_pins (pin_id, metadata)
      VALUES ('990700000000000013', ${jsonbParam(sp, { board_url: '/creator/board/' })});
    `);

    await assertCheck23514(tx, 'sp_chk_volatile_meta', 'chk_ump_no_volatile_meta', (sp) => sp`
      INSERT INTO public.universal_master_pins (pin_id, metadata)
      VALUES ('990700000000000014', ${jsonbParam(sp, { save_count: 100 })});
    `);

    await assertCheck23514(tx, 'sp_chk_ump_404_del', 'chk_ump_status_deleted_sync', (sp) => sp`
      INSERT INTO public.universal_master_pins (pin_id, pin_status, deleted_at)
      VALUES ('990700000000000015', 'archived_404', NULL);
    `);

    await assertCheck23514(tx, 'sp_chk_ws_top_n', 'chk_ws_settings_top_n', (sp) => sp`
      UPDATE public.workspace_settings
      SET default_serp_top_n = 51
      WHERE workspace_id = ${ws.id};
    `);

    await assertCheck23514(tx, 'sp_chk_ww_no_www', 'chk_ww_domain_rfc_ext', (sp) => sp`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key)
      VALUES (${ws.id}, 'domain', 'www.example.com');
    `);

    await assertCheck23514(tx, 'sp_chk_cp_404_del', 'chk_cp_404_deleted_sync', (sp) => sp`
      INSERT INTO public.competitor_profiles (username, profile_status, deleted_at)
      VALUES ('mig007_bad_404_cp', 'removed_404', NULL);
    `);

    // 4. Campaign Header vs Creators Room 1:1 parity across all 6 attribution/filter edge cases
    await testCampaignCreatorHeaderRoomParity(tx, ws.id);
  });
}

async function testCampaignCreatorHeaderRoomParity(tx, wsId) {
  const [folder] = await tx`
    INSERT INTO public.keyword_folders (workspace_id, name, project_id, metadata)
    VALUES (${wsId}, 'Creator Parity Lab', 'default', '{}'::jsonb)
    RETURNING id;
  `;
  await tx`
    INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username)
    VALUES
      (${wsId}, ${folder.id}, 'dismissed_unlinked_biz'),
      (${wsId}, ${folder.id}, 'dismissed_linked_biz');
  `;
  const [kw] = await tx`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
    VALUES ('creator parity edge kw', 'creator-parity-edge-kw')
    RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsId}, ${kw.id}, TRUE);`;
  await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wsId}, ${kw.id}, TRUE);`;

  const pinSpecs = [
    { id: '990700000000000101', creator: 'saver_curator_biz', pinner: 'saver_curator_biz', origin: 'origin_chef_biz', saves: 50, status: 'live', del: null, rank: 1, displaced: false },
    { id: '990700000000000102', creator: 'fallback_creator_biz', pinner: '', origin: null, saves: 20, status: 'live', del: null, rank: 2, displaced: false },
    { id: '990700000000000103', creator: 'tombstone_only_biz', pinner: 'tombstone_only_biz', origin: null, saves: 80, status: 'deleted_404', del: new Date().toISOString(), rank: 3, displaced: false },
    { id: '990700000000000104', creator: 'boards', pinner: 'boards', origin: 'preview_bot', saves: 40, status: 'live', del: null, rank: 4, displaced: false },
    { id: '990700000000000105', creator: 'dismissed_unlinked_biz', pinner: 'dismissed_unlinked_biz', origin: null, saves: 90, status: 'live', del: null, rank: 5, displaced: false },
    { id: '990700000000000106', creator: 'low_signal_vault_biz', pinner: 'low_signal_vault_biz', origin: null, saves: 2, status: 'live', del: null, rank: null, lastRank: 75, displaced: true },
    { id: '990700000000000107', creator: 'high_signal_vault_biz', pinner: 'high_signal_vault_biz', origin: null, saves: 15, status: 'live', del: null, rank: null, lastRank: 75, displaced: true },
    { id: '990700000000000108', creator: 'personal_status_biz', pinner: 'personal_status_biz', origin: null, saves: 30, status: 'live', del: null, rank: 6, displaced: false },
    { id: '990700000000000109', creator: 'personal_meta_biz', pinner: 'personal_meta_biz', origin: null, saves: 30, status: 'live', del: null, rank: 7, displaced: false },
    { id: '990700000000000110', creator: 'personal_cache_biz', pinner: 'personal_cache_biz', origin: null, saves: 30, status: 'live', del: null, rank: 8, displaced: false },
    { id: '990700000000000111', creator: 'ws1_personal_other_biz', pinner: 'ws1_personal_other_biz', origin: null, saves: 30, status: 'live', del: null, rank: 9, displaced: false }
  ];
  for (const p of pinSpecs) {
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, creator_username, pinner_username, origin_creator_username,
        title, save_count, is_linkless, pin_status, deleted_at
      ) VALUES (
        ${p.id}, ${p.creator}, ${p.pinner}, ${p.origin},
        ${`Pin ${p.id}`}, ${p.saves}, TRUE, ${p.status}, ${p.del}
      );
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (
        workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced
      ) VALUES (
        ${wsId}, ${kw.id}, ${p.id}, ${p.rank}, ${p.lastRank ?? p.rank}, ${p.displaced}
      );
    `;
  }

  const [cpDismissedLinked] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('dismissed_linked_biz', 'Dismissed Linked', 'active') RETURNING id;`;
  await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source) VALUES (${folder.id}, ${wsId}, ${cpDismissedLinked.id}, TRUE, 'manual');`;

  const [cpPersonalStatus] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('personal_status_biz', 'Personal Status', 'personal') RETURNING id;`;
  await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsId}, 'creator', 'personal_status_biz');`;

  const [cpPersonalMeta] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('personal_meta_biz', 'Personal Meta', 'personal') RETURNING id;`;
  await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsId}, 'creator', 'personal_meta_biz');`;

  await tx`
    INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES ('creator_non_business', 'GL', 'personal_cache_biz', '{"classification":"personal"}'::jsonb, NOW() + INTERVAL '30 days', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();
  `;

  // P1-4: Personal account tombstone in competitor_profiles (even when owned by another WS and with 0 trends_cache) is globally excluded
  const [cpWs1Only] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('ws1_personal_other_biz', 'WS1 Personal', 'personal') RETURNING id;`;
  await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (1, 'creator', 'ws1_personal_other_biz') ON CONFLICT DO NOTHING;`;
  assert.ok(cpPersonalStatus.id && cpPersonalMeta.id && cpWs1Only.id);

  await refreshFolderSummaryStats(tx, wsId, [folder.id]);
  const [singleFolder, listedFolders, room] = await Promise.all([
    getFolder(tx, folder.id, { workspaceId: wsId, bypassCache: true }),
    listFolders(tx, { workspaceId: wsId, bypassCache: true }),
    listFolderCreatorsWithDiscovery(tx, folder.id, { workspaceId: wsId, vaultScope: 'high_signal', surface: 'all', role: 'all' })
  ]);

  const expectedCreators = [
    'dismissed_linked_biz',
    'fallback_creator_biz',
    'high_signal_vault_biz',
    'origin_chef_biz',
    'saver_curator_biz'
  ];
  assert.deepEqual(room.creators.map((c) => c.username).sort(), expectedCreators);
  assert.equal(singleFolder.header_counts.discovered_creator_count, expectedCreators.length);
  assert.equal(singleFolder.header_counts.discovered_creator_count, room.totals.total_creators);
  assert.equal(singleFolder.header_counts.discovered_creator_count, room.pagination.total);
  const listedRow = listedFolders.find((f) => Number(f.id) === Number(folder.id));
  assert.equal(listedRow?.header_counts?.discovered_creator_count, room.totals.total_creators);
}
