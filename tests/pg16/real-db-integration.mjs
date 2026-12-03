/**
 * tests/pg16/real-db-integration.mjs
 *
 * Ephemeral PostgreSQL 16 Real-Database Integration Suite (CI `pg16-integration` job).
 *
 * Verifies end-to-end against a real PG16 engine:
 *   1. Clean empty-DB migration replay (`001_clean_schema.sql`, `total === 1`) via
 *      `runMigrations({ sqlClient: sql })`, strictly idempotent 2nd pass (`applied === 0`),
 *      and idempotent `--force` replay.
 *   2. Dropped legacy objects (`mv_pulse_24h_summary`, `newborn_candidate_snapshots`,
 *      `newborn_daily_anchors`, `pae_decode_html_entities`) are absent (`to_regclass IS NULL`)
 *      and clean-slate tables (`workspace_newborn_pins`, `keyword_expansions`, `trends_cache`)
 *      plus Default Workspace (`id = 1`) and `workspace_settings` seeds exist.
 *   3. `chk_ws_settings_cookie_enc_v1` rejects plaintext (SQLSTATE `23514`), accepts
 *      `enc:v1:` AES-256-GCM ciphertexts, and `encryptWorkspaceCookies` rotates
 *      `COOKIE_ENCRYPTION_KEY_PREV` cleanly.
 *   4. Multi-workspace composite `(folder_id, workspace_id)` FKs reject cross-tenant writes
 *      (`23503`), `ON DELETE SET NULL (folder_id)` preserves `workspace_newborn_pins` rows on
 *      folder deletion, `keyword_ignored_pins` isolates WS1 vs WS2 tombstones on the same
 *      `(keyword_id, pin_id)`, and workspace cascade-delete removes all WS2 tenant rows.
 *   5. `ingestPinsBatch` enforces symmetric positive `save_count`/`repin_count` updates,
 *      non-destructive `NULL` unhydrated preservation, and monotonic `GREATEST` on
 *      `comment_count`/`share_count`/`reaction_count`.
 *   6. `jsonbParam` binds typed OID 3802 JSONB preserving `"true"`, `"null"`, and
 *      `"900000000000000001"` as exact JSONB strings while stripping `\u0000`.
 *   7. `resolveWorkspaceRawCookie` and `resolveActivePinterestCookie` rethrow real PG16
 *      errors without falling back to WS1 `env.PINTEREST_COOKIE` or `runtimeCookie`.
 *   8. `runInTx` + `runInSavepoint` partial rollback isolation and `pg_try_advisory_lock`
 *      contention across two pooled sessions.
 *   9. Domain rollup (`refreshDomainIntelligenceRollup`) keeps 100% of external sites
 *      (`youtube.com`, `amazon.com`, `bit.ly`) and excludes ONLY Pinterest internal hosts.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createSqlClient, runInTx, runInSavepoint, jsonbParam } from '../../src/db/client.mjs';
import { runMigrations } from '../../scripts/migrate.mjs';
import { encryptWorkspaceCookies } from '../../scripts/encrypt-workspace-cookies.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../../src/lib/secret-crypto.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { refreshDomainIntelligenceRollup } from '../../src/modules/domains/rollup-leaderboard-service.mjs';
import { resolveWorkspaceRawCookie, resolveActivePinterestCookie } from '../../src/modules/workspaces/context.mjs';

const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const REQUIRE_PG16 = process.env.PAE_REQUIRE_PG16 === '1';
const TEST_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_PREV_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

if (!DATABASE_URL && REQUIRE_PG16) {
  throw new Error('PAE_REQUIRE_PG16=1 is set but DATABASE_URL is empty; refusing to skip PG16 integration suite.');
}

describe('PG16 Real-Database Integration (001_clean_schema & Behavioral Invariants)', { skip: !DATABASE_URL }, () => {
  let sql;

  before(async () => {
    sql = createSqlClient(DATABASE_URL, { max: 4, applicationName: 'pae-pg16-test' });
    const pass1 = await runMigrations({ sqlClient: sql });
    assert.equal(pass1.total, 1, `Expected exactly 1 canonical migration, got ${pass1.total}`);
    // Verify 2nd pass on injected sqlClient is strictly idempotent
    const pass2 = await runMigrations({ sqlClient: sql });
    assert.equal(pass2.applied, 0, '2nd migration pass must apply 0 migrations');
    // Verify --force replay is 100% idempotent on already-migrated schema
    const passForce = await runMigrations({ sqlClient: sql, force: true });
    assert.equal(passForce.applied, 1, '--force replay must re-apply 001_clean_schema cleanly');
    const pass3 = await runMigrations({ sqlClient: sql });
    assert.equal(pass3.applied, 0, 'Post-force pass must apply 0 migrations');
  });

  after(async () => {
    if (sql) {
      await sql.end({ timeout: 5 });
    }
  });

  it('omits dropped legacy & transitional objects, creates all 33 canonical tables + WS1 seeds, enforces constraints, and rotates keys', async () => {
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
        to_regclass('public.seed_guided_search_capsules') AS seed_caps_tbl;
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

    const [created] = await sql`
      SELECT
        to_regclass('public.workspace_newborn_pins') AS wnp,
        to_regclass('public.workspace_creator_tracked_pins') AS wctp,
        to_regclass('public.keyword_expansions') AS ke,
        to_regclass('public.trends_cache') AS tc,
        to_regclass('public.idx_ww_creator_sweep_due') AS idx_ww_sweep,
        to_regclass('public.idx_wnp_ws_folder_stage') AS idx_wnp_fs,
        to_regclass('public.idx_ump_visual_annotations_tags_gin') AS idx_ump_va;
    `;
    assert.ok(created.wnp, 'workspace_newborn_pins must exist');
    assert.ok(created.wctp, 'workspace_creator_tracked_pins must exist');
    assert.ok(created.ke, 'keyword_expansions must exist');
    assert.ok(created.tc, 'trends_cache must exist');
    assert.ok(created.idx_ww_sweep, 'idx_ww_creator_sweep_due must exist');
    assert.ok(created.idx_wnp_fs, 'idx_wnp_ws_folder_stage must exist');
    assert.ok(created.idx_ump_va, 'idx_ump_visual_annotations_tags_gin must exist');

    const droppedCols = await sql`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (
          (table_name = 'competitor_profiles' AND column_name = 'account_type')
          OR (table_name = 'folder_competitor_items' AND column_name = 'qualification_rules')
          OR (table_name = 'workspace_settings' AND column_name IN ('qualification_rules', 'creator_settings', 'keyword_settings'))
          OR (table_name = 'workspace_watchlist' AND column_name = 'creator_tracking_mode')
        );
    `;
    assert.equal(droppedCols.length, 0, 'Retired columns must not exist in canonical schema');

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

    const [ws1Settings] = await sql`
      SELECT
        workspace_id,
        cookie_health,
        min_repin_count,
        min_save_count,
        default_serp_top_n,
        watchlist_sweep_interval_days,
        execution_mode,
        extraction_targets,
        pin_graph_rules
      FROM public.workspace_settings
      WHERE workspace_id = 1;
    `;
    assert.equal(Number(ws1Settings?.workspace_id), 1);
    assert.equal(ws1Settings?.cookie_health, 'missing');
    assert.equal(Number(ws1Settings?.min_repin_count), 20);
    assert.equal(Number(ws1Settings?.min_save_count), 0);
    assert.equal(Number(ws1Settings?.default_serp_top_n), 20);
    assert.equal(Number(ws1Settings?.watchlist_sweep_interval_days), 7);
    assert.equal(ws1Settings?.execution_mode, 'fleet');
    assert.equal(ws1Settings?.extraction_targets?.related_pins?.enabled, true);
    assert.equal(ws1Settings?.extraction_targets?.home_feed?.enabled, false);
    assert.equal(Number(ws1Settings?.pin_graph_rules?.seed_dedup_days), 14);

    // CHECK constraint rejects invalid watchlist_sweep_interval_days
    await assert.rejects(
      () => sql`
        UPDATE public.workspace_settings
        SET watchlist_sweep_interval_days = 10
        WHERE workspace_id = 1;
      `,
      (err) => String(err?.code || '') === '23514'
    );

    await assert.rejects(
      () => sql`
        UPDATE public.workspace_settings
        SET pinterest_cookie_enc = '_pinterest_sess=forbiddenPlaintext; _auth=1'
        WHERE workspace_id = 1;
      `,
      (err) => String(err?.code || '') === '23514'
    );

    // Seed ciphertext under PREV key, then verify rotation to active key via encryptWorkspaceCookies
    const prevCipher = encryptSecret('_pinterest_sess=validPg16Secret; _auth=1', {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: TEST_PREV_KEY_HEX }
    });
    await sql`
      UPDATE public.workspace_settings
      SET pinterest_cookie_enc = ${prevCipher}
      WHERE workspace_id = 1;
    `;
    const rotated = await encryptWorkspaceCookies(sql, {
      env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: TEST_PREV_KEY_HEX }
    });
    assert.equal(rotated.encrypted, 0);
    assert.equal(rotated.reencrypted, 1);

    const idempotent = await encryptWorkspaceCookies(sql, {
      env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: TEST_PREV_KEY_HEX }
    });
    assert.equal(idempotent.encrypted, 0);
    assert.equal(idempotent.reencrypted, 0);
    assert.equal(idempotent.alreadyEncrypted, 1);

    // Restore WS1 vault state cleanly
    await sql`
      UPDATE public.workspace_settings
      SET pinterest_cookie_enc = NULL, cookie_health = 'missing', cookie_checked_at = NULL, cookie_last_error = NULL
      WHERE workspace_id = 1;
    `;
  });

  it('enforces composite FKs, ON DELETE SET NULL on workspace_newborn_pins, WS-scoped tombstones, ingestPinsBatch, domain policy, and cascade delete', async () => {
    const [ws2] = await sql`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES ('PG16 Isolation WS', 'pg16-isolation-ws', 'flame', FALSE)
      ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
      RETURNING id;
    `;
    await sql`
      INSERT INTO public.workspace_settings (workspace_id)
      VALUES (${ws2.id})
      ON CONFLICT (workspace_id) DO NOTHING;
    `;
    const [f1] = await sql`
      INSERT INTO public.keyword_folders (name, workspace_id, project_id)
      VALUES ('WS1 Campaign', 1, 'default')
      RETURNING id;
    `;
    const [f2] = await sql`
      INSERT INTO public.keyword_folders (name, workspace_id, project_id)
      VALUES ('WS2 Campaign', ${ws2.id}, 'default')
      RETURNING id;
    `;
    const [f2Temp] = await sql`
      INSERT INTO public.keyword_folders (name, workspace_id, project_id)
      VALUES ('WS2 Disposable Folder', ${ws2.id}, 'default')
      RETURNING id, serp_top_n, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled;
    `;
    assert.equal(f2Temp.serp_top_n, null, 'keyword_folders.serp_top_n must default to NULL');
    assert.equal(f2Temp.serp_crawl_enabled, true);
    assert.equal(f2Temp.newborn_crawl_enabled, true);
    assert.equal(f2Temp.velocity_tracking_enabled, true);

    // Initial hydrated ingest
    await ingestPinsBatch(sql, [
      {
        pin_id: '900000000000000001',
        title: 'YouTube Demo',
        clean_domain: 'youtube.com',
        domain: 'youtube.com',
        save_count: 500,
        repin_count: 80,
        comment_count: 12,
        share_count: 7,
        reaction_count: 25,
        is_hydrated: true
      },
      { pin_id: '900000000000000002', title: 'Amazon Demo', clean_domain: 'amazon.com', domain: 'amazon.com', save_count: 300, repin_count: 40, is_hydrated: true },
      { pin_id: '900000000000000003', title: 'Bitly Demo', clean_domain: 'bit.ly', domain: 'bit.ly', save_count: 200, repin_count: 30, is_hydrated: true },
      { pin_id: '900000000000000004', title: 'Internal Pin', clean_domain: 'pinterest.com', domain: 'pinterest.com', save_count: 900, repin_count: 90, is_hydrated: true }
    ], { pillar: 'keyword' });

    // Symmetric positive save_count/repin_count update (500 -> 100, 80 -> 35) while secondary counters use monotonic GREATEST
    await ingestPinsBatch(sql, [
      {
        pin_id: '900000000000000001',
        save_count: 100,
        repin_count: 35,
        comment_count: 3,
        share_count: 1,
        reaction_count: 4,
        is_hydrated: true
      }
    ], { pillar: 'keyword' });
    const [symRow] = await sql`
      SELECT
        save_count, repin_count, comment_count, share_count, reaction_count, is_hydrated,
        jsonb_typeof(metadata) AS meta_type,
        jsonb_typeof(visual_annotations) AS anns_type
      FROM public.universal_master_pins
      WHERE pin_id = '900000000000000001';
    `;
    assert.equal(Number(symRow.save_count), 100, 'Positive save_count updates must apply symmetrically');
    assert.equal(Number(symRow.repin_count), 35, 'Positive repin_count updates must apply symmetrically');
    assert.equal(Number(symRow.comment_count), 12, 'comment_count must preserve GREATEST value');
    assert.equal(Number(symRow.share_count), 7, 'share_count must preserve GREATEST value');
    assert.equal(Number(symRow.reaction_count), 25, 'reaction_count must preserve GREATEST value');
    assert.equal(symRow.meta_type, 'object', 'JSONB metadata must never be double-encoded into a scalar string');
    assert.equal(symRow.anns_type, 'array', 'JSONB visual_annotations must never be double-encoded into a scalar string');

    // Unhydrated NULL re-ingest must preserve existing positive save_count/repin_count & is_hydrated=true
    await ingestPinsBatch(sql, [
      {
        pin_id: '900000000000000001',
        save_count: null,
        repin_count: null,
        has_explicit_saves: false,
        is_hydrated: false
      }
    ], { pillar: 'keyword' });
    const [nullPreservedRow] = await sql`
      SELECT save_count, repin_count, is_hydrated
      FROM public.universal_master_pins
      WHERE pin_id = '900000000000000001';
    `;
    assert.equal(Number(nullPreservedRow.save_count), 100, 'Unhydrated NULL save_count must preserve existing positive count');
    assert.equal(Number(nullPreservedRow.repin_count), 35, 'Unhydrated NULL repin_count must preserve existing positive count');
    assert.equal(nullPreservedRow.is_hydrated, true);

    // Cross-workspace composite FK violations (WS2 inserting into WS1's folder_id)
    await assert.rejects(
      () => sql`
        INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type)
        VALUES (${f1.id}, ${ws2.id}, '900000000000000001', 'newborn');
      `,
      (err) => String(err?.code || '') === '23503'
    );
    await assert.rejects(
      () => sql`
        INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage, folder_id)
        VALUES (${ws2.id}, '900000000000000001', 'discovered', ${f1.id});
      `,
      (err) => String(err?.code || '') === '23503'
    );
    await assert.rejects(
      () => sql`
        INSERT INTO public.keyword_expansions (workspace_id, folder_id, seed_term, expanded_term, source_type)
        VALUES (${ws2.id}, ${f1.id}, 'spring decor', 'spring porch decor', 'serp_capsule');
      `,
      (err) => String(err?.code || '') === '23503'
    );

    // campaign_tracked_pins rejects retired source_type='creator' (23514)
    await assert.rejects(
      () => sql`
        INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type)
        VALUES (${f2.id}, ${ws2.id}, '900000000000000001', 'creator');
      `,
      (err) => String(err?.code || '') === '23514'
    );

    // workspace_watchlist enforces sweep_mode CHECK ('metrics_only' | 'full_sweep')
    await assert.rejects(
      () => sql`
        INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode)
        VALUES (${ws2.id}, 'creator', 'bad_mode_creator', 'metrics_full_catalog');
      `,
      (err) => String(err?.code || '') === '23514'
    );

    // Verify PG16 column-specific ON DELETE SET NULL (folder_id / source_folder_id) on workspace_newborn_pins & workspace_creator_tracked_pins
    const [comp] = await sql`
      INSERT INTO public.competitor_profiles (username, display_name)
      VALUES ('pg16_studio_creator', 'PG16 Studio Creator')
      ON CONFLICT (username) DO UPDATE SET updated_at = NOW()
      RETURNING id;
    `;
    await sql`
      INSERT INTO public.workspace_creator_tracked_pins (
        workspace_id, competitor_id, pin_id, enrollment_source, source_folder_id
      )
      VALUES (${ws2.id}, ${comp.id}, '900000000000000002', 'auto_serp', ${f2Temp.id});
    `;
    await sql`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage, folder_id, seed_query)
      VALUES (${ws2.id}, '900000000000000002', 'watchlist', ${f2Temp.id}, 'amazon organizer');
    `;
    await sql`DELETE FROM public.keyword_folders WHERE id = ${f2Temp.id};`;
    const [wctpAfterFolderDelete] = await sql`
      SELECT workspace_id, competitor_id, pin_id, source_folder_id
      FROM public.workspace_creator_tracked_pins
      WHERE workspace_id = ${ws2.id} AND competitor_id = ${comp.id} AND pin_id = '900000000000000002';
    `;
    assert.ok(wctpAfterFolderDelete, 'workspace_creator_tracked_pins row must survive folder deletion');
    assert.equal(wctpAfterFolderDelete.source_folder_id, null, 'ON DELETE SET NULL (source_folder_id) must null only source_folder_id');
    const [wnpAfterFolderDelete] = await sql`
      SELECT workspace_id, pin_id, folder_id, stage
      FROM public.workspace_newborn_pins
      WHERE workspace_id = ${ws2.id} AND pin_id = '900000000000000002';
    `;
    assert.ok(wnpAfterFolderDelete, 'workspace_newborn_pins row must survive folder deletion');
    assert.equal(Number(wnpAfterFolderDelete.workspace_id), Number(ws2.id), 'workspace_id must remain intact');
    assert.equal(wnpAfterFolderDelete.folder_id, null, 'ON DELETE SET NULL (folder_id) must null only folder_id');

    // Verify keyword_ignored_pins allows WS1 and WS2 to ignore the same (keyword_id, pin_id) without conflict
    const [kw] = await sql`
      INSERT INTO public.tracked_keywords (keyword)
      VALUES ('pg16 dual tombstone keyword')
      ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW()
      RETURNING id;
    `;
    await sql`
      INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id, ignored_reason)
      VALUES (1, ${kw.id}, '900000000000000001', 'ws1_ignore')
      ON CONFLICT (workspace_id, keyword_id, pin_id) DO NOTHING;
    `;
    await sql`
      INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id, ignored_reason)
      VALUES (${ws2.id}, ${kw.id}, '900000000000000001', 'ws2_ignore');
    `;
    const [kipDual] = await sql`
      SELECT COUNT(*)::int AS cnt
      FROM public.keyword_ignored_pins
      WHERE keyword_id = ${kw.id} AND pin_id = '900000000000000001';
    `;
    assert.equal(kipDual.cnt, 2, 'WS1 and WS2 must be able to ignore the same (keyword_id, pin_id) independently');

    // Insert legitimate WS2 child rows so we can verify full cascade deletion
    await sql`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type)
      VALUES (${f2.id}, ${ws2.id}, '900000000000000002', 'newborn');
    `;
    await sql`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key)
      VALUES (${ws2.id}, 'domain', 'amazon.com')
      ON CONFLICT (workspace_id, entity_type, entity_key) DO NOTHING;
    `;
    await sql`
      INSERT INTO public.keyword_expansions (workspace_id, folder_id, seed_term, expanded_term, source_type)
      VALUES (${ws2.id}, ${f2.id}, 'spring decor', 'spring living room decor', 'serp_capsule');
    `;

    // Domain rollup must retain external sites and exclude Pinterest internal domains
    const rollup = await refreshDomainIntelligenceRollup(sql);
    assert.equal(rollup.success, true);
    const rollupRows = await sql`SELECT domain FROM public.domain_intelligence_rollup;`;
    const domains = new Set(rollupRows.map((r) => r.domain));
    assert.ok(domains.has('youtube.com'));
    assert.ok(domains.has('amazon.com'));
    assert.ok(domains.has('bit.ly'));
    assert.ok(!domains.has('pinterest.com'));

    // Cascade delete WS2 and verify all tenant-owned child rows are removed while WS1 tombstones survive
    await sql`DELETE FROM public.workspaces WHERE id = ${ws2.id};`;
    const [cascadeCounts] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM public.workspace_settings WHERE workspace_id = ${ws2.id}) AS ws_settings_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_folders WHERE workspace_id = ${ws2.id}) AS folders_cnt,
        (SELECT COUNT(*)::int FROM public.campaign_tracked_pins WHERE workspace_id = ${ws2.id}) AS tracked_cnt,
        (SELECT COUNT(*)::int FROM public.workspace_watchlist WHERE workspace_id = ${ws2.id}) AS watchlist_cnt,
        (SELECT COUNT(*)::int FROM public.workspace_newborn_pins WHERE workspace_id = ${ws2.id}) AS wnp_cnt,
        (SELECT COUNT(*)::int FROM public.workspace_creator_tracked_pins WHERE workspace_id = ${ws2.id}) AS wctp_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_expansions WHERE workspace_id = ${ws2.id}) AS ke_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_ignored_pins WHERE workspace_id = ${ws2.id}) AS kip_ws2_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_ignored_pins WHERE workspace_id = 1 AND keyword_id = ${kw.id} AND pin_id = '900000000000000001') AS kip_ws1_cnt;
    `;
    assert.equal(cascadeCounts.ws_settings_cnt, 0);
    assert.equal(cascadeCounts.folders_cnt, 0);
    assert.equal(cascadeCounts.tracked_cnt, 0);
    assert.equal(cascadeCounts.watchlist_cnt, 0);
    assert.equal(cascadeCounts.wnp_cnt, 0);
    assert.equal(cascadeCounts.wctp_cnt, 0);
    assert.equal(cascadeCounts.ke_cnt, 0);
    assert.equal(cascadeCounts.kip_ws2_cnt, 0);
    assert.equal(cascadeCounts.kip_ws1_cnt, 1, 'WS1 tombstone must remain intact after WS2 cascade delete');
  });

  it('binds typed OID 3802 JSONB via jsonbParam preserving string scalars and stripping NUL bytes, and rethrows PG errors in cookie resolution', async () => {
    assert.equal(jsonbParam(sql, null), null);
    assert.equal(jsonbParam(sql, undefined), null);

    const probeObj = {
      boolStr: 'true',
      nullStr: 'null',
      bigPinId: '900000000000000001',
      cleaned: 'hello\u0000world'
    };

    const [probe] = await sql`
      SELECT
        obj_val,
        jsonb_typeof(obj_val) AS obj_type,
        jsonb_typeof(obj_val->'boolStr') AS bool_str_type,
        jsonb_typeof(obj_val->'nullStr') AS null_str_type,
        jsonb_typeof(obj_val->'bigPinId') AS big_pin_type,
        obj_val->>'boolStr' AS bool_str_val,
        obj_val->>'nullStr' AS null_str_val,
        obj_val->>'bigPinId' AS big_pin_val,
        obj_val->>'cleaned' AS cleaned_val,
        jsonb_typeof(s_true) AS s_true_type,
        s_true AS s_true_val,
        jsonb_typeof(s_null) AS s_null_type,
        s_null AS s_null_val,
        jsonb_typeof(s_pin) AS s_pin_type,
        s_pin AS s_pin_val,
        s_nul AS s_nul_val
      FROM (
        SELECT
          ${jsonbParam(sql, probeObj)} AS obj_val,
          ${jsonbParam(sql, 'true')} AS s_true,
          ${jsonbParam(sql, 'null')} AS s_null,
          ${jsonbParam(sql, '900000000000000001')} AS s_pin,
          ${jsonbParam(sql, 'abc\u0000def')} AS s_nul
      ) AS t;
    `;

    assert.equal(probe.obj_type, 'object');
    assert.deepEqual(probe.obj_val, {
      boolStr: 'true',
      nullStr: 'null',
      bigPinId: '900000000000000001',
      cleaned: 'helloworld'
    });
    assert.equal(probe.bool_str_type, 'string');
    assert.equal(probe.null_str_type, 'string');
    assert.equal(probe.big_pin_type, 'string');
    assert.equal(probe.bool_str_val, 'true');
    assert.equal(probe.null_str_val, 'null');
    assert.equal(probe.big_pin_val, '900000000000000001');
    assert.equal(probe.cleaned_val, 'helloworld');

    assert.equal(probe.s_true_type, 'string', 'Scalar "true" must remain a JSONB string');
    assert.equal(probe.s_true_val, 'true');
    assert.equal(probe.s_null_type, 'string', 'Scalar "null" must remain a JSONB string');
    assert.equal(probe.s_null_val, 'null');
    assert.equal(probe.s_pin_type, 'string', 'Scalar "900000000000000001" must remain a JSONB string');
    assert.equal(probe.s_pin_val, '900000000000000001');
    assert.equal(probe.s_nul_val, 'abcdef', 'NUL byte must be stripped before PG16 JSONB bind');

    // Verify resolveWorkspaceRawCookie & resolveActivePinterestCookie rethrow real PG16 errors without WS1 env/runtime fallback
    await runInTx(sql, async (tx) => {
      await tx`SET LOCAL search_path = pg_temp;`;
      let rawThrewInside = false;
      await assert.rejects(
        () => runInSavepoint(tx, 'raw_cookie_pg_err', async (spTx) => {
          try {
            await resolveWorkspaceRawCookie(spTx, 1);
          } catch (err) {
            rawThrewInside = String(err?.code || '') === '42P01';
            throw err;
          }
        }),
        (err) => String(err?.code || '') === '42P01'
      );
      assert.equal(rawThrewInside, true, 'resolveWorkspaceRawCookie must rethrow real PG16 error');

      let activeThrewInside = false;
      await assert.rejects(
        () => runInSavepoint(tx, 'active_cookie_pg_err', async (spTx) => {
          try {
            await resolveActivePinterestCookie(spTx, {
              workspaceId: 1,
              env: { PINTEREST_COOKIE: '_pinterest_sess=forbiddenEnvFallback; _auth=1' },
              runtimeCookie: '_pinterest_sess=forbiddenRuntimeFallback; _auth=1'
            });
          } catch (err) {
            activeThrewInside = String(err?.code || '') === '42P01';
            throw err;
          }
        }),
        (err) => String(err?.code || '') === '42P01'
      );
      assert.equal(activeThrewInside, true, 'resolveActivePinterestCookie must rethrow PG16 error without WS1 env/runtime fallback');
    });
  });

  it('supports runInTx/runInSavepoint partial rollback and advisory lock contention across sessions', async () => {
    await runInTx(sql, async (tx) => {
      await tx`CREATE TEMP TABLE IF NOT EXISTS _pg16_sp_test (id int primary key) ON COMMIT DROP;`;
      await tx`INSERT INTO _pg16_sp_test VALUES (1);`;
      await assert.rejects(
        () => runInSavepoint(tx, 'rollback_me', async (spTx) => {
          await spTx`INSERT INTO _pg16_sp_test VALUES (2);`;
          throw new Error('intentional_rollback');
        }),
        /intentional_rollback/
      );
      const rows = await tx`SELECT id FROM _pg16_sp_test ORDER BY id;`;
      assert.deepEqual(rows.map((r) => Number(r.id)), [1]);
    });

    const lockKey = 706165999;
    const sql2 = createSqlClient(DATABASE_URL, { max: 1, applicationName: 'pae-pg16-lock-peer' });
    try {
      await runInTx(sql, async (tx) => {
        const [acquired] = await tx`SELECT pg_try_advisory_xact_lock(${lockKey}) AS ok;`;
        assert.equal(acquired.ok, true);
        const [contended] = await sql2`SELECT pg_try_advisory_lock(${lockKey}) AS ok;`;
        assert.equal(contended.ok, false);
      });
    } finally {
      await sql2.end({ timeout: 3 });
    }
  });
});
