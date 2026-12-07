/**
 * tests/helpers/t15-stage2d-to-2f-tests.mjs
 *
 * Extracted behavioral tests for Suite 15 Part 4 (Phase 4A.11 Suites 8-10):
 * Stage 2D class-wide body sanitizer & all 24 NEW-P2-1 routes,
 * Stage 2E zero [object Object] SQL/fetch/response coercion, emoji keys & nested SQL comments,
 * and Stage 2F POST /api/internal/ingest & pin batch normalizer immunity.
 */

import assert from 'node:assert/strict';
import * as acorn from 'acorn';

import {
  makeTestApp,
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { sanitizeWireMetadata } from '../../src/domain/wire-sanitizer.mjs';
import { sanitizeParsedJsonBody } from '../../src/http/json-body-sanitizer.mjs';
import { prepareBatchIngestionPayload } from '../../src/modules/pins/ingest-normalizer.mjs';
import { formatPin } from '../../src/core/pinterest/pin-formatter.mjs';
import { inspectRuntimeRawJsonbHygiene } from '../../scripts/lib/dag-ast-hygiene.mjs';
import { WORKSPACES_FIXTURE, WS_HEADERS } from './t15-body-and-targets-tests.mjs';

export function runPhase4A11BodySanitizerUnitTests() {
  const raw = JSON.parse('{"__proto__":{"polluted":1},"constructor":{"x":1},"prototype":1,"name":{"toString":1,"valueOf":1,"toLocaleString":2},"list":[{"toString":1,"ok":"yes"}]}');
  const clean = sanitizeParsedJsonBody(raw);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, 'prototype'), false);
  assert.equal(typeof clean.name, 'object');
  assert.deepEqual(Object.keys(clean.name), []);
  assert.equal(String(clean.name), '[object Object]');
  assert.deepEqual(clean.list, [{ ok: 'yes' }]);
}

