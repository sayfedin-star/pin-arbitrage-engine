/**
 * tests/pg16/helpers/mig018-pr14-storage-strikes-and-autolink-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-14 Migration 018 (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  (1) Catalog, `convalidated` & `--force` replay: `45` tables, `0` views/matviews, `4` funcs/triggers,
 *      `18` migrations, `idx_wk_top_pin_ws` present, `idx_pdm_pin_date_desc_cov`/`idx_ksp_ws_active_pin` absent.
 *  (2) `chk_cp_dead_strike_count` `23514`, 100% HOT updates (`n_tup_hot_upd === n_tup_upd`) on BOTH
 *      `competitor_profiles` strikes AND `pins_daily_metrics` intraday upserts, plus 7 heap / 5 TOAST `reloptions`.
 *  (3) Warmed EXPLAIN locks (`forbidSubPlans: true`, `0` Seq Scans): `linkEligibleCampaignCreatorsToFoldersSql`
 *      (`dryRun: true` & write-path `dryRun: false`), `linkSpecificCreatorsToEligibleFoldersSql` (`trends_cache_pkey`),
 *      `pins_daily_metrics_pkey` backward scan, and `other_ws_links` (`idx_ksdh_ws_pin_date`, `idx_nrc_ws_pin_id`, `idx_wk_top_pin_ws`).
 *  (4) E2E PG16 proofs: 3-strike pruning, permanent `'personal'` survival, unscoped watchlisted `last_synced_at`
 *      preservation, positive-sync strike reset, and 15-table `deletePinAtomicallyInWorkspace` isolation.
 */

import assert from 'node:assert/strict';

import { jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { runPostMigrationDataHygiene } from '../../../scripts/lib/migrate-data-hygiene.mjs';
import {
  linkEligibleCampaignCreatorsToFoldersSql,
  linkSpecificCreatorsToEligibleFoldersSql
} from '../../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { pruneDeadZeroOneCreators } from '../../../src/modules/creators/competitors-seeds-repo.mjs';
import { syncCompetitorBoardsMetadata } from '../../../src/modules/creators/boards-metadata-sync.mjs';
import { upsertSyncedCompetitorProfileSql } from '../../../src/modules/creators/competitors-profile-upsert-sql.mjs';
import { flushCreatorProfilesChunk } from '../../../scripts/lib/creator-velocity-profile-flush.mjs';
import { runMultiAccountBatchWorker } from '../../../scripts/lib/creator-velocity-worker-slices.mjs';
import { deletePinAtomicallyInWorkspace } from '../../../src/routes/pins-helpers.mjs';
import {
  EXPECTED_V6_BASE_TABLE_COUNT, measurePg16CpuScale, runWarmedExplain,
  assertExplainPerfLock, createExplainRecorder, runWarmedCapturedExplain
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_mig018_rollback__');
const EXPECTED_7_HEAP_AV_TABLES = Object.freeze([
  ['domain_facts', 'fillfactor=80'], ['keyword_expansions', 'fillfactor=80'],
  ['keyword_serp_guest_unresolved', 'fillfactor=80'], ['keyword_serp_promoted_pins', 'fillfactor=80'],
  ['newborn_run_work_items', 'fillfactor=85'], ['trends_cache', 'fillfactor=80'], ['workspace_keywords', 'fillfactor=80']
]);
const EXPECTED_5_TOAST_TABLES = Object.freeze([
  'newborn_runs', 'phase1b_work_batches', 'trends_cache', 'universal_master_pins', 'workspace_newborn_pins'
]);

async function withRolledBackTx(sql, fn) {
  try { await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; }); } catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
}

