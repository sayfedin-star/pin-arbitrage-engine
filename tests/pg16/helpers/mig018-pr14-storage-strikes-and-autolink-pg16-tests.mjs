/**
 * tests/pg16/helpers/mig018-pr14-storage-strikes-and-autolink-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-14 Migration 018 (`<= 450 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  (1) Catalog & `--force` replay locks: `45` base tables, `0` matviews/views, `4` funcs, `4` triggers,
 *      `18` migrations (`001..018`), `competitor_seed_pins` & `watchlist_pins_auto_related_enabled` dropped,
 *      5-key `pin_graph_rules` default, and `--force` Pass 2+ preservation of post-018 `1500`/`30` settings.
 *  (2) `chk_cp_dead_strike_count` `23514` savepoints (`-1`, `4`), zero-index strike HOT update proof via
 *      `pg_stat_xact_user_tables`, 7-table heap-only `0.02/0.01` `reloptions` preserving `fillfactor`
 *      (`80`/`85`) & exact 5-table TOAST `reloptions`.
 *  (3) Warmed EXPLAIN locks (`>= 250` rows, `VACUUM ANALYZE`): `idx_pdm_pin_date_desc_cov` (`Index Only Scan`),
 *      `idx_ksp_ws_active_pin` (`Index Only Scan` / `Index Scan`), and `0` `SubPlan`s on
 *      `linkEligibleCampaignCreatorsToFoldersSql(rec, { workspaceId, folderId, dryRun: true })`.
 *  (4) End-to-end PG16 proofs for 3-strike UTC-day creator pruning (`pruneDeadZeroOneCreators`), 30d
 *      `trends_cache` `dead_shell`, UMP preservation, cross-WS watchlist immunity, intra-15m positive-sync
 *      strike reset (`upsertSyncedCompetitorProfileSql` & `flushCreatorProfilesChunk`), and 17-table
 *      cross-workspace `deletePinAtomicallyInWorkspace` isolation + sole-owner cascade purge.
 */

import assert from 'node:assert/strict';

import { jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { linkEligibleCampaignCreatorsToFoldersSql } from '../../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { pruneDeadZeroOneCreators } from '../../../src/modules/creators/competitors-seeds-repo.mjs';
import { upsertSyncedCompetitorProfileSql } from '../../../src/modules/creators/competitors-profile-upsert-sql.mjs';
import { flushCreatorProfilesChunk } from '../../../scripts/lib/creator-velocity-profile-flush.mjs';
import { deletePinAtomicallyInWorkspace } from '../../../src/routes/pins-helpers.mjs';
import {
  EXPECTED_V6_BASE_TABLE_COUNT, measurePg16CpuScale, runWarmedExplain,
  assertExplainPerfLock, createExplainRecorder, runWarmedCapturedExplain
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_mig018_rollback__');

const EXPECTED_7_HEAP_AV_TABLES = Object.freeze([
  ['domain_facts', 'fillfactor=80'],
  ['keyword_expansions', 'fillfactor=80'],
  ['keyword_serp_guest_unresolved', 'fillfactor=80'],
  ['keyword_serp_promoted_pins', 'fillfactor=80'],
  ['newborn_run_work_items', 'fillfactor=85'],
  ['trends_cache', 'fillfactor=80'],
  ['workspace_keywords', 'fillfactor=80']
]);

const EXPECTED_5_TOAST_TABLES = Object.freeze([
  'newborn_runs', 'phase1b_work_batches', 'trends_cache', 'universal_master_pins', 'workspace_newborn_pins'
]);

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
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

    const force1 = await runMigrations({ sqlClient: sql, force: true });
    const force2 = await runMigrations({ sqlClient: sql, force: true });
    const noop = await runMigrations({ sqlClient: sql });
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
        to_regclass('public.idx_pdm_pin_date_desc_cov') AS idx_pdm_cov,
        to_regclass('public.idx_ksp_ws_active_pin') AS idx_ksp_active,
        (SELECT COUNT(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'workspace_settings' AND column_name = 'watchlist_pins_auto_related_enabled') AS retired_wl_col;
    `;
    assert.deepEqual(
      [inv.tables, inv.matviews, inv.user_views, inv.funcs, inv.triggers, inv.migrations, inv.retired_csp, inv.retired_wl_col],
      [EXPECTED_V6_BASE_TABLE_COUNT, 0, 0, 4, 4, totalMigs, null, 0]
    );
    assert.ok(inv.idx_pdm_cov && inv.idx_ksp_active, 'Migration 018 hot indexes must exist');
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
      SELECT ic.relname AS index_name, a.attname AS column_name
      FROM pg_index ix JOIN pg_class c ON c.oid = ix.indrelid JOIN pg_class ic ON ic.oid = ix.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(ix.indkey)
      WHERE n.nspname = 'public' AND c.relname = 'competitor_profiles' AND a.attname IN ('dead_strike_count', 'dead_strike_last_date');
    `;
    assert.deepEqual([...strikeIndexes], [], 'dead_strike_count & dead_strike_last_date must have 0 indexes');

    const readXact = async () => (await tx`SELECT COALESCE(n_tup_upd, 0)::bigint AS upd, COALESCE(n_tup_hot_upd, 0)::bigint AS hot FROM pg_stat_xact_user_tables WHERE schemaname = 'public' AND relname = 'competitor_profiles';`)[0];
    const stBefore = await readXact();
    await tx`UPDATE public.competitor_profiles SET dead_strike_count = 1, dead_strike_last_date = (NOW() AT TIME ZONE 'UTC')::date WHERE id = ${cp.id};`;
    await tx`UPDATE public.competitor_profiles SET dead_strike_count = 2, dead_strike_last_date = ((NOW() AT TIME ZONE 'UTC')::date + 1) WHERE id = ${cp.id};`;
    await tx`UPDATE public.competitor_profiles SET dead_strike_count = 3 WHERE id = ${cp.id};`;
    const stAfter = await readXact();
    assert.ok(Number(stAfter.upd) - Number(stBefore.upd) >= 3 && Number(stAfter.hot) - Number(stBefore.hot) >= 3, 'Strike updates on fillfactor=80 competitor_profiles must be HOT updates');
  });

  const heapRows = await sql`
    SELECT c.relname, c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY(${EXPECTED_7_HEAP_AV_TABLES.map(([t]) => t)}::text[]) ORDER BY c.relname ASC;
  `;
  const heapMap = new Map(heapRows.map((r) => [r.relname, r.reloptions || []]));
  assert.equal(heapRows.length, 7, 'Expected all 7 autovacuum-tuned tables');
  for (const [tbl, expectedFf] of EXPECTED_7_HEAP_AV_TABLES) {
    const opts = heapMap.get(tbl) || [];
    for (const req of ['autovacuum_vacuum_scale_factor=0.02', 'autovacuum_analyze_scale_factor=0.01', expectedFf]) {
      assert.ok(opts.includes(req), `${tbl} missing heap reloption ${req}: [${opts.join(', ')}]`);
    }
  }

  const toastRows = await sql`
    SELECT m.relname FROM pg_class m JOIN pg_namespace n ON n.oid = m.relnamespace JOIN pg_class t ON t.oid = m.reltoastrelid
    WHERE n.nspname = 'public' AND m.relkind = 'r' AND t.reloptions IS NOT NULL ORDER BY m.relname ASC;
  `;
  assert.deepEqual(toastRows.map((r) => r.relname), [...EXPECTED_5_TOAST_TABLES], 'Migration 018 must preserve strictly the 5 TOAST-configured tables');
}

