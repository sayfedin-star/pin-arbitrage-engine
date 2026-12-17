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
      to_regclass('public.idx_kspp_ws_sig') AS add_kspp_ws_sig,
      to_regclass('public.idx_kspp_sig_unlinked') AS add_kspp_sig_unlinked,
      to_regclass('public.idx_kspp_ws_pin') AS add_kspp_ws_pin,
      to_regclass('public.idx_cdp_ws_pin') AS add_cdp_ws_pin,
      to_regclass('public.idx_ump_image_signature') AS add_ump_sig;
  `;
  for (const col of ['drop_fpd', 'drop_kfi', 'drop_wnp', 'drop_nkc']) {
    assert.equal(idxCheck[col], null, `007 must drop 0-scan index (${col})`);
  }
  for (const col of ['add_kspp_ws_sig', 'add_kspp_sig_unlinked', 'add_kspp_ws_pin', 'add_cdp_ws_pin', 'add_ump_sig']) {
    assert.ok(idxCheck[col], `007 must ensure index (${col})`);
  }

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
      INSERT INTO public.keyword_popular_pins_history (
        keyword_id, country, recorded_date, slot_rank, image_signature, image_url, resolved_pin_id
      ) VALUES (
        ${kw.id}, 'US', CURRENT_DATE, 1, ${sigResolved}, 'https://i.pinimg.com/736x/00/7a/ab/test.jpg', ${pinLive}
      );
    `;
    await tx`
      INSERT INTO public.keyword_serp_promoted_pins (
        workspace_id, keyword_id, ad_identity_key, pin_id, image_signature
      ) VALUES
        (${ws.id}, ${kw.id}, 'ad_007_linked', ${pinLive}, ${sigResolved}),
        (${ws.id}, ${kw.id}, 'ad_007_unlinked', NULL, ${sigUnlinked});
    `;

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

    const [ksppWsSigExplain] = await tx`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT workspace_id, keyword_id, ad_identity_key
      FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${ws.id}
        AND image_signature = ${sigResolved}
        AND image_signature IS NOT NULL;
    `;
    const ksppWsSigIndexes = collectIndexNames(extractPlanRoot(ksppWsSigExplain));
    assert.ok(ksppWsSigIndexes.includes('idx_kspp_ws_sig'), `Expected idx_kspp_ws_sig, got [${ksppWsSigIndexes.join(', ')}]`);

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

    const [ksppWsPinExplain] = await tx`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT workspace_id, keyword_id, ad_identity_key, pin_id
      FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${ws.id}
        AND pin_id = ${pinLive}
        AND pin_id IS NOT NULL;
    `;
    const ksppWsPinIndexes = collectIndexNames(extractPlanRoot(ksppWsPinExplain));
    assert.ok(ksppWsPinIndexes.includes('idx_kspp_ws_pin'), `Expected idx_kspp_ws_pin, got [${ksppWsPinIndexes.join(', ')}]`);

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

    await assertCheck23514(tx, 'sp_chk_ww_no_www', 'chk_ww_domain_no_www', (sp) => sp`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key)
      VALUES (${ws.id}, 'domain', 'www.example.com');
    `);

    await assertCheck23514(tx, 'sp_chk_cp_404_del', 'chk_cp_404_deleted_sync', (sp) => sp`
      INSERT INTO public.competitor_profiles (username, profile_status, deleted_at)
      VALUES ('mig007_bad_404_cp', 'removed_404', NULL);
    `);
  });
}
