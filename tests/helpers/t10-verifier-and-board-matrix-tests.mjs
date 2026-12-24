/**
 * tests/helpers/t10-verifier-and-board-matrix-tests.mjs
 *
 * Extracted behavioral tests for Suite 10 Part 7:
 * Live Read-Only verifier pure evaluators, Phase 4A.3/4A.5/4A.6 matchesTargetBoard
 * null-safe slug matching, runSingleAccountSwarm board-scoped sync & Phase 2 filtering,
 * and creator-fleet workspace_id matrix tasks.
 */

import assert from 'node:assert/strict';

import { runCreatorFleetDispatch } from '../../scripts/creator-fleet.mjs';
import { matchesTargetBoard } from '../../scripts/lib/creator-fleet-helpers.mjs';
import { runSingleAccountSwarm } from '../../scripts/lib/creator-velocity-swarm.mjs';
import {
  evaluateCreatorsPayload,
  evaluateDomainsPayload,
  evaluatePulsePayload,
  evaluateTaxonomyPayload,
  evaluateWorkspaceSettingsPayload,
  evaluateCookieWriteOnlyPayload,
  evaluatePgReadOnlyPayload,
  evaluateHtmlBudgetsAndSymbols,
  selectSecondaryWorkspaceId,
  selectRepresentativeKeywordId,
  shaMatches
} from '../../scripts/verify-live-readonly.mjs';
import {
  CAMPAIGN_SETTINGS_G1_MARKERS,
  evaluateCampaignHeaderRoomParity,
  evaluateExternalDomainDossierContract
} from '../../scripts/lib/verify-live-v6-parity.mjs';
import { createMockSql } from './mock-harness.mjs';

