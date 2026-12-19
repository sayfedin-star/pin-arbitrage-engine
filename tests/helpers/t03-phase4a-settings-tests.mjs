/**
 * tests/helpers/t03-phase4a-settings-tests.mjs
 *
 * Suite 03: Phase 4A workspace constants, sweep modes, pin_graph_rules, and /api/workspaces/settings persistence tests.
 */

import assert from 'node:assert/strict';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  VALID_TRACKING_SOURCES,
  VALID_WATCHLIST_TYPES,
  VALID_WATCHLIST_SWEEP_MODES,
  VALID_CREATOR_TRACKING_MODES,
  VALID_WATCHLIST_SWEEP_INTERVALS,
  normalizeWatchlistSweepMode,
  normalizePinGraphRules,
  buildRelatedPinsStatus,
  assertFolderInWorkspace
} from '../../src/modules/workspaces/context.mjs';
import {
  addCampaignTrackedPins,
  getCampaignTrackedPinsSummary,
  removeCampaignTrackedPin
} from '../../src/modules/workspaces/campaign-tracking-service.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runPhase4AConstantsAndNormalizationTests() {
  assert.deepEqual(VALID_TRACKING_SOURCES, ['search', 'newborn', 'related']);
  assert.deepEqual(VALID_WATCHLIST_TYPES, ['creator', 'domain', 'pin']);
  assert.deepEqual(VALID_WATCHLIST_SWEEP_MODES, ['metrics_only', 'full_sweep']);
  assert.equal(VALID_CREATOR_TRACKING_MODES, VALID_WATCHLIST_SWEEP_MODES);
  assert.deepEqual(VALID_WATCHLIST_SWEEP_INTERVALS, [7, 14, 21, 30]);

  assert.equal(DEFAULT_WORKSPACE_SETTINGS.watchlist_daily_metrics_enabled, true);
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.watchlist_full_sweep_enabled, true);
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.watchlist_sweep_interval_days, 7);
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.min_repin_count, 1500);
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.min_save_count, 0);
  assert.equal('enabled' in DEFAULT_WORKSPACE_SETTINGS.extraction_targets.related_pins, false);
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.extraction_targets.related_pins.target_pins, 300);
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.extraction_targets.home_feed.enabled, false);
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.empty_annotation_retry_enabled, true);
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.empty_annotation_retry_days, 7);
  assert.deepEqual(DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules, {
    auto_trigger_enabled: false,
    min_saves: 100,
    min_repins: 1500,
    max_pin_age_days: 30,
    match_mode: 'all',
    linkless_only: false,
    max_pages: 20,
    seed_dedup_days: 14,
    engine_mode: 'seo_pure'
  });

  assert.equal(normalizeWatchlistSweepMode(undefined), 'metrics_only');
  assert.equal(normalizeWatchlistSweepMode(''), 'metrics_only');
  assert.equal(normalizeWatchlistSweepMode('metrics_only'), 'metrics_only');
  assert.equal(normalizeWatchlistSweepMode('full_sweep'), 'full_sweep');
  assert.throws(
    () => normalizeWatchlistSweepMode('metrics_full_catalog'),
    (err) => err.status === 400
  );
  assert.throws(
    () => normalizeWatchlistSweepMode('bogus_mode'),
    (err) => err.status === 400
  );

  const rules = normalizePinGraphRules({ auto_trigger_enabled: true, match_mode: 'ALL', min_saves: 250, seed_dedup_days: 21 });
  assert.equal(rules.auto_trigger_enabled, true);
  assert.equal(rules.match_mode, 'all');
  assert.equal(rules.min_saves, 250);
  assert.equal(rules.seed_dedup_days, 21);

  const statusDefault = buildRelatedPinsStatus(rules);
  assert.equal(statusDefault.enabled, true);
  assert.equal(statusDefault.auto_trigger_enabled, true);
  assert.equal(statusDefault.seed_dedup_days, 21);

  const statusDisabled = buildRelatedPinsStatus(rules, { enabledOverride: false });
  assert.equal(statusDisabled.enabled, false);
  assert.equal(statusDisabled.auto_trigger_enabled, true);

  const folderSql = createMockSql((q) => {
    if (q.includes('WITH target_pins')) {
      return [{ pin_id: '123456789012' }];
    }
    if (q.includes('WITH visible_links')) {
      return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
    }
    if (q.includes('FROM keyword_folders')) {
      return [{
        id: 12,
        name: 'Autumn Decor',
        workspace_id: 2,
        serp_top_n: null,
        serp_crawl_enabled: true,
        newborn_crawl_enabled: false,
        velocity_tracking_enabled: true,
        pin_graph_rules: { auto_trigger_enabled: true },
        metadata: { status: 'active' }
      }];
    }
    return [];
  });
  const folder = await assertFolderInWorkspace(folderSql, 12, 2);
  assert.deepEqual(folder, {
    id: 12,
    name: 'Autumn Decor',
    workspace_id: 2,
    serp_top_n: null,
    serp_crawl_enabled: true,
    newborn_crawl_enabled: false,
    velocity_tracking_enabled: true,
    pin_graph_rules: { auto_trigger_enabled: true },
    metadata: { status: 'active' }
  });
}

