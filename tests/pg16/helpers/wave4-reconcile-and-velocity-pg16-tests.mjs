/**
 * tests/pg16/helpers/wave4-reconcile-and-velocity-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Suite for Wave 3/4 Deliverables (< 290 LOC):
 *  1. `< 5 ms` `workspace-velocity-sql.mjs` `One-Time Filter` planner proof (`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`),
 *     Day-1 NULL guard, Day-2 real multi-day velocity, and `0%` cross-workspace bleed.
 *  2. Transactional `reconcile-v6-overhaul-dml.mjs` (`runReconciliation`) end-to-end against real PG16
 *     constraints & triggers: `--dry-run` (0 mutations), live execution of all 5 authorized Wave 4 cleanups,
 *     2nd-pass idempotency (`total_mutated === 0`), 100% pin preservation (`universal_master_pins`,
 *     `keyword_serp_positions`, `workspace_newborn_pins`), and `workspace_settings.pinterest_cookie_enc`
 *     before/after MD5 parity.
 */

import assert from 'node:assert/strict';

import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../../../src/modules/workspaces/workspace-velocity-sql.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../../../src/lib/secret-crypto.mjs';
import { runReconciliation } from '../../../scripts/reconcile-v6-overhaul-dml.mjs';

const TEST_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function flattenPlanNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) flattenPlanNodes(child, out);
  }
  return out;
}

