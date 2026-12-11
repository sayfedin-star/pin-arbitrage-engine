/**
 * tests/helpers/t06-isolation-and-harvester-tests.mjs
 *
 * Extracted behavioral tests for Suite 06 Part 2:
 * Workspace isolation on workspace_newborn_pins, promotions, campaign inbox,
 * and Harvester UMP-first ordering, rankedGuides, auto-seed & Pidgets outlier_ratio.
 */

import assert from 'node:assert/strict';

import { resolveEffectiveNewbornSettings } from '../../src/modules/newborn/settings.mjs';
import { executeNewbornHarvestPipeline } from '../../src/modules/newborn/harvester.mjs';
import {
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../../src/core/pinterest/index.mjs';
import {
  PinterestCircuitBreaker,
  globalPidgetsCircuitBreaker
} from '../../src/core/pinterest/client.mjs';
import {
  getNewbornOverview,
  listNewbornCandidates,
  updateNewbornCandidateStage
} from '../../src/modules/newborn/queries.mjs';
import { fetchUniversalPinDossier } from '../../src/modules/pins/dossier-reader.mjs';
import { promoteNewbornCandidates } from '../../src/modules/newborn/promotions.mjs';
import {
  listFolderNewbornInbox,
  promoteFolderNewbornInbox,
  discardFolderNewbornInbox
} from '../../src/modules/newborn/inbox-service.mjs';
import {
  listFolders,
  getFolder,
  listFolderCreatorsWithDiscovery
} from '../../src/modules/keywords/folders-crud.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  createMockFetchRouter,
  makeTestApp
} from './mock-harness.mjs';
import { RETIRED_TABLE_RE } from './t06-settings-and-queue-tests.mjs';

