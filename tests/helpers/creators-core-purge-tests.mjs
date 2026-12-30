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
  syncCompetitorProfile,
  trackCompetitor
} from '../../src/modules/creators/competitors-crud.mjs';
import { getCompetitorDetail } from '../../src/modules/creators/creator-detail-service.mjs';
import { deriveBrandPreviewAliasForDomain } from '../../src/modules/creators/creator-verified-domains-sql.mjs';
import { listCompetitorAccountPins } from '../../src/modules/creators/creator-pins-list.mjs';
import { syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import { qualifyPin } from '../../src/domain/normalizers.mjs';
import { toggleFolderCreatorTracking } from '../../src/modules/keywords/folders-crud.mjs';
import {
  updateCreatorPhase1Metadata,
  flushCreatorProfilesChunk
} from '../../scripts/creator-velocity-crawler.mjs';
import { pruneOrphanCandidateGraphNodes } from '../../src/modules/related-pins/graph-writer.mjs';
import {
  extractCreatorAndLinkMeta,
  deduplicateAndSortCandidateEdges
} from '../../src/modules/related-pins/graph-writer-normalize.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runDeadCreatorPurgeTests() {
  const makePruneSql = ({ includeWatchlisted = false, includeDay1 = false, strikeCount = 2 } = {}) => createMockSql((q) => {
    if (q.includes('FROM competitor_profiles') && q.includes('AS is_watchlisted')) {
      return [
        { id: 88, username: 'dead_zero_bot', is_watchlisted: false, dead_strike_count: strikeCount, dead_strike_last_date: '2026-12-01' },
        { id: 89, username: 'dead_one_bot', is_watchlisted: false, dead_strike_count: strikeCount, dead_strike_last_date: '2026-12-01' },
        ...(includeWatchlisted ? [{ id: 90, username: 'watched_dead_creator', is_watchlisted: true, dead_strike_count: strikeCount, dead_strike_last_date: '2026-12-01' }] : []),
        ...(includeDay1 ? [{ id: 91, username: 'dead_day1_bot', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null }] : [])
      ];
    }
    if (q.includes('DELETE FROM competitor_profiles')) {
      return [{ id: 88, username: 'dead_zero_bot' }, { id: 89, username: 'dead_one_bot' }];
    }
    return [];
  });

  // 1. 3-strike dead-creator SSOT: Strike 1 records strike without deleting; Strike 3 purges + writes 30d dead_shell cache; explicit watchlist stays protected
  const scopedSql = makePruneSql({ includeWatchlisted: true, includeDay1: true });
  const scopedRes = await pruneDeadZeroOneCreators(scopedSql, { competitorIds: [88, 89, 90, 91], includeUnsynced: true, deadReason: 'inactive' });
  assert.equal(scopedRes.deleted_count, 2);
  assert.deepEqual(scopedRes.deleted_usernames, ['dead_zero_bot', 'dead_one_bot']);
  assert.deepEqual(scopedRes.protected_ids, [90]);
  assert.deepEqual(scopedRes.strike_recorded_ids, [91]);
  assert.equal(scopedRes.deleted_watchlist_count, 0);
  const scopedSelect = scopedSql.calls.find((c) => c.sql.includes('FROM competitor_profiles'));
  assert.equal(/account_type|dead_strike_dates|has_catalog_pins|has_catalog_boards/i.test(scopedSelect.sql), false, 'Must not reference retired account_type, dead_strike_dates, or catalog protection loopholes');
  assert.equal(scopedSql.calls.some((c) => /newborn_rookie_accounts|DELETE FROM universal_master_pins/i.test(c.sql)), false);
  assert.ok(scopedSql.calls.some((c) => /DELETE FROM workspace_creator_tracked_pins/i.test(c.sql)));
  assert.ok(scopedSql.calls.some((c) => /DELETE FROM folder_competitor_items/i.test(c.sql)));
  assert.ok(scopedSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)));
  const protectUpdate = scopedSql.calls.find((c) => /UPDATE competitor_profiles AS cp/i.test(c.sql) && /dead_shell_reason/i.test(c.sql));
  assert.ok(protectUpdate && /last_synced_at\s*=\s*NOW\(\)/i.test(protectUpdate.sql), 'Protected watchlisted creator must stamp last_synced_at = NOW() + dead_shell_reason');
  assert.equal(protectUpdate.values[0], 'inactive');

  // 1b. Confirmed 404/410 on enrolled business creators is strictly non-destructive (Removed · 404 Strike-3 tombstone, 0 DELETEs)
  const tombSql = createMockSql((q, vals) => {
    if (/FOR NO KEY UPDATE/i.test(q)) {
      return (vals.find((v) => Array.isArray(v)) || []).map((id) => ({ id, username: `c_${id}`, profile_status: 'active', dead_strike_count: 2, dead_strike_last_date: '2026-01-01', effective_strike_count: 3, is_new_utc_day: true }));
    }
    if (/UPDATE competitor_profiles AS cp/i.test(q) && /profile_status\s*=\s*'removed_404'/i.test(q)) {
      return (vals.find((v) => Array.isArray(v)) || []).map((id) => ({ id, username: `c_${id}`, removed_at: '2026-12-13T00:00:00.000Z' }));
    }
    return [];
  });
  const tombRes = await pruneDeadZeroOneCreators(tombSql, { competitorIds: [88, 90], includeUnsynced: true, deadReason: 'not_found' });
  assert.equal(tombRes.deleted_count, 0);
  assert.equal(tombRes.tombstoned_count, 2);
  assert.equal(tombRes.removed_404, true);
  assert.equal(tombSql.calls.some((c) => /^\s*DELETE\b/i.test(c.sql)), false, 'Confirmed 404/410 must NEVER execute DELETE statements');

  // 2. Unscoped sweep (creator-fleet table-wide pass): only reaps dead_strike_count >= 3 non-watchlisted dead-metric non-personal rows with 0 UPDATEs
  const unscopedSql = makePruneSql({ strikeCount: 3 });
  const unscopedRes = await pruneDeadZeroOneCreators(unscopedSql, {});
  assert.equal(unscopedRes.deleted_count, 2);
  const unscopedSelect = unscopedSql.calls.find((c) => c.sql.includes('FROM competitor_profiles'));
  assert.equal(/last_synced_at IS NOT NULL/i.test(unscopedSelect.sql), true, 'Unscoped sweep must require last_synced_at IS NOT NULL to protect newly UI-added creators');
  assert.equal(/dead_strike_count\s*>=\s*3/i.test(unscopedSelect.sql), true, 'Unscoped sweep must only reap dead_strike_count >= 3');
  assert.equal(/removed_404/i.test(unscopedSelect.sql), true, 'Unscoped sweep must exclude removed_404 business tombstones');
  assert.match(unscopedSelect.sql, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'personal'/i);
  assert.match(unscopedSelect.sql, /AND NOT EXISTS[\s\S]*workspace_watchlist/i);
  assert.match(unscopedSelect.sql, /COALESCE\(cp\.monthly_reach,\s*0\)\s*=\s*0/i);
  assert.equal(unscopedSql.calls.some((c) => /UPDATE competitor_profiles/i.test(c.sql)), false, 'Unscoped sweep must NEVER mutate watchlisted rows');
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

    // Existing non-watchlisted profile returning (0, 0) on Day 1 -> records Strike 1 (0 deletes, 0 trends_cache writes)
    const existingDay1Sql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('AS is_watchlisted')) {
        return [{ id: 501, username: 'dead_zero_new', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null }];
      }
      if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) {
        return [{ id: 501, username: 'dead_zero_new', monthly_reach: 12000, profile_views: 45000, metadata: {} }];
      }
      return [];
    });
    const syncDay1 = await syncCompetitorProfile(existingDay1Sql, 'dead_zero_new', '', { disableGlobalCookieFallback: true });
    assert.deepEqual([syncDay1.pruned, syncDay1.deleted, syncDay1.strike_recorded], [false, false, true]);
    assert.equal(existingDay1Sql.calls.some((c) => /DELETE FROM competitor_profiles|INSERT INTO trends_cache/i.test(c.sql)), false);

    // Existing non-watchlisted profile returning (0, 0) on Day 3 -> purged on Strike 3
    const existingDeadSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('AS is_watchlisted')) {
        return [{ id: 501, username: 'dead_zero_new', is_watchlisted: false, dead_strike_count: 2, dead_strike_last_date: '2026-12-01' }];
      }
      if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) {
        return [{ id: 501, username: 'dead_zero_new', monthly_reach: 12000, profile_views: 45000, metadata: {} }];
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

    // 0-row match in pruneOrReportDeadCreator (removed_404 row or cross-WS unowned row) -> strike_recorded MUST be false
    const zeroMatchSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('AS is_watchlisted')) return [];
      if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) {
        return [{ id: 503, username: 'dead_zero_new', profile_status: 'removed_404', monthly_reach: 0, profile_views: 0, metadata: {} }];
      }
      return [];
    });
    const zeroMatchSync = await syncCompetitorProfile(zeroMatchSql, 'dead_zero_new', '', { disableGlobalCookieFallback: true });
    const zeroMatchTrack = await trackCompetitor(zeroMatchSql, { username: 'dead_zero_new', workspaceId: 2, fetchLive: true });
    assert.deepEqual([zeroMatchSync.strike_recorded, zeroMatchTrack.strike_recorded], [false, false]);

    // syncCompetitorPins Strike 1 -> emits strike_recorded: true (0 DELETEs); Strike 3 -> pruned: true, strike_recorded: false
    const ingestDay1Sql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) {
        return [{ id: 502, username: 'dead_pin_sync', monthly_reach: 1, profile_views: 1, last_synced_at: '2026-12-01T00:00:00Z', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null, metadata: {} }];
      }
      return [];
    });
    const pinDay1Res = await syncCompetitorPins(ingestDay1Sql, 502, 'dead_pin_sync', { profileTelemetry: { monthly_reach: 1, profile_views: 1 } });
    assert.deepEqual([pinDay1Res.pruned, pinDay1Res.deleted, pinDay1Res.protected, pinDay1Res.strike_recorded], [false, false, false, true]);
    assert.equal(ingestDay1Sql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)), false);

    // syncCompetitorPins with dead profileTelemetry on Strike 3 -> purged when not watchlisted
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
          is_watchlisted: false,
          dead_strike_count: 2,
          dead_strike_last_date: '2026-12-01',
          metadata: {}
        }];
      }
      return [];
    });
    const pinSyncRes = await syncCompetitorPins(ingestDeadSql, 502, 'dead_pin_sync', {
      profileTelemetry: { monthly_reach: 1, profile_views: 1 }
    });
    assert.equal(pinSyncRes.pruned, true);
    assert.equal(pinSyncRes.deleted, true);
    assert.equal(pinSyncRes.strike_recorded, false);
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
    profile_status: 'active',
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
  assert.equal(deriveBrandPreviewAliasForDomain('https://www.foodstudio.com/recipes'), 'preview_foodstudio_com');
  assert.equal(deriveBrandPreviewAliasForDomain('spiceupbites.com'), 'preview_spiceupbites_com');
  assert.equal(deriveBrandPreviewAliasForDomain('invalid'), '');

  const tenDaysAgoIso = new Date(Date.now() - 10 * 86400_000).toISOString();
  const thirtyDaysAgoIso = new Date(Date.now() - 30 * 86400_000).toISOString();
  const stageSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 21, username: 'stage_chef', website_url: '', has_full_sweep: true }];
    if (/FROM enriched e/i.test(q)) {
      return [
        { pin_id: '101', title: 'Dormant', velocity: 0.2, delta_saves_24h: 0, created_at_pinterest: thirtyDaysAgoIso, full_count: 5 },
        { pin_id: '102', title: 'Cooling', velocity: 1.0, delta_saves_24h: -5, created_at_pinterest: thirtyDaysAgoIso, full_count: 5 },
        { pin_id: '103', title: 'New', velocity: 25, delta_saves_24h: 10, created_at_pinterest: tenDaysAgoIso, full_count: 5 },
        { pin_id: '104', title: 'Growing', velocity: 25, delta_saves_24h: 10, created_at_pinterest: thirtyDaysAgoIso, full_count: 5 },
        { pin_id: '105', title: 'Mature', velocity: 5, delta_saves_24h: 2, created_at_pinterest: thirtyDaysAgoIso, full_count: 5 }
      ];
    }
    return [];
  });
  const stageRes = await listCompetitorAccountPins(stageSql, 21, { workspaceId: 1 });
  assert.deepEqual(stageRes.pins.map((p) => p.stage), ['DORMANT', 'COOLING', 'NEW', 'GROWING', 'MATURE']);

  assert.equal(extractCreatorAndLinkMeta({ pinner: { username: '  @Creator_One ' } }).creator_username, 'Creator_One');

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

  const deduped = deduplicateAndSortCandidateEdges([
    { seed_pin_id: '111111111111111', candidate_pin_id: '333333333333333', save_count: 50 },
    { seed_pin_id: '111111111111111', candidate_pin_id: '222222222222222', save_count: 100, domain: 'https://www.etsy.com/listing/123' },
    { seed_pin_id: '111111111111111', candidate_pin_id: '222222222222222', save_count: 150, domain: 'https://www.etsy.com/listing/123' }
  ]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].candidate_pin_id, '222222222222222');
  assert.equal(deduped[0].domain, 'etsy.com');

  const pruneGraphSql = createMockSql(() => []);
  await pruneOrphanCandidateGraphNodes(pruneGraphSql, ['999000111222']);
  assert.ok(pruneGraphSql.calls.some((c) => /campaign_pin_graph_seeds/i.test(c.sql)));
}
