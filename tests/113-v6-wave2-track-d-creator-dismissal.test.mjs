/**
 * tests/113-v6-wave2-track-d-creator-dismissal.test.mjs
 *
 * Wave 2 Track D Offline Verification Suite (R2-4, F-01, F-04, F-09, R2-S1-P1-01..03):
 *  1. Unified Creator Directory Status (`entity-status-sql`, `watchlist-queries`, `folders-creators-sql`,
 *     `queries-candidates` + `enrichCandidateRow`): bare-handle `trends_cache`, `expires_at > NOW()`,
 *     `personal` vs `dead_shell`/`not_found`, aligned `cp.metadata`, & active WS-owned `has_creator_studio`
 *  2. Single Campaign Dismissal SSOT (`public.campaign_dismissed_pins` ONLY, `0` `dismissed_folder_ids`)
 *     across provenance, seeds, scope, counters, dismiss, un-dismiss, promotions & Newborn harvester
 *  3. `[G1]` Smart Pruning (`0` `keyword_ignored_pins` / `0` `DELETE FROM keyword_serp_positions`,
 *     explicit `keyword_ids` ownership check, ascending `campaign_dismissed_pins` batch)
 *  4. `R2-S1-P1-01` Domain Deep Dossier (`queryDomainSerpPins` & `queryDomainCrossFootprint`) dismissal
 *     filtering on displaced rows while preserving Active SERP K1 auto-resurrection
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMockSql } from './helpers/mock-harness.mjs';
import {
  creatorIsPersonalSql,
  creatorIsNonBusinessCachedSql,
  creatorAttributionFlagsSql
} from '../src/modules/workspaces/entity-status-sql.mjs';
import { listWatchlist } from '../src/modules/workspaces/watchlist-queries.mjs';
import { buildFolderFiveSurfaceCreatorHandlesSql } from '../src/modules/keywords/campaign-creators-surface-sql.mjs';
import { buildFolderPinsAndEntityCtesSql } from '../src/modules/keywords/folders-read-counters-sql.mjs';
import { listNewbornCandidates } from '../src/modules/newborn/queries-candidates.mjs';
import { enrichCandidateRow } from '../src/modules/newborn/queries-candidates-helpers.mjs';
import {
  buildCampaignNotDismissedPinSql,
  buildNewbornNotDismissedPinSql
} from '../src/modules/workspaces/campaign-dismissals-sql.mjs';
import { buildFolderNewbornOwnershipSql } from '../src/modules/newborn/provenance-sql-helpers.mjs';
import { buildCampaignUnifiedSeedsCteSql } from '../src/modules/workspaces/seed-ownership-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../src/modules/workspaces/campaign-scope-sql.mjs';
import { buildPinCampaignMembershipsSql } from '../src/modules/workspaces/campaign-pin-provenance-sql.mjs';
import {
  removeCampaignTrackedPin,
  bulkDismissCampaignTrackedPins
} from '../src/modules/workspaces/campaign-tracking-dismiss.mjs';
import { addCampaignTrackedPins } from '../src/modules/workspaces/campaign-tracking-service.mjs';
import { promoteNewbornCandidates } from '../src/modules/newborn/promotions.mjs';
import {
  filterKnownAndDiscardedCandidates,
  preHydrateCandidatesFromDb
} from '../src/modules/newborn/harvester-prehydrate.mjs';
import { upsertStagedCandidatesBatch } from '../src/modules/newborn/harvester-db.mjs';
import { runPinHydrationBatch } from '../src/modules/newborn/harvester-hydration-batch.mjs';
import { pruneFolderPins } from '../src/modules/keywords/folders-pruning.mjs';
import {
  queryDomainSerpPins,
  queryDomainCrossFootprint
} from '../src/modules/domains/dossier-blueprint-queries.mjs';

async function renderSqlFragment(buildFrag) {
  const sql = createMockSql(() => []);
  await sql`SELECT ${buildFrag(sql)}`;
  return sql.calls[0].sql;
}

describe('113. Wave 2 Track D — Unified Creator Directory Status (F-01, F-04, F-09, R2-4)', () => {
  it('fixes all 4 entity-status-sql bugs: bare handle, expires_at > NOW(), explicit personal vs dead_shell/not_found, and active WS-owned has_creator_studio', async () => {
    const personalSql = await renderSqlFragment((sql) => creatorIsPersonalSql(sql, {
      handleExpr: 'ump.creator_username',
      cpAlias: 'cp_lu'
    }));
    assert.match(personalSql, /tc_np\.cache_kind\s*=\s*'creator_non_business'/i);
    assert.match(personalSql, /tc_np\.country\s*=\s*'GL'/i);
    assert.match(personalSql, /tc_np\.expires_at\s*>\s*NOW\(\)/i);
    assert.equal(/'creator:'\s*\|\|/i.test(personalSql), false, 'Must probe bare handle in trends_cache (no creator: prefix)');
    assert.equal(/36500\s*days/i.test(personalSql), false, 'Must use expires_at > NOW() instead of 36500 days');
    assert.match(personalSql, /tc_np\.payload->>'classification'\s*=\s*'personal'/i, 'Must require explicit personal classification so dead_shell/not_found are excluded');
    assert.match(personalSql, /tc_np\.payload->'is_personal_account'/i);
    assert.match(personalSql, /cp_lu\.profile_status\s*=\s*'personal'/i, 'Must derive personal status from first-class cp.profile_status');
    assert.equal(/cp_lu\.metadata/i.test(personalSql), false, 'Phase 0 SSOT: entity-status-sql must NEVER read retired cp.metadata mirrors');

    const nonBizSql = await renderSqlFragment((sql) => creatorIsNonBusinessCachedSql(sql, {
      handleExpr: 'ump.creator_username'
    }));
    assert.match(nonBizSql, /tc_nb\.cache_kind\s*=\s*'creator_non_business'/i);
    assert.match(nonBizSql, /tc_nb\.expires_at\s*>\s*NOW\(\)/i);
    assert.equal(/'creator:'\s*\|\|/i.test(nonBizSql), false);

    const attrSql = await renderSqlFragment((sql) => creatorAttributionFlagsSql(sql, {
      workspaceId: 7,
      cpAlias: null,
      usernameExpr: 'ump.creator_username'
    }));
    const attrCpSql = await renderSqlFragment((sql) => creatorAttributionFlagsSql(sql, {
      workspaceId: 7,
      cpAlias: 'cp',
      usernameExpr: 'ump.creator_username'
    }));
    assert.match(attrSql, /tc_np\.cache_kind\s*=\s*'creator_non_business'/i, 'resolveEffectiveProfileStatusExpr must include trends_cache personal probe even when isPersonalHintExpr is null');
    assert.match(attrSql, /tc_np\.expires_at\s*>\s*NOW\(\)/i);
    assert.equal(/'creator:'\s*\|\|/i.test(attrSql), false);
    assert.match(attrSql, /st\.profile_status\s*=\s*'active'/i, 'has_creator_studio must require effective profile_status = active');
    assert.match(attrSql, /cp_lu\.id IS NOT NULL\s+AND\s+cp_lu\.deleted_at IS NULL/i, 'has_creator_studio must require live non-deleted competitor_profiles row');
    assert.match(attrCpSql, /cp\.id IS NOT NULL\s+AND\s+cp\.deleted_at IS NULL\s+AND\s+st\.profile_status\s*=\s*'active'/i);
    assert.match(attrSql, /FROM folder_competitor_items fci_st\s+WHERE fci_st\.workspace_id =/i, 'has_creator_studio must scope folder_competitor_items to workspace');
    assert.equal(/JOIN keyword_folders kf_st/i.test(attrSql), false, 'has_creator_studio must omit redundant JOIN keyword_folders kf_st');
    assert.equal(/workspace_creator_tracked_pins/i.test(attrSql), false, 'Must not regress Pulse radar forbidden table lock');
  });

  it('delegates campaign-creators-surface-sql, watchlist-queries, and newborn queries-candidates to unified active creator status', async () => {
    const serpCreatorsSql = await renderSqlFragment((sql) => buildFolderFiveSurfaceCreatorHandlesSql(sql, { workspaceId: 3, folderId: 9, keywordId: 11, excludedHandles: ['pinterest'] }));
    assert.match(serpCreatorsSql, /tc_nb\.cache_kind\s*=\s*'creator_non_business'/i);
    assert.match(serpCreatorsSql, /tc_nb\.expires_at\s*>\s*NOW\(\)/i);
    assert.equal(/'creator:'\s*\|\||36500\s*days/i.test(serpCreatorsSql), false);

    const wlSql = createMockSql((q) => {
      if (/GROUP BY entity_type/i.test(q)) return [];
      return [];
    });
    await listWatchlist(wlSql, { workspaceId: 4, entityType: 'creator' });
    const wlQuery = wlSql.calls.find((c) => /has_creator_studio/i.test(c.sql))?.sql || '';
    assert.match(wlQuery, /cp\.id IS NOT NULL AND cp\.deleted_at IS NULL AND COALESCE\(cp\.profile_status, 'active'\) = 'active' AND NOT/i);
    assert.equal(/'creator:'\s*\|\|/i.test(wlQuery), false);

    for (const sort of ['golden_score', 'save_velocity']) {
      const nbSql = createMockSql((q) => {
        if (/FROM keyword_folders/i.test(q)) return [{ id: 22, workspace_id: 4, name: 'Camp 22' }];
        if (/COUNT\(\*\)::int/i.test(q)) return [{ total: 0 }];
        return [];
      });
      await listNewbornCandidates(nbSql, { workspace_id: 4, folder_id: 22, sort });
      const listCall = nbSql.calls.find((c) => /creator_attribution/i.test(c.sql));
      assert.ok(listCall, `listNewbornCandidates(sort=${sort}) must delegate to creatorAttributionFlagsSql`);
      assert.match(listCall.sql, /st\.profile_status\s*=\s*'active'/i);
      assert.match(listCall.sql, /campaign_dismissed_pins/i);
      assert.equal(/dismissed_folder_ids/i.test(listCall.sql), false);
    }

    const activeRow = enrichCandidateRow({
      pin_id: '910000000001',
      origin_creator_username: 'biz_studio_chef',
      creator_attribution: { has_creator_studio: true, profile_status: 'active', is_personal: false }
    });
    const removed404Row = enrichCandidateRow({
      pin_id: '910000000002',
      origin_creator_username: 'gone_404_chef',
      creator_has_studio: true,
      creator_profile_status: 'removed_404',
      creator_attribution: { has_creator_studio: false, profile_status: 'removed_404', is_personal: false }
    });
    const personalRow = enrichCandidateRow({
      pin_id: '910000000003',
      origin_creator_username: 'personal_only_user',
      creator_attribution: { has_creator_studio: false, profile_status: 'personal', is_personal: true }
    });
    const crossWsRow = enrichCandidateRow({
      pin_id: '910000000004',
      origin_creator_username: 'other_ws_chef',
      creator_attribution: { has_creator_studio: false, profile_status: 'active', is_personal: false }
    });
    assert.deepEqual(
      [activeRow.creator_has_studio, removed404Row.creator_has_studio, personalRow.creator_has_studio, crossWsRow.creator_has_studio],
      [true, false, false, false]
    );
    assert.deepEqual(
      [activeRow.creator_profile_status, removed404Row.creator_profile_status, personalRow.creator_profile_status],
      ['active', 'removed_404', 'personal']
    );
  });
});

describe('113. Wave 2 Track D — Single Campaign Dismissal SSOT (campaign_dismissed_pins ONLY)', () => {
  it('retires dismissed_folder_ids across provenance, seeds, scope, provenance CTE, and folder counters', async () => {
    const notDismExplicit = await renderSqlFragment((sql) => buildNewbornNotDismissedPinSql(sql, { workspaceId: 3, folderId: 15, wnpAlias: 'wnp' }));
    const notDismCorrelated = await renderSqlFragment((sql) => buildNewbornNotDismissedPinSql(sql, { folderId: 15, wnpAlias: 'wnp' }));
    const notDismCampaign = await renderSqlFragment((sql) => buildCampaignNotDismissedPinSql(sql, { workspaceId: 3, folderId: 15, pinIdExpr: 'ctp.pin_id' }));
    const ownSql = await renderSqlFragment((sql) => buildFolderNewbornOwnershipSql(sql, 3, 15));
    const seedsSql = await renderSqlFragment((sql) => buildCampaignUnifiedSeedsCteSql(sql, 3));
    const scopeSql = await renderSqlFragment((sql) => buildCampaignPinMembershipUnionSql(sql, { fid: 15, wid: 3 }));
    const provSql = await renderSqlFragment((sql) => buildPinCampaignMembershipsSql(sql, { wid: 3, pinId: '920000000001' }));
    const countersSql = await renderSqlFragment((sql) => buildFolderPinsAndEntityCtesSql(sql, { wid: 3, isSingle: true, fid: 15 }));

    for (const [label, text] of [
      ['buildNewbornNotDismissedPinSql(explicit)', notDismExplicit],
      ['buildNewbornNotDismissedPinSql(correlated)', notDismCorrelated],
      ['buildCampaignNotDismissedPinSql(explicit)', notDismCampaign],
      ['buildFolderNewbornOwnershipSql', ownSql],
      ['buildCampaignUnifiedSeedsCteSql', seedsSql],
      ['buildCampaignPinMembershipUnionSql', scopeSql],
      ['buildPinCampaignMembershipsSql', provSql],
      ['buildFolderPinsAndEntityCtesSql', countersSql]
    ]) {
      assert.match(text, /campaign_dismissed_pins/i, `${label} must query campaign_dismissed_pins`);
      assert.equal(/dismissed_folder_ids/i.test(text), false, `${label} must have 0 dismissed_folder_ids references`);
    }
    assert.match(notDismCorrelated, /cdp\.workspace_id = wnp\.workspace_id/i);
  });

  it('enforces 5-surface admissibility on dismiss and DELETEs campaign_dismissed_pins on re-add & promotion (0 dismissed_folder_ids)', async () => {
    const dismSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 18, workspace_id: 2, name: 'Test Camp' }];
      if (/SELECT DISTINCT ksp\.pin_id/i.test(q)) return [{ pin_id: '920000000001' }];
      if (/UPDATE campaign_tracked_pins/i.test(q)) return [{ pin_id: '920000000002', source_type: 'related' }];
      if (/INSERT INTO public\.campaign_dismissed_pins/i.test(q)) return [{ pin_id: '920000000002' }, { pin_id: '920000000003' }];
      return [];
    });

    const bulk = await bulkDismissCampaignTrackedPins(dismSql, {
      folderId: 18, workspaceId: 2, pinIds: ['920000000001', '920000000002', '920000000003']
    });
    assert.deepEqual([bulk.dismissed_count, bulk.active_search_skipped_count, bulk.folder_scoped_dismiss], [2, 1, true]);
    const cdpInsert = dismSql.calls.find((c) => /INSERT INTO public\.campaign_dismissed_pins/i.test(c.sql))?.sql || '';
    assert.match(cdpInsert, /p_id ~ '\^\[0-9\]\{10,30\}\$'/);
    assert.match(cdpInsert, /workspace_newborn_pins wnp/i);
    assert.match(cdpInsert, /keyword_serp_positions ksp_d[\s\S]*ksp_d\.is_displaced = TRUE/i);
    assert.match(cdpInsert, /campaign_pin_graph_seeds cpgs_d[\s\S]*candidate_graph_nodes cgn_d/i);
    assert.match(cdpInsert, /cluster_seeds cs_d[\s\S]*cs_d\.last_crawled_at IS NOT NULL/i);
    assert.equal(dismSql.calls.some((c) => /UPDATE workspace_newborn_pins|dismissed_folder_ids/i.test(c.sql)), false);

    const singleSkip = await removeCampaignTrackedPin(dismSql, { folderId: 18, workspaceId: 2, pinId: '920000000001' });
    assert.deepEqual([singleSkip.dismissed_count, singleSkip.active_search_skipped_count, singleSkip.folder_scoped_dismiss], [0, 1, false]);

    const addSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 18, workspace_id: 2, name: 'Test Camp' }];
      if (/SELECT EXISTS/i.test(q) || /AS visible/i.test(q) || /AS anchor_ts/i.test(q)) return [{ visible: true, owned: true, pin_id: '920000000002', anchor_ts: new Date().toISOString() }];
      if (/INSERT INTO campaign_tracked_pins/i.test(q)) return [{ pin_id: '920000000002' }];
      return [];
    });
    await addCampaignTrackedPins(addSql, {
      folderId: 18, workspaceId: 2, pinIds: ['920000000002'], sourceType: 'related'
    });
    assert.ok(addSql.calls.some((c) => /DELETE FROM public\.campaign_dismissed_pins/i.test(c.sql)));
    assert.equal(addSql.calls.some((c) => /dismissed_folder_ids/i.test(c.sql)), false);

    const promoSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 18, workspace_id: 2, name: 'Test Camp' }];
      if (/FROM workspace_newborn_pins/i.test(q)) {
        return [{ workspace_id: 2, pin_id: '920000000003', stage: 'discovered', folder_id: 18, seed_query: 'matcha cake' }];
      }
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 77, keyword: 'matcha cake' }];
      return [];
    });
    await promoteNewbornCandidates(promoSql, {
      pinIds: ['920000000003'], workspaceId: 2, destinations: { promote_to_daily_ssot: true, folder_id: 18 }
    });
    assert.ok(promoSql.calls.some((c) => /DELETE FROM public\.campaign_dismissed_pins/i.test(c.sql)));
    assert.equal(promoSql.calls.some((c) => /dismissed_folder_ids/i.test(c.sql)), false);
  });

  it('excludes campaign_dismissed_pins in folder-scoped Newborn harvester and preserves hyd.root_pin telemetry on repin unwrap', async () => {
    const candMap = new Map([
      ['930000000001', { pin_id: '930000000001', title: 'Dismissed Pin' }],
      ['930000000002', { pin_id: '930000000002', title: 'Kept Pin' }]
    ]);
    const filtSql = createMockSql((q) => {
      if (/FROM campaign_dismissed_pins/i.test(q)) return [{ pin_id: '930000000001' }];
      return [];
    });
    const filtRes = await filterKnownAndDiscardedCandidates(filtSql, {
      pinIds: ['930000000001', '930000000002'], workspaceId: 5, folderId: 31, candidateMap: candMap
    });
    assert.deepEqual(filtRes.remainingIds, ['930000000002']);
    assert.equal(filtRes.dismissedSkippedCount, 1);
    assert.equal(candMap.has('930000000001'), false);

    const noFolderSql = createMockSql(() => []);
    await filterKnownAndDiscardedCandidates(noFolderSql, {
      pinIds: ['930000000002'], workspaceId: 5, folderId: null, candidateMap: candMap
    });
    assert.equal(noFolderSql.calls.some((c) => /campaign_dismissed_pins/i.test(c.sql)), false, 'Non-folder hunt must skip campaign_dismissed_pins query');

    const preMap = new Map([
      ['930000000001', { pin_id: '930000000001' }],
      ['930000000002', { pin_id: '930000000002' }]
    ]);
    const preSql = createMockSql((q) => (/FROM campaign_dismissed_pins/i.test(q) ? [{ pin_id: '930000000001' }] : []));
    const preRes = await preHydrateCandidatesFromDb(preSql, {
      pinIds: ['930000000001', '930000000002'], workspaceId: 5, folderId: 31, candidateMap: preMap
    });
    assert.equal(preRes, 0);
    assert.equal(preMap.has('930000000001'), false);
    assert.equal(preMap.has('930000000002'), true);

    const upsertSql = createMockSql((q) => (/FROM campaign_dismissed_pins/i.test(q) ? [{ pin_id: '930000000001' }] : []));
    const upsertRes = await upsertStagedCandidatesBatch(upsertSql, [{ pin_id: '930000000001', title: 'Blocked' }], {
      workspaceId: 5, folderId: 31
    });
    assert.equal(upsertRes.upserted, 0);
    assert.equal(upsertSql.calls.some((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql)), false);

    let chunkTxCount = 0;
    const chunkSql = createMockSql((q) => (/FROM campaign_dismissed_pins/i.test(q) ? [{ pin_id: '930000000001' }] : []));
    const origChunkBegin = chunkSql.begin;
    chunkSql.begin = async (fn) => { chunkTxCount++; return origChunkBegin(fn); };
    const bulk305 = Array.from({ length: 305 }, (_, i) => ({
      pin_id: String(930000000001 + i), title: `Cand ${i}`, qualified: true, save_count: 100
    }));
    const chunkRes = await upsertStagedCandidatesBatch(chunkSql, bulk305, { workspaceId: 5, folderId: 31, runId: 55 });
    assert.deepEqual([chunkRes.upserted, chunkRes.discarded_skipped_count, chunkTxCount], [304, 1, 2], '304 non-dismissed candidates must chunk into 2 atomic 300-row transactions');

    const hydMap = new Map([
      ['940000000001', {
        pin_id: '940000000001',
        title: 'Child Repin Title',
        seed_query: 'ceramic mug',
        discovered_surfaces: ['ideas_feeds'],
        save_count: 9999,
        repin_count: 4444,
        has_explicit_saves: true,
        has_explicit_repins: true,
        is_repin: true
      }]
    ]);
    const funnel = { matched_repins: 1, hydrated_pins: 0, board_repins_unwrapped: 0 };
    const batchRes = await runPinHydrationBatch(
      [{ pin_id: '940000000001' }],
      {
        router: {},
        rootPinCache: new Map(),
        nowMs: Date.now(),
        resolveRootPin: true,
        signal: null,
        candidateMap: hydMap,
        attemptedHydrationPinIds: new Set(),
        funnel,
        ingestCandidate: () => {},
        reportProgress: async () => {},
        state: { cancelledTriggered: false, hydrationRateLimitedGlobal: false, salvageTriggered: false, stopReason: null },
        hydratePinFn: async () => ({
          ok: true,
          status: 200,
          pin: {
            pin_id: '940000000001',
            is_repin: true,
            root_pin_id: '940000009999',
            root_age_verified: true,
            title: 'Child Repin Title',
            pinner_username: 'repinner_child',
            save_count: 9999,
            repin_count: 4444,
            is_hydrated: true,
            pin_resource_checked: true,
            visual_annotations: ['Ceramic Mug']
          },
          root_pin: {
            pin_id: '940000009999',
            title: 'Authentic Root Pin Title',
            pinner_username: 'authentic_root_creator',
            origin_creator_username: 'authentic_root_creator',
            clean_domain: 'authentic-root.com',
            save_count: 120,
            repin_count: 18,
            has_explicit_saves: true,
            has_explicit_repins: true,
            is_repin: false,
            is_hydrated: true,
            metadata: { root_tag: 'preserved' }
          }
        })
      }
    );
    assert.equal(batchRes.unwrappedIds.has('940000009999'), true);
    assert.equal(hydMap.has('940000000001'), false);
    const rootEntry = hydMap.get('940000009999');
    assert.equal(rootEntry.pin_id, '940000009999');
    assert.equal(rootEntry.title, 'Authentic Root Pin Title');
    assert.equal(rootEntry.pinner_username, 'authentic_root_creator');
    assert.equal(rootEntry.clean_domain, 'authentic-root.com');
    assert.equal(rootEntry.save_count, 120, 'Authoritative lower hyd.root_pin save_count must override child repin count');
    assert.equal(rootEntry.repin_count, 18, 'Authoritative lower hyd.root_pin repin_count must override child repin count');
    assert.equal(rootEntry.has_explicit_saves, true);
    assert.equal(rootEntry.has_explicit_repins, true);
    assert.equal(rootEntry.is_repin, false, 'Authoritative hyd.root_pin is_repin=false must override child is_repin=true');
    assert.equal(rootEntry.metadata?.root_tag, 'preserved', 'hyd.root_pin metadata must be preserved');
    assert.ok(rootEntry.metadata?.deep_dna_checked_at, 'stage1MetaPatch deep_dna_checked_at must be preserved non-destructively');
    assert.equal(rootEntry.unwrapped_from_repin_id, '940000000001');
  });
});

describe('113. Wave 2 Track D — [G1] Smart Pruning & R2-S1-P1-01 Domain Dossier Dismissal', () => {
  it('[G1] pruneFolderPins validates keyword_ids, sorts campaign_dismissed_pins ASC, and never writes keyword_ignored_pins or deletes ksp', async () => {
    const unownedSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 25, workspace_id: 3, name: 'Camp 25' }];
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: false, other_workspace_count: 1 }];
      return [];
    });
    await assert.rejects(
      () => pruneFolderPins(unownedSql, 25, { dry_run: false, keyword_ids: [808], scope: 'displaced' }, { workspaceId: 3 }),
      (err) => (err?.status ?? err?.statusCode) === 404
    );

    const pruneSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 25, workspace_id: 3, name: 'Camp 25' }];
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/WITH membership_union AS/i.test(q)) {
        return [
          { keyword_id: 10, kw_ids: [10], pin_id: '950000000009', daily_save_velocity: 0 },
          { keyword_id: 10, kw_ids: [10], pin_id: '950000000002', daily_save_velocity: 0 }
        ];
      }
      if (/DELETE FROM campaign_tracked_pins/i.test(q)) return [{ pin_id: '950000000002' }];
      return [];
    });
    const out = await pruneFolderPins(pruneSql, 25, {
      dry_run: false, scope: 'all_non_active', keyword_ids: [10], min_days_tracked: 3, max_daily_save_velocity: 0, min_pin_age_days: 30
    }, { workspaceId: 3 });
    assert.deepEqual([out.pruned_count, out.pruned_pins, out.dismissed_pins, out.untracked_campaign_pins], [2, 2, 2, 1]);
    const cdpCall = pruneSql.calls.find((c) => /INSERT INTO public\.campaign_dismissed_pins/i.test(c.sql));
    assert.ok(cdpCall && /'smart_pruning'/i.test(cdpCall.sql));
    assert.deepEqual(cdpCall.values.find((v) => Array.isArray(v)), ['950000000002', '950000000009'], 'dismissiblePinIds must be sorted ASC');
    assert.equal(pruneSql.calls.some((c) => /INSERT\s+INTO\s+(?:public\.)?keyword_ignored_pins|UPDATE\s+(?:public\.)?keyword_ignored_pins|DELETE\s+FROM\s+(?:public\.)?keyword_(?:ignored_pins|serp_positions)/i.test(c.sql)), false);
  });

  it('R2-S1-P1-01 excludes campaign_dismissed_pins on displaced SERP rows while preserving Active SERP K1 auto-resurrection in Domain Dossier', async () => {
    const serpSql = createMockSql(() => []);
    await queryDomainSerpPins(serpSql, {
      cleanDomain: 'example-blog.com', isOrganicVault: false, fId: 44, kId: null, wid: 2,
      guardQueryTimeout: (err) => { throw err; }
    });
    const serpQuery = serpSql.calls[0].sql;
    assert.match(serpQuery, /ksp\.is_displaced = FALSE/i);
    assert.match(serpQuery, /NOT EXISTS\s*\(\s*SELECT 1 FROM campaign_dismissed_pins cdp/i);
    assert.match(serpQuery, /cdp\.workspace_id = ksp\.workspace_id[\s\S]*cdp\.folder_id = \$\d+[\s\S]*cdp\.pin_id = ksp\.pin_id/i);

    const crossSql = createMockSql(() => []);
    await queryDomainCrossFootprint(crossSql, {
      cleanUsernames: ['studio_chef'], cleanDomain: 'example-blog.com', fId: 44, kId: null, wid: 2,
      guardQueryTimeout: (err) => { throw err; }
    });
    const crossQuery = crossSql.calls[0].sql;
    assert.match(crossQuery, /ksp\.is_displaced = FALSE/i);
    assert.match(crossQuery, /NOT EXISTS\s*\(\s*SELECT 1 FROM campaign_dismissed_pins cdp/i);
    assert.match(crossQuery, /cdp\.workspace_id = ksp\.workspace_id[\s\S]*cdp\.folder_id = \$\d+[\s\S]*cdp\.pin_id = ksp\.pin_id/i);
  });

  it('locks Track B zero-404 gates across Cmd+K autocomplete, Domain creator statuses, and Watchlist formatter', async () => {
    const { queryAutocompleteCreators } = await import('../src/modules/search/autocomplete-queries.mjs');
    const { loadWorkspaceCreatorStatuses } = await import('../src/modules/domains/domain-official-owners-pure.mjs');
    const { formatWatchlistListItem } = await import('../src/modules/workspaces/watchlist-formatter.mjs');

    const cmdSql = createMockSql(() => []);
    await queryAutocompleteCreators(cmdSql, {
      wid: 2, lim: 10,
      norm: { creatorLower: 'chef', creatorMatchPattern: '%chef%', creatorPrefixPattern: 'chef%' }
    });
    const cmdQ = cmdSql.calls[0].sql;
    assert.match(cmdQ, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'removed_404'\s+AND\s+cp\.deleted_at\s+IS\s+NULL/i);
    assert.match(cmdQ, /AND\s+NOT\s*\(/i);
    assert.equal(/cp\.last_synced_at\s+IS\s+NULL\s+OR/i.test(cmdQ), false, 'Cmd+K must never allow unsynced personal/404 bypass');

    const domStatusSql = createMockSql(() => [
      { handle: 'active_biz', profile_status: 'active', deleted_at: null, is_enrolled_active_business: true },
      { handle: 'gone_biz', profile_status: 'removed_404', deleted_at: '2025-12-01T00:00:00Z', is_enrolled_active_business: false }
    ]);
    const stMap = await loadWorkspaceCreatorStatuses(domStatusSql, 2, ['active_biz', 'gone_biz']);
    assert.deepEqual(stMap.get('active_biz'), { is_tracked_in_workspace: true, is_personal_account: false, is_removed_404: false, profile_status: 'active' });
    assert.deepEqual(stMap.get('gone_biz'), { is_tracked_in_workspace: false, is_personal_account: false, is_removed_404: true, profile_status: 'removed_404' });

    const emptyCamps = { campaignsByPin: new Map(), campaignsByCreator: new Map(), campaignsByDomain: new Map() };
    const wl404 = formatWatchlistListItem({
      id: 1, workspace_id: 2, entity_type: 'creator', entity_key: 'gone_biz', competitor_id: 9,
      creator_profile_status: 'removed_404', creator_deleted_at: '2025-12-01T00:00:00Z', has_creator_studio: true,
      creator_last_pin_at: '2025-11-20T12:00:00Z'
    }, 2, emptyCamps);
    assert.deepEqual([wl404.has_creator_studio, wl404.creator_is_removed_404, wl404.creator_last_pin_source], [false, true, 'profile']);
  });
});
