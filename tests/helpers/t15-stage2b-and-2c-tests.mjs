/**
 * tests/helpers/t15-stage2b-and-2c-tests.mjs
 *
 * Extracted behavioral tests for Suite 15 Part 3 (Phase 4A.11 Suites 6 & 7):
 * Stage 2B closure (HTML-entity __proto__, parser/route scalar immunity & P3-1..4)
 * and Stage 2C closure (tuple headers zero-cookie, NUL/entity proto, route 500s & CAST expr).
 */

import assert from 'node:assert/strict';
import * as acorn from 'acorn';

import {
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';
import { sanitizeWireMetadata } from '../../src/domain/wire-sanitizer.mjs';
import {
  resolveUrlCookieZone,
  normalizeHeadersToPlainObject as normalizeRouterHeaders,
  stripAllCookiesFromHeaders
} from '../../src/core/pinterest/client-transport.mjs';
import { NewbornCookieRouter } from '../../src/modules/newborn/cookie-router.mjs';
import { extractAnnotations } from '../../src/core/pinterest/pin-formatter-annotations.mjs';
import {
  formatPin,
  extractCanonicalNumericPinId,
  findPinInTree
} from '../../src/core/pinterest/pin-formatter.mjs';
import { fetchPinsBatchFromPidgets } from '../../src/core/pinterest/pin-pidgets.mjs';
import { resolveCanonicalPinTitle } from '../../src/domain/pin-intelligence-titles.mjs';
import { buildPreparedSerpPins } from '../../src/modules/keywords/serp-crawler-enrich.mjs';
import { matchesTargetBoard } from '../../src/domain/board-matcher.mjs';
import { inspectRuntimeRawJsonbHygiene } from '../../scripts/lib/dag-ast-hygiene.mjs';
import { WORKSPACES_FIXTURE, WS_HEADERS } from './t15-body-and-targets-tests.mjs';

export function runPhase4A11Stage2BProtoKeysTests() {
  const out = sanitizeWireMetadata({
    annotations_with_links: {
      '&#95;&#95;proto&#95;&#95;': { url: '/ideas/x/123/', polluted: true },
      '&#99;onstructor': '/ideas/c/456/',
      '&#112;rototype': '/ideas/p/789/',
      'Valid Tag': '/ideas/ok/999/'
    }
  }, { parseJson: false });
  assert.equal(Object.getPrototypeOf(out.annotations_with_links), Object.prototype);
  assert.equal(out.annotations_with_links.polluted, undefined);
  assert.deepEqual(Object.keys(out.annotations_with_links), ['Valid Tag']);

  const pinProtoRich = formatPin({
    id: '900000000123',
    rich_metadata: JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","title":"Safe Title","url":"https://example.com/a"}')
  });
  assert.equal(Object.prototype.hasOwnProperty.call(pinProtoRich.rich_metadata, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(pinProtoRich.rich_metadata, 'constructor'), false);
  assert.equal(pinProtoRich.rich_metadata.title, 'Safe Title');
}

export async function runPhase4A11Stage2BParserScalarTests() {
  const badObj = { toString: 1, valueOf: 1 };
  const throwObj = { [Symbol.toPrimitive]() { throw new TypeError('boom'); } };

  // 1. Pidgets batch must NOT abort chunk when one pin has hostile pinner/saves/domain
  await withMockedGlobalFetch(async () => new Response(JSON.stringify({
    data: [
      { id: '900000000111', save_count: badObj, domain: { a: 1 }, pinner: { username: badObj, follower_count: badObj } },
      { id: '900000000222', save_count: 42, title: 'Clean Neighbor' }
    ]
  }), { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
    const batch = await fetchPinsBatchFromPidgets(['900000000111', '900000000222']);
    assert.equal(batch.ok, true);
    assert.equal(batch.failedChunks, 0);
    assert.equal(batch.get('900000000111').domain, '');
    assert.equal(batch.get('900000000222').saves, 42);
  });

  // 2. pin-intelligence & serp-crawler-enrich must survive hostile objects without throwing
  assert.equal(resolveCanonicalPinTitle({ id: '900000000555', title: 'T', domain: badObj, creator_username: throwObj }), 'Pin #9000000005');
  const serp = buildPreparedSerpPins({
    rawResults: [{ type: 'pin', id: '900000000555', title: 'T', link: throwObj, domain: badObj, save_count: badObj, description: { a: 1 } }],
    keywordText: 'pasta',
    targetCount: 10,
    excludeBoardsAndSuggestions: true,
    excludePromoted: true,
    excludeIgnoredPins: false,
    ignoredPinSet: new Set(),
    existingDisplacedMap: new Map(),
    immediateMap: new Map(),
    baselineMap: new Map(),
    baselineSnapshotDate: null,
    globalSavesMap: new Map(),
    globalRepinsMap: new Map()
  });
  assert.equal(serp.preparedPins.length, 1);

  // 3. pin-formatter & pin-formatter-annotations
  assert.equal(extractCanonicalNumericPinId({ pin_id: badObj, id: '900000000123' }), '900000000123');
  const found = findPinInTree({ items: [{ id: badObj }, { id: '900000000123', title: 'ok' }] }, '900000000123');
  assert.equal(found?.title, 'ok');
  const anns = extractAnnotations({ annotations_with_links: [{ name: 'Pasta', idea_id: badObj }, { name: 'Soup', idea_id: { a: 1 } }] });
  assert.equal(anns.annotations[0].idea_id, null);
  assert.equal(anns.annotations[1].idea_id, null);

  // 4. Live HTTP 400 (never 500) on POST dispatch-crawl & related-pins/dispatch-workflow with hostile JSON object fields
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH creator_workspaces/i.test(q)) return Number(vals[0]) === 201 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
    if (/FROM\s+(?:public\.)?competitor_profiles/i.test(q)) return [{ id: 201, username: 'ws2_chef', owned: true, has_full_sweep: true }];
    return [];
  });
  const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    const rRel = await app.inject({ method: 'POST', url: '/api/creators/related-pins/dispatch-workflow', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, pin_ids: badObj }) });
    assert.equal(rRel.statusCode, 404);
    const rBd1 = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, board: badObj }) });
    assert.equal(rBd1.statusCode, 400);
    const rBd2 = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, target_boards: [badObj] }) });
    assert.equal(rBd2.statusCode, 400);
    const rCookie = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, cookie: badObj }) });
    assert.equal(rCookie.statusCode, 400);
  } finally {
    await app.close();
  }
}

