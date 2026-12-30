/**
 * tests/258-pr12-redteam-p2-remediation.test.mjs
 *
 * PR-12 Red-Team Remediation Behavioral Regression Suite — P2-1 through P2-15.
 * Strictly <= 490 NL, LF-only, 0 BOM, 0 fs reads, 0 public IPv4, 0 ESLint warnings.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import {
  workspaceOwnsCrawledGraphSeedSql, workspaceCrawledGraphCandidateLinksSql,
  otherWorkspaceCrawledGraphCandidateLinksSql, buildCampaignUnifiedSeedsCteSql
} from '../src/modules/workspaces/seed-ownership-sql.mjs';
import { OVERNIGHT_STATE_CACHE_KIND, writeOvernightStageHeartbeat } from '../src/modules/overnight/overnight-state-store.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { refreshNewbornLaunchpadFeed } from '../src/modules/newborn/launchpad.mjs';
import { executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { defaultLivePinterestCookieProbe } from '../src/modules/workspaces/cookie-probe.mjs';
import { reconcileCookieAimdSnapshot } from '../src/modules/workspaces/cookie-state-machine.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { executeNewbornHarvestPipeline } from '../src/modules/newborn/harvester-pipeline.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { runFolderPinPartitionMode } from '../scripts/lib/keyword-velocity-modes-bc.mjs';
import { collectPhase1BTelemetry } from '../scripts/lib/overnight-digest-queries.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { EXPECTED_WORKFLOWS } from '../scripts/lib/workflow-hygiene-rules.mjs';
import { resolveGuestPinsFourTier } from '../src/modules/pins/guest-pin-resolver.mjs';
import { fetchDueOwnedClusterSeeds } from '../scripts/lib/cluster-intel-campaign.mjs';
import {
  OID_3802_SYM, createMockSql, makeTestApp, makeWsHeaders, withMockedGlobalFetch, okJson,
  loadWorkflowText, withTempSyntheticRepo, TEST_ENCRYPTION_KEY_HEX
} from './helpers/mock-harness.mjs';

const VALID_COOKIE = '_pinterest_sess=pr12p2testcookie0123456789abcdef; csrftoken=pr12p2csrf01234567; _auth=1';
const GH_ENV = { GITHUB_TOKEN: 'ghp_pr12_p2_token_0123456789', GITHUB_REPOSITORY: 'acme/pin-arbitrage-engine' };
const SETUP_NODE_SHA = 'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444';
const CACHE_SHA = 'actions/cache@caa296126883cff596d87d8935842f9db880ef25';

const makeStudioRig = (assetKey, factoryExpr, pathname, opts = {}) => instantiateStudioWithShell({
  shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset(assetKey).code,
  factoryExpr, pathname, pageData: opts.pageData || {}, fetchImpl: opts.fetchImpl
});

const mockRes = (payload, status = 200) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
  json: async () => payload, text: async () => JSON.stringify(payload)
});

async function buildLiveWorkflowRepoMap() {
  const wfEntries = await Promise.all(EXPECTED_WORKFLOWS.map(async (name) => [`.github/workflows/${name}`, await loadWorkflowText(name)]));
  return {
    ...Object.fromEntries(wfEntries),
    '.github/actions/setup-db-bridge/action.yml': "inputs:\n  machine-id:\n    default: ''\n  db-hostname:\n    default: ''\n  shard-index:\n    default: ''\nruns:\n  using: 'node24'\n  main: 'main.mjs'\n  post: 'post.mjs'\n  post-if: 'always()'\n",
    '.github/actions/setup-db-bridge/main.mjs': 'export {};\n', '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
    '.github/actions/setup-pae-node/action.yml': `runs:\n  using: 'composite'\n  steps:\n    - uses: ${SETUP_NODE_SHA}\n    - uses: ${CACHE_SHA}\n      with:\n        path: node_modules\n        key: \${{ hashFiles('package.json', 'package-lock.json', 'scripts/patch-postgres.mjs') }}\n    - shell: bash\n      run: npm ci --omit=dev\n`,
    '.github/actions/notify-fanout/action.yml': "inputs:\n  app-public-url:\n    required: true\n  api-secret-key:\n    required: true\n  scopes:\n    required: true\nruns:\n  using: 'node24'\n  main: 'main.mjs'\n",
    '.github/actions/notify-fanout/main.mjs': 'export {};\n'
  };
}

describe('258.1 [P2-1, P2-2 UI, P2-3 + Dossier] Discovery, Campaign, Watchlist & Pin Dossier Alpine Behavioral Locks', () => {
  it('enforces P2-1/P2-2 Discovery scrollRelatedPins & Omnibar, P2-2 Campaign input preservation, P2-3 Watchlist toasts & Dossier reload', async () => {
    let nextExtractResp = mockRes({ success: true, dispatched: true, seed_count: 4, skipped_leased_count: 6 }, 202);
    const nbToasts = [], b5Events = [];
    const nbRig = makeStudioRig('newborn', 'newbornStudioApp()', '/discover', {
      fetchImpl: async (url) => (String(url) === '/api/related-pins/extract' ? nextExtractResp : mockRes({ success: true, runs: [], stats: {} }))
    });
    const nb = nbRig.appInstance;
    nb.toast = (msg, type) => nbToasts.push({ msg, type });
    nb.loadOverviewAndRuns = async () => {};
    nbRig.win.PAE.emitCampaignCountsUpdated = (detail) => b5Events.push(detail);
    nb.scopedFolderId = 15;
    nb.selectedPinIds = Array.from({ length: 10 }, (_, i) => String(800000000001 + i));

    const ok1 = await nb.scrollRelatedPins(nb.selectedPinIds);
    assert.equal(ok1, true);
    assert.equal(nb.selectedPinIds.length, 0);
    assert.equal(b5Events.length, 1);
    assert.equal(b5Events[0].folder_id, 15);
    assert.deepEqual(nbToasts[0], { msg: 'Launched Related Pins extraction for 4 seed pin(s) (6 already leased)', type: 'success' });

    // HTTP 409 -> warning toast, preserves selectedPinIds & omnibar huntInput
    nextExtractResp = mockRes({ success: false, error: 'SEED_LEASE_ACTIVE', message: 'Already leased.' }, 409);
    nb.selectedPinIds = ['800000000099'];
    nb.huntInput = 'https://www.pinterest.com/pin/800000000099/';
    await nb.onOmnibarSubmit();
    assert.equal(nbToasts[nbToasts.length - 1].type, 'warning');
    assert.deepEqual(Array.from(nb.selectedPinIds), ['800000000099']);
    assert.equal(nb.huntInput, 'https://www.pinterest.com/pin/800000000099/', 'Omnibar input must stay preserved on 409');

    // HTTP 202 -> clears omnibar huntInput
    nextExtractResp = mockRes({ success: true, dispatched: true, seed_count: 1, skipped_leased_count: 0 }, 202);
    await nb.onOmnibarSubmit();
    assert.equal(nb.huntInput, '', 'Omnibar input must clear strictly on 202');

    // 2. Campaign Studio (folders) P2-2 UI input preservation
    let campStatus = 404;
    const campRig = makeStudioRig('folders', 'window.foldersApp()', '/campaigns', {
      fetchImpl: async (url) => (String(url) === '/api/related-pins/extract'
        ? mockRes(campStatus === 202 ? { success: true, dispatched: true, seed_count: 1, skipped_leased_count: 0 } : { success: false, error: 'NOT_FOUND', message: 'Not found' }, campStatus)
        : mockRes({ success: true, seeds: [] }))
    });
    const camp = campRig.appInstance;
    camp.activeFolderId = 20; camp.showToast = () => {}; camp.loadPinGraphSeeds = async () => {}; camp._emitCampaignPinMutationCounts = () => {};
    camp.manualPinGraphSeedInput = '810000000001';
    await camp.queueManualPinGraphSeeds();
    assert.equal(camp.manualPinGraphSeedInput, '810000000001', 'Campaign manual seed input must stay preserved on error');
    campStatus = 202;
    await camp.queueManualPinGraphSeeds();
    assert.equal(camp.manualPinGraphSeedInput, '', 'Campaign manual seed input must clear on 202');

    // 3. Watchlist P2-3 partial-lease toasts
    let wlResp = mockRes({ success: true, dispatched: true, seed_count: 2, skipped_leased_count: 1 }, 202);
    const wlToasts = [];
    const wlRig = makeStudioRig('watchlist', 'window.watchlistApp()', '/watchlist', {
      fetchImpl: async (url) => (String(url) === '/api/related-pins/extract' ? wlResp : mockRes({ success: true, items: [] }))
    });
    const wl = wlRig.appInstance;
    wl.showToast = (msg, type) => wlToasts.push({ msg, type });
    wl.items = [{ id: 1, entity_type: 'pin', entity_key: '820000000001' }, { id: 2, entity_type: 'pin', entity_key: '820000000002' }, { id: 3, entity_type: 'pin', entity_key: '820000000003' }];
    wl.selectedPinIds = [1, 2, 3];
    await wl.extractSelectedWatchlistPinsRelated();
    assert.equal(wlToasts[0].msg, 'Dispatched Related Pins extraction for 2 selected pin(s) (1 already leased).');
    wlResp = mockRes({ success: true, dispatched: true, seed_count: 4, skipped_leased_count: 2 }, 202);
    await wl.extractAllWatchlistPinsRelated();
    assert.equal(wlToasts[1].msg, 'Dispatched Related Pins extraction for 4 watchlisted pin(s) (2 already leased).');
    wlResp = mockRes({ success: true, dispatched: true, seed_count: 4, skipped_leased_count: 0 }, 202);
    await wl.extractAllWatchlistPinsRelated();
    assert.equal(wlToasts[2].msg, 'Dispatched Related Pins extraction for 4 watchlisted pin(s).');

    // 4. Pin Dossier queuePinAsGraphSeed reloads dossier on 202 & keeps modal open on 409
    let dosStatus = 409, dosReloads = 0;
    const dosRig = makeStudioRig('pin-details', "window.pinDetailApp('830000000001')", '/pins/830000000001', {
      pageData: { pinId: '830000000001' },
      fetchImpl: async (url) => (String(url) === '/api/related-pins/extract'
        ? mockRes(dosStatus === 202 ? { success: true, dispatched: true, seed_count: 1 } : { success: false, message: 'Queued' }, dosStatus)
        : mockRes({ success: true }))
    });
    const dos = dosRig.appInstance;
    dos.pinId = '830000000001'; dos.v4SelectedFolderId = 20; dos.v4CampaignModalOpen = true; dos.showToast = () => {};
    dos.loadDossier = async (...args) => { if (args[0] === true && args[1] === true) dosReloads++; };
    await dos.queuePinAsGraphSeed();
    assert.deepEqual([dosReloads, dos.v4CampaignModalOpen], [0, true]);
    dosStatus = 202;
    await dos.queuePinAsGraphSeed();
    assert.deepEqual([dosReloads, dos.v4CampaignModalOpen], [1, false]);
  });
});

describe('258.2 [P2-2 Option B / Zero-IDOR, P2-13] Extract Boundaries, Seed-Ownership SQL & Overnight Guard', () => {
  it('enforces Option B 202/404, Zero-IDOR SQL guards on queued cpgs, force_overnight decoupling & watchlist_all all-stage block', async () => {
    // 1. Zero-IDOR SQL locks across seed-ownership-sql.mjs
    const sqlCap = createMockSql(() => []);
    await sqlCap`SELECT ${workspaceOwnsCrawledGraphSeedSql(sqlCap, 2, 'cgn.seed_pin_id')}`;
    await sqlCap`SELECT ${workspaceCrawledGraphCandidateLinksSql(sqlCap, 2, '900000000001')}`;
    await sqlCap`SELECT ${otherWorkspaceCrawledGraphCandidateLinksSql(sqlCap, 2, '900000000001')}`;
    await sqlCap`WITH scoped_folders AS (SELECT 20 AS id), ${buildCampaignUnifiedSeedsCteSql(sqlCap, 2)} SELECT * FROM campaign_unified_seeds`;

    for (const idx of [0, 1, 2]) {
      assert.match(sqlCap.calls[idx].sql, /status = 'crawled' OR [a-z_]+\.last_crawled_at IS NOT NULL/i);
    }
    const unifiedQ = sqlCap.calls[3].sql;
    assert.ok(unifiedQ.indexOf('_auto_seeds AS') < unifiedQ.indexOf('_manual_seeds AS'), '_auto_seeds must precede _manual_seeds');
    assert.match(unifiedQ, /LEFT JOIN _auto_seeds a ON a\.folder_id = s\.folder_id AND a\.seed_pin_id = s\.seed_pin_id/i);
    assert.match(unifiedQ, /LEFT JOIN _crawled_cs ccs ON ccs\.norm_pin_id = s\.seed_pin_id AND \(s\.status = 'crawled' OR s\.last_crawled_at IS NOT NULL\)/i);

    // 2. P2-2 Option B API + P2-13 force_overnight decoupling & watchlist_all block across active daily_pulse
    const hbRows = new Map();
    const unwrap = (v) => (v && typeof v === 'object' && v[OID_3802_SYM] ? v.value : (typeof v === 'string' ? JSON.parse(v) : v));
    const apiSql = createMockSql((q, vals = []) => {
      const norm = q.replace(/\s+/g, ' ').trim();
      if (/INSERT INTO public\.trends_cache/i.test(norm) && vals[0] === OVERNIGHT_STATE_CACHE_KIND) {
        hbRows.set(vals[2], { payload: unwrap(vals[3]), expires_at: vals[4], updated_at: vals[5] });
        return [{ payload: unwrap(vals[3]) }];
      }
      if (/SELECT payload, expires_at(?:, updated_at)? FROM public\.trends_cache/i.test(norm) && vals[0] === OVERNIGHT_STATE_CACHE_KIND) {
        const r = hbRows.get(vals[2]);
        return r ? [r] : [];
      }
      if (/FROM workspaces w/i.test(norm)) return [{ id: 1, name: 'Default', is_default: true }, { id: 2, name: 'WS2', is_default: false }];
      if (/FROM keyword_folders/i.test(norm)) return vals.some((v) => Number(v) === 20) ? [{ id: 20, workspace_id: 2, name: 'Camp 20', metadata: {} }] : [];
      if (/WITH visible_links/i.test(norm)) return [{ owned: false, anchor_ts: null }];
      if (/FROM workspace_watchlist/i.test(norm)) return [{ entity_key: '840000000001' }];
      if (/INSERT INTO cluster_seeds/i.test(norm)) return (vals.find(Array.isArray) || []).map((pin_id) => ({ pin_id }));
      return [];
    });
    await writeOvernightStageHeartbeat(apiSql, {
      stage: 'daily_pulse', workflow: 'keyword-intelligence-velocity.yml', workspaceScope: 'all', githubRunId: 'ov-p213'
    });

    const dispatched = [];
    const app = makeTestApp({ sql: apiSql, env: GH_ENV });
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        dispatched.push(JSON.parse(String(init?.body || '{}')).inputs);
        return new Response(null, { status: 204 });
      }, async () => {
        // Option B: owned folder admits external pin (202); foreign folder & standalone reject (404)
        const rOwned = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: makeWsHeaders(2), payload: { folder_id: 20, pin_ids: ['840000000099'] } });
        assert.equal(rOwned.statusCode, 202, rOwned.body);
        const rForeign = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: makeWsHeaders(2), payload: { folder_id: 999, pin_ids: ['840000000099'] } });
        assert.equal(rForeign.statusCode, 404);
        const rStandalone = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: makeWsHeaders(2), payload: { pin_ids: ['840000000099'] } });
        assert.equal(rStandalone.statusCode, 404);

        // P2-13: invalid force_overnight -> 400; watchlist_all default & force_recrawl:true -> 409; force_overnight:true -> 202 with force_recrawl:'false'
        const rBadFlag = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: makeWsHeaders(2), payload: { scope: 'watchlist_all', force_overnight: 'yes' } });
        assert.equal(rBadFlag.statusCode, 400);
        const rBlocked = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: makeWsHeaders(2), payload: { scope: 'watchlist_all' } });
        assert.deepEqual([rBlocked.statusCode, rBlocked.json().error], [409, 'OVERNIGHT_STAGE_ACTIVE']);
        const rBlockedRecrawl = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: makeWsHeaders(2), payload: { scope: 'watchlist_all', force_recrawl: true } });
        assert.deepEqual([rBlockedRecrawl.statusCode, rBlockedRecrawl.json().error], [409, 'OVERNIGHT_STAGE_ACTIVE']);
        const rAllowed = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: makeWsHeaders(2), payload: { scope: 'watchlist_all', force_overnight: true } });
        assert.equal(rAllowed.statusCode, 202, rAllowed.body);
        assert.equal(dispatched[dispatched.length - 1].force_recrawl, 'false');
      });
    } finally {
      await app.close();
    }
  });
});

describe('258.3 [P2-4, P2-6, P2-8, P2-14] Auth Lanes, Probe Wire-RTT, Multi-Shard AIMD & Newborn Router Cap', () => {
  it('attributes launchpad (newborn_hunt) & SERP (folder_intake), fixes probe wire-RTT, reconciles AIMD & enforces Newborn budget concurrency', async () => {
    const encEnv = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
    const encCookie = encryptSecret(VALID_COOKIE, { aad: buildWorkspaceCookieAad(3), env: encEnv });
    const poolRow = { id: 31, label: 'c1', cookie_enc: encCookie, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0, auth_cooldown_until: null, updated_at: new Date().toISOString() };

    // P2-4a: refreshNewbornLaunchpadFeed sets authLane: 'newborn_hunt'
    let capturedLpLane = null;
    const lpSql = createMockSql((q) => {
      if (/FROM workspace_cookie_pool/i.test(q)) return [poolRow];
      if (/FROM workspace_settings/i.test(q)) return [{ guest_only_discovery: false }];
      return [];
    });
    await refreshNewbornLaunchpadFeed(lpSql, {
      workspaceId: 3, env: encEnv,
      harvestTrendsFn: async () => ({ keywords: [], trends: [] }),
      harvestZeroQueryFn: async (router) => { capturedLpLane = router.poolSession?.authLane || null; return { keywords: [], pins: [] }; }
    });
    assert.equal(capturedLpLane, 'newborn_hunt');

    // P2-4b: executeDualSerpPasses({ folderId: 9 }) attributes 'folder_intake'
    const serpSql = createMockSql((q) => {
      if (/FROM workspace_cookie_pool/i.test(q)) return [poolRow];
      return [];
    });
    await withMockedGlobalFetch(
      async () => okJson({ resource_response: { data: { results: [] }, bookmark: '-end-' } }),
      () => executeDualSerpPasses(serpSql, {
        workspaceId: 3, keywordId: 44, keywordText: 'linen dress', query: 'linen dress',
        rawCookie: VALID_COOKIE, targetCount: 10, maxPages: 1, skipGuestPass: true,
        folderId: 9, env: encEnv
      })
    );
    const laneUpsert = serpSql.calls.find((c) => /INSERT INTO trends_cache/i.test(c.sql) && c.values.includes('auth_lane_daily'));
    assert.ok(laneUpsert, 'executeDualSerpPasses must flush auth_lane_daily telemetry');
    assert.ok(laneUpsert.values.includes('folder_intake'), `Expected folder_intake lane, got ${JSON.stringify(laneUpsert.values)}`);

    // P2-6: Cookie Probe omits outer latencyMs on onAuthSuccess & guards requestSentTracked
    const probeSuccessPayloads = [];
    await defaultLivePinterestCookieProbe(VALID_COOKIE, {
      fetchImpl: async () => okJson({ resource_response: { data: { username: 'tester' } } }),
      authHooks: { onAuthRequestSent: async () => {}, onAuthSuccess: async (info) => { probeSuccessPayloads.push(info); } }
    });
    assert.deepEqual([probeSuccessPayloads[0].skipTelemetry, 'latencyMs' in probeSuccessPayloads[0]], [true, false]);

    await defaultLivePinterestCookieProbe(VALID_COOKIE, {
      fetchImpl: async () => okJson({ resource_response: { data: { username: 'tester' } } }),
      authHooks: { onAuthSuccess: async (info) => { probeSuccessPayloads.push(info); } }
    });
    assert.deepEqual([probeSuccessPayloads[1].skipTelemetry, 'latencyMs' in probeSuccessPayloads[1]], [false, false]);

    // P2-8: Multi-shard AIMD reconciliation preserves healthy window on step-up, decays strikes cleanly, wipes on regression
    const st = { aimdTargetRps: 0.7, safeRps: 0.7, aimdGeneration: 2, aimdSyncedFromDb: true, backoffStrikeCount: 0, consecutiveHealthyCount: 12, recentLatenciesMs: [200, 210, 220] };
    reconcileCookieAimdSnapshot(st, { aimd_target_rps: 0.85, aimd_generation: 3, backoff_strike_count: 0 });
    assert.deepEqual([st.aimdTargetRps, st.consecutiveHealthyCount, st.recentLatenciesMs.length], [0.85, 12, 3]);

    st.backoffStrikeCount = 2;
    reconcileCookieAimdSnapshot(st, { aimd_target_rps: 0.85, aimd_generation: 4, backoff_strike_count: 1 });
    assert.deepEqual([st.backoffStrikeCount, st.consecutiveHealthyCount, st.recentLatenciesMs.length], [1, 0, 3]);

    st.consecutiveHealthyCount = 10;
    reconcileCookieAimdSnapshot(st, { aimd_target_rps: 0.5, aimd_generation: 5, backoff_strike_count: 1 });
    assert.deepEqual([st.aimdTargetRps, st.consecutiveHealthyCount, st.recentLatenciesMs.length], [0.5, 0, 0]);

    // P2-14: env=0 cap stays 0 with shardTotal=20; 5 concurrent requests respect maxAuthRequests=2; wire-429 counts 1:1; pipeline propagates env
    const zeroRouter = new NewbornCookieRouter({ workspaceId: 1, rawCookie: VALID_COOKIE, shardTotal: 20, env: { NEWBORN_MAX_AUTH_REQUESTS: '0' } });
    assert.equal(zeroRouter.maxAuthRequests, 0);

    let wireAuth = 0;
    let wireGuest = 0;
    const concRouter = new NewbornCookieRouter({
      workspaceId: 1, rawCookie: VALID_COOKIE, maxAuthRequests: 2,
      fetchImpl: async (_u, init = {}) => {
        await new Promise((r) => setTimeout(r, 10));
        if (init.headers?.Cookie || init.headers?.cookie) wireAuth++;
        else wireGuest++;
        return okJson({ resource_response: { data: [] } });
      }
    });
    const baseSearchUrl = 'https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=%2Fsearch%2Fpins%2F%3Fq%3Dtest&data=%7B%7D';
    await Promise.all(Array.from({ length: 5 }, () => concRouter.requestJson(baseSearchUrl, { endpointKey: 'search_pins', zone: 'AUTH_SESSION' })));
    assert.deepEqual([wireAuth, wireGuest, concRouter.telemetry.authZoneRequests, concRouter._inflightAuthRequests], [2, 3, 2, 0]);

    const r429 = new NewbornCookieRouter({
      workspaceId: 1, rawCookie: VALID_COOKIE, maxAuthRequests: 5,
      fetchImpl: async (_u, init = {}) => ((init.headers?.Cookie || init.headers?.cookie) ? new Response('429', { status: 429 }) : okJson({ resource_response: { data: [] } }))
    });
    await r429.requestJson(baseSearchUrl, { endpointKey: 'search_pins', zone: 'AUTH_SESSION', allowSleepWhenAllCooling: false });
    assert.deepEqual([r429.telemetry.authZoneRequests, r429.telemetry.zeroCookieZoneRequests], [1, 1]);

    // executeNewbornHarvestPipeline propagates env=0 to NewbornCookieRouter (0 wire auth cookies sent)
    let pipeAuthCookies = 0;
    const pipeSql = createMockSql((q) => (/FROM workspace_settings/i.test(q) ? [{ guest_only_discovery: false }] : []));
    await executeNewbornHarvestPipeline(pipeSql, {
      workspaceId: 1, seedQueries: ['velvet chair'], enabledSurfaces: ['search'],
      env: { NEWBORN_MAX_AUTH_REQUESTS: '0' },
      routerOptions: {
        rawCookie: VALID_COOKIE,
        fetchImpl: async (_u, init = {}) => {
          if (init.headers?.Cookie || init.headers?.cookie) pipeAuthCookies++;
          return okJson({ resource_response: { data: { results: [] }, bookmark: '-end-' } });
        }
      }
    });
    assert.equal(pipeAuthCookies, 0, 'harvester-pipeline must propagate env NEWBORN_MAX_AUTH_REQUESTS=0');
  });
});

describe('258.4 [P2-5, P2-7, P2-9, P2-10, P2-11, P2-12, P2-15] Consolidate, Mode-C Wall-Clock, Telemetry, G4, Pidgets & FCI', () => {
  it('enforces P2-5 manifest fallback, P2-7 Mode-C wall-clock, P2-9 telemetry, P2-10 G4 job concurrency, P2-11/12 Pidgets cap/URLs & P2-15 fci filter', async () => {
    // P2-5: consolidate passes phase1aSoftWallClockHit: undefined when initial manifest read returns null -> retried read finds true
    let manifestReads = 0;
    const consSql = createMockSql((q, vals = []) => {
      const norm = q.replace(/\s+/g, ' ').trim();
      if (/SELECT payload FROM trends_cache/i.test(norm) && vals[0] === 'daily_pulse_manifest') {
        manifestReads++;
        if (manifestReads === 1) return [];
        return [{ payload: { mode: 'keyword_sweep', target_utc_date: '2026-04-20', phase1a_soft_wall_clock_hit: true } }];
      }
      if (/AS phase1a_due_count/i.test(norm)) return [{ phase1a_due_count: 50 }];
      return [];
    });
    const consOut = await runKeywordFleetConsolidate({
      sql: consSql,
      env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', MANIFEST_KEY: 'dp:p25', STAGE1A_RESULT: 'success', IN_DAG_RESUME: 'true' }
    });
    assert.equal(consOut.phase1a_resume?.needs_phase1a_resume, true);
    assert.equal(consOut.phase1a_resume?.remaining_phase1a_due, 50);

    // P2-7: Mode-C 50m soft wall-clock aborts cleanly, skips expansion & non-zero exit, and stamps manifest
    const stamped = [];
    const modeCSql = createMockSql((q, vals) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Camp', serp_crawl_enabled: true, velocity_tracking_enabled: false }];
      if (/INSERT INTO trends_cache/i.test(q)) { stamped.push(vals); return []; }
      return [];
    });
    const prevExit = process.exitCode;
    process.exitCode = 0;
    try {
      await runFolderPinPartitionMode({
        sql: modeCSql,
        cfg: {
          fleetPhase: 'phase1a', folderIdInput: 10, workspaceIdInput: 1, enableSerpHarvest: true, runExpansion: true,
          workerIndex: 0, workerTotal: 1, manifestKey: 'dp:modec:p27', serpKeywordIdsInput: [1, 2],
          expansionKeywordIdsInput: [1], phase1aSoftWallClockMs: 25
        },
        runPhase1ASerpBatchFn: async (_db, _ids, opts) => {
          await new Promise((r) => setTimeout(r, 60));
          assert.equal(opts.signal.aborted, true, 'Mode-C soft wall-clock must abort Phase 1A signal');
          return { serpSuccessCount: 1, serpErrorCount: 1, allFailed: false };
        }
      });
      assert.equal(process.exitCode, 0);
      assert.ok(stamped.length >= 1, 'Mode-C soft wall-clock must stamp phase1a_soft_wall_clock_hit');
    } finally {
      process.exitCode = prevExit;
    }

    // P2-9: collectPhase1BTelemetry preserves prior pass remaining_due on pre-output crash
    const tel = await collectPhase1BTelemetry(null, {
      utcDate: '2026-04-20', workspaceId: null, warnings: [],
      env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '4000', STAGE1A_P2_RESULT: 'failure', STAGE1A_P2_REMAINING_DUE: '' }
    });
    assert.equal(tel.remaining_due, 4000);

    // P2-10: Gate G4 rejects job-level queue:max + cancel-in-progress:true (block & flow)
    const baseline = await buildLiveWorkflowRepoMap();
    const origOv = baseline['.github/workflows/overnight-orchestrator.yml'];
    const jobBlockBad = {
      ...baseline,
      '.github/workflows/overnight-orchestrator.yml': origOv.replace(/^(  preflight-guard:\n)/m, '$1    concurrency:\n      group: test-job\n      queue: max\n      cancel-in-progress: true\n')
    };
    assert.notEqual(jobBlockBad['.github/workflows/overnight-orchestrator.yml'], origOv);
    await withTempSyntheticRepo('pae-p210-blk-', jobBlockBad, async (dir) => {
      assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(dir), /forbidden concurrency combination queue: max/i);
    });
    const jobFlowBad = {
      ...baseline,
      '.github/workflows/overnight-orchestrator.yml': origOv.replace(/^(  preflight-guard:\n)/m, '$1    concurrency: { group: test-job, queue: max }\n')
    };
    await withTempSyntheticRepo('pae-p210-flw-', jobFlowBad, async (dir) => {
      assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(dir), /forbidden concurrency combination queue: max/i);
    });

    // P2-11 & P2-12: Combined Tier 3a+3b <= 200 cap, tier3aHit429 early break & // / ?query board URL normalization
    const seenBoardUrls = [];
    const sig1 = '11111111111111111111111111111111';
    const sig2 = '22222222222222222222222222222222';
    const urlRes = await resolveGuestPinsFourTier([
      { id: 'e1_proto_rel', pinner: { username: 'u_proto' }, board: { url: '//www.pinterest.com/realowner/real-board/?x=1' }, images: { '736x': { url: `https://i.pinimg.com/736x/11/11/11/${sig1}.jpg` } } },
      { id: 'e1_rel_query', pinner: { username: 'u_query' }, board: { url: '/realowner/query-board?invite_code=xyz#top' }, images: { '736x': { url: `https://i.pinimg.com/736x/22/22/22/${sig2}.jpg` } } }
    ], {
      maxAgeDays: 0, allowPidgetsWithoutRouter: true,
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.includes('/v3/pidgets/boards/')) seenBoardUrls.push(s);
        return okJson({ data: { pins: [] } });
      }
    });
    assert.equal(urlRes.unresolvedPins.length, 2);
    assert.ok(seenBoardUrls.some((u) => u.includes('/v3/pidgets/boards/realowner/real-board/pins/')));
    assert.ok(seenBoardUrls.some((u) => u.includes('/v3/pidgets/boards/realowner/query-board/pins/')));

    let c3a = 0;
    let c3b = 0;
    const capEntries = Array.from({ length: 120 }, (_, i) => ({
      id: `e1_cap_${i}`, pinner: { username: `creator_${i}` }, board: { url: `/owner_${i}/board_${i}/` },
      images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${String(i).padStart(32, 'a')}.jpg` } }
    }));
    await resolveGuestPinsFourTier(capEntries, {
      maxAgeDays: 0, maxPidgetsCreators: 200, allowPidgetsWithoutRouter: true,
      fetchImpl: async (u) => {
        if (String(u).includes('/v3/pidgets/users/')) c3a++;
        if (String(u).includes('/v3/pidgets/boards/')) c3b++;
        return okJson({ data: { pins: [] } });
      }
    });
    assert.deepEqual([c3a, c3b, c3a + c3b], [120, 80, 200], 'Combined Tier 3a + 3b must stay strictly <= 200');

    let c3a429 = 0;
    let c3bAfter429 = 0;
    await resolveGuestPinsFourTier(capEntries.slice(0, 10), {
      maxAgeDays: 0, maxPidgetsCreators: 200, allowPidgetsWithoutRouter: true,
      fetchImpl: async (u) => {
        if (String(u).includes('/v3/pidgets/boards/')) c3bAfter429++;
        else c3a429++;
        return new Response('429', { status: 429 });
      }
    });
    assert.ok(c3a429 >= 1 && c3a429 <= 2, `tier3aHit429 must halt remaining 8 queued creators (got ${c3a429})`);
    assert.equal(c3bAfter429, 0, 'tier3aHit429 must skip all Tier 3b board calls');

    // P2-15: fetchDueOwnedClusterSeeds enforces activeCampaignFolderFilterSql on all 3 campaign branches (cpgs, ctp, fci)
    const fciSql = createMockSql(() => []);
    await fetchDueOwnedClusterSeeds(fciSql, { limit: 10 });
    const dueQ = fciSql.calls[0].sql;
    assert.match(dueQ, /JOIN keyword_folders kf_fci ON kf_fci\.id = fci\.folder_id AND kf_fci\.workspace_id = fci\.workspace_id/i);
    assert.match(dueQ, /COALESCE\(kf_fci\.serp_crawl_enabled, TRUE\) = TRUE OR COALESCE\(kf_fci\.newborn_crawl_enabled, TRUE\) = TRUE OR COALESCE\(kf_fci\.velocity_tracking_enabled, TRUE\) = TRUE/i);
  });
});
