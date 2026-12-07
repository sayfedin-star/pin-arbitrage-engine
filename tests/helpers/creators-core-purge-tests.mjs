/**
 * tests/helpers/creators-core-purge-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Part 1:
 * Immediate 0/0 & 1/1 dead-creator purge, ingest gate, metadata || guards,
 * workspace-scoped seeds, brand aliases, pin stages, and decoded detail deltas.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import {
  pruneDeadZeroOneCreators,
  addCompetitorSeeds,
  syncCompetitorProfile,
  trackCompetitor
} from '../../src/modules/creators/competitors-crud.mjs';
import {
  deriveBrandPreviewAlias,
  computePinStage,
  getCompetitorDetail
} from '../../src/modules/creators/creator-analytics.mjs';
import { syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import { qualifyPin } from '../../src/domain/normalizers.mjs';
import { toggleFolderCreatorTracking } from '../../src/modules/keywords/folders-crud.mjs';
import {
  updateCreatorPhase1Metadata,
  flushCreatorProfilesChunk
} from '../../scripts/creator-velocity-crawler.mjs';
import {
  normalizeCreatorHandle,
  isSameCreatorAccount,
  normalizeCandidateGraphEdge,
  deduplicateAndSortCandidateEdges,
  pruneOrphanCandidateGraphNodes
} from '../../src/modules/related-pins/graph-writer.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runDeadCreatorPurgeTests() {
  const makePruneSql = ({ withPriorStrike = false } = {}) => createMockSql((q) => {
    if (q.includes('FROM competitor_profiles') && q.includes('monthly_reach')) {
      const meta = withPriorStrike ? { dead_strike_dates: ['2026-12-01'] } : {};
      return [
        { id: 88, username: 'dead_zero_bot', metadata: meta, has_full_sweep_watchlist: false, has_catalog_pins: false, has_catalog_boards: false },
        { id: 89, username: 'dead_one_bot', metadata: meta, has_full_sweep_watchlist: false, has_catalog_pins: false, has_catalog_boards: false }
      ];
    }
    if (q.includes('DELETE FROM competitor_seed_pins')) {
      return [{ pin_id: '111111111111111' }];
    }
    if (q.includes('DELETE FROM workspace_watchlist')) {
      return [{ id: 9 }, { id: 10 }];
    }
    if (q.includes('DELETE FROM competitor_profiles')) {
      return [{ id: 88, username: 'dead_zero_bot' }, { id: 89, username: 'dead_one_bot' }];
    }
    return [];
  });

  // 1a. W1 Multi-strike Day-1: records strike in metadata.dead_strike_dates without deleting
  const day1Sql = makePruneSql({ withPriorStrike: false });
  const day1Res = await pruneDeadZeroOneCreators(day1Sql, { competitorIds: [88, 89], includeUnsynced: true, nowUtcDate: '2026-12-02' });
  assert.equal(day1Res.deleted_count, 0);
  assert.deepEqual(day1Res.strike_recorded_ids, [88, 89]);
  assert.ok(day1Sql.calls.some((c) => c.sql.includes('dead_strike_dates') && /UPDATE competitor_profiles/i.test(c.sql)));

  // 1b. W1 Multi-strike Day-2: distinct UTC date purges dead creators and cascades links
  const scopedSql = makePruneSql({ withPriorStrike: true });
  const scopedRes = await pruneDeadZeroOneCreators(scopedSql, { competitorIds: [88, 89], includeUnsynced: true, nowUtcDate: '2026-12-02' });
  assert.equal(scopedRes.deleted_count, 2);
  assert.deepEqual(scopedRes.deleted_usernames, ['dead_zero_bot', 'dead_one_bot']);
  assert.equal(scopedRes.deleted_watchlist_count, 2);
  const scopedSelect = scopedSql.calls.find((c) => c.sql.includes('FROM competitor_profiles'));
  assert.equal(/account_type/i.test(scopedSelect.sql), false, 'Must not reference retired account_type');
  assert.equal(scopedSql.calls.some((c) => /newborn_rookie_accounts/i.test(c.sql)), false, 'Must not touch dropped newborn_rookie_accounts');
  assert.ok(scopedSql.calls.some((c) => /DELETE FROM workspace_creator_tracked_pins/i.test(c.sql)));
  assert.ok(scopedSql.calls.some((c) => /DELETE FROM folder_competitor_items/i.test(c.sql)));

  // 2. Unscoped sweep (creator-fleet table-wide pass): protects newly UI-added creators via last_synced_at IS NOT NULL
  const unscopedSql = makePruneSql({ withPriorStrike: true });
  const unscopedRes = await pruneDeadZeroOneCreators(unscopedSql, { nowUtcDate: '2026-12-02' });
  assert.equal(unscopedRes.deleted_count, 2);
  const unscopedSelect = unscopedSql.calls.find((c) => c.sql.includes('FROM competitor_profiles'));
  assert.equal(/last_synced_at IS NOT NULL/i.test(unscopedSelect.sql), true, 'Unscoped sweep must require last_synced_at IS NOT NULL to protect newly UI-added creators');
  assert.equal(/account_type/i.test(unscopedSelect.sql), false);
}

export async function runIngestGateTests() {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url || '');
    const isOne = u.includes('dead_one_new');
    return new Response(JSON.stringify({
      resource_response: {
        status: 'success',
        data: {
          username: isOne ? 'dead_one_new' : 'dead_zero_new',
          full_name: 'Dead Account',
          profile_reach: isOne ? 1 : 0,
          profile_views: isOne ? 1 : 0,
          monthly_views: isOne ? 1 : 0,
          follower_count: 0,
          pin_count: 0,
          board_count: 0
        }
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    // New dead (1, 1) profile via syncCompetitorProfile -> NEVER inserted
    const newDeadSql = createMockSql(() => []);
    const syncNew = await syncCompetitorProfile(newDeadSql, 'dead_one_new', '', { disableGlobalCookieFallback: true });
    assert.equal(syncNew.pruned, true);
    assert.equal(syncNew.deleted, true);
    assert.equal(syncNew.monthly_reach, 1);
    assert.equal(syncNew.profile_views, 1);
    assert.equal(newDeadSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false);

    // Existing profile returning (0, 0) with prior strike -> deleted on 2nd strike via W1 multi-strike gate
    const existingDeadSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('has_full_sweep_watchlist')) {
        return [{ id: 501, username: 'dead_zero_new', metadata: { dead_strike_dates: ['2026-12-01'] }, has_full_sweep_watchlist: false, has_catalog_pins: false, has_catalog_boards: false }];
      }
      if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) {
        return [{ id: 501, username: 'dead_zero_new', monthly_reach: 12000, profile_views: 45000, metadata: { dead_strike_dates: ['2026-12-01'] } }];
      }
      if (q.includes('DELETE FROM competitor_profiles')) {
        return [{ id: 501, username: 'dead_zero_new' }];
      }
      return [];
    });
    const syncExisting = await syncCompetitorProfile(existingDeadSql, 'dead_zero_new', '', { disableGlobalCookieFallback: true });
    assert.equal(syncExisting.pruned, true);
    assert.equal(syncExisting.deleted, true);
    assert.ok(existingDeadSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)));
    assert.equal(existingDeadSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false);

    // trackCompetitor with fetchLive=true returning (0,0) -> NEVER inserted
    const trackDeadSql = createMockSql(() => []);
    const tracked = await trackCompetitor(trackDeadSql, { username: 'dead_zero_new', fetchLive: true });
    assert.equal(tracked.pruned, true);
    assert.equal(tracked.deleted, true);
    assert.equal(trackDeadSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false);

    // syncCompetitorPins with dead profileTelemetry + prior UTC strike -> purged via W1 multi-strike gate
    const ingestDeadSql = createMockSql((q) => {
      if (/DELETE FROM competitor_profiles/i.test(q)) return [{ id: 502, username: 'dead_pin_sync' }];
      if (/FROM competitor_profiles/i.test(q)) {
        return [{
          id: 502,
          username: 'dead_pin_sync',
          is_active: true,
          monthly_reach: 1,
          profile_views: 1,
          last_synced_at: '2026-12-01T00:00:00Z',
          has_full_sweep_watchlist: false,
          has_catalog_pins: false,
          has_catalog_boards: false,
          metadata: { dead_strike_dates: ['2026-11-30'] }
        }];
      }
      return [];
    });
    const pinSyncRes = await syncCompetitorPins(ingestDeadSql, 502, 'dead_pin_sync', {
      profileTelemetry: { monthly_reach: 1, profile_views: 1 }
    });
    assert.equal(pinSyncRes.pruned, true);
    assert.equal(pinSyncRes.deleted, true);
    assert.ok(ingestDeadSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)));
  } finally {
    globalThis.fetch = origFetch;
  }
}

export async function runMetadataAndEntityGuardsTests() {
  const spySql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders')) return [{ id: 13, workspace_id: 1, name: 'Folder 13' }];
    if (q.includes('SELECT id FROM competitor_profiles WHERE LOWER(username)')) return [];
    if (q.includes('SELECT id, username') && q.includes('FROM competitor_profiles')) return [{ id: 189, username: 'demo_user' }];
    if (q.includes('SELECT id FROM competitor_profiles')) return [{ id: 189 }];
    if (q.includes('INSERT INTO competitor_profiles')) return [{ id: 189, username: 'demo_user' }];
    if (q.includes('UPDATE competitor_profiles')) return [{ id: 189, username: 'demo_user' }];
    if (q.includes('SELECT id FROM folder_competitor_items')) return [];
    return [];
  });

  await trackCompetitor(spySql, { username: 'demo_user', display_name: 'Mom&#x27;s &amp; Dad&rsquo;s Kitchen', tracking_mode: 'pulse_only' });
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

  const trackInsert = spySql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
  assert.ok(trackInsert);
  assert.equal(trackInsert.values[1], "Mom's & Dad\u2019s Kitchen");
  assert.equal(/account_type/i.test(trackInsert.sql), false);

  const mergeQueries = spySql.calls.map((c) => c.sql).filter((q) => q.includes('competitor_profiles') && q.includes('||'));
  assert.ok(mergeQueries.length >= 3, `Expected >= 3 competitor_profiles metadata merge queries, got ${mergeQueries.length}`);
  for (const q of mergeQueries) {
    assert.match(
      q,
      /CASE\s+WHEN\s+jsonb_typeof\((?:(?:competitor_profiles|cp)\.)?metadata\)\s*=\s*'object'\s+THEN\s+(?:(?:competitor_profiles|cp)\.)?metadata\s+ELSE\s+'\{\}'::jsonb\s+END/i
    );
    assert.equal(/COALESCE\((?:(?:competitor_profiles|cp)\.)?metadata,\s*'\{\}'::jsonb\)\s*\|\|/i.test(q), false);
  }
}

export async function runSeedsAndHelpersTests() {
  let capturedSeedRecords = [];
  const scopedSeedSql = createMockSql((q, vals) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (q.includes('WITH visible_pins') || q.includes('SELECT DISTINCT ump.pin_id')) {
      const pids = vals.find((v) => Array.isArray(v)) || ['1098245059167667976', '998877665544332211'];
      return pids.map((pin_id) => ({ pin_id }));
    }
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 15, username: 'seed_creator', has_full_sweep: true }];
    if (/INSERT INTO competitor_seed_pins/i.test(q)) {
      capturedSeedRecords = JSON.parse(String(vals[0] || '[]'));
      return capturedSeedRecords.map((r) => ({ pin_id: r.pin_id }));
    }
    return [];
  });
  const addRes = await addCompetitorSeeds(scopedSeedSql, 15, [
    'https://www.pinterest.com/pin/1098245059167667976/',
    '12345',
    '998877665544332211'
  ], { workspaceId: 2 });
  assert.equal(addRes.added_count, 2);
  assert.equal(capturedSeedRecords[0]?.workspace_id, 2);
  assert.deepEqual(capturedSeedRecords.map((r) => r.pin_id), ['1098245059167667976', '998877665544332211']);
  const seedInsertCall = scopedSeedSql.calls.find((c) => c.sql.includes('INSERT INTO competitor_seed_pins'));
  assert.ok(seedInsertCall && seedInsertCall.sql.includes('ON CONFLICT (workspace_id, competitor_id, pin_id)'));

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

  const twentyDaysAgo = new Date(Date.now() - 20 * 86400_000).toISOString();
  assert.equal(qualifyPin({ save_count: 80, daily_save_velocity: 0, created_at_pinterest: twentyDaysAgo }, { min_saves: 100, min_velocity: 3.5 }).qualified, false);
  assert.equal(qualifyPin({ save_count: 80, created_at_pinterest: twentyDaysAgo }, { min_saves: 100, min_velocity: 3.5 }).qualified, true);

  const detailSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) {
      return [{
        id: 21,
        username: '12tomatoes',
        display_name: '12 Tomatoes &amp; Co&#39;s Kitchen',
        website_url: 'https://12tomatoes.com/?ref=pin&amp;v=1',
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
  assert.equal(detail.deltas.reach.change, -500);
  assert.equal(detail.deltas.views.change, -500);
  assert.equal(detail.profile.display_name, "12 Tomatoes & Co's Kitchen");
  assert.equal(detail.profile.website_url, 'https://12tomatoes.com/?ref=pin&v=1');
  assert.equal(detailSql.calls.some((c) => /FROM competitor_profiles WHERE id =/i.test(c.sql)), false);
  assert.ok(detailSql.calls.some((c) => c.sql.includes("LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))")));

  const e1 = normalizeCandidateGraphEdge({ seed_pin_id: '111111111111111', candidate_pin_id: '222222222222222', save_count: 300, domain: 'https://www.etsy.com/listing/123' });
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
  assert.ok(pruneGraphSql.calls.some((c) => /campaign_pin_graph_seeds/i.test(c.sql)));
}