async function createIsoWs(db, slug) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`Mig018 ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function assertCheck23514(tx, spName, constraintName, fn) {
  await assert.rejects(
    () => runInSavepoint(tx, spName, fn),
    (err) => String(err?.code || '') === '23514' && (!String(err?.constraint_name || err?.constraint || '') || String(err?.constraint_name || err?.constraint || '') === constraintName),
    `${spName}: expected SQLSTATE 23514 (${constraintName})`
  );
}

async function proveMig018CatalogAndForceReplay(sql) {
  const totalMigs = CANONICAL_V6_MIGRATIONS.length;
  assert.ok(totalMigs >= 18, `Expected >= 18 canonical migrations (001..018), got ${totalMigs}`);
  assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '018'), { version: '018', name: 'dead_strikes_hot_indexes_and_schema_hygiene' });

  const sfx = Date.now().toString(36);
  let isoWsId = null;
  try {
    isoWsId = await createIsoWs(sql, `replay-${sfx}`);
    const [defRow] = await sql`SELECT pin_graph_rules FROM public.workspace_settings WHERE workspace_id = ${isoWsId};`;
    assert.deepEqual(defRow?.pin_graph_rules, { linkless_only: false, engine_mode: 'seo_pure', min_saves: 100, min_repins: 0, max_pin_age_days: 0 });

    const userCustomPgr = { linkless_only: false, engine_mode: 'seo_pure', min_saves: 100, min_repins: 1500, max_pin_age_days: 30 };
    await sql`UPDATE public.workspace_settings SET pin_graph_rules = ${jsonbParam(sql, userCustomPgr)} WHERE workspace_id = ${isoWsId};`;
    const [folder] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, project_id, pin_graph_rules)
      VALUES (${isoWsId}, 'Mig018 Scrub Folder', 'default', ${jsonbParam(sql, { match_mode: 'any', max_pages: 10, seed_dedup_days: 7, auto_trigger_enabled: true, engine_mode: 'both', min_saves: 250 })})
      RETURNING id;
    `;

    const [force1, force2, noop] = [
      await runMigrations({ sqlClient: sql, force: true }),
      await runMigrations({ sqlClient: sql, force: true }),
      await runMigrations({ sqlClient: sql })
    ];
    assert.deepEqual([force1.applied, force2.applied, noop.applied, noop.skipped], [totalMigs, totalMigs, 0, totalMigs]);

    const [wsAfter] = await sql`SELECT pin_graph_rules FROM public.workspace_settings WHERE workspace_id = ${isoWsId};`;
    assert.deepEqual(wsAfter?.pin_graph_rules, userCustomPgr, '--force replay must preserve post-Mig-018 user-configured 1500/30 pin_graph_rules');
    const [kfAfter] = await sql`SELECT pin_graph_rules FROM public.keyword_folders WHERE id = ${folder.id};`;
    assert.deepEqual(kfAfter?.pin_graph_rules, { engine_mode: 'seo_pure', min_saves: 250 }, 'Post-drop scrub must strip retired keys and normalize both->seo_pure');

    const [inv] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables,
        (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matviews,
        (SELECT COUNT(*)::int FROM pg_views v JOIN pg_class c ON c.relname = v.viewname JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = v.schemaname
          WHERE v.schemaname = 'public' AND c.relkind = 'v'
            AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e')) AS user_views,
        (SELECT COUNT(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public'
            AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e')) AS funcs,
        (SELECT COUNT(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND NOT t.tgisinternal) AS triggers,
        (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations,
        to_regclass('public.competitor_seed_pins') AS retired_csp,
        to_regclass('public.idx_wk_top_pin_ws') AS idx_wk_top,
        to_regclass('public.idx_pdm_pin_date_desc_cov') AS retired_pdm_cov,
        to_regclass('public.idx_ksp_ws_active_pin') AS retired_ksp_active,
        (SELECT convalidated FROM pg_constraint WHERE conrelid = 'public.competitor_profiles'::regclass AND conname = 'chk_cp_dead_strike_count') AS strike_chk_valid,
        (SELECT COUNT(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'workspace_settings' AND column_name = 'watchlist_pins_auto_related_enabled') AS retired_wl_col;
    `;
    assert.deepEqual(
      [inv.tables, inv.matviews, inv.user_views, inv.funcs, inv.triggers, inv.migrations, inv.retired_csp, inv.retired_pdm_cov, inv.retired_ksp_active, inv.strike_chk_valid, inv.retired_wl_col],
      [EXPECTED_V6_BASE_TABLE_COUNT, 0, 0, 4, 4, totalMigs, null, null, null, true, 0]
    );
    assert.ok(inv.idx_wk_top !== null, 'Concurrent post-migration hygiene must ensure public.idx_wk_top_pin_ws exists');

    await withRolledBackTx(sql, async (tx) => {
      await tx`CREATE INDEX idx_pdm_pin_date_desc_cov ON public.pins_daily_metrics (pin_id, recorded_date DESC);`;
      await tx`CREATE INDEX idx_ksp_ws_active_pin ON public.keyword_serp_positions (workspace_id, pin_id) WHERE is_displaced = FALSE;`;
      await tx`DROP INDEX public.idx_wk_top_pin_ws;`;
      const txHyg = await runPostMigrationDataHygiene(tx);
      assert.deepEqual(txHyg.droppedDeadIndexes, ['public.idx_pdm_pin_date_desc_cov', 'public.idx_ksp_ws_active_pin']);
      assert.deepEqual(txHyg.createdIndexes, ['public.idx_wk_top_pin_ws']);
    });
  } finally {
    if (isoWsId) await sql`DELETE FROM public.workspaces WHERE id = ${isoWsId};`.catch(() => {});
  }
}

async function proveMig018ConstraintsHotAndReloptions(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const [cp] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views)
      VALUES (${`mig018_hot_${Date.now().toString(36)}`}, 'HOT Strike Probe', 0, 0)
      RETURNING id, dead_strike_count, dead_strike_last_date;
    `;
    assert.deepEqual([Number(cp.dead_strike_count), cp.dead_strike_last_date], [0, null]);
    await assertCheck23514(tx, 'sp_strike_neg1', 'chk_cp_dead_strike_count', (sp) => sp`UPDATE public.competitor_profiles SET dead_strike_count = -1 WHERE id = ${cp.id};`);
    await assertCheck23514(tx, 'sp_strike_4', 'chk_cp_dead_strike_count', (sp) => sp`UPDATE public.competitor_profiles SET dead_strike_count = 4 WHERE id = ${cp.id};`);

    const strikeIndexes = await tx`
      SELECT ic.relname AS index_name FROM pg_index ix JOIN pg_class c ON c.oid = ix.indrelid JOIN pg_class ic ON ic.oid = ix.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(ix.indkey)
      WHERE n.nspname = 'public' AND c.relname = 'competitor_profiles' AND a.attname IN ('dead_strike_count', 'dead_strike_last_date');
    `;
    assert.deepEqual([...strikeIndexes], [], 'dead_strike_count & dead_strike_last_date must have 0 indexes');

    const readXact = async (rel) => (await tx`SELECT COALESCE(n_tup_upd, 0)::bigint AS upd, COALESCE(n_tup_hot_upd, 0)::bigint AS hot FROM pg_stat_xact_user_tables WHERE schemaname = 'public' AND relname = ${rel};`)[0];
    const cpBefore = await readXact('competitor_profiles');
    await tx`UPDATE public.competitor_profiles SET dead_strike_count = 1, dead_strike_last_date = (NOW() AT TIME ZONE 'UTC')::date WHERE id = ${cp.id};`;
    await tx`UPDATE public.competitor_profiles SET dead_strike_count = 2, dead_strike_last_date = ((NOW() AT TIME ZONE 'UTC')::date + 1) WHERE id = ${cp.id};`;
    await tx`UPDATE public.competitor_profiles SET dead_strike_count = 3 WHERE id = ${cp.id};`;
    const cpAfter = await readXact('competitor_profiles');
    const [cpUpd, cpHot] = [Number(cpAfter.upd) - Number(cpBefore.upd), Number(cpAfter.hot) - Number(cpBefore.hot)];
    assert.ok(cpUpd === 3 && cpHot === cpUpd, `Expected 100% HOT updates on competitor_profiles (upd=${cpUpd}, hot=${cpHot})`);

    const hotPin = `99189${String(Date.now()).slice(-7)}001`;
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, is_hydrated, pin_status) VALUES (${hotPin}, 'PDM HOT Pin', 100, 10, FALSE, 'live');`;
    await tx`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated) VALUES (${hotPin}, (NOW() AT TIME ZONE 'UTC')::date, 100, 10, FALSE);`;
    const pdmBefore = await readXact('pins_daily_metrics');
    for (const [saves, repins] of [[150, 15], [220, 22], [310, 31]]) {
      await tx`
        INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated)
        VALUES (${hotPin}, (NOW() AT TIME ZONE 'UTC')::date, ${saves}, ${repins}, TRUE)
        ON CONFLICT (pin_id, recorded_date) DO UPDATE SET save_count = EXCLUDED.save_count, repin_count = EXCLUDED.repin_count, is_hydrated = EXCLUDED.is_hydrated;
      `;
    }
    const pdmAfter = await readXact('pins_daily_metrics');
    const [pdmUpd, pdmHot] = [Number(pdmAfter.upd) - Number(pdmBefore.upd), Number(pdmAfter.hot) - Number(pdmBefore.hot)];
    assert.ok(pdmUpd === 3 && pdmHot === pdmUpd, `Expected 100% HOT intraday updates on pins_daily_metrics (upd=${pdmUpd}, hot=${pdmHot})`);
  });

  const heapRows = await sql`SELECT c.relname, c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = ANY(${EXPECTED_7_HEAP_AV_TABLES.map(([t]) => t)}::text[]) ORDER BY c.relname ASC;`;
  const heapMap = new Map(heapRows.map((r) => [r.relname, r.reloptions || []]));
  assert.equal(heapRows.length, 7, 'Expected all 7 autovacuum-tuned tables');
  for (const [tbl, expectedFf] of EXPECTED_7_HEAP_AV_TABLES) {
    const opts = heapMap.get(tbl) || [];
    for (const req of ['autovacuum_vacuum_scale_factor=0.02', 'autovacuum_analyze_scale_factor=0.01', expectedFf]) {
      assert.ok(opts.includes(req), `${tbl} missing heap reloption ${req}: [${opts.join(', ')}]`);
    }
  }
  const toastRows = await sql`SELECT m.relname FROM pg_class m JOIN pg_namespace n ON n.oid = m.relnamespace JOIN pg_class t ON t.oid = m.reltoastrelid WHERE n.nspname = 'public' AND m.relkind = 'r' AND t.reloptions IS NOT NULL ORDER BY m.relname ASC;`;
  assert.deepEqual(toastRows.map((r) => r.relname), [...EXPECTED_5_TOAST_TABLES], 'Migration 018 must preserve strictly the 5 TOAST-configured tables');
}

async function proveMig018HotIndexesAndAutolinkExplain(sql) {
  const sfx = Date.now().toString(36);
  const pinPrefix = `99180${String(Date.now()).slice(-7)}`;
  const pins = Array.from({ length: 21 }, (_, i) => `${pinPrefix}${String(i).padStart(4, '0')}`);
  const noisePins = Array.from({ length: 380 }, (_, i) => `${pinPrefix}${String(100 + i).padStart(4, '0')}`);
  const allPins = [...pins, ...noisePins];
  const creators = Array.from({ length: 20 }, (_, i) => `mig018e_${sfx}_${i}`);
  const wsIds = [];
  const kwIds = [];

  try {
    const [wsTarget, wsOther1, wsOther2] = await Promise.all([
      createIsoWs(sql, `exp-t-${sfx}`), createIsoWs(sql, `exp-o1-${sfx}`), createIsoWs(sql, `exp-o2-${sfx}`)
    ]);
    wsIds.push(wsTarget, wsOther1, wsOther2);
    const [fTarget] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wsTarget}, 'Mig018 Explain Folder', 'default', TRUE) RETURNING id;`;

    const kwInserted = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) SELECT ${`mig018 exp kw ${sfx} `} || g, ${`mig018-exp-kw-${sfx}-`} || g FROM generate_series(1, 100) g RETURNING id;`;
    for (const r of kwInserted) kwIds.push(Number(r.id));

    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, top_pin_id, top_pin_title, top_pin_image) SELECT ${wsTarget}, kw, TRUE, p, REPEAT('x', 240), 'https://i.pinimg.com/736x/18/' || REPEAT('a', 180) FROM UNNEST(${kwIds}::int[], ${noisePins.slice(0, 100)}::text[]) AS t(kw, p);`;
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, top_pin_id, top_pin_title, top_pin_image) SELECT ${wsOther1}, kw, TRUE, CASE WHEN ord = 1 THEN ${pins[0]} ELSE p END, REPEAT('x', 240), 'https://i.pinimg.com/736x/18/' || REPEAT('a', 180) FROM UNNEST(${kwIds}::int[], ${noisePins.slice(100, 200)}::text[]) WITH ORDINALITY AS t(kw, p, ord);`;
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, top_pin_id, top_pin_title, top_pin_image) SELECT ${wsOther2}, kw, TRUE, p, REPEAT('x', 240), 'https://i.pinimg.com/736x/18/' || REPEAT('a', 180) FROM UNNEST(${kwIds}::int[], ${noisePins.slice(200, 300)}::text[]) AS t(kw, p);`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) SELECT ${fTarget.id}, ${wsTarget}, UNNEST(${kwIds.slice(0, 1)}::int[]), TRUE;`;

    const creatorRows = await sql`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status, last_synced_at) SELECT u, 'Creator ' || u, 25000, 40000, 'active', NOW() FROM UNNEST(${creators}::text[]) AS u RETURNING id, username;`;
    const padPayload = { classification: 'dead_shell', pad: 'x'.repeat(350) };
    await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      SELECT 'pinterest_trends', 'US', ${`mig018e_pt_${sfx}_`} || g, ${jsonbParam(sql, padPayload)}, NOW() + INTERVAL '30 days', NOW() FROM generate_series(1, 450) g
      UNION ALL
      SELECT 'creator_non_business', 'GL', CASE WHEN g = 1 THEN ${creators[19]} ELSE ${`mig018e_nb_${sfx}_`} || g END, ${jsonbParam(sql, padPayload)}, NOW() + INTERVAL '30 days', NOW() FROM generate_series(1, 50) g
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();
    `;
    const pinCreators = allPins.map((_, i) => (i < pins.length ? creators[i % creators.length] : null));
    await sql`INSERT INTO public.universal_master_pins (pin_id, creator_username, title, save_count, repin_count, is_hydrated, pin_status) SELECT p, c, 'Mig018 Pin ' || p || ' ' || REPEAT('x', 900), 450, 80, TRUE, 'live' FROM UNNEST(${allPins}::text[], ${pinCreators}::text[]) AS t(p, c);`;
    await sql`INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, is_hydrated, pin_status) SELECT ${pinPrefix} || lpad((1000 + g)::text, 4, '0'), 'Mig018 Fill ' || g || ' ' || REPEAT('x', 900), 100, 10, TRUE, 'live' FROM generate_series(1, 4000) AS g;`;
    await sql`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated) SELECT p, (CURRENT_DATE - d)::date, (200 + d * 10)::bigint, (20 + d)::bigint, TRUE FROM UNNEST(${pins.slice(0, 20)}::text[]) AS p CROSS JOIN generate_series(0, 19) AS d;`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced) SELECT ${wsTarget}, kw, p, ord::int, ord::int, FALSE FROM UNNEST(${kwIds.slice(0, 1)}::int[]) AS kw CROSS JOIN UNNEST(${pins.slice(1)}::text[]) WITH ORDINALITY AS u(p, ord);`;
    for (const sibWs of [wsOther1, wsOther2]) {
      await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced) SELECT ${sibWs}, kw, p, ord::int, ord::int, FALSE FROM UNNEST(${kwIds.slice(0, 15)}::int[]) AS kw CROSS JOIN UNNEST(${noisePins.slice(0, 25)}::text[]) WITH ORDINALITY AS u(p, ord);`;
    }
    for (const [wsIdx, w] of [wsTarget, wsOther1, wsOther2].entries()) {
      await sql`INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank) SELECT ${w}, kw, (CURRENT_DATE - d)::date, CASE WHEN ${wsIdx} = 1 AND ord = 1 AND d = 0 THEN ${pins[0]} ELSE p END, CASE WHEN ${wsIdx} = 1 AND ord = 1 AND d = 0 THEN ${pins[0]} ELSE p END, 1 FROM UNNEST(${kwIds}::int[], ${noisePins.slice(wsIdx * 100, wsIdx * 100 + 100)}::text[]) WITH ORDINALITY AS t(kw, p, ord) CROSS JOIN generate_series(0, 3) AS d;`;
      const [nr] = await sql`INSERT INTO public.newborn_runs (workspace_id, run_type, status, shards_total, shards_completed) VALUES (${w}, 'discovery', 'completed', 1, 1) RETURNING id;`;
      await sql`INSERT INTO public.newborn_run_candidates (run_id, workspace_id, pin_id, seed_query) SELECT ${nr.id}, ${w}, CASE WHEN ${wsIdx} = 1 AND g = 1 THEN ${pins[0]} ELSE '99187' || ${wsIdx}::text || lpad(g::text, 10, '0') END, REPEAT('x', 240) FROM generate_series(1, 600) AS g;`;
    }

    await sql`VACUUM ANALYZE public.pins_daily_metrics, public.keyword_serp_positions, public.universal_master_pins, public.keyword_folder_items, public.competitor_profiles, public.trends_cache, public.keyword_serp_daily_history, public.newborn_run_candidates, public.workspace_keywords;`;
    const { cpuScale } = await measurePg16CpuScale(sql);

    // (c) pins_daily_metrics_pkey backward scan (0 Seq Scan)
    const pdmExp = await runWarmedExplain((opts) => sql.unsafe(
      `EXPLAIN (${opts}) SELECT pin_id, recorded_date, save_count, repin_count, is_hydrated FROM public.pins_daily_metrics WHERE pin_id = $1 ORDER BY recorded_date DESC LIMIT 5;`,
      [pins[0]]
    ));
    assertExplainPerfLock(pdmExp, { label: 'Mig018 pins_daily_metrics_pkey backward scan', cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0, requiredIndex: ['pins_daily_metrics_pkey'], requiredNodeTypes: ['Index Scan'], forbidSeqScanTables: ['pins_daily_metrics'] });

    // (d) other_ws_links index-seek proofs (idx_ksdh_ws_pin_date, idx_nrc_ws_pin_id, idx_wk_top_pin_ws)
    for (const [label, q, params, idx, tbl] of [
      ['other_ws_links ksdh', 'SELECT ksdh.workspace_id FROM public.keyword_serp_daily_history ksdh WHERE ksdh.workspace_id = ANY(ARRAY(SELECT id FROM public.workspaces WHERE id <> $1)) AND ksdh.pin_id = $2;', [wsTarget, pins[0]], 'idx_ksdh_ws_pin_date', 'keyword_serp_daily_history'],
      ['other_ws_links nrc', 'SELECT nrc.workspace_id FROM public.newborn_run_candidates nrc WHERE nrc.workspace_id = ANY(ARRAY(SELECT id FROM public.workspaces WHERE id <> $1)) AND nrc.pin_id = $2;', [wsTarget, pins[0]], 'idx_nrc_ws_pin_id', 'newborn_run_candidates'],
      ['other_ws_links wk', 'SELECT wk.workspace_id FROM public.workspace_keywords wk WHERE wk.top_pin_id = $1 AND wk.workspace_id <> $2;', [pins[0], wsTarget], 'idx_wk_top_pin_ws', 'workspace_keywords']
    ]) {
      const exp = await runWarmedExplain((opts) => sql.unsafe(`EXPLAIN (${opts}) ${q}`, params));
      assertExplainPerfLock(exp, { label, cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0, requiredIndex: [idx], forbidSeqScanTables: [tbl] });
    }

    // (a) linkEligibleCampaignCreatorsToFoldersSql (dryRun: true + write-path dryRun: false)
    const autolinkForbid = ['universal_master_pins', 'keyword_serp_positions', 'trends_cache'];
    const dryCap = [];
    const dryRes = await linkEligibleCampaignCreatorsToFoldersSql(createExplainRecorder(sql, dryCap), { workspaceId: wsTarget, folderId: Number(fTarget.id), dryRun: true });
    assert.deepEqual([dryRes.dry_run, dryRes.candidates, dryCap.length], [true, 19, 1]);
    assertExplainPerfLock(await runWarmedCapturedExplain(sql, dryCap[0], { warmup: 1, samples: 5 }), { label: 'Mig018 autolink dryRun', cpuScale, maxBaseMs: 50, maxTempWrittenBlocks: 0, forbidSubPlans: true, forbidSeqScanTables: autolinkForbid });

    await withRolledBackTx(sql, async (tx) => {
      const writeCap = [];
      const writeRes = await linkEligibleCampaignCreatorsToFoldersSql(createExplainRecorder(tx, writeCap), { workspaceId: wsTarget, folderId: Number(fTarget.id), dryRun: false });
      assert.equal(writeRes.linked, 19, 'Write-path autolink must link all 19 eligible business creators');
      const insEntry = writeCap.find((e) => e.strings.some((s) => /INSERT\s+INTO\s+folder_competitor_items/i.test(s)));
      assertExplainPerfLock(await runWarmedCapturedExplain(tx, insEntry, { warmup: 1, samples: 5 }), { label: 'Mig018 autolink write-path INSERT', cpuScale, maxBaseMs: 50, maxTempWrittenBlocks: 0, forbidSubPlans: true, forbidSeqScanTables: autolinkForbid });
    });

    // (b) linkSpecificCreatorsToEligibleFoldersSql (trends_cache_pkey PK lookup, 0 Seq Scan, 0 SubPlan/InitPlan)
    await withRolledBackTx(sql, async (tx) => {
      const specCap = [];
      const specBatch = [...creatorRows.slice(0, 5), creatorRows[19]].map((r) => ({ competitor_id: Number(r.id), username: r.username }));
      const specLinked = await linkSpecificCreatorsToEligibleFoldersSql(createExplainRecorder(tx, specCap), specBatch, { workspaceId: wsTarget, folderId: Number(fTarget.id) });
      assert.equal(specLinked, 5, 'linkSpecificCreatorsToEligibleFoldersSql must link 5 active creators and exclude non-biz creator[19]');
      const specIns = specCap.find((e) => e.strings.some((s) => /INSERT\s+INTO\s+folder_competitor_items/i.test(s)));
      assertExplainPerfLock(await runWarmedCapturedExplain(tx, specIns, { warmup: 1, samples: 5 }), { label: 'Mig018 linkSpecificCreators INSERT', cpuScale, maxBaseMs: 50, maxTempWrittenBlocks: 0, requiredIndex: ['trends_cache_pkey'], forbidSubPlans: true, forbidSeqScanTables: autolinkForbid });
    });
  } finally {
    if (wsIds.length > 0) await sql`DELETE FROM public.workspaces WHERE id = ANY(${wsIds}::int[]);`.catch(() => {});
    if (kwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${kwIds}::int[]);`.catch(() => {});
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id >= ${`${pinPrefix}0000`} AND pin_id <= ${`${pinPrefix}9999`};`.catch(() => {});
    await sql`DELETE FROM public.competitor_profiles WHERE username = ANY(${creators}::text[]);`.catch(() => {});
    await sql`DELETE FROM public.trends_cache WHERE filter_key = ${creators[19]} OR filter_key LIKE ${`mig018e_%_${sfx}_%`};`.catch(() => {});
  }
}

