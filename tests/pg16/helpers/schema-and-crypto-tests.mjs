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

const TEST_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_PREV_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

export async function runPg16SchemaAndCryptoTests(sql) {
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
}