export async function runPhase4A11NewP21All24RoutesTests() {
  const coerceObj = { toString: 1, valueOf: 1 };
  const plainObj = { a: 1 };
  let dispatches = 0;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces/i.test(q)) {
      if (/WHERE id =/i.test(q)) return WORKSPACES_FIXTURE.filter((w) => w.id === Number(vals[0]));
      return WORKSPACES_FIXTURE;
    }
    if (/FROM workspace_settings/i.test(q)) {
      return [{ workspace_id: 2, default_serp_top_n: 20, max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0, watchlist_sweep_interval_days: 7, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {}, rule_profiles: [], cookie_health: 'missing' }];
    }
    if (/FROM keyword_folders/i.test(q)) {
      return Number(vals[0]) === 20 && Number(vals[1]) === 2
        ? [{ id: 20, workspace_id: 2, name: 'WS2', serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }]
        : [];
    }
    if (/FROM newborn_keyword_clusters/i.test(q)) {
      return [{ id: 55, workspace_id: 2, folder_id: 20, seed_keyword: 'pasta', country: 'US', keywords: [{ keyword: 'pasta', volume_enriched: true, volume: 100 }], exclude_terms: [], idea_page: {}, metadata: {} }];
    }
    if (/FROM newborn_rule_profiles/i.test(q)) {
      return [{ id: 201, workspace_id: 2, slug: 'ws2-rule', name: 'WS2 Rule', description: '', is_default: false, is_active: true, folder_id: 20, surfaces_config: {}, qualification_config: {}, automation_config: {} }];
    }
    return [];
  });
  const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    await withMockedGlobalFetch(async () => {
      dispatches++;
      return new Response(null, { status: 204 });
    }, async () => {
      const cases = [
        ['POST', '/api/folders/20/newborn-inbox/promote', { mode: 'filter', filters: { q: coerceObj, min_saves: coerceObj, stage: coerceObj } }, 200],
        ['POST', '/api/folders/20/newborn-inbox/discard', { mode: 'filter', filters: { q: coerceObj, min_saves: coerceObj, stage: coerceObj } }, 200],
        ['POST', '/api/folders', { name: coerceObj }, 400],
        ['POST', '/api/folders', { name: plainObj }, 400],
        ['PATCH', '/api/folders/20', { status: coerceObj }, 400],
        ['PATCH', '/api/folders/20', { name: coerceObj }, 400],
        ['PATCH', '/api/folders/20', { name: plainObj }, 400],
        ['POST', '/api/newborn/discover', { query: coerceObj }, 400],
        ['POST', '/api/newborn/discover', { seed_queries: [coerceObj] }, 400],
        ['POST', '/api/newborn/rules', { name: 'ValidName', slug: coerceObj }, 404],
        ['POST', '/api/newborn/rules', { name: coerceObj }, 404],
        ['PATCH', '/api/newborn/rules/201', { name: coerceObj }, 404],
        ['PATCH', '/api/newborn/rules/201', { name: plainObj }, 404],
        ['POST', '/api/newborn/launchpad', { country: coerceObj }, 400],
        ['POST', '/api/newborn/launchpad', { country: plainObj }, 400],
        ['POST', '/api/folders/items', { folder_id: 20, keyword_id: coerceObj }, 400],
        ['POST', '/api/folders/20/items', { keyword_id: coerceObj }, 400],
        ['POST', '/api/folders/20/items', { keywords: [{ keyword: coerceObj }] }, 400],
        ['POST', '/api/folders/20/domains', { domain: coerceObj }, 400],
        ['POST', '/api/folders/20/domains', { domain: 'example.com', notes: coerceObj }, 400],
        ['POST', '/api/folders/20/prune-pins', { scope: coerceObj, dry_run: true }, 400],
        ['POST', '/api/keywords', { keyword: coerceObj }, 400],
        ['DELETE', '/api/keywords', { id: coerceObj }, 400],
        ['DELETE', '/api/keywords', { keyword: coerceObj }, 400],
        ['DELETE', '/api/keywords', { keyword: plainObj }, 400],
        ['POST', '/api/keywords/trends', { term: coerceObj }, 400],
        ['POST', '/api/keywords/trends', { term: 'pasta', country: coerceObj }, 400],
        ['POST', '/api/keywords/trends/refresh', { term: plainObj, country: 'US' }, 400],
        ['POST', '/api/newborn/cluster/enrich', { cluster_id: 55, batch_limit: coerceObj }, 400],
        ['POST', '/api/newborn/promote', { pin_ids: [coerceObj] }, 400],
        ['POST', '/api/newborn/candidates/stage', { pin_ids: [coerceObj], stage: 'discovered' }, 400],
        ['POST', '/api/newborn/candidates/stage', { pin_ids: ['900000000001'], stage: coerceObj }, 400],
        ['PATCH', '/api/newborn/candidates/900000000001', { stage: coerceObj }, 400],
        ['POST', '/api/newborn/candidates/fetch-accounts', { pin_ids: [coerceObj] }, 400],
        ['POST', '/api/domains/enrich-age', { domain: coerceObj }, 400],
        ['POST', '/api/domains/enrich-ads', { domain: coerceObj }, 400],
        ['POST', '/api/workspaces', { name: coerceObj }, 400],
        ['POST', '/api/workspaces', { name: plainObj }, 400],
        ['PATCH', '/api/workspaces/2', { name: coerceObj }, 400],
        ['PUT', '/api/workspaces/settings', { execution_mode: coerceObj }, 400],
        ['PUT', '/api/workspaces/settings', { execution_mode: plainObj }, 400],
        ['POST', '/api/cache/invalidate', { folder_id: coerceObj }, 400],
        ['POST', '/api/cache/invalidate', { scope: plainObj }, 400],
        ['POST', '/api/cache/invalidate', { event: plainObj }, 400]
      ];
      for (const [method, url, payload, expected] of cases) {
        const r = await app.inject({ method, url, headers: WS_HEADERS(2), payload: JSON.stringify(payload) });
        assert.equal(r.statusCode, expected, `${method} ${url} expected ${expected}, got ${r.statusCode}: ${r.body}`);
        assert.equal(String(r.body || '').includes('[object Object]'), false, `${method} ${url} must not leak [object Object]`);
      }
      assert.equal(dispatches, 0, 'Zero outbound fetches/dispatches across all rejected NEW-P2-1 probes');
    });
  } finally {
    await app.close();
  }
}