export async function runNewbornWorkspaceIsolationAndInboxTests() {
  const queryVals = [];
  await listNewbornCandidates(createMockSql((q, vals) => {
    if (/FROM workspace_newborn_pins/i.test(q)) queryVals.push(...vals);
    return [];
  }), { min_golden_score: 'not-a-number', min_repins: 'NaN', max_age_days: 'bad' });
  assert.equal(queryVals.some((v) => typeof v === 'number' && Number.isNaN(v)), false);

  const sql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (q.includes('FROM workspace_settings')) {
      return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: { auto_trigger_enabled: true } }];
    }
    if (q.includes('WITH visible_links')) {
      return [{ owned: true, anchor_ts: '2026-11-18T00:00:00Z' }];
    }
    if (q.includes('WITH ws_serp AS')) {
      return [{
        serp_json: [],
        campaigns_json: [],
        newborn_json: {
          pin_id: '91000000000001',
          stage: 'promoted',
          qualified: true,
          seed_query: 'cranberry sauce'
        }
      }];
    }
    if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
      return [{
        pin_id: '91000000000001',
        title: 'WS2 Breakout Pin',
        save_count: 180,
        repin_count: 95,
        metadata: {}
      }];
    }
    if (q.includes('AS owned') || q.includes('other_workspace_count')) {
      return [{ owned: true, other_workspace_count: 0 }];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 13, workspace_id: 2, name: 'WS2 Cranberry', metadata: {} }];
    }
    if (q.includes('FROM public.competitor_profiles')) {
      return [{ id: 42, username_lower: 'cranberrychef' }];
    }
    if (q.includes('INSERT INTO public.workspace_creator_tracked_pins')) {
      return [{ competitor_id: 42, pin_id: '91000000000001' }];
    }
    if (q.includes('FROM workspace_newborn_pins') && (q.includes('pin_id = ANY') || q.includes('wnp.folder_id ='))) {
      if (q.includes('COUNT(*)::int AS total')) return [{ total: 1 }];
      if (q.includes('AS discovered')) return [{ discovered: 1, watchlist: 0, promoted: 0, discarded: 0 }];
      return [{
        pin_id: '91000000000001',
        workspace_id: 2,
        folder_id: 13,
        stage: 'discovered',
        title: 'WS2 Breakout Pin &amp; Guide',
        save_count: 180,
        repin_count: 95,
        is_hydrated: true,
        seed_query: 'cranberry sauce',
        origin_creator_username: 'cranberrychef',
        pinner_username: 'cranberrychef',
        visual_annotations: [{ name: 'Cranberry Sauce' }],
        metadata: {}
      }];
    }
    if (q.includes('FROM workspace_newborn_pins') && q.includes('pin_id =')) {
      return [{
        pin_id: '91000000000001',
        workspace_id: 2,
        title: 'WS2 Breakout Pin',
        stage: 'promoted',
        visual_annotations: [],
        metadata: {}
      }];
    }
    if (q.includes('AS total_candidates')) {
      return [{ total_candidates: 4, golden_pins_count: 2, active_daily_anchors_count: 1 }];
    }
    if (q.includes('FROM campaign_tracked_pins ctp')) {
      return [{ pin_id: '91000000000001', folder_id: 13, is_active: true }];
    }
    if (q.includes('UPDATE workspace_newborn_pins')) {
      return [{ pin_id: '91000000000001', stage: 'discarded' }];
    }
    if (q.includes('FROM keyword_folders f')) {
      return [{ id: 13, workspace_id: 2, name: 'WS2 Cranberry', metadata: {} }];
    }
    return [];
  });

  const eff = await resolveEffectiveNewbornSettings(sql, { workspaceId: 2 });
  assert.ok(eff.settings.discovery);

  // 1. Folder-scoped promotion -> campaign_tracked_pins + autoEnrollCreatorTrackedPinsBatch
  const folderPromo = await promoteNewbornCandidates(sql, {
    pinIds: ['91000000000001'],
    workspaceId: 2,
    destinations: { promote_to_daily_ssot: true, folder_id: 13 }
  });
  assert.equal(folderPromo.ok, true);
  assert.equal(folderPromo.creator_tracked_count, 1);
  assert.ok(sql.calls.some((c) => c.sql.includes('INSERT INTO campaign_tracked_pins') && c.values.includes(2)));
  assert.ok(sql.calls.some((c) => c.sql.includes('INSERT INTO public.workspace_creator_tracked_pins') && c.values.includes('auto_newborn')));

  // 2. Standalone promotion NEVER auto-inserts into Personal Watchlist Vault (0 workspace_watchlist inserts)
  const standalonePromo = await promoteNewbornCandidates(sql, {
    pinIds: ['91000000000001'],
    workspaceId: 2,
    destinations: { promote_to_daily_ssot: true }
  });
  assert.equal(standalonePromo.ok, true);
  assert.equal(standalonePromo.watchlist_tracked_count, 0);
  assert.equal(sql.calls.some((c) => c.sql.includes('INSERT INTO workspace_watchlist')), false, 'Newborn promotion must NEVER auto-insert into Personal Watchlist');

  // 3. Campaign-Scoped Inbox Service: list, promote (ids + filter), discard
  const inboxList = await listFolderNewbornInbox(sql, { workspaceId: 2, folderId: 13, stage: 'discovered', minSaves: 50 });
  assert.equal(inboxList.ok, true);
  assert.equal(inboxList.items.length, 1);
  assert.equal(inboxList.items[0].title, 'WS2 Breakout Pin & Guide');

  const inboxPromIds = await promoteFolderNewbornInbox(sql, { workspaceId: 2, folderId: 13, mode: 'ids', pinIds: ['91000000000001'] });
  assert.equal(inboxPromIds.ok, true);
  assert.equal(inboxPromIds.promoted_count, 1);
  assert.equal(inboxPromIds.creator_tracked_count, 1);

  const inboxPromFilter = await promoteFolderNewbornInbox(sql, { workspaceId: 2, folderId: 13, mode: 'filter', filters: { stage: 'discovered', minSaves: 100 } });
  assert.equal(inboxPromFilter.ok, true);
  assert.equal(inboxPromFilter.promoted_count, 1);

  const inboxDiscard = await discardFolderNewbornInbox(sql, { workspaceId: 2, folderId: 13, mode: 'ids', pinIds: ['91000000000001'] });
  assert.equal(inboxDiscard.ok, true);
  assert.equal(inboxDiscard.discarded_count, 1);
  assert.ok(sql.calls.some((c) => c.sql.includes('UPDATE campaign_tracked_pins') && c.sql.includes('is_active = FALSE')));

  // 4. Overview, Unified Dossier, Stage transition, Folders CRUD
  const overview = await getNewbornOverview(sql, {}, { workspaceId: 2, folderId: 13 });
  assert.ok(overview.related_pins_status);
  assert.equal(overview.counts.rookie_accounts_count, undefined);
  const dossier = await fetchUniversalPinDossier({ sql, pinId: '91000000000001', workspaceId: 2 });
  assert.equal(dossier.pin_id, '91000000000001');
  assert.equal(dossier.newborn_context.stage, 'promoted');
  await updateNewbornCandidateStage(sql, ['91000000000001'], 'discarded', { workspaceId: 2 });
  await listFolders(sql, { workspaceId: 2 });
  await getFolder(sql, 13, { workspaceId: 2 });
  await listFolderCreatorsWithDiscovery(sql, 13, { workspaceId: 2 });

  // 5. Routes: GET /api/newborn/settings, retired GET /api/newborn/candidates/:pin_id -> 405, POST /api/newborn/promote rejects rookie-only payload, DELETE /api/pins/:id
  const app = makeTestApp({ sql });
  try {
    const retiredCandGet = await app.inject({
      method: 'GET',
      url: '/api/newborn/candidates/91000000000001',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
    });
    assert.equal(retiredCandGet.statusCode, 405, 'Retired GET /api/newborn/candidates/:pin_id must return 405');
    const settingsRes = await app.inject({
      method: 'GET',
      url: '/api/newborn/settings',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
    });
    assert.equal(settingsRes.statusCode, 200);
    const settingsJson = settingsRes.json();
    assert.equal(settingsJson.success, true);
    assert.ok(settingsJson.related_pins_status);

    const rookiePromoteRes = await app.inject({
      method: 'POST',
      url: '/api/newborn/promote',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
      payload: JSON.stringify({ usernames: ['alice'] })
    });
    assert.equal(rookiePromoteRes.statusCode, 400, 'Rookie-only promote payload must be rejected with 400');

    const delRes = await app.inject({
      method: 'DELETE',
      url: '/api/pins/91000000000001',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
    });
    assert.equal(delRes.statusCode, 200);
  } finally {
    await app.close();
  }

  // 6. ZERO retired table queries across entire run
  const retiredHits = sql.calls.filter((c) => RETIRED_TABLE_RE.test(c.sql));
  assert.equal(retiredHits.length, 0, `Expected 0 retired table queries, got: ${retiredHits.map((h) => h.sql.slice(0, 80)).join(' | ')}`);

  // 7. Every query touching workspace_newborn_pins MUST bind workspaceId=2
  const wnpCalls = sql.calls.filter((c) => /\bworkspace_newborn_pins\b/i.test(c.sql));
  assert.ok(wnpCalls.length >= 10, `Expected >= 10 workspace_newborn_pins queries, got ${wnpCalls.length}`);
  assert.equal(
    wnpCalls.every((c) => (
      c.sql.includes('WITH pin_workspaces AS')
        ? (c.sql.includes('BOOL_OR(wid =') && c.values.includes(2))
        : (/workspace_id\s*=/i.test(c.sql) && c.values.includes(2))
    )),
    true,
    'Every workspace_newborn_pins query must filter by workspace_id and bind workspaceId=2'
  );
}