async function proveMig018DeadStrikesAndRecoveryE2e(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const [wsA, wsB] = [await createIsoWs(tx, `str-a-${sfx}`), await createIsoWs(tx, `str-b-${sfx}`)];
    const [fA] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsA}, 'Mig018 Strike Folder', 'default') RETURNING id;`;
    const [deadUser, watchUser, permUser, syncUser, flushUser] = [
      `mig018_dead_${sfx}`, `mig018_watch_${sfx}`, `mig018_perm_${sfx}`, `mig018_rsync_${sfx}`, `mig018_rflush_${sfx}`
    ];
    const umpPin = `99181${String(Date.now()).slice(-7)}001`;

    await tx`INSERT INTO public.universal_master_pins (pin_id, creator_username, title, save_count, is_hydrated, pin_status) VALUES (${umpPin}, ${deadUser}, 'Preserved UMP Pin', 300, TRUE, 'live');`;
    const [cDead] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at) VALUES (${deadUser}, 'Dead Shell', 0, 0, NOW()) RETURNING id;`;
    const [cWatch] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at) VALUES (${watchUser}, 'Watchlisted Shell', 1, 1, NOW()) RETURNING id;`;
    const [cPerm] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status, last_synced_at, dead_strike_count, dead_strike_last_date) VALUES (${permUser}, 'Permanent Personal', 0, 0, 'personal', NOW(), 2, (NOW() AT TIME ZONE 'UTC')::date - 1) RETURNING id;`;
    const [cSync] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, total_pins, total_boards, follower_count, following_count, last_synced_at, dead_strike_count, dead_strike_last_date) VALUES (${syncUser}, 'Sync Recovery', 50000, 80000, 20, 4, 500, 10, NOW(), 2, (NOW() AT TIME ZONE 'UTC')::date) RETURNING id;`;
    const [cFlush] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, total_pins, total_boards, follower_count, following_count, last_synced_at, dead_strike_count, dead_strike_last_date) VALUES (${flushUser}, 'Flush Recovery', 50000, 80000, 20, 4, 500, 10, NOW(), 2, (NOW() AT TIME ZONE 'UTC')::date) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id) VALUES (${fA.id}, ${wsA}, ${cDead.id}), (${fA.id}, ${wsA}, ${cWatch.id}), (${fA.id}, ${wsA}, ${cPerm.id});`;
    await tx`INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id) VALUES (${wsA}, ${cDead.id}, ${umpPin});`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsB}, 'creator', ${watchUser});`;

    const r1 = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead.id, cWatch.id], workspaceId: wsA });
    const r1Dup = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead.id, cWatch.id], workspaceId: wsA });
    assert.deepEqual([r1.deleted_count, r1Dup.deleted_count, r1.strike_recorded_ids, r1.protected_ids], [0, 0, [Number(cDead.id)], [Number(cWatch.id)]]);
    await tx`UPDATE public.competitor_profiles SET dead_strike_last_date = ((NOW() AT TIME ZONE 'UTC')::date - 1) WHERE id IN (${cDead.id}, ${cWatch.id});`;
    const r2 = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead.id, cWatch.id], workspaceId: wsA });
    assert.deepEqual([r2.deleted_count, r2.strike_recorded_ids, r2.protected_ids], [0, [Number(cDead.id)], [Number(cWatch.id)]]);

    await tx`UPDATE public.competitor_profiles SET dead_strike_last_date = ((NOW() AT TIME ZONE 'UTC')::date - 1) WHERE id IN (${cDead.id}, ${cWatch.id});`;
    const r3 = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead.id, cWatch.id, cPerm.id], workspaceId: wsA });
    assert.deepEqual([r3.deleted_ids, r3.protected_ids], [[Number(cDead.id)], [Number(cWatch.id)]]);

    // Permanent 'personal' survives Strike 3 & unscoped sweep leaves watchlisted last_synced_at untouched
    const [watchSnap] = await tx`UPDATE public.competitor_profiles SET last_synced_at = NOW() - INTERVAL '3 days' WHERE id = ${cWatch.id} RETURNING last_synced_at;`;
    await pruneDeadZeroOneCreators(tx);
    const [afterCheck] = await tx`
      SELECT
        EXISTS (SELECT 1 FROM public.competitor_profiles WHERE id = ${cDead.id}) AS dead_exists,
        EXISTS (SELECT 1 FROM public.universal_master_pins WHERE pin_id = ${umpPin}) AS ump_exists,
        (SELECT profile_status FROM public.competitor_profiles WHERE id = ${cPerm.id}) AS perm_status,
        (SELECT dead_strike_count::int FROM public.competitor_profiles WHERE id = ${cPerm.id}) AS perm_strikes,
        (SELECT dead_strike_count::int FROM public.competitor_profiles WHERE id = ${cWatch.id}) AS watch_strikes,
        (SELECT last_synced_at FROM public.competitor_profiles WHERE id = ${cWatch.id}) AS watch_synced_at,
        (SELECT payload->>'classification' FROM public.trends_cache WHERE cache_kind = 'creator_non_business' AND country = 'GL' AND filter_key = ${deadUser} AND expires_at > NOW() + INTERVAL '25 days') AS cache_class;
    `;
    assert.deepEqual(
      [afterCheck.dead_exists, afterCheck.ump_exists, afterCheck.perm_status, afterCheck.perm_strikes, afterCheck.watch_strikes, afterCheck.cache_class],
      [false, true, 'personal', 2, 3, 'dead_shell']
    );
    assert.equal(new Date(afterCheck.watch_synced_at).getTime(), new Date(watchSnap.last_synced_at).getTime(), 'Unscoped sweep must NEVER mutate watchlisted last_synced_at');

    await upsertSyncedCompetitorProfileSql(tx, {
      cleanUsername: syncUser, displayName: 'Sync Recovery', avatarUrl: null, decodedBio: null, decodedWebsite: null,
      monthlyReach: 50000, deltaReach24h: 0, deltaReach3d: null, reachDelta7d: 0, profileViews: 80000, deltaViews24h: 0, deltaViews3d: null, viewsDelta7d: 0,
      totalPins: 20, deltaPins24h: 0, pinsDelta7d: 0, totalBoards: 4, deltaBoards24h: 0, boardsDelta7d: 0,
      followers: 500, following: 10, lastPinAt: null, metaUpdate: {}, forceRefresh: false
    });
    const flushed = await flushCreatorProfilesChunk(tx, [{
      competitor_id: Number(cFlush.id), display_name: 'Flush Recovery', avatar_url: '', bio: '', website_url: '',
      monthly_reach: 50000, delta_reach_24h: 0, delta_reach_3d: null, reach_delta_7d: 0, profile_views: 80000, delta_views_24h: 0, delta_views_3d: null, views_delta_7d: 0,
      total_pins: 20, delta_pins_24h: 0, pins_delta_7d: 0, total_boards: 4, delta_boards_24h: 0, boards_delta_7d: 0,
      follower_count: 500, following_count: 10, profile_status: 'active', last_pin_at: null, meta_update: {}
    }]);
    assert.deepEqual(flushed.map((r) => Number(r.id)), [Number(cFlush.id)]);
    const resetRows = await tx`SELECT dead_strike_count, dead_strike_last_date FROM public.competitor_profiles WHERE id IN (${cSync.id}, ${cFlush.id}) ORDER BY id ASC;`;
    assert.deepEqual(resetRows.map((r) => [Number(r.dead_strike_count), r.dead_strike_last_date]), [[0, null], [0, null]]);
  });
}

async function proveMig018DeletePin17TableIsolationE2e(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const [wsCaller, wsSibling] = [await createIsoWs(tx, `del-c-${sfx}`), await createIsoWs(tx, `del-s-${sfx}`)];
    const [fCaller] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsCaller}, 'Caller Folder', 'default') RETURNING id;`;
    const [fSibling] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsSibling}, 'Sibling Folder', 'default') RETURNING id;`;
    const [kwShared] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig018 del sh ${sfx}`}, ${`mig018-del-sh-${sfx}`}) RETURNING id;`;
    const [kwSibWk] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig018 del wk ${sfx}`}, ${`mig018-del-wk-${sfx}`}) RETURNING id;`;
    const [kwSibKpph] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig018 del kpph ${sfx}`}, ${`mig018-del-kpph-${sfx}`}) RETURNING id;`;
    const [kwCallerOnly] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig018 del co ${sfx}`}, ${`mig018-del-co-${sfx}`}) RETURNING id;`;
    const [nrSib] = await tx`INSERT INTO public.newborn_runs (workspace_id, run_type, status, shards_total, shards_completed) VALUES (${wsSibling}, 'discovery', 'completed', 1, 1) RETURNING id;`;

    const base = `99182${String(Date.now()).slice(-7)}`;
    const [pKsdh, pKe, pWk, pKpph, pNrc, pKspp, pSole] = Array.from({ length: 7 }, (_, i) => `${base}${String(i).padStart(3, '0')}`);
    const blockerPins = [pKsdh, pKe, pWk, pKpph, pNrc, pKspp];

    await tx`INSERT INTO public.universal_master_pins (pin_id, title, save_count, is_hydrated, pin_status) SELECT p, 'Del Pin ' || p, 100, TRUE, 'live' FROM UNNEST(${[...blockerPins, pSole]}::text[]) AS p;`;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) SELECT ${fCaller.id}, ${wsCaller}, p, 'search', TRUE FROM UNNEST(${[...blockerPins, pSole]}::text[]) AS p;`;
    await tx`INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank) VALUES (${wsSibling}, ${kwShared.id}, CURRENT_DATE, ${pKsdh}, ${pKsdh}, 1);`;
    await tx`INSERT INTO public.keyword_expansions (workspace_id, seed_pin_id, seed_term, expanded_term, source_type, country, interest_slug) VALUES (${wsSibling}, ${pKe}, 'seed-s', 'exp-s', 'pin_graph_capsule', 'US', 'exp-s');`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, top_pin_id) VALUES (${wsSibling}, ${kwSibWk.id}, TRUE, ${pWk}), (${wsSibling}, ${kwSibKpph.id}, TRUE, NULL);`;
    await tx`INSERT INTO public.keyword_popular_pins_history (keyword_id, country, recorded_date, slot_rank, image_signature, image_url, resolved_pin_id) VALUES (${kwSibKpph.id}, 'US', CURRENT_DATE, 1, '18181818181818181818181818181818', 'https://i.pinimg.com/736x/18/18/18/p.jpg', ${pKpph});`;
    await tx`INSERT INTO public.newborn_run_candidates (run_id, workspace_id, pin_id) VALUES (${nrSib.id}, ${wsSibling}, ${pNrc});`;
    await tx`INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, pin_id) VALUES (${wsSibling}, ${kwShared.id}, 'ad_mig018_sib', ${pKspp});`;

    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, top_pin_id, top_pin_title, top_pin_image) VALUES (${wsCaller}, ${kwShared.id}, TRUE, ${pKsdh}, 'Stale Top Title', 'https://i.pinimg.com/736x/11/22/33/t.jpg'), (${wsCaller}, ${kwCallerOnly.id}, TRUE, NULL, NULL, NULL);`;
    await tx`INSERT INTO public.keyword_expansions (workspace_id, seed_pin_id, seed_term, expanded_term, source_type, country, interest_slug) VALUES (${wsCaller}, ${pKsdh}, 'seed-c', 'exp-c', 'pin_graph_capsule', 'US', 'exp-c');`;
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wsCaller}, ${fCaller.id}, ${pKsdh});`;
    await tx`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wsCaller}, ${kwShared.id}, ${pKsdh});`;

    for (const pin of blockerPins) assert.equal((await deletePinAtomicallyInWorkspace(tx, pin, wsCaller)).isSoleOwner, false, `Sibling pin ${pin} must block sole-owner purge`);
    const [isoCheck] = await tx`
      SELECT
        (SELECT COUNT(*)::int FROM public.universal_master_pins WHERE pin_id = ANY(${blockerPins}::text[])) AS surviving_ump,
        (SELECT COUNT(*)::int FROM public.campaign_tracked_pins WHERE workspace_id = ${wsCaller} AND pin_id = ANY(${blockerPins}::text[])) AS caller_ctp,
        (SELECT top_pin_id FROM public.workspace_keywords WHERE workspace_id = ${wsCaller} AND keyword_id = ${kwShared.id}) AS caller_top_pin,
        (SELECT top_pin_title FROM public.workspace_keywords WHERE workspace_id = ${wsCaller} AND keyword_id = ${kwShared.id}) AS caller_top_title,
        (SELECT top_pin_image FROM public.workspace_keywords WHERE workspace_id = ${wsCaller} AND keyword_id = ${kwShared.id}) AS caller_top_image,
        (SELECT seed_pin_id FROM public.keyword_expansions WHERE workspace_id = ${wsCaller} AND seed_term = 'seed-c' AND expanded_term = 'exp-c') AS caller_seed_pin,
        (SELECT COUNT(*)::int FROM public.campaign_dismissed_pins WHERE workspace_id = ${wsCaller} AND folder_id = ${fCaller.id} AND pin_id = ${pKsdh}) AS caller_cdp,
        (SELECT COUNT(*)::int FROM public.keyword_ignored_pins WHERE workspace_id = ${wsCaller} AND keyword_id = ${kwShared.id} AND pin_id = ${pKsdh}) AS caller_kip;
    `;
    assert.deepEqual([isoCheck.surviving_ump, isoCheck.caller_ctp, isoCheck.caller_top_pin, isoCheck.caller_top_title, isoCheck.caller_top_image, isoCheck.caller_seed_pin, isoCheck.caller_cdp, isoCheck.caller_kip], [6, 0, null, null, null, null, 1, 1]);

    // Mutual cdp/kip tombstones do NOT block sole-owner UMP purge and survive intact; kpph.resolved_pin_id cleared
    await tx`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated) VALUES (${pSole}, CURRENT_DATE, 100, 10, TRUE);`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wsCaller}, ${kwCallerOnly.id}, ${pSole}, 1, FALSE);`;
    await tx`INSERT INTO public.cluster_seeds (pin_id) VALUES (${pSole});`;
    await tx`INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title) VALUES (${pSole}, ${`${base}099`}, 'Sole Edge');`;
    await tx`INSERT INTO public.keyword_popular_pins_history (keyword_id, country, recorded_date, slot_rank, image_signature, image_url, resolved_pin_id) VALUES (${kwCallerOnly.id}, 'US', CURRENT_DATE, 1, '19191919191919191919191919191919', 'https://i.pinimg.com/736x/19/19/19/p.jpg', ${pSole});`;
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wsCaller}, ${fCaller.id}, ${pSole}), (${wsSibling}, ${fSibling.id}, ${pSole});`;
    await tx`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wsCaller}, ${kwShared.id}, ${pSole}), (${wsSibling}, ${kwShared.id}, ${pSole});`;

    assert.equal((await deletePinAtomicallyInWorkspace(tx, pSole, wsCaller)).isSoleOwner, true, 'Mutual cdp/kip tombstones must NOT block sole-owner UMP purge');
    const [soleAfter] = await tx`
      SELECT
        (SELECT COUNT(*)::int FROM public.universal_master_pins WHERE pin_id = ${pSole}) AS ump,
        (SELECT COUNT(*)::int FROM public.pins_daily_metrics WHERE pin_id = ${pSole}) AS pdm,
        (SELECT COUNT(*)::int FROM public.keyword_serp_positions WHERE pin_id = ${pSole}) AS ksp,
        (SELECT COUNT(*)::int FROM public.candidate_graph_nodes WHERE seed_pin_id = ${pSole} OR candidate_pin_id = ${pSole}) AS cgn,
        (SELECT COUNT(*)::int FROM public.cluster_seeds WHERE pin_id = ${pSole}) AS cs,
        (SELECT resolved_pin_id FROM public.keyword_popular_pins_history WHERE keyword_id = ${kwCallerOnly.id} AND slot_rank = 1) AS kpph_res,
        (SELECT COUNT(*)::int FROM public.campaign_dismissed_pins WHERE pin_id = ${pSole}) AS cdp_both,
        (SELECT COUNT(*)::int FROM public.keyword_ignored_pins WHERE pin_id = ${pSole}) AS kip_both;
    `;
    assert.deepEqual([soleAfter.ump, soleAfter.pdm, soleAfter.ksp, soleAfter.cgn, soleAfter.cs, soleAfter.kpph_res, soleAfter.cdp_both, soleAfter.kip_both], [0, 0, 0, 0, 0, null, 2, 2]);
  });
}

async function proveMig018Strike3ConcurrencyAndModeCBarrier(sql) {
  const sfx = Date.now().toString(36);
  const pinIds = [`99183${String(Date.now()).slice(-7)}01`, `99183${String(Date.now()).slice(-7)}02`];
  const usernames = [`mig018_c_zeta_${sfx}`, `mig018_c_alpha_${sfx}`, `mig018_mc_s1_${sfx}`, `mig018_mc_ok_${sfx}`];
  let wsId = null;
  let kwId = null;
  let [sess1, sess2] = [null, null];
  try {
    wsId = await createIsoWs(sql, `conc-${sfx}`);
    const [f] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wsId}, 'Mig018 Conc Folder', 'default', TRUE) RETURNING id;`;
    const [kw] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig018 conc ${sfx}`}, ${`mig018-conc-${sfx}`}) RETURNING id;`;
    kwId = Number(kw.id);
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsId}, ${kwId}, TRUE);`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f.id}, ${wsId}, ${kwId}, TRUE);`;
    const [cpZeta] = await sql`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at, dead_strike_count, dead_strike_last_date) VALUES (${usernames[0]}, 'Zeta', 0, 0, NOW(), 2, (NOW() AT TIME ZONE 'UTC')::date - 1) RETURNING id, username;`;
    const [cpAlpha] = await sql`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at, dead_strike_count, dead_strike_last_date) VALUES (${usernames[1]}, 'Alpha', 0, 0, NOW(), 2, (NOW() AT TIME ZONE 'UTC')::date - 1) RETURNING id, username;`;
    assert.ok(Number(cpZeta.id) < Number(cpAlpha.id), 'Inverted (id, username) pair required for 40P01 regression proof');
    await sql`INSERT INTO public.universal_master_pins (pin_id, creator_username, title, save_count, is_hydrated, pin_status) VALUES (${pinIds[0]}, ${cpZeta.username}, 'Z Pin', 100, TRUE, 'live'), (${pinIds[1]}, ${cpAlpha.username}, 'A Pin', 100, TRUE, 'live');`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wsId}, ${kwId}, ${pinIds[0]}, 1, FALSE), (${wsId}, ${kwId}, ${pinIds[1]}, 2, FALSE);`;

    [sess1, sess2] = await Promise.all([sql.reserve(), sql.reserve()]);
    const allowFk23503Only = (err) => { if (String(err?.code || '') === '23503') return { fkGone: true }; throw err; };
    const [pruneRes] = await Promise.all([
      pruneDeadZeroOneCreators(sess1, { competitorIds: [Number(cpZeta.id), Number(cpAlpha.id)], includeUnsynced: true, confirmedDead: true }),
      syncCompetitorBoardsMetadata(sess2, { competitorId: Number(cpZeta.id), username: cpZeta.username, isBaseline: false, fetchBoardsResourceFn: async () => ({ ok: true, boards: [{ board_id: `b_${sfx}`, name: 'B', url: '/z/b/', pin_count: 1 }] }) }).catch(allowFk23503Only),
      linkSpecificCreatorsToEligibleFoldersSql(sql, [{ competitor_id: Number(cpZeta.id), username: cpZeta.username }, { competitor_id: Number(cpAlpha.id), username: cpAlpha.username }], { workspaceId: wsId, folderId: Number(f.id) }).catch(allowFk23503Only)
    ]);
    assert.deepEqual([...pruneRes.deleted_ids].sort((a, b) => a - b), [Number(cpZeta.id), Number(cpAlpha.id)]);

    // Mode C sibling barrier on real PG16: Worker 0 records Strike-1 + non_active barrier; Worker 1 resolves with 0 sleeps and skips cpS1 boards
    const [cpS1] = await sql`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at, dead_strike_count, dead_strike_last_date) VALUES (${usernames[2]}, 'S1', 0, 0, NOW(), 1, (NOW() AT TIME ZONE 'UTC')::date) RETURNING id, username;`;
    const [cpOk] = await sql`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at, boards_last_synced_at) VALUES (${usernames[3]}, 'Ok', 50000, 90000, NOW(), NOW()) RETURNING id, username;`;
    await sql`INSERT INTO public.competitor_boards (competitor_id, board_id, name, url, pin_count) VALUES (${cpS1.id}, ${`bs1_${sfx}`}, 'DeadB', '/s1/b/', 5), (${cpOk.id}, ${`bok0_${sfx}`}, 'OkB0', '/ok/b0/', 10), (${cpOk.id}, ${`bok1_${sfx}`}, 'OkB1', '/ok/b1/', 8);`;
    const allBatch = [{ id: Number(cpS1.id), username: cpS1.username }, { id: Number(cpOk.id), username: cpOk.username }];
    const [crawledCids, runEnv] = [[], { CRAWL_RUN_ID: `pg16_mc_${sfx}` }];
    let barrierSleeps = 0;
    await runMultiAccountBatchWorker(sql, [allBatch[0]], { crawlMode: 'sharded_boards', workerIndex: 0, workerTotal: 4, allBatchAccounts: allBatch }, { env: runEnv, syncCompetitorProfileFn: async () => ({ strike_recorded: true, pruned: false, deleted: false, username: cpS1.username }), syncCompetitorBoardPinsFn: async (_s, cid) => { crawledCids.push(cid); return { ok: true }; } });
    await runMultiAccountBatchWorker(sql, [allBatch[1]], { crawlMode: 'sharded_boards', workerIndex: 1, workerTotal: 4, allBatchAccounts: allBatch, boardsBarrierTimeoutMs: 5000 }, { env: runEnv, sleepFn: async () => { barrierSleeps++; }, syncCompetitorProfileFn: async () => ({ ok: true }), syncCompetitorBoardsFn: async () => ({ ok: true }), syncCompetitorPinsFn: async () => ({ ok: true }), syncCompetitorBoardPinsFn: async (_s, cid) => { crawledCids.push(cid); return { ok: true }; }, stampWatchlistCreatorSweepFn: async () => [] });
    assert.deepEqual([barrierSleeps, crawledCids.includes(Number(cpS1.id)), crawledCids.includes(Number(cpOk.id))], [0, false, true]);
  } finally {
    if (sess1) sess1.release();
    if (sess2) sess2.release();
    if (wsId) await sql`DELETE FROM public.workspaces WHERE id = ${wsId};`.catch(() => {});
    if (kwId) await sql`DELETE FROM public.tracked_keywords WHERE id = ${kwId};`.catch(() => {});
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${pinIds}::text[]);`.catch(() => {});
    await sql`DELETE FROM public.competitor_profiles WHERE username = ANY(${usernames}::text[]);`.catch(() => {});
    await sql`DELETE FROM public.trends_cache WHERE filter_key = ANY(${usernames}::text[]);`.catch(() => {});
  }
}

export async function runMig018Pr14StorageStrikesAndAutolinkPg16Tests(sql) {
  await proveMig018CatalogAndForceReplay(sql);
  await proveMig018ConstraintsHotAndReloptions(sql);
  await proveMig018HotIndexesAndAutolinkExplain(sql);
  await proveMig018DeadStrikesAndRecoveryE2e(sql);
  await proveMig018DeletePin17TableIsolationE2e(sql);
  await proveMig018Strike3ConcurrencyAndModeCBarrier(sql);
}
