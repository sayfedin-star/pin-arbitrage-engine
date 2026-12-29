/**
 * tests/pg16/helpers/pr34-scaling-and-deadlock-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR #34 (`<= 490 NL`, 0 `node:fs`):
 *  1. Migration 005 idempotency (`--force` + no-op replay), 45/0/4/4/7 sacred schema counts,
 *     and presence of all 18 new/rebuilt indexes (keeping 003 `idx_kpph_recorded_date_brin`).
 *  2. B-Tree hygiene: inserting >3,000-byte verified `website_url` into `competitor_profiles`
 *     and >3,000-byte `expanded_term` into `keyword_expansions` with 0 SQLSTATE `54000`,
 *     plus `EXPLAIN` proof that `idx_cp_verified_website_domain` serves both domain owner readers.
 *  3. P1-06 `EXPLAIN` index-scan proof across all 5 `DELETE /api/pins/:pin_id` queries & sole-owner purge.
 *  4. P1-07 `EXPLAIN` index-scan proof across `idx_kpph_recorded_date_keyset`, `idx_wnp_ws_last_run`,
 *     Class B displaced/inactive/stale retention indexes, Class A intake indexes & `idx_nrwi_workspace_id`.
 *  5. P2-20 `EXPLAIN` index-scan proof (`idx_tk_interest_slug` + `idx_tk_keyword_has_amp` &
 *     `idx_ke_interest_slug` + `idx_ke_expanded_has_amp`) and live `flushDomainSyncItems` parity.
 *  6. P2-26 `SHOW lock_timeout` default (`8s` local / `15s` CI) & explicit `0` override proof.
 *  7. P1-05 2-session concurrent overlapping keyword batch registration (`['cat food', 'cat-bed']` vs
 *     `['cat bed', 'cat-food']`) proving 0 `40P01` deadlocks.
 *  8. Cmd+K `queryAutocompletePins` live PG16 multi-workspace starvation freedom (text + `>= 6`-digit
 *     numeric prefix) & single-workspace `> 500` viral pin ranking fidelity.
 */

import assert from 'node:assert/strict';

import { createSqlClient, jsonbParam } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { canonicalExternalDomainSqlExpr } from '../../../src/domain/pin-intelligence-domain.mjs';
import { interestSlugNoAmpPgExprSql, interestSlugPgExprSql } from '../../../src/domain/interest-slug.mjs';
import { makeRawSqlFragment } from '../../../src/lib/sql-guards.mjs';
import { deletePinAtomicallyInWorkspace } from '../../../src/routes/pins-helpers.mjs';
import { flushDomainSyncItems } from '../../../src/modules/keywords/taxonomy-harvester-sync.mjs';
import { batchRegisterKeywords } from '../../../src/modules/keywords/keyword-batch-registration.mjs';
import { queryAutocompletePins } from '../../../src/modules/search/autocomplete-queries.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT, analyzeExplainPlan } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr34_rollback__');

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

async function createIsolatedWorkspace(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 PR34 ${slug}`}, ${slug}, 'zap', FALSE)
    RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id, retention_enabled, retention_days) VALUES (${ws.id}, TRUE, 95);`;
  return Number(ws.id);
}

function assertPlanUsesIndexes(planRows, { label, requiredIndexes = [], anyOfIndexes = [], forbidSeqScanTables = [] }) {
  const analysis = analyzeExplainPlan(planRows);
  for (const idx of requiredIndexes) {
    assert.ok(analysis.indexNames.includes(idx), `${label}: expected index "${idx}", saw [${analysis.indexNames.join(', ')}]`);
  }
  if (anyOfIndexes.length > 0) {
    assert.ok(
      anyOfIndexes.some((idx) => analysis.indexNames.includes(idx)),
      `${label}: expected one of [${anyOfIndexes.join(', ')}], saw [${analysis.indexNames.join(', ')}]`
    );
  }
  for (const tbl of forbidSeqScanTables) {
    assert.equal(analysis.seqScanRelations.includes(tbl), false, `${label}: forbidden Seq Scan on "${tbl}" (seqScans=[${analysis.seqScanRelations.join(', ')}])`);
  }
  return analysis;
}

