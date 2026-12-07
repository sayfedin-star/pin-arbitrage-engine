/**
 * tests/helpers/t14-targets-and-immunity-tests.mjs
 *
 * Extracted behavioral tests for Suite 14 Part 1 (Phase 4A.10 Suites 1 & 2):
 * Single-truth creator target resolution, presence-aware IDs, `mode: 'filter'`
 * SQL workspace guard, non-swapping downstream services, non-primitive scalar immunity,
 * `__proto__` blocking, and route-level URL key sanitization.
 */

import assert from 'node:assert/strict';

import {
  TEST_API_KEY,
  makeTestApp,
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { sanitizeForJsonb } from '../../src/utils.mjs';
import { sanitizeWireMetadata } from '../../src/domain/wire-sanitizer.mjs';
import { normalizeMetadata } from '../../src/modules/pins/dossier-normalizers.mjs';
import { resolveLocalCompetitorId } from '../../src/modules/creators/competitors-seeds-repo.mjs';
import { listCompetitorAccountPins } from '../../src/modules/creators/creator-pins-list.mjs';
import { getCompetitorBoards } from '../../src/modules/creators/boards-read-and-detail.mjs';
import { getCompetitorDetail } from '../../src/modules/creators/creator-detail-service.mjs';
import { bulkEnrollTrackedPins } from '../../src/modules/creators/tracked-pins-service.mjs';

export const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

export const WS_HEADERS = (wid = 2, extra = {}) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json',
  ...extra
});

export const DBL = 'AT&amp;amp;T &amp;lt;script&amp;gt; &#x26;#x27;';
export const ONCE = 'AT&amp;T &lt;script&gt; &#x27;';
export const unwrapJsonb = (v) => {
  const raw = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
};

