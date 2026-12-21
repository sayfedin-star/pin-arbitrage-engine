/**
 * tests/helpers/t14-store-raw-creators-and-ast-tests.mjs
 *
 * Extracted behavioral tests for Suite 14 Part 3 (Phase 4A.10 Suites 3B & 4):
 * Creator seeds & boards Store-Raw/Decode-1x, Pin Dossier/SERP Compare/Folder reads,
 * explicit DELETE /api/newborn/runs & rule profile aliases, board matcher hardening,
 * live zero-cookie wire headers, and AST hygiene hardening.
 */

import assert from 'node:assert/strict';
import * as acorn from 'acorn';

import {
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';
import { getOrSyncBoardDetail } from '../../src/modules/creators/boards-detail.mjs';
import { matchesTargetBoard } from '../../src/domain/board-matcher.mjs';
import { COOKIE_ZONES, resolveEffectiveZoneForUrl, resolveUrlCookieZone } from '../../src/core/pinterest/client-transport.mjs';
import { pinterestFetch } from '../../src/core/pinterest/client.mjs';
import { NewbornCookieRouter } from '../../src/modules/newborn/cookie-router.mjs';
import {
  inspectTestFileAstHygiene,
  inspectRuntimeRawJsonbHygiene,
  inspectRuntimeDomXssHygiene,
  inspectRuntimeStrictUtcHygieneForTest
} from '../../scripts/lib/dag-ast-hygiene.mjs';
import {
  WORKSPACES_FIXTURE,
  WS_HEADERS,
  DBL,
  ONCE,
  unwrapJsonb
} from './t14-targets-and-immunity-tests.mjs';

export async function runPhase4A10CreatorsAndFoldersStoreRawTests() {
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
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
    if (/WITH visible_pins/i.test(q)) return [{ pin_id: '980000000555' }];
    if (/SELECT DISTINCT ump\.pin_id/i.test(q)) return [{ pin_id: '980000000555' }];
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
      return [{ id: 201, username: 'ws2_chef', display_name: DBL, bio: DBL, owned: true, other_workspace_count: 0, has_full_sweep: true, metadata: {} }];
    }
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 201, username: 'ws2_chef' }];
    if (/SELECT id FROM competitor_profiles/i.test(q)) return [{ id: 201 }];
    if (/SELECT \* FROM competitor_profiles WHERE id =/i.test(q)) {
      return [{ id: 201, username: 'ws2_chef', display_name: DBL, bio: DBL, has_full_sweep: true, metadata: {} }];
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
    if (/WITH ws_serp AS/i.test(q)) {
      return [{
        serp_json: [{ keyword_id: 50, keyword_name: DBL, rank_position: 2, is_displaced: false, crawled_at: new Date().toISOString() }],
        campaigns_json: [],
        newborn_json: null
      }];
    }
    if (/WITH pin_row AS/i.test(q) || (/FROM universal_master_pins/i.test(q) && !/FROM competitor_boards/i.test(q))) {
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
    if (/FROM competitor_boards/i.test(q)) return [structuredClone(storedBoard)];
    if (/FROM keyword_serp_positions ksp[\s\S]*LEFT JOIN tracked_keywords tk/i.test(q)) {
      return [{ keyword_id: 50, keyword_name: DBL, rank_position: 2, is_displaced: false, crawled_at: new Date().toISOString() }];
    }
    if (/WITH kw_workspaces AS|BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM tracked_keywords[\s\S]*WHERE (?:tk\.)?id =/i.test(q)) {
      return [{ id: 50, keyword: DBL, category: DBL, is_active: true, last_crawled_at: new Date().toISOString(), metadata: {} }];
    }
    if (/AS keywords_preview[\s\S]*FROM keyword_folders/i.test(q)) {
      return [{
        id: 20, workspace_id: 2, source_cluster_id: 77, name: DBL, description: DBL, color: '#6366f1', icon: 'folder',
        keyword_count: 1, creator_count: 0, pinned_domain_count: 0, metadata: {},
        keywords_preview: [{ id: 50, keyword: DBL }]
      }];
    }
    if (/FROM keyword_folder_items i[\s\S]*JOIN tracked_keywords tk/i.test(q)) {
      return [{
        id: 50, keyword_id: 50, folder_item_id: 1, folder_id: 20, notes: DBL, added_at: new Date().toISOString(),
        keyword: DBL, category: DBL, pin_count: 12, target_pin_count: 50, metadata: {}
      }];
    }
    if (/FROM keyword_folder_items i[\s\S]*JOIN keyword_folders f/i.test(q)) {
      return [{ id: 20, name: DBL, color: '#6366f1', icon: 'folder', workspace_id: 2 }];
    }
    if (/FROM keyword_folder_items/i.test(q) && /COUNT\(\*\)/i.test(q) && !/FROM keyword_folders/i.test(q)) return [{ total_cnt: 1, active_cnt: 1 }];
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 20, workspace_id: 2, source_cluster_id: 77, name: DBL, description: DBL, color: '#6366f1', icon: 'folder', metadata: {}, serp_crawl_enabled: true }];
    }
    return [];
  });

  const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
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
      // 1. Retired Creator Seeds routes return 404 NOT_FOUND
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/related-pins/seeds', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, pin_ids: ['980000000555'] }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'GET', url: '/api/creators/related-pins/seeds?competitor_id=201', headers: WS_HEADERS(2) })).statusCode, 404);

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

      // 3. REM-P2-5: Pin Dossier dual_serp.ranking_keywords, SERP Compare keyword, Folder reads & dispatch-audit
      const pinDossier = await app.inject({ method: 'GET', url: '/api/pins/980000000555?refresh=true', headers: WS_HEADERS(2) });
      assert.equal(pinDossier.statusCode, 200, pinDossier.body);
      assert.equal(pinDossier.json().dual_serp.ranking_keywords[0].keyword, ONCE);
      assert.equal(pinDossier.json().serp_positions, undefined);

      const serpCmp = await app.inject({ method: 'GET', url: '/api/keywords/serp-compare?keyword_id=50', headers: WS_HEADERS(2) });
      assert.equal(serpCmp.statusCode, 200);
      assert.equal(serpCmp.json().keyword.keyword, ONCE);
      assert.equal(serpCmp.json().keyword.category, ONCE);

      const fList = await app.inject({ method: 'GET', url: '/api/folders', headers: WS_HEADERS(2) });
      assert.equal(fList.statusCode, 200);
      assert.equal(fList.json().folders[0].keywords_preview[0].keyword, ONCE);

      const fOne = await app.inject({ method: 'GET', url: '/api/folders/20', headers: WS_HEADERS(2) });
      assert.equal(fOne.statusCode, 200);
      assert.equal(fOne.json().folder.name, ONCE);
      assert.equal(fOne.json().folder.description, ONCE);
      assert.equal(fOne.json().folder.source_cluster_id, 77);
      assert.equal('items' in fOne.json().folder, false, 'GET /api/folders/:id must omit folder.items');

      const fSlimKws = await app.inject({ method: 'GET', url: '/api/folders/20/keywords?fields=slim', headers: WS_HEADERS(2) });
      assert.equal(fSlimKws.statusCode, 200, fSlimKws.body);
      assert.deepEqual(fSlimKws.json().keywords, [{ id: 50, keyword: ONCE, pin_count: 12 }]);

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
}