export function runLiveReadOnlyEvaluatorsTests() {
  assert.equal(evaluateCreatorsPayload({
    success: true,
    overview: { pins_tracked: 5000, combined_reach: 120000, total_impressions: 350000 },
    competitors: [{ username: 'chef1', monthly_reach: 120000 }]
  }).pass, true);

  assert.equal(evaluateDomainsPayload({
    success: true,
    domains: [{ domain: 'youtube.com', avg_velocity: 14.5 }]
  }).pass, true);

  assert.equal(evaluateWorkspaceSettingsPayload({
    success: true,
    workspace_id: 2,
    settings: { min_repin_count: 1500, default_serp_top_n: 25, pin_graph_rules: { linkless_only: false, engine_mode: 'seo_pure', min_saves: 100, min_repins: 1500, max_pin_age_days: 30 } }
  }).pass, true);
  assert.equal(evaluateWorkspaceSettingsPayload({
    success: true, workspace_id: 2,
    settings: { min_repin_count: 20, default_serp_top_n: 100 }
  }).pass, false, 'default_serp_top_n > 50 must fail');
  assert.equal(evaluateWorkspaceSettingsPayload({
    success: true, workspace_id: 2,
    settings: { min_repin_count: 20, default_serp_top_n: 4 }
  }).pass, false, 'default_serp_top_n < 5 must fail');
  assert.equal(evaluateWorkspaceSettingsPayload({
    success: true, workspace_id: 2,
    settings: { min_repin_count: 20 }
  }).pass, false, 'missing default_serp_top_n must fail');
  assert.equal(evaluateWorkspaceSettingsPayload({
    success: true, workspace_id: 2,
    settings: { min_repin_count: 1500, default_serp_top_n: 25, extraction_targets: { boards: { max_boards_per_keyword: 5 } } }
  }).pass, false, 'retired extraction_targets must fail');
  assert.equal(evaluateWorkspaceSettingsPayload({
    success: true, workspace_id: 2,
    settings: { min_repin_count: 1500, default_serp_top_n: 25, pin_graph_rules: { max_pages: 20 } }
  }).pass, false, 'retired pin_graph_rules.max_pages must fail');

  assert.equal(evaluateCookieWriteOnlyPayload({
    success: true,
    has_cookie: true,
    preview: '[CONFIGURED]',
    zone_routing_mode: 'two_zone_auth_plus_zero_cookie'
  }).pass, true);

  assert.equal(evaluateCookieWriteOnlyPayload({
    success: true,
    has_cookie: true,
    preview: '_pinterest_sess=leaked'
  }).pass, false);

  // evaluatePgReadOnlyPayload fail-closed checks
  assert.equal(evaluatePgReadOnlyPayload('').pass, false);
  assert.equal(evaluatePgReadOnlyPayload('').reason, 'MISSING_PG_RO_OUTPUT');
  assert.equal(evaluatePgReadOnlyPayload('{not-json').pass, false);
  assert.equal(evaluatePgReadOnlyPayload('{not-json').reason, 'INVALID_PG_RO_JSON');
  assert.equal(evaluatePgReadOnlyPayload(JSON.stringify({ unencrypted_cookies: 1, anchors_dropped: true })).pass, false);
  assert.equal(evaluatePgReadOnlyPayload(JSON.stringify({ unencrypted_cookies: 0, anchors_dropped: false })).pass, false);
  assert.equal(evaluatePgReadOnlyPayload(JSON.stringify({ unencrypted_cookies: 0, anchors_dropped: true })).pass, true);

  assert.equal(selectSecondaryWorkspaceId({ workspaces: [{ id: 1 }, { id: 3 }] }), 3);
  assert.equal(selectRepresentativeKeywordId({ keywords: [{ id: 10, active_pin_count: 12 }, { id: 23, active_pin_count: 85 }] }), 23);
  assert.equal(selectRepresentativeKeywordId({ keywords: [] }), null);
  assert.equal(shaMatches('abcdef123456', 'abcdef1'), true);
  assert.equal(evaluateHtmlBudgetsAndSymbols({
    path: '/discover',
    html: '<div>Workspace Defaults</div>',
    maxBytes: 1024,
    forbiddenSymbols: ['settingsDrawerOpen'],
    requiredSubstrings: ['Workspace Defaults']
  }).pass, true);

  assert.equal(evaluatePulsePayload({
    success: true,
    window: '24h',
    kpis: { active_pins_24h: 12 },
    breakout_pins: [{ pin_id: '100000000001', save_count: 500, daily_save_velocity: 14 }]
  }, 4096, '24h').pass, true);
  assert.equal(evaluatePulsePayload({
    success: true,
    window: '3d',
    kpis: { active_pins_24h: 12 },
    breakout_pins: [{ pin_id: '100000000001', save_count: 500, window_saves_gain: null }]
  }, 4096, '3d').pass, true);
  assert.equal(evaluatePulsePayload({ success: true, window: '24h' }, 1000 * 1024, '24h').pass, false);
  assert.equal(evaluateTaxonomyPayload({
    success: true,
    surface: 'all',
    surface_counts: { all: 5 },
    telemetry: { total_unique_slugs: 5 }
  }, 8192).pass, true);
  assert.equal(evaluateTaxonomyPayload({ success: true, surface: 'all' }, 65 * 1024).pass, false);

  // V6 Rev 7.0 external Domain Dossier evaluator (< 65 KiB, normalized pin_ids/slot_refs, 0 retired keys)
  const validExtDossier = {
    success: true, domain: 'bohokitchen.example',
    summary: { total_pins: 1 },
    ranked_pins: [{ pin_id: '100000000001', title: 'Boho Lamp', saves: 500 }],
    money_urls: [{ clean_slug: '/lamp', pin_ids: ['100000000001'] }],
    keyword_monopoly: [{ keyword_id: 1, slot_refs: [{ pin_id: '100000000001', rank_position: 2 }] }],
    accounts: [{ username: 'boho_chef' }]
  };
  assert.equal(evaluateExternalDomainDossierContract(validExtDossier, 4096, { expectedDomain: 'bohokitchen.example' }).pass, true);
  assert.equal(evaluateExternalDomainDossierContract(validExtDossier, 65 * 1024, { expectedDomain: 'bohokitchen.example' }).pass, false);
  assert.equal(evaluateExternalDomainDossierContract({ ...validExtDossier, all_creators: [] }, 4096).pass, false);
  assert.equal(evaluateExternalDomainDossierContract({ ...validExtDossier, money_urls: [{ clean_slug: '/lamp', pin_ids: ['100000000001'], pins: [] }] }, 4096).pass, false);
  assert.equal(evaluateExternalDomainDossierContract({ ...validExtDossier, keyword_monopoly: [{ keyword_id: 1, slot_refs: [{ pin_id: '100000000001' }], slots: [] }] }, 4096).pass, false);
  assert.equal(evaluateExternalDomainDossierContract({ ...validExtDossier, keyword_monopoly: [{ keyword_id: 1, slot_refs: [{ pin_id: '100000000001' }], slots_detail: [] }] }, 4096).pass, false);
  assert.equal(evaluateExternalDomainDossierContract({ ...validExtDossier, ranked_pins: [{ pin_id: '100000000001', gains_5d: 10 }] }, 4096).pass, false);
  assert.equal(evaluateExternalDomainDossierContract({ ...validExtDossier, ranked_pins: [{ pin_id: '100000000001', gains_10d: 20 }] }, 4096).pass, false);
  assert.equal(evaluateExternalDomainDossierContract({ ...validExtDossier, ranked_pins: [{ pin_id: '100000000001', gains_15d: 30 }] }, 4096).pass, false);
  assert.equal(evaluateExternalDomainDossierContract({ ...validExtDossier, money_urls: [{ clean_slug: '/lamp', pin_ids: ['999999999999'] }] }, 4096).pass, false);

  // [G1] 4-control campaign settings markers & pinGraphSeeds room parity
  assert.deepEqual([...CAMPAIGN_SETTINGS_G1_MARKERS], ['Inherited from /settings', 'pruneForm.scope', 'min_days_tracked', 'max_daily_save_velocity', 'min_pin_age_days']);
  assert.equal(evaluateCampaignHeaderRoomParity({
    folderPayload: { folder: { id: 1, header_counts: { pin_graph_seeds_count: 2 } } },
    rooms: { pinGraphSeeds: { status: 200, json: { total: 2, seeds: [{ seed_pin_id: '1' }, { seed_pin_id: '2' }] } } }
  }).pass, true);
  assert.equal(evaluateCampaignHeaderRoomParity({
    folderPayload: { folder: { id: 1, header_counts: { pin_graph_seeds_count: 2 } } },
    rooms: { pinGraphSeeds: { status: 200, json: { total: 1, seeds: [{ seed_pin_id: '1' }] } } }
  }).pass, false);
}

