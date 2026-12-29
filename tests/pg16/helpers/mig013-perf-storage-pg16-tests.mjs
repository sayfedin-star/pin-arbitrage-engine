/**
 * tests/pg16/helpers/mig013-perf-storage-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-05 Migration 013 (`<= 490 NL`, 0 `node:fs`):
 *  1. Fresh + double `--force` replay idempotency, sacred counts (45/0/4/4/0 non-ext views/N),
 *     exact 7 index drops, 9 index creates (preserving `idx_cb_board_id`, omitting forbidden indexes
 *     incl. unplanned `idx_kspp_active_retention`).
 *  2. Storage reloptions: `toast.autovacuum_*` strictly on the 4 TOAST-bearing tables, small-table
 *     heap autovacuum (`5/0.05`) on 3 tables, `keyword_serp_positions` (`0.02/0.01`), and
 *     `fillfactor = 95` on `pinterest_interest_taxonomy`.
 *  3. Plain nullable `universal_master_pins.domain_official_username` canonical backfill + `23514`
 *     `chk_ump_domain_official_username_canon` + `pae_sync_clean_domain()` nested `BEFORE INSERT`
 *     path (preserving `metadata->'domain_official_user'`), one-time hydrated `'hydration_attempted_utc'`
 *     strip, `keyword_expansions.interest_slug` 1:1 backfill + `NOT NULL DEFAULT ''` (`23502`),
 *     `chk_fci_tracking_mode` (`23514`), promoted ads backfill, and `pg_stat_statements` guard.
 *  4. Warmed `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` plan health across `fci`, `wctp`, `ksdh`, `ke`,
 *     `ksp_cov` (`INCLUDE (pin_id, first_seen_at)`), `wdc`, and `ww`.
 *  5. Delegates end-to-end app-module outcomes to `mig013-e2e-outcomes-pg16-tests.mjs`.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { slugifyInterestTerm } from '../../../src/domain/interest-slug.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import {
  EXPECTED_V6_BASE_TABLE_COUNT,
  runWarmedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';
import { runMig013E2eOutcomesPg16Tests } from './mig013-e2e-outcomes-pg16-tests.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_mig013_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createIsolatedWs(db, slug, { capturePromotedAds = false } = {}) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`Mig013 ${slug}`}, ${slug}, 'zap', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id, capture_promoted_ads) VALUES (${ws.id}, ${capturePromotedAds});`;
  return Number(ws.id);
}

async function proveMig013DdlBackfillsTriggerAndStorage(sql) {
  const expectedMigs = CANONICAL_V6_MIGRATIONS.length;
  assert.ok(expectedMigs >= 13, 'Expected at least 13 canonical migrations (001..013+)');
  assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '013'), { version: '013', name: 'pg16_storage_toast_and_hot_indexes' });

  const sfx = Date.now().toString(36);
  const wsOff = await createIsolatedWs(sql, `m013-off-${sfx}`, { capturePromotedAds: false });
  const wsOn = await createIsolatedWs(sql, `m013-on-${sfx}`, { capturePromotedAds: true });
  const pinBackfill = `9913001${String(wsOff).padStart(11, '0')}`;
  const pinUnhyd = `9913004${String(wsOff).padStart(11, '0')}`;
  const pinTrigAuto = `9913002${String(wsOff).padStart(11, '0')}`;
  const pinTrigExplicit = `9913003${String(wsOff).padStart(11, '0')}`;
  const pinTrigInvalid = `9913005${String(wsOff).padStart(11, '0')}`;
  let kwId = null;

  try {
    const [kw] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig013 kw ${sfx}`}, ${`mig013-kw-${sfx}`}) RETURNING id;`;
    kwId = Number(kw.id);

    const officialMeta = {
      domain_official_user: { username: '  @Official_Brand_013  ', full_name: 'Official Brand 013', follower_count: 1450, is_verified_merchant: true },
      hydration_attempted_utc: '2026-12-20T00:00:00Z'
    };
    await sql`INSERT INTO public.universal_master_pins (pin_id, title, domain, is_hydrated, save_count, metadata) VALUES (${pinBackfill}, 'Mig013 Backfill Pin', 'brand013.example', TRUE, 321, ${jsonbParam(sql, officialMeta)});`;
    await sql`UPDATE public.universal_master_pins SET domain_official_username = NULL WHERE pin_id = ${pinBackfill};`;
    await sql`INSERT INTO public.universal_master_pins (pin_id, title, domain, is_hydrated, save_count, metadata) VALUES (${pinUnhyd}, 'Mig013 Unhyd Pin', 'brand013.example', FALSE, NULL, ${jsonbParam(sql, { domain_official_user: { username: true }, hydration_attempted_utc: '2026-12-20T00:00:00Z' })});`;

    await sql`ALTER TABLE public.keyword_expansions ALTER COLUMN interest_slug DROP NOT NULL;`;
    const termCases = ['Cozy Linen Living Room', "Mother's Caf\u00e9 D\u00e9cor", 'Mother&#39;s &amp; Father&rsquo;s Day', 'food &amp; drink &trade;', '!!!'];
    for (const term of termCases) {
      await sql`INSERT INTO public.keyword_expansions (workspace_id, seed_term, expanded_term, source_type, country, interest_slug) VALUES (${wsOff}, ${`seed-${sfx}`}, ${term}, 'serp_capsule', 'US', NULL);`;
    }
    await sql`
      INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, is_active_latest)
      VALUES (${wsOff}, ${kwId}, 'm013_ad_ws_off', TRUE), (${wsOn}, ${kwId}, 'm013_ad_ws_on', TRUE);
    `;

    // Double --force replay + idempotent no-op pass
    const [f1, f2, noop] = [
      await runMigrations({ sqlClient: sql, force: true }),
      await runMigrations({ sqlClient: sql, force: true }),
      await runMigrations({ sqlClient: sql })
    ];
    assert.deepEqual([f1.applied, f2.applied, noop.applied, noop.skipped], [expectedMigs, expectedMigs, 0, expectedMigs]);

    // Sacred schema counts + non-extension view count === 0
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
        (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations;
    `;
    assert.deepEqual(
      [inv.tables, inv.matviews, inv.user_views, inv.funcs, inv.triggers, inv.migrations],
      [EXPECTED_V6_BASE_TABLE_COUNT, 0, 0, 4, 4, expectedMigs],
      `Migration 013 must preserve ${EXPECTED_V6_BASE_TABLE_COUNT} tables, 0 matviews, 0 non-ext views, 4 functions, 4 triggers, ${expectedMigs} migrations`
    );

    // Verify exact 7 drops, 9 creates, preserved idx_cb_board_id, and 0 forbidden indexes (incl. idx_kspp_active_retention)
    const [idxRow] = await sql`
      SELECT
        to_regclass('public.idx_pit_country_interest_id') AS d_pit,
        to_regclass('public.idx_kpph_recorded_date_brin') AS d_kpph_brin,
        to_regclass('public.idx_ksdh_recorded_date_brin') AS d_ksdh_brin,
        to_regclass('public.idx_ke_interest_slug') AS d_ke_slug,
        to_regclass('public.idx_ke_expanded_has_amp') AS d_ke_amp,
        to_regclass('public.idx_wdc_username_workspace') AS d_wdc,
        to_regclass('public.idx_ksp_ws_kw_displaced') AS d_ksp_old,
        to_regclass('public.idx_fci_ws_comp_full_sweep') AS c_fci_fs,
        to_regclass('public.idx_fci_ws_folder_active') AS c_fci_fa,
        to_regclass('public.idx_wctp_ws_folder_active') AS c_wctp_fa,
        to_regclass('public.idx_wdc_ws_user_folder') AS c_wdc_new,
        to_regclass('public.idx_ww_ws_creator_full_sweep') AS c_ww_fs,
        to_regclass('public.idx_ksdh_ws_recorded_date') AS c_ksdh_dt,
        to_regclass('public.idx_ke_ws_score_updated') AS c_ke_score,
        to_regclass('public.idx_ke_interest_slug_ws') AS c_ke_slug_ws,
        to_regclass('public.idx_ksp_ws_kw_displaced_cov') AS c_ksp_cov,
        to_regclass('public.idx_kspp_active_retention') AS forb_kspp_act,
        to_regclass('public.idx_cb_board_id') AS kept_cb_board,
        to_regclass('public.idx_ump_gains_7d_stale') AS forb_gains_7d,
        to_regclass('public.idx_ww_ws_updated') AS forb_ww_upd,
        pg_get_indexdef('public.idx_ksp_ws_kw_displaced_cov'::regclass) AS ksp_cov_def,
        pg_get_indexdef('public.idx_wctp_ws_folder_active'::regclass) AS wctp_fa_def,
        pg_get_indexdef('public.idx_ke_ws_score_updated'::regclass) AS ke_score_def;
    `;
    for (const k of ['d_pit', 'd_kpph_brin', 'd_ksdh_brin', 'd_ke_slug', 'd_ke_amp', 'd_wdc', 'd_ksp_old', 'forb_kspp_act', 'forb_gains_7d', 'forb_ww_upd']) {
      assert.equal(idxRow[k], null, `Index ${k} must be absent after Migration 013`);
    }
    for (const k of ['c_fci_fs', 'c_fci_fa', 'c_wctp_fa', 'c_wdc_new', 'c_ww_fs', 'c_ksdh_dt', 'c_ke_score', 'c_ke_slug_ws', 'c_ksp_cov', 'kept_cb_board']) {
      assert.ok(idxRow[k], `Index ${k} must exist after Migration 013`);
    }
    assert.match(String(idxRow.ksp_cov_def), /INCLUDE\s*\(\s*pin_id,\s*first_seen_at\s*\)/i);
    assert.match(String(idxRow.wctp_fa_def), /is_active\s*=\s*true/i);
    assert.match(String(idxRow.wctp_fa_def), /source_folder_id\s+IS\s+NOT\s+NULL/i);
    assert.match(String(idxRow.ke_score_def), /expansion_score\s+DESC,\s*updated_at\s+DESC,\s*id\s+DESC/i);

    // Plain nullable domain_official_username (NOT GENERATED), backfilled, hydration_attempted_utc stripped on hydrated only
    const [colMeta] = await sql`
      SELECT a.attnotnull, a.attgenerated, format_type(a.atttypid, a.atttypmod) AS col_type
      FROM pg_attribute a
      WHERE a.attrelid = 'public.universal_master_pins'::regclass AND a.attname = 'domain_official_username' AND NOT a.attisdropped;
    `;
    assert.deepEqual([colMeta.attnotnull, colMeta.attgenerated, colMeta.col_type], [false, '', 'character varying(128)']);

    const [bfPin] = await sql`SELECT domain_official_username, metadata->'domain_official_user' AS official_obj, (metadata ? 'hydration_attempted_utc') AS has_hyd_key FROM public.universal_master_pins WHERE pin_id = ${pinBackfill};`;
    assert.equal(bfPin.domain_official_username, 'official_brand_013');
    assert.deepEqual(bfPin.official_obj, officialMeta.domain_official_user, 'Migration 013 must never strip metadata->domain_official_user');
    assert.equal(bfPin.has_hyd_key, false, 'Migration 013 must strip stale hydration_attempted_utc from hydrated pins');

    const [unhydPin] = await sql`SELECT domain_official_username, (metadata ? 'hydration_attempted_utc') AS has_hyd_key FROM public.universal_master_pins WHERE pin_id = ${pinUnhyd};`;
    assert.deepEqual([unhydPin.domain_official_username, unhydPin.has_hyd_key], [null, true], 'Non-string username must coerce to NULL and unhydrated pin must retain hydration_attempted_utc');

    // pae_sync_clean_domain() BEFORE INSERT trigger path (auto-fill when NULL, canonicalize explicit non-NULL, coerce invalid -> NULL)
    await sql`INSERT INTO public.universal_master_pins (pin_id, title, domain, metadata) VALUES (${pinTrigAuto}, 'Trig Auto', 'https://www.trig013.example/x', ${jsonbParam(sql, { domain_official_user: { username: '  @Trig_Brand_013  ' } })});`;
    await sql`INSERT INTO public.universal_master_pins (pin_id, title, domain, domain_official_username, metadata) VALUES (${pinTrigExplicit}, 'Trig Explicit', 'trig013.example', '  @Explicit_Owner_013  ', ${jsonbParam(sql, { domain_official_user: { username: '@Other_Owner' } })});`;
    await sql`INSERT INTO public.universal_master_pins (pin_id, title, domain, domain_official_username, metadata) VALUES (${pinTrigInvalid}, 'Trig Invalid', 'trig013.example', 'bad@email/path', ${jsonbParam(sql, { domain_official_user: { username: 'https://pinterest.com/bad' } })});`;
    const trigRows = await sql`SELECT pin_id, clean_domain, is_linkless, domain_official_username FROM public.universal_master_pins WHERE pin_id IN (${pinTrigAuto}, ${pinTrigExplicit}, ${pinTrigInvalid}) ORDER BY pin_id ASC;`;
    assert.deepEqual(
      trigRows.map((r) => [r.pin_id, r.clean_domain, r.is_linkless, r.domain_official_username]),
      [
        [pinTrigAuto, 'trig013.example', false, 'trig_brand_013'],
        [pinTrigExplicit, 'trig013.example', false, 'explicit_owner_013'],
        [pinTrigInvalid, 'trig013.example', false, null]
      ]
    );

    // keyword_expansions.interest_slug 1:1 parity + NOT NULL DEFAULT '' + CHECK constraints (23502 / 23514)
    const [keSlugMeta] = await sql`
      SELECT a.attnotnull, pg_get_expr(ad.adbin, ad.adrelid) AS col_default
      FROM pg_attribute a
      LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
      WHERE a.attrelid = 'public.keyword_expansions'::regclass AND a.attname = 'interest_slug' AND NOT a.attisdropped;
    `;
    assert.equal(keSlugMeta.attnotnull, true, 'Migration 013 must enforce keyword_expansions.interest_slug NOT NULL');
    assert.match(String(keSlugMeta.col_default || ''), /^''/);

    const keRows = await sql`SELECT expanded_term, interest_slug FROM public.keyword_expansions WHERE workspace_id = ${wsOff} AND seed_term = ${`seed-${sfx}`} ORDER BY id ASC;`;
    assert.equal(keRows.length, termCases.length);
    for (const r of keRows) {
      assert.equal(r.interest_slug, slugifyInterestTerm(r.expanded_term).slice(0, 255), `interest_slug mismatch for ${JSON.stringify(r.expanded_term)}`);
    }

    await withRolledBackTx(sql, async (tx) => {
      const assertConstraintErr = async (sp, expectedCode, expectedConstraint, run) => {
        await tx.unsafe(`SAVEPOINT ${sp};`);
        let caught = null;
        try { await run(); } catch (err) { caught = err; }
        await tx.unsafe(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
        assert.equal(caught?.code, expectedCode, `${sp}: expected ${expectedCode}, got ${caught?.code} (${caught?.message})`);
        if (expectedConstraint) assert.equal(caught?.constraint_name, expectedConstraint, `${sp}: expected ${expectedConstraint}, got ${caught?.constraint_name}`);
      };
      await assertConstraintErr('sp_ke_null', '23502', null, () =>
        tx`INSERT INTO public.keyword_expansions (workspace_id, seed_term, expanded_term, source_type, country, interest_slug) VALUES (${wsOff}, 'null-chk', 'null chk', 'serp_capsule', 'US', NULL);`
      );
      await assertConstraintErr('sp_ump_dou', '23514', 'chk_ump_domain_official_username_canon', () =>
        tx`UPDATE public.universal_master_pins SET domain_official_username = 'Bad/Upper' WHERE pin_id = ${pinBackfill};`
      );
      const [chkF] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsOff}, 'M013 Chk Fci', 'default') RETURNING id;`;
      const [chkC] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES (${`m013_chk_${sfx}`}, 'Chk', 'active') RETURNING id;`;
      await assertConstraintErr('sp_fci_tm', '23514', 'chk_fci_tracking_mode', () =>
        tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active) VALUES (${chkF.id}, ${wsOff}, ${chkC.id}, 'FULL_SWEEP', TRUE);`
      );
    });

    // Promoted backfill: WS-off -> FALSE, WS-on -> TRUE
    const promoRows = await sql`SELECT workspace_id, is_active_latest FROM public.keyword_serp_promoted_pins WHERE workspace_id IN (${wsOff}, ${wsOn}) AND keyword_id = ${kwId} ORDER BY workspace_id ASC;`;
    const promoByWs = new Map(promoRows.map((r) => [Number(r.workspace_id), r.is_active_latest]));
    assert.deepEqual([promoByWs.get(wsOff), promoByWs.get(wsOn)], [false, true]);

    // TOAST autovacuum strictly on 5 tables, heap autovacuum on 3 small tables, fillfactor=95 on pit
    const toastOpts = await sql`
      SELECT m.relname, t.reloptions
      FROM pg_class m JOIN pg_namespace n ON n.oid = m.relnamespace JOIN pg_class t ON t.oid = m.reltoastrelid
      WHERE n.nspname = 'public' AND m.relkind = 'r' AND t.reloptions IS NOT NULL ORDER BY m.relname ASC;
    `;
    const expectedToast = {
      newborn_runs: ['autovacuum_vacuum_scale_factor=0.05', 'autovacuum_vacuum_threshold=5'],
      phase1b_work_batches: ['autovacuum_vacuum_scale_factor=0.05', 'autovacuum_vacuum_threshold=10'],
      trends_cache: ['autovacuum_vacuum_scale_factor=0.05', 'autovacuum_vacuum_threshold=20'],
      universal_master_pins: ['autovacuum_vacuum_scale_factor=0.02', 'autovacuum_vacuum_threshold=50'],
      workspace_newborn_pins: ['autovacuum_vacuum_scale_factor=0.05', 'autovacuum_vacuum_threshold=10']
    };
    assert.deepEqual(toastOpts.map((r) => r.relname), Object.keys(expectedToast), 'ONLY the 5 TOAST-bearing tables may set toast.autovacuum_*');
    for (const r of toastOpts) {
      for (const opt of expectedToast[r.relname]) assert.ok((r.reloptions || []).includes(opt), `${r.relname} TOAST missing ${opt}`);
    }

    const heapOpts = await sql`
      SELECT c.relname, c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('newborn_runs', 'keyword_folders', 'workspace_cookie_pool', 'keyword_serp_positions', 'pinterest_interest_taxonomy') ORDER BY c.relname ASC;
    `;
    const heapMap = new Map(heapOpts.map((r) => [r.relname, r.reloptions || []]));
    for (const smallTbl of ['newborn_runs', 'keyword_folders', 'workspace_cookie_pool']) {
      assert.ok(heapMap.get(smallTbl).includes('autovacuum_vacuum_threshold=5'), `${smallTbl} missing autovacuum_vacuum_threshold=5`);
      assert.ok(heapMap.get(smallTbl).includes('autovacuum_vacuum_scale_factor=0.05'), `${smallTbl} missing autovacuum_vacuum_scale_factor=0.05`);
      const expFf = smallTbl === 'workspace_cookie_pool' ? 'fillfactor=50' : 'fillfactor=80';
      assert.ok(heapMap.get(smallTbl).includes(expFf), `${smallTbl} must retain ${expFf}`);
    }
    assert.ok(heapMap.get('keyword_serp_positions').includes('autovacuum_vacuum_scale_factor=0.02'), 'keyword_serp_positions must tighten autovacuum_vacuum_scale_factor=0.02');
    assert.ok(heapMap.get('keyword_serp_positions').includes('fillfactor=80'), 'keyword_serp_positions must retain fillfactor=80');
    assert.ok(heapMap.get('pinterest_interest_taxonomy').includes('fillfactor=95'), 'pinterest_interest_taxonomy must set fillfactor=95');

    // pg_stat_statements guard aligns with shared_preload_libraries (including $libdir/pg_stat_statements)
    const [pgss] = await sql`
      SELECT
        COALESCE(current_setting('shared_preload_libraries', TRUE), '') AS libs,
        EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_stat_statements') AS avail,
        EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS installed;
    `;
    const preloaded = String(pgss.libs).split(',').some((s) => /(^|\/)pg_stat_statements$/.test(s.trim().replace(/^"+|"+$/g, '')));
    assert.equal(pgss.installed, Boolean(preloaded && pgss.avail), 'pg_stat_statements install state must match shared_preload_libraries guard');
  } finally {
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id IN (${pinBackfill}, ${pinUnhyd}, ${pinTrigAuto}, ${pinTrigExplicit}, ${pinTrigInvalid});`.catch(() => {});
    if (kwId) await sql`DELETE FROM public.tracked_keywords WHERE id = ${kwId};`.catch(() => {});
    await sql`DELETE FROM public.workspaces WHERE id IN (${wsOff}, ${wsOn});`.catch(() => {});
    await sql`ALTER TABLE public.keyword_expansions ALTER COLUMN interest_slug SET DEFAULT '', ALTER COLUMN interest_slug SET NOT NULL;`.catch(() => {});
    invalidateWorkspaceCaches(wsOff);
    invalidateWorkspaceCaches(wsOn);
  }
}

async function proveMig013WarmedIndexPlans(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wid = await createIsolatedWs(tx, `plan-${sfx}`);
    const otherWid = await createIsolatedWs(tx, `plan-oth-${sfx}`);
    const [fTarget, fNoise] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'M013 Target', 'default'), (${wid}, 'M013 Noise', 'default') RETURNING id;`;
    const [kwTarget, kwNoise] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`m013 kw1 ${sfx}`}, ${`m013-kw1-${sfx}`}), (${`m013 kw2 ${sfx}`}, ${`m013-kw2-${sfx}`}) RETURNING id;`;
    const comps = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, profile_status)
      SELECT ${`m013p_${sfx}_`} || g::text, 'P ' || g::text, 'active' FROM generate_series(1, 300) AS g RETURNING id, username;
    `;
    const targetCompId = Number(comps[0].id);
    const targetUsername = comps[0].username;

    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active)
      SELECT CASE WHEN g <= 25 THEN ${fTarget.id}::int ELSE ${fNoise.id}::int END, ${wid}::int, c.id, CASE WHEN g = 1 THEN 'full_sweep' ELSE 'metrics_only' END, (g <= 5 OR (g > 25 AND g <= 40))
      FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS g FROM UNNEST(${comps.map((c) => c.id)}::int[]) AS t(id)) c;
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode)
      SELECT ${wid}::int, 'creator', u, CASE WHEN ord = 1 THEN 'full_sweep' ELSE 'metrics_only' END
      FROM UNNEST(${comps.map((c) => c.username)}::text[]) WITH ORDINALITY AS t(u, ord);
    `;
    await tx`
      INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username)
      SELECT CASE WHEN ord <= 250 THEN ${wid}::int ELSE ${otherWid}::int END, NULL::int, u
      FROM UNNEST(${comps.map((c) => c.username)}::text[]) WITH ORDINALITY AS t(u, ord);
    `;
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, pin_status) SELECT '991310000000' || LPAD(g::text, 6, '0'), 'M013 Pin ' || g::text, 'live' FROM generate_series(1, 1200) AS g;`;
    await tx`
      INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, source_folder_id, is_active)
      SELECT ${wid}::int, ${targetCompId}::int, '991310000000' || LPAD(g::text, 6, '0'), CASE WHEN g <= 5 THEN ${fTarget.id}::int WHEN g <= 250 THEN ${fNoise.id}::int ELSE NULL::int END, g <= 280
      FROM generate_series(1, 350) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, last_known_rank, is_displaced)
      SELECT
        CASE WHEN g <= 150 THEN ${wid}::int ELSE ${otherWid}::int END,
        CASE WHEN g <= 450 THEN ${kwTarget.id}::int ELSE ${kwNoise.id}::int END,
        '991310000000' || LPAD(g::text, 6, '0'),
        CASE WHEN g <= 10 THEN g::int ELSE NULL::int END,
        CASE WHEN g <= 10 THEN g::int ELSE NULL::int END,
        g::int,
        (g > 10)
      FROM generate_series(1, 1200) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank)
      SELECT CASE WHEN g <= 300 THEN ${wid}::int ELSE ${otherWid}::int END, ${kwTarget.id}::int, CURRENT_DATE - (g % 180)::int, '991310000000' || LPAD(g::text, 6, '0'), '991310000000' || LPAD(g::text, 6, '0'), ((g % 25) + 1)::smallint
      FROM generate_series(1, 350) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_expansions (workspace_id, seed_term, expanded_term, interest_slug, source_type, country, expansion_score, updated_at)
      SELECT ${wid}::int, 'm013seed', 'm013 term ' || g::text, 'm013-term-' || g::text, 'serp_capsule', 'US', (351 - g)::double precision, NOW() - (g * INTERVAL '1 minute')
      FROM generate_series(1, 350) AS g;
    `;
    await tx`
      ANALYZE public.folder_competitor_items, public.workspace_creator_tracked_pins, public.workspace_dismissed_creators,
              public.workspace_watchlist, public.keyword_serp_daily_history, public.keyword_expansions,
              public.keyword_serp_positions;
    `;
    await tx`SET LOCAL jit = off;`;

    const checks = [
      ['idx_fci_ws_comp_full_sweep', 'folder_competitor_items',
        (o) => tx.unsafe(`EXPLAIN (${o}) SELECT 1 FROM public.folder_competitor_items WHERE workspace_id = $1 AND competitor_id = $2 AND is_active = TRUE AND tracking_mode = 'full_sweep'`, [wid, targetCompId])],
      ['idx_fci_ws_folder_active', 'folder_competitor_items',
        (o) => tx.unsafe(`EXPLAIN (${o}) SELECT competitor_id FROM public.folder_competitor_items WHERE workspace_id = $1 AND folder_id = $2 AND is_active = TRUE`, [wid, fTarget.id])],
      ['idx_wctp_ws_folder_active', 'workspace_creator_tracked_pins',
        (o) => tx.unsafe(`EXPLAIN (${o}) SELECT pin_id FROM public.workspace_creator_tracked_pins WHERE workspace_id = $1 AND source_folder_id = $2 AND is_active = TRUE`, [wid, fTarget.id])],
      ['idx_wdc_ws_user_folder', 'workspace_dismissed_creators',
        (o) => tx.unsafe(`EXPLAIN (${o}) SELECT 1 FROM public.workspace_dismissed_creators WHERE workspace_id = $1 AND username = $2 AND (folder_id IS NULL OR folder_id = $3)`, [wid, targetUsername, fTarget.id])],
      ['idx_ww_ws_creator_full_sweep', 'workspace_watchlist',
        (o) => tx.unsafe(`EXPLAIN (${o}) SELECT entity_key FROM public.workspace_watchlist WHERE workspace_id = $1 AND entity_type = 'creator' AND sweep_mode = 'full_sweep'`, [wid])],
      ['idx_ksdh_ws_recorded_date', 'keyword_serp_daily_history',
        (o) => tx.unsafe(`EXPLAIN (${o}) SELECT workspace_id, keyword_id, recorded_date, entity_key FROM public.keyword_serp_daily_history WHERE workspace_id = $1 AND recorded_date < CURRENT_DATE - 150 ORDER BY recorded_date ASC LIMIT 20`, [wid])],
      ['idx_ke_ws_score_updated', 'keyword_expansions',
        (o) => tx.unsafe(`EXPLAIN (${o}) SELECT id FROM public.keyword_expansions WHERE workspace_id = $1 ORDER BY expansion_score DESC, updated_at DESC, id DESC LIMIT 10`, [wid])],
      ['idx_ke_interest_slug_ws', 'keyword_expansions',
        (o) => tx.unsafe(`EXPLAIN (${o}) SELECT id FROM public.keyword_expansions WHERE interest_slug = $1 AND workspace_id = $2`, ['m013-term-1', wid])],
      ['idx_ksp_ws_kw_displaced_cov', 'keyword_serp_positions',
        (o) => tx.unsafe(`EXPLAIN (${o}) SELECT pin_id, first_seen_at FROM public.keyword_serp_positions WHERE workspace_id = $1 AND keyword_id = $2 AND is_displaced = FALSE`, [wid, kwTarget.id])]
    ];

    for (const [idxName, tableName, runFn] of checks) {
      const res = await runWarmedExplain(runFn, { warmup: 1, samples: 3 });
      assertExplainPerfLock(res, { label: `Mig013 ${idxName}`, requiredIndex: idxName, forbidSeqScanTables: [tableName] });
    }
  });
}

export async function runMig013PerfStoragePg16Tests(sql) {
  await proveMig013DdlBackfillsTriggerAndStorage(sql);
  await proveMig013WarmedIndexPlans(sql);
  await runMig013E2eOutcomesPg16Tests(sql);
}
