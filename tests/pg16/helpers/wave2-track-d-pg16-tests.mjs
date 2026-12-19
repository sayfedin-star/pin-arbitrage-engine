/**
 * tests/pg16/helpers/wave2-track-d-pg16-tests.mjs
 *
 * Wave 2 Track D Real PostgreSQL 16 Integration Suite (< 460 LOC, 0 node:fs):
 *  1. Unified Creator Directory Status (F-01, F-04, F-09, R2-4):
 *     - 0 cross-WS, removed_404, soft-deleted, or personal has_creator_studio / creator_has_studio leaks
 *       across listNewbornCandidates (golden & velocity), creatorAttributionFlagsSql, and listWatchlist
 *     - Bare-handle trends_cache personal vs dead_shell vs not_found + expires_at expiry enforcement
 *  2. Single Campaign Dismissal SSOT (public.campaign_dismissed_pins ONLY, 0 dismissed_folder_ids):
 *     - removeCampaignTrackedPin (all 5 admissibility surfaces incl. crawled cluster_seeds & unowned rejection)
 *     - bulkDismissCampaignTrackedPins (active-search skip), addCampaignTrackedPins & promoteNewbornCandidates un-dismiss
 *     - [G1] pruneFolderPins (0 keyword_ignored_pins writes, keyword_serp_positions untouched, campaign_dismissed_pins populated)
 *     - listNewbornCandidates(folder_id) & folder-scoped harvester filter/prehydrate/upsert parity
 *     - R2-S1-P1-01 queryDomainSerpPins & queryDomainCrossFootprint (displaced dismissed excluded, active SERP auto-resurrects, sibling folder unaffected)
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { _resetCacheEpochsForTest } from '../../../src/lib/cache-epochs.mjs';
import { creatorAttributionFlagsSql } from '../../../src/modules/workspaces/entity-status-sql.mjs';
import { listWatchlist } from '../../../src/modules/workspaces/watchlist-queries.mjs';
import { listNewbornCandidates } from '../../../src/modules/newborn/queries-candidates.mjs';
import {
  removeCampaignTrackedPin,
  bulkDismissCampaignTrackedPins
} from '../../../src/modules/workspaces/campaign-tracking-dismiss.mjs';
import { addCampaignTrackedPins } from '../../../src/modules/workspaces/campaign-tracking-service.mjs';
import { promoteNewbornCandidates } from '../../../src/modules/newborn/promotions.mjs';
import {
  filterKnownAndDiscardedCandidates,
  preHydrateCandidatesFromDb
} from '../../../src/modules/newborn/harvester-prehydrate.mjs';
import { upsertStagedCandidatesBatch } from '../../../src/modules/newborn/harvester-db.mjs';
import { pruneFolderPins } from '../../../src/modules/keywords/folders-pruning.mjs';
import { buildActiveSerpCreatorHandlesSql } from '../../../src/modules/keywords/folders-creators-sql.mjs';
import { listFolderCreatorsWithDiscovery } from '../../../src/modules/keywords/folders-creators-discovery.mjs';
import {
  queryDomainSerpPins,
  queryDomainCrossFootprint
} from '../../../src/modules/domains/dossier-blueprint-queries.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave2_track_d_rollback__');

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

async function createTestWs(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`W2TD ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return ws;
}

export async function runWave2TrackDPg16Tests(sql) {
  // 1. Unified Creator Directory Status: 0 cross-WS / removed_404 / personal leaks + bare-handle trends_cache & expires_at
  await withRolledBackTx(sql, async (tx) => {
    _resetCacheEpochsForTest();
    const wsA = await createTestWs(tx, 'w2td-creator-a');
    const wsB = await createTestWs(tx, 'w2td-creator-b');
    const [fA] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Track D Creators A', ${wsA.id}, 'default') RETURNING id;`;
    const [fB] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Track D Creators B', ${wsB.id}, 'default') RETURNING id;`;
    const [kwA] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w2td creator parity', 'w2td-creator-parity') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsA.id}, ${kwA.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fA.id}, ${wsA.id}, ${kwA.id}, TRUE);`;

    const [cpActiveA] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('w2td_active_a', 'Active A', 'active') RETURNING id;`;
    const [cpActiveB] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('w2td_cross_ws_b', 'Cross WS B', 'active') RETURNING id;`;
    const [cp404A] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status, deleted_at) VALUES ('w2td_removed_404_a', 'Gone 404', 'removed_404', NOW()) RETURNING id;`;
    const [cpSoftDelA] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status, deleted_at) VALUES ('w2td_softdel_a', 'Soft Del', 'active', NOW()) RETURNING id;`;
    const [cpPersonalA] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('w2td_personal_a', 'Personal Col', 'personal') RETURNING id;`;
    const [cpMetaPersonalA] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status, metadata) VALUES ('w2td_meta_pers_a', 'Personal Meta', 'active', ${jsonbParam(tx, { account_classification: 'personal' })}) RETURNING id;`;

    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source)
      VALUES (${fA.id}, ${wsA.id}, ${cpActiveA.id}, TRUE, 'manual'),
             (${fB.id}, ${wsB.id}, ${cpActiveB.id}, TRUE, 'manual'),
             (${fA.id}, ${wsA.id}, ${cp404A.id}, TRUE, 'manual'),
             (${fA.id}, ${wsA.id}, ${cpSoftDelA.id}, TRUE, 'manual'),
             (${fA.id}, ${wsA.id}, ${cpPersonalA.id}, TRUE, 'manual'),
             (${fA.id}, ${wsA.id}, ${cpMetaPersonalA.id}, TRUE, 'manual');
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key)
      VALUES (${wsA.id}, 'creator', 'w2td_active_a'),
             (${wsA.id}, 'creator', 'w2td_removed_404_a'),
             (${wsA.id}, 'creator', 'w2td_softdel_a'),
             (${wsA.id}, 'creator', 'w2td_personal_a'),
             (${wsA.id}, 'creator', 'w2td_meta_pers_a'),
             (${wsA.id}, 'creator', 'w2td_tc_personal'),
             (${wsA.id}, 'creator', 'w2td_tc_dead_shell'),
             (${wsA.id}, 'creator', 'w2td_tc_not_found'),
             (${wsA.id}, 'creator', 'w2td_tc_expired_pers');
    `;

    const [cpTcDead] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('w2td_tc_dead_shell', 'Dead Shell', 'active') RETURNING id;`;
    const [cpTcNotFound] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('w2td_tc_not_found', 'Not Found', 'active') RETURNING id;`;
    const [cpTcExpired] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('w2td_tc_expired_pers', 'Expired Personal', 'active') RETURNING id;`;
    const [cpTcPers] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('w2td_tc_personal', 'Cached Personal', 'active') RETURNING id;`;
    assert.ok(cpTcDead.id && cpTcNotFound.id && cpTcExpired.id && cpTcPers.id);

    await tx`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES ('creator_non_business', 'GL', 'w2td_tc_personal', ${jsonbParam(tx, { classification: 'personal' })}, NOW() + INTERVAL '30 days', NOW()),
             ('creator_non_business', 'GL', 'w2td_tc_dead_shell', ${jsonbParam(tx, { classification: 'dead_shell' })}, NOW() + INTERVAL '30 days', NOW()),
             ('creator_non_business', 'GL', 'w2td_tc_not_found', ${jsonbParam(tx, { classification: 'not_found' })}, NOW() + INTERVAL '30 days', NOW()),
             ('creator_non_business', 'GL', 'w2td_tc_expired_pers', ${jsonbParam(tx, { classification: 'personal' })}, NOW() - INTERVAL '1 day', NOW() - INTERVAL '31 days')
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at;
    `;

    const creatorPins = [
      ['997100000000000001', 'w2td_active_a'],
      ['997100000000000002', 'w2td_cross_ws_b'],
      ['997100000000000003', 'w2td_removed_404_a'],
      ['997100000000000004', 'w2td_softdel_a'],
      ['997100000000000005', 'w2td_personal_a'],
      ['997100000000000006', 'w2td_meta_pers_a'],
      ['997100000000000007', 'w2td_tc_personal'],
      ['997100000000000008', 'w2td_tc_dead_shell'],
      ['997100000000000009', 'w2td_tc_not_found'],
      ['997100000000000010', 'w2td_tc_expired_pers']
    ];
    for (let i = 0; i < creatorPins.length; i++) {
      const [pid, handle] = creatorPins[i];
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, creator_username, origin_creator_username, pinner_username, save_count, repin_count, is_hydrated, daily_save_velocity)
        VALUES (${pid}, ${`Creator Pin ${handle}`}, ${handle}, ${handle}, ${handle}, ${500 - i * 10}, 20, TRUE, ${20 - i});
      `;
      await tx`
        INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, qualified, golden_score, seed_query)
        VALUES (${wsA.id}, ${fA.id}, ${pid}, 'discovered', TRUE, ${90 - i}, 'w2td creator parity');
      `;
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
        VALUES (${wsA.id}, ${kwA.id}, ${pid}, ${i + 1}, FALSE);
      `;
    }

    // 1a. creatorAttributionFlagsSql direct PG16 verification
    const handles = creatorPins.map(([, h]) => h);
    const attrFrag = creatorAttributionFlagsSql(tx, { workspaceId: wsA.id, cpAlias: null, usernameExpr: 'h.handle' });
    const attrRows = await tx`
      SELECT h.handle, ${attrFrag} AS attr
      FROM UNNEST(${handles}::text[]) AS h(handle);
    `;
    const attrByHandle = Object.fromEntries(attrRows.map((r) => [r.handle, r.attr]));
    assert.deepEqual([attrByHandle.w2td_active_a.has_creator_studio, attrByHandle.w2td_active_a.account_kind, attrByHandle.w2td_active_a.profile_status], [true, 'business', 'active']);
    assert.deepEqual([attrByHandle.w2td_cross_ws_b.has_creator_studio, attrByHandle.w2td_cross_ws_b.account_kind], [false, 'business'], 'Cross-WS creator must never leak has_creator_studio');
    assert.deepEqual([attrByHandle.w2td_removed_404_a.has_creator_studio, attrByHandle.w2td_removed_404_a.profile_status], [false, 'removed_404']);
    assert.equal(attrByHandle.w2td_softdel_a.has_creator_studio, false);
    assert.deepEqual([attrByHandle.w2td_personal_a.has_creator_studio, attrByHandle.w2td_personal_a.account_kind], [false, 'personal']);
    assert.deepEqual([attrByHandle.w2td_meta_pers_a.has_creator_studio, attrByHandle.w2td_meta_pers_a.account_kind], [false, 'personal']);
    assert.deepEqual([attrByHandle.w2td_tc_personal.has_creator_studio, attrByHandle.w2td_tc_personal.account_kind, attrByHandle.w2td_tc_personal.profile_status], [false, 'personal', 'personal']);
    assert.deepEqual([attrByHandle.w2td_tc_dead_shell.has_creator_studio, attrByHandle.w2td_tc_dead_shell.account_kind], [true, 'business'], 'dead_shell must NOT be misclassified as personal');
    assert.deepEqual([attrByHandle.w2td_tc_not_found.has_creator_studio, attrByHandle.w2td_tc_not_found.account_kind], [true, 'business'], 'not_found must NOT be misclassified as personal');
    assert.deepEqual([attrByHandle.w2td_tc_expired_pers.has_creator_studio, attrByHandle.w2td_tc_expired_pers.account_kind], [true, 'business'], 'Expired trends_cache personal entry must NOT suppress creator');

    // 1b. listNewbornCandidates (both golden_score & save_velocity sort paths)
    for (const sort of ['golden_score', 'save_velocity']) {
      const nbRes = await listNewbornCandidates(tx, { workspace_id: wsA.id, folder_id: fA.id, sort, limit: 50 });
      const byHandle = Object.fromEntries((nbRes.candidates || []).map((c) => [c.origin_creator_username, c]));
      assert.equal(byHandle.w2td_active_a?.creator_has_studio, true, `sort=${sort}: active WS-A creator must have studio`);
      assert.equal(byHandle.w2td_cross_ws_b?.creator_has_studio, false, `sort=${sort}: cross-WS creator must not leak studio`);
      assert.equal(byHandle.w2td_removed_404_a?.creator_has_studio, false, `sort=${sort}: removed_404 must not leak studio`);
      assert.equal(byHandle.w2td_softdel_a?.creator_has_studio, false, `sort=${sort}: soft-deleted creator must not leak studio`);
      assert.equal(byHandle.w2td_personal_a?.creator_has_studio, false, `sort=${sort}: personal creator must not leak studio`);
      assert.equal(byHandle.w2td_tc_personal?.creator_has_studio, false, `sort=${sort}: trends_cache personal must not leak studio`);
      assert.equal(byHandle.w2td_tc_dead_shell?.creator_has_studio, true, `sort=${sort}: dead_shell must not be personal`);
      assert.equal(byHandle.w2td_tc_expired_pers?.creator_has_studio, true, `sort=${sort}: expired trends_cache must not suppress studio`);
    }

    // 1c. listWatchlist & folders-creators-sql discovery parity
    const wlRes = await listWatchlist(tx, { workspaceId: wsA.id, entityType: 'creator', limit: 50 });
    const wlByKey = Object.fromEntries((wlRes.items || []).map((it) => [it.entity_key, it]));
    assert.equal(wlByKey.w2td_active_a?.has_creator_studio, true);
    assert.equal(wlByKey.w2td_removed_404_a?.has_creator_studio, false);
    assert.equal(wlByKey.w2td_softdel_a?.has_creator_studio, false);
    assert.equal(wlByKey.w2td_personal_a?.has_creator_studio, false);
    assert.equal(wlByKey.w2td_meta_pers_a?.has_creator_studio, false);
    assert.equal(wlByKey.w2td_tc_personal?.has_creator_studio, false);
    assert.equal(wlByKey.w2td_tc_dead_shell?.has_creator_studio, true);
    assert.equal(wlByKey.w2td_tc_expired_pers?.has_creator_studio, true);

    const serpHandleRows = await tx`WITH rc AS (${buildActiveSerpCreatorHandlesSql(tx, wsA.id, kwA.id, [])}) SELECT username FROM rc;`;
    const serpHandles = new Set(serpHandleRows.map((r) => r.username));
    assert.equal(serpHandles.has('w2td_tc_personal'), false, 'Active trends_cache personal excluded by creatorIsNonBusinessCachedSql');
    assert.equal(serpHandles.has('w2td_tc_dead_shell'), false, 'Active trends_cache dead_shell excluded by creatorIsNonBusinessCachedSql');
    assert.equal(serpHandles.has('w2td_tc_not_found'), false, 'Active trends_cache not_found excluded by creatorIsNonBusinessCachedSql');
    assert.equal(serpHandles.has('w2td_tc_expired_pers'), true, 'Expired trends_cache non-business row must pass creatorIsNonBusinessCachedSql');

    const room = await listFolderCreatorsWithDiscovery(tx, fA.id, { workspaceId: wsA.id, vaultScope: 'all', surface: 'all', role: 'all' });
    const roomHandles = new Set((room.creators || []).map((c) => c.username));
    assert.equal(roomHandles.has('w2td_tc_personal'), false, 'Active trends_cache personal excluded from folder creators');
    assert.equal(roomHandles.has('w2td_tc_dead_shell'), true, 'dead_shell must NOT be misclassified as personal in folder creators');
    assert.equal(roomHandles.has('w2td_tc_not_found'), true, 'not_found must NOT be misclassified as personal in folder creators');
    assert.equal(roomHandles.has('w2td_tc_expired_pers'), true, 'Expired trends_cache personal must re-enter folder creators');
  });

  // 2. Single Campaign Dismissal SSOT: all 5 dismiss surfaces, un-dismiss, [G1] Smart Pruning, Harvester, and R2-S1-P1-01 Domain Dossier
  await withRolledBackTx(sql, async (tx) => {
    _resetCacheEpochsForTest();
    const ws = await createTestWs(tx, 'w2td-dismiss-ssot');
    const [fMain] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Track D Camp Main', ${ws.id}, 'default') RETURNING id;`;
    const [fSib] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Track D Camp Sib', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w2td dismiss kw', 'w2td-dismiss-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fMain.id}, ${ws.id}, ${kw.id}, TRUE), (${fSib.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const pActive = '997200000000000001';
    const pDispDism = '997200000000000002';
    const pDispPrune = '997200000000000003';
    const pNb = '997200000000000004';
    const pRelCrawled = '997200000000000005';
    const pUnowned = '997200000000000006';
    const pCrossDisp = '997200000000000007';
    const pCrossAct = '997200000000000008';

    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, clean_domain, save_count, repin_count, is_hydrated, created_at_pinterest, first_discovered_at, daily_save_velocity)
      VALUES (${pActive}, 'Active SERP Pin', 'w2td_dom_chef', 'w2td-primary.com', 500, 40, TRUE, NOW() - INTERVAL '45 days', NOW() - INTERVAL '10 days', 12),
             (${pDispDism}, 'Displaced Dismiss Pin', 'w2td_dom_chef', 'w2td-primary.com', 120, 10, TRUE, NOW() - INTERVAL '60 days', NOW() - INTERVAL '10 days', 0),
             (${pDispPrune}, 'Displaced Prune Pin', 'w2td_dom_chef', 'w2td-primary.com', 80, 5, TRUE, NOW() - INTERVAL '60 days', NOW() - INTERVAL '10 days', 0),
             (${pNb}, 'Newborn Pin', 'w2td_dom_chef', 'w2td-primary.com', 300, 30, TRUE, NOW() - INTERVAL '5 days', NOW() - INTERVAL '5 days', 15),
             (${pRelCrawled}, 'Crawled Related Candidate', 'w2td_dom_chef', 'w2td-primary.com', 200, 20, TRUE, NOW() - INTERVAL '20 days', NOW() - INTERVAL '5 days', 5),
             (${pUnowned}, 'Unowned Foreign Pin', 'foreign_user', 'foreign-site.com', 100, 10, TRUE, NOW() - INTERVAL '20 days', NOW() - INTERVAL '5 days', 1),
             (${pCrossDisp}, 'Cross Displaced Pin', 'w2td_dom_chef', 'w2td-cross-disp.com', 90, 8, TRUE, NOW() - INTERVAL '40 days', NOW() - INTERVAL '10 days', 0),
             (${pCrossAct}, 'Cross Active Pin', 'w2td_dom_chef', 'w2td-cross-active.com', 400, 35, TRUE, NOW() - INTERVAL '40 days', NOW() - INTERVAL '10 days', 10);
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated)
      VALUES (${pDispPrune}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '5 days')::date, 80, 5, TRUE),
             (${pDispPrune}, (NOW() AT TIME ZONE 'UTC')::date, 80, 5, TRUE);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at)
      VALUES (${ws.id}, ${kw.id}, ${pActive}, 1, 1, FALSE, NOW() - INTERVAL '10 days'),
             (${ws.id}, ${kw.id}, ${pDispDism}, NULL, 6, TRUE, NOW() - INTERVAL '10 days'),
             (${ws.id}, ${kw.id}, ${pDispPrune}, NULL, 8, TRUE, NOW() - INTERVAL '10 days'),
             (${ws.id}, ${kw.id}, ${pCrossDisp}, NULL, 9, TRUE, NOW() - INTERVAL '10 days'),
             (${ws.id}, ${kw.id}, ${pCrossAct}, 2, 2, FALSE, NOW() - INTERVAL '10 days');
    `;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, qualified, golden_score, seed_query, metadata)
      VALUES (${ws.id}, ${fMain.id}, ${pNb}, 'discovered', TRUE, 85, 'w2td dismiss kw', '{}'::jsonb);
    `;
    await tx`INSERT INTO public.cluster_seeds (pin_id, last_crawled_at) VALUES (${pActive}, NOW()) ON CONFLICT (pin_id) DO UPDATE SET last_crawled_at = NOW();`;
    await tx`INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id) VALUES (${pActive}, ${pRelCrawled}) ON CONFLICT DO NOTHING;`;

    // 2a. Unowned pin rejected, crawled cluster_seeds related candidate accepted, active search skipped
    const unownedRes = await removeCampaignTrackedPin(tx, { folderId: fMain.id, workspaceId: ws.id, pinId: pUnowned });
    assert.deepEqual([unownedRes.dismissed_count, unownedRes.folder_scoped_dismiss], [0, false]);

    const relRes = await removeCampaignTrackedPin(tx, { folderId: fMain.id, workspaceId: ws.id, pinId: pRelCrawled });
    assert.deepEqual([relRes.dismissed_count, relRes.folder_scoped_dismiss], [1, true]);

    const bulkRes = await bulkDismissCampaignTrackedPins(tx, {
      folderId: fMain.id, workspaceId: ws.id, pinIds: [pActive, pNb, pDispDism, pCrossDisp]
    });
    assert.deepEqual([bulkRes.dismissed_count, bulkRes.active_search_skipped_count, bulkRes.folder_scoped_dismiss], [3, 1, true]);

    // Verify 0 dismissed_folder_ids JSONB on workspace_newborn_pins
    const [nbMeta] = await tx`SELECT stage, (metadata ? 'dismissed_folder_ids') AS has_legacy FROM public.workspace_newborn_pins WHERE workspace_id = ${ws.id} AND pin_id = ${pNb};`;
    assert.deepEqual([nbMeta.stage, nbMeta.has_legacy], ['discovered', false]);

    // 2b. listNewbornCandidates(folder_id) & folder-scoped Harvester skip dismissed pin
    const nbFolder = await listNewbornCandidates(tx, { workspace_id: ws.id, folder_id: fMain.id });
    assert.equal((nbFolder.candidates || []).some((c) => c.pin_id === pNb), false);
    const hMap = new Map([[pNb, { pin_id: pNb }]]);
    const hFilt = await filterKnownAndDiscardedCandidates(tx, { pinIds: [pNb], workspaceId: ws.id, folderId: fMain.id, candidateMap: hMap });
    assert.deepEqual([hFilt.remainingIds.length, hFilt.dismissedSkippedCount], [0, 1]);
    const preMap = new Map([[pNb, { pin_id: pNb }]]);
    const hPre = await preHydrateCandidatesFromDb(tx, { pinIds: [pNb], workspaceId: ws.id, folderId: fMain.id, candidateMap: preMap });
    assert.deepEqual([hPre, preMap.has(pNb)], [0, false]);
    const hUps = await upsertStagedCandidatesBatch(tx, [{ pin_id: pNb, title: 'Should Skip' }], { workspaceId: ws.id, folderId: fMain.id });
    assert.equal(hUps.upserted, 0);

    // 2c. addCampaignTrackedPins & promoteNewbornCandidates un-dismiss from campaign_dismissed_pins
    await addCampaignTrackedPins(tx, { folderId: fMain.id, workspaceId: ws.id, pinIds: [pRelCrawled], sourceType: 'related' });
    const [relUndism] = await tx`SELECT COUNT(*)::int AS cnt FROM public.campaign_dismissed_pins WHERE workspace_id = ${ws.id} AND folder_id = ${fMain.id} AND pin_id = ${pRelCrawled};`;
    assert.equal(relUndism.cnt, 0, 'addCampaignTrackedPins must un-dismiss pin from campaign_dismissed_pins');

    await promoteNewbornCandidates(tx, { pinIds: [pNb], workspaceId: ws.id, destinations: { promote_to_daily_ssot: true, folder_id: fMain.id } });
    const [nbUndism] = await tx`SELECT COUNT(*)::int AS cnt FROM public.campaign_dismissed_pins WHERE workspace_id = ${ws.id} AND folder_id = ${fMain.id} AND pin_id = ${pNb};`;
    assert.equal(nbUndism.cnt, 0, 'promoteNewbornCandidates must un-dismiss pin from campaign_dismissed_pins');

    // 2d. [G1] pruneFolderPins writes campaign_dismissed_pins ('smart_pruning') ONLY, 0 keyword_ignored_pins, 0 ksp DELETE
    const pruneRes = await pruneFolderPins(tx, fMain.id, {
      dry_run: false, scope: 'displaced', keyword_ids: [kw.id], min_days_tracked: 3, max_daily_save_velocity: 0, min_pin_age_days: 30
    }, { workspaceId: ws.id });
    assert.ok(pruneRes.pruned_count >= 1);
    const [kipCnt] = await tx`SELECT COUNT(*)::int AS cnt FROM public.keyword_ignored_pins WHERE workspace_id = ${ws.id};`;
    const [kspSurvive] = await tx`SELECT COUNT(*)::int AS cnt FROM public.keyword_serp_positions WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pDispPrune};`;
    const [cdpPrune] = await tx`SELECT dismissed_source FROM public.campaign_dismissed_pins WHERE workspace_id = ${ws.id} AND folder_id = ${fMain.id} AND pin_id = ${pDispPrune};`;
    assert.deepEqual([kipCnt.cnt, kspSurvive.cnt, cdpPrune?.dismissed_source], [0, 1, 'smart_pruning']);

    // 2e. R2-S1-P1-01 Domain Dossier: displaced dismissed excluded, active SERP K1 auto-resurrects, sibling folder unaffected
    await tx`
      INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id, dismissed_source)
      VALUES (${ws.id}, ${fMain.id}, ${pActive}, 'manual'), (${ws.id}, ${fMain.id}, ${pCrossAct}, 'manual')
      ON CONFLICT DO NOTHING;
    `;
    const passThru = (err) => { throw err; };
    const mainSerp = await queryDomainSerpPins(tx, { cleanDomain: 'w2td-primary.com', isOrganicVault: false, fId: fMain.id, kId: null, wid: ws.id, guardQueryTimeout: passThru });
    const sibSerp = await queryDomainSerpPins(tx, { cleanDomain: 'w2td-primary.com', isOrganicVault: false, fId: fSib.id, kId: null, wid: ws.id, guardQueryTimeout: passThru });
    assert.deepEqual(mainSerp.map((r) => r.pin_id), [pActive], 'Main folder must exclude displaced dismissed pins while K1 auto-resurrecting active SERP pin');
    assert.deepEqual(sibSerp.map((r) => r.pin_id).sort(), [pActive, pDispDism, pDispPrune].sort(), 'Sibling folder must remain unaffected by fMain dismissals');

    const mainCross = await queryDomainCrossFootprint(tx, { cleanUsernames: ['w2td_dom_chef'], cleanDomain: 'w2td-primary.com', fId: fMain.id, kId: null, wid: ws.id, guardQueryTimeout: passThru });
    const sibCross = await queryDomainCrossFootprint(tx, { cleanUsernames: ['w2td_dom_chef'], cleanDomain: 'w2td-primary.com', fId: fSib.id, kId: null, wid: ws.id, guardQueryTimeout: passThru });
    assert.deepEqual(mainCross.map((r) => r.cross_domain), ['w2td-cross-active.com'], 'Cross-footprint must exclude displaced dismissed pin while keeping active SERP pin');
    assert.deepEqual(sibCross.map((r) => r.cross_domain).sort(), ['w2td-cross-active.com', 'w2td-cross-disp.com']);
  });
}
