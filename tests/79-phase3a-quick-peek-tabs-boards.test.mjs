/**
 * tests/79-phase3a-quick-peek-tabs-boards.test.mjs
 * Phase 3A WT-3 Verification: Story clock/RSS/Pidgets, Quick Peek 50 admission & atomic +Track,
 * Verified Domains (1->N & @amazon), 4-tab parity, Tracked Daily 7D gains, board rollups,
 * /pin/:id dual attribution, "Pidgets" purge & 177/149 route lock.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { parseRssItemsXml } from '../src/core/pinterest/creators-rss.mjs';
import { fetchCreatorLatestPinsPidgets } from '../src/core/pinterest/creators-pidgets.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import { globalPidgetsCircuitBreaker } from '../src/core/pinterest/client.mjs';
import { decodeStoryPinCreatedAt } from '../src/domain/normalizers.mjs';
import { syncBoardPidgetsAndSectionsStage } from '../src/modules/creators/boards-pins-hydrate.mjs';
import { admitQuickPeekCreator } from '../src/modules/creators/quick-peek-admission.mjs';
import { resolveQuickPeekCreatorMetadata, annotateQuickPeekPins } from '../src/modules/creators/quick-peek-metadata.mjs';
import { handleQuickPeekPinTrack } from '../src/modules/creators/quick-peek-track.mjs';
import { getCompetitorDetail } from '../src/modules/creators/creator-detail-service.mjs';
import { listCompetitorAccountPins } from '../src/modules/creators/creator-pins-list.mjs';
import { getTopDestinationUrls } from '../src/modules/creators/creator-top-urls.mjs';
import { listCreatorTrackedPins } from '../src/modules/creators/tracked-pins-repo.mjs';
import { getCompetitorBoards } from '../src/modules/creators/boards-read-and-detail.mjs';
import { fetchUniversalPinDossier } from '../src/modules/pins/dossier-reader.mjs';
import { resolveLivePinForSync } from '../src/routes/pins-helpers.mjs';
import { tripPinterestCircuitBreaker } from '../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const WS_HEADERS = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const STORY_OFFSET = 90_000_000_000n;
const SAMPLE_STORY_ID = String((STORY_OFFSET << 25n) | 777n);
const EXPECTED_STORY_ISO = new Date(Number(STORY_OFFSET + 1674432000000n)).toISOString();

async function withStubbedFetch(handler, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = handler;
  globalPidgetsCircuitBreaker.reset();
  try { return await fn(); } finally { globalThis.fetch = orig; globalPidgetsCircuitBreaker.reset(); }
}

describe('79.1 64-Bit Story Clock, RSS + Widget Union, Zero-Cookie Headers & Null-Repin Backfill', () => {
  it('parses pin/story RSS links, merges RSS pubDate > story clock, preserves &amp;amp; URLs, and uses zero-cookie headers', async () => {
    const rssXml = `<rss><channel>
      <item><title>Cake &amp; Frosting</title><link>https://www.pinterest.com/pin/100000000001/</link><pubDate>Mon, 01 Sep 2025 12:00:00 GMT</pubDate></item>
      <item><title>Slug</title><link>https://www.pinterest.com/pin/autumn-tart--100000000002/</link><pubDate>Tue, 02 Sep 2025 12:00:00 GMT</pubDate></item>
      <item><title>Story</title><link><![CDATA[https://www.pinterest.com/story/100000000003/]]></link><pubDate>Wed, 03 Sep 2025 12:00:00 GMT</pubDate></item>
      <item><title>Query</title><link>https://www.pinterest.com/pin/?pin_id=100000000004</link><pubDate>Thu, 04 Sep 2025 12:00:00 GMT</pubDate></item>
    </channel></rss>`;
    const parsedRss = parseRssItemsXml(rssXml);
    assert.deepEqual(['100000000001', '100000000002', '100000000003', '100000000004'].map((id) => parsedRss.pubDatesByPinId.get(id)), ['2025-09-01T12:00:00.000Z', '2025-09-02T12:00:00.000Z', '2025-09-03T12:00:00.000Z', '2025-09-04T12:00:00.000Z']);
    assert.equal(decodeStoryPinCreatedAt(SAMPLE_STORY_ID), EXPECTED_STORY_ISO);

    const seenHeaders = [];
    const widgetRes = await withStubbedFetch(async (url, opts) => {
      seenHeaders.push({ url: String(url), headers: opts?.headers || {} });
      if (String(url).includes('.rss')) return new Response(rssXml, { status: 200 });
      return new Response(JSON.stringify({
        data: {
          user: { full_name: 'Baker Pro', follower_count: 15000, pin_count: 500 },
          pins: [
            { id: '100000000001', title: 'Cake &amp; Frosting', link: 'https://shop.example.com/item?tag=pae&amp;amp;ref=42', repin_count: 88, comment_count: 7, story_pin_data_id: SAMPLE_STORY_ID, aggregated_pin_data: { aggregated_stats: { saves: 320, done: 19 } }, native_creator: { username: 'baker_pro', full_name: 'Baker Pro' }, link_domain: { official_user: { username: 'baker_pro', full_name: 'Baker Pro', follower_count: 15000, is_verified_merchant: true } }, images: { '736x': { url: 'https://i.pinimg.com/736x/a.jpg' } } },
            { id: '100000000026', link: 'https://shop.example.com/story?a=1&amp;amp;b=2', repin_count: 14, aggregated_pin_data: { aggregated_stats: { saves: 90, done: 5 } }, story_pin_data: { id: SAMPLE_STORY_ID, metadata: { pin_title: 'Story #26' }, pages: [{ image: { images: { '736x': { url: 'https://i.pinimg.com/736x/s26.jpg' } } } }] } }
          ]
        }
      }), { status: 200 });
    }, () => fetchCreatorLatestPinsPidgets('baker_pro'));

    assert.equal(widgetRes.ok, true);
    const widgetReq = seenHeaders.find((h) => h.url.includes('widgets.pinterest.com'));
    assert.ok(widgetReq && !Object.keys(widgetReq.headers).some((k) => k.toLowerCase() === 'cookie'));
    const p1 = widgetRes.pins.find((p) => p.pin_id === '100000000001');
    assert.deepEqual([p1.created_at, p1.link, p1.done_count, p1.repin_count, p1.comment_count, p1.native_creator?.username, p1.domain_official_user?.username], ['2025-09-01T12:00:00.000Z', 'https://shop.example.com/item?tag=pae&ref=42', 19, 88, 7, 'baker_pro', 'baker_pro']);
    const p26 = widgetRes.pins.find((p) => p.pin_id === '100000000026');
    assert.deepEqual([p26.story_pin_id, p26.created_at, p26.image_url, p26.link], [SAMPLE_STORY_ID, EXPECTED_STORY_ISO, 'https://i.pinimg.com/736x/s26.jpg', 'https://shop.example.com/story?a=1&b=2']);

    const batchMap = await withStubbedFetch(async () => new Response(JSON.stringify({
      data: [{ id: '100000000026', story_pin_data_id: SAMPLE_STORY_ID, repin_count: 42, aggregated_pin_data: { aggregated_stats: { saves: 150, done: 11 } }, native_creator: { username: 'baker_pro', full_name: 'Baker Pro' }, link_domain: { official_user: { username: 'baker_pro', full_name: 'Baker Pro', follower_count: 15000, is_verified_merchant: true } }, link: 'https://shop.example.com/p?x=1&amp;amp;y=2' }]
    }), { status: 200 }), () => fetchPinsBatchFromPidgets(['100000000026']));
    const bPin = batchMap.get('100000000026');
    assert.deepEqual([bPin.created_at, bPin.done_count, bPin.native_creator?.username, bPin.domain_official_user?.username, bPin.destination_url], [EXPECTED_STORY_ISO, 11, 'baker_pro', 'baker_pro', 'https://shop.example.com/p?x=1&y=2']);
  });

  it('backfills existing creator board pins where repin_count IS NULL during Stage-1 hydration', async () => {
    const upserted = [];
    const batchCalls = [];
    const sql = createMockSql((q) => (q.includes('ump.repin_count IS NULL') ? [{ pin_id: '200000000001', board_id: 'b_99', save_count: 180, repin_count: null, is_hydrated: true }] : []));
    await syncBoardPidgetsAndSectionsStage(sql, {
      numericId: 55, cleanUsername: 'chef_backfill', board: { board_id: 'b_99', name: 'Dinners', section_count: 0 },
      boardId: 'b_99', resolvedBoardId: 'b_99', boardName: 'Dinners', boardSlug: 'dinners',
      fetchBoardPinsPidgetsFn: async () => ({ ok: true, pins: [] }),
      fetchBoardRssPubDatesFn: async () => new Map(),
      fetchBoardSectionsFn: async () => ({ ok: true, sections: [] }),
      fetchSectionPinsPidgetsFn: async () => ({ ok: true, pins: [] }),
      fetchPinsBatchFromPidgetsFn: async (ids) => { batchCalls.push(ids); return new Map([['200000000001', { pin_id: '200000000001', save_count: 180, repin_count: 37, has_explicit_repins: true }]]); },
      upsertCompetitorPinsFn: async (_s, _cid, pins) => { upserted.push(pins); }
    });
    assert.deepEqual(batchCalls, [['200000000001']]);
    assert.equal(upserted[0][0].repin_count, 37);
  });
});

describe('79.2 Sub-3ms Quick Peek 50 Admission Gate & Role-Aware Preview Metadata', () => {
  it('admits via pin_id PK, domain, ws_domain_owners & indexed creator; returns 404 cross-workspace without UMP metadata scans', async () => {
    const pinCtxSql = createMockSql((q) => (q.includes('WHERE ump.pin_id =')
      ? [{ pin_id: '300000000001', creator_username: 'personal_saver', pinner_username: 'personal_saver', clean_domain: 'indieblog.com', metadata: { domain_official_user: { username: 'indie_brand', full_name: 'Indie Brand', follower_count: 5000 } } }]
      : []));
    const pinAdm = await admitQuickPeekCreator(pinCtxSql, { workspaceId: 1, username: 'indie_brand', pinId: '300000000001' });
    assert.equal(pinAdm.admitted, true);
    assert.equal(pinAdm.admission_source, 'pin_context');
    assert.equal(pinCtxSql.calls.some((c) => /FROM universal_master_pins/i.test(c.sql) && !c.sql.includes('ump.pin_id =')), false);

    const domCtxSql = createMockSql((q) => (q.includes("cache_kind = 'ws_domain_owners'")
      ? [{ payload: { by_domain: { 'indieblog.com': { username: 'indie_brand', verified: true } }, by_creator: { indie_brand: ['indieblog.com'] } } }]
      : []));
    assert.equal((await admitQuickPeekCreator(domCtxSql, { workspaceId: 1, username: 'indie_brand', domain: 'indieblog.com' })).admission_source, 'domain_owners_cache');
    assert.equal((await admitQuickPeekCreator(domCtxSql, { workspaceId: 1, username: 'indie_brand' })).admission_source, 'ws_domain_owners');

    const idxSql = createMockSql((q) => (q.includes('keyword_serp_guest_unresolved') && !q.includes('keyword_serp_promoted_pins') ? [{ visible: true }] : []));
    assert.equal((await admitQuickPeekCreator(idxSql, { workspaceId: 1, username: 'guest_handle' })).admission_source, 'workspace_indexed_creator');

    const denied = await admitQuickPeekCreator(createMockSql(() => []), { workspaceId: 2, username: 'foreign_creator' });
    assert.equal(denied.admitted, false);
    assert.equal(denied.status, 404);

    // Reject shared-host domain_official_user & unverified ws_domain_owners cache + verify partial-index predicate
    const sharedAdmSql = createMockSql((q) => {
      if (q.includes('WHERE ump.pin_id =')) return [{ pin_id: '300000000099', creator_username: 'shopper', clean_domain: 'amazon.com', metadata: { domain_official_user: { username: 'amazon' } } }];
      if (q.includes("cache_kind = 'ws_domain_owners'")) return [{ payload: { by_domain: { 'indieblog.com': { username: 'imposter', verified: false }, 'amazon.com': { username: 'amazon', verified: true } }, by_creator: { amazon: ['amazon.com'] } } }];
      return [];
    });
    assert.equal((await admitQuickPeekCreator(sharedAdmSql, { workspaceId: 1, username: 'amazon', pinId: '300000000099', domain: 'amazon.com' })).admitted, false);
    assert.equal((await admitQuickPeekCreator(sharedAdmSql, { workspaceId: 1, username: 'imposter', domain: 'indieblog.com' })).admitted, false);
    assert.ok(sharedAdmSql.calls.some((c) => c.sql.includes('ump.clean_domain IS NOT NULL') && c.sql.includes("ump.clean_domain <> ''")));

    // End-to-end HTTP GET /api/creators/:username/latest-pins with Day-0 pin_id + cross-workspace 404
    const httpQpSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }, { id: 2, name: 'WS2', slug: 'ws2', is_default: false }];
      if (q.includes('WHERE ump.pin_id =') && vals.includes('300000000001')) {
        return [{ pin_id: '300000000001', creator_username: 'personal_saver', clean_domain: 'indieblog.com', metadata: { domain_official_user: { username: 'indie_brand' } } }];
      }
      return [];
    });
    const qpApp = await createPooledTestApp({ sql: httpQpSql });
    try {
      const okRes = await withStubbedFetch(async (url) => {
        if (String(url).includes('.rss')) return new Response('<rss><channel></channel></rss>', { status: 200 });
        if (String(url).includes('UserResource')) {
          return new Response(JSON.stringify({ resource_response: { data: { username: 'indie_brand', full_name: 'Indie Brand', is_partner: true, monthly_views: 50000, follower_count: 5000, pin_count: 80, board_count: 10 } } }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: { user: { full_name: 'Indie Brand', follower_count: 5000, pin_count: 80 }, pins: [{ id: '300000000001', description: 'P1', repin_count: 9 }, { id: '300000000002', description: 'P2', repin_count: 3 }] } }), { status: 200 });
      }, () => qpApp.inject({ method: 'GET', url: '/api/creators/indie_brand/latest-pins?limit=1&pin_id=300000000001', headers: WS_HEADERS(1) }));
      assert.equal(okRes.statusCode, 200);
      const okBody = okRes.json();
      assert.equal(okBody.preview_only, true);
      assert.equal(okBody.can_track_creator, true);
      assert.equal(okBody.can_track_pins, false);
      assert.equal(okBody.pins.length, 1);

      const missRes = await qpApp.inject({ method: 'GET', url: '/api/creators/stranger_ws2/latest-pins', headers: WS_HEADERS(2) });
      assert.equal(missRes.statusCode, 404);
    } finally {
      await qpApp.close();
    }
  });

  it('classifies Personal Accounts (30d trends_cache GL) and slices/annotates pins with DB date fallback', async () => {
    const cacheWrites = [];
    const sql = createMockSql((q, vals) => {
      if (q.includes('INSERT INTO trends_cache')) { cacheWrites.push({ sql: q, vals }); return []; }
      if (q.includes('WITH visible_pins')) return [{ pin_id: '400000000001' }];
      if (q.includes('SELECT pin_id, created_at_pinterest FROM universal_master_pins')) return [{ pin_id: '400000000002', created_at_pinterest: '2025-06-15T00:00:00.000Z' }];
      if (q.includes('FROM workspace_creator_tracked_pins')) return [{ pin_id: '400000000001', enrollment_source: 'manual_filter' }];
      return [];
    });
    let probeArgs = null;
    const meta = await resolveQuickPeekCreatorMetadata(sql, {
      admission: { username: 'sarah_personal', is_tracked_in_workspace: false, is_enrolled_competitor: false },
      probePublicHeader: true,
      fetchUserResourceFn: async (...args) => { probeArgs = args; return { ok: true, display_name: 'Sarah Home', monthly_reach: 0, profile_views: 0, total_pins: 120, total_boards: 8, follower_count: 95, is_partner: false }; }
    });
    assert.equal(probeArgs[1], '', 'fetchUserResource must pass empty cookie as 2nd arg and options as 3rd arg');
    assert.equal(probeArgs[2]?.timeoutMs, 4000);
    let wwwTripped = false;
    await resolveQuickPeekCreatorMetadata(createMockSql(() => []), {
      admission: { username: 'rl_user', is_tracked_in_workspace: false, is_enrolled_competitor: false },
      probePublicHeader: true,
      fetchUserResourceFn: async () => ({ ok: false, status: 429, rate_limited: true }),
      onWwwRateLimit: () => { wwwTripped = true; }
    });
    assert.equal(wwwTripped, true);
    await assert.rejects(
      () => resolveQuickPeekCreatorMetadata(createMockSql((q) => { if (q.includes('INSERT INTO trends_cache')) throw Object.assign(new Error('bad col'), { code: '42703' }); return []; }), {
        admission: { username: 'pg_fail', is_tracked_in_workspace: false, is_enrolled_competitor: false },
        probePublicHeader: true,
        fetchUserResourceFn: async () => ({ notFound: true, status: 404 })
      }),
      (err) => err.code === '42703'
    );
    assert.deepEqual(
      { p: meta.is_personal_account, c: meta.account_classification, tc: meta.can_track_creator, tp: meta.can_track_pins, r: meta.creator.monthly_reach },
      { p: true, c: 'personal', tc: false, tp: false, r: null }
    );
    assert.ok(cacheWrites[0]?.sql.includes("'creator_non_business'") && cacheWrites[0]?.sql.includes("'GL'"));

    const pins = await annotateQuickPeekPins(sql, [
      { pin_id: '400000000001', created_at: '2025-10-01T00:00:00.000Z' },
      { pin_id: '400000000002', created_at: null },
      { pin_id: '400000000003', created_at: null }
    ], { workspaceId: 1, competitorId: 12, limit: 2 });
    assert.equal(pins.length, 2);
    assert.deepEqual({ db: pins[0].in_workspace_db, tr: pins[0].is_tracked_daily, src: pins[0].enrollment_source, d2: pins[1].created_at }, { db: true, tr: true, src: 'manual_filter', d2: '2025-06-15T00:00:00.000Z' });
  });
});

describe('79.3 Role-Safe Atomic + Track (POST /api/creators/tracked-pins/bulk mode: quick_peek_pin)', () => {
  it('enrolls verified creator pin with manual_filter + 0 watchlist writes, rejects Personal Accounts (422) & foreign pins (403)', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('is_active_in_ws')) return [{ id: 33, username: 'bakery_biz', website_url: 'https://bakerybiz.com', metadata: { domain_verified: true }, is_active_in_ws: true }];
      if (q.includes('FROM competitor_boards')) return [{ board_id: 'b_33' }];
      if (q.includes('INSERT INTO public.workspace_creator_tracked_pins')) return [{ pin_id: '500000000001' }];
      return [];
    });
    const out = await handleQuickPeekPinTrack(sql, {
      workspaceId: 1, competitorId: 33, pinId: '500000000001', action: 'enroll',
      fetchPinsBatchFromPidgetsFn: async () => new Map([['500000000001', { pin_id: '500000000001', creator_username: 'bakery_biz', pinner_username: 'bakery_biz', title: 'Sourdough', save_count: 420, repin_count: 64, domain: 'bakerybiz.com', destination_url: 'https://bakerybiz.com/sourdough' }]])
    });
    assert.deepEqual(
      { n: out.enrolled_count, db: out.in_workspace_db, tr: out.is_tracked_daily, src: out.enrollment_source, b: out.enrollment_badge },
      { n: 1, db: true, tr: true, src: 'manual_filter', b: 'Manual +Track' }
    );
    assert.ok(sql.calls.some((c) => c.sql.includes('INSERT INTO public.universal_master_pins')) && sql.calls.some((c) => c.sql.includes('INSERT INTO public.pins_daily_metrics')));
    assert.ok(sql.calls.some((c) => c.sql.includes('INSERT INTO public.workspace_creator_tracked_pins') && c.sql.includes("'manual_filter'")));
    assert.equal(sql.calls.some((c) => /INSERT INTO .*workspace_watchlist/i.test(c.sql)), false);

    await assert.rejects(
      () => handleQuickPeekPinTrack(sql, {
        workspaceId: 1, competitorId: 33, pinId: '500000000002', action: 'enroll',
        fetchPinsBatchFromPidgetsFn: async () => new Map([['500000000002', { pin_id: '500000000002', creator_username: 'stranger', domain: 'other.com', save_count: 5 }]])
      }),
      (err) => err.status === 403 && err.code === 'PIN_CREATOR_MISMATCH'
    );

    // Reject shared-host affiliate pin claiming domain_official_user = @amazon on amazon.com
    const amzTrackSql = createMockSql((q) => (q.includes('is_active_in_ws') ? [{ id: 35, username: 'amazon', website_url: 'https://www.amazon.com', metadata: { domain_verified: true }, is_active_in_ws: true }] : []));
    await assert.rejects(
      () => handleQuickPeekPinTrack(amzTrackSql, {
        workspaceId: 1, competitorId: 35, pinId: '500000000004', action: 'enroll',
        fetchPinsBatchFromPidgetsFn: async () => new Map([['500000000004', { pin_id: '500000000004', creator_username: 'random_shopper', domain: 'amazon.com', link: 'https://www.amazon.com/dp/B01', domain_official_user: { username: 'amazon' }, save_count: 20 }]])
      }),
      (err) => err.status === 403 && err.code === 'PIN_CREATOR_MISMATCH'
    );

    const personalSql = createMockSql((q) => (q.includes('is_active_in_ws') ? [{ id: 34, username: 'personal_acct', website_url: '', profile_status: 'personal', metadata: {}, is_active_in_ws: true }] : []));
    await assert.rejects(
      () => handleQuickPeekPinTrack(personalSql, { workspaceId: 1, competitorId: 34, pinId: '500000000003', action: 'enroll' }),
      (err) => err.status === 422 && err.code === 'PERSONAL_ACCOUNT_NOT_ELIGIBLE'
    );
  });
});

describe('79.4 Verified Domains (1 -> N), @amazon Law, 4-Tab Parity & Overview Honesty', () => {
  it('enforces @amazon shared-host rejection, 1 -> N verified domains, 1:1 tab parity default, and Overview honesty', async () => {
    const amzSql = createMockSql((q) => {
      if (q.includes('FROM target cp')) {
        return [{
          id: 90, username: 'amazon', display_name: 'Amazon', website_url: 'https://www.amazon.com/',
          monthly_reach: 10000001, profile_views: 10000001, total_pins: 738, profile_status: 'removed_404',
          deleted_at: '2026-03-01T00:00:00.000Z', last_pin_at: '2026-02-10T10:00:00.000Z',
          metadata: { domain_verified: true, is_verified_merchant: true },
          _ws_has_full_sweep: true, _ws_is_watchlisted: true, _ws_watchlist_mode: 'full_sweep'
        }];
      }
      if (q.includes('FROM folder_competitor_items fci')) return [{ folder_id: 7, folder_name: 'Retail Watch', tracking_mode: 'full_sweep' }];
      if (q.includes('WITH base_direct_pins AS MATERIALIZED')) return [{ total_catalog_pins: 694, total_saves: 50000, total_repins: 12000, curator_pins: 9999, latest_pin_at: '2026-01-15T00:00:00.000Z', earliest_dated_pin_at: '2022-05-01T00:00:00.000Z', domains_json: [] }];
      if (q.includes('FROM competitor_boards cb')) return [{ id: 1, board_id: 'cb-synth', name: 'Deals', pin_count: 50, board_created_at: '2021-01-01T00:00:00.000Z' }];
      return [];
    });
    const detail = await getCompetitorDetail(amzSql, 'amazon', { workspaceId: 1 });
    assert.deepEqual({
      vd: detail.verified_domain, vds: detail.verified_domains, vm: detail.is_verified_merchant,
      cur: detail.curator_domain_pins_count, tp: detail.total_pins, ip: detail.indexed_public_pins_count,
      lp: detail.last_pin_at, ob: detail.oldest_board_at, op: detail.oldest_indexed_pin_at,
      rc: detail.at_reach_cap, vc: detail.at_views_cap, r404: detail.is_removed_404, ra: detail.removed_at, cl: detail.campaigns.length
    }, {
      vd: false, vds: [], vm: true, cur: 0, tp: 738, ip: 694,
      lp: '2026-02-10T10:00:00.000Z', ob: null, op: '2022-05-01T00:00:00.000Z',
      rc: true, vc: true, r404: true, ra: '2026-03-01T00:00:00.000Z', cl: 1
    });
    assert.ok(detail.profile?.metadata?.domain_verified === true, 'Detail profile.metadata must be preserved');
    const metricsCall = amzSql.calls.find((c) => c.sql.includes('WITH base_direct_pins AS MATERIALIZED'));
    assert.match(metricsCall.sql, /MAX\(created_at_pinterest\)\s+AS\s+latest_pin_at/i);
    assert.doesNotMatch(metricsCall.sql, /MAX\(COALESCE\(created_at_pinterest,\s*first_discovered_at\)\)\s+AS\s+latest_pin_at/i);
    // Detail API rejects personal profiles with 404 & never masquerades last_synced_at as last_pin_at
    const persDetailSql = createMockSql((q) => (q.includes('FROM target cp') ? [{ id: 95, username: 'pers_404', profile_status: 'personal', metadata: {} }] : []));
    await assert.rejects(() => getCompetitorDetail(persDetailSql, 'pers_404', { workspaceId: 1 }), (e) => e?.status === 404);
    const noPinSql = createMockSql((q) => {
      if (q.includes('FROM target cp')) return [{ id: 96, username: 'no_pin_biz', profile_status: 'active', last_pin_at: null, last_synced_at: '2026-04-01T12:00:00.000Z', metadata: {} }];
      if (q.includes('WITH base_direct_pins AS MATERIALIZED')) return [{ total_catalog_pins: 0, latest_pin_at: null, domains_json: [] }];
      return [];
    });
    const noPinDetail = await getCompetitorDetail(noPinSql, 'no_pin_biz', { workspaceId: 1 });
    assert.deepEqual([noPinDetail.last_pin_at, noPinDetail.profile.last_pin_at, noPinDetail.profile.last_pin_date], [null, null, '—']);

    const pinsSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles cp')) return [{ id: 90, username: 'amazon', website_url: 'https://www.amazon.com/', metadata: { domain_verified: true, is_verified_merchant: true }, has_full_sweep: true }];
      return [];
    });
    const pinList = await listCompetitorAccountPins(pinsSql, 90, { workspaceId: 1, hasFullSweep: true });
    assert.equal(pinList.limit, 10);
    assert.deepEqual(pinList.verified_domains, []);

    const multiSql = createMockSql((q) => {
      if (q.includes('FROM target cp')) return [{ id: 91, username: 'multi_chef', website_url: 'https://chefblog1.com/', metadata: { domain_verified: true, claimed_domains: ['leakedglobal.com'] }, _ws_has_full_sweep: true, _ws_is_watchlisted: true, _ws_watchlist_mode: 'full_sweep' }];
      if (/cache_kind = 'ws_domain_owners'/i.test(q)) return [{ payload: { by_creator: { multi_chef: ['chefblog2.com'] } } }];
      if (q.includes('WITH base_direct_pins AS MATERIALIZED')) return [{ total_catalog_pins: 40, curator_pins: 12, official_urls_count: 15, ecosystem_unique_urls: 22, domains_json: [] }];
      return [];
    });
    const dDefault = await getCompetitorDetail(multiSql, 'multi_chef', { workspaceId: 1 });
    assert.equal(dDefault.verified_domain, true);
    assert.deepEqual(dDefault.verified_domains, ['chefblog1.com', 'chefblog2.com']);
    assert.equal(dDefault.include_curators, false);
    assert.equal(dDefault.curator_domain_pins_count, 12);
    assert.equal(dDefault.top_urls_count, 15);
    const dCurators = await getCompetitorDetail(multiSql, 'multi_chef', { workspaceId: 1, includeCurators: true });
    assert.equal(dCurators.top_urls_count, 22);
    const ecoPinSql = createMockSql((q) => (q.includes('FROM competitor_profiles cp') ? [{ id: 91, username: 'multi_chef', website_url: 'https://chefblog1.com/', metadata: { domain_verified: true }, has_full_sweep: true }] : []));
    const ecoPins = await listCompetitorAccountPins(ecoPinSql, 91, { workspaceId: 1, hasFullSweep: true, scope: 'ecosystem', include_curators: true });
    assert.equal(ecoPins.scope, 'all', 'WT-4 scope=ecosystem&include_curators=true must resolve activeScope=all for 1:1 parity');
  });
});

describe('79.5 Website Links Pin Age, Tracked Daily 7D Gain Revival & Standardized Pagination', () => {
  it('formats single-pin age (24d old / <1d old) vs multi-pin Latest · Span and revives Tracked Daily gains_7d', async () => {
    const now = Date.now();
    const ago = (d) => new Date(now - d * 86_400_000).toISOString();
    const urlSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles')) return [{ id: 70, username: 'url_chef', website_url: 'https://urlchef.com', metadata: { domain_verified: true } }];
      if (q.includes('GROUP BY link_domain, clean_slug')) {
        return [
          { clean_slug: '/old', sample_url: 'https://urlchef.com/old', domain: 'urlchef.com', pin_count: 1, total_saves: 200, last_pin_date: ago(24.2), age_span_days: 0, total_count: 3 },
          { clean_slug: '/new', sample_url: 'https://urlchef.com/new', domain: 'urlchef.com', pin_count: 1, total_saves: 50, last_pin_date: ago(0.2), age_span_days: 0, total_count: 3 },
          { clean_slug: '/multi', sample_url: 'https://urlchef.com/multi', domain: 'urlchef.com', pin_count: 4, total_saves: 900, last_pin_date: ago(5.2), age_span_days: 40, total_count: 3 }
        ];
      }
      return [];
    });
    const urlOut = await getTopDestinationUrls(urlSql, 70, { workspaceId: 1, hasFullSweep: true, limit: 500 });
    assert.equal(urlOut.limit, 100);
    assert.equal(urlOut.urls[0].pin_age_label, '24d old');
    assert.equal(urlOut.urls[1].pin_age_label, '<1d old');
    assert.equal(urlOut.urls[2].pin_age_label, 'Latest: 5d old · Span: 40d');

    const trackedSql = createMockSql((q) => (q.includes('FROM tracked_scope t')
      ? [
          { pin_id: '600000000001', enrollment_source: 'manual_filter', save_count: 500, gains_7d: 120, is_deleted: false, total: 2 },
          { pin_id: '600000000002', enrollment_source: 'auto_serp', save_count: 900, gains_7d: 310, is_deleted: true, total: 2 }
        ]
      : []));
    const res = await listCreatorTrackedPins(trackedSql, { workspaceId: 1, competitorId: 70, enrollmentFilter: 'manual', q: 'pasta', sort: 'gains_7d_desc' });
    assert.equal(res.limit, 10);
    assert.equal(res.items[0].enrollment_badge, 'Manual +Track');
    assert.equal(res.items[0].gains_7d, 120);
    assert.equal(res.items[1].enrollment_badge, 'Auto Top-20');
    assert.equal(res.items[1].is_removed_404, true);
    assert.equal(res.items[1].gains_7d, null);
    const qText = trackedSql.calls.find((c) => c.sql.includes('FROM tracked_scope t'))?.sql || '';
    assert.ok(qText.includes("AT TIME ZONE 'UTC')::date - 7") && qText.includes("enrollment_source = 'manual_filter'"));
  });
});

describe('79.6 Scalable (competitor_id, board_id) Board Rollups & Zero-Cookie Preview Unlock', () => {
  it('computes dynamic board rollups via GROUP BY cbp.board_id, paginates boards default 10, and unlocks ?preview=1', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('WHERE id =')) return [{ id: 80, username: 'board_chef' }];
      if (q.includes('FROM competitor_boards cb')) return [{ id: 1, competitor_id: 80, board_id: 'ext_b1', name: 'Dinner Ideas', url: '/board_chef/dinner-ideas/', pin_count: 200, total_saves: 0, total_repins: 0, last_swept_at: null }];
      if (q.includes('dynamic_total_saves')) return [{ board_id: 'ext_b1', indexed_pin_count: 185, dynamic_total_saves: 45200, dynamic_total_repins: 6400, repin_hydrated_count: 185 }];
      if (q.includes('board_24h_gains')) return [{ board_id: 'ext_b1', gain_24h: 320 }];
      return [];
    });
    const boards = await getCompetitorBoards(sql, 80, { workspaceId: 1, hasFullSweep: true, sort: 'saves_desc' });
    assert.deepEqual({ i: boards[0].indexed_pin_count, s: boards[0].total_saves, r: boards[0].total_repins, g: boards[0].gain_24h }, { i: 185, s: 45200, r: 6400, g: 320 });
    const dynQ = sql.calls.find((c) => c.sql.includes('dynamic_total_saves'))?.sql || '';
    const gainQ = sql.calls.find((c) => c.sql.includes('board_24h_gains'))?.sql || '';
    const rawQ = sql.calls.find((c) => c.sql.includes('board_rollup'))?.sql || '';
    assert.equal(dynQ.includes('MATERIALIZED'), false, 'Dynamic board rollup must stream without MATERIALIZED tuplestore copy');
    assert.ok(gainQ.includes('vel_pin_scope') && rawQ.includes('NOT EXISTS (SELECT 1 FROM competitor_boards'));

    const routeSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
      if (q.includes('creator_workspaces')) return [{ id: 81, username: 'metrics_chef', direct_owned: true, has_full_sweep: false }];
      if (q.includes('FROM competitor_boards') && q.includes('WHERE competitor_id =')) return [{ id: 2, competitor_id: 81, board_id: 'ext_b2', name: 'Summer Salad', url: '/metrics_chef/summer-salad/', pin_count: 42, total_saves: 999, last_swept_at: '2026-01-01T00:00:00.000Z' }];
      if (q.includes('FROM competitor_profiles')) return [{ id: 81, username: 'metrics_chef' }];
      return [];
    });
    const app = await createPooledTestApp({ sql: routeSql });
    try {
      const blocked = await app.inject({ method: 'GET', url: '/api/creators/board-detail?username=metrics_chef&board=Summer%20Salad', headers: WS_HEADERS(1) });
      assert.equal(blocked.statusCode, 403);
      assert.equal(blocked.json().error, 'FULL_SWEEP_REQUIRED');
      const preview = await app.inject({ method: 'GET', url: '/api/creators/board-detail?username=metrics_chef&board=Summer%20Salad&preview=1', headers: WS_HEADERS(1) });
      assert.equal(preview.statusCode, 200);
      assert.equal(preview.json().preview_only, true);
      assert.equal(preview.json().board.total_saves, null);

      const boardsPage = await app.inject({ method: 'GET', url: '/api/creators/boards?username=metrics_chef', headers: WS_HEADERS(1) });
      assert.equal(boardsPage.statusCode, 200);
      assert.equal(boardsPage.json().limit, 10);
      assert.equal(typeof boardsPage.json().total, 'number');
    } finally {
      await app.close();
    }
  });
});

describe('79.7 /pin/:id Dual Attribution, "Pidgets" Route Purge & Retired Route / Bridge Isolation', () => {
  it('separates saved_by vs official_domain_owner, rejects shared hosts, purges "Pidgets" errors, and preserves live vs retired route contract', async () => {
    const dualSql = createMockSql((q) => (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')
      ? [{
          pin_id: '700000000001', title: 'Lemon Pasta', pinner_username: 'sarah_personal', creator_username: 'sarah_personal',
          clean_domain: 'tasteofhome.com', domain: 'tasteofhome.com', is_linkless: false, save_count: 850, repin_count: 95,
          saved_by_non_biz_payload: { classification: 'personal', is_personal_account: true }, saved_by_is_tracked: false,
          official_owner_handle: 'tasteofhome', official_owner_is_tracked: true,
          metadata: { domain_official_user: { username: 'tasteofhome', full_name: 'Taste of Home', follower_count: 1400000, is_verified_merchant: true } }
        }]
      : []));
    const dossier = await fetchUniversalPinDossier({ sql: dualSql, pinId: '700000000001', workspaceId: 1 });
    assert.deepEqual({
      ds: dossier.domain_summary.saved_by_username, dp: dossier.domain_summary.saved_by_is_personal, dt: dossier.domain_summary.saved_by_is_tracked,
      du: dossier.domain_summary.official_domain_owner?.username, dut: dossier.domain_summary.official_domain_owner?.is_tracked_in_workspace, dd: dossier.domain_summary.has_distinct_official_domain_owner,
      cs: dossier.creator_summary.saved_by_username, cp: dossier.creator_summary.saved_by_is_personal,
      cu: dossier.creator_summary.official_domain_owner?.username, cd: dossier.creator_summary.has_distinct_official_domain_owner,
      hasAt: 'account_type' in dossier.creator_summary
    }, { ds: 'sarah_personal', dp: true, dt: false, du: 'tasteofhome', dut: true, dd: true, cs: 'sarah_personal', cp: true, cu: 'tasteofhome', cd: true, hasAt: false });
    const dossierQ = dualSql.calls.find((c) => c.sql.includes('dom_owner_prof'))?.sql || '';
    assert.ok(dossierQ.includes("'^www\\.'") && dossierQ.includes("NOT IN ('unverified', 'shared_host_rejected')"));

    const linklessSql = createMockSql((q) => (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')
      ? [{ pin_id: '700000000003', pinner_username: 'sarah_personal', is_linkless: true, clean_domain: null, domain: '' }]
      : []));
    const linklessDossier = await fetchUniversalPinDossier({ sql: linklessSql, pinId: '700000000003', workspaceId: 1 });
    assert.equal(Object.keys(linklessDossier.domain_summary).length, 12);
    assert.equal(linklessDossier.creator_summary.saved_by_username, 'sarah_personal');

    const sharedSql = createMockSql((q) => (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')
      ? [{ pin_id: '700000000002', pinner_username: 'affiliate_cur', clean_domain: 'amazon.com', is_linkless: false, metadata: { domain_official_user: { username: 'amazon', full_name: 'Amazon', follower_count: 2000000, is_verified_merchant: true } } }]
      : []));
    const sharedDossier = await fetchUniversalPinDossier({ sql: sharedSql, pinId: '700000000002', workspaceId: 1 });
    assert.deepEqual({ sh: sharedDossier.domain_summary.is_shared_host, do: sharedDossier.domain_summary.official_domain_owner, co: sharedDossier.creator_summary.official_domain_owner, d: sharedDossier.domain_summary.has_distinct_official_domain_owner }, { sh: true, do: null, co: null, d: false });

    const missingSync = await withStubbedFetch(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }), () => resolveLivePinForSync('700000000099', { mode: 'repins' }));
    assert.equal(missingSync.ok, false);
    assert.equal(/pidgets/i.test(String(missingSync.error || '')), false);

    const env = {};
    const routeSql = createMockSql((q) => (q.includes('WITH visible_links') ? [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }] : []));
    const app = makeTestApp({ sql: routeSql, env });
    const mountedRoutes = new Set();
    app.addHook('onRoute', (r) => { for (const m of (Array.isArray(r.method) ? r.method : [r.method])) if (m !== 'HEAD') mountedRoutes.add(`${m} ${r.url}`); });
    try {
      await app.ready();
      const apiRoutes = [...mountedRoutes].filter((k) => k.includes(' /api/'));
      assert.equal(mountedRoutes.has('GET /api/workspaces'), true);
      assert.equal(apiRoutes.some((r) => r.includes('/api/internal/db-bridge')), false);
      assert.equal(mountedRoutes.has('POST /api/pins/:pin_id/related-pins/track-batch'), false);
      assert.equal(mountedRoutes.has('POST /api/pins/:pin_id/related-pins/hydrate'), false);
      assert.equal(mountedRoutes.has('POST /api/pins/:pin_id/related-pins/crawl'), false);
      assert.equal(mountedRoutes.has('POST /api/related-pins/extract'), true);
      assert.equal(mountedRoutes.has('POST /api/newborn/fleet-dispatch'), false);
      assert.equal(mountedRoutes.has('GET /api/keywords/trends/popular-pins'), false);
      await tripPinterestCircuitBreaker(env, 'cb test', 60, 'pidgets');
      const cbRes = await app.inject({ method: 'POST', url: '/api/pins/700000000001/sync', headers: WS_HEADERS(1), payload: { mode: 'repins' } });
      assert.equal(cbRes.statusCode, 429);
      assert.equal(/pidgets/i.test(String(cbRes.json().message || '')), false);
    } finally {
      await resetPinterestCircuitBreakerForTest('pidgets');
      await app.close();
    }
  });
});
