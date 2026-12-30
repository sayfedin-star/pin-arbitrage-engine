/**
 * tests/pg16/helpers/l11-strikes-autolink-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-A `SSOT-L11-A/B` & Stage-4 Autolink Unification (`<= 480 NL`):
 *  (a) Unified 3-strike gate across distinct UTC days for BOTH `removed_404` & `personal` with
 *      100% HOT updates (`n_tup_hot_upd === n_tup_upd`, 0 `metadata` writes) on Strikes 1–2
 *      against rows indexed by `idx_cp_verified_website_domain`.
 *  (b) `forceRefresh: true` (`mode=force_all`) selecting & self-healing `removed_404` rows (even with
 *      active `trends_cache` negative entries) while still excluding `'personal'` tombstones.
 *  (c) Warmed `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)` proving `Hash Join` over
 *      materialized `pin_handles` on 75-row `linkSpecificCreatorsToEligibleFoldersSql` AND `0`
 *      `SubPlan` nodes on `keywordIds`-scoped `linkEligibleCampaignCreatorsToFoldersSql` (plus
 *      strictly 1 evaluation of the 5-surface CTEs on write path).
 *  (d) `WS1 === WSN` isolation on `runCreatorMetricsFinalize`.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import {
  markCompetitorRemoved404,
  markExistingCreatorsPersonalChurn
} from '../../../src/modules/creators/competitors-seeds-repo.mjs';
import {
  linkEligibleCampaignCreatorsToFoldersSql,
  linkSpecificCreatorsToEligibleFoldersSql
} from '../../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import {
  upsertCreatorProfileNegCacheBatch,
  upsertCreatorNonBusinessCacheBatch
} from '../../../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { dismissCreatorInFolder } from '../../../src/modules/workspaces/creator-dismissals-sql.mjs';
import {
  buildCreatorProfileMetricRecord,
  collectDueCreatorMetricsUsernames,
  upsertCreatorProfileMetricsBatch
} from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import { runCreatorMetricsFinalize } from '../../../scripts/lib/creator-profile-metrics-links.mjs';
import {
  measurePg16CpuScale,
  assertExplainPerfLock,
  createExplainRecorder,
  runWarmedCapturedExplain
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_l11_pr15_rollback__');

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

async function createIsoWs(db, slug) {
  const [ws] = await db`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PR15 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await db`INSERT INTO public.workspace_settings (workspace_id, auto_track_serp_creators) VALUES (${ws.id}, TRUE);`;
  return Number(ws.id);
}

function findCteSubplan(planNode, cteName) {
  if (!planNode || typeof planNode !== 'object') return null;
  if (planNode['Subplan Name'] === `CTE ${cteName}`) return planNode;
  if (Array.isArray(planNode.Plans)) {
    for (const child of planNode.Plans) {
      const hit = findCteSubplan(child, cteName);
      if (hit) return hit;
    }
  }
  return null;
}

function planSubtreeHasNodeType(planNode, nodeType) {
  if (!planNode || typeof planNode !== 'object') return false;
  if (planNode['Node Type'] === nodeType) return true;
  if (Array.isArray(planNode.Plans)) {
    for (const child of planNode.Plans) {
      if (planSubtreeHasNodeType(child, nodeType)) return true;
    }
  }
  return false;
}

function flattenCapturedSqlText(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 10) return '';
  if (Array.isArray(node)) return node.map((x) => flattenCapturedSqlText(x, depth + 1)).join(' ');
  const parts = [];
  if (Array.isArray(node.strings)) parts.push(node.strings.join(' '));
  if (typeof node.text === 'string') parts.push(node.text);
  if (Array.isArray(node.values)) parts.push(flattenCapturedSqlText(node.values, depth + 1));
  if (Array.isArray(node.args)) parts.push(flattenCapturedSqlText(node.args, depth + 1));
  return parts.join(' ');
}

async function proveUnified3StrikeHotAndSelfHeal(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wsId = await createIsoWs(tx, `l11-st-${sfx}`);
    const [folder] = await tx`
      INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators)
      VALUES (${wsId}, 'PR15 L11 Folder', 'default', TRUE)
      RETURNING id;
    `;
    const verifiedMeta = { domain_verified: true, seed_marker: 'preserve_me' };
    const [cp404, cpPers, cpStayPers] = await tx`
      INSERT INTO public.competitor_profiles (
        username, display_name, website_url, monthly_reach, profile_views,
        profile_status, metadata, last_synced_at
      ) VALUES
        (${`pr15_404_${sfx}`}, 'Strike 404 Biz', 'https://hot-404.example.com', 120000, 240000, 'active', ${jsonbParam(tx, verifiedMeta)}, NOW()),
        (${`pr15_pers_${sfx}`}, 'Strike Pers Biz', 'https://hot-pers.example.com', 90000, 180000, 'active', ${jsonbParam(tx, verifiedMeta)}, NOW()),
        (${`pr15_stayp_${sfx}`}, 'Stay Personal', 'https://stay-p.example.com', 0, 0, 'personal', '{}'::jsonb, NOW())
      RETURNING id, username;
    `;
    const pinId = `99150${String(Date.now()).slice(-7)}001`;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, creator_username, title, save_count, is_hydrated, pin_status)
      VALUES (${pinId}, ${cp404.username}, 'PR15 L11 Pin', 250, TRUE, 'live');
    `;
    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active)
      VALUES (${folder.id}, ${wsId}, ${cp404.id}, TRUE), (${folder.id}, ${wsId}, ${cpPers.id}, TRUE), (${folder.id}, ${wsId}, ${cpStayPers.id}, TRUE);
    `;
    await tx`
      INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, is_active)
      VALUES (${wsId}, ${cp404.id}, ${pinId}, TRUE), (${wsId}, ${cpPers.id}, ${pinId}, TRUE);
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, is_paused)
      VALUES (${wsId}, 'creator', ${cp404.username}, FALSE), (${wsId}, 'creator', ${cpPers.username}, FALSE);
    `;

    const readCpXact = async () => (await tx`
      SELECT COALESCE(n_tup_upd, 0)::bigint AS upd, COALESCE(n_tup_hot_upd, 0)::bigint AS hot
      FROM pg_stat_xact_user_tables
      WHERE schemaname = 'public' AND relname = 'competitor_profiles';
    `)[0];

    const xBefore = await readCpXact();

    // Day 1 -> Strike 1 (0 destructive transition, 0 metadata write, 100% HOT)
    const r404D1 = await markCompetitorRemoved404(tx, { competitorIds: [cp404.id], httpStatus: 404, utcDateIso: '2026-12-20' });
    const rPersD1 = await markExistingCreatorsPersonalChurn(tx, [cpPers.id], { utcDateIso: '2026-12-20' });
    assert.deepEqual([r404D1.tombstoned_count, r404D1.strike_recorded_count], [0, 1]);
    assert.deepEqual([rPersD1.churned_count, rPersD1.unlinked_count, rPersD1.strike_recorded_count], [0, 0, 1]);

    // Same UTC day repeat -> 0 UPDATEs
    const xAfterD1 = await readCpXact();
    const r404Dup = await markCompetitorRemoved404(tx, { competitorIds: [cp404.id], httpStatus: 404, utcDateIso: '2026-12-20' });
    const rPersDup = await markExistingCreatorsPersonalChurn(tx, [cpPers.id], { utcDateIso: '2026-12-20' });
    const xAfterDup = await readCpXact();
    assert.deepEqual([r404Dup.same_day_skipped_ids, rPersDup.same_day_skipped_ids], [[Number(cp404.id)], [Number(cpPers.id)]]);
    assert.equal(Number(xAfterDup.upd) - Number(xAfterD1.upd), 0, 'Same-day duplicate must emit 0 tuple updates');

    // Day 2 -> Strike 2 (still active, 0 metadata write, 100% HOT)
    const r404D2 = await markCompetitorRemoved404(tx, { competitorIds: [cp404.id], httpStatus: 404, utcDateIso: '2026-12-21' });
    const rPersD2 = await markExistingCreatorsPersonalChurn(tx, [cpPers.id], { utcDateIso: '2026-12-21' });
    assert.deepEqual([r404D2.tombstoned_count, r404D2.strike_recorded_count], [0, 1]);
    assert.deepEqual([rPersD2.churned_count, rPersD2.strike_recorded_count], [0, 1]);

    const xAfterD2 = await readCpXact();
    const [updCount, hotCount] = [Number(xAfterD2.upd) - Number(xBefore.upd), Number(xAfterD2.hot) - Number(xBefore.hot)];
    assert.equal(updCount, 4, `Expected exactly 4 tuple updates across Day 1+2 for both creators, got ${updCount}`);
    assert.equal(hotCount, updCount, `Expected 100% HOT updates on Strikes 1-2 (upd=${updCount}, hot=${hotCount})`);

    const midRows = await tx`
      SELECT id, profile_status, deleted_at, dead_strike_count::int AS strikes, metadata
      FROM public.competitor_profiles
      WHERE id IN (${cp404.id}, ${cpPers.id})
      ORDER BY id ASC;
    `;
    for (const r of midRows) {
      assert.deepEqual([r.profile_status, r.deleted_at, r.strikes, r.metadata], ['active', null, 2, verifiedMeta]);
    }

    // Day 3 -> Strike 3 transitions BOTH removed_404 (preserving links) & personal (unlinking + deactivating + pausing)
    const r404D3 = await markCompetitorRemoved404(tx, { competitorIds: [cp404.id], httpStatus: 404, nowIso: '2026-12-22T02:00:00.000Z', utcDateIso: '2026-12-22' });
    const rPersD3 = await markExistingCreatorsPersonalChurn(tx, [cpPers.id], { utcDateIso: '2026-12-22' });
    assert.deepEqual([r404D3.tombstoned_count, r404D3.tombstoned_ids], [1, [Number(cp404.id)]]);
    assert.deepEqual([rPersD3.churned_count, rPersD3.unlinked_count, rPersD3.deactivated_pins_count, rPersD3.paused_watchlist_count], [1, 1, 1, 1]);

    const [d3Check] = await tx`
      SELECT
        (SELECT profile_status FROM public.competitor_profiles WHERE id = ${cp404.id}) AS st_404,
        (SELECT deleted_at IS NOT NULL FROM public.competitor_profiles WHERE id = ${cp404.id}) AS has_del_404,
        (SELECT metadata->>'http_status' FROM public.competitor_profiles WHERE id = ${cp404.id}) AS http_404,
        (SELECT COUNT(*)::int FROM public.folder_competitor_items WHERE competitor_id = ${cp404.id} AND is_active = TRUE) AS fci_404,
        (SELECT profile_status FROM public.competitor_profiles WHERE id = ${cpPers.id}) AS st_pers,
        (SELECT deleted_at FROM public.competitor_profiles WHERE id = ${cpPers.id}) AS del_pers,
        (SELECT COUNT(*)::int FROM public.folder_competitor_items WHERE competitor_id = ${cpPers.id}) AS fci_pers,
        (SELECT COUNT(*)::int FROM public.workspace_creator_tracked_pins WHERE competitor_id = ${cpPers.id} AND is_active = TRUE) AS wctp_pers,
        (SELECT is_paused FROM public.workspace_watchlist WHERE workspace_id = ${wsId} AND entity_type = 'creator' AND entity_key = ${cpPers.username}) AS wl_paused;
    `;
    assert.deepEqual(
      [d3Check.st_404, d3Check.has_del_404, d3Check.http_404, d3Check.fci_404, d3Check.st_pers, d3Check.del_pers, d3Check.fci_pers, d3Check.wctp_pers, d3Check.wl_paused],
      ['removed_404', true, '404', 1, 'personal', null, 0, 0, true]
    );

    // (b) mode=force_all (forceRefresh: true) selects & self-heals removed_404 even with active neg_cache + non_business cache, while excluding 'personal'
    await upsertCreatorProfileNegCacheBatch(tx, [{ username: cp404.username, status: 'not_found', ttlSeconds: 86400 }]);
    await upsertCreatorNonBusinessCacheBatch(tx, [{ handle: cp404.username, classification: 'not_found', is_personal_account: false, httpStatus: 404 }]);
    await tx`UPDATE public.competitor_profiles SET last_synced_at = NOW() - INTERVAL '48 hours' WHERE id IN (${cp404.id}, ${cpStayPers.id});`;

    const dueNormal = await collectDueCreatorMetricsUsernames(tx, { workspaceId: wsId, folderId: folder.id, forceAll: false });
    assert.equal(dueNormal.includes(cp404.username), false, 'Routine due sweep must exclude removed_404');
    assert.equal(dueNormal.includes(cpStayPers.username), false, 'Routine due sweep must exclude personal');

    const dueForce = await collectDueCreatorMetricsUsernames(tx, { workspaceId: wsId, folderId: folder.id, forceAll: true });
    assert.equal(dueForce.includes(cp404.username), true, 'mode=force_all must re-probe removed_404 rows bypassing neg_cache');
    assert.equal(dueForce.includes(cpStayPers.username), false, 'mode=force_all must still exclude personal rows');

    const builtHeal = buildCreatorProfileMetricRecord(
      { id: cp404.id, username: cp404.username, profile_status: 'removed_404', monthly_reach: 120000, profile_views: 240000 },
      { ok: true, httpStatus: 200, username: cp404.username, display_name: 'Healed Biz', monthly_reach: 450000, profile_views: 920000, total_pins: 310, total_boards: 14, follower_count: 15000 },
      {},
      { mode: 'metrics' }
    );
    assert.equal(builtHeal.dead, false);
    assert.equal(await upsertCreatorProfileMetricsBatch(tx, [builtHeal.record], { forceRefresh: true }), 1);

    const [healed] = await tx`
      SELECT
        cp.profile_status, cp.deleted_at, cp.dead_strike_count::int AS strikes, cp.dead_strike_last_date,
        cp.monthly_reach::bigint AS reach, cp.metadata->>'http_status' AS http_st,
        (cp.metadata ? 'restored_at') AS has_restored,
        (SELECT COUNT(*)::int FROM public.trends_cache WHERE country = 'GL' AND filter_key = ${cp404.username} AND cache_kind IN ('creator_profile_neg', 'creator_non_business')) AS neg_cnt
      FROM public.competitor_profiles cp WHERE cp.id = ${cp404.id};
    `;
    assert.deepEqual(
      [healed.profile_status, healed.deleted_at, healed.strikes, healed.dead_strike_last_date, Number(healed.reach), healed.http_st, healed.has_restored, healed.neg_cnt],
      ['active', null, 0, null, 450000, '200', true, 0]
    );
  });
}

async function proveStage4ExplainAndWsIsolation(sql) {
  const sfx = Date.now().toString(36);
  const pinPrefix = `99155${String(Date.now()).slice(-7)}`;
  const batchCreators = Array.from({ length: 75 }, (_, i) => `pr15_b75_${sfx}_${String(i).padStart(2, '0')}`);
  const extraCreators = [`pr15_kw1_nb_${sfx}`, `pr15_kw1_ctp_${sfx}`, `pr15_kw2_other_${sfx}`, `pr15_wsa_only_${sfx}`, `pr15_wsb_only_${sfx}`, `pr15_wsa_dism_${sfx}`];
  const allCreators = [...batchCreators, ...extraCreators];
  const pins = Array.from({ length: 85 }, (_, i) => `${pinPrefix}${String(i).padStart(4, '0')}`);
  const wsIds = [];
  const kwIds = [];

  try {
    const [wsA, wsB, wsBg] = await Promise.all([
      createIsoWs(sql, `autolink-a-${sfx}`),
      createIsoWs(sql, `autolink-b-${sfx}`),
      createIsoWs(sql, `autolink-bg-${sfx}`)
    ]);
    wsIds.push(wsA, wsB, wsBg);
    const [fA] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wsA}, 'PR15 Folder A', 'default', TRUE) RETURNING id;`;
    const [fB] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wsB}, 'PR15 Folder B', 'default', TRUE) RETURNING id;`;

    const kws = await sql`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES
        (${`pr15 kw alpha ${sfx}`}, ${`pr15-kw-alpha-${sfx}`}),
        (${`pr15 kw beta ${sfx}`}, ${`pr15-kw-beta-${sfx}`}),
        (${`pr15 kw wsb ${sfx}`}, ${`pr15-kw-wsb-${sfx}`}),
        (${`pr15 kw bg ${sfx}`}, ${`pr15-kw-bg-${sfx}`})
      RETURNING id, keyword;
    `;
    const [kw1, kw2, kwB, kwBg] = kws.map((r) => ({ id: Number(r.id), keyword: r.keyword }));
    kwIds.push(kw1.id, kw2.id, kwB.id, kwBg.id);

    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsA}, ${kw1.id}, TRUE), (${wsA}, ${kw2.id}, TRUE), (${wsB}, ${kwB.id}, TRUE);`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fA.id}, ${wsA}, ${kw1.id}, TRUE), (${fA.id}, ${wsA}, ${kw2.id}, TRUE), (${fB.id}, ${wsB}, ${kwB.id}, TRUE);`;

    const cpRows = await sql`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status, last_synced_at)
      SELECT u, 'Creator ' || u, 40000, 90000, 'active', NOW()
      FROM UNNEST(${allCreators}::text[]) AS u
      RETURNING id, username;
    `;
    const cpByUser = new Map(cpRows.map((r) => [r.username, Number(r.id)]));
    await sql`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status, last_synced_at)
      SELECT ${`pr15_bg_cp_${sfx}_`} || lpad(g::text, 4, '0'), 'PR15 Bg Creator ' || g, 25000, 60000, 'active', NOW()
      FROM generate_series(1, 600) AS g;
    `;

    // Seed 75 batch pins + 6 surface/WS pins + 7,000 background UMP pins so planner uses index seeks + Hash Join
    const pinCreators = pins.map((_, i) => {
      if (i < 75) return batchCreators[i];
      if (i === 75) return extraCreators[0]; // kw1 unfoldered newborn
      if (i === 76) return extraCreators[1]; // kw1 ctp
      if (i === 77) return extraCreators[2]; // kw2 newborn (excluded when scoped to kw1)
      if (i === 78) return extraCreators[3]; // wsA-only creator
      if (i === 79) return extraCreators[4]; // wsB-only creator
      if (i === 80) return extraCreators[5]; // wsA dismissed creator
      return null;
    });
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, creator_username, title, save_count, repin_count, is_hydrated, pin_status)
      SELECT p, c, 'PR15 Pin ' || p || ' ' || REPEAT('x', 400), 300, 40, TRUE, 'live'
      FROM UNNEST(${pins}::text[], ${pinCreators}::text[]) AS t(p, c);
    `;
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, is_hydrated, pin_status)
      SELECT ${pinPrefix} || lpad((2000 + g)::text, 4, '0'), 'PR15 Bg ' || g || ' ' || REPEAT('x', 400), 50, 5, TRUE, 'live'
      FROM generate_series(1, 7000) AS g;
    `;
    await sql`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced)
      SELECT ${wsA}, ${kw1.id}, p, ord::int, ord::int, FALSE
      FROM UNNEST(${pins.slice(0, 75)}::text[]) WITH ORDINALITY AS t(p, ord);
    `;
    await sql`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
      VALUES (${wsA}, ${kw2.id}, ${pins[78]}, 1, FALSE), (${wsA}, ${kw2.id}, ${pins[80]}, 2, FALSE), (${wsB}, ${kwB.id}, ${pins[79]}, 1, FALSE);
    `;
    await sql`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced)
      SELECT ${wsBg}, ${kwBg.id}, ${pinPrefix} || lpad((2000 + g)::text, 4, '0'), g, g, FALSE
      FROM generate_series(1, 800) AS g;
    `;
    await sql`
      INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, source_keyword_id, seed_query, stage, qualified) VALUES
        (${wsA}, NULL, ${pins[75]}, NULL, ${kw1.keyword}, 'discovered', TRUE),
        (${wsA}, ${fA.id}, ${pins[77]}, ${kw2.id}, ${kw2.keyword}, 'discovered', TRUE);
    `;
    await sql`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, seed_query, is_active)
      VALUES (${fA.id}, ${wsA}, ${pins[76]}, 'search', ${kw1.keyword}, TRUE);
    `;
    await dismissCreatorInFolder(sql, wsA, Number(fA.id), extraCreators[5]);

    await sql`VACUUM ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.keyword_folder_items, public.workspace_newborn_pins, public.campaign_tracked_pins, public.competitor_profiles, public.trends_cache;`;
    const { cpuScale } = await measurePg16CpuScale(sql);

    // (c1) 75-row linkSpecificCreatorsToEligibleFoldersSql -> Hash Join over materialized pin_handles, 0 SubPlans, 0 UMP Seq Scan
    await withRolledBackTx(sql, async (tx) => {
      const cap75 = [];
      const rows75 = batchCreators.map((u) => ({ competitor_id: cpByUser.get(u), username: u }));
      const linked75 = await linkSpecificCreatorsToEligibleFoldersSql(createExplainRecorder(tx, cap75), rows75, { workspaceId: wsA, folderId: Number(fA.id) });
      assert.equal(linked75, 75, '75-row batch must link all 75 active creators');
      const ins75 = cap75.find((e) => e.strings.some((s) => /INSERT\s+INTO\s+folder_competitor_items/i.test(s)));
      const exp75 = await runWarmedCapturedExplain(tx, ins75, { warmup: 1, samples: 5 });
      assertExplainPerfLock(exp75, {
        label: 'PR15 75-row linkSpecificCreators Hash Join over materialized pin_handles',
        cpuScale, maxBaseMs: 80, maxTempWrittenBlocks: 0,
        requiredNodeTypes: ['Hash Join'],
        forbidSubPlans: true,
        forbidSeqScanTables: ['universal_master_pins', 'keyword_serp_positions']
      });
      assert.ok(findCteSubplan(exp75.bestPlan.Plan, 'pin_handles'), '75-row plan must materialize pin_handles CTE');
    });

    // (c2) keywordIds-scoped linkEligibleCampaignCreatorsToFoldersSql -> Hash Join in matched_pin_creators, 0 SubPlans + single 5-surface CTE scan on write path
    await withRolledBackTx(sql, async (tx) => {
      const kwDryCap = [];
      const kwDry = await linkEligibleCampaignCreatorsToFoldersSql(createExplainRecorder(tx, kwDryCap), { workspaceId: wsA, folderId: Number(fA.id), keywordIds: [kw1.id], dryRun: true });
      assert.equal(kwDry.candidates, 77, 'kw1 scope must include 75 SERP + 1 unfoldered newborn + 1 ctp (and exclude kw2/dismissed)');
      const expKwDry = await runWarmedCapturedExplain(tx, kwDryCap[0], { warmup: 1, samples: 5 });
      assertExplainPerfLock(expKwDry, {
        label: 'PR15 keywordIds dryRun (Hash Join, 0 SubPlan nodes)',
        cpuScale, maxBaseMs: 80, maxTempWrittenBlocks: 0,
        requiredNodeTypes: ['Hash Join'],
        forbidSubPlans: true,
        forbidSeqScanTables: ['universal_master_pins', 'keyword_serp_positions']
      });
      const mpcDrySubplan = findCteSubplan(expKwDry.bestPlan.Plan, 'matched_pin_creators');
      assert.ok(mpcDrySubplan, 'linkEligibleCampaignCreatorsToFoldersSql must materialize matched_pin_creators CTE');
      assert.equal(planSubtreeHasNodeType(mpcDrySubplan, 'Hash Join'), true, 'matched_pin_creators must select Hash Join (AIS-RT-07A)');

      const kwWriteCap = [];
      const kwWrite = await linkEligibleCampaignCreatorsToFoldersSql(createExplainRecorder(tx, kwWriteCap), { workspaceId: wsA, folderId: Number(fA.id), keywordIds: [kw1.id], dryRun: false });
      assert.equal(kwWrite.linked, 77);
      const fiveSurfEntries = kwWriteCap.filter((e) => /distinct_surface_pins AS MATERIALIZED/i.test(flattenCapturedSqlText(e)));
      assert.equal(fiveSurfEntries.length, 1, 'Single-pass write path must evaluate 5-surface CTEs strictly once');
      const expKwPending = await runWarmedCapturedExplain(tx, fiveSurfEntries[0], { warmup: 1, samples: 5 });
      assertExplainPerfLock(expKwPending, {
        label: 'PR15 single-pass linkEligibleCampaignCreators pendingRows (Hash Join, 0 SubPlans)',
        cpuScale, maxBaseMs: 80, maxTempWrittenBlocks: 0,
        requiredNodeTypes: ['Hash Join'],
        forbidSubPlans: true,
        forbidSeqScanTables: ['universal_master_pins', 'keyword_serp_positions']
      });
      const kwIns = kwWriteCap.find((e) => /INSERT\s+INTO\s+folder_competitor_items/i.test(flattenCapturedSqlText(e)));
      assert.equal(/distinct_surface_pins AS MATERIALIZED/i.test(flattenCapturedSqlText(kwIns)), false, 'INSERT must not re-evaluate 5-surface CTEs');
      assertExplainPerfLock(await runWarmedCapturedExplain(tx, kwIns, { warmup: 1, samples: 5 }), {
        label: 'PR15 single-pass jsonb_to_recordset INSERT (0 SubPlans)',
        cpuScale, maxBaseMs: 50, maxTempWrittenBlocks: 0,
        forbidSubPlans: true,
        forbidSeqScanTables: ['universal_master_pins', 'keyword_serp_positions']
      });
    });

    // (d) WS1 === WSN isolation on runCreatorMetricsFinalize
    await withRolledBackTx(sql, async (tx) => {
      const finA = await runCreatorMetricsFinalize(tx, { workspaceId: wsA });
      assert.equal(finA.linked, 79, 'wsA finalize links 75 SERP + kw1 nb + kw1 ctp + kw2 nb + wsA-only (excludes dismissed & wsB)');
      const [wsCheckA] = await tx`
        SELECT
          (SELECT COUNT(*)::int FROM public.folder_competitor_items WHERE workspace_id = ${wsB}) AS wsb_cnt,
          (SELECT COUNT(*)::int FROM public.folder_competitor_items WHERE workspace_id = ${wsA} AND competitor_id = ${cpByUser.get(extraCreators[5])}) AS dism_cnt,
          (SELECT COUNT(*)::int FROM public.folder_competitor_items WHERE workspace_id = ${wsA} AND competitor_id = ${cpByUser.get(extraCreators[3])}) AS wsa_only_cnt;
      `;
      assert.deepEqual([wsCheckA.wsb_cnt, wsCheckA.dism_cnt, wsCheckA.wsa_only_cnt], [0, 0, 1]);

      const finB = await runCreatorMetricsFinalize(tx, { workspaceId: wsB });
      assert.equal(finB.linked, 1, 'wsB finalize links strictly wsB creator');
      const [wsCheckB] = await tx`
        SELECT COUNT(*)::int AS cnt FROM public.folder_competitor_items
        WHERE workspace_id = ${wsB} AND folder_id = ${fB.id} AND competitor_id = ${cpByUser.get(extraCreators[4])};
      `;
      assert.equal(wsCheckB.cnt, 1);
    });
  } finally {
    if (wsIds.length > 0) await sql`DELETE FROM public.workspaces WHERE id = ANY(${wsIds}::int[]);`.catch(() => {});
    if (kwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${kwIds}::int[]);`.catch(() => {});
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id >= ${`${pinPrefix}0000`} AND pin_id <= ${`${pinPrefix}9999`};`.catch(() => {});
    await sql`DELETE FROM public.competitor_profiles WHERE username = ANY(${allCreators}::text[]) OR username LIKE ${`pr15_bg_cp_${sfx}_%`};`.catch(() => {});
  }
}

export async function runL11StrikesAndAutolinkPg16Tests(sql) {
  await proveUnified3StrikeHotAndSelfHeal(sql);
  await proveStage4ExplainAndWsIsolation(sql);
}