export async function runBoardMatcherAndCreatorFleetMatrixTests() {
  // 1. matchesTargetBoard: exact, substring, hyphenated & -> and AND &-stripped slugs, full https:// URLs, board_id, and null-safety
  assert.equal(matchesTargetBoard({ board_id: 'b_1', name: 'Health & Wellness Recipes', url: '' }, ['health-and-wellness-recipes']), true);
  assert.equal(matchesTargetBoard({ board_id: 'b_1b', name: 'Dinner & Easy Recipes', url: null }, ['dinner-and-easy-recipes']), true);
  assert.equal(matchesTargetBoard({ board_id: 'b_1c', name: 'Dinner & Easy Recipes', url: null }, ['dinner-easy-recipes']), true);
  assert.equal(matchesTargetBoard({ board_id: 'b_1d', name: 'Dinner & Easy Recipes', url: null, username: 'chef' }, ['https://www.pinterest.com/chef/dinner-easy-recipes/?utm=1#top']), true);
  assert.equal(matchesTargetBoard({ board_id: 'b_1e', name: 'Dinner & Easy Recipes', url: null, username: 'chef' }, ['https://www.pinterest.com/chef/dinner-and-easy-recipes/']), true);
  assert.equal(matchesTargetBoard({ board_id: 'b_1f', name: 'Dinner & Easy Recipes', url: null, username: 'chef' }, ['www.pinterest.com/chef/dinner-easy-recipes/']), true);
  assert.equal(matchesTargetBoard({ board_id: 'b_2', name: 'Quick Dinner Ideas', url: '' }, ['dinner']), true);
  assert.equal(matchesTargetBoard({ board_id: 'b_3', name: null, url: '/chef/healthy-dinner-ideas/' }, ['healthy-dinner-ideas']), true);
  assert.equal(matchesTargetBoard({ board_id: 'b_4', name: null, url: 'https://www.pinterest.com/chef/pasta-night/' }, ['/chef/pasta-night/']), true);
  assert.equal(matchesTargetBoard({ board_id: '987654321', name: null, url: null }, ['987654321']), true);
  assert.equal(matchesTargetBoard({ board_id: 'b_5', name: null, url: null }, ['desserts']), false);
  assert.equal(matchesTargetBoard({ board_id: 'b_6', name: 'Salads', url: '/chef/salads/' }, ['desserts']), false);
  assert.equal(matchesTargetBoard({ board_id: 'b_7', name: 'Salads', url: '/chef/salads/' }, ['https://www.pinterest.com/chef/desserts/']), false);
  // Phase 4A.5 P2-1 precision checks: cross-owner, non-Pinterest host, profile URL / bare owner, prefix collision, & regional subdomains
  assert.equal(matchesTargetBoard({ board_id: 'b_8', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['https://www.pinterest.com/otherchef/dinner-recipes/']), false, 'Cross-owner URL must not match');
  assert.equal(matchesTargetBoard({ board_id: 'b_8b', name: 'Dinner Recipes', url: null, username: 'chef' }, ['https://www.pinterest.com/otherchef/dinner-recipes/']), false, 'Cross-owner URL must respect board.username');
  assert.equal(matchesTargetBoard({ board_id: 'b_9', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['https://evil.example.com/chef/dinner-recipes/']), false, 'Non-Pinterest URL must not match');
  assert.equal(matchesTargetBoard({ board_id: 'b_10', name: 'Breakfast Ideas', url: '/chef/breakfast-ideas/' }, ['https://www.pinterest.com/chef/']), false, 'Profile-only URL must not match owner boards');
  assert.equal(matchesTargetBoard({ board_id: 'b_11', name: 'Breakfast Ideas', url: '/chef/breakfast-ideas/' }, ['chef']), false, 'Bare owner handle must not match boardPath owner prefix');
  assert.equal(matchesTargetBoard({ board_id: 'b_12', name: 'Dinner Easy Recipes', url: '/chef/dinner-easy-recipes/' }, ['/chef/dinner/']), false, 'Multi-segment token must not prefix-match another board');
  assert.equal(matchesTargetBoard({ board_id: 'b_13', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['uk.pinterest.com/chef/dinner-recipes']), true, 'Schemeless regional Pinterest subdomain must match');
  assert.equal(matchesTargetBoard({ board_id: 'b_14', name: 'Mac & Cheese', url: null, username: 'chef' }, ['https://www.pinterest.com/chef/mac-and-cheese/']), true, 'Multi-segment URL must match &-slug board when board.url is null and board.username matches');
  assert.equal(matchesTargetBoard({ board_id: 'b_14b', name: 'Mac & Cheese', url: null, username: '' }, ['https://www.pinterest.com/chef/mac-and-cheese/']), false, 'Multi-segment URL must not match ownerless board when url and username are empty');
  // Phase 4A.6 P2-2 & P3-2: NFKD diacritic folding, leading-slash profile path rejection, protocol-relative & backslash host checks
  assert.equal(matchesTargetBoard({ board_id: 'b_15', name: 'Café Décor', url: null }, ['cafe-decor']), true, 'NFKD diacritics must fold to ASCII slug');
  assert.equal(matchesTargetBoard({ board_id: 'b_16', name: 'Chef Picks', url: '/chef/chef-picks/' }, ['/chef/']), false, 'Leading-slash single-segment profile path must not substring-match board names');
  assert.equal(matchesTargetBoard({ board_id: 'b_17', name: 'Dinner Recipes', url: null }, ['//evil.example.com/chef/dinner-recipes/']), false, 'Protocol-relative non-Pinterest host must not match when board.url is null');
  assert.equal(matchesTargetBoard({ board_id: 'b_18', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['//evil.example.com/chef/dinner-recipes/']), false, 'Protocol-relative non-Pinterest host must not match');
  assert.equal(matchesTargetBoard({ board_id: 'b_19', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['https://pinterest.co.evil.io/chef/dinner-recipes/']), false, 'Lookalike pinterest.co.evil.io host must not match');
  assert.equal(matchesTargetBoard({ board_id: 'b_20', name: 'Dinner', url: '/chef/dinner/' }, ['https://www.pinterest.com/chef\\evil/dinner/']), false, 'Backslash-bearing URL token must not match');
  assert.equal(matchesTargetBoard({ board_id: 'b_21', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['//www.pinterest.com/chef/dinner-recipes/']), true, 'Protocol-relative Pinterest host must match');

  // 2. runSingleAccountSwarm with targetBoardsInput: skips full-account syncCompetitorPins, handles b.name === null without TypeError, and scopes Phase 2 by matchedBoardIds
  let fullPinSyncCalls = 0;
  const crawledBoardIds = [];
  const swarmSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      return [{ id: 42, username: 'slug_chef', metadata: {}, tracking_mode: 'full' }];
    }
    if (q.includes('FROM competitor_boards')) {
      return [
        { board_id: 'brd_slug', name: null, url: '/slug_chef/healthy-dinners/', metadata: {} },
        { board_id: 'brd_amp', name: 'Health & Fitness', url: '/slug_chef/hf/', metadata: {} },
        { board_id: 'brd_other', name: 'Unrelated Desserts', url: '/slug_chef/desserts/', metadata: {} }
      ];
    }
    if (q.includes('FROM competitor_board_pins cbp')) {
      return [];
    }
    return [];
  });

  await runSingleAccountSwarm(
    swarmSql,
    {
      targetAccountInput: 'slug_chef',
      accountIdInput: 42,
      workspaceIdInput: 2,
      crawlMode: 'sharded_boards',
      targetBoardsInput: 'healthy-dinners, health-and-fitness',
      workerIndex: 0,
      workerTotal: 1,
      env: {}
    },
    {
      syncCompetitorProfileFn: async () => ({ id: 42, username: 'slug_chef' }),
      syncCompetitorBoardsFn: async () => ({ ok: true }),
      syncCompetitorPinsFn: async () => { fullPinSyncCalls += 1; return { ok: true }; },
      syncCompetitorBoardPinsFn: async (_sql, _id, _u, board) => { crawledBoardIds.push(board.board_id); return { ok: true }; }
    }
  );

  assert.equal(fullPinSyncCalls, 0, 'runSingleAccountSwarm must skip full-account syncCompetitorPins when target_boards is set');
  assert.deepEqual(crawledBoardIds, ['brd_slug', 'brd_amp'], 'runSingleAccountSwarm must crawl only matched boards safely including b.name === null');
  const phase2Call = swarmSql.calls.find((c) => c.sql.includes('FROM competitor_board_pins cbp'));
  assert.ok(phase2Call && phase2Call.sql.includes('cbp.board_id = ANY('), 'Phase 2 catalog slice must scope cbp.board_id = ANY(matchedBoardIds)');
  assert.deepEqual(phase2Call.values.find((v) => Array.isArray(v)), ['brd_slug', 'brd_amp']);

  // 3. runSingleAccountSwarm with targetBoardsInput matching 0 boards: skips Phase 2 query completely
  const zeroMatchSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      return [{ id: 42, username: 'slug_chef', metadata: {}, tracking_mode: 'full' }];
    }
    if (q.includes('FROM competitor_boards')) {
      return [{ board_id: 'brd_only', name: 'Salads', url: '/slug_chef/salads/', metadata: {} }];
    }
    return [];
  });
  let zeroMatchBoardCrawls = 0;
  await runSingleAccountSwarm(
    zeroMatchSql,
    {
      targetAccountInput: 'slug_chef',
      accountIdInput: 42,
      workspaceIdInput: 2,
      targetBoardsInput: 'nonexistent-board-slug',
      workerIndex: 0,
      workerTotal: 1,
      env: {}
    },
    {
      syncCompetitorProfileFn: async () => ({ id: 42, username: 'slug_chef' }),
      syncCompetitorBoardsFn: async () => ({ ok: true }),
      syncCompetitorPinsFn: async () => { fullPinSyncCalls += 1; return { ok: true }; },
      syncCompetitorBoardPinsFn: async () => { zeroMatchBoardCrawls += 1; return { ok: true }; }
    }
  );
  assert.equal(fullPinSyncCalls, 0);
  assert.equal(zeroMatchBoardCrawls, 0);
  assert.equal(zeroMatchSql.calls.some((c) => c.sql.includes('FROM competitor_board_pins cbp')), false, 'Phase 2 must be skipped when 0 boards match target_boards');

  // 4. creator-fleet.mjs matrixTasks propagate workspace_id in both Mode A and Mode B
  const fleetMockSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles') && q.includes('ORDER BY')) {
      return [{ id: 10, username: 'fleet_ws_creator', monthly_reach: 50000, is_active: true }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      return [{ id: 10, username: 'fleet_ws_creator', display_name: 'Fleet Creator', monthly_reach: 50000, profile_views: 100000, total_pins: 20, is_active: true }];
    }
    return [];
  });

  const modeAWs2 = await runCreatorFleetDispatch({
    sql: fleetMockSql,
    env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '2' },
    pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
  });
  assert.equal(modeAWs2.taskCount, 1);
  assert.ok(modeAWs2.matrixTasks.every((t) => t.workspace_id === '2'), 'Mode A matrixTasks must carry workspace_id="2"');

  const modeAAll = await runCreatorFleetDispatch({
    sql: fleetMockSql,
    env: { TARGET_ACCOUNT: 'all' },
    pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
  });
  assert.equal(modeAAll.taskCount, 1);
  assert.ok(modeAAll.matrixTasks.every((t) => t.workspace_id === 'all'), 'Mode A matrixTasks must default workspace_id="all"');

  const modeBWs3 = await runCreatorFleetDispatch({
    sql: fleetMockSql,
    env: { TARGET_ACCOUNT: 'fleet_ws_creator', WORKSPACE_ID: '3' },
    pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
  });
  assert.equal(modeBWs3.taskCount, 5);
  assert.ok(modeBWs3.matrixTasks.every((t) => t.workspace_id === '3'), 'Mode B matrixTasks must carry workspace_id="3"');
}