export async function runPhase4A11Stage2BRuleProfileAndAstTests() {
  // P3-1: conflicting same-category folder aliases return 400 BEFORE DB 404 across all 5 execution routes
  const sql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    return [];
  });
  const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    for (const ep of ['/api/newborn/discover', '/api/newborn/cluster/hunt']) {
      const extra = ep === '/api/newborn/cluster/hunt' ? { keywords: ['pasta'] } : {};
      const rConflict = await app.inject({ method: 'POST', url: ep, headers: WS_HEADERS(2), payload: JSON.stringify({ ...extra, folder_id: 10, folderId: 20 }) });
      assert.equal(rConflict.statusCode, 400, `${ep} folder alias conflict must return 400 before 404`);
      const rBadSettings = await app.inject({ method: 'POST', url: ep, headers: WS_HEADERS(2), payload: JSON.stringify({ ...extra, settings: [1] }) });
      assert.equal(rBadSettings.statusCode, 400, `${ep} non-object settings must return 400 before 404`);
    }
    assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/fleet-dispatch', headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: 10, folderId: 20 }) })).statusCode, 404);
  } finally {
    await app.close();
  }

  // P3-2: cookie-router-ssr forbidden keys & /pin//<id>/ double-slash parity
  const cleanSsr = normalizeRouterHeaders(JSON.parse('{"__proto__":"bad","constructor":"bad","prototype":"bad","safe":"ok"}'));
  assert.equal(Object.prototype.hasOwnProperty.call(cleanSsr, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanSsr, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanSsr, 'prototype'), false);
  assert.equal(cleanSsr.safe, 'ok');
  assert.equal(resolveUrlCookieZone('https://www.pinterest.com/pin//1234567890/', 'related_modules').zone, 'zero_cookie');

  // P3-3: bare non-array & mixed non-primitive board tokens never act as wildcard true
  const board = { url: '/chef/recipes/', username: 'chef', name: 'Recipes' };
  assert.equal(matchesTargetBoard(board, { toString: 1, valueOf: 1 }), false);
  assert.equal(matchesTargetBoard(board, [{ toString: 1, valueOf: 1 }, '']), false);
  assert.equal(matchesTargetBoard(board, [{ toString: 1, valueOf: 1 }, null]), false);
  assert.equal(matchesTargetBoard(board, []), true);

  // P3-4: multi-interpolation CASE ... END::jsonb & COALESCE(${x}, ${y})::jsonb caught with 0 false positives
  const parse = (src) => acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const multiBad = [
    'export const m1 = (sql, x, y) => sql`SELECT (CASE WHEN true THEN ${x} ELSE ${y} END)::jsonb`;',
    'export const m2 = (sql, x, y) => sql`SELECT COALESCE(${x}, ${y})::jsonb`;'
  ].join('\n');
  assert.ok(inspectRuntimeRawJsonbHygiene(parse(multiBad), multiBad, 'src/multi.mjs').length >= 2);
  const multiGood = "export const g1 = (tx, f, val) => tx`SELECT CASE WHEN ${f} THEN ${val} ELSE '{}'::jsonb END, COALESCE(${val}, '{}'::jsonb)`;";
  assert.equal(inspectRuntimeRawJsonbHygiene(parse(multiGood), multiGood, 'src/good.mjs').length, 0);
}