export function runPhase4A11CommentCastAndSurrogateTests() {
  const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const parenConcat = 'export const q = (sql, x) => sql`SELECT (${x} || \'{}\')::jsonb`;';
  const blockComment = 'export const q = (sql, x) => sql`SELECT ${x} /* comment */ ::jsonb`;';
  const lineComment = 'export const q = (sql, x) => sql`SELECT ${x} -- comment\n::jsonb`;';
  assert.ok(inspectRuntimeRawJsonbHygiene(parse(parenConcat), parenConcat, 'src/paren.mjs').length >= 1);
  assert.ok(inspectRuntimeRawJsonbHygiene(parse(blockComment), blockComment, 'src/comment.mjs').length >= 1);
  assert.ok(inspectRuntimeRawJsonbHygiene(parse(lineComment), lineComment, 'src/line-comment.mjs').length >= 1);

  const rawWire = JSON.parse('{"annotations_with_links":{"\\uD800__proto__":"/ideas/1/","Valid Tag":"/ideas/2/"},"\\uD800__proto__":{"evil":1}}');
  const cleanWire = sanitizeWireMetadata(rawWire, { parseJson: false });
  assert.deepEqual(Object.keys(cleanWire), ['annotations_with_links']);
  assert.deepEqual(Object.keys(cleanWire.annotations_with_links), ['Valid Tag']);

  const pin = formatPin({
    id: '900000000001',
    rich_metadata: JSON.parse('{"title":"Safe","\\u0000__proto__":{"evil":1},"\\uD800__proto__":{"evil":2}}'),
    seo_related_interests: [JSON.parse('{"name":"Valid","url":"/ideas/1/","\\u0000__proto__":{"evil":1},"\\uD800__proto__":{"evil":2}}')]
  });
  assert.deepEqual(Object.keys(pin.rich_metadata).sort(), ['title', 'url']);
  assert.deepEqual(Object.keys(pin.seo_related_interests[0]).sort(), ['name', 'url']);
}

export async function runPhase4A11Stage2EZeroCoercionTests() {
  const OBJ_LEAK_RE = /\[object\s+object\]|%5bobject%20object%5d/i;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces/i.test(q)) {
      if (/WHERE id =/i.test(q)) return WORKSPACES_FIXTURE.filter((w) => w.id === Number(vals[0]));
      return WORKSPACES_FIXTURE;
    }
    if (/FROM workspace_settings/i.test(q)) {
      return [{ workspace_id: 2, default_serp_top_n: 20, max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0, watchlist_sweep_interval_days: 7, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {}, rule_profiles: [], cookie_health: 'missing' }];
    }
    if (/FROM keyword_folders/i.test(q)) {
      return Number(vals[0]) === 20 && Number(vals[1]) === 2
        ? [{ id: 20, workspace_id: 2, name: 'WS2', serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }]
        : [];
    }
    if (/FROM workspace_watchlist/i.test(q)) {
      return [{ id: 401, workspace_id: 2, entity_type: 'creator', entity_key: 'ws2_chef', sweep_mode: 'metrics_only', is_paused: false, notes: '' }];
    }
    if (/FROM workspace_newborn_pins/i.test(q)) {
      return [{ workspace_id: 2, folder_id: 20, pin_id: '900000000001', stage: 'discovered', seed_query: 'pasta', metadata: {}, visual_annotations: ['pasta'] }];
    }
    if (/INSERT INTO|UPDATE |DELETE FROM/i.test(q)) {
      return [{ id: 401, workspace_id: 2, folder_id: 20, entity_type: 'creator', entity_key: 'ws2_chef', sweep_mode: 'metrics_only', pin_id: '900000000001', keyword: 'pasta', category: 'Food' }];
    }
    return [];
  });
  const fetchLogs = [];
  const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    await withMockedGlobalFetch(async (url, init) => {
      fetchLogs.push({ url: String(url), body: typeof init?.body === 'string' ? init.body : '' });
      return new Response(null, { status: 204 });
    }, async () => {
      const badVariants = [{ a: 1 }, { toString: 1, valueOf: 1 }];
      const cases = [];
      for (const obj of badVariants) {
        cases.push(
          ['POST', '/api/watchlist', { entity_type: 'creator', entity_key: obj, sweep_mode: 'full_sweep' }],
          ['POST', '/api/watchlist', { entity_type: 'domain', entity_key: obj }],
          ['POST', '/api/watchlist', { entity_type: 'creator', entity_key: 'valid_chef', notes: obj }],
          ['POST', '/api/watchlist', { entity_type: 'creator', entity_key: 'valid_chef', sweep_mode: obj }],
          ['PATCH', '/api/watchlist/401', { notes: obj }],
          ['PATCH', '/api/watchlist/401', { sweep_mode: obj }],
          ['DELETE', '/api/watchlist', { entity_type: 'creator', entity_key: obj }],
          ['POST', '/api/newborn/cluster/build', { seed_keyword: 'pasta', l1_interest: obj }],
          ['POST', '/api/newborn/cluster/build', { seed_keyword: 'pasta', exclude_terms: obj }],
          ['POST', '/api/newborn/cluster/build', { seed_keyword: 'pasta', exclude_terms: [obj] }],
          ['POST', '/api/newborn/cluster/build', { seed_keyword: 'pasta', include_terms: obj }],
          ['POST', '/api/newborn/cluster/build', { seed_keyword: 'pasta', include_terms: [obj] }],
          ['POST', '/api/keywords/intake', { folder_id: 20, keyword: 'pasta', category: obj }],
          ['POST', '/api/keywords/intake', { folder_id: 20, keyword: 'pasta', crawl_scope: obj }],
          ['POST', '/api/newborn/promote', { pin_ids: ['900000000001'], folder_id: 20, source: obj }]
        );
      }
      for (const [method, url, payload] of cases) {
        const sqlStart = sql.calls.length;
        const fetchStart = fetchLogs.length;
        const res = await app.inject({ method, url, headers: WS_HEADERS(2), payload: JSON.stringify(payload) });
        assert.equal(res.statusCode, 400, `${method} ${url} expected 400, got ${res.statusCode}: ${res.body}`);
        assert.equal(OBJ_LEAK_RE.test(String(res.body || '')), false, `${method} ${url} response leaked [object Object]: ${res.body}`);
        for (const call of sql.calls.slice(sqlStart)) {
          assert.equal(OBJ_LEAK_RE.test(JSON.stringify(call.values || [])), false, `${method} ${url} SQL params leaked [object Object]`);
        }
        assert.equal(fetchLogs.length - fetchStart, 0, `${method} ${url} must not fire outbound fetches on rejected payload`);
      }
    });
  } finally {
    await app.close();
  }
}

