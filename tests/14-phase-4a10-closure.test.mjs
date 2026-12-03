/**
 * Phase 4A.10 Surgical Class-Wide Closure Regression Suite (`tests/14-phase-4a10-closure.test.mjs`)
 *
 * Proves complete bug-class closure for every remaining audit finding from `0ed542e6-edf6-4a8e-8560-47872cae2fe7`:
 *   - Suite 1 (`REM-P1-1`, `REM-P2-2`): Single-truth creator target resolution across CRUD/sync/boards/analytics/folders,
 *     presence-aware empty/null scalar ID rejection, `mode: 'filter'` SQL workspace guard, and downstream service non-swapping.
 *   - Suite 2 (`REM-P1-2`, `REM-P2-3`, `NEW-P2-3`): Universal non-primitive scalar immunity (`toString`/`valueOf`/`Symbol.toPrimitive`),
 *     `__proto__`/`constructor`/`prototype` gadget blocking, and route-level `app.inject()` URL key sanitization.
 *   - Suite 3 (`REM-P1-3`, `REM-P2-4`, `REM-P2-5`, `REM-P3-4`): Stateful write-then-read "Store Raw / Decode Strictly 1x" across
 *     Newborn Clusters (`build`/`GET`/`enrich`), Visual Search (fresh/L1/DB), Trends (`POST`/`GET`), Related Interests, Annotations Intel,
 *     Idea Intelligence, Creator Seeds & Boards, Pin Dossier SERP/Ranking keywords, SERP Compare, and Folder reads/dispatch.
 *   - Suite 4 (`REM-P2-1`, `REM-P3-1..3`, `REM-P3-5`, `NEW-P3-7`): Explicit body/alias validation on `DELETE /api/newborn/runs` and
 *     Newborn rule profiles, `matchesTargetBoard` edge cases, live `pinterestFetch` + `NewbornCookieRouter` wire-header assertions,
 *     and AST hygiene hardening (`NULLIF`, `pg_catalog`, `CAST(#>>'{}' AS jsonb)`, destructured `globalThis.process`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as acorn from 'acorn';
import {
  TEST_API_KEY,
  makeTestApp,
  createMockSql,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';
import { sanitizeForJsonb } from '../src/utils.mjs';
import { sanitizeWireMetadata } from '../src/domain/wire-sanitizer.mjs';
import { normalizeMetadata } from '../src/modules/pins/dossier-normalizers.mjs';
import { resolveLocalCompetitorId } from '../src/modules/creators/competitors-seeds-repo.mjs';
import { listCompetitorAccountPins } from '../src/modules/creators/creator-pins-list.mjs';
import { getCompetitorBoards } from '../src/modules/creators/boards-read-and-detail.mjs';
import { getCompetitorDetail } from '../src/modules/creators/creator-detail-service.mjs';
import { bulkEnrollTrackedPins } from '../src/modules/creators/tracked-pins-service.mjs';
import { getOrSyncBoardDetail } from '../src/modules/creators/boards-detail.mjs';
import { clearInterestVolumeCaches } from '../src/modules/keywords/trends-interest.mjs';
import { matchesTargetBoard } from '../scripts/lib/creator-board-matcher.mjs';
import { isBaseSearchBoardsUrl } from '../src/core/pinterest/client-transport.mjs';
import { pinterestFetch } from '../src/core/pinterest/client.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { inspectTestFileAstHygiene, inspectRuntimeRawJsonbHygiene } from '../scripts/lib/dag-ast-hygiene.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

const WS_HEADERS = (wid = 2, extra = {}) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json',
  ...extra
});

const DBL = 'AT&amp;amp;T &amp;lt;script&amp;gt; &#x26;#x27;';
const ONCE = 'AT&amp;T &lt;script&gt; &#x27;';
const unwrapJsonb = (v) => {
  const raw = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
};

// ---------------------------------------------------------------------------
// Suite 1: Class A — Single-Truth Creator Target Resolution, Presence-Aware IDs
//          & `mode: 'filter'` SQL Tenant Guard (`REM-P1-1`, `REM-P2-2`)
// ---------------------------------------------------------------------------
describe('14. Phase 4A.10 Suite 1 — Single-Truth Creator Targets, Presence-Aware IDs & SQL Filter Guard (REM-P1-1, REM-P2-2)', () => {
  it('REM-P1-1 & REM-P2-2: blocks owned-ID + foreign-username mismatch (400), foreign-ID first (404), and empty/null explicit IDs (400) across creator & folder routes', async () => {
    let writeCount = 0;
    let deleteCount = 0;
    let unscopedSeedDelete = 0;
    let outboundDispatch = 0;

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        if (fid === 20 && wid === 2) return [{ id: 20, workspace_id: 2, name: 'WS2 Campaign', metadata: {} }];
        return [];
      }
      if (/WITH creator_workspaces/i.test(q)) {
        const cid = Number(vals[0]);
        const wid = Number(vals[vals.length - 1]);
        if (cid === 201 && wid === 2) return [{ owned: true, other_workspace_count: 0 }];
        if (cid === 101 && wid === 1) return [{ owned: true, other_workspace_count: 0 }];
        if (cid === 101 && wid === 2) return [{ owned: false, other_workspace_count: 1 }];
        return [{ owned: false, other_workspace_count: 0 }];
      }
      if (/SELECT id, username FROM competitor_profiles WHERE id =/i.test(q)) {
        const id = Number(vals[0]);
        if (id === 201) return [{ id: 201, username: 'ws2_chef' }];
        if (id === 101) return [{ id: 101, username: 'ws1_secret' }];
        return [];
      }
      if (/SELECT id, username FROM competitor_profiles WHERE LOWER\(username\)/i.test(q)) {
        const u = String(vals[0] || '').toLowerCase();
        if (u === 'ws2_chef') return [{ id: 201, username: 'ws2_chef' }];
        if (u === 'ws1_secret') return [{ id: 101, username: 'ws1_secret' }];
        return [];
      }
      if (/DELETE FROM competitor_seed_pins/i.test(q)) {
        deleteCount++;
        if (!/WHERE id =/i.test(q) && !/competitor_id/i.test(q)) unscopedSeedDelete++;
        return [];
      }
      if (/DELETE FROM (competitor_profiles|folder_competitor_items|competitor_snapshots|workspace_creator_tracked_pins)/i.test(q)) {
        deleteCount++;
        return [];
      }
      if (/INSERT INTO (folder_competitor_items|workspace_creator_tracked_pins)|UPDATE competitor_profiles/i.test(q)) {
        writeCount++;
        return [];
      }
      return [];
    });

    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async () => {
        outboundDispatch++;
        return new Response(null, { status: 204 });
      }, async () => {
        // 1. Owned ID (201 = ws2_chef) + foreign username ('ws1_secret') -> 400 across ALL creator & folder routes
        const mismatchCases = [
          { method: 'GET', url: '/api/creators/all-pins?competitor_id=201&username=ws1_secret' },
          { method: 'GET', url: '/api/creators/boards?competitor_id=201&username=ws1_secret' },
          { method: 'GET', url: '/api/creators/detail?competitor_id=201&username=ws1_secret' },
          { method: 'GET', url: '/api/creators/pins?competitor_id=201&username=ws1_secret' },
          { method: 'GET', url: '/api/creators/tracked-pins?competitor_id=201&username=ws1_secret' },
          { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret', mode: 'filter' }) },
          { method: 'POST', url: '/api/creators/status', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret', is_active: false }) },
          { method: 'POST', url: '/api/creators/sync', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret', execution_mode: 'fleet' }) },
          { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret', execution_mode: 'fleet' }) },
          { method: 'DELETE', url: '/api/creators', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret' }) },
          { method: 'DELETE', url: '/api/creators?competitor_id=201', payload: JSON.stringify({ username: 'ws1_secret' }) },
          { method: 'POST', url: '/api/folders/20/creators', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret' }) },
          { method: 'DELETE', url: '/api/folders/20/creators', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret' }) }
        ];
        for (const req of mismatchCases) {
          const r = await app.inject({ ...req, headers: WS_HEADERS(2) });
          assert.equal(r.statusCode, 400, `Expected 400 on ID/username mismatch for ${req.method} ${req.url}, got ${r.statusCode}: ${r.body}`);
        }

        // 2. Foreign ID (101 = ws1_secret) + owned username ('ws2_chef') -> 404 BEFORE handle check
        const foreignCases = [
          { method: 'GET', url: '/api/creators/all-pins?competitor_id=101&username=ws2_chef' },
          { method: 'GET', url: '/api/creators/boards?competitor_id=101&username=ws2_chef' },
          { method: 'GET', url: '/api/creators/detail?competitor_id=101&username=ws2_chef' },
          { method: 'POST', url: '/api/creators/status', payload: JSON.stringify({ competitor_id: 101, username: 'ws2_chef', is_active: false }) },
          { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: JSON.stringify({ competitor_id: 101, username: 'ws2_chef', mode: 'filter' }) },
          { method: 'DELETE', url: '/api/creators', payload: JSON.stringify({ competitor_id: 101, username: 'ws2_chef' }) },
          { method: 'POST', url: '/api/folders/20/creators', payload: JSON.stringify({ competitor_id: 101, username: 'ws2_chef' }) },
          { method: 'DELETE', url: '/api/folders/20/creators', payload: JSON.stringify({ competitor_id: 101, username: 'ws2_chef' }) }
        ];
        for (const req of foreignCases) {
          const r = await app.inject({ ...req, headers: WS_HEADERS(2) });
          assert.equal(r.statusCode, 404, `Expected 404 on foreign ID for ${req.method} ${req.url}, got ${r.statusCode}: ${r.body}`);
        }

        // 3. REM-P2-2: Presence-aware empty/null scalar IDs must return 400 (zero username fallback, zero unscoped queries/deletes)
        const emptyIdCases = [
          { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_id: '', username: 'ws2_chef' }) },
          { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_id: null, username: 'ws2_chef' }) },
          { method: 'GET', url: '/api/creators/boards?competitor_id=&username=ws2_chef' },
          { method: 'GET', url: '/api/creators/detail?competitor_id=&username=ws2_chef' },
          { method: 'GET', url: '/api/creators/pins?competitor_id=' },
          { method: 'GET', url: '/api/creators/tracked-pins?competitor_id=' },
          { method: 'DELETE', url: '/api/creators/tracked-pins?competitor_id=' },
          { method: 'DELETE', url: '/api/creators/related-pins/seeds?seed_id=' },
          { method: 'DELETE', url: '/api/creators/snapshot', payload: JSON.stringify({ snapshot_id: '' }) },
          { method: 'DELETE', url: '/api/creators', payload: JSON.stringify({ competitor_id: '', username: 'ws2_chef' }) },
          { method: 'POST', url: '/api/folders/20/creators', payload: JSON.stringify({ competitor_id: '', username: 'ws2_chef' }) },
          { method: 'DELETE', url: '/api/folders/20/creators', payload: JSON.stringify({ competitor_id: null, username: 'ws2_chef' }) }
        ];
        for (const req of emptyIdCases) {
          const r = await app.inject({ ...req, headers: WS_HEADERS(2) });
          assert.equal(r.statusCode, 400, `Expected 400 on explicit empty/null ID for ${req.method} ${req.url}, got ${r.statusCode}: ${r.body}`);
        }

        assert.equal(writeCount, 0, 'Zero creator/folder mutations allowed on rejected requests');
        assert.equal(deleteCount, 0, 'Zero deletes allowed on rejected requests');
        assert.equal(unscopedSeedDelete, 0, 'Zero unscoped seed deletes allowed');
        assert.equal(outboundDispatch, 0, 'Zero workflow dispatches allowed on rejected requests');
      });
    } finally {
      await app.close();
    }
  });

  it('REM-P1-1: enforces SQL-level workspace ownership guard inside bulkEnrollTrackedPins(mode: filter) and blocks numeric-ID swapping in downstream creator services', async () => {
    // 1. Direct bulkEnrollTrackedPins(mode: 'filter') SQL tenant guard
    const captured = [];
    const filterSql = createMockSql((q, vals) => {
      captured.push({ sql: q, vals });
      if (/FROM (?:public\.)?competitor_profiles WHERE id =/i.test(q)) {
        return Number(vals[0]) === 101 ? [{ id: 101, username: 'ws1_unowned' }] : [];
      }
      if (/INSERT INTO public\.workspace_creator_tracked_pins/i.test(q)) {
        // Simulate real Postgres evaluating the workspace guard: WS2 cannot enroll unowned creator 101; WS1 can
        const wid = Number(vals[vals.length - 1]);
        return wid === 1 ? [{ pin_id: '900000000001' }] : [];
      }
      return [];
    });

    const ws2Res = await bulkEnrollTrackedPins(filterSql, { workspaceId: 2, competitorId: 101, mode: 'filter' });
    assert.equal(ws2Res.enrolled_count, 0);
    const ws1Res = await bulkEnrollTrackedPins(filterSql, { workspaceId: 1, competitorId: 101, mode: 'filter' });
    assert.equal(ws1Res.enrolled_count, 1);

    const insertSql = captured.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql))?.sql || '';
    assert.match(insertSql, /EXISTS\s*\(\s*SELECT 1 FROM public\.folder_competitor_items/i, 'mode: filter SQL must enforce folder_competitor_items workspace ownership');
    assert.match(insertSql, /EXISTS\s*\(\s*SELECT 1 FROM public\.workspace_watchlist/i, 'mode: filter SQL must include workspace_watchlist ownership');
    assert.match(insertSql, /NOT EXISTS\s*\(\s*SELECT 1 FROM public\.folder_competitor_items/i, 'mode: filter SQL must preserve unowned WS1 rule');

    // 2. Downstream services MUST NEVER swap explicit numeric competitorId via username / expectedUsername
    const swapSql = createMockSql((q, vals) => {
      if (/SELECT id FROM competitor_profiles WHERE id = .* AND LOWER\(username\) =/i.test(q)) {
        // 201 is ws2_chef, NOT ws1_secret -> empty!
        return (Number(vals[0]) === 201 && String(vals[1]).toLowerCase() === 'ws2_chef') ? [{ id: 201 }] : [];
      }
      if (/SELECT id, username FROM competitor_profiles WHERE id =/i.test(q)) {
        return Number(vals[0]) === 201 ? [{ id: 201, username: 'ws2_chef' }] : [];
      }
      if (/SELECT \* FROM competitor_profiles WHERE id =/i.test(q)) {
        return Number(vals[0]) === 201 ? [{ id: 201, username: 'ws2_chef' }] : [];
      }
      if (/WHERE LOWER\(username\)/i.test(q)) {
        // Trap: if any service ever falls back to username lookup when numeric ID was supplied, this would leak 101!
        return [{ id: 101, username: 'ws1_secret' }];
      }
      return [];
    });

    const resolvedId = await resolveLocalCompetitorId(swapSql, 201, { expectedUsername: 'ws1_secret' });
    assert.equal(resolvedId, null, 'resolveLocalCompetitorId must return null when expectedUsername disagrees with numeric ID');

    const pinsRes = await listCompetitorAccountPins(swapSql, 201, { username: 'ws1_secret', workspaceId: 2 });
    assert.equal(pinsRes.competitor_id ?? null, null, 'listCompetitorAccountPins must never swap numeric ID 201 to 101 via username');
    assert.deepEqual(pinsRes.pins, []);

    const boardsRes = await getCompetitorBoards(swapSql, 201, { username: 'ws1_secret' });
    assert.deepEqual(boardsRes, [], 'getCompetitorBoards must never swap numeric ID 201 to 101 via username');

    await assert.rejects(
      () => getCompetitorDetail(swapSql, 201, { username: 'ws1_secret' }),
      /not found|mismatch/i,
      'getCompetitorDetail must reject explicit numeric ID / username mismatch'
    );
  });
});

// ---------------------------------------------------------------------------
// Suite 2: Class B — Non-Primitive Scalar Immunity, `__proto__` Blocking &
//          Route-Level URL Key Sanitization (`REM-P1-2`, `REM-P2-3`, `NEW-P2-3`)
// ---------------------------------------------------------------------------
describe('14. Phase 4A.10 Suite 2 — Non-Primitive Scalar Immunity, __proto__ Blocking & Route URL Sanitization (REM-P1-2, REM-P2-3, NEW-P2-3)', () => {
  it('REM-P1-2, REM-P2-3 & NEW-P2-3: survives hostile non-primitive scalar IDs, blocks __proto__ gadgets, and strips non-allowlisted URL keys via live app.inject()', async () => {
    const throwingObj = { [Symbol.toPrimitive]() { throw new TypeError('BOOM_PRIMITIVE'); } };
    const hostileVariants = [
      { pinner: { username: { toString: 1, valueOf: 1 } }, canonical_pin_id: { toString: 1, valueOf: 1 }, board: { slug: { toString: 1, valueOf: 1 } } },
      { pinner: { username: { a: 1 } }, canonical_pin_id: { a: 1 }, board: { slug: { a: 1 } }, domain: { a: 1 } },
      { pinner: { username: throwingObj }, canonical_pin_id: throwingObj, board: { slug: throwingObj }, domain: throwingObj },
      {
        ...JSON.parse('{"__proto__":{"is_carousel":true,"utm_link":"https://attacker.example/proto","board_name":"pwned"}}'),
        imageURL: '/rel.jpg',
        destinationURL: '/rel',
        URL: '/rel',
        HREF: 'javascript:alert(1)',
        evil_board_url: '/rel',
        board_url: '/alice/board/'
      }
    ];

    let activeMeta = hostileVariants[0];
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM universal_master_pins/i.test(q)) {
        return [{
          pin_id: '123456789012345',
          title: 'Safe Title',
          description: 'Safe Desc',
          creator_username: activeMeta?.pinner?.username,
          board_name: 'My Board',
          board_slug: activeMeta?.board?.slug,
          clean_domain: activeMeta?.domain || 'safe.example.com',
          image_url: 'https://i.pinimg.com/736x/ok.jpg',
          destination_url: 'https://safe.example.com/post',
          save_count: 100,
          repin_count: 25,
          daily_save_velocity: 10,
          metadata: activeMeta
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      for (let i = 0; i < hostileVariants.length; i++) {
        activeMeta = hostileVariants[i];
        const res = await app.inject({
          method: 'GET',
          url: '/api/pins/123456789012345?refresh=true',
          headers: WS_HEADERS(1)
        });
        assert.equal(res.statusCode, 200, `Variant #${i} must return 200 (never 500 TypeError): ${res.body}`);
        const bodyText = res.body;
        assert.equal(bodyText.includes('[object Object]'), false, `Variant #${i} must not emit "[object Object]"`);
        const json = res.json();
        assert.equal(json.pillar_1_creator_context?.creator_url || '', '', `Variant #${i} creator_url must not leak coerced object`);
        if (i === 3) {
          assert.notEqual(json.creative?.is_carousel, true, '__proto__ must not smuggle is_carousel: true');
          assert.equal(json.creative?.metadata?.is_carousel, undefined, '__proto__ must not smuggle metadata.is_carousel');
          assert.equal(json.creative?.metadata?.utm_link, undefined, '__proto__ must not smuggle utm_link');
          assert.equal(json.creative?.metadata?.imageURL, undefined, 'NEW-P2-3: relative imageURL must be stripped');
          assert.equal(json.creative?.metadata?.destinationURL, undefined, 'NEW-P2-3: relative destinationURL must be stripped');
          assert.equal(json.creative?.metadata?.URL, undefined, 'NEW-P2-3: relative URL must be stripped');
          assert.equal(json.creative?.metadata?.HREF, undefined, 'NEW-P2-3: javascript HREF must be stripped');
          assert.equal(json.creative?.metadata?.evil_board_url, undefined, 'NEW-P2-3: evil_board_url relative path must be stripped');
          assert.equal(json.creative?.metadata?.board_url, '/alice/board/', 'NEW-P2-3: allowlisted board_url must be preserved');
        }
      }
    } finally {
      await app.close();
    }

    // Direct L0 / normalizer / JSONB __proto__ & null-byte smuggling checks
    const protoParsed = JSON.parse('{"__proto__":{"polluted":1},"constructor":{"x":1},"prototype":{"y":1},"ok":"yes"}');
    const normMeta = normalizeMetadata(protoParsed);
    assert.equal(Object.prototype.hasOwnProperty.call(normMeta, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(normMeta, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(normMeta, 'prototype'), false);
    assert.equal(normMeta.ok, 'yes');

    const nullByteProto = { '__\u0000proto__': { evil: true }, ok: 'clean' };
    const cleanJsonb = sanitizeForJsonb(nullByteProto);
    assert.equal(Object.prototype.hasOwnProperty.call(cleanJsonb, '__proto__'), false);
    assert.equal(cleanJsonb.ok, 'clean');

    const cleanWire = sanitizeWireMetadata({
      username: { toString: 1, valueOf: 1 },
      board_slug: { a: 1 },
      canonical_pin_id: throwingObj,
      entity_id: { a: 1 },
      pin_id: { toString: 1, valueOf: 1 },
      domain: { a: 1 }
    });
    assert.deepEqual(cleanWire, {}, 'STRICT_SCALAR_ID_KEY_RE must drop all non-primitive scalar identifier objects');
  });
});

// ---------------------------------------------------------------------------
// Suite 3: Class C — Stateful Write-Then-Read "Store Raw / Decode Strictly 1x"
//          (`REM-P1-3`, `REM-P2-4`, `REM-P2-5`, `REM-P3-4`)
// ---------------------------------------------------------------------------
describe('14. Phase 4A.10 Suite 3 — Store Raw / Decode Strictly 1x Across All Write-Then-Read Cycles (REM-P1-3, REM-P2-4, REM-P2-5, REM-P3-4)', () => {
  it('REM-P1-3: Newborn clusters (build -> GET -> enrich -> GET) persist RAW and emit exact 1x decoded text on every response', async () => {
    clearInterestVolumeCaches();
    let storedCluster = null;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM trends_cache/i.test(q)) return [];
      if (/INSERT INTO newborn_keyword_clusters/i.test(q)) {
        storedCluster = {
          id: 777,
          workspace_id: Number(vals[11] || 1),
          folder_id: vals[12] ?? null,
          seed_keyword: vals[0],
          country: vals[1],
          l1_interest: vals[2],
          include_terms: unwrapJsonb(vals[3]),
          exclude_terms: unwrapJsonb(vals[4]),
          idea_page: unwrapJsonb(vals[5]),
          keywords: unwrapJsonb(vals[6]),
          discovered_accounts: unwrapJsonb(vals[7]),
          keyword_count: Number(vals[8] || 0),
          enriched_count: Number(vals[9] || 0),
          status: 'ready',
          last_run_id: null,
          metadata: unwrapJsonb(vals[10]),
          created_at: new Date().toISOString()
        };
        return [{ id: 777, created_at: storedCluster.created_at }];
      }
      if (/SELECT \* FROM newborn_keyword_clusters/i.test(q)) {
        return storedCluster ? [structuredClone(storedCluster)] : [];
      }
      if (/UPDATE newborn_keyword_clusters/i.test(q)) {
        storedCluster.idea_page = unwrapJsonb(vals[0]);
        storedCluster.keywords = unwrapJsonb(vals[1]);
        storedCluster.keyword_count = Number(vals[2] || 0);
        storedCluster.enriched_count = Number(vals[3] || 0);
        storedCluster.metadata = unwrapJsonb(vals[4]);
        return [];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        if (u.includes('latest_available_date')) {
          return new Response(JSON.stringify({ latest_available_date: '2026-11-01' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('top_trends_filtered')) {
          return new Response(JSON.stringify({ values: [{ term: `autumn ${DBL}`, wow_change: { value: 0.4 } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('TypeaheadResource') || u.includes('AdvancedTypeaheadResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                items: [
                  { type: 'query', query: `autumn ${DBL} decor`, label: `autumn ${DBL} decor` },
                  { type: 'user', username: 'chef_acc', full_name: DBL, image_small_url: 'https://i.pinimg.com/75x75/a.jpg' }
                ]
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('InterestResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                id: '912345',
                key: 'autumn',
                url_name: 'autumn',
                internal_search_count: 50000,
                seo_breadcrumbs: [{ name: DBL }],
                seo_related_interests: [{ name: `autumn ${DBL} crafts`, key: `autumn ${DBL} crafts`, id: '912346', url: '/ideas/autumn/912346/' }],
                ideas_klp_pivots: [{ pivot_display_text: DBL, pivot_full_name: `autumn ${DBL} pivot`, pivot_url: '/ideas/autumn-pivot/912347/' }]
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        const buildRes = await app.inject({
          method: 'POST',
          url: '/api/newborn/cluster/build',
          headers: WS_HEADERS(1),
          payload: JSON.stringify({ seed_keyword: 'autumn', country: 'US' })
        });
        assert.equal(buildRes.statusCode, 200, buildRes.body);
        const built = buildRes.json().cluster;

        // Verify RAW DB storage
        assert.ok(storedCluster, 'Cluster must be persisted to newborn_keyword_clusters');
        assert.equal(storedCluster.discovered_accounts[0].full_name, DBL, 'DB must store RAW account full_name');
        assert.equal(storedCluster.idea_page.seo_breadcrumbs[0], DBL, 'DB must store RAW seo_breadcrumbs');
        assert.equal(storedCluster.idea_page.ideas_pivots[0].label, DBL, 'DB must store RAW ideas_pivots label');

        // Verify exact 1x on build, GET /:id, enrich, and post-enrich GET /:id
        const get1Res = await app.inject({ method: 'GET', url: '/api/newborn/clusters/777', headers: WS_HEADERS(1) });
        assert.equal(get1Res.statusCode, 200);
        const enrichRes = await app.inject({
          method: 'POST',
          url: '/api/newborn/cluster/enrich',
          headers: WS_HEADERS(1),
          payload: JSON.stringify({ cluster_id: 777, batch_limit: 5 })
        });
        assert.equal(enrichRes.statusCode, 200, enrichRes.body);
        const get2Res = await app.inject({ method: 'GET', url: '/api/newborn/clusters/777', headers: WS_HEADERS(1) });
        assert.equal(get2Res.statusCode, 200);

        for (const [label, c] of [
          ['build', built],
          ['GET-1', get1Res.json().cluster],
          ['enrich', enrichRes.json().cluster],
          ['GET-2', get2Res.json().cluster]
        ]) {
          assert.equal(c.discovered_accounts[0].full_name, ONCE, `${label}: discovered_accounts[0].full_name must be 1x decoded`);
          assert.equal(c.idea_page.seo_breadcrumbs[0], ONCE, `${label}: idea_page.seo_breadcrumbs[0] must be 1x decoded`);
          assert.equal(c.idea_page.ideas_pivots[0].label, ONCE, `${label}: idea_page.ideas_pivots[0].label must be 1x decoded`);
          const relKw = c.keywords.find((k) => k.keyword.includes('crafts'));
          const pivKw = c.keywords.find((k) => k.keyword.includes('pivot'));
          assert.ok(relKw, `${label}: related_interest keyword present`);
          assert.ok(pivKw, `${label}: idea_pivot keyword present`);
          assert.equal(relKw.keyword, `autumn ${ONCE.toLowerCase()} crafts`, `${label}: related_interest must be 1x decoded`);
          assert.equal(pivKw.keyword, `autumn ${ONCE.toLowerCase()} pivot`, `${label}: idea_pivot must be 1x decoded`);
        }
      });
    } finally {
      await app.close();
    }
  });

  it('REM-P1-3, REM-P2-5 & REM-P3-4: Visual Search (fresh/L1/DB), Trends (POST->GET + REM-P3-4), Related Interests, Annotations Intel & Idea Intelligence all emit exact 1x', async () => {
    clearInterestVolumeCaches();
    const visualDbCache = new Map();
    let storedPopularPins = [];
    let storedTrendsCache = null;

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM pin_visual_search_cache/i.test(q)) {
        const hit = visualDbCache.get(String(vals[0]));
        return hit ? [{ matches: structuredClone(hit), updated_at: new Date().toISOString() }] : [];
      }
      if (/INSERT INTO pin_visual_search_cache/i.test(q)) {
        visualDbCache.set(String(vals[0]), structuredClone(unwrapJsonb(vals[1])));
        return [];
      }
      if (/FROM universal_master_pins/i.test(q)) {
        const pid = String(vals[0] || '');
        return [{
          pin_id: pid || '980000000001',
          title: DBL,
          image_url: 'https://i.pinimg.com/736x/seed.jpg',
          domain: 'shop.example.com',
          clean_domain: 'shop.example.com',
          save_count: 42,
          visual_annotations: [DBL],
          metadata: { annotations_with_links: { [DBL]: '/ideas/test/9001/' } }
        }];
      }
      if (/UPDATE tracked_keywords[\s\S]*SET popular_pins/i.test(q)) {
        storedPopularPins = structuredClone(unwrapJsonb(vals[0]));
        return [];
      }
      if (/FROM tracked_keywords/i.test(q) && /popular_pins/i.test(q)) {
        return [{
          id: 55,
          popular_pins: [
            null,
            123,
            'https://junk.example.com/str',
            ['nested-junk'],
            ...structuredClone(storedPopularPins),
            { pin_id: '980000000777', title: DBL, image_url: 'https://i.pinimg.com/736x/p.jpg', link: '/relative/bad' }
          ]
        }];
      }
      if (/FROM trends_cache/i.test(q)) {
        return storedTrendsCache ? [{ payload: structuredClone(storedTrendsCache), expires_at: new Date(Date.now() + 60000).toISOString() }] : [];
      }
      if (/INSERT INTO trends_cache/i.test(q)) {
        storedTrendsCache = structuredClone(unwrapJsonb(vals[3]));
        return [];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        if (u.includes('VisualLiveSearchResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                results: [{
                  type: 'pin',
                  id: '980000000099',
                  title: DBL,
                  images: { '736x': { url: 'https://i.pinimg.com/736x/match.jpg' } },
                  link: 'https://shop.example.com/match'
                }]
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('BaseSearchResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                results: [{
                  type: 'pin',
                  id: '980000000111',
                  title: DBL,
                  images: { '736x': { url: 'https://i.pinimg.com/736x/pop.jpg' } },
                  link: 'https://shop.example.com/pop'
                }]
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('InterestResource')) {
          const isMain = u.includes('cozy-decor');
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                id: isMain ? '888888' : '888889',
                key: isMain ? 'cozy-decor' : DBL,
                url_name: isMain ? 'cozy-decor' : 'att-decor',
                internal_search_count: 12000,
                seo_breadcrumbs: [{ name: DBL }],
                seo_related_interests: [{ name: DBL, key: DBL, id: '888889', url: '/ideas/cozy/888889/' }],
                ideas_klp_pivots: [{ pivot_display_text: DBL, pivot_full_name: DBL, pivot_url: '/ideas/cozy-p/888890/' }]
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('prefix_match')) {
          return new Response(JSON.stringify([{ term: 'cozy decor', counts: [20, 40, 60], hasPrediction: false }]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        // 1. Visual Search: fresh -> L1 hit -> DB cache hit (seeded RAW for distinct pin ID)
        const vFresh = await app.inject({ method: 'GET', url: '/api/keywords/visual-search?pin_id=980000000001', headers: WS_HEADERS(1) });
        assert.equal(vFresh.statusCode, 200, vFresh.body);
        assert.equal(vFresh.json().seed_pin.title, ONCE);
        assert.equal(vFresh.json().matches[0].title, ONCE);
        assert.equal(visualDbCache.get('980000000001')[0].title, DBL, 'Visual search DB cache must persist RAW title');

        const vL1 = await app.inject({ method: 'GET', url: '/api/keywords/visual-search?pin_id=980000000001', headers: WS_HEADERS(1) });
        assert.equal(vL1.statusCode, 200);
        assert.equal(vL1.json().cached, true);
        assert.equal(vL1.json().seed_pin.title, ONCE);
        assert.equal(vL1.json().matches[0].title, ONCE);

        visualDbCache.set('980000000002', structuredClone(visualDbCache.get('980000000001')));
        const vDb = await app.inject({ method: 'GET', url: '/api/keywords/visual-search?pin_id=980000000002', headers: WS_HEADERS(1) });
        assert.equal(vDb.statusCode, 200);
        assert.equal(vDb.json().cached, true);
        assert.equal(vDb.json().seed_pin.title, ONCE);
        assert.equal(vDb.json().matches[0].title, ONCE);

        // 2. Trends POST -> GET (including REM-P3-4 non-pin filtering & fallback pin link)
        const tPost = await app.inject({
          method: 'POST',
          url: '/api/keywords/trends',
          headers: WS_HEADERS(1),
          payload: JSON.stringify({ term: 'cozy decor', country: 'US' })
        });
        assert.equal(tPost.statusCode, 200, tPost.body);
        assert.equal(tPost.json().category_tree[0], ONCE);
        assert.equal(tPost.json().ideas_pivots[0].label, ONCE);
        assert.equal(tPost.json().popular_pins[0].title, ONCE);
        assert.equal(storedPopularPins[0].title, DBL, 'tracked_keywords.popular_pins must persist RAW title');

        const tGet = await app.inject({ method: 'GET', url: '/api/keywords/trends?term=cozy+decor&country=US', headers: WS_HEADERS(1) });
        assert.equal(tGet.statusCode, 200, tGet.body);
        const tGetJson = tGet.json();
        assert.equal(tGetJson.category_tree[0], ONCE);
        assert.equal(tGetJson.ideas_pivots[0].label, ONCE);
        assert.equal(tGetJson.popular_pins.length, 2, 'REM-P3-4: non-pin items (null, number, string, array) must be filtered out');
        assert.equal(tGetJson.popular_pins[0].title, ONCE, 'DB-cached popular_pins must decode strictly 1x');
        assert.equal(tGetJson.popular_pins[1].title, ONCE);
        assert.equal(tGetJson.popular_pins[1].link, 'https://www.pinterest.com/pin/980000000777/', 'REM-P3-4: stripped relative link must fall back to canonical pin URL');

        // 3. Related Interests, Annotations Intel & Idea Intelligence (REM-P2-5)
        const relRes = await app.inject({ method: 'GET', url: '/api/keywords/related-interests?q=cozy+decor', headers: WS_HEADERS(1) });
        assert.equal(relRes.statusCode, 200);
        assert.equal(relRes.json().main.breadcrumbs[0], ONCE);
        assert.equal(relRes.json().main.category_tree, ONCE);
        assert.equal(relRes.json().related_interests[0].annotation, ONCE);

        const annRes = await app.inject({ method: 'GET', url: '/api/pins/980000000001/annotations-intel?force=1', headers: WS_HEADERS(1) });
        assert.equal(annRes.statusCode, 200, annRes.body);
        assert.equal(annRes.json().annotations[0].category_tree[0], ONCE);
        assert.equal(annRes.json().annotations[0].category_tree_text, ONCE);

        const ideaRes = await app.inject({ method: 'GET', url: '/api/newborn/idea-intelligence?q=cozy+decor', headers: WS_HEADERS(1) });
        assert.equal(ideaRes.statusCode, 200);
        assert.equal(ideaRes.json().seo_breadcrumbs[0], ONCE);
        assert.equal(ideaRes.json().ideas_pivots[0].label, ONCE);
      });
    } finally {
      await app.close();
    }
  });

  it('REM-P2-4 & REM-P2-5: Creator seeds & boards persist RAW and emit exact 1x across wire reads; Pin Dossier, SERP Compare & Folder reads emit exact 1x', async () => {
    let storedSeed = null;
    let storedBoard = {
      id: 901,
      competitor_id: 201,
      board_id: 'b_raw_1',
      name: DBL,
      url: '/ws2_chef/raw-board/',
      description: DBL,
      pin_count: 10,
      follower_count: 50,
      section_count: 0,
      metadata: { board_vase: [{ text: DBL, link: '/ideas/test/1/' }] },
      total_saves: 100,
      total_repins: 20,
      saves_gain_last_sweep: 5,
      repins_gain_last_sweep: 1
    };

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 201, username: 'ws2_chef' }];
      if (/SELECT id FROM competitor_profiles/i.test(q)) return [{ id: 201 }];
      if (/SELECT \* FROM competitor_profiles WHERE id =/i.test(q)) {
        return [{ id: 201, username: 'ws2_chef', display_name: DBL, bio: DBL, metadata: {} }];
      }
      if (/FROM competitor_board_pins cbp[\s\S]*JOIN universal_master_pins ump/i.test(q)) {
        return [{ pin_id: '980000000555', title: DBL, image_url: 'https://i.pinimg.com/736x/x.jpg', board_name: DBL, save_count: 100 }];
      }
      if (/INSERT INTO competitor_seed_pins/i.test(q)) {
        const recs = unwrapJsonb(vals[0]);
        const rec = Array.isArray(recs) ? recs[0] : recs;
        storedSeed = {
          id: 501,
          competitor_id: 201,
          pin_id: String(rec.pin_id),
          title: rec.title,
          image_url: rec.image_url,
          board_name: rec.board_name,
          is_active: true,
          harvest_count: 0,
          created_at: new Date().toISOString()
        };
        return [{ pin_id: storedSeed.pin_id }];
      }
      if (/FROM competitor_seed_pins/i.test(q)) {
        return storedSeed ? [structuredClone(storedSeed)] : [];
      }
      if (/INSERT INTO competitor_boards/i.test(q)) {
        const meta = unwrapJsonb(vals[8]);
        storedBoard = { ...storedBoard, name: vals[2], description: meta?.description || '', metadata: meta };
        return [];
      }
      if (/FROM competitor_boards/i.test(q)) return [structuredClone(storedBoard)];
      if (/FROM universal_master_pins/i.test(q)) {
        return [{
          pin_id: '980000000555',
          title: DBL,
          description: DBL,
          board_name: DBL,
          creator_username: 'ws2_chef',
          clean_domain: 'shop.example.com',
          image_url: 'https://i.pinimg.com/736x/x.jpg',
          destination_url: 'https://shop.example.com/p',
          save_count: 100,
          metadata: {}
        }];
      }
      if (/FROM keyword_serp_positions ksp[\s\S]*LEFT JOIN tracked_keywords tk/i.test(q)) {
        return [{ keyword_id: 50, keyword_name: DBL, rank_position: 2, is_displaced: false, crawled_at: new Date().toISOString() }];
      }
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords[\s\S]*WHERE id =/i.test(q)) {
        return [{ id: 50, keyword: DBL, category: DBL, is_active: true, last_crawled_at: new Date().toISOString(), metadata: {} }];
      }
      if (/AS keywords_preview[\s\S]*FROM keyword_folders/i.test(q)) {
        return [{
          id: 20, workspace_id: 2, name: DBL, description: DBL, color: '#6366f1', icon: 'folder',
          keyword_count: 1, creator_count: 0, pinned_domain_count: 0, metadata: {},
          keywords_preview: [{ id: 50, keyword: DBL }]
        }];
      }
      if (/FROM keyword_folder_items i[\s\S]*JOIN tracked_keywords tk/i.test(q)) {
        return [{
          folder_item_id: 1, folder_id: 20, keyword_id: 50, notes: DBL, added_at: new Date().toISOString(),
          keyword: DBL, category: DBL, target_pin_count: 50, metadata: {}
        }];
      }
      if (/FROM keyword_folder_items i[\s\S]*JOIN keyword_folders f/i.test(q)) {
        return [{ id: 20, name: DBL, color: '#6366f1', icon: 'folder', workspace_id: 2 }];
      }
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 20, workspace_id: 2, name: DBL, description: DBL, color: '#6366f1', icon: 'folder', metadata: {}, serp_crawl_enabled: true }];
      }
      return [];
    });

    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        if (u.includes('/ws2_chef/raw-board/')) {
          const ssr = {
            initialReduxState: {
              boards: {
                b_raw_1: {
                  id: 'b_raw_1',
                  name: DBL,
                  description: DBL,
                  url: '/ws2_chef/raw-board/',
                  pin_count: 12,
                  follower_count: 55,
                  section_count: 0,
                  board_vase: [{ text: DBL, link: '/ideas/test/1/' }]
                }
              }
            }
          };
          return new Response(`<html><script type="application/json">${JSON.stringify(ssr)}</script></html>`, {
            status: 200,
            headers: { 'content-type': 'text/html' }
          });
        }
        return new Response(null, { status: 204 });
      }, async () => {
        // 1. Creator Seeds write -> read
        const addSeed = await app.inject({
          method: 'POST',
          url: '/api/creators/related-pins/seeds',
          headers: WS_HEADERS(2),
          payload: JSON.stringify({ competitor_id: 201, pin_ids: ['980000000555'] })
        });
        assert.equal(addSeed.statusCode, 200, addSeed.body);
        assert.equal(storedSeed.title, DBL, 'competitor_seed_pins must store RAW title');
        assert.equal(storedSeed.board_name, DBL, 'competitor_seed_pins must store RAW board_name');
        const listSeeds = await app.inject({ method: 'GET', url: '/api/creators/related-pins/seeds?competitor_id=201', headers: WS_HEADERS(2) });
        assert.equal(listSeeds.statusCode, 200);
        assert.equal(listSeeds.json().seeds[0].title, ONCE);
        assert.equal(listSeeds.json().seeds[0].board_name, ONCE);

        // 2. Creator Board write -> board-detail / boards / detail reads
        const syncedBoard = await getOrSyncBoardDetail(sql, 'ws2_chef', 'raw-board', { competitorId: 201, forceRefresh: true });
        assert.equal(syncedBoard.name, ONCE);
        assert.equal(syncedBoard.description, ONCE);
        assert.equal(syncedBoard.board_vase[0].text, ONCE);
        assert.equal(storedBoard.name, DBL, 'competitor_boards must store RAW name');
        assert.equal(storedBoard.metadata.description, DBL, 'competitor_boards must store RAW description');
        assert.equal(storedBoard.metadata.board_vase[0].text, DBL, 'competitor_boards must store RAW board_vase');

        const bdGet = await app.inject({ method: 'GET', url: '/api/creators/board-detail?competitor_id=201&board=raw-board', headers: WS_HEADERS(2) });
        assert.equal(bdGet.statusCode, 200, bdGet.body);
        const bdPayload = bdGet.json().board || bdGet.json();
        assert.equal(bdPayload.name, ONCE);
        assert.equal(bdPayload.description, ONCE);
        assert.equal(bdPayload.board_vase[0].text, ONCE);

        const boardsGet = await app.inject({ method: 'GET', url: '/api/creators/boards?competitor_id=201', headers: WS_HEADERS(2) });
        assert.equal(boardsGet.statusCode, 200);
        assert.equal(boardsGet.json().boards[0].name, ONCE);

        const detailGet = await app.inject({ method: 'GET', url: '/api/creators/detail?competitor_id=201', headers: WS_HEADERS(2) });
        assert.equal(detailGet.statusCode, 200);
        assert.equal(detailGet.json().boards[0].name, ONCE);

        // 3. REM-P2-5: Pin Dossier serp_positions / ranking_keywords, SERP Compare keyword, Folder reads & dispatch-audit
        const pinDossier = await app.inject({ method: 'GET', url: '/api/pins/980000000555?refresh=true', headers: WS_HEADERS(2) });
        assert.equal(pinDossier.statusCode, 200, pinDossier.body);
        assert.equal(pinDossier.json().serp_positions[0].keyword_name, ONCE);
        assert.equal(pinDossier.json().pillar_2_keywords_context.ranking_keywords[0].keyword, ONCE);

        const serpCmp = await app.inject({ method: 'GET', url: '/api/keywords/serp-compare?keyword_id=50', headers: WS_HEADERS(2) });
        assert.equal(serpCmp.statusCode, 200);
        assert.equal(serpCmp.json().keyword.keyword, ONCE);
        assert.equal(serpCmp.json().keyword.category, ONCE);

        const fList = await app.inject({ method: 'GET', url: '/api/folders', headers: WS_HEADERS(2) });
        assert.equal(fList.statusCode, 200);
        assert.equal(fList.json().folders[0].keywords_preview[0].keyword, ONCE);

        const fOne = await app.inject({ method: 'GET', url: '/api/folders/20', headers: WS_HEADERS(2) });
        assert.equal(fOne.statusCode, 200);
        assert.equal(fOne.json().folder.items[0].notes, ONCE);
        assert.equal(fOne.json().folder.items[0].category, ONCE);

        const fByKw = await app.inject({ method: 'GET', url: '/api/folders/by-keyword?keyword_id=50', headers: WS_HEADERS(2) });
        assert.equal(fByKw.statusCode, 200);
        assert.equal(fByKw.json().folders[0].name, ONCE);

        const fAudit = await app.inject({ method: 'POST', url: '/api/folders/20/dispatch-audit', headers: WS_HEADERS(2), payload: '{}' });
        assert.equal(fAudit.statusCode, 200, fAudit.body);
        assert.equal(fAudit.json().folder_name, ONCE);
      });
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Suite 4: Class D — Explicit Body/Alias Validation, Board Matcher, Live
//          Transport Wire Headers & Static AST Hardening (`REM-P2-1`, `REM-P3-1..5`, `NEW-P3-7`)
// ---------------------------------------------------------------------------
describe('14. Phase 4A.10 Suite 4 — Explicit Aliases, Board Matcher, Live Wire Headers & AST Hardening (REM-P2-1, REM-P3-1..3, REM-P3-5, NEW-P3-7)', () => {
  it('REM-P2-1 & REM-P3-1: rejects non-object/null-alias DELETE /api/newborn/runs and conflicting/empty rule profile aliases with 400 (0 deletes / 0 dispatches)', async () => {
    let clearEmptyCalled = 0;
    const deletedSingle = [];
    let outboundDispatches = 0;

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/DELETE FROM newborn_runs[\s\S]*status IN/i.test(q)) { clearEmptyCalled++; return []; }
      if (/SELECT id, status, workspace_id[\s\S]*FROM newborn_runs[\s\S]*WHERE id =/i.test(q)) {
        return Number(vals[0]) === 201 ? [{ id: 201, status: 'completed', workspace_id: 2 }] : [];
      }
      if (/DELETE FROM newborn_runs[\s\S]*WHERE id =/i.test(q)) { deletedSingle.push(Number(vals[0])); return [{ id: Number(vals[0]) }]; }
      if (/FROM newborn_rule_profiles/i.test(q)) {
        const key = String(vals[0]);
        if (key === '201' || key === 'ws2-alpha') return [{ id: 201, workspace_id: 2, slug: 'ws2-alpha', name: 'Alpha', is_default: false, is_active: true, folder_id: null }];
        if (key === '202' || key === 'ws2-beta') return [{ id: 202, workspace_id: 2, slug: 'ws2-beta', name: 'Beta', is_default: false, is_active: true, folder_id: null }];
        return [];
      }
      return [];
    });

    // Intentionally OMIT GITHUB_TOKEN to prove REM-P3-1 returns 400 BEFORE 503 GITHUB_TOKEN_MISSING
    const app = makeTestApp({ sql, env: {} });
    try {
      await withMockedGlobalFetch(async () => {
        outboundDispatches++;
        return new Response(null, { status: 204 });
      }, async () => {
        // REM-P2-1: Non-plain-object bodies, null folderId without run target, and conflicting run_id/runId -> 400
        for (const payload of [
          JSON.stringify({ folderId: null }),
          JSON.stringify({ folder_id: null, folderId: null }),
          JSON.stringify([201]),
          JSON.stringify(123),
          'null',
          JSON.stringify({ run_id: 201, runId: 202 })
        ]) {
          const r = await app.inject({ method: 'DELETE', url: '/api/newborn/runs', headers: WS_HEADERS(2), payload });
          assert.equal(r.statusCode, 400, `DELETE /api/newborn/runs with ${payload} must return 400, got ${r.statusCode}`);
        }
        assert.equal(clearEmptyCalled, 0, 'Rejected DELETE /api/newborn/runs must NEVER call clearFailedAndEmptyNewbornRuns');
        assert.deepEqual(deletedSingle, [], 'Rejected DELETE /api/newborn/runs must NEVER delete runs');

        // Explicit run_id + ambient folderId: null -> 200 targeted delete of 201 only
        const targeted = await app.inject({
          method: 'DELETE',
          url: '/api/newborn/runs',
          headers: WS_HEADERS(2),
          payload: JSON.stringify({ run_id: 201, folderId: null })
        });
        assert.equal(targeted.statusCode, 200, targeted.body);
        assert.deepEqual(deletedSingle, [201]);
        assert.equal(clearEmptyCalled, 0);

        // REM-P3-1: Rule profile same-category conflicts, empty/null aliases, and settings-vs-top-level conflicts -> 400 before 503
        const badProfileCases = [
          { method: 'POST', url: '/api/newborn/fleet-dispatch', payload: JSON.stringify({ profile_id: 201, profileId: 202 }) },
          { method: 'POST', url: '/api/newborn/fleet-dispatch', payload: JSON.stringify({ profile: 'ws2-alpha', rule_profile: 'ws2-beta' }) },
          { method: 'POST', url: '/api/newborn/fleet-dispatch', payload: JSON.stringify({ profile_id: '', profile: 'ws2-alpha' }) },
          { method: 'POST', url: '/api/newborn/fleet-dispatch', payload: JSON.stringify({ profile_id: null }) },
          { method: 'PUT', url: '/api/newborn/settings', payload: JSON.stringify({ profile_id: 201, settings: { default_profile_id: 202 } }) }
        ];
        for (const req of badProfileCases) {
          const r = await app.inject({ ...req, headers: WS_HEADERS(2) });
          assert.equal(r.statusCode, 400, `${req.method} ${req.url} ${req.payload} must return 400 before 503, got ${r.statusCode}`);
        }
        assert.equal(outboundDispatches, 0);
      });
    } finally {
      await app.close();
    }
  });

  it('REM-P3-2, REM-P3-3, NEW-P3-7 & REM-P3-5: hardens matchesTargetBoard, proves live zero-cookie wire headers on pinterestFetch & NewbornCookieRouter, and catches new AST bypasses', async () => {
    // 1. REM-P3-2: matchesTargetBoard edge cases
    assert.equal(matchesTargetBoard({ name: 'Dinner Recipes', url: null, username: '' }, '/other_user/dinner-recipes/'), false, 'Empty boardOwner must never match multi-segment URL token');
    assert.equal(matchesTargetBoard({ name: 'Dinner Recipes', url: null, username: 'chef' }, '/chef/dinner-recipes/'), true);
    assert.equal(matchesTargetBoard({ name: 'Dinner', url: '/chef/dinner/' }, '/chef/dinner%25252fextra/'), false, 'Triple-encoded %25252f must be rejected');
    assert.equal(matchesTargetBoard({ name: 'Dinner', url: '/chef/dinner/' }, 'https://www.pinterest.com/other/../chef/dinner/'), false, 'Pre-URL dot-segments in full URL must be rejected');
    assert.equal(matchesTargetBoard({ name: 'Dinner', url: '/chef/dinner/' }, 'https://www.pinterest.com/chef/%2e%2e/chef/dinner/'), false, 'Encoded %2e%2e dot-segments must be rejected');
    assert.equal(matchesTargetBoard({ name: 'Tel: Numbers', url: '/chef/tel-numbers/' }, 'Tel: Numbers'), true, 'Plain title "Tel: Numbers" must match');
    assert.equal(matchesTargetBoard({ name: 'Urn: Garden Planters', url: '/chef/urn-planters/' }, 'Urn: Garden Planters'), true, 'Plain title "Urn: Garden Planters" must match');
    assert.equal(matchesTargetBoard({ name: 'Http: Status Codes', url: '/chef/http-codes/' }, 'Http: Status Codes'), true, 'Plain title "Http: Status Codes" must match');

    // 2. REM-P3-3 + NEW-P3-7: isBaseSearchBoardsUrl + LIVE pinterestFetch & NewbornCookieRouter wire-header assertions
    const malformedWsUrl = 'https://www.pinterest.com/resource/BaseSearchResource/get/?bad=%ZZ&data=%7B%22options%22%3A%7B%22scope%22%09:%0A%22boards%22%7D%7D';
    const fragBoardsUrl = 'https://www.pinterest.com/resource/BaseSearchResource/get/?q=dinner&scope=boards#frag';
    const pinsSearchUrl = 'https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%22options%22%3A%7B%22scope%22%3A%22pins%22%7D%7D';
    assert.equal(isBaseSearchBoardsUrl(malformedWsUrl), true);
    assert.equal(isBaseSearchBoardsUrl(fragBoardsUrl), true);
    assert.equal(isBaseSearchBoardsUrl(pinsSearchUrl), false);

    const wireHeadersSeen = [];
    const mockWireFetch = async (url, init) => {
      const h = new Headers(init?.headers || {});
      wireHeadersSeen.push({
        url: String(url),
        cookie: h.get('cookie'),
        csrf: h.get('x-csrftoken')
      });
      return new Response(JSON.stringify({ resource_response: { data: { results: [] } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    const secretCookie = '_pinterest_sess=secret_session_value; csrftoken=tok123456; _auth=1';
    await withMockedGlobalFetch(mockWireFetch, async () => {
      await pinterestFetch(malformedWsUrl, { zone: 'AUTH_COOKIE', cookie: secretCookie, headers: { Cookie: secretCookie, 'X-CSRFToken': 'tok123456' } });
      await pinterestFetch(fragBoardsUrl, { zone: 'AUTH_COOKIE', cookie: secretCookie, headers: { Cookie: secretCookie, 'X-CSRFToken': 'tok123456' } });
      await pinterestFetch(pinsSearchUrl, { zone: 'AUTH_COOKIE', cookie: secretCookie, headers: { Cookie: secretCookie, 'X-CSRFToken': 'tok123456' } });
    });

    assert.equal(wireHeadersSeen[0].cookie, null, 'pinterestFetch must strip Cookie on malformed-%ZZ + %09/%0a scope=boards');
    assert.equal(wireHeadersSeen[0].csrf, null, 'pinterestFetch must strip X-CSRFToken on scope=boards');
    assert.equal(wireHeadersSeen[1].cookie, null, 'pinterestFetch must strip Cookie on scope=boards#frag');
    assert.equal(wireHeadersSeen[1].csrf, null, 'pinterestFetch must strip X-CSRFToken on scope=boards#frag');
    assert.ok(wireHeadersSeen[2].cookie?.includes('_pinterest_sess='), 'pinterestFetch must preserve Cookie on scope=pins');

    wireHeadersSeen.length = 0;
    const router = new NewbornCookieRouter({ rawCookie: secretCookie, fetchImpl: mockWireFetch });
    await router.requestJson(malformedWsUrl, { endpointKey: 'pin_search', sourceUrl: '/search/pins/' });
    await router.requestJson(fragBoardsUrl, { endpointKey: 'pin_search', sourceUrl: '/search/pins/' });
    await router.requestJson(pinsSearchUrl, { endpointKey: 'pin_search', sourceUrl: '/search/pins/' });

    assert.equal(wireHeadersSeen[0].cookie, null, 'NewbornCookieRouter must strip Cookie on malformed-%ZZ scope=boards even with AUTH endpointKey');
    assert.equal(wireHeadersSeen[1].cookie, null, 'NewbornCookieRouter must strip Cookie on scope=boards#frag even with AUTH endpointKey');
    assert.ok(wireHeadersSeen[2].cookie?.includes('_pinterest_sess='), 'NewbornCookieRouter must send Cookie on scope=pins');

    // 3. REM-P3-5: Static AST gate catches NULLIF, quoted pg_catalog.jsonb, CAST((col #>> '{}') AS jsonb), and destructured globalThis.process
    const parse = (src) => acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    for (const badSql of [
      'export const f = (sql, x) => sql`SELECT NULLIF(${x}, \'\')::jsonb`;',
      'export const f = (sql, x) => sql`SELECT ${x}::"pg_catalog"."jsonb"`;',
      'export const f = (sql) => sql`SELECT CAST((col #>> \'{}\') AS jsonb) FROM t`;'
    ]) {
      const violations = inspectRuntimeRawJsonbHygiene(parse(badSql), badSql, 'synthetic.mjs');
      assert.ok(violations.length >= 1, `Expected AST JSONB violation for: ${badSql}`);
    }

    for (const badTest of [
      'const { process: p } = globalThis; p.getBuiltinModule(\'fs\');',
      'const { process: { getBuiltinModule: gbm } } = globalThis; gbm(\'fs\');'
    ]) {
      const res = inspectTestFileAstHygiene(parse(badTest), badTest);
      assert.equal(res.hasFsReadViolation, true, `Expected AST fs-read violation for: ${badTest}`);
    }
  });
});