export async function runPhase4A10ExplicitAliasesAndRulesTests() {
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
  const app = await createPooledTestApp({ sql, env: {} });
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

      // REM-P3-1: Same-category alias conflicts & invalid settings return 400 BEFORE 503; retired /api/newborn/fleet-dispatch returns 404
      for (const payload of [
        JSON.stringify({ run_id: 201, runId: 202 }),
        JSON.stringify({ folder_id: 20, folderId: 21 }),
        JSON.stringify({ run_id: '' }),
        JSON.stringify({ settings: [1] })
      ]) {
        const retiredRes = await app.inject({ method: 'POST', url: '/api/newborn/fleet-dispatch', headers: WS_HEADERS(2), payload });
        assert.equal(retiredRes.statusCode, 404);
      }
      const badSettings = await app.inject({
        method: 'PATCH',
        url: '/api/workspaces/settings',
        headers: WS_HEADERS(2),
        payload: JSON.stringify({ settings: [1] })
      });
      assert.equal(badSettings.statusCode, 400, `PATCH /api/workspaces/settings must return 400 before 503, got ${badSettings.statusCode}`);
      assert.equal(outboundDispatches, 0);
    });
  } finally {
    await app.close();
  }
}

export async function runPhase4A10BoardTransportAndAstTests() {
  // 1. REM-P3-2: matchesTargetBoard edge cases
  assert.equal(matchesTargetBoard({ name: 'Dinner Recipes', url: null, username: '' }, '/other_user/dinner-recipes/'), false, 'Empty boardOwner must never match multi-segment URL token');
  assert.equal(matchesTargetBoard({ name: 'Dinner Recipes', url: null, username: 'chef' }, '/chef/dinner-recipes/'), true);
  assert.equal(matchesTargetBoard({ name: 'Dinner', url: '/chef/dinner/' }, '/chef/dinner%25252fextra/'), false, 'Triple-encoded %25252f must be rejected');
  assert.equal(matchesTargetBoard({ name: 'Dinner', url: '/chef/dinner/' }, 'https://www.pinterest.com/other/../chef/dinner/'), false, 'Pre-URL dot-segments in full URL must be rejected');
  assert.equal(matchesTargetBoard({ name: 'Dinner', url: '/chef/dinner/' }, 'https://www.pinterest.com/chef/%2e%2e/chef/dinner/'), false, 'Encoded %2e%2e dot-segments must be rejected');
  assert.equal(matchesTargetBoard({ name: 'Tel: Numbers', url: '/chef/tel-numbers/' }, 'Tel: Numbers'), true, 'Plain title "Tel: Numbers" must match');
  assert.equal(matchesTargetBoard({ name: 'Urn: Garden Planters', url: '/chef/urn-planters/' }, 'Urn: Garden Planters'), true, 'Plain title "Urn: Garden Planters" must match');
  assert.equal(matchesTargetBoard({ name: 'Http: Status Codes', url: '/chef/http-codes/' }, 'Http: Status Codes'), true, 'Plain title "Http: Status Codes" must match');

  // 2. REM-P3-3 + NEW-P3-7: scope=boards zero-cookie routing + LIVE pinterestFetch & NewbornCookieRouter wire-header assertions
  const malformedWsUrl = 'https://www.pinterest.com/resource/BaseSearchResource/get/?bad=%ZZ&data=%7B%22options%22%3A%7B%22scope%22%09:%0A%22boards%22%7D%7D';
  const fragBoardsUrl = 'https://www.pinterest.com/resource/BaseSearchResource/get/?q=dinner&scope=boards#frag';
  const pinsSearchUrl = 'https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%22options%22%3A%7B%22scope%22%3A%22pins%22%7D%7D';
  assert.equal(resolveEffectiveZoneForUrl(malformedWsUrl, 'AUTH_COOKIE'), 'ZERO_COOKIE');
  assert.equal(resolveEffectiveZoneForUrl(fragBoardsUrl, 'AUTH_COOKIE'), 'ZERO_COOKIE');
  assert.equal(resolveUrlCookieZone(pinsSearchUrl, 'search_pins').zone, COOKIE_ZONES.AUTH_SESSION);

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

  // 4. Track E: Acorn AST Strict UTC gate — rejects non-UTC locale date/time & Date.toLocaleString, allows UTC & Number formatting
  for (const badUtc of [
    'export const a = (d) => new Date(d).toLocaleDateString();',
    'export const b = (d) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric" });',
    'export const c = (d) => new Date(d).toLocaleDateString("en-US", { timeZone: "America/New_York" });',
    'export const e = (d) => d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });',
    'export const f = (iso) => { const dt = new Date(iso); return dt.toLocaleString(); };',
    'export const g = (iso) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric" });',
    'export const h = (d) => Date.prototype.toLocaleDateString.call(d, "en-US");'
  ]) {
    const vDirect = inspectRuntimeStrictUtcHygieneForTest(parse(badUtc), 'src/sample.mjs', { code: badUtc });
    const vGate = inspectRuntimeRawJsonbHygiene(parse(badUtc), badUtc, 'src/sample.mjs');
    assert.ok(vDirect.length >= 1 && vGate.length >= 1, `Expected strict UTC AST violation for: ${badUtc}`);
  }
  for (const badUiUtc of [
    'export const html = () => `<span x-text="new Date(x).toLocaleDateString()"></span>`;',
    'export const mixin = () => `render(d) { return new Date(d).toLocaleTimeString("en-US", { hour: "2-digit" }); }`;'
  ]) {
    const vUi = inspectRuntimeDomXssHygiene(parse(badUiUtc), 'src/ui/sample.mjs', { checkHtmlAttr: true, code: badUiUtc });
    assert.ok(vUi.length >= 1, `Expected UI template strict UTC AST violation for: ${badUiUtc}`);
  }
  for (const goodUtc of [
    'export const a = (d) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });',
    'export const b = (d) => new Date(d).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });',
    'export const c = (iso) => { const dt = new Date(iso); return dt.toLocaleString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }); };',
    'export const n1 = (v) => v.toLocaleString("en-US");',
    'export const n2 = (v) => v.toLocaleString();',
    'export const n3 = (v) => v.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });',
    'export function s1() { const x = new Date(); return x.toISOString(); } export function s2(x) { return x.toLocaleString("en-US"); }'
  ]) {
    const vDirect = inspectRuntimeStrictUtcHygieneForTest(parse(goodUtc), 'src/ok.mjs', { code: goodUtc });
    assert.deepEqual(vDirect, [], `Unexpected strict UTC AST violation for valid code: ${goodUtc}`);
  }
  const goodUiUtc = 'export const html = () => `<span x-text="new Date(x).toLocaleDateString(\'en-US\', { month: \'short\', day: \'numeric\', year: \'numeric\', timeZone: \'UTC\' })"></span>`;';
  assert.deepEqual(inspectRuntimeDomXssHygiene(parse(goodUiUtc), 'src/ui/ok.mjs', { checkHtmlAttr: true, code: goodUiUtc }), []);
}
