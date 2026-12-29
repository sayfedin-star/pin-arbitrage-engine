/**
 * tests/pg16/helpers/schema-and-crypto-tests.mjs
 *
 * Extracted PG16 integration tests Part 1:
 * Clean-slate schema objects, retired columns/tables absence, WS1 seeds,
 * CHECK constraints, and cookie encryption key rotation.
 */

import assert from 'node:assert/strict';

import { encryptWorkspaceCookies } from '../../../scripts/encrypt-workspace-cookies.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../../../src/lib/secret-crypto.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT } from './pg16-bench-utils.mjs';

const TEST_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_PREV_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

export async function runPg16SchemaAndCryptoTests(sql) {
  const [inventory] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS table_count,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matview_count,
      (
        SELECT ARRAY_AGG(p.proname ORDER BY p.proname)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.deptype = 'e'
          )
      ) AS fn_names,
      (
        SELECT ARRAY_AGG(t.tgname ORDER BY t.tgname)
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal
      ) AS trg_names;
  `;
  assert.equal(Number(inventory.table_count), EXPECTED_V6_BASE_TABLE_COUNT, `Expected strictly ${EXPECTED_V6_BASE_TABLE_COUNT} public base tables, got ${inventory.table_count}`);
  assert.equal(Number(inventory.matview_count), 0, `Expected 0 materialized views, got ${inventory.matview_count}`);
  const [sessionDefaults] = await sql`SELECT current_setting('TimeZone') AS tz, current_setting('jit') AS jit;`;
  assert.equal(sessionDefaults?.tz, 'UTC', 'createSqlClient session TimeZone must default to UTC');
  assert.equal(String(sessionDefaults?.jit || '').toLowerCase(), 'off', 'createSqlClient session jit must default to off');
  const migRows = await sql`SELECT version, name FROM public.schema_migrations ORDER BY version ASC;`;
  assert.deepEqual(
    migRows.map((r) => [r.version, r.name]),
    [
      ['001', 'clean_schema'],
      ['002', 'cookie_pool_and_work_items'],
      ['003', 'hub_stats_retention_and_storage_hygiene'],
      ['004', 'settings_ssot_and_autovacuum'],
      ['005', 'pg16_scaling_indexes_and_btree_hygiene'],
      ['006', 'domain_backoff_and_status_ssot'],
      ['007', 'system_settings'],
      ['008', 'creator_deltas_3d'],
      ['009', 'purge_ghost_metadata_and_dead_gains'],
      ['010', 'workspace_dismissed_creators'],
      ['011', 'serp_hysteresis_and_promoted_toggle'],
      ['012', 'auth_shard_cap_safe_bounds'],
      ['013', 'pg16_storage_toast_and_hot_indexes'],
      ['014', 'schema_clean_slate_mirror'],
      ['015', 'adaptive_cookie_pool_and_lease_index'],
      ['016', 'pg16_jsonb_compaction_and_safe_indexes'],
      ['017', 'phase1b_work_batches'],
      ['018', 'dead_strikes_hot_indexes_and_schema_hygiene']
    ],
    'Expected strictly 18 canonical migrations (001..018)'
  );
  assert.deepEqual(
    inventory.fn_names || [],
    ['pae_extract_annotation_tags', 'pae_sync_canonical_keyword', 'pae_sync_clean_domain', 'trg_normalize_pinned_domain'],
    'Expected strictly the 4 canonical public functions'
  );
  assert.deepEqual(
    inventory.trg_names || [],
    ['trg_fpd_normalize_domain', 'trg_tk_sync_canonical_keyword', 'trg_ump_sync_clean_domain_ins', 'trg_ump_sync_clean_domain_upd'],
    'Expected strictly the 4 canonical public triggers'
  );

  const [dropped] = await sql`
    SELECT
      to_regclass('public.mv_pulse_24h_summary') AS mv_pulse,
      to_regclass('public.newborn_candidate_snapshots') AS nb_snaps,
      to_regclass('public.newborn_daily_anchors') AS nb_anchors,
      to_regprocedure('public.pae_decode_html_entities(text)') AS html_fn,
      to_regprocedure('public.pa_topic_clusters_page(integer, text, integer, integer, text)') AS topic_fn,
      to_regclass('public.app_settings') AS app_settings_tbl,
      to_regclass('public.newborn_candidates') AS nb_cand_tbl,
      to_regclass('public.newborn_rookie_accounts') AS nb_rookie_tbl,
      to_regclass('public.keyword_guided_capsules') AS kw_caps_tbl,
      to_regclass('public.seed_guided_search_capsules') AS seed_caps_tbl,
      to_regclass('public.pin_visual_search_cache') AS visual_cache_tbl,
      to_regclass('public.competitor_seed_pins') AS comp_seed_pins_tbl;
  `;
  assert.equal(dropped.mv_pulse, null, 'mv_pulse_24h_summary must not exist in clean schema');
  assert.equal(dropped.nb_snaps, null, 'newborn_candidate_snapshots must not exist in clean schema');
  assert.equal(dropped.nb_anchors, null, 'newborn_daily_anchors must not exist in clean schema');
  assert.equal(dropped.html_fn, null, 'pae_decode_html_entities must not exist in clean schema');
  assert.equal(dropped.topic_fn, null, 'pa_topic_clusters_page must not exist in clean schema');
  assert.equal(dropped.app_settings_tbl, null, 'app_settings must not exist in clean schema');
  assert.equal(dropped.nb_cand_tbl, null, 'newborn_candidates must not exist in clean schema');
  assert.equal(dropped.nb_rookie_tbl, null, 'newborn_rookie_accounts must not exist in clean schema');
  assert.equal(dropped.kw_caps_tbl, null, 'keyword_guided_capsules must not exist in clean schema');
  assert.equal(dropped.seed_caps_tbl, null, 'seed_guided_search_capsules must not exist in clean schema');
  assert.equal(dropped.visual_cache_tbl, null, 'pin_visual_search_cache must be dropped in 006');
  assert.equal(dropped.comp_seed_pins_tbl, null, 'competitor_seed_pins must be dropped in 018');

  const [created] = await sql`
    SELECT
      to_regclass('public.workspace_newborn_pins') AS wnp,
      to_regclass('public.workspace_creator_tracked_pins') AS wctp,
      to_regclass('public.keyword_serp_daily_history') AS ksdh,
      to_regclass('public.keyword_popular_pins_history') AS kpph,
      to_regclass('public.campaign_dismissed_pins') AS cdp,
      to_regclass('public.keyword_expansions') AS ke,
      to_regclass('public.trends_cache') AS tc,
      to_regclass('public.pinterest_interest_taxonomy') AS pit,
      to_regclass('public.workspace_linkless_rollup') AS wlr,
      to_regclass('public.workspace_cookie_pool') AS wcp,
      to_regclass('public.newborn_run_work_items') AS nrwi,
      to_regclass('public.folder_summary_stats') AS fss,
      to_regclass('public.workspace_dismissed_creators') AS wdc,
      to_regclass('public.idx_wdc_username_workspace') AS dropped_idx_wdc_user_ws,
      to_regclass('public.idx_wdc_ws_user_folder') AS idx_wdc_ws_user_folder,
      to_regclass('public.idx_ksdh_recorded_date_brin') AS dropped_idx_ksdh_brin,
      to_regclass('public.idx_kpph_recorded_date_brin') AS dropped_idx_kpph_brin,
      to_regclass('public.idx_ksdh_ws_recorded_date') AS idx_ksdh_ws_recorded_date,
      to_regclass('public.idx_kfi_ws_folder_kw') AS idx_kfi_ws_folder_kw,
      to_regclass('public.idx_ww_ws_active_type') AS dropped_idx_ww_active,
      to_regclass('public.idx_wctp_ws_comp_active') AS dropped_idx_wctp_comp_active,
      to_regclass('public.idx_cp_trgm_display_name') AS idx_cp_trgm_dn,
      to_regclass('public.idx_cp_verified_website_domain') AS idx_cp_verified_dom,
      to_regclass('public.idx_wnp_ws_unfoldered') AS idx_wnp_unfoldered,
      to_regclass('public.idx_cb_board_id') AS idx_cb_board,
      to_regclass('public.idx_ww_entity_type_key') AS idx_ww_type_key,
      to_regclass('public.idx_pit_unmapped_expires') AS idx_pit_unmapped,
      to_regclass('public.idx_wnp_ws_folder_stage') AS idx_wnp_fs,
      to_regclass('public.idx_ump_visual_annotations_tags_gin') AS idx_ump_va,
      to_regclass('public.idx_ww_entity_lookup') AS dropped_idx_ww_lookup,
      to_regclass('public.idx_ww_creator_sweep_due') AS dropped_idx_ww_sweep,
      to_regclass('public.idx_ww_pin_related_due') AS dropped_idx_ww_rel_due,
      to_regclass('public.idx_ctp_pin_ws') AS idx_ctp_pin_ws,
      to_regclass('public.idx_wctp_pin_ws') AS idx_wctp_pin_ws,
      to_regclass('public.idx_cpgs_seed_ws') AS idx_cpgs_seed_ws,
      to_regclass('public.idx_cgn_seed_mod20') AS dropped_idx_cgn_mod20,
      to_regclass('public.idx_cgn_candidate_mod20') AS dropped_idx_cgn_cand_mod20,
      to_regclass('public.idx_cpgs_queued_mod20') AS dropped_idx_cpgs_mod20,
      to_regclass('public.idx_ksp_hashtext_mod20') AS dropped_idx_ksp_mod20,
      to_regclass('public.idx_ctp_active_mod20') AS dropped_idx_ctp_mod20,
      to_regclass('public.idx_wnp_active_mod20') AS dropped_idx_wnp_mod20,
      to_regclass('public.idx_ww_pin_active_mod20') AS dropped_idx_ww_pin_mod20,
      to_regclass('public.idx_cbp_hashtext_mod20') AS idx_cbp_mod20,
      to_regclass('public.idx_wctp_active_mod20') AS idx_wctp_mod20,
      to_regclass('public.phase1b_work_batches') AS p1b_wb,
      to_regclass('public.idx_p1b_wb_workspace_created') AS idx_p1b_wb_ws_created,
      to_regclass('public.idx_p1b_wb_folder_ws') AS idx_p1b_wb_folder_ws,
      to_regclass('public.idx_p1b_wb_pending') AS idx_p1b_wb_pending,
      to_regclass('public.idx_p1b_wb_claimed_lease') AS idx_p1b_wb_claimed_lease,
      to_regclass('public.idx_p1b_wb_created_at') AS idx_p1b_wb_created_at,
      to_regclass('public.idx_p1b_wb_workspace_id') AS dropped_idx_p1b_wb_ws,
      to_regclass('public.idx_p1b_wb_claimable') AS dropped_idx_p1b_wb_claimable,
      to_regclass('public.idx_wnp_ws_source_kw_seen') AS idx_wnp_src_kw,
      to_regclass('public.idx_wnp_ws_seed_query_lower_seen') AS idx_wnp_seed_q,
      to_regclass('public.idx_ump_root_pin_id') AS dropped_idx_root,
      to_regclass('public.idx_ump_unhydrated') AS dropped_idx_unhyd,
      to_regclass('public.idx_ump_hashtext_mod20') AS dropped_idx_ump_mod20,
      to_regclass('public.idx_wnp_ws_folder') AS dropped_idx_wnp_folder,
      to_regclass('public.idx_kspp_ws_domain') AS dropped_idx_kspp_dom;
  `;
  assert.ok(created.wnp, 'workspace_newborn_pins must exist');
  assert.ok(created.wctp, 'workspace_creator_tracked_pins must exist');
  assert.ok(created.ksdh, '006 keyword_serp_daily_history must exist');
  assert.ok(created.kpph, '006 keyword_popular_pins_history must exist');
  assert.ok(created.cdp, '006 campaign_dismissed_pins must exist');
  assert.ok(created.ke, 'keyword_expansions must exist');
  assert.ok(created.tc, 'trends_cache must exist');
  assert.ok(created.pit, 'pinterest_interest_taxonomy must exist');
  assert.ok(created.wlr, 'workspace_linkless_rollup must exist');
  assert.ok(created.wcp, '002 workspace_cookie_pool must exist');
  assert.ok(created.nrwi, '002 newborn_run_work_items must exist');
  assert.ok(created.fss, '003 folder_summary_stats must exist');
  assert.ok(created.wdc, '010 workspace_dismissed_creators must exist');
  assert.equal(created.dropped_idx_wdc_user_ws, null, '013 must drop superseded idx_wdc_username_workspace');
  assert.ok(created.idx_wdc_ws_user_folder, '013 idx_wdc_ws_user_folder must exist');
  assert.equal(created.dropped_idx_ksdh_brin, null, '013 must drop superseded idx_ksdh_recorded_date_brin');
  assert.equal(created.dropped_idx_kpph_brin, null, '013 must drop superseded idx_kpph_recorded_date_brin');
  assert.ok(created.idx_ksdh_ws_recorded_date, '013 idx_ksdh_ws_recorded_date must exist');
  assert.ok(created.idx_kfi_ws_folder_kw, '003 idx_kfi_ws_folder_kw must exist');
  assert.equal(created.dropped_idx_ww_active, null, 'redundant idx_ww_ws_active_type must be dropped');
  assert.equal(created.dropped_idx_wctp_comp_active, null, 'redundant idx_wctp_ws_comp_active must be dropped');
  assert.ok(created.idx_cp_trgm_dn, 'idx_cp_trgm_display_name must exist');
  assert.ok(created.idx_cp_verified_dom, 'idx_cp_verified_website_domain must exist');
  assert.ok(created.idx_wnp_unfoldered, 'idx_wnp_ws_unfoldered must exist');
  assert.ok(created.idx_cb_board, 'idx_cb_board_id must exist');
  assert.ok(created.idx_ww_type_key, 'idx_ww_entity_type_key must exist');
  assert.ok(created.idx_pit_unmapped, 'idx_pit_unmapped_expires must exist');
  assert.ok(created.idx_wnp_fs, 'idx_wnp_ws_folder_stage must exist');
  assert.ok(created.idx_ump_va, 'idx_ump_visual_annotations_tags_gin must exist');
  assert.equal(created.dropped_idx_ww_lookup, null, 'idx_ww_entity_lookup must be dropped');
  assert.equal(created.dropped_idx_ww_sweep, null, 'idx_ww_creator_sweep_due must be dropped');
  assert.equal(created.dropped_idx_ww_rel_due, null, 'idx_ww_pin_related_due must be dropped');
  assert.ok(created.idx_ctp_pin_ws, 'idx_ctp_pin_ws must exist');
  assert.ok(created.idx_wctp_pin_ws, 'idx_wctp_pin_ws must exist');
  assert.ok(created.idx_cpgs_seed_ws, 'idx_cpgs_seed_ws must exist');
  assert.equal(created.dropped_idx_cgn_mod20, null, 'dead idx_cgn_seed_mod20 must be dropped');
  assert.equal(created.dropped_idx_cgn_cand_mod20, null, 'dead idx_cgn_candidate_mod20 must be dropped');
  assert.equal(created.dropped_idx_cpgs_mod20, null, 'dead idx_cpgs_queued_mod20 must be dropped');
  assert.equal(created.dropped_idx_ksp_mod20, null, 'post-migration hygiene must drop obsolete idx_ksp_hashtext_mod20');
  assert.equal(created.dropped_idx_ctp_mod20, null, 'post-migration hygiene must drop obsolete idx_ctp_active_mod20');
  assert.equal(created.dropped_idx_wnp_mod20, null, 'post-migration hygiene must drop obsolete idx_wnp_active_mod20');
  assert.equal(created.dropped_idx_ww_pin_mod20, null, 'post-migration hygiene must drop obsolete idx_ww_pin_active_mod20');
  assert.ok(created.idx_cbp_mod20, '017/hygiene must preserve idx_cbp_hashtext_mod20');
  assert.ok(created.idx_wctp_mod20, '017/hygiene must preserve idx_wctp_active_mod20');
  assert.ok(created.p1b_wb, '017 must create phase1b_work_batches');
  assert.ok(created.idx_p1b_wb_ws_created, '017 must create idx_p1b_wb_workspace_created');
  assert.ok(created.idx_p1b_wb_folder_ws, '017 must create idx_p1b_wb_folder_ws');
  assert.ok(created.idx_p1b_wb_pending, '017 must create idx_p1b_wb_pending');
  assert.ok(created.idx_p1b_wb_claimed_lease, '017 must create idx_p1b_wb_claimed_lease');
  assert.ok(created.idx_p1b_wb_created_at, '017 must create idx_p1b_wb_created_at');
  assert.equal(created.dropped_idx_p1b_wb_ws, null, 'superseded idx_p1b_wb_workspace_id must not exist');
  assert.equal(created.dropped_idx_p1b_wb_claimable, null, 'superseded idx_p1b_wb_claimable must not exist');
  assert.ok(created.idx_wnp_src_kw, '004 idx_wnp_ws_source_kw_seen must exist');
  assert.ok(created.idx_wnp_seed_q, '004 idx_wnp_ws_seed_query_lower_seen must exist');
  assert.equal(created.dropped_idx_root, null, 'idx_ump_root_pin_id must be dropped');
  assert.equal(created.dropped_idx_unhyd, null, 'idx_ump_unhydrated must be dropped');
  assert.equal(created.dropped_idx_ump_mod20, null, 'idx_ump_hashtext_mod20 must be dropped');
  assert.equal(created.dropped_idx_wnp_folder, null, 'idx_wnp_ws_folder must be dropped');
  assert.equal(created.dropped_idx_kspp_dom, null, 'idx_kspp_ws_domain must be dropped');

  const droppedCols = await sql`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
        (table_name = 'competitor_profiles' AND column_name = 'account_type')
        OR (table_name = 'folder_competitor_items' AND column_name = 'qualification_rules')
        OR (table_name = 'workspace_settings' AND column_name IN (
          'qualification_rules', 'creator_settings', 'keyword_settings', 'expansion_rules',
          'pinterest_cookie_enc', 'cookie_health', 'cookie_checked_at', 'cookie_last_error',
          'auth_cooldown_until', 'auth_daily_date', 'auth_daily_requests',
          'last_watchlist_poll_at', 'last_discovery_run_at', 'execution_mode'
        ))
        OR (table_name = 'workspace_watchlist' AND column_name IN ('creator_tracking_mode', 'metadata'))
        OR (table_name = 'pins_daily_metrics' AND column_name = 'snapshot_date')
        OR (table_name = 'competitor_board_pins' AND column_name IN ('board_slug', 'position'))
        OR (table_name = 'candidate_graph_nodes' AND column_name IN ('metadata', 'is_recgpt_candidate', 'visual_entropy_score', 'ingestion_method'))
        OR (table_name = 'keyword_folder_items' AND column_name IN ('metadata', 'category', 'newborn_cadence_override_days'))
        OR (table_name = 'domain_intelligence_rollup' AND column_name = 'updated_at')
        OR (table_name = 'domain_facts' AND column_name = 'age_status')
        OR (table_name = 'campaign_pin_graph_seeds' AND column_name IN ('label', 'is_competitor'))
      );
  `;
  assert.equal(droppedCols.length, 0, 'Retired and Phase A dropped columns must not exist in canonical schema');

  const [cgnAgeCol] = await sql`
    SELECT column_default
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'candidate_graph_nodes'
      AND column_name = 'age_days';
  `;
  assert.equal(cgnAgeCol?.column_default ?? null, null, 'candidate_graph_nodes.age_days must default to NULL (never 180)');

  const [ws1] = await sql`
    SELECT id, name, slug, is_default
    FROM public.workspaces
    WHERE id = 1;
  `;
  assert.equal(Number(ws1?.id), 1);
  assert.equal(ws1?.slug, 'default');
  assert.equal(ws1?.is_default, true);

  const col004Rows = await sql`
    SELECT table_name, column_name, is_nullable
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
        (table_name = 'competitor_profiles' AND column_name IN ('boards_baseline_indexed_at', 'boards_last_synced_at'))
        OR (table_name = 'competitor_boards' AND column_name IN (
          'prev_pin_count', 'pin_count_delta', 'follower_count_delta', 'section_count_delta',
          'prev_last_pinned_at', 'first_indexed_at', 'is_new_board', 'last_metadata_synced_at',
          'total_saves', 'total_repins', 'saves_gain_last_sweep', 'repins_gain_last_sweep', 'pins_gain_last_sweep'
        ))
      );
  `;
  assert.equal(col004Rows.length, 15, '004 must define all 2 competitor_profiles + 8 new + 5 nullable competitor_boards columns');
  for (const nullableName of ['total_saves', 'total_repins', 'saves_gain_last_sweep', 'repins_gain_last_sweep', 'pins_gain_last_sweep']) {
    const match = col004Rows.find((r) => r.table_name === 'competitor_boards' && r.column_name === nullableName);
    assert.equal(match?.is_nullable, 'YES', `competitor_boards.${nullableName} must be nullable after 004`);
  }

  const [ws1Settings] = await sql`
    SELECT
      workspace_id,
      auth_max_concurrent_shards_per_cookie,
      min_repin_count,
      default_serp_top_n,
      guest_only_discovery,
      taxonomy_refresh_days,
      taxonomy_scope_include_related,
      watchlist_daily_metrics_enabled,
      watchlist_full_sweep_enabled,
      watchlist_sweep_interval_days,
      retention_enabled,
      retention_days,
      pin_graph_rules
    FROM public.workspace_settings
    WHERE workspace_id = 1;
  `;
  assert.equal(Number(ws1Settings?.workspace_id), 1);
  assert.strictEqual(ws1Settings?.auth_max_concurrent_shards_per_cookie, null);
  assert.equal(Number(ws1Settings?.min_repin_count), 1500);
  assert.equal(Number(ws1Settings?.default_serp_top_n), 25);
  assert.equal(ws1Settings?.guest_only_discovery, false);
  assert.equal(Number(ws1Settings?.taxonomy_refresh_days), 7);
  assert.equal(ws1Settings?.taxonomy_scope_include_related, true);
  assert.equal(ws1Settings?.watchlist_daily_metrics_enabled, true);
  assert.equal(ws1Settings?.watchlist_full_sweep_enabled, true);
  assert.equal(Number(ws1Settings?.watchlist_sweep_interval_days), 7);
  assert.equal(ws1Settings?.retention_enabled, false);
  assert.equal(Number(ws1Settings?.retention_days), 95);
  assert.equal(Number(ws1Settings?.pin_graph_rules?.min_saves), 100);
  assert.equal(Number(ws1Settings?.pin_graph_rules?.min_repins), 0);
  assert.equal(Number(ws1Settings?.pin_graph_rules?.max_pin_age_days), 0);
  assert.equal(ws1Settings?.pin_graph_rules?.engine_mode, 'seo_pure');
  assert.equal(ws1Settings?.pin_graph_rules?.linkless_only, false);
  for (const retiredKey of ['match_mode', 'max_pages', 'seed_dedup_days', 'auto_trigger_enabled']) {
    assert.equal(retiredKey in (ws1Settings?.pin_graph_rules || {}), false, `ws1 pin_graph_rules must omit retired key ${retiredKey}`);
  }

  // 004 autovacuum_vacuum_scale_factor = 0.02 & analyze = 0.01 on universal_master_pins & pins_daily_metrics
  const avRows = await sql`
    SELECT c.relname, c.reloptions
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname IN ('universal_master_pins', 'pins_daily_metrics')
    ORDER BY c.relname ASC;
  `;
  assert.equal(avRows.length, 2);
  for (const r of avRows) {
    assert.ok((r.reloptions || []).includes('autovacuum_vacuum_scale_factor=0.02'), `${r.relname} must set autovacuum_vacuum_scale_factor=0.02`);
    assert.ok((r.reloptions || []).includes('autovacuum_analyze_scale_factor=0.01'), `${r.relname} must set autovacuum_analyze_scale_factor=0.01`);
  }

  // CHECK constraint rejects invalid watchlist_sweep_interval_days
  await assert.rejects(
    () => sql`
      UPDATE public.workspace_settings
      SET watchlist_sweep_interval_days = 10
      WHERE workspace_id = 1;
    `,
    (err) => String(err?.code || '') === '23514'
  );

  for (const invalidCap of [-1, 0, 21]) {
    await assert.rejects(
      () => sql`
        UPDATE public.workspace_settings
        SET auth_max_concurrent_shards_per_cookie = ${invalidCap}
        WHERE workspace_id = 1;
      `,
      (err) => String(err?.code || '') === '23514',
      `chk_ws_settings_auth_max_shards must reject ${invalidCap} with 23514`
    );
  }
  try {
    for (const validCap of [null, 1, 2, 4, 6, 12, 20]) {
      const [capRow] = await sql`
        UPDATE public.workspace_settings
        SET auth_max_concurrent_shards_per_cookie = ${validCap}
        WHERE workspace_id = 1
        RETURNING auth_max_concurrent_shards_per_cookie;
      `;
      if (validCap === null) assert.strictEqual(capRow?.auth_max_concurrent_shards_per_cookie, null);
      else assert.equal(Number(capRow?.auth_max_concurrent_shards_per_cookie), validCap);
    }
  } finally {
    await sql`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = NULL WHERE workspace_id = 1;`;
  }

  await assert.rejects(
    () => sql`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc)
      VALUES (1, 'Bad Plaintext', '_pinterest_sess=forbiddenPlaintext; _auth=1');
    `,
    (err) => String(err?.code || '') === '23514'
  );

  // chk_ww_entity_key_norm rejects unnormalized entity_key (leading '@' or uppercase)
  await assert.rejects(
    () => sql`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key)
      VALUES (1, 'creator', '@BadCaseHandle');
    `,
    (err) => String(err?.code || '') === '23514'
  );

  // 004/014 CHECK constraints: taxonomy_refresh_days enum + symmetric creator handle hygiene
  await assert.rejects(
    () => sql`UPDATE public.workspace_settings SET taxonomy_refresh_days = 5 WHERE workspace_id = 1;`,
    (err) => String(err?.code || '') === '23514'
  );
  await assert.rejects(
    () => sql`INSERT INTO public.competitor_profiles (username) VALUES ('preview_evil_com');`,
    (err) => String(err?.code || '') === '23514'
  );
  await assert.rejects(
    () => sql`INSERT INTO public.competitor_profiles (username) VALUES ('pinterest');`,
    (err) => String(err?.code || '') === '23514'
  );
  await assert.rejects(
    () => sql`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (1, 'creator', 'preview_evil_com');`,
    (err) => String(err?.code || '') === '23514'
  );
  await assert.rejects(
    () => sql`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (1, 'creator', 'community_curator');`,
    (err) => String(err?.code || '') === '23514'
  );
  // 003 CHECK constraint: retention_days [30,3650]
  await assert.rejects(
    () => sql`UPDATE public.workspace_settings SET retention_days = 29 WHERE workspace_id = 1;`,
    (err) => String(err?.code || '') === '23514'
  );
  await assert.rejects(
    () => sql`UPDATE public.workspace_settings SET retention_days = 3651 WHERE workspace_id = 1;`,
    (err) => String(err?.code || '') === '23514'
  );

  // Seed ciphertext under PREV key in workspace_cookie_pool, then verify rotation + fingerprint backfill via encryptWorkspaceCookies
  const prevCipher = encryptSecret('_pinterest_sess=validPg16Secret; _auth=1', {
    aad: buildWorkspaceCookieAad(1),
    env: { COOKIE_ENCRYPTION_KEY: TEST_PREV_KEY_HEX }
  });
  await sql`
    INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_health, is_enabled)
    VALUES (1, 'Rotation Test', ${prevCipher}, 'valid', TRUE);
  `;
  const rotated = await encryptWorkspaceCookies(sql, {
    env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: TEST_PREV_KEY_HEX }
  });
  assert.equal(rotated.encrypted, 0);
  assert.equal(rotated.reencrypted, 1);
  assert.equal(rotated.fingerprintsBackfilled, 1);

  const idempotent = await encryptWorkspaceCookies(sql, {
    env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: TEST_PREV_KEY_HEX }
  });
  assert.equal(idempotent.encrypted, 0);
  assert.equal(idempotent.reencrypted, 0);
  assert.equal(idempotent.fingerprintsBackfilled, 0);
  assert.equal(idempotent.alreadyEncrypted, 1);

  // Restore WS1 cookie pool cleanly
  await sql`DELETE FROM public.workspace_cookie_pool WHERE workspace_id = 1;`;
}
