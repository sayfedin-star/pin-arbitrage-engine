/**
 * tests/41-phase16-isolation-hydration-and-ssot.test.mjs
 * Phase 1.6 Closure Behavioral Suite: P0-1/P0-2 isolation, P1-1 unhydrated metrics,
 * P1-2 partial-index parity, P1-3 Fleet SSOT, P1-4 standalone rules, P2-2/P2-3/P2-4 closure.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { formatPin } from '../src/core/pinterest/pin-formatter.mjs';
import {
  normalizeSurfaceCandidatePin,
  resolveGuestE1CandidatesZeroCookie
} from '../src/modules/newborn/surface-normalizers.mjs';
import { enrichAndScoreCandidates } from '../src/modules/newborn/harvester-hydration.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { getNewbornCookieStatus } from '../src/modules/newborn/settings.mjs';
import { validateNewbornPreflightSurfaces } from '../src/modules/newborn/preflight-surfaces.mjs';
import { planNewbornFleetShards, foldWorkspaceTargetsIntoFleetOverrides } from '../src/modules/newborn/fleet-work-units.mjs';
import { createFleetBackedNewbornRun } from '../src/modules/newborn/run-queue-fleet.mjs';
import { fetchLiveRelatedPinsPageOnePreview } from '../src/modules/related-pins/live-preview.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { resolveGuestCandidatesWithMultiSignal } from '../src/modules/keywords/serp-guest-resolver.mjs';
import { fetchPinterestTrendsPopularPins } from '../src/modules/keywords/trends-popular-pins.mjs';
import { computeWorkspaceZoneRoutingMode, normalizePinGraphRules } from '../src/modules/workspaces/settings-helpers.mjs';
import { sanitizeFolderPinGraphRules } from '../src/modules/keywords/folders-crud-helpers.mjs';
import { mergeCampaignPinGraphRules } from '../src/modules/related-pins/rule-evaluator.mjs';
import { upsertCandidateGraphEdges } from '../src/modules/related-pins/graph-writer.mjs';
import { deduplicateAndSortCandidateEdges } from '../src/modules/related-pins/graph-writer-normalize.mjs';
import { parsePinCandidate } from '../scripts/lib/cluster-intel-parser.mjs';
import { enrichCandidatesWithPinMetrics } from '../scripts/lib/cluster-intel-enrichment.mjs';
import { evaluateStandaloneSeedDedup, finalizeCrawledSeedStaging } from '../scripts/lib/cluster-intel-staging.mjs';
import { resolveSerpCookieForKeyword } from '../scripts/lib/keyword-velocity-db.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { runPhase16VerifierEdgeCaseTests } from './helpers/t41-phase16-verifier-regressions.mjs';

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const RAW_VAULT_COOKIE = '_pinterest_sess=phase16ValidSess; _auth=1';
const ENC_WS1_COOKIE = encryptSecret(RAW_VAULT_COOKIE, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY } });
const okJson = (p) => new Response(JSON.stringify(p), { status: 200, headers: { 'content-type': 'application/json' } });

const unwrapJsonbVal = (v) => {
  const raw = (v && typeof v === 'object' && v.value !== undefined) ? v.value : v;
  if (typeof raw === 'string' && (raw.startsWith('[') || raw.startsWith('{'))) {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return (raw && typeof raw === 'object') ? raw : null;
};

const makeGridPin = (id, title = 'Grid Pin', overrides = {}) => ({
  type: 'pin', id, title, repin_count: 0, created_at: 'Mon, 23 Nov 2026 10:00:00 +0000',
  aggregated_pin_data: { aggregated_stats: { saves: 6400 } },
  images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${id}.jpg` } },
  domain: 'shop.example.com', link: `https://shop.example.com/item/${id}`,
  pinner: { username: 'creator1', full_name: 'Creator One' }, ...overrides
});

describe('41. Phase 1.6 Closure — Capability Isolation, Unhydrated Metric Truth, Partial-Index Parity & SSOT', () => {
  it('P0-1 & P0-2: guest_only_discovery=true isolates to Discovery Studio while preserving Vault auth in Related, Lens & SERP and keeping Trends Zero-Cookie', async () => {
    const guestWsRow = {
      workspace_id: 1, guest_only_discovery: true, pinterest_cookie_enc: ENC_WS1_COOKIE, cookie_health: 'valid',
      pin_graph_rules: { engine_mode: 'seo_pure', min_repins: 1500, max_pin_age_days: 365, seed_dedup_days: 14 }
    };
    const preflight = await validateNewbornPreflightSurfaces(createMockSql(() => [guestWsRow]), {
      workspaceId: 1, env: { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY },
      wsSettings: { ...guestWsRow, updated_at: new Date().toISOString(), extraction_targets: { home_feed: { enabled: true }, search: { enabled: true } } },
      resolvedCookie: { rawCookie: RAW_VAULT_COOKIE, source: 'workspace:1' },
      settingsOverrides: { discovery: { surfaces: { home_feed: { enabled: true }, pin_serp_capsules: { enabled: true } } } }
    });
    assert.deepEqual([preflight.guest_only_discovery, preflight.has_cookie, preflight.stripped_surfaces.includes('home_feed')], [true, false, true]);
    assert.equal(computeWorkspaceZoneRoutingMode({ hasCookie: true, cookieHealth: 'valid', guestOnlyDiscovery: true }), 'pure_guest_discovery_override');

    const poolWs1Row = {
      id: 1, workspace_id: 1, label: 'Primary', cookie_enc: ENC_WS1_COOKIE, is_enabled: true, cookie_health: 'valid',
      auth_cooldown_until: null, auth_daily_date: new Date().toISOString().slice(0, 10), auth_daily_requests: 0
    };
    const routeSql = createMockSql((q) => {
      if (q.includes('FROM workspace_cookie_pool')) return [poolWs1Row];
      return q.includes('FROM workspaces') ? [{ id: 1, name: 'Default', slug: 'default', is_default: true }]
        : q.includes('WITH visible_links') ? [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }]
          : q.includes('FROM workspace_settings') ? [guestWsRow]
            : q.includes('FROM tracked_keywords') ? [{ id: 1, keyword: 'cozy lamp', slug: 'cozy-lamp', target_pin_count: 25 }]
              : q.includes('INSERT INTO workspace_keywords') ? [{ id: 1 }]
                : q.includes('FROM universal_master_pins') ? [{ pin_id: '100000000001', title: 'Seed', domain: 'shop.example.com', image_url: 'https://i.pinimg.com/736x/s.jpg' }] : [];
    });
    const app = await createPooledTestApp({ sql: routeSql, env: { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY } });
    const capturedRouteCalls = [];
    try {
      await withMockedGlobalFetch(async (url, opts) => {
        capturedRouteCalls.push({ url: String(url), cookie: opts?.headers?.Cookie || opts?.headers?.cookie || '' });
        return okJson({ resource_response: { data: [makeGridPin('500000000022')] } });
      }, async () => {
        const relRes = await app.inject({ method: 'GET', url: '/api/pins/100000000001/related-pins?preview=true', headers: { 'x-api-key': TEST_API_KEY } });
        assert.equal(relRes.statusCode, 200, relRes.body);
        const retiredLensRes = await app.inject({ method: 'GET', url: '/api/keywords/visual-search?pin_id=100000000001&refresh=true', headers: { 'x-api-key': TEST_API_KEY } });
        assert.equal(retiredLensRes.statusCode, 404);
      });
    } finally {
      await app.close();
    }
    assert.ok(capturedRouteCalls.some((c) => c.url.includes('RelatedPinFeedResource') && c.cookie.includes('_pinterest_sess=')));

    const prevKey = process.env.COOKIE_ENCRYPTION_KEY;
    process.env.COOKIE_ENCRYPTION_KEY = TEST_ENC_KEY;
    try {
      const serpCookieRes = await resolveSerpCookieForKeyword(routeSql, 1, { explicitWorkspaceId: 1 });
      assert.ok(String(serpCookieRes?.cookie || '').includes('_pinterest_sess='));
    } finally {
      if (prevKey === undefined) delete process.env.COOKIE_ENCRYPTION_KEY;
      else process.env.COOKIE_ENCRYPTION_KEY = prevKey;
    }

    const serpCalls = [];
    await withMockedGlobalFetch(async (url, opts) => {
      serpCalls.push({ url: String(url), cookie: opts?.headers?.Cookie || opts?.headers?.cookie || '' });
      return okJson({ resource_response: { data: { results: [makeGridPin('500000000033')] }, bookmark: '-end-' } });
    }, async () => {
      await crawlKeywordSERP(routeSql, 1, { workspaceId: 1, maxPages: 1, env: { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY }, skipDualGuestPass: true });
    });
    assert.ok(serpCalls.some((c) => c.url.includes('BaseSearchResource') && c.cookie.includes('_pinterest_sess=')));

    const trendCalls = [];
    const trendPop = await fetchPinterestTrendsPopularPins(routeSql, 'cozy lamp', 'US', true, {
      workspaceId: 1,
      skipCacheWrite: true,
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY },
      fetchImpl: async (url, opts) => {
        trendCalls.push({ url: String(url), zone: opts?.zone, cookie: opts?.cookie || opts?.headers?.Cookie || opts?.headers?.cookie || '' });
        return okJson({ 'cozy lamp': ['https://i.pinimg.com/236x/aa/bb/cc/lamp.jpg'] });
      }
    });
    assert.equal(trendPop.success, true);
    assert.ok(trendCalls.some((c) => c.url.includes('trends.pinterest.com/term_images/') && c.zone === 'ZERO_COOKIE'));
    assert.equal(trendCalls.some((c) => c.url.includes('BaseSearchResource') || c.cookie.includes('_pinterest_sess=')), false);
  });

  it('P1-1: preserves unhydrated grid repin_count=0 as NULL until hydrated, prevents premature gating/UMP pollution & preserves quick-mode timestamps', async () => {
    const rawGrid = makeGridPin('700000000001', 'High Save Grid Pin', { repin_count: 0 });
    const fmtGrid = formatPin({ ...rawGrid, _source: 'RelatedPinFeedResource' });
    assert.equal(fmtGrid.repin_count, null);
    assert.equal(fmtGrid.has_explicit_repins, false);
    assert.equal(fmtGrid.save_count, 6400);

    const fmtPinResourceZero = formatPin({ ...rawGrid, _source: 'PinResource', is_hydrated: true });
    assert.equal(fmtPinResourceZero.repin_count, null);
    assert.equal(fmtPinResourceZero.has_explicit_repins, false);

    const fmtPidgetsZero = formatPin({ ...rawGrid, _repin_source: 'pidgets', is_hydrated: true });
    assert.equal(fmtPidgetsZero.repin_count, 0);
    assert.equal(fmtPidgetsZero.has_explicit_repins, true);

    const parsedCand = parsePinCandidate(rawGrid);
    assert.equal(parsedCand.repins, null);
    assert.equal(parsedCand.has_explicit_repins, false);
    assert.deepEqual(['individual_prod_score' in parsedCand, 'recgpt_transition_score' in parsedCand, 'sequence_role' in parsedCand], [false, false, false]);
    const recgptCand = parsePinCandidate(makeGridPin('700000000008', 'Autumn Living Room Decor Ideas', {
      created_at: 'Mon, 01 Jan 2024 10:00:00 +0000',
      aggregated_pin_data: { aggregated_stats: { saves: 500 } }
    }), '100000000001');
    assert.equal(recgptCand.provenance_engine, 'P2P_RECGPT');

    const normGrid = normalizeSurfaceCandidatePin(rawGrid, { surface: 'pin_serp_capsules' });
    assert.equal(normGrid.repin_count, null);
    assert.equal(normGrid.has_explicit_repins, false);

    const candidateMap = new Map([
      ['700000000001', { pin_id: '700000000001', repin_count: 0, save_count: 6400, is_hydrated: false, has_pidgets_repins: false, discovered_surfaces: ['pin_serp_capsules'] }],
      ['700000000002', { pin_id: '700000000002', repin_count: 0, save_count: 6400, is_hydrated: false, has_pidgets_repins: true, discovered_surfaces: ['pin_serp_capsules'] }]
    ]);
    const hydratedIds = [];
    await enrichAndScoreCandidates(['700000000001', '700000000002'], {
      sql: createMockSql(() => []), wid: 1,
      settings: { qualification: { min_repin_count: 1500, min_save_count: 0, min_age_days: 0, max_age_days: 30 }, discovery: { hydration: { enable_pidgets_pretriage: false } } },
      router: {
        async requestJson(url) {
          const m = String(url).match(/"id":"(\d+)"/) || String(url).match(/%22id%22%3A%22(\d+)%22/);
          const pid = m ? m[1] : '700000000001';
          hydratedIds.push(pid);
          return { ok: true, status: 200, data: { resource_response: { data: { id: pid, title: 'Hydrated Winner', repin_count: 4200, created_at: 'Mon, 01 Dec 2026 10:00:00 +0000', aggregated_pin_data: { aggregated_stats: { saves: 6400 } }, images: { '736x': { url: 'https://i.pinimg.com/736x/a/b/c/700000000001.jpg' } } } } } };
        }
      },
      nowMs: Date.parse('2026-12-08T00:00:00Z'), resolveRootPin: false, isShardMode: false,
      candidateMap, matchedRepinPinIds: new Set(), attemptedHydrationPinIds: new Set(), rootPinCache: new Map(),
      funnel: { matched_repins: 0, board_repins_unwrapped: 0, hydrated: 0 },
      ingestCandidate: (p) => { candidateMap.set(p.pin_id, { ...(candidateMap.get(p.pin_id) || {}), ...p }); },
      reportProgress: async () => {}, state: { cancelledTriggered: false, hydrationRateLimitedGlobal: false, salvageTriggered: false }
    });
    assert.deepEqual(hydratedIds, ['700000000001']);
    assert.equal(candidateMap.get('700000000001').repin_count, 4200);

    assert.ok(parsedCand.pin_created_at);
    assert.equal(typeof parsedCand.age_days, 'number');
    const edges = [{
      seed_pin_id: '100000000001',
      candidate_pin_id: parsedCand.candidate_pin_id,
      saves: parsedCand.saves,
      repins: parsedCand.repins,
      pin_created_at: parsedCand.pin_created_at,
      age_days: parsedCand.age_days,
      provenance_engine: 'P2P_SEO_PURE'
    }];

    const mergedDup = deduplicateAndSortCandidateEdges([
      { seed_pin_id: '100000000001', candidate_pin_id: '700000000001', saves: 9000, pin_created_at: null, age_days: null },
      { seed_pin_id: '100000000001', candidate_pin_id: '700000000001', saves: 1000, pin_created_at: '2026-11-23T10:00:00.000Z', age_days: 15 }
    ]);
    assert.equal(mergedDup[0].pin_created_at, '2026-11-23T10:00:00.000Z');
    assert.equal(mergedDup[0].age_days, 15);

    const graphQueries = [];
    await upsertCandidateGraphEdges(createMockSql((q) => { graphQueries.push(q); return []; }), edges, { mode: 'quick' });
    await upsertCandidateGraphEdges(createMockSql((q) => { graphQueries.push(q); return []; }), edges, { mode: 'deep' });
    assert.ok(graphQueries.some((q) => q.includes('pin_created_at') && q.includes('age_days') && q.includes('provenance_engine')));
    assert.equal(graphQueries.some((q) => /individual_prod_score|recgpt_transition_score|sequence_role/i.test(q)), false);

    const catalogPayloads = [];
    await finalizeCrawledSeedStaging(createMockSql((q, vals) => {
      if (q.includes('INSERT INTO universal_master_pins') && q.includes('jsonb_to_recordset')) catalogPayloads.push(vals);
      return [];
    }), {
      seed: { pin_id: '100000000001', workspace_id: 1, label: 'Unhydrated Grid Seed' },
      crawlRes: {
        totalCandidates: 1,
        workspacePinGraphRules: { min_repins: 0, min_saves: 100, max_pin_age_days: 365 },
        candidates: [{ candidate_pin_id: '700000000099', title: 'Unhydrated Grid Card', saves: 5000, repins: 0, has_explicit_repins: false, is_hydrated: false, pin_created_at: '2026-12-01T00:00:00.000Z' }]
      },
      activeLinks: []
    });
    const umpRows = catalogPayloads[0].map(unwrapJsonbVal).find((v) => Array.isArray(v));
    assert.equal(umpRows[0].repin_count, null);
    assert.equal(umpRows[0].save_count, 5000);

    const enrichQueries = [];
    let fallbackCalled = false;
    const enrichStats = await enrichCandidatesWithPinMetrics('100000000001', {}, null, {
      sql: createMockSql((q) => {
        enrichQueries.push(q);
        return q.includes('FROM candidate_graph_nodes') ? [{ candidate_pin_id: '700000000055', saves: 5000, repins: null, pin_created_at: null }] : [];
      }),
      maxFallbackCalls: 0,
      fetchPinsBatchFromPidgets: async () => new Map([['700000000055', { repins: 2345, saves: 5100 }]]),
      fetchPinDetails: async () => { fallbackCalled = true; return null; }
    });
    assert.ok(enrichQueries.some((q) => q.includes('FROM candidate_graph_nodes') && !q.includes('UNION')));
    assert.equal(enrichStats.pidgetsHits, 1);
    assert.equal(enrichStats.fallbackCalls, 0);
    assert.equal(fallbackCalled, false);
  });

  it('P1-2: emits matching partial-index predicates (IS NOT NULL AND <> \'\') across both Tier-2 image_signature resolvers (0 in Trends)', async () => {
    const sig = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
    const capturedSql = [];
    const sql = createMockSql((q) => {
      capturedSql.push(q);
      if (q.includes('JOIN universal_master_pins')) {
        return [{ pin_id: '800000000001', image_signature: sig, clean_domain: 'shop.example.com', creator_username: 'c1', destination_url: 'https://shop.example.com/a', save_count: 100 }];
      }
      return [];
    });

    await resolveGuestE1CandidatesZeroCookie([{
      rawPin: { id: 'e1_opaque_token_1', created_at: 'Mon, 01 Dec 2026 00:00:00 +0000', images: { '736x': { url: `https://i.pinimg.com/736x/a1/b2/c3/${sig}.jpg` } } }
    }], { sql, nowMs: Date.parse('2026-12-08T00:00:00Z') });

    await resolveGuestCandidatesWithMultiSignal(sql, {
      workspaceId: 1,
      keywordId: 1,
      guestCandidates: [{ guest_rank_position: 1, is_e1_token: true, numeric_pin_id: null, image_signature: sig, clean_domain: 'shop.example.com', raw_item: { id: 'e1_opaque_token_2', images: { '736x': { url: `https://i.pinimg.com/736x/a1/b2/c3/${sig}.jpg` } } } }],
      authSignatureDict: new Map()
    });

    await fetchPinterestTrendsPopularPins(sql, 'cozy lamp', 'US', true, {
      workspaceId: 1,
      skipCacheWrite: true,
      fetchImpl: async () => okJson({ 'cozy lamp': [`https://i.pinimg.com/236x/a1/b2/c3/${sig}.jpg`] })
    });

    const sigQueries = capturedSql.filter((q) => q.includes('ump.image_signature = g.image_signature'));
    assert.equal(sigQueries.length, 2, `Expected 2 Tier-2 image_signature JOIN queries (0 from Trends); got ${sigQueries.length}`);
    for (const q of sigQueries) {
      assert.ok(q.includes('ump.image_signature IS NOT NULL'));
      assert.ok(q.includes("ump.image_signature <> ''"));
    }
  });

  it('P1-3: Multi-dimensional Fleet sharding honors live workspace settings (guest_only_discovery, engine_mode) and per-run surface alias overrides', async () => {
    const wsSettings = {
      guest_only_discovery: true,
      pin_graph_rules: { engine_mode: 'both' }
    };

    const folded = foldWorkspaceTargetsIntoFleetOverrides({}, wsSettings);
    assert.equal(folded.discovery.guest_only_discovery, true);
    assert.equal(folded.discovery.related_engine_mode, 'both');

    const perRunOv = { discovery: { surfaces: { search: { enabled: false }, idea_page: { enabled: true }, boards: { enabled: true } } } };
    const plan = planNewbornFleetShards({ keywords: ['cozy kitchen', 'modern bathroom'], requestedShards: 8, settingsOverrides: perRunOv, workspaceSettings: wsSettings });
    assert.equal(plan.strategy, 'multi_dimensional');
    assert.equal(plan.units.filter((u) => u.type === 'pin_serp_capsules').length, 0);
    assert.equal(plan.settingsOverrides?.discovery?.guest_only_discovery, true);

    const aliasPlan = planNewbornFleetShards({
      keywords: ['cozy kitchen'], requestedShards: 6,
      settingsOverrides: { discovery: { enabled_surfaces: ['boards'] } },
      workspaceSettings: wsSettings
    });
    assert.deepEqual([aliasPlan.units.some((u) => u.type === 'pin_serp_capsules'), aliasPlan.units.some((u) => u.type === 'ideas_feeds'), aliasPlan.units.some((u) => u.type === 'query_boards_slice')], [false, false, true]);

    let persistedConfig = null;
    const fleetSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspace_settings')) return [{ workspace_id: 1, ...wsSettings }];
      if (q.includes('INSERT INTO newborn_runs')) {
        persistedConfig = vals.map(unwrapJsonbVal).find((v) => v && typeof v === 'object' && v.discovery) || null;
        return [{ id: 99, workspace_id: 1, status: 'queued' }];
      }
      return [];
    });
    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      await createFleetBackedNewbornRun(fleetSql, { workspaceId: 1, seedQueries: ['cozy kitchen'], settingsOverrides: perRunOv, env: { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' } });
    });
    assert.equal(persistedConfig?.discovery?.guest_only_discovery, true);
    assert.equal(persistedConfig?.discovery?.surfaces?.search?.enabled, false);
  });

  it('P1-4: Standalone seed_deep staging & standalone dedup reuse honor workspace pin_graph_rules + internalized 14d dedup', async () => {
    const customWsRules = { min_repins: 5000, min_saves: 0, max_pin_age_days: 60, engine_mode: 'seo_pure' };
    const stagedPinIds = [];
    let observedDedupDays = null;
    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspace_settings')) return [{ workspace_id: 1, pin_graph_rules: customWsRules }];
      if (q.includes('WITH seed_history')) { observedDedupDays = vals.find((v) => Number(v) === 14) ?? null; return [{ pin_id: '100000000001', last_crawled_at: '2026-11-28T00:00:00.000Z' }]; }
      if (q.includes('FROM candidate_graph_nodes')) {
        return [
          { seed_pin_id: '100000000001', candidate_pin_id: '710000000001', repins: 2000, saves: 3000, pin_created_at: '2026-12-01T00:00:00.000Z', extracted_at: '2026-11-28T00:00:00.000Z' },
          { seed_pin_id: '100000000001', candidate_pin_id: '710000000002', repins: 6200, saves: 9000, pin_created_at: '2026-12-01T00:00:00.000Z', extracted_at: '2026-11-28T00:00:00.000Z' }
        ];
      }
      if (q.includes('INSERT INTO universal_master_pins') && q.includes('jsonb_to_recordset')) { for (const r of (vals.map(unwrapJsonbVal).find((v) => Array.isArray(v)) || [])) stagedPinIds.push(r.pin_id); }
      return [];
    });
    const dedup = await evaluateStandaloneSeedDedup(sql, { pin_id: '100000000001', workspace_id: 1, label: 'Standalone Seed' }, { nowMs: Date.parse('2026-12-08T00:00:00Z') });
    assert.deepEqual([dedup.skipHttpCrawl, Number(observedDedupDays), stagedPinIds], [true, 14, ['710000000002']]);

    stagedPinIds.length = 0;
    await finalizeCrawledSeedStaging(sql, {
      seed: { pin_id: '100000000001', workspace_id: 1, label: 'Fresh Standalone' },
      crawlRes: {
        totalCandidates: 2, workspacePinGraphRules: customWsRules,
        candidates: [
          { candidate_pin_id: '710000000001', repins: 2000, saves: 3000, pin_created_at: '2026-12-01T00:00:00.000Z', is_hydrated: true },
          { candidate_pin_id: '710000000002', repins: 6200, saves: 9000, pin_created_at: '2026-12-01T00:00:00.000Z', is_hydrated: true }
        ]
      },
      activeLinks: []
    });
    assert.deepEqual(stagedPinIds, ['710000000002']);
  });

  it('P2-2 & P2-3: Guest e1_* Tier-3 Pidgets merge/breaker order & Visual Lens refuses degraded DB/L1 caching', async () => {
    const sig = 'b1c2d3e4f5a6b1c2d3e4f5a6b1c2d3e4';
    const rawEntry = { rawPin: { id: 'e1_tier3_zero_repin', repin_count: 0, created_at: 'Mon, 01 Dec 2026 00:00:00 +0000', pinner: { username: 'maker_studio' }, images: { '736x': { url: `https://i.pinimg.com/736x/b1/c2/d3/${sig}.jpg` } } } };

    const resOk = await resolveGuestE1CandidatesZeroCookie([rawEntry], {
      sql: createMockSql(() => []), nowMs: Date.parse('2026-12-08T00:00:00Z'),
      router: { pidgetsBreaker: { isOpen: () => false }, async requestJson() { return { ok: true, status: 200, data: { data: { pins: [{ id: '880000000001', repin_count: 3333, images: { '736x': { url: `https://i.pinimg.com/736x/b1/c2/d3/${sig}.jpg` } } }] } } }; } }
    });
    assert.deepEqual([resOk.stats.tier3_pidgets_resolved, resOk.stats.pidgets_creators_queried, resOk.resolvedPins[0].repin_count], [1, 1, 3333]);

    let calledOpen = false;
    const resOpen = await resolveGuestE1CandidatesZeroCookie([rawEntry], {
      sql: createMockSql(() => []), nowMs: Date.parse('2026-12-08T00:00:00Z'),
      router: { pidgetsBreaker: { isOpen: () => true }, async requestJson() { calledOpen = true; return { ok: false, status: 503 }; } }
    });
    assert.deepEqual([calledOpen, resOpen.stats.pidgets_creators_queried], [false, 0]);

    let dbQueries = 0, fetchCount = 0;
    const sql = createMockSql(() => { dbQueries++; return []; });
    const fetchStub = async () => { fetchCount++; return okJson({ resource_response: { data: [makeGridPin('790000000010')] } }); };
    const first = await fetchLiveRelatedPinsPageOnePreview('790000000002', { sql, workspaceId: 1, cookie: '', engineMode: 'seo_pure', fetchImpl: fetchStub });
    const second = await fetchLiveRelatedPinsPageOnePreview('790000000002', { sql, workspaceId: 1, cookie: '', engineMode: 'seo_pure', fetchImpl: fetchStub });
    assert.deepEqual([first.source_mode, first.degraded_fallback, dbQueries, fetchCount], ['related_modules_guest_fallback', true, 0, 2]);
    assert.equal(second.degraded_fallback, true);
  });

  it('P2-4: unifies Cookie Vault zone_routing_mode SSOT, guards isVaultCookieSource, and clamps seed_dedup_days to 1..365', async () => {
    let guestOnlyFlag = true, poolRows = [{ id: 1, workspace_id: 1, label: 'Primary', cookie_enc: ENC_WS1_COOKIE, is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-08T00:00:00Z', cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }];
    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces')) return [{ id: 1, name: 'Default', slug: 'default', is_default: true }];
      if (q.includes('FROM workspace_settings')) return [{ workspace_id: 1, guest_only_discovery: guestOnlyFlag, auth_max_concurrent_shards_per_cookie: 4 }];
      if (q.includes('INSERT INTO workspace_cookie_pool')) { const r = { id: 2, workspace_id: 1, label: vals[1] || '', cookie_enc: ENC_WS1_COOKIE, is_enabled: true, cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }; poolRows.push(r); return [r]; }
      if (q.includes('DELETE FROM workspace_cookie_pool')) { const del = poolRows.map((r) => ({ id: r.id })); poolRows = []; return del; }
      if (q.includes('FROM workspace_cookie_pool')) return poolRows.map((r) => ({ ...r }));
      return [];
    });
    const app = await createPooledTestApp({ sql, env: { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY } });
    try {
      const getRes = await app.inject({ method: 'GET', url: '/api/workspaces/cookies', headers: { 'x-api-key': TEST_API_KEY } });
      assert.deepEqual([getRes.statusCode, getRes.json().zone_routing_mode, getRes.json().guest_only_discovery], [200, 'pure_guest_discovery_override', true]);
      const postRes = await app.inject({ method: 'POST', url: '/api/workspaces/cookies', headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }, payload: JSON.stringify({ cookie: '_pinterest_sess=secondWs1VaultCookie_987654; _auth=1' }) });
      assert.deepEqual([postRes.statusCode, postRes.json().zone_routing_mode, postRes.json().guest_only_discovery], [201, 'pure_guest_discovery_override', true]);
      const nbStatus = await getNewbornCookieStatus(sql, { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY }, { workspaceId: 1, wsSettings: { guest_only_discovery: true } });
      assert.deepEqual([nbStatus.zone_routing_mode, nbStatus.auth_surfaces_unlocked], ['pure_guest_discovery_override', []]);
      guestOnlyFlag = false;
      const delRes = await app.inject({ method: 'DELETE', url: '/api/workspaces/cookies', headers: { 'x-api-key': TEST_API_KEY } });
      assert.deepEqual([delRes.statusCode, delRes.json().zone_routing_mode, delRes.json().guest_only_discovery], [200, 'guest_zero_cookie_fallback', false]);
    } finally { await app.close(); }

    let vaultMutated = false;
    const adHocRouter = new NewbornCookieRouter({
      sql: createMockSql((q) => { if (q.includes('UPDATE workspace_settings')) vaultMutated = true; return []; }),
      workspaceId: 1, rawCookie: '_pinterest_sess=adHocTest; _auth=1', cookieSource: 'runtime_adhoc',
      fetchImpl: async () => new Response('Unauthorized', { status: 401 })
    });
    const res401 = await adHocRouter.requestJson('https://www.pinterest.com/resource/RelatedPinFeedResource/get/', { endpointKey: 'related_pin_feed' });
    assert.deepEqual([res401.ok, vaultMutated], [false, false]);
    assert.deepEqual([normalizePinGraphRules({ seed_dedup_days: 0 }).seed_dedup_days, normalizePinGraphRules({ seed_dedup_days: 999 }).seed_dedup_days], [1, 365]);
    assert.throws(() => sanitizeFolderPinGraphRules({ seed_dedup_days: 0 }), /positive finite number/i);
    assert.deepEqual([sanitizeFolderPinGraphRules({ seed_dedup_days: 1 }).seed_dedup_days, sanitizeFolderPinGraphRules({ seed_dedup_days: 999 }).seed_dedup_days], [1, 365]);
    assert.deepEqual([mergeCampaignPinGraphRules({ seed_dedup_days: 0 }, {}).seed_dedup_days, mergeCampaignPinGraphRules({}, { seed_dedup_days: 0 }).seed_dedup_days, mergeCampaignPinGraphRules({}, { seed_dedup_days: 999 }).seed_dedup_days], [14, 1, 365]);
  });

  it('P1-1A, P1-3A & P2-4A: UMP NULL-repin hydration, Fleet shard enabled_surfaces/alias isolation & clearZoneACookie SSOT', runPhase16VerifierEdgeCaseTests);
});