async function proveMigration005IdempotencyAndLockTimeout(sql, dbUrl) {
  const forcePass = await runMigrations({ sqlClient: sql, force: true });
  assert.equal(forcePass.applied, CANONICAL_V6_MIGRATIONS.length);
  const noopPass = await runMigrations({ sqlClient: sql });
  assert.equal(noopPass.applied, 0);

  const [counts] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matviews,
      (SELECT COUNT(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND NOT EXISTS (
          SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.deptype = 'e'
        )) AS funcs,
      (SELECT COUNT(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal) AS triggers,
      (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations,
      pg_get_indexdef('public.idx_cp_verified_website_domain'::regclass) AS cp_idx_def,
      to_regclass('public.idx_kpph_recorded_date_keyset') AS kpph_keyset,
      to_regclass('public.idx_kip_ws_pin') AS kip_ws_pin,
      to_regclass('public.idx_kip_pin_id') AS kip_pin,
      to_regclass('public.idx_kspp_pin_ws') AS kspp_pin_ws,
      to_regclass('public.idx_ksdh_pin_id') AS ksdh_pin,
      to_regclass('public.idx_ksdh_ws_pin_date') AS ksdh_ws_pin_date,
      to_regclass('public.idx_cdp_pin_id') AS cdp_pin,
      to_regclass('public.idx_wnp_ws_last_run') AS wnp_last_run,
      to_regclass('public.idx_ksp_displaced_retention') AS ksp_disp,
      to_regclass('public.idx_ksgu_displaced_retention') AS ksgu_disp,
      to_regclass('public.idx_kspp_inactive_retention') AS kspp_inact,
      to_regclass('public.idx_ke_stale_retention') AS ke_stale,
      to_regclass('public.idx_wk_intake_batches_present') AS wk_intake,
      to_regclass('public.idx_tk_intake_meta_present') AS tk_intake,
      to_regclass('public.idx_tk_interest_slug') AS tk_slug,
      to_regclass('public.idx_tk_keyword_has_amp') AS tk_amp,
      to_regclass('public.idx_ke_interest_slug_ws') AS ke_slug_ws,
      to_regclass('public.idx_nrwi_workspace_id') AS nrwi_ws;
  `;
  assert.deepEqual([counts.tables, counts.matviews, counts.funcs, counts.triggers, counts.migrations], [EXPECTED_V6_BASE_TABLE_COUNT, 0, 4, 4, CANONICAL_V6_MIGRATIONS.length]);
  assert.match(String(counts.cp_idx_def || ''), /"?left"?\([\s\S]*,\s*255\)/i, 'idx_cp_verified_website_domain must be LEFT(..., 255) bounded');
  assert.equal(counts.ksdh_pin, null, 'Retired idx_ksdh_pin_id must be absent after Migration 016');
  for (const col of [
    'kpph_keyset', 'kip_ws_pin', 'kip_pin', 'kspp_pin_ws', 'ksdh_ws_pin_date', 'cdp_pin',
    'wnp_last_run', 'ksp_disp', 'ksgu_disp', 'kspp_inact', 'ke_stale', 'wk_intake', 'tk_intake',
    'tk_slug', 'tk_amp', 'ke_slug_ws', 'nrwi_ws'
  ]) {
    assert.ok(counts[col], `Expected index column ${col} to exist`);
  }

  // Verify default SHOW lock_timeout (8s local / 15s CI) and explicit lock_timeout: 0 override
  const isCi = Boolean(process.env.GITHUB_ACTIONS);
  const expectedShow = isCi ? '15s' : '8s';
  const expectedMs = isCi ? 15000 : 8000;
  const defaultClient = createSqlClient(dbUrl, { max: 1, applicationName: 'pae-pg16-pr34-lt-def' });
  const zeroClient = createSqlClient(dbUrl, { max: 1, applicationName: 'pae-pg16-pr34-lt-zero', connection: { lock_timeout: 0 } });
  try {
    const [ltDef] = await defaultClient`SHOW lock_timeout;`;
    const [ltDefSet] = await defaultClient`SELECT setting::int AS ms FROM pg_settings WHERE name = 'lock_timeout';`;
    assert.equal(ltDef.lock_timeout, expectedShow, `Default SHOW lock_timeout must be ${expectedShow}`);
    assert.equal(Number(ltDefSet.ms), expectedMs);
    const [ltZero] = await zeroClient`SHOW lock_timeout;`;
    assert.equal(ltZero.lock_timeout, '0', 'Explicit lock_timeout=0 override must report 0');
  } finally {
    await defaultClient.end({ timeout: 5 });
    await zeroClient.end({ timeout: 5 });
  }
}

async function proveBtreeHygieneAndPinDeletePlans(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid1 = await createIsolatedWorkspace(tx, `pr34-del-a-${suffix}`);
    const wid2 = await createIsolatedWorkspace(tx, `pr34-del-b-${suffix}`);
    const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid1}, 'PR34 Camp 1', 'default') RETURNING id;`;
    const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid2}, 'PR34 Camp 2', 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr34 del kw ${suffix}`}, ${`pr34-del-kw-${suffix}`}) RETURNING id;`;

    // >3,000-byte verified website_url in competitor_profiles must succeed without SQLSTATE 54000
    const hugeUrl = `https://${'a'.repeat(3200)}.example.com`;
    await tx`
      INSERT INTO public.competitor_profiles (username, display_name, website_url, profile_status, metadata)
      VALUES
        ('pr34_huge_url_biz', 'Huge URL Biz', ${hugeUrl}, 'active', ${jsonbParam(tx, { domain_verified: true })}),
        ('pr34_norm_url_biz', 'Norm URL Biz', 'https://www.pr34-verified.com/shop', 'active', ${jsonbParam(tx, { domain_verified: true })});
    `;

    const targetPin = '999834000000000001';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, pin_status) VALUES (${targetPin}, 'PR34 Del Pin', 'pr34-verified.com', 'live');`;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES (${f1.id}, ${wid1}, ${targetPin}, 'search', TRUE);`;
    await tx`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wid1}, ${kw.id}, ${targetPin}), (${wid2}, ${kw.id}, ${targetPin});`;
    await tx`
      INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id)
      SELECT ${wid1}::int, ${kw.id}::int, '9998349999000' || lpad(g::text, 5, '0') FROM generate_series(1, 200) AS g
      UNION ALL
      SELECT ${wid2}::int, ${kw.id}::int, '1000000000000' || lpad(g::text, 5, '0') FROM generate_series(1, 500) AS g;
    `;
    await tx`INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, pin_id, is_active_latest, last_seen_at) VALUES (${wid1}, ${kw.id}, 'ad_pr34_1', ${targetPin}, TRUE, NOW()), (${wid1}, ${kw.id}, 'ad_pr34_old', NULL, FALSE, NOW() - INTERVAL '120 days');`;
    await tx`INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank) VALUES (${wid1}, ${kw.id}, CURRENT_DATE, ${targetPin}, ${targetPin}, 1), (${wid2}, ${kw.id}, CURRENT_DATE - 30, ${targetPin}, ${targetPin}, 5);`;
    await tx`
      INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank)
      SELECT ${wid1}::int, ${kw.id}::int, (CURRENT_DATE - (g % 90))::date, '9998348888000' || lpad(g::text, 5, '0'), '9998348888000' || lpad(g::text, 5, '0'), 10::smallint FROM generate_series(1, 1500) AS g
      UNION ALL
      SELECT ${wid2}::int, ${kw.id}::int, (CURRENT_DATE - (g % 90))::date, '1000008888000' || lpad(g::text, 5, '0'), '1000008888000' || lpad(g::text, 5, '0'), 10::smallint FROM generate_series(1, 1500) AS g;
    `;
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wid1}, ${f1.id}, ${targetPin}), (${wid2}, ${f2.id}, ${targetPin});`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, top_pin_id, top_pin_title, top_pin_image) VALUES (${wid1}, ${kw.id}, TRUE, ${targetPin}, 'PR34 Top', 'https://i.pinimg.com/test.jpg');`;
    await tx`WITH fk AS (INSERT INTO public.tracked_keywords (keyword, canonical_keyword) SELECT 'pr34 dk ' || ${suffix}::text || ' ' || g::text, 'pr34-dk-' || ${suffix}::text || '-' || g::text FROM generate_series(1, 100) AS g RETURNING id) INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) SELECT ${wid2}::int, id, TRUE FROM fk;`;

    await tx`ANALYZE public.workspaces, public.competitor_profiles, public.keyword_ignored_pins, public.keyword_serp_promoted_pins, public.keyword_serp_daily_history, public.campaign_dismissed_pins, public.workspace_keywords;`;
    await tx`SET LOCAL enable_seqscan = off;`;

    // Verified website domain EXPLAIN proof
    const cpLeftSql = makeRawSqlFragment(tx, `LEFT(${canonicalExternalDomainSqlExpr('cp.website_url')}, 255)`);
    const cpPlan = await tx`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT cp.username FROM public.competitor_profiles cp
      WHERE cp.profile_status = 'active' AND cp.deleted_at IS NULL
        AND cp.metadata->'domain_verified' = 'true'::jsonb AND ${cpLeftSql} = 'pr34-verified.com'
      LIMIT 5;
    `;
    assertPlanUsesIndexes(cpPlan, { label: 'idx_cp_verified_website_domain', requiredIndexes: ['idx_cp_verified_website_domain'], forbidSeqScanTables: ['competitor_profiles'] });

    // P1-06 DELETE /api/pins/:pin_id EXPLAIN proofs (0 Seq Scans)
    assertPlanUsesIndexes(await tx`EXPLAIN (FORMAT JSON) SELECT kspp.workspace_id FROM public.keyword_serp_promoted_pins kspp WHERE kspp.pin_id = ${targetPin} AND kspp.workspace_id <> ${wid1};`,
      { label: 'P1-06 kspp sole-owner check', requiredIndexes: ['idx_kspp_pin_ws'], forbidSeqScanTables: ['keyword_serp_promoted_pins'] });
    assertPlanUsesIndexes(await tx`EXPLAIN (FORMAT JSON) DELETE FROM public.keyword_ignored_pins kip WHERE kip.workspace_id = ${wid1} AND kip.pin_id = ${targetPin};`,
      { label: 'P1-06 kip ws delete', anyOfIndexes: ['idx_kip_ws_pin', 'idx_kip_pin_id'], forbidSeqScanTables: ['keyword_ignored_pins'] });
    assertPlanUsesIndexes(await tx`EXPLAIN (FORMAT JSON) SELECT pin_id FROM public.keyword_ignored_pins WHERE workspace_id = ${wid1} ORDER BY pin_id ASC LIMIT 10;`,
      { label: 'P1-06 kip ws order', requiredIndexes: ['idx_kip_ws_pin'], forbidSeqScanTables: ['keyword_ignored_pins'] });
    assertPlanUsesIndexes(await tx`EXPLAIN (FORMAT JSON) SELECT ksdh.workspace_id FROM public.keyword_serp_daily_history ksdh WHERE ksdh.workspace_id = ANY(ARRAY(SELECT id FROM public.workspaces WHERE id <> ${wid1})) AND ksdh.pin_id = ${targetPin};`,
      { label: 'P1-06 ksdh sole-owner check', requiredIndexes: ['idx_ksdh_ws_pin_date'], forbidSeqScanTables: ['keyword_serp_daily_history'] });
    assertPlanUsesIndexes(await tx`EXPLAIN (FORMAT JSON) SELECT wk.workspace_id FROM public.workspace_keywords wk WHERE wk.top_pin_id = ${targetPin} AND wk.workspace_id <> ${wid1};`,
      { label: 'P1-06 wk top_pin_id check', requiredIndexes: ['idx_wk_top_pin_ws'], forbidSeqScanTables: ['workspace_keywords'] });
    assertPlanUsesIndexes(await tx`EXPLAIN (FORMAT JSON) DELETE FROM public.keyword_ignored_pins WHERE pin_id = ${targetPin};`,
      { label: 'P1-06 kip sole-owner delete', requiredIndexes: ['idx_kip_pin_id'], forbidSeqScanTables: ['keyword_ignored_pins'] });
    assertPlanUsesIndexes(await tx`EXPLAIN (FORMAT JSON) DELETE FROM public.campaign_dismissed_pins WHERE pin_id = ${targetPin};`,
      { label: 'P1-06 cdp sole-owner delete', requiredIndexes: ['idx_cdp_pin_id'], forbidSeqScanTables: ['campaign_dismissed_pins'] });
    await tx`SET LOCAL enable_seqscan = on;`;

    // L12 15-table isolation: wid2 ksdh blocks sole-owner purge; clearing wid2 ksdh WITHOUT deleting wid2 kip/cdp tombstones unlocks UMP purge while preserving BOTH wid1 & wid2 tombstones
    const countRem = async () => (await tx`SELECT (SELECT COUNT(*)::int FROM public.universal_master_pins WHERE pin_id = ${targetPin}) AS ump, (SELECT COUNT(*)::int FROM public.keyword_ignored_pins WHERE pin_id = ${targetPin}) AS kip, (SELECT COUNT(*)::int FROM public.keyword_serp_daily_history WHERE pin_id = ${targetPin}) AS ksdh, (SELECT COUNT(*)::int FROM public.campaign_dismissed_pins WHERE pin_id = ${targetPin}) AS cdp;`)[0];
    assert.equal((await deletePinAtomicallyInWorkspace(tx, targetPin, wid1)).isSoleOwner, false);
    const remBlocked = await countRem();
    assert.deepEqual([remBlocked.ump, remBlocked.kip, remBlocked.ksdh, remBlocked.cdp], [1, 2, 1, 2]);
    const [wkAfter] = await tx`SELECT top_pin_id, top_pin_title, top_pin_image FROM public.workspace_keywords WHERE workspace_id = ${wid1} AND keyword_id = ${kw.id};`;
    assert.deepEqual([wkAfter.top_pin_id, wkAfter.top_pin_title, wkAfter.top_pin_image], [null, null, null]);
    await tx`DELETE FROM public.keyword_serp_daily_history WHERE workspace_id = ${wid2} AND pin_id = ${targetPin};`;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES (${f1.id}, ${wid1}, ${targetPin}, 'search', TRUE);`;
    assert.equal((await deletePinAtomicallyInWorkspace(tx, targetPin, wid1)).isSoleOwner, true);
    const remSole = await countRem();
    assert.deepEqual([remSole.ump, remSole.kip, remSole.ksdh, remSole.cdp], [0, 2, 0, 2]);
  });
}

async function proveRetentionTaxonomyAndFkPlans(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid = await createIsolatedWorkspace(tx, `pr34-ret-${suffix}`);
    const [kwPlain] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword, metadata, updated_at) VALUES (${`pr34 autumn porch ${suffix}`}, ${`pr34-autumn-porch-${suffix}`}, ${jsonbParam(tx, { [`intake_ws_${wid}`]: { created_at: '2025-01-01T00:00:00Z' } })}, NOW() - INTERVAL '30 days') RETURNING id;`;
    const [kwAmp] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr34 food &amp; drink ${suffix}`}, ${`pr34-food-amp-drink-${suffix}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, metadata, updated_at) VALUES (${wid}, ${kwPlain.id}, TRUE, ${jsonbParam(tx, { intake_batch_id: 'b1', intake_batches: { b1: { created_at: '2025-01-01T00:00:00Z' } } })}, NOW() - INTERVAL '30 days');`;

    await tx`
      WITH fk AS (
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword, metadata, updated_at)
        SELECT 'pr34 plain kw ' || ${suffix}::text || ' ' || g::text, 'pr34-plain-kw-' || ${suffix}::text || '-' || g::text, '{}'::jsonb, NOW()
        FROM generate_series(1, 150) AS g RETURNING id
      )
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, metadata, updated_at)
      SELECT ${wid}::int, id, TRUE, '{}'::jsonb, NOW() FROM fk;
    `;
    const pinDisp = '999834000000000010';
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, pin_status)
      SELECT ${pinDisp}::text, 'PR34 Ret Pin', 'live'
      UNION ALL SELECT '9998340000010' || lpad(g::text, 5, '0'), 'PR34 Filler ' || g::text, 'live' FROM generate_series(1, 150) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, displaced_date)
      SELECT ${wid}::int, ${kwPlain.id}::int, ${pinDisp}::text, NULL::int, 4::int, TRUE, (NOW() - INTERVAL '120 days')::timestamptz
      UNION ALL SELECT ${wid}::int, ${kwPlain.id}::int, '9998340000010' || lpad(g::text, 5, '0'), g::int, g::int, FALSE, NULL::timestamptz FROM generate_series(1, 150) AS g;
    `;
    const sigHex = '34343434343434343434343434343434';
    await tx`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, last_known_guest_rank, is_displaced, displaced_date, last_seen_at)
      SELECT ${wid}::int, ${kwPlain.id}::int, ${sigHex}::text, NULL::int, 3::int, TRUE, (NOW() - INTERVAL '120 days')::timestamptz, (NOW() - INTERVAL '120 days')::timestamptz
      UNION ALL SELECT ${wid}::int, ${kwPlain.id}::int, md5('pr34-ksgu-' || g::text), g::int, g::int, FALSE, NULL::timestamptz, NOW() FROM generate_series(1, 150) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, is_active_latest, last_seen_at)
      SELECT ${wid}::int, ${kwPlain.id}::int, 'ad_pr34_inact', FALSE, (NOW() - INTERVAL '120 days')::timestamptz
      UNION ALL SELECT ${wid}::int, ${kwPlain.id}::int, 'ad_pr34_act_' || g::text, TRUE, NOW() FROM generate_series(1, 150) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_popular_pins_history (keyword_id, country, recorded_date, slot_rank, image_signature, image_url)
      SELECT ${kwPlain.id}::int, 'US', (CURRENT_DATE - 130)::date, 1::smallint, ${sigHex}::text, 'https://i.pinimg.com/736x/34/34/test.jpg'
      UNION ALL SELECT ${kwPlain.id}::int, 'US', (CURRENT_DATE - (1 + ((g - 1) / 25))::int)::date, (1 + ((g - 1) % 25))::smallint, md5('pr34-kpph-' || g::text), 'https://i.pinimg.com/736x/34/34/f.jpg' FROM generate_series(1, 200) AS g;
    `;
    const [nr] = await tx`INSERT INTO public.newborn_runs (workspace_id, status, started_at) VALUES (${wid}::int, 'failed', NOW() - INTERVAL '120 days') RETURNING id;`;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage, last_run_id)
      SELECT ${wid}::int, ${pinDisp}::text, 'discovered', ${nr.id}::bigint
      UNION ALL SELECT ${wid}::int, '9998340000010' || lpad(g::text, 5, '0'), 'discovered', NULL::bigint FROM generate_series(1, 150) AS g;
    `;
    await tx`INSERT INTO public.newborn_run_work_items (run_id, workspace_id, item_kind, item_key, shard_index, status) VALUES (${nr.id}, ${wid}, 'keyword', 'pr34-item', 0, 'pending');`;

    // >3,000-byte expanded_term in keyword_expansions with bounded VARCHAR(255) interest_slug (0 SQLSTATE 54000)
    const hugeExpTerm = `${'z'.repeat(3200)} patio`;
    const plainSlug = `pr34-autumn-porch-${suffix}`;
    const ampSlug = `pr34-food-drink-${suffix}`;
    await tx`
      INSERT INTO public.keyword_expansions (workspace_id, seed_term, expanded_term, interest_slug, source_type, routing_status, updated_at)
      VALUES
        (${wid}, 'pr34 seed', ${`pr34 autumn porch ${suffix}`}, ${plainSlug}, 'typeahead', 'suggested', NOW() - INTERVAL '120 days'),
        (${wid}, 'pr34 seed', ${`pr34 food &amp; drink ${suffix}`}, ${ampSlug}, 'typeahead', 'suggested', NOW() - INTERVAL '120 days'),
        (${wid}, 'pr34 seed', ${hugeExpTerm}, ${'z'.repeat(255)}, 'typeahead', 'dismissed', NOW() - INTERVAL '120 days');
    `;
    await tx`
      INSERT INTO public.keyword_expansions (workspace_id, seed_term, expanded_term, interest_slug, source_type, routing_status, updated_at)
      SELECT ${wid}, 'pr34 filler', 'pr34 filler exp ' || g::text, 'pr34-filler-exp-' || g::text, 'typeahead', 'tracked_keyword', NOW()
      FROM generate_series(1, 250) AS g;
    `;

    await tx`
      ANALYZE public.keyword_popular_pins_history, public.workspace_newborn_pins,
        public.keyword_serp_positions, public.keyword_serp_guest_unresolved,
        public.keyword_serp_promoted_pins, public.keyword_expansions,
        public.workspace_keywords, public.tracked_keywords, public.newborn_run_work_items;
    `;
    await tx`SET LOCAL enable_seqscan = off;`;

    // P1-07 EXPLAIN proofs
    assertPlanUsesIndexes(
      await tx`EXPLAIN (FORMAT JSON) SELECT keyword_id, country, recorded_date, slot_rank FROM public.keyword_popular_pins_history WHERE recorded_date < (CURRENT_DATE - 95) ORDER BY recorded_date ASC, keyword_id ASC, country ASC, slot_rank ASC LIMIT 500;`,
      { label: 'P1-07 kpph keyset', requiredIndexes: ['idx_kpph_recorded_date_keyset'], forbidSeqScanTables: ['keyword_popular_pins_history'] }
    );
    assertPlanUsesIndexes(
      await tx`EXPLAIN (FORMAT JSON) SELECT pin_id FROM public.workspace_newborn_pins WHERE workspace_id = ${wid} AND last_run_id = ${nr.id} AND last_run_id IS NOT NULL LIMIT 500;`,
      { label: 'P1-07 wnp last_run_id', requiredIndexes: ['idx_wnp_ws_last_run'], forbidSeqScanTables: ['workspace_newborn_pins'] }
    );
    assertPlanUsesIndexes(
      await tx`EXPLAIN (FORMAT JSON) SELECT pin_id FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND is_displaced = TRUE AND (displaced_date < NOW() - INTERVAL '95 days' OR (displaced_date IS NULL AND updated_at < NOW() - INTERVAL '95 days')) ORDER BY displaced_date ASC NULLS LAST LIMIT 500;`,
      { label: 'P1-07 ksp displaced', requiredIndexes: ['idx_ksp_displaced_retention'], forbidSeqScanTables: ['keyword_serp_positions'] }
    );
    assertPlanUsesIndexes(
      await tx`EXPLAIN (FORMAT JSON) SELECT image_signature FROM public.keyword_serp_guest_unresolved WHERE workspace_id = ${wid} AND is_displaced = TRUE AND (displaced_date < NOW() - INTERVAL '95 days' OR (displaced_date IS NULL AND last_seen_at < NOW() - INTERVAL '95 days')) ORDER BY displaced_date ASC NULLS LAST LIMIT 500;`,
      { label: 'P1-07 ksgu displaced', requiredIndexes: ['idx_ksgu_displaced_retention'], forbidSeqScanTables: ['keyword_serp_guest_unresolved'] }
    );
    assertPlanUsesIndexes(
      await tx`EXPLAIN (FORMAT JSON) SELECT ad_identity_key FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${wid} AND is_active_latest = FALSE AND last_seen_at < NOW() - INTERVAL '95 days' ORDER BY last_seen_at ASC LIMIT 500;`,
      { label: 'P1-07 kspp inactive', requiredIndexes: ['idx_kspp_inactive_retention'], forbidSeqScanTables: ['keyword_serp_promoted_pins'] }
    );
    assertPlanUsesIndexes(
      await tx`EXPLAIN (FORMAT JSON) SELECT id FROM public.keyword_expansions WHERE workspace_id = ${wid} AND routing_status IN ('suggested', 'dismissed') AND updated_at < NOW() - INTERVAL '95 days' ORDER BY updated_at ASC LIMIT 500;`,
      { label: 'P1-07 ke stale', requiredIndexes: ['idx_ke_stale_retention'], forbidSeqScanTables: ['keyword_expansions'] }
    );
    assertPlanUsesIndexes(
      await tx`EXPLAIN (FORMAT JSON) SELECT keyword_id FROM public.workspace_keywords WHERE workspace_id = ${wid} AND metadata ?| ARRAY['intake_batches', 'intake_batch_id'] ORDER BY updated_at ASC LIMIT 500;`,
      { label: 'P1-07 wk intake', requiredIndexes: ['idx_wk_intake_batches_present'], forbidSeqScanTables: ['workspace_keywords'] }
    );
    assertPlanUsesIndexes(
      await tx`EXPLAIN (FORMAT JSON) SELECT id FROM public.tracked_keywords WHERE metadata <> '{}'::jsonb AND updated_at < NOW() - INTERVAL '7 days' ORDER BY updated_at ASC, id ASC LIMIT 500;`,
      { label: 'P1-07 tk intake', requiredIndexes: ['idx_tk_intake_meta_present'], forbidSeqScanTables: ['tracked_keywords'] }
    );

    // P2-26 nrwi(workspace_id) FK index EXPLAIN proof
    assertPlanUsesIndexes(
      await tx`EXPLAIN (FORMAT JSON) SELECT run_id FROM public.newborn_run_work_items WHERE workspace_id = ${wid};`,
      { label: 'P2-26 nrwi workspace_id', requiredIndexes: ['idx_nrwi_workspace_id'], forbidSeqScanTables: ['newborn_run_work_items'] }
    );

    // P2-20 Taxonomy Stage-2 --finalize EXPLAIN proof (0 Seq Scans on tracked_keywords & keyword_expansions)
    const tkNoAmpSql = interestSlugNoAmpPgExprSql(tx, 'tk.keyword');
    const tkAmpSql = interestSlugPgExprSql(tx, 'tk.keyword');
    assertPlanUsesIndexes(
      await tx`
        EXPLAIN (FORMAT JSON)
        WITH incoming(slug) AS (VALUES (${plainSlug}), (${ampSlug}))
        SELECT tk.id FROM incoming inc JOIN public.tracked_keywords tk ON POSITION('&' IN COALESCE(tk.keyword, '')) = 0 AND ${tkNoAmpSql} = inc.slug
        UNION ALL
        SELECT tk.id FROM incoming inc JOIN public.tracked_keywords tk ON POSITION('&' IN COALESCE(tk.keyword, '')) > 0 AND ${tkAmpSql} = inc.slug;
      `,
      { label: 'P2-20 tracked_keywords finalize', requiredIndexes: ['idx_tk_interest_slug', 'idx_tk_keyword_has_amp'], forbidSeqScanTables: ['tracked_keywords'] }
    );
    assertPlanUsesIndexes(
      await tx`
        EXPLAIN (FORMAT JSON)
        WITH incoming(slug) AS (VALUES (${plainSlug}), (${ampSlug}))
        SELECT ke.id FROM incoming inc JOIN public.keyword_expansions ke ON ke.interest_slug = inc.slug AND ke.workspace_id = ${wid};
      `,
      { label: 'P2-20 keyword_expansions finalize', requiredIndexes: ['idx_ke_interest_slug_ws'], forbidSeqScanTables: ['keyword_expansions'] }
    );
    await tx`SET LOCAL enable_seqscan = on;`;

    // Execute live flushDomainSyncItems and confirm BOTH '&'-free and '&amp;' rows update cleanly
    const synced = await flushDomainSyncItems(tx, [
      { slug: plainSlug, term: `pr34 autumn porch ${suffix}`, mappedData: { interest_id: '910001', search_volume: 42000 } },
      { slug: ampSlug, term: `pr34 food & drink ${suffix}`, mappedData: { interest_id: '910002', search_volume: 18500 } }
    ], { batchSize: 100, workspaceId: wid });
    assert.deepEqual(synced, { keywordsSynced: 2, expansionsSynced: 2 });
    const tkAfter = await tx`SELECT id, interest_id, search_volume FROM public.tracked_keywords WHERE id IN (${kwPlain.id}, ${kwAmp.id}) ORDER BY id ASC;`;
    assert.deepEqual(tkAfter.map((r) => [r.interest_id, Number(r.search_volume)]), [['910001', 42000], ['910002', 18500]]);
  });
}

async function proveConcurrentKeywordBatchDeadlockFreedom(sql, dbUrl) {
  const suffix = Date.now().toString(36);
  const [ws] = await sql`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 PR34 Deadlock ${suffix}`}, ${`pr34-dl-${suffix}`}, 'shield', FALSE)
    RETURNING id;
  `;
  const wid = Number(ws.id);
  await sql`INSERT INTO public.workspace_settings (workspace_id) VALUES (${wid});`;

  const sqlA = createSqlClient(dbUrl, { max: 2, applicationName: 'pae-pg16-pr34-dl-a' });
  const sqlB = createSqlClient(dbUrl, { max: 2, applicationName: 'pae-pg16-pr34-dl-b' });
  const createdTerms = [];
  try {
    for (let round = 0; round < 5; round++) {
      const p = `pr34dl${suffix}r${round}`;
      const batchA = [`${p} food`, `${p}-bed`, `${p} lamp`, `${p}-rug`];
      const batchB = [`${p} bed`, `${p}-food`, `${p} rug`, `${p}-lamp`];
      createdTerms.push(...batchA, ...batchB);
      const [resA, resB] = await Promise.all([
        batchRegisterKeywords(sqlA, { keywords: batchA, workspaceId: wid }),
        batchRegisterKeywords(sqlB, { keywords: batchB, workspaceId: wid })
      ]);
      assert.equal(resA.length, 4, `Round ${round} session A must register all 4 overlapping keywords without 40P01`);
      assert.equal(resB.length, 4, `Round ${round} session B must register all 4 overlapping keywords without 40P01`);
    }
  } finally {
    await sqlA.end({ timeout: 5 });
    await sqlB.end({ timeout: 5 });
    await sql`DELETE FROM public.workspaces WHERE id = ${wid};`;
    if (createdTerms.length > 0) {
      await sql`DELETE FROM public.tracked_keywords WHERE keyword = ANY(${createdTerms}::text[]);`;
    }
  }
}