export async function runNewbornHarvesterUmpFirstTests() {
  const nowMs = Date.parse('2026-11-20T12:00:00Z');
  const freshCreatedAt = new Date(nowMs - (4 * 86_400_000)).toISOString();
  const freshCheckedAt = new Date(nowMs - (2 * 86_400_000)).toISOString();

  const sql = createMockSql((q) => {
    if (q.includes('INSERT INTO newborn_runs')) return [{ id: 501 }];
    if (q.includes('FROM workspace_settings')) {
      return [{
        workspace_id: 2,
        newborn_settings: {},
        pin_graph_rules: { auto_trigger_enabled: true, min_saves: 50, min_repins: 20, max_age_days: 30, reuse_ttl_days: 14, max_seeds_per_trigger: 10 },
        updated_at: null
      }];
    }
    if (q.includes('FROM universal_master_pins') && q.includes('created_at_pinterest IS NOT NULL')) {
      return [
        {
          pin_id: '91000000000101',
          created_at_pinterest: freshCreatedAt,
          visual_annotations: ['Boho Lamp'],
          creation_method: 'ios_share_extension',
          upload_provenance: 'SHARE_EXTENSION_IOS',
          share_count: 10,
          comment_count: 4,
          reaction_count: 18,
          is_hydrated: true,
          is_repin: false,
          board_id: '550011223344',
          board_name: 'Boho Lighting',
          board_url: 'https://www.pinterest.com/boholamp1/boho-lighting/',
          root_pin_id: '91000000000101',
          root_age_verified: true,
          pinner_username: 'boholamp1',
          origin_creator_username: 'boholamp1',
          metadata: {}
        },
        {
          pin_id: '91000000000102',
          created_at_pinterest: freshCreatedAt,
          visual_annotations: [],
          creation_method: 'pinterest_platform',
          upload_provenance: 'PINNER_WEB',
          share_count: 5,
          comment_count: 2,
          reaction_count: 9,
          is_hydrated: true,
          is_repin: false,
          board_id: '550011223345',
          board_name: 'Cozy Lamps',
          board_url: 'https://www.pinterest.com/boholamp2/cozy-lamps/',
          root_pin_id: '91000000000102',
          root_age_verified: true,
          pinner_username: 'boholamp2',
          origin_creator_username: 'boholamp2',
          metadata: { deep_dna_checked_at: freshCheckedAt }
        }
      ];
    }
    return [];
  });

  const mockFetch = createMockFetchRouter([
    { match: /InterestResource\/get/i, json: { resource_response: { data: null } } },
    {
      match: /BaseSearchResource\/get/i,
      json: {
        resource_response: {
          rankedGuides: [{ term: 'bedroom', display: 'Bedroom', score: 0.9 }],
          data: {
            results: [
              { id: '91000000000101', title: 'Boho Lamp Annotated', repin_count: 140 },
              { id: '91000000000102', title: 'Boho Lamp Annotationless', repin_count: 110 }
            ]
          }
        }
      }
    },
    {
      match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i,
      json: {
        status: 'success',
        data: [
          {
            id: '91000000000101',
            title: 'Boho Lamp Annotated',
            repin_count: 165,
            aggregated_pin_data: { aggregated_stats: { saves: 300 } },
            pinner: { username: 'boholamp1', profile_url: '/boholamp1/', follower_count: 100, pin_count: 42 },
            images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/lamp1.jpg' } }
          },
          {
            id: '91000000000102',
            title: 'Boho Lamp Annotationless',
            repin_count: 130,
            aggregated_pin_data: { aggregated_stats: { saves: 250 } },
            pinner: { username: 'boholamp2', profile_url: '/boholamp2/', follower_count: 20, pin_count: 18 },
            images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/lamp2.jpg' } }
          }
        ]
      }
    }
  ]);

  try {
    const result = await executeNewbornHarvestPipeline(sql, {
      seedQueries: ['boho lamp'],
      workspaceId: 2,
      folderId: 13,
      enableRelatedPins: true,
      nowMs,
      rawCookieOverride: '',
      routerOptions: {
        fetchImpl: mockFetch,
        dispatcher: null,
        discoveryBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, baseCooldownMs: 60_000 }),
        pidgetsBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, baseCooldownMs: 60_000 })
      },
      settingsOverrides: {
        qualification: { resolve_root_pin: true, max_age_days: 30, min_repin_count: 25, min_save_count: 0 },
        discovery: {
          hydration: { enable_pidgets_pretriage: true, auto_fetch_accounts: false },
          snowball: { enabled: false, max_hops: 0 },
          surfaces: {
            pin_serp_capsules: { enabled: true, max_pages: 1, page_size: 25, target_pins: 10 },
            fresh_boards: { enabled: false },
            board_feed: { enabled: false },
            board_more_ideas: { enabled: false },
            ideas_feeds: { enabled: false },
            home_feed: { enabled: false },
            related_pin_snowball: { enabled: false },
            growing_trends: { enabled: false },
            zero_query_popular: { enabled: false }
          }
        },
        automation: { auto_track_enabled: false }
      }
    });

    assert.equal(result.ok, true);
    assert.equal(result.resolve_root_pin, true);
    assert.ok(result.related_pins_status, 'Harvester must return related_pins_status');
    assert.equal(result.related_pins_auto_seed.triggered, false, 'General Newborn runs must stay manual-only for Related Pins ([F-48])');
    assert.equal(mockFetch.requests.filter((r) => /PinResource\/get/i.test(r.url)).length, 0);
    assert.equal(result.funnel.db_pre_hydrated, 2);

    // Verify exact UMP-first ordering invariant: UMP -> workspace_newborn_pins -> newborn_run_candidates
    const umpIdx = sql.calls.findIndex((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    const wnpIdx = sql.calls.findIndex((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql));
    const nrcIdx = sql.calls.findIndex((c) => /INSERT INTO newborn_run_candidates/i.test(c.sql));
    assert.ok(umpIdx >= 0 && wnpIdx > umpIdx && nrcIdx > wnpIdx, `Expected UMP (${umpIdx}) < workspace_newborn_pins (${wnpIdx}) < newborn_run_candidates (${nrcIdx})`);

    // Verify BaseSearchResource rankedGuides persisted into keyword_expansions
    assert.ok(sql.calls.some((c) => /INSERT INTO keyword_expansions/i.test(c.sql)), 'Harvester must persist BaseSearchResource rankedGuides to keyword_expansions');

    // Verify manual-only [F-48]: Newborn harvest never auto-seeds cluster_seeds / campaign_pin_graph_seeds
    assert.equal(sql.calls.some((c) => /INSERT INTO (cluster_seeds|campaign_pin_graph_seeds)/i.test(c.sql)), false, 'General Newborn run must not auto-seed related pin graph');

    // Verify Pidgets pinner.{follower_count, pin_count} & outlier_ratio = saves / GREATEST(follower_count, 50)
    const byId = new Map(result.candidates.map((c) => [c.pin_id, c]));
    assert.equal(byId.get('91000000000101')?.outlier_ratio, 3, '300 / GREATEST(100, 50) = 3');
    assert.equal(byId.get('91000000000101')?.pinner_pin_count, 42);
    assert.equal(byId.get('91000000000102')?.outlier_ratio, 5, '250 / GREATEST(20, 50) = 5');
    assert.equal(byId.get('91000000000102')?.pinner_pin_count, 18);

    // Zero retired table queries
    assert.equal(sql.calls.some((c) => RETIRED_TABLE_RE.test(c.sql)), false);
  } finally {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();
  }
}