export function runPhase4A11Stage2EEmojiAndNestedCommentTests() {
  const rawWire = JSON.parse('{"annotations_with_links":{"\\uD800__proto__":"/ideas/1/","\\uDC00__proto__":"/ideas/2/","🍝 Pasta":"/ideas/3/","Valid":"/ideas/4/"},"\\uD800__proto__":{"evil":1},"🍝 Top":"ok"}');
  const cleanWire = sanitizeWireMetadata(rawWire, { parseJson: false });
  assert.deepEqual(Object.keys(cleanWire).sort(), ['annotations_with_links', '🍝 Top'].sort());
  assert.deepEqual(Object.keys(cleanWire.annotations_with_links).sort(), ['Valid', '🍝 Pasta'].sort());

  const pin = formatPin({
    id: '900000000001',
    rich_metadata: JSON.parse('{"title":"Safe","\\u0000__proto__":1,"\\uD800__proto__":1,"🍝 Note":"ok"}'),
    seo_related_interests: [JSON.parse('{"name":"🍝 Pasta","url":"/ideas/3/","\\u0000__proto__":1,"\\uD800__proto__":1}')]
  });
  assert.deepEqual(Object.keys(pin.rich_metadata).sort(), ['title', 'url', '🍝 Note'].sort());
  assert.deepEqual(Object.keys(pin.seo_related_interests[0]).sort(), ['name', 'url']);

  const nestedSql = 'export const q = (sql, x) => sql`SELECT ${x} /* outer /* inner */ still outer */ ::jsonb`;';
  const ast = acorn.parse(nestedSql, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  assert.ok(inspectRuntimeRawJsonbHygiene(ast, nestedSql, 'src/nested-comment.mjs').length >= 1);
}

export async function runPhase4A11Stage2FIngestNormalizerTests() {
  const OBJ_LEAK_RE = /\[object\s+object\]/i;
  const objA = { a: 1 };
  const coerceObj = { toString: 1, valueOf: 1 };

  // Probe C: mergeDuplicateMasterRow with { a: 1 } & { toString: 1, valueOf: 1 }
  const dupRes = prepareBatchIngestionPayload([
    { pin_id: '900000000003', title: '' },
    { pin_id: '900000000003', title: objA, description: objA, alt_text: coerceObj, image_url: objA, dominant_color: objA, creation_method: objA, rank_position: coerceObj, catalog_rank: coerceObj, vacuum_opportunity_score: coerceObj, keyword_id: 10 }
  ]);
  assert.equal(dupRes.rows.length, 1);
  assert.equal(OBJ_LEAK_RE.test(JSON.stringify(dupRes.rows)), false, `mergeDuplicateMasterRow leaked [object Object]: ${JSON.stringify(dupRes.rows)}`);

  // Probe D: numeric & timestamp fields with { toString: 1, valueOf: 1 }
  const numRes = prepareBatchIngestionPayload([
    { pin_id: '900000000004', title: 'Ok', save_count: coerceObj, repin_count: coerceObj, daily_save_velocity: coerceObj, delta_saves_24h: coerceObj, created_at_pinterest: coerceObj, rank_position: coerceObj, keyword_id: coerceObj, competitor_id: coerceObj }
  ]);
  assert.equal(numRes.rows.length, 1);
  assert.equal(numRes.rows[0].title, 'Ok');
  assert.equal(numRes.rows[0].save_count, null);
  assert.equal(numRes.rows[0].created_at_pinterest, null);
  assert.equal(OBJ_LEAK_RE.test(JSON.stringify(numRes)), false);

  // Probes A & B + auth-gate /api/internal/ingest validation over live HTTP
  const capturedBatches = [];
  const sql = createMockSql((q, vals) => {
    if (/jsonb_to_recordset/i.test(q)) {
      capturedBatches.push(vals);
      return [{ pin_id: '900000000001', inserted: true }];
    }
    return [];
  });
  const app = makeTestApp({ sql });
  try {
    // Unauthenticated request still returns 401 first
    const unauth = await app.inject({ method: 'POST', url: '/api/internal/ingest', headers: { 'content-type': 'application/json' }, payload: JSON.stringify([1, 2]) });
    assert.equal(unauth.statusCode, 401);

    // Authenticated non-object body & non-string creator/type rejected with 400
    const badArr = await app.inject({ method: 'POST', url: '/api/internal/ingest', headers: WS_HEADERS(1), payload: JSON.stringify([1, 2]) });
    assert.equal(badArr.statusCode, 400);
    const badCreator = await app.inject({ method: 'POST', url: '/api/internal/ingest', headers: WS_HEADERS(1), payload: JSON.stringify({ creator: objA, pins: [] }) });
    assert.equal(badCreator.statusCode, 400);
    const badType = await app.inject({ method: 'POST', url: '/api/internal/ingest', headers: WS_HEADERS(1), payload: JSON.stringify({ type: coerceObj, pins: [] }) });
    assert.equal(badType.statusCode, 400);

    // Probe A: { a: 1 } across 10 UMP fields -> 0 [object Object] in SQL jsonb_to_recordset
    const resA = await app.inject({
      method: 'POST',
      url: '/api/internal/ingest',
      headers: WS_HEADERS(1),
      payload: JSON.stringify({
        pins: [{
          pin_id: '900000000001', title: objA, description: objA, alt_text: objA, domain: objA,
          board_name: objA, creator_username: objA, image_url: objA, dominant_color: objA, creation_method: objA
        }]
      })
    });
    assert.equal(resA.statusCode, 202);

    // Probe B: { toString: 1, valueOf: 1 } + valid neighbor pin -> batch succeeds & neighbor pin persists
    const resB = await app.inject({
      method: 'POST',
      url: '/api/internal/ingest',
      headers: WS_HEADERS(1),
      payload: JSON.stringify({
        pins: [
          { pin_id: '900000000001', title: coerceObj, save_count: coerceObj },
          { pin_id: '900000000002', title: 'Valid Neighbor Pin', save_count: 42 }
        ]
      })
    });
    assert.equal(resB.statusCode, 202);
    await app.taskQueue.drain(3000);
    assert.ok(capturedBatches.length >= 2, `Expected both ingest batches to run SQL, got ${capturedBatches.length}`);
    const serialized = JSON.stringify(capturedBatches);
    assert.equal(OBJ_LEAK_RE.test(serialized), false, `SQL batch leaked [object Object]: ${serialized.slice(0, 300)}`);
    assert.ok(serialized.includes('Valid Neighbor Pin'), 'Valid neighbor pin 900000000002 must survive hostile sibling');
  } finally {
    await app.close();
  }
}