export async function runPhase4A10CreatorTargetMismatchTests() {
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
    if (/creator_workspaces/i.test(q)) {
      const arg = vals[0];
      const cid = Number(arg);
      const uname = String(arg || '').toLowerCase();
      const wid = Number(vals[vals.length - 1]);
      if ((cid === 201 || uname === 'ws2_chef') && wid === 2) return [{ id: 201, username: 'ws2_chef', owned: true, other_workspace_count: 0 }];
      if ((cid === 101 || uname === 'ws1_secret') && wid === 1) return [{ id: 101, username: 'ws1_secret', owned: true, other_workspace_count: 0 }];
      if ((cid === 101 || uname === 'ws1_secret') && wid === 2) return [{ id: 101, username: 'ws1_secret', owned: false, other_workspace_count: 1 }];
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
        { method: 'GET', url: '/api/creators/tracked-pins?competitor_id=201&username=ws1_secret' },
        { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret', mode: 'filter' }) },
        { method: 'POST', url: '/api/creators/status', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret', is_active: false }) },
        { method: 'POST', url: '/api/creators/dispatch-crawl', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret', crawl_mode: 'metrics_only', execution_mode: 'fleet' }) },
        { method: 'POST', url: '/api/creators/dispatch-crawl', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret', crawl_mode: 'refresh', execution_mode: 'fleet' }) },
        { method: 'DELETE', url: '/api/creators', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret' }) },
        { method: 'DELETE', url: '/api/creators?competitor_id=201', payload: JSON.stringify({ username: 'ws1_secret' }) },
        { method: 'POST', url: '/api/folders/20/creators', payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret' }) },
        { method: 'DELETE', url: '/api/folders/20/creators/201', payload: JSON.stringify({ username: 'ws1_secret' }) }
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
        { method: 'DELETE', url: '/api/folders/20/creators/101', payload: JSON.stringify({ username: 'ws2_chef' }) }
      ];
      for (const req of foreignCases) {
        const r = await app.inject({ ...req, headers: WS_HEADERS(2) });
        assert.equal(r.statusCode, 404, `Expected 404 on foreign ID for ${req.method} ${req.url}, got ${r.statusCode}: ${r.body}`);
      }

      // 3. REM-P2-2: Presence-aware empty/null scalar IDs must return 400 (zero username fallback, zero unscoped queries/deletes)
      const emptyIdCases = [
        { method: 'POST', url: '/api/creators/dispatch-crawl', payload: JSON.stringify({ competitor_id: '', username: 'ws2_chef' }) },
        { method: 'POST', url: '/api/creators/dispatch-crawl', payload: JSON.stringify({ competitor_id: null, username: 'ws2_chef' }) },
        { method: 'GET', url: '/api/creators/boards?competitor_id=&username=ws2_chef' },
        { method: 'GET', url: '/api/creators/detail?competitor_id=&username=ws2_chef' },
        { method: 'GET', url: '/api/creators/all-pins?competitor_id=' },
        { method: 'GET', url: '/api/creators/tracked-pins?competitor_id=' },
        { method: 'DELETE', url: '/api/creators/tracked-pins?competitor_id=' },
        { method: 'DELETE', url: '/api/creators/related-pins/seeds?seed_id=' },
        { method: 'DELETE', url: '/api/creators/snapshot', payload: JSON.stringify({ snapshot_id: '' }) },
        { method: 'DELETE', url: '/api/creators', payload: JSON.stringify({ competitor_id: '', username: 'ws2_chef' }) },
        { method: 'POST', url: '/api/folders/20/creators', payload: JSON.stringify({ competitor_id: '', username: 'ws2_chef' }) },
        { method: 'DELETE', url: '/api/folders/20/creators/201', payload: JSON.stringify({ competitor_id: null, username: 'ws2_chef' }) }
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
}

export async function runPhase4A10FilterGuardAndNoSwapTests() {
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
  assert.match(insertSql, /EXISTS\s*\(\s*SELECT 1 FROM folder_competitor_items/i, 'mode: filter SQL must enforce folder_competitor_items workspace ownership');
  assert.match(insertSql, /EXISTS\s*\(\s*SELECT 1 FROM workspace_watchlist/i, 'mode: filter SQL must include workspace_watchlist ownership');
  assert.match(insertSql, /sweep_mode\s*=\s*'full_sweep'/i, 'mode: filter SQL must enforce full_sweep gate for catalog pins');

  // 2. Downstream services MUST NEVER swap explicit numeric competitorId via username / expectedUsername
  const swapSql = createMockSql((q, vals) => {
    if (/SELECT id FROM competitor_profiles WHERE id = .* AND LOWER\(username\) =/i.test(q)) {
      return (Number(vals[0]) === 201 && String(vals[1]).toLowerCase() === 'ws2_chef') ? [{ id: 201 }] : [];
    }
    if (/SELECT id, username FROM competitor_profiles WHERE id =/i.test(q)) {
      return Number(vals[0]) === 201 ? [{ id: 201, username: 'ws2_chef' }] : [];
    }
    if (/SELECT \* FROM competitor_profiles WHERE id =/i.test(q)) {
      return Number(vals[0]) === 201 ? [{ id: 201, username: 'ws2_chef' }] : [];
    }
    if (/WHERE LOWER\(username\)/i.test(q)) {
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
}

export async function runPhase4A10ScalarImmunityAndProtoTests() {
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
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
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
      assert.equal(json.creator_summary?.profile_url || '', '', `Variant #${i} creator_summary.profile_url must not leak coerced object`);
      if (i === 3) {
        assert.notEqual(json.creative?.is_carousel, true, '__proto__ must not smuggle is_carousel: true');
        assert.equal(json.creative?.tracked_link, null, '__proto__ must not smuggle tracked_link');
        assert.equal(json.creative?.metadata, undefined, 'Raw metadata must be omitted from canonical wire payload');
        assert.equal(json.creative?.board_url, 'https://www.pinterest.com/alice/board/', 'P1-1.3b: relative board_url must resolve to canonical Pinterest URL');
        const sanMeta = sanitizeWireMetadata(hostileVariants[3]);
        assert.equal(sanMeta.is_carousel, undefined, '__proto__ must not smuggle metadata.is_carousel');
        assert.equal(sanMeta.utm_link, undefined, '__proto__ must not smuggle utm_link');
        assert.equal(sanMeta.imageURL, undefined, 'NEW-P2-3: relative imageURL must be stripped');
        assert.equal(sanMeta.destinationURL, undefined, 'NEW-P2-3: relative destinationURL must be stripped');
        assert.equal(sanMeta.URL, undefined, 'NEW-P2-3: relative URL must be stripped');
        assert.equal(sanMeta.HREF, undefined, 'NEW-P2-3: javascript HREF must be stripped');
        assert.equal(sanMeta.evil_board_url, undefined, 'NEW-P2-3: evil_board_url relative path must be stripped');
        assert.equal(sanMeta.board_url, '/alice/board/', 'NEW-P2-3: allowlisted board_url must be preserved');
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
}