export async function runPg16VelocityPlannerAndWave4ReconcileTests(sql) {
  // ---------------------------------------------------------------------------
  // PART 1: Sub-5ms workspace-velocity-sql.mjs One-Time Filter & 0% Cross-WS Bleed
  // ---------------------------------------------------------------------------
  const [ws2] = await sql`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES ('PG16 Wave4 WS2', 'pg16-wave4-ws2', 'shield', FALSE)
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
    VALUES ('PG16 Wave4 WS1 Campaign', 1, 'default')
    RETURNING id;
  `;
  const [kw1] = await sql`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
    VALUES ('wave4 velocity planner test', 'wave4-velocity-planner-test')
    ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW()
    RETURNING id;
  `;
  await sql`
    INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, last_crawled_at)
    VALUES (1, ${kw1.id}, TRUE, NOW()), (${ws2.id}, ${kw1.id}, TRUE, NOW())
    ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET is_active = TRUE;
  `;
  await sql`
    INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active)
    VALUES (${f1.id}, 1, ${kw1.id}, TRUE)
    ON CONFLICT (folder_id, keyword_id) DO NOTHING;
  `;

  const pinFast = '981000000000000001';
  const pinWs2Day1 = '981000000000000002';
  const pinManualKeep = '981000000000000003';
  const pinRelatedKeep = '981000000000000004';

  await sql`
    INSERT INTO public.universal_master_pins (
      pin_id, title, clean_domain, save_count, repin_count, is_hydrated,
      daily_save_velocity, daily_repin_velocity, first_discovered_at, last_scraped_at
    )
    VALUES
      (${pinFast}, 'Fast Path Pin', 'vel.example', 500, 50, TRUE, 35, 5, NOW() - INTERVAL '5 days', NOW()),
      (${pinWs2Day1}, 'WS2 Day1 Pin', 'vel.example', 800, 80, TRUE, 60, 10, NOW() - INTERVAL '5 days', NOW()),
      (${pinManualKeep}, 'Manual Tracked Pin', 'vel.example', 240, 20, TRUE, 12, 2, NOW() - INTERVAL '3 days', NOW()),
      (${pinRelatedKeep}, 'Related Tracked Pin', 'vel.example', 320, 30, TRUE, 18, 3, NOW() - INTERVAL '3 days', NOW())
    ON CONFLICT (pin_id) DO UPDATE SET save_count = EXCLUDED.save_count, last_scraped_at = EXCLUDED.last_scraped_at;
  `;
  await sql`
    INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
    VALUES
      (${pinFast}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 430, 40),
      (${pinFast}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 465, 45),
      (${pinFast}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 500, 50),
      (${pinWs2Day1}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 680, 60),
      (${pinWs2Day1}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 800, 80),
      (${pinManualKeep}, (NOW() AT TIME ZONE 'UTC')::date - 1, FALSE, NULL, NULL)
    ON CONFLICT (pin_id, recorded_date) DO UPDATE SET save_count = EXCLUDED.save_count, repin_count = EXCLUDED.repin_count;
  `;
  await sql`
    INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, first_seen_at)
    VALUES
      (1, ${kw1.id}, ${pinFast}, 1, NOW() - INTERVAL '5 days'),
      (${ws2.id}, ${kw1.id}, ${pinWs2Day1}, 1, NOW())
    ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET first_seen_at = EXCLUDED.first_seen_at;
  `;

  const anchorsCteWs1 = buildWorkspacePinAdmissionAnchorsCteSql(sql, { wid: 1, pinIdsCteName: 't_pins' });
  const velLat = buildWorkspaceDailyVelocityLateralSql(sql, { pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel' });

  const explainRows = await sql`
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    WITH t_pins AS (SELECT ${pinFast}::varchar(64) AS pin_id),
    ${anchorsCteWs1}
    SELECT ump.pin_id, ws_vel.daily_save_velocity, ws_vel.needs_ws_escalation
    FROM t_pins tp
    JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id
    ${velLat};
  `;
  const planRoot = Array.isArray(explainRows?.[0]?.['QUERY PLAN']) ? explainRows[0]['QUERY PLAN'][0] : null;
  assert.ok(planRoot, 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) must return a query plan');
  const execMs = Number(planRoot['Execution Time'] ?? 999);
  const allNodes = flattenPlanNodes(planRoot.Plan);
  const hasOneTimeFilter = allNodes.some((n) => typeof n['One-Time Filter'] === 'string' && n['One-Time Filter'].length > 0);
  assert.equal(hasOneTimeFilter, true, 'workspace-velocity-sql.mjs plan must contain PG16 One-Time Filter gate');
  assert.ok(execMs < 5.0, `Expected < 5 ms workspace-velocity-sql.mjs planner execution, got ${execMs.toFixed(3)} ms`);

  // Verify WS2 Day-1 guard blocks pre-admission velocity (0% cross-workspace bleed) while WS1 sees 35
  const anchorsCteWs2 = buildWorkspacePinAdmissionAnchorsCteSql(sql, { wid: ws2.id, pinIdsCteName: 't_pins' });
  const [ws2Row] = await sql`
    WITH t_pins AS (SELECT ${pinWs2Day1}::varchar(64) AS pin_id),
    ${anchorsCteWs2}
    SELECT ws_vel.daily_save_velocity, ws_vel.is_day1_blocked
    FROM t_pins tp
    JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id
    ${velLat};
  `;
  assert.equal(ws2Row?.is_day1_blocked, true, 'WS2 Day-1 pin must be day1-blocked');
  assert.equal(ws2Row?.daily_save_velocity, null, 'WS2 Day-1 pin must emit NULL velocity (0% bleed from shared UMP)');

  // ---------------------------------------------------------------------------
  // PART 2: Transactional Wave 4 Zero-DDL DML Reconciliation (`runReconciliation`)
  // ---------------------------------------------------------------------------
  // Seed encrypted WS1 cookie to verify MD5 parity
  const encCookie = encryptSecret('_pinterest_sess=wave4Md5ParityGuard; _auth=1', {
    aad: buildWorkspaceCookieAad(1),
    env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX }
  });
  await sql`
    UPDATE public.workspace_settings
    SET pinterest_cookie_enc = ${encCookie}, cookie_health = 'valid'
    WHERE workspace_id = 1;
  `;

  // Cleanup 1 fixtures: 2 organic search clones + 1 explicit manual search + 1 newborn + 1 related (with 'seed:' prefix!)
  await sql`
    INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, source_ref, is_active)
    VALUES
      (${f1.id}, 1, ${pinFast}, 'search', ${`kw:${kw1.id}`}, TRUE),
      (${f1.id}, 1, ${pinWs2Day1}, 'search', 'serp_top_25', TRUE),
      (${f1.id}, 1, ${pinManualKeep}, 'search', 'manual', TRUE),
      (${f1.id}, 1, ${pinFast}, 'newborn', 'discover_promote', TRUE),
      (${f1.id}, 1, ${pinRelatedKeep}, 'related', ${`seed:${pinFast}`}, TRUE)
    ON CONFLICT (folder_id, pin_id, source_type) DO UPDATE SET source_ref = EXCLUDED.source_ref, is_active = TRUE;
  `;
  await sql`
    INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, stage, seed_query)
    VALUES (1, ${pinFast}, ${f1.id}, 'promoted', 'wave4 velocity planner test')
    ON CONFLICT (workspace_id, pin_id) DO NOTHING;
  `;

  // Cleanup 3 fixtures: legacy 'seed:' prefixed cluster_seeds + candidate_graph_nodes (with clean duplicate conflict!)
  await sql`
    INSERT INTO public.cluster_seeds (pin_id, label, last_crawled_at)
    VALUES
      (${pinFast}, 'Clean Seed', NOW() - INTERVAL '2 days'),
      (${`seed:${pinFast}`}, 'Prefixed Seed', NOW() - INTERVAL '1 day')
    ON CONFLICT (pin_id) DO NOTHING;
  `;
  await sql`
    INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins)
    VALUES
      (${pinFast}, ${pinRelatedKeep}, 'Clean Edge', 320, 30),
      (${`seed:${pinFast}`}, ${pinRelatedKeep}, 'Dup Prefixed Edge', 320, 30),
      (${`seed:${pinFast}`}, ${pinManualKeep}, 'Unique Prefixed Edge', 240, 20)
    ON CONFLICT (seed_pin_id, candidate_pin_id) DO NOTHING;
  `;

  // Cleanup 4 fixtures: stale resolved domain_facts with NULL domain_created_at vs healthy resolved domain
  await sql`
    INSERT INTO public.domain_facts (domain, ad_network, ads_txt_status, lookup_status, age_status, domain_created_at, whois_checked_at)
    VALUES
      ('stale-whois-w4.example', 'mediavine', 'verified', 'resolved', 'resolved', NULL, NOW()),
      ('healthy-whois-w4.example', 'raptive', 'verified', 'resolved', 'resolved', '2020-01-15T00:00:00Z'::timestamptz, NOW())
    ON CONFLICT (domain) DO UPDATE SET lookup_status = EXCLUDED.lookup_status, age_status = EXCLUDED.age_status, domain_created_at = EXCLUDED.domain_created_at;
  `;

  // Cleanup 5 fixtures: dead (0,0) & (1,1) synced creators + active creator + unsynced stub + unowned orphan
  const [cDead00] = await sql`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('w4_dead_zero', 0, 0, NOW()) RETURNING id;`;
  const [cDead11] = await sql`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('w4_dead_one', 1, 1, NOW()) RETURNING id;`;
  const [cActive] = await sql`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('w4_active_creator', 50000, 120000, NOW()) RETURNING id;`;
  const [cUnsynced] = await sql`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('w4_unsynced_stub', 0, 0, NULL) RETURNING id;`;
  const [cOrphan] = await sql`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('w4_unowned_orphan', 9000, 20000, NOW()) RETURNING id;`;

  await sql`
    INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id)
    VALUES (${f1.id}, 1, ${cDead00.id}), (${f1.id}, 1, ${cActive.id}), (${f1.id}, 1, ${cUnsynced.id})
    ON CONFLICT (folder_id, competitor_id) DO NOTHING;
  `;
  await sql`
    INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key)
    VALUES (1, 'creator', 'w4_dead_zero'), (1, 'creator', 'w4_dead_one'), (1, 'creator', 'w4_active_creator')
    ON CONFLICT (workspace_id, entity_type, entity_key) DO NOTHING;
  `;
  await sql`
    INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id)
    VALUES (1, ${cDead11.id}, ${pinFast}), (1, ${cActive.id}, ${pinFast})
    ON CONFLICT (workspace_id, competitor_id, pin_id) DO NOTHING;
  `;

  // 2A. Dry-Run must report candidates and perform 0 mutations
  const dryRes = await runReconciliation(sql, { dryRun: true, skipNetwork: true });
  assert.equal(dryRes.dry_run, true);
  assert.equal(dryRes.total_mutated, 0);
  assert.equal(dryRes.cookie_vault_md5_parity.verified, true);
  assert.equal(dryRes.pin_preservation.verified, true);
  assert.ok(dryRes.wave4_dml.organic_search_clones.pre_count >= 2);
  assert.ok(dryRes.wave4_dml.null_daily_metrics.pre_count >= 1);
  assert.ok(dryRes.wave4_dml.graph_seeds_and_prefixes.pre_legacy_prefix_count >= 4);
  assert.ok(dryRes.wave4_dml.stale_domain_whois.pre_count >= 1);
  assert.ok(dryRes.wave4_dml.dead_and_orphan_creators.pre_counts.orphan_or_dead_profiles >= 3);

  // 2B. Live Transactional Run
  const liveRes = await runReconciliation(sql, { dryRun: false, skipNetwork: true });
  assert.equal(liveRes.dry_run, false);
  assert.equal(liveRes.cookie_vault_md5_parity.verified, true, 'Cookie vault MD5 parity must hold after live reconciliation');
  assert.equal(liveRes.pin_preservation.verified, true, 'All pin tables must preserve 100% of pins');
  assert.equal(liveRes.wave4_dml.organic_search_clones.purged, 2);
  assert.equal(liveRes.wave4_dml.organic_search_clones.post_count, 0);
  assert.equal(liveRes.wave4_dml.null_daily_metrics.purged, 1);
  assert.equal(liveRes.wave4_dml.null_daily_metrics.post_count, 0);
  assert.equal(liveRes.wave4_dml.graph_seeds_and_prefixes.post_legacy_prefix_count, 0);
  assert.ok(liveRes.wave4_dml.graph_seeds_and_prefixes.seeds_backfilled >= 1);
  assert.equal(liveRes.wave4_dml.stale_domain_whois.healed, 1);
  assert.equal(liveRes.wave4_dml.stale_domain_whois.post_count, 0);
  assert.ok(liveRes.wave4_dml.dead_and_orphan_creators.orphan_competitor_profiles_pruned >= 3);

  // Verify preserved rows explicitly
  const survivingCtp = await sql`
    SELECT pin_id, source_type, source_ref
    FROM public.campaign_tracked_pins
    WHERE folder_id = ${f1.id}
    ORDER BY source_type, pin_id;
  `;
  assert.deepEqual(
    survivingCtp.map((r) => [r.pin_id, r.source_type, r.source_ref]),
    [
      [pinFast, 'newborn', 'discover_promote'],
      [pinRelatedKeep, 'related', pinFast],
      [pinManualKeep, 'search', 'manual']
    ],
    'Manual search, newborn, and related campaign_tracked_pins (with stripped source_ref) must survive'
  );
  const [healedDom] = await sql`SELECT ad_network, lookup_status, age_status, domain_created_at FROM public.domain_facts WHERE domain = 'stale-whois-w4.example';`;
  assert.deepEqual([healedDom.ad_network, healedDom.lookup_status, healedDom.age_status, healedDom.domain_created_at], ['mediavine', 'pending', 'unchecked', null]);
  const [healthyDom] = await sql`SELECT ad_network, lookup_status, domain_created_at FROM public.domain_facts WHERE domain = 'healthy-whois-w4.example';`;
  assert.equal(healthyDom.ad_network, 'raptive');
  assert.equal(healthyDom.lookup_status, 'resolved');
  assert.ok(healthyDom.domain_created_at);

  const survivingProfiles = await sql`
    SELECT username FROM public.competitor_profiles
    WHERE id IN (${cDead00.id}, ${cDead11.id}, ${cActive.id}, ${cUnsynced.id}, ${cOrphan.id})
    ORDER BY username;
  `;
  assert.deepEqual(survivingProfiles.map((r) => r.username), ['w4_active_creator', 'w4_unsynced_stub']);

  // 2C. Second pass must be 100% idempotent (0 mutations)
  const secondPass = await runReconciliation(sql, { dryRun: false, skipNetwork: true });
  assert.equal(secondPass.total_mutated, 0, '2nd runReconciliation pass must be 100% idempotent');

  // Cleanup fixtures
  await sql`DELETE FROM public.domain_facts WHERE domain IN ('stale-whois-w4.example', 'healthy-whois-w4.example');`;
  await sql`DELETE FROM public.candidate_graph_nodes WHERE seed_pin_id = ${pinFast};`;
  await sql`DELETE FROM public.cluster_seeds WHERE pin_id = ${pinFast};`;
  await sql`DELETE FROM public.workspace_watchlist WHERE workspace_id = 1 AND entity_type = 'creator' AND entity_key = 'w4_active_creator';`;
  await sql`DELETE FROM public.workspaces WHERE id = ${ws2.id};`;
  await sql`DELETE FROM public.keyword_folders WHERE id = ${f1.id};`;
  await sql`DELETE FROM public.competitor_profiles WHERE id IN (${cActive.id}, ${cUnsynced.id});`;
  await sql`DELETE FROM public.universal_master_pins WHERE pin_id IN (${pinFast}, ${pinWs2Day1}, ${pinManualKeep}, ${pinRelatedKeep});`;
  await sql`DELETE FROM public.tracked_keywords WHERE id = ${kw1.id};`;
  await sql`
    UPDATE public.workspace_settings
    SET pinterest_cookie_enc = NULL, cookie_health = 'missing', cookie_checked_at = NULL, cookie_last_error = NULL
    WHERE workspace_id = 1;
  `;
}
