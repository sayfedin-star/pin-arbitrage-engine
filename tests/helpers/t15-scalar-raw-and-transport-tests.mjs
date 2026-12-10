/**
 * tests/helpers/t15-scalar-raw-and-transport-tests.mjs
 *
 * Extracted behavioral tests for Suite 15 Part 2 (Phase 4A.11 Suites 4 & 5):
 * Scalar immunity & __proto__ rebuilders, Store-Raw / Decode-1x across sync-boards,
 * harvest-live, Visual Search HTML fallback, Clusters, Trends & Keyword tags,
 * Two-Zone UndiciHeaders & double-slash, WHATWG board matcher & AST gate.
 */

import assert from 'node:assert/strict';
import * as acorn from 'acorn';
import { Headers as UndiciHeaders } from 'undici';

import {
  makeTestApp,
  createMockSql,
  withMockedGlobalFetch,
  withTempSyntheticRepo
} from './mock-harness.mjs';
import { sanitizeWireMetadata } from '../../src/domain/wire-sanitizer.mjs';
import {
  enforceCookieZoneHeaders,
  isBaseSearchBoardsUrl,
  normalizeHeadersToPlainObject,
  resolveEffectiveZoneForUrl
} from '../../src/core/pinterest/client-transport.mjs';
import { resolveUrlCookieZone } from '../../src/modules/newborn/cookie-router.mjs';
import { extractPinAnnotationsDetailed } from '../../src/modules/newborn/surface-normalizers-helpers.mjs';
import { extractAnnotations } from '../../src/core/pinterest/pin-formatter-annotations.mjs';
import { formatPin } from '../../src/core/pinterest/pin-formatter.mjs';
import { sanitizePopularPinsList } from '../../src/modules/keywords/trends-popular-pins.mjs';
import { syncCompetitorBoards } from '../../src/modules/creators/boards-service.mjs';
import { upsertCandidateGraphEdges } from '../../src/modules/related-pins/graph-writer.mjs';
import { invalidateWorkspaceEdgeCache } from '../../src/http/security-and-response.mjs';
import { matchesTargetBoard } from '../../src/domain/board-matcher.mjs';
import { inspectTestFileAstHygiene, inspectRuntimeRawJsonbHygiene } from '../../scripts/lib/dag-ast-hygiene.mjs';
import { verifyAcyclicModuleDag } from '../../scripts/check-module-dag.mjs';
import {
  WORKSPACES_FIXTURE,
  WS_HEADERS,
  DBL,
  ONCE,
  unwrapJsonb
} from './t15-body-and-targets-tests.mjs';

