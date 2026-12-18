/**
 * tests/36-cutover-newborn-error-hygiene.test.mjs
 *
 * Pure behavioral regression suite for:
 * - P2-05: Strict `BaseSearchResource/get` `page_size: 25` compliance (§4.1) across
 *   `surface-search-boards.mjs`, `surface-boards.mjs`, `settings-defaults.mjs`,
 *   `harvester-surfaces.mjs`, and `cluster-builder.mjs` while preserving pagination.
 * - P2-07: Newborn & Cluster-Intel SQL error propagation & redacted logging hygiene across
 *   all 9 runtime modules (zero silent SQL swallows; primary/FK queries propagate cleanly;
 *   auxiliary writes rethrow fatal PG `22*`/`23*`/`42*` and log redacted `console.warn` on transient).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isFatalPgSqlError } from '../src/db/retry.mjs';
import { DEFAULT_NEWBORN_SETTINGS, normalizeNewbornSettings } from '../src/modules/newborn/settings-defaults.mjs';
import { harvestPinSerpWithCapsulesSurface, harvestFreshBoardsSurface } from '../src/modules/newborn/surface-search-boards.mjs';
import { runDiscoverySurfacePaths } from '../src/modules/newborn/harvester-surfaces.mjs';
import { buildNewbornKeywordCluster } from '../src/modules/newborn/cluster-builder.mjs';
import { persistClusterExpansions } from '../src/modules/newborn/cluster-builder-enrichment.mjs';
import { finalizeHarvestPipeline } from '../src/modules/newborn/harvester-finalize.mjs';
import { refreshNewbornLaunchpadFeed, getNewbornIdeaPageIntelligence } from '../src/modules/newborn/launchpad.mjs';
import { enqueueNewbornRun } from '../src/modules/newborn/run-queue.mjs';
import {
  inflightNewbornRuns,
  inMemoryRunProgressCache,
  buildNewbornDedupeKey,
  clearNewbornInflightRunsForTest
} from '../src/modules/newborn/run-queue-state.mjs';
import { runNewbornDiscovery } from '../src/modules/newborn/harvester.mjs';
import { getNewbornOverview } from '../src/modules/newborn/queries.mjs';
import { triggerDueNewbornRehunts } from '../src/modules/newborn/rehunt-scheduler.mjs';
import { crawlSeed } from '../scripts/lib/cluster-intel-crawl.mjs';
import { runClusterIntelligenceLifecycle } from '../scripts/cluster-intelligence.mjs';
import { createMockSql, createMockFetchRouter } from './helpers/mock-harness.mjs';

const SECRET_DSN = 'postgres://pae:TopSecretPass99@localhost:5432/pae';
const makePgErr = (code, msg) => Object.assign(new Error(msg), { code });
const parseSearchOpts = (urlStr) => {
  const raw = new URL(urlStr).searchParams.get('data');
  return raw ? JSON.parse(raw)?.options || {} : {};
};

async function withCapturedConsole(fn) {
  const warns = [];
  const errors = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...a) => warns.push(a.map(String).join(' '));
  console.error = (...a) => errors.push(a.map(String).join(' '));
  try {
    return { result: await fn(), warns, errors };
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
}

function makeSurfacePathsCtx(sql, router, settings) {
  return {
    sql, router, settings, settingsOverrides: null, options: {}, wid: 2, numericFolderId: null,
    numericClusterId: null, cleanSeeds: ['cozy soup'], cleanSeedBoards: [], hasExplicitIntent: true,
    isShardMode: false, numericShardIndex: 0, nowMs: Date.now(), signal: null,
    funnel: { pages_scrolled: 0, scrolled_pins: 0, boards_scanned: 0 }, candidateMap: new Map(),
    activeQueryPool: new Set(['cozy soup']), discoveredCapsules: new Set(), discoveredTrends: [],
    freshBoardsDiscovered: [], surfacesExecuted: [], ingestCandidate: () => {},
    reportProgress: async () => {}, state: { runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, stopReason: null }
  };
}

describe('36. P2-05 Strict BaseSearchResource/get page_size: 25 Compliance (§4.1)', () => {
  it('defaults pin_serp_capsules to page_size: 25 and clamps legacy/override page_size > 25 back to 25', () => {
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.pin_serp_capsules.page_size, 25);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.pin_serp_capsules.max_pages, 20);
    const fromPatch = normalizeNewbornSettings({ discovery: { surfaces: { pin_serp_capsules: { page_size: 50, target_pins: 100 } } } });
    assert.equal(fromPatch.discovery.surfaces.pin_serp_capsules.page_size, 25);
    assert.equal(fromPatch.discovery.surfaces.pin_serp_capsules.target_pins, 100);
    const legacyBase = {
      ...DEFAULT_NEWBORN_SETTINGS,
      discovery: {
        ...DEFAULT_NEWBORN_SETTINGS.discovery,
        surfaces: { ...DEFAULT_NEWBORN_SETTINGS.discovery.surfaces, pin_serp_capsules: { enabled: true, max_pages: 10, page_size: 100, target_pins: 500 } }
      }
    };
    assert.equal(normalizeNewbornSettings({}, legacyBase).discovery.surfaces.pin_serp_capsules.page_size, 25);
  });

  it('enforces page_size: 25 across Pin SERP, Fresh Boards, harvester-surfaces, and cluster-builder while preserving pagination', async () => {
    const requestedUrls = [];
    const nowIso = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const router = {
      canUseAuthSession: false,
      requestJson: async (url) => {
        requestedUrls.push(String(url));
        if (!String(url).includes('BaseSearchResource/get')) return { ok: false, data: null };
        const opts = parseSearchOpts(url);
        const isPage2 = Array.isArray(opts.bookmarks) && opts.bookmarks[0] === 'bm_page_2';
        const offset = isPage2 ? 25 : 0;
        if (opts.scope === 'boards') {
          const results = Array.from({ length: 20 }, (_, i) => ({
            id: String(700000000000 + offset + i), name: `Cozy Soup Board ${offset + i + 1}`,
            url: `/chef${offset + i}/cozy-soup-${offset + i}/`, board_order_modified_at: nowIso, pin_count: 50, follower_count: 100
          }));
          return { ok: true, data: { resource_response: { data: { results }, bookmark: isPage2 ? '-end-' : 'bm_page_2' } } };
        }
        const results = Array.from({ length: 25 }, (_, i) => ({
          id: String(900000000000 + offset + i), title: `Cozy Soup Pin ${offset + i + 1}`, repin_count: 35
        }));
        return { ok: true, data: { resource_response: { rankedGuides: [{ term: 'winter', display: 'Winter', score: 0.9 }], data: { results }, bookmark: isPage2 ? '-end-' : 'bm_page_2' } } };
      }
    };

    const serpRes = await harvestPinSerpWithCapsulesSurface(router, 'cozy soup', { pageSize: 50, targetPins: 40 });
    assert.equal(serpRes.ok, true);
    assert.equal(serpRes.pages_fetched, 2);
    assert.equal(serpRes.pins.length, 40);

    const boardsRes = await harvestFreshBoardsSurface(router, 'cozy soup', { maxPages: 2, maxBoards: 30 });
    assert.equal(boardsRes.ok, true);
    assert.equal(boardsRes.pages_fetched, 2);
    assert.equal(boardsRes.boards.length, 30);

    const settings = normalizeNewbornSettings({
      discovery: { surfaces: { fresh_boards: { enabled: false }, board_more_ideas: { enabled: false }, ideas_feeds: { enabled: false }, growing_trends: { enabled: false }, zero_query_popular: { enabled: false } } }
    });
    settings.discovery.surfaces.pin_serp_capsules.page_size = 50;
    settings.discovery.surfaces.pin_serp_capsules.target_pins = 20;
    await runDiscoverySurfacePaths(makeSurfacePathsCtx(null, router, settings));
    await buildNewbornKeywordCluster(null, { seedKeyword: 'cozy soup', router, enrichLimit: 5, routerOptions: { fetchImpl: async () => new Response('[]', { status: 200 }) } });

    const baseSearchUrls = requestedUrls.filter((u) => u.includes('BaseSearchResource/get'));
    assert.ok(baseSearchUrls.length >= 6);
    for (const u of baseSearchUrls) {
      const opts = parseSearchOpts(u);
      assert.equal(opts.page_size, 25, `BaseSearchResource/get MUST send page_size: 25 (got ${opts.page_size} for scope=${opts.scope})`);
    }
  });
});

describe('36. P2-07 Primary DB Propagation (cluster-builder, cluster-intel-crawl, run-queue, autocycle)', () => {
  it('propagates listKeywordExpansions DB error cleanly in buildNewbornKeywordCluster (zero .catch(() => []))', async () => {
    const failingSql = createMockSql((q) => {
      if (/FROM keyword_expansions/i.test(q)) throw makePgErr('57P01', 'terminating connection due to admin command');
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, pin_graph_rules: {} }];
      return [];
    });
    await assert.rejects(
      () => buildNewbornKeywordCluster(failingSql, { seedKeyword: 'cozy soup', workspaceId: 2, router: { requestJson: async () => ({ ok: false, data: null }) }, enrichLimit: 5 }),
      /terminating connection/i
    );
  });

  it('propagates UMP FK prerequisite and fatal PG metrics lookup errors in crawlSeed while logging redacted transient warnings', async () => {
    const baseSeed = { pin_id: '9111222333444555', label: 'Seed Pin', workspace_id: 2, folder_id: 9, pin_graph_rules: { max_pages: 1 } };
    const makeRelatedFetch = (includeCounts = false, recgpt = 0, includeCapsule = false) => createMockFetchRouter([
      {
        match: /RelatedModulesResource\/get/i,
        json: {
          resource_response: {
            data: [
              {
                type: 'pin', id: '9222333444555666', title: 'Candidate Pin', repin_count: 42,
                ...(includeCounts ? { aux_fields: { candidate_counts: { P2P_NAVBOOST_CAND: 5, P2P_RECGPT: recgpt } } } : {})
              },
              ...(includeCapsule ? [{ story_type: 'guide', title: 'Warm Autumn Soup', node_id: 'g1', link: '/search/pins/?q=warm+autumn+soup' }] : [])
            ],
            bookmark: '-end-'
          }
        }
      },
      { match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i, json: { status: 'success', data: [] } }
    ]);

    const umpFailSql = createMockSql((q) => {
      if (/INSERT INTO universal_master_pins/i.test(q) && q.includes("'related'")) throw makePgErr('57P01', 'UMP FK insert failed');
      return [];
    });
    await assert.rejects(
      () => crawlSeed(umpFailSql, baseSeed, { fetchImpl: makeRelatedFetch(true, 3, true), skipDelay: true, env: {} }),
      /UMP FK insert failed/i
    );

    const fatalRecgptSql = createMockSql((q) => {
      if (/SELECT recgpt_count\s+FROM cluster_arbitrage_metrics/i.test(q)) throw makePgErr('42703', 'column "recgpt_count" does not exist');
      return [];
    });
    await assert.rejects(() => crawlSeed(fatalRecgptSql, baseSeed, { fetchImpl: makeRelatedFetch(true, 0, false), skipDelay: true, env: {} }), /recgpt_count/i);

    const transientRecgptSql = createMockSql((q) => {
      if (/SELECT recgpt_count\s+FROM cluster_arbitrage_metrics/i.test(q)) throw makePgErr('57014', `timeout ${SECRET_DSN}`);
      return [];
    });
    const { warns: w1 } = await withCapturedConsole(() => crawlSeed(transientRecgptSql, baseSeed, { fetchImpl: makeRelatedFetch(true, 0, false), skipDelay: true, env: {} }));
    assert.ok(w1.some((w) => w.includes('Previous recgpt_count lookup warning') && w.includes('[REDACTED_DATABASE_URL]') && !w.includes('TopSecretPass99')));

    const fatalPrevSql = createMockSql((q) => {
      if (/SELECT recgpt_count, navboost_count/i.test(q)) throw makePgErr('42P01', 'relation "cluster_arbitrage_metrics" does not exist');
      return [];
    });
    await assert.rejects(() => crawlSeed(fatalPrevSql, baseSeed, { fetchImpl: makeRelatedFetch(false, 0, false), skipDelay: true, env: {} }), /cluster_arbitrage_metrics/i);

    const transientPrevSql = createMockSql((q) => {
      if (/SELECT recgpt_count, navboost_count/i.test(q)) throw makePgErr('57014', `timeout ${SECRET_DSN}`);
      return [];
    });
    const { warns: w2 } = await withCapturedConsole(() => crawlSeed(transientPrevSql, baseSeed, { fetchImpl: makeRelatedFetch(false, 0, false), skipDelay: true, env: {} }));
    assert.ok(w2.some((w) => w.includes('Previous cluster_arbitrage_metrics lookup warning') && w.includes('[REDACTED_DATABASE_URL]') && !w.includes('TopSecretPass99')));
  });

  it('propagates dedupe getNewbornRunById and cluster last_run_id DB errors cleanly in enqueueNewbornRun', async () => {
    clearNewbornInflightRunsForTest();
    try {
      const dedupeKey = buildNewbornDedupeKey('discovery', { workspaceId: 2, seedQueries: ['autumn soup'], workerIndex: 0, workerTotal: 1 });
      inflightNewbornRuns.set(dedupeKey, { runId: 808, run: { id: 808, status: 'running' }, pending: false, startedAt: Date.now() });
      inMemoryRunProgressCache.delete(808);

      const dedupeFailSql = createMockSql((q) => {
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, pin_graph_rules: {} }];
        if (/FROM newborn_runs/i.test(q)) throw makePgErr('57P01', 'newborn_runs lookup outage');
        return [];
      });
      await assert.rejects(() => enqueueNewbornRun(dedupeFailSql, { workspaceId: 2, seedQueries: ['autumn soup'] }), /newborn_runs lookup outage/i);
      assert.equal(dedupeFailSql.calls.some((c) => /INSERT INTO newborn_runs/i.test(c.sql)), false);
      clearNewbornInflightRunsForTest();

      const clusterFailSql = createMockSql((q) => {
        if (/FROM newborn_keyword_clusters/i.test(q)) return [{ id: 55, workspace_id: 2, folder_id: null }];
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, pin_graph_rules: {} }];
        if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 909, workspace_id: 2, status: 'running', started_at: new Date().toISOString() }];
        if (/UPDATE newborn_keyword_clusters/i.test(q)) throw makePgErr('42703', 'column "last_run_id" does not exist');
        return [];
      });
      await assert.rejects(() => enqueueNewbornRun(clusterFailSql, { workspaceId: 2, clusterId: 55, seedQueries: ['autumn soup'] }), /last_run_id/i);
      assert.ok(clusterFailSql.calls.some((c) => /UPDATE newborn_runs/i.test(c.sql) && c.sql.includes("status = 'failed'")));
    } finally {
      clearNewbornInflightRunsForTest();
    }
  });

  it('propagates primary DB errors cleanly in runNewbornDiscovery without silent swallowing', async () => {
    const failSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) throw makePgErr('57P01', `discovery folder lookup failed ${SECRET_DSN}`);
      return [];
    });
    await assert.rejects(
      () => runNewbornDiscovery(failSql, { workspaceId: 2, folderId: 99, seedQueries: ['cozy soup'] }),
      /discovery folder lookup failed/i
    );
  });
});

describe('36. P2-07 Auxiliary SQL Error Hygiene (harvester-finalize, enrichment, surfaces, launchpad, cluster-intelligence)', () => {
  it('enforces strict 5-char SQLSTATE matching in canonical isFatalPgSqlError (never misclassifying HTTP 429/422 as fatal PG SQL)', async () => {
    assert.equal(isFatalPgSqlError(null), false);
    assert.equal(isFatalPgSqlError({ code: 429, message: 'Too Many Requests' }), false);
    assert.equal(isFatalPgSqlError({ code: '429', message: 'rate limit' }), false);
    assert.equal(isFatalPgSqlError({ code: '422', message: 'unprocessable entity' }), false);
    assert.equal(isFatalPgSqlError({ code: '57014', message: 'statement timeout' }), false);
    assert.equal(isFatalPgSqlError({ code: '42601', message: 'syntax' }), true);
    assert.equal(isFatalPgSqlError({ code: '23505', message: 'duplicate key' }), true);
    assert.equal(isFatalPgSqlError({ code: '22P02', message: 'bad input' }), true);
    assert.equal(isFatalPgSqlError({ sqlState: '42703', message: 'wrapped' }), true);
    assert.equal(isFatalPgSqlError({ code: '', sqlState: '23503', message: 'fk' }), true);
    assert.equal(isFatalPgSqlError(new Error('column "foo" does not exist')), true);

    const rateLimitSql = createMockSql((q) => {
      if (/INSERT INTO keyword_expansions/i.test(q)) throw Object.assign(new Error(`429 upstream ${SECRET_DSN}`), { code: 429 });
      return [];
    });
    const { warns } = await withCapturedConsole(() => persistClusterExpansions(rateLimitSql, {
      workspaceId: 2, seedKeyword: 'cozy soup', searchGuides: [{ term: 'easy', display: 'Easy', score: 0.8 }]
    }));
    assert.equal(warns.length, 1);
    assert.ok(warns[0].includes('[REDACTED_DATABASE_URL]') && !warns[0].includes('TopSecretPass99'));
  });

  it('enforces fatal PG rethrow and redacted transient warnings on autoEnroll & cadence in finalizeHarvestPipeline', async () => {
    const makeCtx = (sql) => ({
      sql, router: { effectiveMode: 'guest', getRedactedTelemetry: () => ({}) }, settings: normalizeNewbornSettings({}),
      wsSettings: { pin_graph_rules: {} }, folderPinGraphRules: {}, wid: 2, runRowId: 404, numericFolderId: 13,
      numericClusterId: null, runType: 'discovery', snowballOnly: false, nowMs: Date.parse('2026-11-20T12:00:00Z'),
      signal: null, isShardMode: false, numericShardIndex: 0, numericShardTotal: 1, cleanSeeds: ['boho lamp'],
      resolveRootPin: false, maxAge: 30, minRepinsGate: 20, minSavesGate: 0,
      funnel: { scrolled_pins: 1, matched_repins: 1, hydrated_pins: 1, verified_winners: 1, boards_scanned: 0, pages_scrolled: 1 },
      state: { dbPreHydratedCount: 0, dismissedSkippedCount: 0, alreadyKnownSkippedCount: 0, snowballHopsExecuted: 0, runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, stopReason: null },
      surfacesExecuted: ['pin_serp_capsules'], surfaceDiagnostics: {}, discoveredTrends: [], freshBoardsDiscovered: [],
      verifiedQualified: [{ pin_id: '91000000000101', title: 'Lamp', repin_count: 50, save_count: 80, qualified: true, is_golden_pin: true, golden_score: 75, origin_creator_username: 'lampmaker', created_at_pinterest: '2026-11-18T00:00:00Z' }],
      discardedInMemoryCount: 0, autoWatchlistedCount: 0, onProgress: null, onAutoPromotePins: null
    });

    await assert.rejects(() => finalizeHarvestPipeline(makeCtx(createMockSql((q) => {
      if (/FROM public\.competitor_profiles/i.test(q)) throw makePgErr('23503', 'fk error on creator tracked pins');
      return [];
    }))), /fk error on creator tracked pins/i);

    await assert.rejects(() => finalizeHarvestPipeline(makeCtx(createMockSql((q) => {
      if (/FROM keyword_folder_items kfi/i.test(q)) throw makePgErr('42703', 'column "newborn_empty_cycles" does not exist');
      return [];
    }))), /newborn_empty_cycles/i);

    const { result, warns } = await withCapturedConsole(() => finalizeHarvestPipeline(makeCtx(createMockSql((q) => {
      if (/FROM public\.competitor_profiles/i.test(q)) throw makePgErr('57014', `enroll timeout ${SECRET_DSN}`);
      if (/FROM keyword_folder_items kfi/i.test(q)) throw makePgErr('57014', `cadence timeout ${SECRET_DSN}`);
      return [];
    }))));
    assert.equal(result.ok, true);
    assert.equal(result.stats.creator_tracked_enrolled_count, 0);
    assert.ok(warns.some((w) => w.includes('autoEnrollCreatorTrackedPinsBatch warning') && w.includes('[REDACTED_DATABASE_URL]')));
    assert.ok(warns.some((w) => w.includes('advanceNewbornCadenceAfterRun warning') && w.includes('[REDACTED_DATABASE_URL]')));
    assert.equal(warns.some((w) => w.includes('TopSecretPass99')), false);
  });

  it('enforces fatal PG rethrow and redacted transient warnings across persistClusterExpansions, harvester-surfaces, and launchpad', async () => {
    const fatalExpSql = createMockSql((q) => {
      if (/INSERT INTO keyword_expansions/i.test(q)) throw makePgErr('22P02', 'invalid input syntax for type bigint');
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
      return [];
    });
    const transientExpSql = createMockSql((q) => {
      if (/INSERT INTO keyword_expansions/i.test(q)) throw makePgErr('57014', `exp timeout ${SECRET_DSN}`);
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
      return [];
    });

    const clusterExpArgs = {
      workspaceId: 2, seedKeyword: 'cozy soup',
      trendsTabResults: [{ trend_type: 'growing', trends: [{ term: 'cozy fall soup', weekly_change: 25 }] }],
      typeaheadResults: [{ suggestions: ['cozy soup recipes'] }],
      ideaPageRes: { related_interests: [{ name: 'fall soup', id: '9001', url: '/ideas/fall-soup/9001/' }], ideas_pivots: [] },
      searchGuides: [{ term: 'easy', display: 'Easy', score: 0.8 }]
    };
    await assert.rejects(() => persistClusterExpansions(fatalExpSql, clusterExpArgs), /invalid input syntax/i);
    const { warns: cw } = await withCapturedConsole(() => persistClusterExpansions(transientExpSql, clusterExpArgs));
    assert.equal(cw.length, 4);
    assert.ok(cw.every((w) => w.includes('[REDACTED_DATABASE_URL]') && !w.includes('TopSecretPass99')));

    const surfRouter = {
      canUseAuthSession: false,
      requestJson: async (url) => String(url).includes('BaseSearchResource/get')
        ? { ok: true, data: { resource_response: { rankedGuides: [{ term: 'easy', display: 'Easy', score: 0.9 }], data: { results: [] } } } }
        : { ok: false, data: null }
    };
    const surfSettings = normalizeNewbornSettings({
      discovery: { surfaces: { fresh_boards: { enabled: false }, board_more_ideas: { enabled: false }, ideas_feeds: { enabled: false }, growing_trends: { enabled: false }, zero_query_popular: { enabled: false } } }
    });
    await assert.rejects(() => runDiscoverySurfacePaths(makeSurfacePathsCtx(fatalExpSql, surfRouter, surfSettings)), /invalid input syntax/i);
    const { warns: sw } = await withCapturedConsole(() => runDiscoverySurfacePaths(makeSurfacePathsCtx(transientExpSql, surfRouter, surfSettings)));
    assert.ok(sw.some((w) => w.includes('Failed to persist serp_capsule expansions') && w.includes('[REDACTED_DATABASE_URL]') && !w.includes('TopSecretPass99')));

    const lpOpts = {
      workspaceId: 2,
      harvestTrendsFn: async () => ({ ok: true, trends: [{ term: 'cozy soup', weekly_change: 15 }] }),
      harvestZeroQueryFn: async () => ({ ok: true, popular_terms: ['fall recipe'], ideas_for_you_terms: [] })
    };
    await assert.rejects(() => refreshNewbornLaunchpadFeed(fatalExpSql, lpOpts), /invalid input syntax/i);
    const { result: lpRes, warns: lw } = await withCapturedConsole(() => refreshNewbornLaunchpadFeed(transientExpSql, lpOpts));
    assert.equal(lpRes.ok, true);
    assert.equal(lw.length, 2);
    assert.ok(lw.every((w) => w.includes('[REDACTED_DATABASE_URL]') && !w.includes('TopSecretPass99')));

    const ideaFetch = createMockFetchRouter([
      { match: /InterestResource\/get/i, json: { resource_response: { data: { id: '922334455', key: 'cozy soup', url_name: 'cozy-soup', internal_search_count: 50000, seo_related_interests: [{ name: 'fall soup', id: '9002' }] } } } },
      { match: /trends\.pinterest\.com\/prefix_match/i, json: [] }
    ]);
    await assert.rejects(() => getNewbornIdeaPageIntelligence('cozy soup', { sql: fatalExpSql, workspaceId: 2, routerOptions: { fetchImpl: ideaFetch, dispatcher: null } }), /invalid input syntax/i);
    const { result: ideaRes, warns: iw } = await withCapturedConsole(() => getNewbornIdeaPageIntelligence('cozy soup', { sql: transientExpSql, workspaceId: 2, routerOptions: { fetchImpl: ideaFetch, dispatcher: null } }));
    assert.equal(ideaRes.found, true);
    assert.ok(iw.some((w) => w.includes('Failed to persist idea_page expansions') && w.includes('[REDACTED_DATABASE_URL]')));
  });

  it('logs redacted warning on transient markCampaignPinGraphSeedStatus error and rethrows fatal PG error in cluster-intelligence', async () => {
    const origEnv = { TARGET_PIN_ID: process.env.TARGET_PIN_ID, WORKSPACE_ID: process.env.WORKSPACE_ID, FORCE_RECRAWL: process.env.FORCE_RECRAWL, MAX_PAGES: process.env.MAX_PAGES };
    const origFetch = globalThis.fetch;
    process.env.TARGET_PIN_ID = '9333444555666777';
    process.env.WORKSPACE_ID = '2';
    process.env.FORCE_RECRAWL = 'true';
    process.env.MAX_PAGES = '1';

    const makeClusterSql = (markFailErr, { failTarget = 'staging', autoTrigger = false } = {}) => createMockSql((q) => {
      if (/FROM cluster_seeds/i.test(q)) return [{ pin_id: '9333444555666777', label: 'Seed', is_competitor: false, velocity: 0, last_crawled_at: null }];
      if (/FROM campaign_pin_graph_seeds cpgs/i.test(q)) {
        return [{
          folder_id: 19, workspace_id: 2, pin_id: '9333444555666777', source_type: 'manual', status: 'queued', last_crawled_at: null,
          folder_name: 'Autumn', folder_pin_graph_rules: { auto_trigger_enabled: autoTrigger, max_pages: 1, min_saves: 0, min_repins: 10, max_pin_age_days: 30 }, workspace_pin_graph_rules: {}
        }];
      }
      if (/UPDATE cluster_seeds/i.test(q) && /RETURNING crawl_lease_token/i.test(q)) return [{ crawl_lease_token: 'lease-uuid-1' }];
      if (failTarget === 'staging' && /INSERT INTO workspace_newborn_pins/i.test(q)) throw makePgErr('57014', 'staging transient error');
      if (failTarget === 'tracking' && /INSERT INTO campaign_tracked_pins/i.test(q)) throw makePgErr('57014', 'tracking transient error');
      if (failTarget === 'crawl' && /INSERT INTO cluster_arbitrage_metrics/i.test(q)) throw makePgErr('57014', 'crawl metrics transient error');
      if (/UPDATE campaign_pin_graph_seeds/i.test(q)) throw markFailErr;
      return [];
    });

    globalThis.fetch = createMockFetchRouter([
      {
        match: /RelatedModulesResource\/get/i,
        json: {
          resource_response: {
            data: [{
              type: 'pin', id: '9444555666777888', title: 'Related Soup',
              created_at: new Date(Date.now() - 2 * 86_400_000).toUTCString(),
              repin_count: 250, aggregated_pin_data: { aggregated_stats: { saves: 300 } }
            }],
            bookmark: '-end-'
          }
        }
      },
      { match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i, json: { status: 'success', data: [] } }
    ]);

    try {
      // Covers campaign tracking failure (autoTrigger off & on) and crawl failure markSeedLinkFailed paths
      for (const [failTarget, autoTrigger, expectReject] of [['tracking', false, true], ['tracking', true, true], ['crawl', false, false]]) {
        const sql = makeClusterSql(makePgErr('57014', `mark status timeout ${SECRET_DSN}`), { failTarget, autoTrigger });
        const { warns } = await withCapturedConsole(() => expectReject
          ? assert.rejects(() => runClusterIntelligenceLifecycle(undefined, { sqlClient: sql, lease: { stop: async () => {} } }), /DB\/staging failure/i)
          : runClusterIntelligenceLifecycle(undefined, { sqlClient: sql, lease: { stop: async () => {} } })
        );
        assert.ok(warns.some((w) => w.includes('Failed marking campaign seed failed') && w.includes('[REDACTED_DATABASE_URL]') && !w.includes('TopSecretPass99')));
      }

      await assert.rejects(
        () => runClusterIntelligenceLifecycle(undefined, { sqlClient: makeClusterSql(makePgErr('42703', 'column "status" does not exist'), { failTarget: 'tracking' }), lease: { stop: async () => {} } }),
        /column "status" does not exist/i
      );
    } finally {
      globalThis.fetch = origFetch;
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('rethrows SQLSTATE 42P01 in getNewbornOverview (nextSchedulePromise) and triggerDueNewbornRehunts (reapStaleNewbornRuns)', async () => {
    const overviewSql = createMockSql((q) => {
      if (/SELECT MIN\(newborn_next_hunt_at\)/i.test(q)) throw makePgErr('42P01', 'relation "keyword_folders" does not exist');
      return [];
    });
    await assert.rejects(() => getNewbornOverview(overviewSql, {}, { workspaceId: 1 }), { code: '42P01' });

    const rehuntSql = createMockSql((q) => {
      if (/UPDATE newborn_runs/i.test(q)) throw makePgErr('42P01', 'relation "newborn_runs" does not exist');
      return [];
    });
    await assert.rejects(() => triggerDueNewbornRehunts(rehuntSql, { workspaceId: 1 }), { code: '42P01' });
  });
});