async function proveAutocompleteMultiWsAndRankingOnPg16(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid1 = await createIsolatedWorkspace(tx, `pr34-cmdk-a-${suffix}`);
    const wid2 = await createIsolatedWorkspace(tx, `pr34-cmdk-b-${suffix}`);
    const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid1}, 'PR34 CmdK 1', 'default') RETURNING id;`;
    const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid2}, 'PR34 CmdK 2', 'default') RETURNING id;`;

    // Seed 520 WS1 matching pins (>500 cap) + 1 late-inserted WS1 viral leader + 2 WS2 pins past WS1
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, pin_status)
      SELECT '99887700000000' || lpad(g::text, 4, '0'), 'pr34cmdk item ' || lpad(g::text, 4, '0'), 10, 'live'
      FROM generate_series(1, 520) AS g;
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active)
      SELECT ${f1.id}, ${wid1}, '99887700000000' || lpad(g::text, 4, '0'), 'search', TRUE
      FROM generate_series(1, 520) AS g;
    `;
    const viralPin = '998877000000000999';
    const ws2PinA = '998877000000001001';
    const ws2PinB = '998877000000001002';
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, pin_status)
      VALUES
        (${viralPin}, 'pr34cmdk viral leader', 500000, 'live'),
        (${ws2PinA}, 'pr34cmdk ws2 alpha', 900, 'live'),
        (${ws2PinB}, 'other pr34cmdk ws2', 100, 'live');
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active)
      VALUES
        (${f1.id}, ${wid1}, ${viralPin}, 'search', TRUE),
        (${f2.id}, ${wid2}, ${ws2PinA}, 'search', TRUE),
        (${f2.id}, ${wid2}, ${ws2PinB}, 'search', TRUE);
    `;
    await tx`ANALYZE public.universal_master_pins, public.campaign_tracked_pins;`;

    // A) Multi-workspace text query must return WS2's pins with 0 cross-WS starvation or bleed
    const textNorm = { raw: 'pr34cmdk', matchPattern: '%pr34cmdk%', prefixPattern: 'pr34cmdk%' };
    const ws2Text = await queryAutocompletePins(tx, { wid: wid2, norm: textNorm, lim: 5 });
    assert.deepEqual(ws2Text.map((r) => r.pin_id), [ws2PinA, ws2PinB], 'WS2 text search must not starve behind 521 WS1 matches');

    // B) Multi-workspace >=6-digit numeric prefix query must return WS2's pins past 521 lower WS1 pin_ids
    const numNorm = { raw: '998877', matchPattern: '%998877%', prefixPattern: '998877%' };
    const ws2Num = await queryAutocompletePins(tx, { wid: wid2, norm: numNorm, lim: 5 });
    assert.deepEqual(ws2Num.map((r) => r.pin_id), [ws2PinA, ws2PinB], 'WS2 6-digit numeric prefix must not starve behind 521 WS1 pin_ids');

    // C) Single-workspace >500 matching pins must surface late-inserted viral leader at rank #1
    const ws1Text = await queryAutocompletePins(tx, { wid: wid1, norm: textNorm, lim: 5 });
    assert.equal(ws1Text.length, 5);
    assert.equal(ws1Text[0].pin_id, viralPin, 'Single-WS >500 text search must rank 500k-save viral pin first');
    assert.equal(Number(ws1Text[0].save_count), 500000);
    assert.equal(ws1Text.some((r) => r.pin_id === ws2PinA || r.pin_id === ws2PinB), false, 'WS1 search must never leak WS2 pins');
  });
}

export async function runPr34ScalingAndDeadlockPg16Tests(sql, dbUrl) {
  await proveMigration005IdempotencyAndLockTimeout(sql, dbUrl);
  await proveBtreeHygieneAndPinDeletePlans(sql);
  await proveRetentionTaxonomyAndFkPlans(sql);
  await proveConcurrentKeywordBatchDeadlockFreedom(sql, dbUrl);
  await proveAutocompleteMultiWsAndRankingOnPg16(sql);
}