export async function runPhase4A11ScalarImmunityAndProtoTests() {
  const badObj = { toString: 1, valueOf: 1 };
  const sql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
    if (/WITH visible_pins/i.test(q)) return [{ pin_id: '950000000001' }];
    if (/SELECT DISTINCT ump\.pin_id/i.test(q)) return [{ pin_id: '950000000001' }];
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
      return [{ id: 10, username: 'alice', display_name: 'Alice', owned: true, other_workspace_count: 0, has_full_sweep: true, metadata: { account_created_at: badObj } }];
    }
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'alice' }];
    if (/SELECT \* FROM competitor_profiles WHERE id =/i.test(q)) {
      return [{ id: 10, username: 'alice', display_name: 'Alice', has_full_sweep: true, metadata: { account_created_at: badObj } }];
    }
    if (/FROM competitor_boards/i.test(q)) {
      return [{ id: 1, competitor_id: 10, board_id: 'b1', name: 'Board', url: '/alice/board/', pin_count: 5, metadata: { image_cover_url: badObj, description: badObj } }];
    }
    if (/FROM universal_master_pins/i.test(q)) {
      return [{
        pin_id: '123456789012345',
        title: 'Safe Pin',
        domain: { a: 1 },
        image_signature: { a: 1 },
        metadata: {
          intraday_snapshots: [{ snapshot_date: '2026-12-01', recorded_at: badObj, save_count: 99 }],
          creator_username: ['array_val'],
          canonical_pin_id: ['array_val'],
          utm_link: ['https://attacker.example/x']
        }
      }];
    }
    return [];
  });

  const app = makeTestApp({ sql });
  try {
    const rDetail = await app.inject({ method: 'GET', url: '/api/creators/detail?competitor_id=10&refresh=true', headers: WS_HEADERS(1) });
    assert.equal(rDetail.statusCode, 200, `Creator detail must survive hostile metadata: ${rDetail.body}`);
    const rBoards = await app.inject({ method: 'GET', url: '/api/creators/boards?competitor_id=10', headers: WS_HEADERS(1) });
    assert.equal(rBoards.statusCode, 200, `Creator boards must survive hostile metadata: ${rBoards.body}`);
    const rBoardDetail = await app.inject({ method: 'GET', url: '/api/creators/board-detail?username=alice&board=Board', headers: WS_HEADERS(1) });
    assert.equal(rBoardDetail.statusCode, 200, `Board detail must survive hostile metadata: ${rBoardDetail.body}`);

    const rPin = await app.inject({ method: 'GET', url: '/api/pins/123456789012345', headers: WS_HEADERS(1) });
    assert.equal(rPin.statusCode, 200, `Pin dossier must survive hostile intraday_snapshots: ${rPin.body}`);
    assert.equal(rPin.body.includes('[object Object]'), false, 'Pin dossier must never emit [object Object]');
    const pinJson = rPin.json();
    assert.equal(pinJson.creative.metadata, undefined, 'Canonical dossier must strip raw creative.metadata');
    assert.equal(pinJson.creator_summary.username, null, 'Array on strict scalar ID key must not populate creator username');
    assert.equal(pinJson.creative.tracked_link, null, 'Array on singular URL key must be dropped');
    assert.ok(Array.isArray(pinJson.trajectory.daily_rows), 'Hostile intraday_snapshots must not break trajectory.daily_rows');
  } finally {
    await app.close();
  }

  // Direct wire-sanitizer, pin-formatter & annotation-map __proto__ verification
  const cleanMeta = sanitizeWireMetadata({
    creator_username: ['arr'],
    pin_id: ['arr'],
    utm_link: ['https://example.com'],
    recorded_at: badObj,
    account_created_at: badObj
  }, { parseJson: false });
  assert.equal(cleanMeta.creator_username, undefined);
  assert.equal(cleanMeta.pin_id, undefined);
  assert.equal(cleanMeta.utm_link, undefined);
  assert.equal(cleanMeta.recorded_at, undefined);
  assert.equal(cleanMeta.account_created_at, undefined);

  const formatted = formatPin({ id: '900000000123', link: badObj, board: { id: { a: 1 } }, canonical_pin_id: { a: 1 } });
  assert.equal(formatted.link, '');
  assert.equal(formatted.board_id, null);
  assert.equal(formatted.canonical_pin_id, null);

  const protoAnns = JSON.parse('{"__proto__":{"name":"protoTag","url":"/ideas/x/12345/"},"constructor":"/ideas/c/12345/","prototype":"/ideas/p/12345/","Real Tag":"/ideas/real/99999/"}');
  const det = extractPinAnnotationsDetailed({ pin_join: { annotations_with_links: protoAnns } });
  assert.deepEqual(det.map((a) => a.name), ['Real Tag']);
  const flat = extractAnnotations({ annotations_with_links: protoAnns });
  assert.deepEqual(flat.annotations.map((a) => a.name), ['Real Tag']);
}