async function proveMig018HotIndexesAndAutolinkExplain(sql) {
  const sfx = Date.now().toString(36);
  const pinPrefix = `99180${String(Date.now()).slice(-7)}`;
  const pins = Array.from({ length: 21 }, (_, i) => `${pinPrefix}${String(i).padStart(3, '0')}`);
  const creators = Array.from({ length: 20 }, (_, i) => `mig018e_${sfx}_${i}`);
  const wsIds = [];
  const kwIds = [];

  try {
    const [wsTarget, wsOther1, wsOther2] = await Promise.all([
      createIsoWs(sql, `exp-t-${sfx}`), createIsoWs(sql, `exp-o1-${sfx}`), createIsoWs(sql, `exp-o2-${sfx}`)
    ]);
    wsIds.push(wsTarget, wsOther1, wsOther2);
    const [fTarget] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wsTarget}, 'Mig018 Explain Folder', 'default', TRUE) RETURNING id;`;

    for (let k = 0; k < 15; k++) {
      const [kw] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig018 exp kw ${sfx} ${k}`}, ${`mig018-exp-kw-${sfx}-${k}`}) RETURNING id;`;
      kwIds.push(Number(kw.id));
    }
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) SELECT ${wsTarget}, UNNEST(${kwIds}::int[]), TRUE;`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) SELECT ${fTarget.id}, ${wsTarget}, UNNEST(${kwIds}::int[]), TRUE;`;
    await sql`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status, last_synced_at) SELECT u, 'Creator ' || u, 25000, 40000, 'active', NOW() FROM UNNEST(${creators}::text[]) AS u;`;
    await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES ('creator_non_business', 'GL', ${creators[19]}, '{"classification":"dead_shell"}'::jsonb, NOW() + INTERVAL '30 days', NOW())
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();
    `;
    const pinCreators = pins.map((_, i) => creators[i % creators.length]);
    await sql`INSERT INTO public.universal_master_pins (pin_id, creator_username, title, save_count, repin_count, is_hydrated, pin_status) SELECT p, c, 'Mig018 Pin ' || p, 450, 80, TRUE, 'live' FROM UNNEST(${pins}::text[], ${pinCreators}::text[]) AS t(p, c);`;

    // 400 PDM rows across 20 pins x 20 dates; 447 KSP rows across 3 workspaces x 21 pins
    await sql`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated) SELECT p, (CURRENT_DATE - d)::date, (200 + d * 10)::bigint, (20 + d)::bigint, TRUE FROM UNNEST(${pins.slice(0, 20)}::text[]) AS p CROSS JOIN generate_series(0, 19) AS d;`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced) SELECT ${wsTarget}, kw, p, ord::int, ord::int, FALSE FROM UNNEST(${kwIds}::int[]) AS kw CROSS JOIN UNNEST(${pins.slice(1)}::text[]) WITH ORDINALITY AS u(p, ord);`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced) VALUES (${wsTarget}, ${kwIds[0]}, ${pins[0]}, 21, 21, FALSE), (${wsTarget}, ${kwIds[1]}, ${pins[0]}, 21, 21, FALSE);`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, last_known_rank, is_displaced) SELECT ${wsTarget}, kw, ${pins[0]}, NULL, NULL, 25, TRUE FROM UNNEST(${kwIds.slice(2, 7)}::int[]) AS kw;`;
    for (const sibWs of [wsOther1, wsOther2]) {
      await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced) SELECT ${sibWs}, kw, ${pins[0]}, 1, 1, FALSE FROM UNNEST(${kwIds.slice(0, 10)}::int[]) AS kw;`;
      await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced) SELECT ${sibWs}, kw, p, (ord + 1)::int, (ord + 1)::int, FALSE FROM UNNEST(${kwIds.slice(0, 6)}::int[]) AS kw CROSS JOIN UNNEST(${pins.slice(1, 11)}::text[]) WITH ORDINALITY AS u(p, ord);`;
    }

    await sql`VACUUM ANALYZE public.pins_daily_metrics, public.keyword_serp_positions, public.universal_master_pins, public.keyword_folder_items, public.competitor_profiles, public.trends_cache;`;
    const { cpuScale } = await measurePg16CpuScale(sql);

    const pdmExp = await runWarmedExplain((opts) => sql.unsafe(
      `EXPLAIN (${opts}) SELECT pin_id, recorded_date, save_count, repin_count, is_hydrated FROM public.pins_daily_metrics WHERE pin_id = $1 ORDER BY recorded_date DESC LIMIT 5;`,
      [pins[0]]
    ));
    assertExplainPerfLock(pdmExp, {
      label: 'Mig018 idx_pdm_pin_date_desc_cov Index Only Scan',
      cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0,
      requiredIndex: ['idx_pdm_pin_date_desc_cov'], requiredNodeTypes: ['Index Only Scan'], forbidSeqScanTables: ['pins_daily_metrics']
    });

    const kspExp = await runWarmedExplain((opts) => sql.unsafe(
      `EXPLAIN (${opts}) SELECT keyword_id, rank_position, guest_rank_position FROM public.keyword_serp_positions WHERE workspace_id = $1 AND pin_id = $2 AND is_displaced = FALSE;`,
      [wsTarget, pins[0]]
    ));
    const kspAn = assertExplainPerfLock(kspExp, {
      label: 'Mig018 idx_ksp_ws_active_pin',
      cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0,
      requiredIndex: ['idx_ksp_ws_active_pin'], forbidSeqScanTables: ['keyword_serp_positions']
    });
    assert.ok(kspAn.nodeTypes.includes('Index Only Scan') || kspAn.nodeTypes.includes('Index Scan'), `idx_ksp_ws_active_pin saw [${kspAn.nodeTypes.join(', ')}]`);

    const captured = [];
    const dryRes = await linkEligibleCampaignCreatorsToFoldersSql(createExplainRecorder(sql, captured), { workspaceId: wsTarget, folderId: Number(fTarget.id), dryRun: true });
    assert.deepEqual([dryRes.dry_run, dryRes.candidates, captured.length], [true, 19, 1]);
    const autoExp = await runWarmedCapturedExplain(sql, captured[0], { warmup: 1, samples: 5 });
    assertExplainPerfLock(autoExp, { label: 'Mig018 autolink dryRun 0 SubPlans', cpuScale, maxBaseMs: 50, maxTempWrittenBlocks: 0, forbidSubPlans: true });
  } finally {
    if (wsIds.length > 0) await sql`DELETE FROM public.workspaces WHERE id = ANY(${wsIds}::int[]);`.catch(() => {});
    if (kwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${kwIds}::int[]);`.catch(() => {});
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${pins}::text[]);`.catch(() => {});
    await sql`DELETE FROM public.competitor_profiles WHERE username = ANY(${creators}::text[]);`.catch(() => {});
    await sql`DELETE FROM public.trends_cache WHERE cache_kind = 'creator_non_business' AND country = 'GL' AND filter_key = ${creators[19]};`.catch(() => {});
  }
}

async function proveMig018DeadStrikesAndRecoveryE2e(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wsA = await createIsoWs(tx, `str-a-${sfx}`);
    const wsB = await createIsoWs(tx, `str-b-${sfx}`);
    const [fA] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsA}, 'Mig018 Strike Folder', 'default') RETURNING id;`;
    const [deadUser, watchUser, syncUser, flushUser] = [`mig018_dead_${sfx}`, `mig018_watch_${sfx}`, `mig018_rsync_${sfx}`, `mig018_rflush_${sfx}`];
    const umpPin = `99181${String(Date.now()).slice(-7)}001`;

    await tx`INSERT INTO public.universal_master_pins (pin_id, creator_username, title, save_count, is_hydrated, pin_status) VALUES (${umpPin}, ${deadUser}, 'Preserved UMP Pin', 300, TRUE, 'live');`;
    const [cDead] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at) VALUES (${deadUser}, 'Dead Shell', 0, 0, NOW()) RETURNING id;`;
    const [cWatch] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at) VALUES (${watchUser}, 'Watchlisted Shell', 1, 1, NOW()) RETURNING id;`;
    const [cSync] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, total_pins, total_boards, follower_count, following_count, last_synced_at, dead_strike_count, dead_strike_last_date) VALUES (${syncUser}, 'Sync Recovery', 50000, 80000, 20, 4, 500, 10, NOW(), 2, (NOW() AT TIME ZONE 'UTC')::date) RETURNING id;`;
    const [cFlush] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, total_pins, total_boards, follower_count, following_count, last_synced_at, dead_strike_count, dead_strike_last_date) VALUES (${flushUser}, 'Flush Recovery', 50000, 80000, 20, 4, 500, 10, NOW(), 2, (NOW() AT TIME ZONE 'UTC')::date) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id) VALUES (${fA.id}, ${wsA}, ${cDead.id}), (${fA.id}, ${wsA}, ${cWatch.id});`;
    await tx`INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id) VALUES (${wsA}, ${cDead.id}, ${umpPin});`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsB}, 'creator', ${watchUser});`;

    // Day 1 Strike 1 + same-UTC-day dedup -> Day 2 Strike 2 -> Day 3 Strike 3 purge + 30d cache + UMP preserve + cross-WS immunity
    const r1 = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead.id, cWatch.id], workspaceId: wsA });
    const r1Dup = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead.id, cWatch.id], workspaceId: wsA });
    assert.deepEqual([r1.deleted_count, r1Dup.deleted_count, r1.strike_recorded_ids, r1.protected_ids], [0, 0, [Number(cDead.id)], [Number(cWatch.id)]]);
    const d1Rows = await tx`SELECT dead_strike_count FROM public.competitor_profiles WHERE id IN (${cDead.id}, ${cWatch.id}) ORDER BY id ASC;`;
    assert.deepEqual(d1Rows.map((r) => Number(r.dead_strike_count)), [1, 1], 'Same-UTC-day duplicate probe must stay at Strike 1');

    await tx`UPDATE public.competitor_profiles SET dead_strike_last_date = ((NOW() AT TIME ZONE 'UTC')::date - 1) WHERE id IN (${cDead.id}, ${cWatch.id});`;
    const r2 = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead.id, cWatch.id], workspaceId: wsA });
    assert.deepEqual([r2.deleted_count, r2.strike_recorded_ids, r2.protected_ids], [0, [Number(cDead.id)], [Number(cWatch.id)]]);
    const [tcBefore] = await tx`SELECT COUNT(*)::int AS cnt FROM public.trends_cache WHERE cache_kind = 'creator_non_business' AND country = 'GL' AND filter_key = ${deadUser};`;
    assert.equal(tcBefore.cnt, 0, 'Strikes 1 & 2 must write 0 trends_cache dead_shell entries');

    await tx`UPDATE public.competitor_profiles SET dead_strike_last_date = ((NOW() AT TIME ZONE 'UTC')::date - 1) WHERE id IN (${cDead.id}, ${cWatch.id});`;
    const r3 = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead.id, cWatch.id], workspaceId: wsA });
    assert.deepEqual([r3.deleted_ids, r3.protected_ids], [[Number(cDead.id)], [Number(cWatch.id)]]);
    const [afterPurge] = await tx`
      SELECT
        EXISTS (SELECT 1 FROM public.competitor_profiles WHERE id = ${cDead.id}) AS dead_exists,
        EXISTS (SELECT 1 FROM public.universal_master_pins WHERE pin_id = ${umpPin}) AS ump_exists,
        (SELECT dead_strike_count::int FROM public.competitor_profiles WHERE id = ${cWatch.id}) AS watch_strikes,
        (SELECT metadata->>'dead_shell_reason' FROM public.competitor_profiles WHERE id = ${cWatch.id}) AS watch_reason,
        (SELECT payload->>'classification' FROM public.trends_cache WHERE cache_kind = 'creator_non_business' AND country = 'GL' AND filter_key = ${deadUser} AND expires_at > NOW() + INTERVAL '25 days') AS cache_class;
    `;
    assert.deepEqual([afterPurge.dead_exists, afterPurge.ump_exists, afterPurge.watch_strikes, afterPurge.watch_reason, afterPurge.cache_class], [false, true, 3, 'inactive', 'dead_shell']);

    // Intra-15m positive-sync strike reset via upsertSyncedCompetitorProfileSql & flushCreatorProfilesChunk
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
    const wsCaller = await createIsoWs(tx, `del-c-${sfx}`);
    const wsSibling = await createIsoWs(tx, `del-s-${sfx}`);
    const [fCaller] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsCaller}, 'Caller Folder', 'default') RETURNING id;`;
    const [fSibling] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsSibling}, 'Sibling Folder', 'default') RETURNING id;`;
    const [kwShared] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig018 del sh ${sfx}`}, ${`mig018-del-sh-${sfx}`}) RETURNING id;`;
    const [kwSibWk] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig018 del wk ${sfx}`}, ${`mig018-del-wk-${sfx}`}) RETURNING id;`;
    const [kwSibKpph] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig018 del kpph ${sfx}`}, ${`mig018-del-kpph-${sfx}`}) RETURNING id;`;
    const [nrSib] = await tx`INSERT INTO public.newborn_runs (workspace_id, run_type, status, shards_total, shards_completed) VALUES (${wsSibling}, 'discovery', 'completed', 1, 1) RETURNING id;`;

    const base = `99182${String(Date.now()).slice(-7)}`;
    const [pKsdh, pKe, pWk, pCdp, pKip, pKpph, pNrc, pKspp, pSole] = Array.from({ length: 9 }, (_, i) => `${base}${String(i).padStart(3, '0')}`);
    const blockerPins = [pKsdh, pKe, pWk, pCdp, pKip, pKpph, pNrc, pKspp];

    await tx`INSERT INTO public.universal_master_pins (pin_id, title, save_count, is_hydrated, pin_status) SELECT p, 'Del Pin ' || p, 100, TRUE, 'live' FROM UNNEST(${[...blockerPins, pSole]}::text[]) AS p;`;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) SELECT ${fCaller.id}, ${wsCaller}, p, 'search', TRUE FROM UNNEST(${[...blockerPins, pSole]}::text[]) AS p;`;

    await tx`INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank) VALUES (${wsSibling}, ${kwShared.id}, CURRENT_DATE, ${pKsdh}, ${pKsdh}, 1);`;
    await tx`INSERT INTO public.keyword_expansions (workspace_id, seed_pin_id, seed_term, expanded_term, source_type, country, interest_slug) VALUES (${wsSibling}, ${pKe}, 'seed-s', 'exp-s', 'pin_graph_capsule', 'US', 'exp-s');`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, top_pin_id) VALUES (${wsSibling}, ${kwSibWk.id}, TRUE, ${pWk}), (${wsSibling}, ${kwSibKpph.id}, TRUE, NULL);`;
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wsSibling}, ${fSibling.id}, ${pCdp});`;
    await tx`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wsSibling}, ${kwShared.id}, ${pKip});`;
    await tx`INSERT INTO public.keyword_popular_pins_history (keyword_id, country, recorded_date, slot_rank, image_signature, image_url, resolved_pin_id) VALUES (${kwSibKpph.id}, 'US', CURRENT_DATE, 1, '18181818181818181818181818181818', 'https://i.pinimg.com/736x/18/18/18/p.jpg', ${pKpph});`;
    await tx`INSERT INTO public.newborn_run_candidates (run_id, workspace_id, pin_id) VALUES (${nrSib.id}, ${wsSibling}, ${pNrc});`;
    await tx`INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, pin_id) VALUES (${wsSibling}, ${kwShared.id}, 'ad_mig018_sib', ${pKspp});`;

    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, top_pin_id) VALUES (${wsCaller}, ${kwShared.id}, TRUE, ${pKsdh});`;
    await tx`INSERT INTO public.keyword_expansions (workspace_id, seed_pin_id, seed_term, expanded_term, source_type, country, interest_slug) VALUES (${wsCaller}, ${pKsdh}, 'seed-c', 'exp-c', 'pin_graph_capsule', 'US', 'exp-c');`;
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wsCaller}, ${fCaller.id}, ${pKsdh});`;
    await tx`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wsCaller}, ${kwShared.id}, ${pKsdh});`;

    for (const pin of blockerPins) {
      const res = await deletePinAtomicallyInWorkspace(tx, pin, wsCaller);
      assert.equal(res.isSoleOwner, false, `Sibling-referenced pin ${pin} must block sole-owner global purge`);
    }
    const [isoCheck] = await tx`
      SELECT
        (SELECT COUNT(*)::int FROM public.universal_master_pins WHERE pin_id = ANY(${blockerPins}::text[])) AS surviving_ump,
        (SELECT COUNT(*)::int FROM public.campaign_tracked_pins WHERE workspace_id = ${wsCaller} AND pin_id = ANY(${blockerPins}::text[])) AS caller_ctp,
        (SELECT top_pin_id FROM public.workspace_keywords WHERE workspace_id = ${wsCaller} AND keyword_id = ${kwShared.id}) AS caller_top_pin,
        (SELECT seed_pin_id FROM public.keyword_expansions WHERE workspace_id = ${wsCaller} AND seed_term = 'seed-c' AND expanded_term = 'exp-c') AS caller_seed_pin,
        (SELECT COUNT(*)::int FROM public.campaign_dismissed_pins WHERE workspace_id = ${wsCaller} AND folder_id = ${fCaller.id} AND pin_id = ${pKsdh}) AS caller_cdp,
        (SELECT COUNT(*)::int FROM public.keyword_ignored_pins WHERE workspace_id = ${wsCaller} AND keyword_id = ${kwShared.id} AND pin_id = ${pKsdh}) AS caller_kip;
    `;
    assert.deepEqual([isoCheck.surviving_ump, isoCheck.caller_ctp, isoCheck.caller_top_pin, isoCheck.caller_seed_pin, isoCheck.caller_cdp, isoCheck.caller_kip], [8, 0, null, null, 1, 1]);

    const pSoleCand = `${base}099`;
    await tx`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated) VALUES (${pSole}, CURRENT_DATE, 100, 10, TRUE);`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wsCaller}, ${kwShared.id}, ${pSole}, 1, FALSE);`;
    await tx`INSERT INTO public.cluster_seeds (pin_id) VALUES (${pSole});`;
    await tx`INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title) VALUES (${pSole}, ${pSoleCand}, 'Sole Edge');`;

    const soleRes = await deletePinAtomicallyInWorkspace(tx, pSole, wsCaller);
    assert.equal(soleRes.isSoleOwner, true, 'Sole-owner pin must execute global purge');
    const [soleAfter] = await tx`
      SELECT
        (SELECT COUNT(*)::int FROM public.universal_master_pins WHERE pin_id = ${pSole}) AS ump,
        (SELECT COUNT(*)::int FROM public.pins_daily_metrics WHERE pin_id = ${pSole}) AS pdm,
        (SELECT COUNT(*)::int FROM public.keyword_serp_positions WHERE pin_id = ${pSole}) AS ksp,
        (SELECT COUNT(*)::int FROM public.candidate_graph_nodes WHERE seed_pin_id = ${pSole} OR candidate_pin_id = ${pSole}) AS cgn,
        (SELECT COUNT(*)::int FROM public.cluster_seeds WHERE pin_id = ${pSole}) AS cs;
    `;
    assert.deepEqual([soleAfter.ump, soleAfter.pdm, soleAfter.ksp, soleAfter.cgn, soleAfter.cs], [0, 0, 0, 0, 0]);
  });
}

export async function runMig018Pr14StorageStrikesAndAutolinkPg16Tests(sql) {
  await proveMig018CatalogAndForceReplay(sql);
  await proveMig018ConstraintsHotAndReloptions(sql);
  await proveMig018HotIndexesAndAutolinkExplain(sql);
  await proveMig018DeadStrikesAndRecoveryE2e(sql);
  await proveMig018DeletePin17TableIsolationE2e(sql);
}
