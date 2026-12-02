/**
 * tests/07-creators-watchlist.test.mjs
 *
 * Pure behavioral suite for Creator Hub CRUD & IDOR isolation, dead 0/0 & 1/1
 * multi-strike pruning (`last_synced_at IS NOT NULL`, `own`/`system` guards,
 * workspace-scoped shared creator unlinking), `jsonb_typeof` metadata merge guards,
 * `qualifyPin` explicit 0 velocity, `getCompetitorDetail` negative deltas &
 * numeric-prefix handle lookup (`'12tomatoes'`) + lowercase `'uploaded by user'`,
 * `GET /api/creators` WS2+ `503` fail-closed & `?folder_id=42` scoping,
 * `/quick-pulse`/`/deep-harvest`/`/audit-sweep` cross-workspace `404` & `pruned: true`
 * short-circuiting, retired `/api/competitors/*` 404 vs canonical `/api/creators/*`,
 * `updateWatchlistItem` cross-workspace downgrade isolation, and `pruneOrphanCandidateGraphNodes`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  pruneDeadZeroOneCreators,
  addCompetitorSeeds,
  syncCompetitorProfile,
  trackCompetitor,
  getCompetitorRules,
  saveCompetitorRules,
  getQualificationRules,
  updateQualificationRules
} from '../src/modules/creators/competitors-crud.mjs';
import {
  deriveBrandPreviewAlias,
  computePinStage,
  getCompetitorDetail
} from '../src/modules/creators/creator-analytics.mjs';
import {
  auditSweepCompetitor,
  quickPulseCreator,
  deepHarvestCreator,
  syncFullCreatorCatalog
} from '../src/modules/creators/creator-harvest-and-archive.mjs';
import {
  DEFAULT_CREATOR_HUB_SETTINGS
} from '../src/modules/creators/settings.mjs';
import { qualifyPin } from '../src/domain/normalizers.mjs';
import {
  toggleFolderCreatorTracking,
  bulkPulseTrackFolderCreators
} from '../src/modules/keywords/folders-crud.mjs';
import {
  updateCreatorPhase1Metadata,
  flushCreatorProfilesChunk
} from '../scripts/creator-velocity-crawler.mjs';
import {
  normalizeCreatorHandle,
  isSameCreatorAccount,
  normalizeCandidateGraphEdge,
  deduplicateAndSortCandidateEdges,
  pruneOrphanCandidateGraphNodes
} from '../src/modules/related-pins/graph-writer.mjs';
import {
  normalizeWatchlistEntityKey,
  listWatchlist,
  updateWatchlistItem
} from '../src/modules/workspaces/tracking.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp
} from './helpers/mock-harness.mjs';

describe('07. Creator Pruning, Analytics Helpers, Qualification & Metadata Merge Guards', () => {
  it('prunes synced 0/0 & 1/1 dead creators with last_synced_at & multi-strike >= 2 while protecting own/system accounts', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('monthly_reach')) {
        return [{ id: 88, username: 'dead_zero_bot' }];
      }
      if (q.includes('DELETE FROM competitor_seed_pins')) {
        return [{ pin_id: '111111111111111' }];
      }
      if (q.includes('DELETE FROM workspace_watchlist')) {
        return [{ id: 9 }];
      }
      if (q.includes('DELETE FROM competitor_profiles')) {
        return [{ id: 88, username: 'dead_zero_bot' }];
      }
      return [];
    });

    const res = await pruneDeadZeroOneCreators(sql, { requireMultiStrike: true });
    assert.equal(res.deleted_count, 1);
    assert.deepEqual(res.deleted_usernames, ['dead_zero_bot']);
    assert.equal(res.deleted_watchlist_count, 1);

    const selectCall = sql.calls.find((c) => c.sql.includes('FROM competitor_profiles'));
    assert.match(selectCall.sql, /last_synced_at IS NOT NULL/i);
    assert.match(selectCall.sql, /dead_zero_one_strikes/i);
    assert.match(selectCall.sql, /own/i);
    assert.match(selectCall.sql, /system/i);
  });

  it('guards all 4 competitor_profiles SQL metadata || merges with jsonb_typeof(...) = object and writes competitor rules to folder_competitor_items', async () => {
    const spySql = createMockSql((q) => {
      if (q.includes('FROM keyword_folders')) return [{ id: 13, workspace_id: 1, name: 'Folder 13' }];
      if (q.includes('SELECT id FROM competitor_profiles WHERE LOWER(username)')) return [];
      if (q.includes('SELECT id, username') && q.includes('FROM competitor_profiles')) return [{ id: 189, username: 'demo_user' }];
      if (q.includes('SELECT id FROM competitor_profiles')) return [{ id: 189 }];
      if (q.includes('INSERT INTO competitor_profiles')) return [{ id: 189, username: 'demo_user' }];
      if (q.includes('UPDATE competitor_profiles')) return [{ id: 189, username: 'demo_user', rules: {} }];
      if (q.includes('UPDATE folder_competitor_items')) return [{ folder_id: 13, rules: { tier1_min_saves: 150 } }];
      if (q.includes('SELECT id FROM folder_competitor_items')) return [];
      return [];
    });

    await trackCompetitor(spySql, { username: 'demo_user', tracking_mode: 'pulse_only' });
    await saveCompetitorRules(spySql, 189, { tier1_min_saves: 150 }, { workspaceId: 1 });
    await updateCreatorPhase1Metadata(spySql, 189, 'boards_ready', 'run_123');
    await flushCreatorProfilesChunk(spySql, [{
      competitor_id: 189,
      display_name: 'Demo',
      avatar_url: null,
      monthly_reach: 50000,
      delta_reach_24h: 100,
      reach_delta_7d: 500,
      profile_views: 60000,
      delta_views_24h: 120,
      views_delta_7d: 600,
      total_pins: 20,
      delta_pins_24h: 1,
      pins_delta_7d: 2,
      total_boards: 3,
      delta_boards_24h: 0,
      boards_delta_7d: 0,
      follower_count: 500,
      activity_status: 'active',
      tracking_mode: 'full',
      custom_label: '',
      meta_update: { last_mode: 'A' }
    }]);
    await toggleFolderCreatorTracking(spySql, 13, 'demo_user');

    const mergeQueries = spySql.calls.map((c) => c.sql).filter((q) => q.includes('competitor_profiles') && q.includes('||'));
    assert.equal(mergeQueries.length, 4, `Expected 4 competitor_profiles metadata merge queries, got ${mergeQueries.length}`);
    assert.ok(
      spySql.calls.some((c) => c.sql.includes('UPDATE folder_competitor_items') && c.sql.includes('qualification_rules')),
      'saveCompetitorRules must write folder_competitor_items.qualification_rules instead of competitor_profiles.metadata'
    );
    for (const q of mergeQueries) {
      assert.match(
        q,
        /CASE\s+WHEN\s+jsonb_typeof\((?:(?:competitor_profiles|cp)\.)?metadata\)\s*=\s*'object'\s+THEN\s+(?:(?:competitor_profiles|cp)\.)?metadata\s+ELSE\s+'\{\}'::jsonb\s+END/i
      );
      assert.equal(/COALESCE\((?:(?:competitor_profiles|cp)\.)?metadata,\s*'\{\}'::jsonb\)\s*\|\|/i.test(q), false);
    }
  });

  it('scopes getQualificationRules/updateQualificationRules to workspace_settings, enforces 404 on foreign saveCompetitorRules, and scopes addCompetitorSeeds by workspace_id', async () => {
    const wsQualStore = new Map();
    const qualSql = createMockSql((q, vals) => {
      if (q.includes('SELECT qualification_rules AS rules') && q.includes('FROM workspace_settings')) {
        const wid = Number(vals[0]);
        return wsQualStore.has(wid) ? [{ rules: wsQualStore.get(wid), updated_at: '2026-12-01T00:00:00Z' }] : [];
      }
      if (q.includes('INSERT INTO workspace_settings') && q.includes('qualification_rules')) {
        const wid = Number(vals[0]);
        const rulesObj = JSON.parse(String(vals[1] || '{}'));
        wsQualStore.set(wid, rulesObj);
        return [{ rules: rulesObj, updated_at: '2026-12-01T00:00:00Z' }];
      }
      return [];
    });

    await updateQualificationRules(qualSql, { tier1_min_saves: 777 }, { workspaceId: 2 });
    const ws2Rules = await getQualificationRules(qualSql, { workspaceId: 2 });
    const ws1Rules = await getQualificationRules(qualSql, { workspaceId: 1 });
    assert.equal(ws2Rules.tier1_min_saves, 777);
    assert.equal(ws2Rules.workspace_id, 2);
    assert.notEqual(ws1Rules.tier1_min_saves, 777, 'WS2 qualification rules must never leak into WS1');
    assert.equal(qualSql.calls.some((c) => c.sql.includes('app_settings')), false);

    // Foreign workspace saveCompetitorRules & getCompetitorRules -> 404 when requireWorkspaceMembership: true
    const foreignRuleSql = createMockSql((q) => {
      if (q.includes('SELECT id, username') && q.includes('FROM competitor_profiles')) return [{ id: 91, username: 'ws1_creator' }];
      if (q.includes('SELECT id FROM competitor_profiles')) return [{ id: 91 }];
      if (q.includes('UPDATE folder_competitor_items')) return [];
      if (q.includes('FROM folder_competitor_items')) return [];
      if (q.includes('FROM workspace_watchlist')) return [];
      return [];
    });
    await assert.rejects(
      () => saveCompetitorRules(foreignRuleSql, 91, { tier1_min_saves: 250 }, { workspaceId: 2, requireWorkspaceMembership: true }),
      (err) => err?.status === 404
    );
    await assert.rejects(
      () => getCompetitorRules(foreignRuleSql, 91, { workspaceId: 2, requireWorkspaceMembership: true }),
      (err) => err?.status === 404
    );
    assert.equal(foreignRuleSql.calls.some((c) => c.sql.includes('UPDATE competitor_profiles')), false);

    // addCompetitorSeeds binds workspace_id and uses composite ON CONFLICT (workspace_id, competitor_id, pin_id)
    let capturedSeedRecords = [];
    const scopedSeedSql = createMockSql((q, vals) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 15 }];
      if (/INSERT INTO competitor_seed_pins/i.test(q)) {
        capturedSeedRecords = JSON.parse(String(vals[0] || '[]'));
        return capturedSeedRecords.map((r) => ({ pin_id: r.pin_id }));
      }
      return [];
    });
    const addRes = await addCompetitorSeeds(scopedSeedSql, 15, ['1098245059167667976'], { workspaceId: 2 });
    assert.equal(addRes.added_count, 1);
    assert.equal(capturedSeedRecords[0]?.workspace_id, 2);
    const seedInsertCall = scopedSeedSql.calls.find((c) => c.sql.includes('INSERT INTO competitor_seed_pins'));
    assert.ok(seedInsertCall && seedInsertCall.sql.includes('ON CONFLICT (workspace_id, competitor_id, pin_id)'));
    assert.ok(seedInsertCall.sql.includes('RETURNING pin_id'));

    // Watchlist-only creator: saveCompetitorRules persists into workspace_watchlist.metadata via jsonb_set & getCompetitorRules reads it back
    const watchlistRulesStore = new Map([['2:wl_only_creator', {}]]);
    const wlRuleSql = createMockSql((q, vals) => {
      if (q.includes('SELECT id, username') && q.includes('FROM competitor_profiles')) {
        return Number(vals[0]) === 95 ? [{ id: 95, username: 'wl_only_creator' }] : [{ id: 96, username: 'untracked_creator' }];
      }
      if (q.includes('SELECT id FROM competitor_profiles')) {
        return [{ id: Number(vals[0]) }];
      }
      if (q.includes('UPDATE folder_competitor_items') || q.includes('FROM folder_competitor_items')) {
        return [];
      }
      if (q.includes('UPDATE workspace_watchlist') && q.includes('jsonb_set')) {
        const rulesObj = JSON.parse(String(vals[0] || '{}'));
        const wid = Number(vals[1]);
        const uname = String(vals[2] || '').toLowerCase();
        const key = `${wid}:${uname}`;
        if (!watchlistRulesStore.has(key)) return [];
        watchlistRulesStore.set(key, rulesObj);
        return [{ rules: rulesObj }];
      }
      if (q.includes("metadata->'qualification_rules'") && q.includes('FROM workspace_watchlist')) {
        const wid = Number(vals[0]);
        const uname = String(vals[1] || '').toLowerCase();
        const key = `${wid}:${uname}`;
        if (!watchlistRulesStore.has(key)) return [];
        return [{ rules: watchlistRulesStore.get(key) }];
      }
      return [];
    });

    const wlSaved = await saveCompetitorRules(wlRuleSql, 95, { tier1_min_saves: 420 }, { workspaceId: 2, requireWorkspaceMembership: true });
    assert.equal(wlSaved.ok, true);
    assert.equal(wlSaved.rules.tier1_min_saves, 420);
    assert.ok(
      wlRuleSql.calls.some((c) => c.sql.includes('UPDATE workspace_watchlist') && c.sql.includes('jsonb_set') && c.values.includes(2)),
      'Watchlist-only saveCompetitorRules must persist into workspace_watchlist.metadata via jsonb_set'
    );
    assert.equal(wlRuleSql.calls.some((c) => c.sql.includes('UPDATE competitor_profiles')), false);

    const wlLoaded = await getCompetitorRules(wlRuleSql, 95, { workspaceId: 2, requireWorkspaceMembership: true });
    assert.equal(wlLoaded.rules.tier1_min_saves, 420);
    await assert.rejects(
      () => saveCompetitorRules(wlRuleSql, 96, { tier1_min_saves: 420 }, { workspaceId: 2, requireWorkspaceMembership: true }),
      (err) => err?.status === 404
    );
    await assert.rejects(
      () => getCompetitorRules(wlRuleSql, 96, { workspaceId: 2, requireWorkspaceMembership: true }),
      (err) => err?.status === 404
    );

    // syncFullCreatorCatalog, deepHarvestCreator, and POST /api/creators/sync-pins forward workspaceId: 2 into qualification rule queries
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url || '');
      if (u.includes('UserResource')) {
        return new Response(JSON.stringify({
          resource_response: {
            status: 'success',
            data: {
              username: 'ws2_creator',
              full_name: 'WS2 Creator',
              profile_reach: 12000,
              profile_views: 50000,
              monthly_views: 50000,
              follower_count: 800,
              pin_count: 10,
              board_count: 1
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        resource_response: { status: 'success', data: [] }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      const makeForwardSql = () => createMockSql((q) => {
        if (q.includes('FROM workspaces w')) {
          return [
            { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
            { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
          ];
        }
        if (q.includes('FROM competitor_profiles')) {
          return [{
            id: 77,
            username: 'ws2_creator',
            is_active: true,
            account_type: 'competitor',
            monthly_reach: 12000,
            profile_views: 50000,
            total_pins: 10,
            total_boards: 1,
            metadata: {}
          }];
        }
        if (q.includes('INSERT INTO competitor_profiles')) {
          return [{
            id: 77,
            username: 'ws2_creator',
            monthly_reach: 12000,
            profile_views: 50000,
            total_pins: 10,
            total_boards: 1
          }];
        }
        if (q.includes('FROM competitor_boards')) {
          return [{ board_id: 'b1', name: 'Board 1', url: '/ws2_creator/board-1/', metadata: {} }];
        }
        if (q.includes('SELECT qualification_rules AS rules') && q.includes('FROM workspace_settings')) {
          return [{ rules: { tier1_min_saves: 333, master_ingest_enabled: false }, updated_at: '2026-12-01T00:00:00Z' }];
        }
        if (q.includes('FROM folder_competitor_items')) {
          return [{ folder_id: 11, rules: { tier1_min_saves: 333 } }];
        }
        return [];
      });

      const fullCatSql = makeForwardSql();
      await syncFullCreatorCatalog(fullCatSql, 77, 'ws2_creator', {
        workspaceId: 2,
        syncBoardsFirst: false,
        maxPages: 1,
        maxPagesPerBoard: 1
      });
      assert.ok(fullCatSql.calls.some((c) => c.sql.includes('FROM workspace_settings') && c.values.includes(2)));
      assert.ok(fullCatSql.calls.some((c) => c.sql.includes('FROM folder_competitor_items') && c.values.includes(2)));

      const deepSql = makeForwardSql();
      await deepHarvestCreator(deepSql, 77, {
        workspaceId: 2,
        disableGlobalCookieFallback: true,
        maxPages: 1,
        maxPagesPerBoard: 1
      });
      assert.ok(deepSql.calls.some((c) => c.sql.includes('FROM workspace_settings') && c.values.includes(2)));
      assert.ok(deepSql.calls.some((c) => c.sql.includes('FROM folder_competitor_items') && c.values.includes(2)));

      const routeSyncSql = makeForwardSql();
      const routeSyncApp = makeTestApp({ sql: routeSyncSql });
      try {
        const routeSyncRes = await routeSyncApp.inject({
          method: 'POST',
          url: '/api/creators/sync-pins',
          headers: {
            'x-api-key': TEST_API_KEY,
            'x-workspace-id': '2',
            'content-type': 'application/json'
          },
          payload: { competitor_id: 77, username: 'ws2_creator', mode: 'daily', max_pages: 1 }
        });
        assert.ok(routeSyncRes.statusCode === 200 || routeSyncRes.statusCode === 400);
        assert.ok(routeSyncSql.calls.some((c) => c.sql.includes('FROM workspace_settings') && c.values.includes(2)));
        assert.ok(routeSyncSql.calls.some((c) => c.sql.includes('FROM folder_competitor_items') && c.values.includes(2)));
      } finally {
        await routeSyncApp.close();
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('computes exact brand preview aliases, pin lifecycle stages, Snowflake seeds, explicit 0 velocity qualification, negative deltas, numeric-prefix handle lookup, and lowercase organic queries', async () => {
    assert.ok(DEFAULT_CREATOR_HUB_SETTINGS && typeof DEFAULT_CREATOR_HUB_SETTINGS === 'object');
    assert.equal(deriveBrandPreviewAlias('https://www.foodstudio.com/recipes'), 'preview_foodstudio_com');
    assert.equal(deriveBrandPreviewAlias('spiceupbites.com'), 'preview_spiceupbites_com');
    assert.equal(deriveBrandPreviewAlias('invalid'), '');

    assert.equal(computePinStage(0.2, 0, 30), 'DORMANT');
    assert.equal(computePinStage(1.0, -5, 30), 'COOLING');
    assert.equal(computePinStage(25, 10, 10), 'NEW');
    assert.equal(computePinStage(25, 10, 30), 'GROWING');
    assert.equal(computePinStage(5, 2, 30), 'MATURE');

    assert.equal(normalizeCreatorHandle('  @Creator_One '), 'creator_one');
    assert.equal(isSameCreatorAccount('@Creator_One', 'creator_one'), true);

    // addCompetitorSeeds extracts 6-25 digit Snowflakes and rejects short numbers
    const insertedSeedPins = [];
    const seedSql = createMockSql((q, vals) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 15 }];
      if (/INSERT INTO competitor_seed_pins/i.test(q)) {
        const records = JSON.parse(String(vals[0] || '[]'));
        for (const r of records) insertedSeedPins.push(r.pin_id);
        return records.map((r) => ({ pin_id: r.pin_id }));
      }
      return [];
    });
    await addCompetitorSeeds(seedSql, 15, [
      'https://www.pinterest.com/pin/1098245059167667976/',
      '12345',
      '998877665544332211'
    ]);
    assert.deepEqual(insertedSeedPins, ['1098245059167667976', '998877665544332211']);

    // qualifyPin preserves explicit 0 velocity instead of falling back to saves/age
    const twentyDaysAgo = new Date(Date.now() - 20 * 86400_000).toISOString();
    const qZeroVel = qualifyPin(
      { save_count: 80, daily_save_velocity: 0, created_at_pinterest: twentyDaysAgo },
      { min_saves: 100, min_velocity: 3.5 }
    );
    assert.equal(qZeroVel.qualified, false, 'Explicit 0 velocity must not fall back to saves/age');
    const qOmittedVel = qualifyPin(
      { save_count: 80, created_at_pinterest: twentyDaysAgo },
      { min_saves: 100, min_velocity: 3.5 }
    );
    assert.equal(qOmittedVel.qualified, true, 'Omitted velocity should derive saves/age = 4.0 >= 3.5');

    // getCompetitorDetail preserves negative deltas, handles numeric-prefix username '12tomatoes', and uses lowercase 'uploaded by user'
    const detailSql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) {
        return [{
          id: 21,
          username: '12tomatoes',
          website_url: 'https://12tomatoes.com',
          monthly_reach: 1000,
          profile_views: 2000,
          total_pins: 50
        }];
      }
      if (/FROM competitor_history_snapshots/i.test(q)) {
        return [
          { id: 1, recorded_date: '2026-04-14', monthly_reach: 1500, profile_views: 2500, total_pins: 50, created_at: '2026-04-14T01:00:00Z' },
          { id: 2, recorded_date: '2026-04-15', monthly_reach: 1000, profile_views: 2000, total_pins: 50, created_at: '2026-04-15T01:00:00Z' }
        ];
      }
      return [];
    });
    const detail = await getCompetitorDetail(detailSql, '12tomatoes');
    assert.equal(detail.deltas.reach.change, -500, 'Negative 24h reach delta must be preserved');
    assert.equal(detail.deltas.views.change, -500, 'Negative 24h views delta must be preserved');
    assert.equal(
      detailSql.calls.some((c) => /FROM competitor_profiles WHERE id =/i.test(c.sql)),
      false,
      "Numeric-prefix handle '12tomatoes' must NOT be parsed via parseInt as numeric ID 12"
    );
    assert.ok(
      detailSql.calls.some((c) => /WHERE LOWER\(username\) =/i.test(c.sql) && c.values.includes('12tomatoes'))
    );
    assert.ok(
      detailSql.calls.some((c) => c.sql.includes("LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user'")),
      'creator-analytics.mjs must evaluate organic domains case-insensitively'
    );

    // Candidate graph writer edge normalization, dedupe, and orphan pruning protecting campaign_pin_graph_seeds
    const e1 = normalizeCandidateGraphEdge({
      seed_pin_id: '111111111111111',
      candidate_pin_id: '222222222222222',
      save_count: 300,
      domain: 'https://www.etsy.com/listing/123'
    });
    assert.equal(e1.candidate_pin_id, '222222222222222');

    const deduped = deduplicateAndSortCandidateEdges([
      { seed_pin_id: '111111111111111', candidate_pin_id: '333333333333333', save_count: 50 },
      { seed_pin_id: '111111111111111', candidate_pin_id: '222222222222222', save_count: 100 },
      { seed_pin_id: '111111111111111', candidate_pin_id: '222222222222222', save_count: 150 }
    ]);
    assert.equal(deduped.length, 2);
    assert.equal(deduped[0].candidate_pin_id, '222222222222222');

    const pruneGraphSql = createMockSql(() => []);
    await pruneOrphanCandidateGraphNodes(pruneGraphSql, ['999000111222']);
    assert.ok(
      pruneGraphSql.calls.some((c) => /campaign_pin_graph_seeds/i.test(c.sql)),
      'pruneOrphanCandidateGraphNodes must protect active campaign_pin_graph_seeds'
    );
  });
});

describe('07. Creator Hub Tenant IDOR Isolation, Pruned Short-Circuiting & Watchlist Downgrade Guard', () => {
  it('enforces WS2=404 across /sync, /quick-pulse, /deep-harvest, /audit-sweep with 0 outbound fetches, unlinks shared dead creators without global delete, fails closed 503 on WS2+ list error, and scopes ?folder_id=42', async () => {
    let outboundFetches = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      outboundFetches += 1;
      return new Response(JSON.stringify({
        resource_response: {
          status: 'success',
          data: { username: 'dead_shared', full_name: 'Dead Shared', profile_reach: 0, profile_views: 0, monthly_views: 0, follower_count: 0, pin_count: 0, board_count: 0 }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    try {
      const foreignSql = createMockSql((q, vals) => {
        if (q.includes('FROM workspaces w')) {
          return [
            { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
            { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
          ];
        }
        if (q.includes('SELECT id, username, source_folder_id FROM competitor_profiles') || /FROM competitor_profiles/i.test(q)) {
          return [{ id: 77, username: 'ws1_only_creator', source_folder_id: 13 }];
        }
        if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
          const wid = Number(vals[vals.length - 1]);
          return wid === 1
            ? [{ owned: true, other_workspace_count: 1 }]
            : [{ owned: false, other_workspace_count: 1 }];
        }
        return [];
      });

      const foreignApp = makeTestApp({ sql: foreignSql });
      try {
        const ws2Headers = {
          'x-api-key': TEST_API_KEY,
          'x-workspace-id': '2',
          'content-type': 'application/json'
        };
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/sync', headers: ws2Headers, payload: { username: 'ws1_only_creator' } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/quick-pulse', headers: ws2Headers, payload: { id: 77 } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/deep-harvest', headers: ws2Headers, payload: { id: 77 } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/audit-sweep', headers: ws2Headers, payload: { competitor_id: 77 } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/audit-sweep', headers: ws2Headers, payload: { competitor_ids: [77] } })).statusCode, 404);
      } finally {
        await foreignApp.close();
      }
      assert.equal(outboundFetches, 0, 'Zero outbound Pinterest fetches may execute for cross-workspace rejected creators');

      // Shared dead (0,0) creator in syncCompetitorProfile, auditSweepCompetitor, quickPulseCreator, deepHarvestCreator, bulkPulseTrackFolderCreators
      const makeDeadSharedSql = () => createMockSql((q) => {
        if (/BOOL_OR\(wid\s*=|WITH creator_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
        if (/FROM competitor_profiles/i.test(q)) {
          return [{
            id: 88,
            username: 'dead_shared',
            account_type: 'competitor',
            monthly_reach: 0,
            profile_views: 0,
            total_pins: 0,
            total_boards: 0,
            follower_count: 0,
            dead_zero_one_strikes: 1,
            metadata: { dead_zero_one_strikes: 1 }
          }];
        }
        if (/FROM keyword_folders/i.test(q)) return [{ id: 5, name: 'F5', workspace_id: 2, metadata: {} }];
        if (/INSERT INTO competitor_profiles/i.test(q)) return [{ id: 88, username: 'dead_shared' }];
        return [];
      });

      const syncSql = makeDeadSharedSql();
      const syncPruned = await syncCompetitorProfile(syncSql, 'dead_shared', '', { workspaceId: 1, disableGlobalCookieFallback: true });
      assert.equal(syncPruned.pruned, true);
      assert.equal(syncSql.calls.some((c) => c.sql.includes('DELETE FROM competitor_profiles')), false);

      const sweepSql = makeDeadSharedSql();
      const sweepRes = await auditSweepCompetitor(sweepSql, 88, { cookie: '', disableGlobalCookieFallback: true, workspaceId: 2 });
      assert.equal(sweepRes.ok, true);
      assert.equal(sweepRes.pruned, true);
      assert.equal(sweepRes.deleted, true);
      assert.equal(sweepSql.calls.some((c) => /FROM competitor_boards|FROM competitor_board_pins/i.test(c.sql)), false);
      assert.equal(sweepSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)), false);

      const qpSql = makeDeadSharedSql();
      const qpRes = await quickPulseCreator(qpSql, 88, '', { disableGlobalCookieFallback: true, workspaceId: 2 });
      assert.equal(qpRes.pruned, true);
      assert.equal(qpRes.deleted, true);
      assert.equal(qpSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)), false);

      const dhSql = makeDeadSharedSql();
      const dhRes = await deepHarvestCreator(dhSql, 88, { cookie: '', disableGlobalCookieFallback: true, workspaceId: 2 });
      assert.equal(dhRes.pruned, true);
      assert.equal(dhRes.deleted, true);
      assert.equal(dhSql.calls.some((c) => /FROM universal_master_pins/i.test(c.sql)), false);

      const bulkSql = makeDeadSharedSql();
      const bulkRes = await bulkPulseTrackFolderCreators(bulkSql, 5, { usernames: ['dead_shared'], sync_now: true }, { workspaceId: 2 });
      assert.equal(bulkRes.pruned_dead_count, 1);
      assert.equal(bulkSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)), false);
    } finally {
      globalThis.fetch = origFetch;
    }

    // GET /api/creators on WS2+ fails closed 503 on scope query error
    const failingWs2Sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM workspace_watchlist|FROM folder_competitor_items|FROM keyword_folders/i.test(q)) {
        throw new Error('DB_SCOPE_QUERY_FAILED');
      }
      return [];
    });
    const failingWs2App = makeTestApp({ sql: failingWs2Sql });
    try {
      const ws2ErrRes = await failingWs2App.inject({
        method: 'GET',
        url: '/api/creators?limit=20',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(ws2ErrRes.statusCode, 503);
    } finally {
      await failingWs2App.close();
    }

    // GET /api/creators?folder_id=42 scopes strictly to folder 42 in active workspace
    const folderScopedSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM folder_competitor_items fci/i.test(q)) return [{ competitor_id: 31, handle: 'folder42_creator' }];
      if (/WITH ws_profiles AS/i.test(q)) {
        return [{ total_scoped_creators: 1, active_count: 1, paused_count: 0, competitor_count: 1, own_count: 0, total_audience: 5000, total_impressions: 9000, pins_tracked: 40 }];
      }
      if (/FROM competitor_profiles/i.test(q) && /ORDER BY monthly_reach DESC/i.test(q)) {
        return [{ id: 31, username: 'folder42_creator', monthly_reach: 5000, profile_views: 9000, total_pins: 40 }];
      }
      return [];
    });
    const folderCreatorsApp = makeTestApp({ sql: folderScopedSql });
    try {
      const folderCreatorsRes = await folderCreatorsApp.inject({
        method: 'GET',
        url: '/api/creators?limit=60&workspace_scope=1&folder_id=42',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(folderCreatorsRes.statusCode, 200);
      const folderCreatorsPayload = folderCreatorsRes.json();
      assert.equal(folderCreatorsPayload.competitors.length, 1);
      assert.equal(folderCreatorsPayload.competitors[0].username, 'folder42_creator');
      assert.ok(folderScopedSql.calls.some((c) => /WHERE fci\.folder_id =/i.test(c.sql) && c.values.includes(42)));
    } finally {
      await folderCreatorsApp.close();
    }
  });

  it('syncs tracking_mode=full on upgrade and blocks WS2 metrics_only downgrade when WS1 tracks full catalog or links creator in a folder', async () => {
    // Upgrade syncs competitor_profiles.tracking_mode -> 'full'
    const upgradeSql = createMockSql((q) => {
      if (/UPDATE workspace_watchlist/i.test(q)) {
        return [{ id: 8, workspace_id: 1, entity_type: 'creator', entity_key: 'alice_creator', creator_tracking_mode: 'metrics_full_catalog' }];
      }
      if (/UPDATE competitor_profiles/i.test(q)) return [{ id: 1 }];
      return [];
    });
    await updateWatchlistItem(upgradeSql, { workspaceId: 1, id: 8, creatorTrackingMode: 'metrics_full_catalog' });
    const upQuery = upgradeSql.calls.find((c) => /UPDATE competitor_profiles/i.test(c.sql));
    assert.ok(upQuery);
    assert.equal(upQuery.values[0], 'full');

    // Cross-workspace downgrade guard
    const state = { ws1WatchlistFull: true, ws1FolderLinked: false, competitorTrackingMode: 'full' };
    const downgradeSql = createMockSql((q, vals) => {
      if (/UPDATE workspace_watchlist/i.test(q)) {
        return [{ id: 12, workspace_id: 2, entity_type: 'creator', entity_key: 'alice', creator_tracking_mode: 'metrics_only' }];
      }
      if (/UPDATE competitor_profiles/i.test(q)) {
        const guardsWatchlist = /NOT EXISTS\s*\([\s\S]*FROM workspace_watchlist\s+ww2[\s\S]*ww2\.workspace_id\s*<>[\s\S]*ww2\.creator_tracking_mode\s*=\s*'metrics_full_catalog'/i.test(q);
        const guardsFolders = /NOT EXISTS\s*\([\s\S]*FROM folder_competitor_items\s+fci[\s\S]*JOIN keyword_folders\s+kf[\s\S]*kf\.workspace_id\s*<>/i.test(q);
        const blockedByOtherWs = (guardsWatchlist && state.ws1WatchlistFull) || (guardsFolders && state.ws1FolderLinked);
        if (!blockedByOtherWs) state.competitorTrackingMode = vals[0];
        return blockedByOtherWs ? [] : [{ id: 1 }];
      }
      return [];
    });

    await updateWatchlistItem(downgradeSql, { workspaceId: 2, id: 12, creatorTrackingMode: 'metrics_only' });
    assert.equal(state.competitorTrackingMode, 'full', 'WS2 downgrade blocked while WS1 uses metrics_full_catalog');

    state.ws1WatchlistFull = false;
    state.ws1FolderLinked = true;
    await updateWatchlistItem(downgradeSql, { workspaceId: 2, id: 12, creatorTrackingMode: 'metrics_only' });
    assert.equal(state.competitorTrackingMode, 'full', 'WS2 downgrade blocked while WS1 links creator in a campaign folder');

    state.ws1FolderLinked = false;
    await updateWatchlistItem(downgradeSql, { workspaceId: 2, id: 12, creatorTrackingMode: 'metrics_only' });
    assert.equal(state.competitorTrackingMode, 'pulse_only', 'WS2 downgrade succeeds when no other workspace requires full tracking');
  });

  it('retires /api/competitors/* (404), serves canonical /api/creators/rules (200), and isolates /api/watchlist', async () => {
    assert.equal(normalizeWatchlistEntityKey('creator', ' @TopChef '), 'topchef');
    assert.equal(normalizeWatchlistEntityKey('domain', 'https://www.YouTube.com/watch'), 'youtube.com');
    assert.equal(normalizeWatchlistEntityKey('pin', '123456789012345'), '123456789012345');

    const sql = createMockSql((q) => {
      if (q.includes('FROM workspaces')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', is_default: true },
          { id: 2, name: 'Food Niche', slug: 'food-niche', is_default: false }
        ];
      }
      if (q.includes('FROM workspace_watchlist')) {
        return [{
          id: 1,
          workspace_id: 2,
          entity_type: 'creator',
          entity_key: 'topchef',
          creator_tracking_mode: 'metrics_only',
          notes: ''
        }];
      }
      if (q.includes('FROM competitor_profiles')) {
        return [{ id: 1, username: 'topchef', monthly_reach: 120000, profile_views: 500000, total_pins: 300, is_active: true }];
      }
      return [];
    });

    const wl = await listWatchlist(sql, { workspaceId: 2, entityType: 'creator' });
    assert.equal(wl.items.length, 1);
    assert.equal(wl.items[0].entity_key, 'topchef');

    const app = makeTestApp({ sql });
    try {
      const retiredCompetitors = await app.inject({
        method: 'GET',
        url: '/api/competitors/rules',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(retiredCompetitors.statusCode, 404, 'Retired /api/competitors/rules must return 404');

      const canonicalCreators = await app.inject({
        method: 'GET',
        url: '/api/creators/rules',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(canonicalCreators.statusCode, 200);
      assert.equal(canonicalCreators.json().success, true);

      const watchlistRes = await app.inject({
        method: 'GET',
        url: '/api/watchlist?entity_type=creator',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(watchlistRes.statusCode, 200);
      assert.equal(watchlistRes.json().workspace_id, 2);
      assert.match(String(watchlistRes.headers['cache-control'] || ''), /private/i);
      assert.match(String(watchlistRes.headers['cache-control'] || ''), /no-store/i);
    } finally {
      await app.close();
    }
  });
});