export async function runPhase4A11StoreRawAndDecodeTests() {
  const persistedBoards = [];
  const persistedEdges = [];
  const findJsonArrayParam = (vals) => vals.find((v) =>
    (v && typeof v === 'object' && 'value' in v) ||
    (typeof v === 'string' && v.trim().startsWith('['))
  );
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
    if (/WITH visible_pins/i.test(q)) return [{ pin_id: '950000000001' }];
    if (/SELECT DISTINCT ump\.pin_id/i.test(q)) return [{ pin_id: '950000000001' }];
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
      return [{ id: 10, username: 'alice', display_name: DBL, bio: DBL, owned: true, other_workspace_count: 0, has_full_sweep: true, metadata: {} }];
    }
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/SELECT\s+(?:id|username|id,\s*username(?:,\s*source_folder_id)?)\s+FROM\s+(?:public\.)?competitor_profiles/i.test(q)) return [{ id: 10, username: 'alice' }];
    if (/SELECT \* FROM competitor_profiles WHERE id =/i.test(q)) return [{ id: 10, username: 'alice', display_name: DBL, bio: DBL, has_full_sweep: true, metadata: {} }];
    if (/INSERT INTO competitor_boards/i.test(q)) {
      const chunk = unwrapJsonb(findJsonArrayParam(vals));
      persistedBoards.length = 0;
      for (const r of (Array.isArray(chunk) ? chunk : [])) persistedBoards.push({ id: 1, competitor_id: 10, ...r });
      return [{ id: 1 }];
    }
    if (/FROM competitor_boards/i.test(q)) return persistedBoards;
    if (/INSERT INTO candidate_graph_nodes/i.test(q)) {
      const chunk = unwrapJsonb(findJsonArrayParam(vals));
      persistedEdges.length = 0;
      for (const e of (Array.isArray(chunk) ? chunk : [])) persistedEdges.push(e);
      return [];
    }
    if (/FROM competitor_seed_pins csp[\s\S]*INNER JOIN candidate_graph_nodes/i.test(q)) {
      if (/SELECT\s+COUNT\(\*\)/i.test(q)) return [{ total: persistedEdges.length }];
      if (/total_nodes/i.test(q)) return [{ total_seeds: 1, total_nodes: persistedEdges.length, unique_candidates: persistedEdges.length, self_nodes: 0, rival_nodes: persistedEdges.length }];
      return persistedEdges.map((e) => ({ ...e, seed_overlap_count: 2 }));
    }
    if (/FROM newborn_keyword_clusters/i.test(q)) {
      return [{
        id: 5, workspace_id: 1, seed_keyword: DBL, l1_interest: DBL,
        include_terms: [DBL], exclude_terms: [DBL],
        idea_page: { key: DBL, related_interests: [{ name: DBL, key: DBL }] },
        keywords: [], discovered_accounts: []
      }];
    }
    if (/FROM (?:workspace_keywords|tracked_keywords)/i.test(q) && !/FROM candidate_graph_nodes/i.test(q)) {
      return [{
        id: 77, keyword: DBL, slug: 'test-kw', category: DBL, tags: [DBL],
        popular_pins: [
          { pin_id: '960000000777', title: DBL, image_url: 'https://i.pinimg.com/736x/b.jpg', link: '/pin/foo' },
          { foo: 'bar' },
          {}
        ]
      }];
    }
    return [];
  });

  const app = makeTestApp({ sql });
  try {
    await withMockedGlobalFetch(async (url) => {
      const u = String(url);
      if (u.includes('BoardsResource')) {
        return new Response(JSON.stringify({
          resource_response: {
            data: [{ id: 'b99', type: 'board', name: DBL, description: DBL, url: '/alice/test-board/', board_vase: [{ text: DBL, link: '/ideas/test/123/' }] }]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('RelatedModulesResource')) {
        return new Response(JSON.stringify({
          resource_response: {
            data: [{ id: '950000000999', type: 'pin', title: DBL, pinner: { username: 'rival', full_name: DBL }, images: { '736x': { url: 'https://i.pinimg.com/736x/a.jpg' } } }]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/pin/970000000099/')) {
        return new Response(`<html><head><meta property="og:title" content="${DBL}"></head><body></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (u.includes('trends.pinterest.com/term_images')) {
        return new Response(JSON.stringify({
          'test-kw': ['https://i.pinimg.com/236x/b.jpg', 'https://evil.example.com/bad.jpg', null, { foo: 'bar' }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify([{ term: 'test', counts: [10] }]), { status: 200, headers: { 'content-type': 'application/json' } });
    }, async () => {
      // 1. syncCompetitorBoards -> DB raw (0x) -> GET boards / board-detail / detail exact 1x
      const syncRes = await syncCompetitorBoards(sql, 10, 'alice', '');
      assert.equal(syncRes.ok, true);
      assert.equal(syncRes.boards[0].name, ONCE, 'syncCompetitorBoards must return 1x decoded board name');
      assert.equal(persistedBoards[0].name, DBL, 'competitor_boards DB must store RAW 0x board name');
      await invalidateWorkspaceEdgeCache(1, 'creators');
      const gBoards = await app.inject({ method: 'GET', url: '/api/creators/boards?competitor_id=10', headers: WS_HEADERS(1) });
      assert.equal(gBoards.json().boards[0].name, ONCE);
      assert.equal(gBoards.json().boards[0].description, ONCE);
      assert.equal(gBoards.json().boards[0].board_vase[0].text, ONCE);

      // 2. upsertCandidateGraphEdges -> DB raw (0x) -> GET intersections exact 1x
      await upsertCandidateGraphEdges(sql, [{
        seed_pin_id: '950000000001',
        candidate_pin_id: '950000000999',
        title: DBL,
        creator_username: 'rival',
        creator_name: DBL,
        image_url: 'https://i.pinimg.com/736x/a.jpg',
        saves: 120,
        repins: 10
      }], { mode: 'quick', defaultSeedPinId: '950000000001' });
      assert.equal(persistedEdges[0].title, DBL, 'candidate_graph_nodes must persist RAW 0x title');
      assert.equal(persistedEdges[0].creator_name, DBL, 'candidate_graph_nodes must persist RAW 0x creator_name');
      const gInter = await app.inject({ method: 'GET', url: '/api/creators/related-pins/intersections?competitor_id=10&min_overlap=1', headers: WS_HEADERS(1) });
      assert.equal(gInter.json().intersections[0].title, ONCE);
      assert.equal(gInter.json().intersections[0].creator_name, ONCE);

      // 3. Visual Search HTML fallback seed_pin.title exact 1x (never 2x)
      const vRes = await app.inject({ method: 'GET', url: '/api/keywords/visual-search?pin_id=970000000099', headers: WS_HEADERS(1) });
      assert.equal(vRes.statusCode, 200);
      assert.equal(vRes.json().seed_pin.title, ONCE);
      assert.equal(vRes.json().matches[0].title, ONCE);

      // 4. Newborn cluster key / l1_interest / include_terms / exclude_terms exact 1x
      const cRes = await app.inject({ method: 'GET', url: '/api/newborn/clusters/5', headers: WS_HEADERS(1) });
      assert.equal(cRes.statusCode, 200);
      const cl = cRes.json().cluster;
      assert.equal(cl.l1_interest, ONCE);
      assert.equal(cl.include_terms[0], ONCE);
      assert.equal(cl.exclude_terms[0], ONCE);
      assert.equal(cl.idea_page.key, ONCE);
      assert.equal(cl.idea_page.related_interests[0].key, ONCE);

      // 5. Trends GET popular_pins filters non-pin objects & Keywords tags[] exact 1x
      const sanPop = sanitizePopularPinsList([
        { pin_id: '960000000777', title: DBL, image_url: 'https://i.pinimg.com/236x/b.jpg', link: '/pin/foo' },
        { foo: 'bar' },
        {}
      ]);
      assert.equal(sanPop.length, 1, 'Non-pin garbage objects { foo: "bar" } and {} must be filtered out');
      assert.equal(sanPop[0].title, ONCE);
      assert.equal(sanPop[0].pin_id, '');
      assert.equal(sanPop[0].image_url, 'https://i.pinimg.com/736x/b.jpg');
      assert.equal(sanPop[0].link, `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(ONCE)}`);

      const tRes = await app.inject({ method: 'GET', url: '/api/keywords/trends?term=test-kw', headers: WS_HEADERS(1) });
      assert.equal(tRes.statusCode, 200);
      assert.equal(tRes.json().popular_pins.length, 1, 'Non-image/non-pinimg garbage entries must be filtered out');
      assert.equal(tRes.json().popular_pins[0].pin_id, '');
      assert.equal(tRes.json().popular_pins[0].image_url, 'https://i.pinimg.com/736x/b.jpg');
      assert.equal(tRes.json().popular_pins[0].link, 'https://www.pinterest.com/search/pins/?q=test');

      const kwRes = await app.inject({ method: 'GET', url: '/api/keywords', headers: WS_HEADERS(1) });
      assert.equal(kwRes.statusCode, 200);
      assert.equal(kwRes.json().keywords[0].tags[0], ONCE);
    });
  } finally {
    await app.close();
  }
}

export function runPhase4A11TwoZoneUndiciTests() {
  const uh = new UndiciHeaders({ Cookie: '_auth=1; _pinterest_sess=secret_undici', 'X-CSRFToken': 'undici_tok', 'X-Custom': 'keep_me' });
  const stripped = enforceCookieZoneHeaders(uh, { zone: 'ZERO_COOKIE' });
  assert.equal(stripped.Cookie, undefined);
  assert.equal(stripped.cookie, undefined);
  assert.equal(stripped['X-CSRFToken'], undefined);
  assert.equal(stripped['x-csrftoken'], undefined);
  assert.equal(stripped['x-custom'] ?? stripped['X-Custom'], 'keep_me');

  const protoObj = JSON.parse('{"__proto__":{"x":1},"constructor":{"y":1},"prototype":{"z":1},"Cookie":"a=b","X-Ok":"1"}');
  const cleanHeaders = enforceCookieZoneHeaders(protoObj, { zone: 'ZERO_COOKIE' });
  assert.equal(Object.prototype.hasOwnProperty.call(cleanHeaders, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanHeaders, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanHeaders, 'prototype'), false);
  const cleanTuple = normalizeHeadersToPlainObject([['__proto__', 'bad'], ['constructor', 'bad'], ['X-Safe', 'ok']]);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanTuple, '__proto__'), false);
  assert.equal(cleanTuple['X-Safe'], 'ok');

  for (const boardUrl of [
    'https://www.pinterest.com/resource//BaseSearchResource/get/?scope=boards',
    'https://www.pinterest.com/resource/BaseSearchResource/get/?bad=%ZZ&scope=%62oards',
    'https://www.pinterest.com/resource/BaseSearchResource/get/?data={"options":{"scope":"\\u0062oards"}}'
  ]) {
    assert.equal(isBaseSearchBoardsUrl(boardUrl), true, `Must classify as BaseSearch boards: ${boardUrl}`);
    assert.equal(resolveEffectiveZoneForUrl(boardUrl, 'AUTH_COOKIE'), 'ZERO_COOKIE');
    assert.equal(resolveUrlCookieZone(boardUrl, 'search_pins').zone, 'zero_cookie');
  }
  assert.equal(resolveEffectiveZoneForUrl('https://www.pinterest.com/resource//PinResource/get/?data={}', 'AUTH_COOKIE'), 'ZERO_COOKIE');
  assert.equal(resolveUrlCookieZone('https://www.pinterest.com/resource//PinResource/get/?data={}', 'related_modules').zone, 'zero_cookie');
}

export function runPhase4A11WhatwgBoardMatcherTests() {
  const chefBoard = { url: '/chef/recipes/', username: 'chef', name: 'Recipes' };
  assert.equal(matchesTargetBoard(chefBoard, ['https://www.pinterest.com/impostor/.\t./chef/recipes/']), false);
  assert.equal(matchesTargetBoard(chefBoard, ['https://www.pinterest.com/impostor/.\n./chef/recipes/']), false);
  assert.equal(matchesTargetBoard(chefBoard, ['https://www.pinterest.com/impostor/.\r./chef/recipes/']), false);
  assert.equal(matchesTargetBoard(chefBoard, ['https://www.pinterest.com/impostor/%2\te./chef/recipes/']), false);
  assert.equal(matchesTargetBoard({ url: '/chef/test/', username: 'chef', name: 'javas\tcript:alert(1)' }, ['javas\tcript:alert(1)']), false);
  assert.equal(matchesTargetBoard({ url: null, username: 'chef', name: 'evil.example.com' }, ['evil.example.com?recipes']), false);
  assert.equal(matchesTargetBoard({ url: null, username: 'chef', name: 'evil.example.com' }, ['evil.example.com#recipes']), false);
  assert.equal(matchesTargetBoard({ url: null, username: 'chef', name: 'evil.xn--p1ai' }, ['evil.xn--p1ai']), false);
  assert.equal(matchesTargetBoard(chefBoard, [{ toString: 1, valueOf: 1 }]), false);
  assert.equal(matchesTargetBoard({ url: null, username: '', name: 'Holiday Baking', slug: 'xmas-treats' }, ['xmas-treats']), true);
}

export async function runPhase4A11Suite5AstGateTests() {
  const parse = (src) => acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const badSql = [
    "export const a = (sql, x) => sql`SELECT (CASE WHEN true THEN ${x} ELSE '{}' END)::jsonb`;",
    "export const b = (sql, x) => sql`SELECT CAST((CASE WHEN true THEN ${x} ELSE '{}' END) AS jsonb)`;",
    'export const c = (sql, x) => sql`SELECT (${x}::text)::jsonb`;'
  ].join('\n');
  assert.equal(inspectRuntimeRawJsonbHygiene(parse(badSql), badSql, 'src/probe.mjs').length, 3);

  const goodSql = [
    "export const ok1 = (tx, val, f) => tx`SELECT CASE WHEN ${f} THEN ${val} ELSE '{}'::jsonb END`;",
    'export const ok2 = (sql, ids) => sql`SELECT * FROM t WHERE id = ANY(${ids}::bigint[])`;'
  ].join('\n');
  assert.equal(inspectRuntimeRawJsonbHygiene(parse(goodSql), goodSql, 'src/ok.mjs').length, 0);

  for (const bypass of [
    'const fs = await import(`node:fs`);',
    "const m = await import('node:module'); m._load('fs');",
    "(0, process.getBuiltinModule)('fs');",
    "process.getBuiltinModule.call(process, 'fs');",
    "Reflect.apply(process.getBuiltinModule, process, ['fs']);",
    "const [p] = [process]; p.getBuiltinModule('fs');"
  ]) {
    assert.equal(inspectTestFileAstHygiene(parse(bypass), bypass).hasFsReadViolation, true, `Must catch test fs bypass: ${bypass}`);
  }

  await withTempSyntheticRepo('pae-4a11-dag-', {
    'package.json': '{"type":"module"}\n',
    'src/leaf.mjs': 'export const a = 1;\n',
    'src/dead-barrel.mjs': "export * from './leaf.mjs';\n",
    'src/app.mjs': "import { a } from './leaf.mjs'; console.log(a);\n",
    'tests/sneaky.js': 'export const run = async () => await import(`node:fs`);\n'
  }, async (tmpRoot) => {
    const rep = verifyAcyclicModuleDag(tmpRoot);
    assert.equal(rep.ok, false);
    assert.ok(rep.deadExports.some((d) => d.file === 'src/dead-barrel.mjs'), 'Unreferenced pure export * barrel must be flagged');
    assert.ok(rep.testReadFileSyncViolations.includes('tests/sneaky.js'), '.js test file template-literal fs import must be flagged');
  });
}