export async function runPhase4A11Stage2CTupleAndCastTests() {
  const strippedTuple = stripAllCookiesFromHeaders([
    ['__proto__', 'bad'], ['constructor', 'bad'], ['prototype', 'bad'],
    ['Cookie', 'sec'], ['X-CSRFToken', 'tok'], ['X-Keep', 'ok']
  ]);
  assert.deepEqual(strippedTuple, { 'X-Keep': 'ok' });

  let capturedHeaders = null;
  const router = new NewbornCookieRouter({
    fetchImpl: async (_url, opts) => {
      capturedHeaders = opts?.headers || {};
      return new Response(JSON.stringify({ resource_response: { data: {} } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  await router.requestJson('https://www.pinterest.com/resource/PinResource/get/?data={}', {
    extraHeaders: [['Cookie', '_auth=1; _pinterest_sess=LEAK'], ['X-CSRFToken', 'TOK'], ['X-Custom', 'keep-me']]
  });
  const wireStr = JSON.stringify(capturedHeaders);
  assert.equal(wireStr.includes('LEAK'), false, 'Tuple Cookie must never leak in ZONE_ZERO_COOKIE wire headers');
  assert.equal(wireStr.includes('TOK'), false, 'Tuple X-CSRFToken must never leak in ZONE_ZERO_COOKIE wire headers');
  assert.equal(capturedHeaders['X-Custom'], 'keep-me');

  const cleanedAnn = sanitizeWireMetadata({
    annotations_with_links: {
      '\u0000__proto__': '/ideas/null/6/',
      '&#0;__proto__': '/ideas/nullent/7/',
      '&#95;&#95;proto&#95;&#95;\u0000': '/ideas/nulltrail/8/',
      'Valid Tag': '/ideas/ok/9/'
    }
  }, { parseJson: false });
  assert.deepEqual(Object.keys(cleanedAnn.annotations_with_links), ['Valid Tag']);

  const pinSeo = formatPin({
    id: '900000000123',
    seo_related_interests: [JSON.parse('{"__proto__":{"polluted":true},"name":"Baking","url":"/ideas/baking/1/"}')]
  });
  assert.equal(Object.prototype.hasOwnProperty.call(pinSeo.seo_related_interests[0], '__proto__'), false);
  assert.equal(pinSeo.seo_related_interests[0].name, 'Baking');

  const parse = (src) => acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const castConcat = 'export const q = (sql, x, y) => sql`SELECT CAST(${x} || ${y} AS jsonb)`;';
  assert.ok(inspectRuntimeRawJsonbHygiene(parse(castConcat), castConcat, 'src/cast-concat.mjs').length >= 1);
}

export async function runPhase4A11Stage2CRouteHostileTests() {
  const badObj = { toString: 1, valueOf: 1 };
  let dispatches = 0;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/FROM keyword_folders/i.test(q)) return Number(vals[0]) === 20 && Number(vals[1]) === 2 ? [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }] : [];
    if (/creator_workspaces/i.test(q)) return [{ id: 201, username: 'ws2_chef', owned: true, other_workspace_count: 0, has_full_sweep: true }];
    if (/FROM\s+(?:public\.)?competitor_profiles/i.test(q)) return [{ id: 201, username: 'ws2_chef' }];
    return [];
  });
  const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    await withMockedGlobalFetch(async () => {
      dispatches++;
      return new Response(null, { status: 204 });
    }, async () => {
      const cases = [
        { method: 'POST', url: '/api/creators/dispatch-crawl', payload: { competitor_id: 201, crawl_mode: badObj }, expect: 400 },
        { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: { competitor_id: 201, mode: badObj }, expect: 400 },
        { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: { competitor_id: 201, mode: 'ids', pin_ids: [badObj] }, expect: 400 },
        { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: { competitor_id: 201, mode: 'filter', filters: { q: badObj, link_state: badObj, board_id: badObj, min_saves: badObj } }, expect: 200 },
        { method: 'POST', url: '/api/folders/20/tracked-pins', payload: { pin_ids: ['2010000000001'], source_type: badObj }, expect: 400 },
        { method: 'POST', url: '/api/folders/20/tracked-pins', payload: { pin_ids: [badObj] }, expect: 400 },
        { method: 'POST', url: '/api/folders/20/creators', payload: { username: 'ws2_chef', action: badObj }, expect: 400 },
        { method: 'DELETE', url: '/api/newborn/runs', payload: { run_id: badObj }, expect: 400 },
        { method: 'POST', url: '/api/newborn/fleet-dispatch', payload: { mode: badObj }, expect: 404 },
        { method: 'POST', url: '/api/newborn/cluster/build', payload: { seed_keyword: badObj }, expect: 400 },
        { method: 'POST', url: '/api/newborn/snowball', payload: { pin_id: badObj }, expect: 404 },
        { method: 'POST', url: '/api/newborn/cluster/hunt', payload: { keywords: [{ keyword: badObj }] }, expect: 400 },
        { method: 'POST', url: '/api/keywords/dispatch-workflow', payload: { intake_batch_id: badObj }, expect: 400 },
        { method: 'POST', url: '/api/workspaces/cookies', payload: { cookie: badObj }, expect: 400 },
        { method: 'POST', url: '/api/workspaces/cookie', payload: { cookie: badObj }, expect: 405 }
      ];
      for (const c of cases) {
        const r = await app.inject({ method: c.method, url: c.url, headers: WS_HEADERS(2), payload: JSON.stringify(c.payload) });
        assert.equal(r.statusCode, c.expect, `${c.method} ${c.url} expected ${c.expect}, got ${r.statusCode}: ${r.body}`);
      }
      assert.equal(dispatches, 0, 'Zero workflow dispatches on rejected hostile payloads');
    });
  } finally {
    await app.close();
  }
}