export async function runWorkspaceSettingsPersistenceTests() {
  let savedDailyMetrics = true;
  let savedFullSweep = true;
  let savedInterval = 7;
  let savedPinGraphRules = { ...DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules };
  const sql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
    }
    if (q.includes('INSERT INTO workspace_settings')) {
      savedDailyMetrics = Boolean(vals[7]);
      savedFullSweep = Boolean(vals[8]);
      savedInterval = Number(vals[9]);
      savedPinGraphRules = typeof vals[12] === 'string' ? JSON.parse(vals[12]) : (vals[12]?.value ?? vals[12]);
      return [{
        workspace_id: 1,
        max_pin_age_days: vals[1],
        min_repin_count: vals[2],
        min_save_count: vals[3],
        default_serp_top_n: vals[4],
        auto_track_serp_creators: vals[5],
        default_newborn_cadence_days: vals[6],
        watchlist_daily_metrics_enabled: savedDailyMetrics,
        watchlist_full_sweep_enabled: savedFullSweep,
        watchlist_sweep_interval_days: savedInterval,
        execution_mode: vals[10],
        extraction_targets: DEFAULT_WORKSPACE_SETTINGS.extraction_targets,
        pin_graph_rules: savedPinGraphRules,
        has_cookie: false,
        cookie_health: 'missing',
        cookie_checked_at: null,
        cookie_last_error: null,
        rule_profiles: [],
        updated_at: '2026-12-02T00:00:00.000Z'
      }];
    }
    if (q.includes('FROM workspace_settings')) {
      return [{
        workspace_id: 1,
        max_pin_age_days: 30,
        min_repin_count: 1500,
        min_save_count: 0,
        default_serp_top_n: 35,
        watchlist_daily_metrics_enabled: savedDailyMetrics,
        watchlist_full_sweep_enabled: savedFullSweep,
        watchlist_sweep_interval_days: savedInterval,
        execution_mode: 'fleet',
        extraction_targets: DEFAULT_WORKSPACE_SETTINGS.extraction_targets,
        pin_graph_rules: savedPinGraphRules,
        has_cookie: false,
        cookie_health: 'missing',
        cookie_checked_at: null,
        cookie_last_error: null,
        rule_profiles: [],
        updated_at: '2026-12-02T00:00:00.000Z'
      }];
    }
    if (q.includes('WITH target_pins')) {
      return [{ pin_id: '123456789012' }];
    }
    if (q.includes('WITH visible_links')) {
      return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
    }
    if (q.includes('FROM keyword_folders')) {
      return [{ id: 5, name: 'Recipes', workspace_id: 1, serp_top_n: null, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    if (q.includes('FROM campaign_tracked_pins') && q.includes('GROUP BY source_type')) {
      return [{ source_type: 'search', cnt: 3 }, { source_type: 'newborn', cnt: 2 }];
    }
    if (q.includes('FROM campaign_tracked_pins ctp')) {
      return [{
        folder_id: 5,
        workspace_id: 1,
        pin_id: '123456789012',
        source_type: 'newborn',
        title: 'Mac &amp; Cheese',
        board_name: 'Quick &amp; Easy',
        destination_url: 'https://recipes.example.com/mac?a=1&amp;b=2',
        seed_query: 'easy pasta'
      }, {
        folder_id: 5,
        workspace_id: 1,
        pin_id: '123456789013',
        source_type: 'newborn',
        title: 'Unsafe Link Pin',
        board_name: 'Test Board',
        destination_url: 'javascript:alert(1)',
        seed_query: 'easy pasta'
      }];
    }
    if (q.includes('FROM workspace_newborn_pins')) {
      return [{ pin_id: '123456789012', seed_query: 'easy pasta', missing_in_master: false }];
    }
    if (q.includes('FROM keyword_folder_items kfi')) {
      return [{ pin_id: '123456789012' }];
    }
    if (q.includes('DELETE FROM campaign_tracked_pins')) {
      return [{ pin_id: '123456789012', source_type: 'newborn' }];
    }
    if (q.includes('UPDATE workspace_newborn_pins')) {
      return [{ pin_id: '123456789012' }];
    }
    if (q.includes('INSERT INTO tracked_keywords')) {
      return [{ id: 88, keyword: 'easy pasta', category: 'Newborn Breakout' }];
    }
    if (q.includes('INSERT INTO newborn_runs')) {
      return [{ id: 89 }];
    }
    return [];
  });

  const app = await createPooledTestApp({ sql });
  try {
    const badRes = await app.inject({
      method: 'PATCH',
      url: '/api/workspaces/settings',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { watchlist_sweep_interval_days: 15 }
    });
    assert.equal(badRes.statusCode, 400, 'Out-of-enum watchlist_sweep_interval_days=15 must return 400');

    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/workspaces/settings',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: {
        watchlist_sweep_interval_days: 14,
        pin_graph_rules: { auto_trigger_enabled: true, min_saves: 150, match_mode: 'all' }
      }
    });
    assert.equal(patchRes.statusCode, 200);
    const patchBody = patchRes.json();
    assert.equal(patchBody.watchlist_sweep_interval_days, 14);
    assert.equal(patchBody.settings.watchlist_sweep_interval_days, 14);
    assert.equal(patchBody.related_pins_status.enabled, true);
    assert.equal(patchBody.settings.related_pins_status.match_mode, 'all');

    const getRes = await app.inject({
      method: 'GET',
      url: '/api/workspaces/settings',
      headers: { 'x-api-key': TEST_API_KEY }
    });
    assert.equal(getRes.statusCode, 200);
    const getBody = getRes.json();
    assert.equal(getBody.watchlist_sweep_interval_days, 14);
    assert.equal(getBody.related_pins_status.min_saves, 150);
    assert.equal(getBody.settings.related_pins_status.enabled, true);
  } finally {
    await app.close();
  }

  // Reject retired source_type = 'creator'
  await assert.rejects(
    () => addCampaignTrackedPins(sql, { folderId: 5, workspaceId: 1, pinIds: ['123456789012'], sourceType: 'creator' }),
    (err) => err.status === 400
  );

  const addRes = await withMockedGlobalFetch(
    async () => new Response(null, { status: 204 }),
    () => addCampaignTrackedPins(sql, {
      folderId: 5,
      workspaceId: 1,
      pinIds: ['123456789012'],
      sourceType: 'newborn',
      env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' }
    })
  );
  assert.equal(addRes.promoted_from_newborn, 1);

  const listed = (await getCampaignTrackedPinsSummary(sql, { folderId: 5, workspaceId: 1 })).items;
  assert.equal(listed[0].title, 'Mac & Cheese');
  assert.equal(listed[0].board_name, 'Quick & Easy');
  assert.equal(listed[0].destination_url, 'https://recipes.example.com/mac?a=1&b=2');
  assert.equal(listed[1].destination_url, null, 'javascript: destination_url must be sanitized to null');

  // Reject 6-9 digit Pin IDs (strict 10..30 digits)
  const shortPinRes = await addCampaignTrackedPins(sql, { folderId: 5, workspaceId: 1, pinIds: ['123456789'], sourceType: 'newborn' });
  assert.equal(shortPinRes.added, 0);

  // Summary & sync inherit workspace_settings.default_serp_top_n (35) when folder.serp_top_n is NULL, and omit 'creator'
  const summary = await getCampaignTrackedPinsSummary(sql, { folderId: 5, workspaceId: 1 });
  assert.equal(summary.serp_top_n, 35);
  assert.deepEqual(summary.source_counts, { all: 5, search: 3, newborn: 2, related: 0 });
  assert.equal('creator' in summary.source_counts, false);

  const remRes = await removeCampaignTrackedPin(sql, { folderId: 5, workspaceId: 1, pinId: '123456789012', sourceType: 'newborn' });
  assert.equal(remRes.removed, 1);

  // Zero queries against retired newborn_candidates table
  assert.equal(
    sql.calls.some((c) => /\bnewborn_candidates\b/i.test(c.sql)),
    false,
    'Campaign tracking must use workspace_newborn_pins, never retired newborn_candidates'
  );
}
