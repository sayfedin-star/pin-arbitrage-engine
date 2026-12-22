/**
 * tests/125-wave2c-backend-pagination-envelopes.test.mjs
 *
 * Wave 2 Track W2-C backend regression & contract tests:
 * - [P1-13] GET /api/folders/:id/creators server pagination (>25, <65 KiB) & linked_ids mode
 * - [P1-14] GET /api/creators/:username/boards/:boardId/latest-pins can_track_pins envelope
 * - [P1-15] GET /api/creators/all-pins & /api/creators/boards/:boardId/pins offset + board_kpis
 *           and POST /api/creators/tracked-pins/bulk include_curators / scope:'ecosystem'
 * - [P1-16] GET /api/domains CSV export unclamped (>50 up to 10,000) vs UI 50-clamp &
 *           GET /api/folders/:id/domains (+ /pinned-domains) server pagination (>25, <65 KiB)
 * - [P1-17] fetchUniversalPinDossier default related_pins sort === 'velocity'
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  okJson,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';
import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { bulkEnrollTrackedPins } from '../src/modules/creators/tracked-pins-service.mjs';
import { fetchUniversalPinDossier } from '../src/modules/pins/dossier-reader.mjs';
import { queryBoardPinKpis } from '../src/routes/creators-board-pins-helpers.mjs';

const FOLDER_ROW = { id: 5, workspace_id: 1, name: 'Q4 Niche', slug: 'q4-niche', is_archived: false };

function makeCreatorsFixture(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: 100 + i + 1,
    competitor_id: 100 + i + 1,
    username: `creator_${String(i + 1).padStart(3, '0')}`,
    display_name: `Creator ${i + 1}`,
    follower_count: (count - i) * 1000,
    monthly_views: (count - i) * 5000,
    pin_count: 50 + i,
    domain: `site${i + 1}.example.com`,
    notes: 'x'.repeat(240),
    is_tracked: true,
    linked_at: '2026-12-01T00:00:00Z'
  }));
}

function makePinnedDomainsFixture(count) {
  return Array.from({ length: count }, (_, i) => ({
    domain: `pinned-${String(i + 1).padStart(3, '0')}.example.com`,
    notes: 'n'.repeat(180),
    pinned_at: '2026-12-01T00:00:00Z',
    pin_count: 10 + i,
    total_saves: 500 + i * 20
  }));
}

describe('125.1 [P1-13] Campaign Creators Server Pagination (>25) & linked_ids Mode', () => {
  it('paginates >25 creators via limit/offset/q/sort under 65 KiB and serves linked_ids for Assign modal', async () => {
    const creators60 = makeCreatorsFixture(60);
    const sql = createMockSql((q) => {
      if (/FROM\s+(?:public\.)?keyword_folders\b/i.test(q)) return [FOLDER_ROW];
      if (/folder_competitor_items\b/i.test(q)) return creators60;
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const p1 = await app.inject({
        method: 'GET',
        url: '/api/folders/5/creators?limit=25&offset=0&sort=followers',
        headers: makeWsHeaders(1)
      });
      assert.equal(p1.statusCode, 200);
      assert.ok(Buffer.byteLength(p1.body, 'utf8') < 65536, 'Page 1 must stay strictly under 65 KiB');
      const d1 = p1.json();
      assert.equal(d1.total, 60);
      assert.equal(d1.limit, 25);
      assert.equal(d1.offset, 0);
      assert.equal(d1.has_more, true);
      assert.equal(d1.creators.length, 25);
      assert.equal(d1.creators[0].id, 101);

      const p3 = await app.inject({
        method: 'GET',
        url: '/api/folders/5/creators?limit=25&offset=50&sort=followers',
        headers: makeWsHeaders(1)
      });
      assert.equal(p3.statusCode, 200);
      const d3 = p3.json();
      assert.equal(d3.total, 60);
      assert.equal(d3.offset, 50);
      assert.equal(d3.has_more, false);
      assert.equal(d3.creators.length, 10);
      assert.equal(d3.creators[0].id, 151);

      const filtered = await app.inject({
        method: 'GET',
        url: '/api/folders/5/creators?q=creator_042',
        headers: makeWsHeaders(1)
      });
      assert.equal(filtered.statusCode, 200);
      const df = filtered.json();
      assert.equal(df.total, 1);
      assert.equal(df.creators[0].username, 'creator_042');

      const idsRes = await app.inject({
        method: 'GET',
        url: '/api/folders/5/creators?linked_ids=true',
        headers: makeWsHeaders(1)
      });
      assert.equal(idsRes.statusCode, 200);
      assert.ok(Buffer.byteLength(idsRes.body, 'utf8') < 65536);
      const idsJson = idsRes.json();
      assert.equal(idsJson.total, 60);
      assert.equal(idsJson.linked_ids.length, 60);
      assert.ok(idsJson.linked_ids.includes(142), 'Creator #42 (>25) must be included in linked_ids');
      assert.ok(idsJson.linked_ids.includes(160), 'Creator #60 must be included in linked_ids');
    } finally {
      await app.close();
    }
  });
});

describe('125.2 [P1-14] Board Peek 50 can_track_pins & Enrolled Competitor Envelope', () => {
  it('returns competitor_id, is_enrolled_competitor, and can_track_pins:true for enrolled creators', async () => {
    resetAllPinterestCircuitBreakers();
    const sql = createMockSql((q) => {
      if (/competitor_profiles\b/i.test(q)) {
        return [{
          id: 77,
          username: 'alpha_creator',
          display_name: 'Alpha Creator',
          profile_status: 'active',
          owned: true,
          has_full_sweep: true,
          watchlist_mode: 'full_sweep',
          is_paused: false,
          workspace_id: 1
        }];
      }
      if (/FROM\s+(?:public\.)?competitor_boards\b/i.test(q)) {
        return [{
          id: 9,
          board_id: '987654321012345',
          competitor_id: 77,
          name: 'Dinner Recipes',
          url: '/alpha_creator/dinner-recipes/',
          pin_count: 140,
          follower_count: 2500,
          metadata: {}
        }];
      }
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const pidgetsPayload = {
        status: 'success',
        data: {
          board: { id: '987654321012345', name: 'Dinner Recipes', url: '/alpha_creator/dinner-recipes/', pin_count: 140 },
          pins: [
            { id: '111111111111111', description: 'Pasta', repin_count: 42, link: 'https://alpha.example/pasta', images: { '237x': { url: 'https://i.pinimg.com/237x/a.jpg' } } }
          ]
        }
      };
      await withMockedGlobalFetch(async () => okJson(pidgetsPayload), async () => {
        const res = await app.inject({
          method: 'GET',
          url: '/api/creators/alpha_creator/boards/987654321012345/latest-pins',
          headers: makeWsHeaders(1)
        });
        assert.equal(res.statusCode, 200);
        const data = res.json();
        assert.equal(data.competitor_id, 77);
        assert.equal(data.is_enrolled_competitor, true);
        assert.equal(data.is_tracked_in_workspace, true);
        assert.equal(data.can_track_pins, true);
        assert.equal(data.preview_only, false);
        assert.equal(data.is_personal_account, false);
        assert.equal(data.pins.length, 1);
      });
    } finally {
      await app.close();
    }
  });
});

describe('125.3 [P1-15] Dedicated Board Detail Server Pagination (>100) & Curator Bulk Scope', () => {
  it('returns offset, has_more, and full-board board_kpis on /api/creators/all-pins and /api/creators/boards/:boardId/pins', async () => {
    const sql = createMockSql((q) => {
      if (/winning_pins_count/i.test(q) && /product_pins_count/i.test(q)) {
        return [{
          indexed_pins: 140,
          total_saves: 54200,
          winning_pins_count: 29,
          product_pins_count: 17
        }];
      }
      if (/FROM\s+(?:public\.)?competitor_boards\b/i.test(q)) {
        return [{
          id: 9,
          board_id: '987654321012345',
          competitor_id: 77,
          username: 'alpha_creator',
          name: 'Dinner Recipes',
          url: '/alpha_creator/dinner-recipes/',
          pin_count: 140,
          follower_count: 2500
        }];
      }
      if (/competitor_profiles\b/i.test(q)) {
        return [{
          id: 77,
          username: 'alpha_creator',
          display_name: 'Alpha Creator',
          profile_status: 'active',
          owned: true,
          has_full_sweep: true,
          watchlist_mode: 'full_sweep',
          is_paused: false,
          workspace_id: 1
        }];
      }
      if (/COUNT\(\*\)|total_count/i.test(q)) {
        return [{ total_count: 140, total: 140 }];
      }
      if (/FROM\s+(?:public\.)?universal_master_pins\b/i.test(q)) {
        return Array.from({ length: 40 }, (_, i) => ({
          pin_id: String(200000000000000 + 100 + i),
          title: `Board Pin ${101 + i}`,
          save_count: 300 + i,
          daily_save_velocity: 12.5,
          board_name: 'Dinner Recipes',
          board_id: '987654321012345',
          total_count: 140
        }));
      }
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const r1 = await app.inject({
        method: 'GET',
        url: '/api/creators/all-pins?id=77&board=Dinner%20Recipes&board_id=987654321012345&limit=50&offset=100&include_board_kpis=true&refresh=true',
        headers: makeWsHeaders(1)
      });
      assert.equal(r1.statusCode, 200);
      const d1 = r1.json();
      assert.equal(d1.offset, 100);
      assert.equal(d1.has_more, false);
      assert.equal(d1.board_kpis.indexed_pins, 140);
      assert.equal(d1.board_kpis.total_saves, 54200);
      assert.equal(d1.board_kpis.winning_pins_count, 29);
      assert.equal(d1.board_kpis.product_pins_count, 17);

      const r2 = await app.inject({
        method: 'GET',
        url: '/api/creators/boards/987654321012345/pins?limit=50&offset=0&refresh=true',
        headers: makeWsHeaders(1)
      });
      assert.equal(r2.statusCode, 200);
      const d2 = r2.json();
      assert.equal(d2.board_id, '987654321012345');
      assert.equal(d2.offset, 0);
      assert.equal(d2.board_kpis.indexed_pins, 140);
      assert.equal(d2.board_kpis.total_saves, 54200);
    } finally {
      await app.close();
    }
  });

  it('honors includeCurators / scope:"ecosystem" in bulkEnrollTrackedPins filter mode', async () => {
    let capturedCandidateQuery = null;
    const sql = createMockSql((q, vals) => {
      if (/candidate_pins AS MATERIALIZED/i.test(q)) {
        capturedCandidateQuery = { sql: q, vals };
        return [{ pin_id: '900000000000001' }, { pin_id: '900000000000002' }];
      }
      if (/INSERT INTO workspace_creator_tracked_pins/i.test(q)) {
        return [{ pin_id: '900000000000001' }, { pin_id: '900000000000002' }];
      }
      if (/competitor_profiles\b/i.test(q)) {
        return [{
          id: 77,
          username: 'alpha_creator',
          website_url: 'https://alpha-recipes.com',
          metadata: { domain_verified: true }
        }];
      }
      return [];
    });

    const res = await bulkEnrollTrackedPins(sql, {
      workspaceId: 1,
      competitorId: 77,
      mode: 'filter',
      includeCurators: true,
      scope: 'ecosystem',
      filters: { min_saves: 100 }
    });
    assert.equal(res.mode, 'filter');
    assert.equal(res.competitor_id, 77);
    assert.ok(capturedCandidateQuery, 'Expected candidate_pins SQL query to run');
    assert.ok(
      capturedCandidateQuery.vals.some((v) => Array.isArray(v) && v.includes('alpha-recipes.com')),
      'Expected creator verified domain array to be bound for third-party curator matching'
    );
    assert.ok(
      capturedCandidateQuery.vals.includes(true),
      'Expected matchCuratorsOnDomains=true to be bound when includeCurators/ecosystem scope is enabled'
    );
  });
});

describe('125.4 [P1-16] Campaign CSV Export (>50 up to 10,000) & Pinned Domains Pagination (>25)', () => {
  it('unclamps campaign GET /api/domains when export=csv&for_export=true while keeping UI clamped to 50', async () => {
    const capturedLimits = [];
    const makeRows = (n) => Array.from({ length: n }, (_, i) => ({
      domain: `dom-${i + 1}.example.com`,
      total_pins: 10 + i,
      total_saves: 500 + i * 10,
      avg_daily_velocity: 4.5,
      visibility_score: 80 - i * 0.1,
      total_count: 120
    }));
    const sql = createMockSql((q, vals) => {
      if (/FROM\s+(?:public\.)?keyword_folders\b/i.test(q)) return [FOLDER_ROW];
      if (/LIMIT\s+\$\d+\s+OFFSET\s+\$\d+/i.test(q)) {
        const nums = vals.filter((v) => typeof v === 'number');
        const lim = nums[nums.length - 2] ?? 50;
        capturedLimits.push(lim);
        return makeRows(Math.min(120, lim));
      }
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const uiRes = await app.inject({
        method: 'GET',
        url: '/api/domains?folder_id=5&limit=10000&refresh=true',
        headers: makeWsHeaders(1)
      });
      assert.equal(uiRes.statusCode, 200);
      const uiData = uiRes.json();
      assert.ok(uiData.domains.length <= 50, `Normal campaign UI request must clamp to <= 50, got ${uiData.domains.length}`);

      const expRes = await app.inject({
        method: 'GET',
        url: '/api/domains?folder_id=5&limit=10000&export=csv&for_export=true',
        headers: makeWsHeaders(1)
      });
      assert.equal(expRes.statusCode, 200);
      const expData = expRes.json();
      assert.equal(expData.domains.length, 120, 'Export request must return all 120 rows without 50-row clamp');
      assert.ok(capturedLimits.includes(2000), 'Export query must cap limit to 2000 when passing to DB');
    } finally {
      await app.close();
    }
  });

  it('paginates >25 pinned domains on both /api/folders/:id/domains and /api/folders/:id/pinned-domains under 65 KiB', async () => {
    const pinned60 = makePinnedDomainsFixture(60);
    const sql = createMockSql((q) => {
      if (/FROM\s+(?:public\.)?keyword_folders\b/i.test(q)) return [FOLDER_ROW];
      if (/folder_pinned_domains\b/i.test(q)) return pinned60;
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const r1 = await app.inject({
        method: 'GET',
        url: '/api/folders/5/pinned-domains?limit=25&offset=0',
        headers: makeWsHeaders(1)
      });
      assert.equal(r1.statusCode, 200);
      assert.ok(Buffer.byteLength(r1.body, 'utf8') < 65536);
      const d1 = r1.json();
      assert.equal(d1.total, 60);
      assert.equal(d1.pinned_domain_count, 60);
      assert.equal(d1.has_more, true);
      assert.equal(d1.domains.length, 25);

      const r3 = await app.inject({
        method: 'GET',
        url: '/api/folders/5/domains?limit=25&offset=50',
        headers: makeWsHeaders(1)
      });
      assert.equal(r3.statusCode, 200);
      const d3 = r3.json();
      assert.equal(d3.total, 60);
      assert.equal(d3.offset, 50);
      assert.equal(d3.has_more, false);
      assert.equal(d3.domains.length, 10);
      assert.equal(d3.domains[0].domain, 'pinned-051.example.com');
    } finally {
      await app.close();
    }
  });
});

describe('125.5 [P1-17] Pin Dossier Initial Related Pins Sort Parity (velocity)', () => {
  it('orders initial related_pins by velocity matching client-related default', async () => {
    const relatedQueries = [];
    const sql = createMockSql((q) => {
      if (/ws_rel_anchors/i.test(q)) {
        relatedQueries.push(q);
        return [];
      }
      if (/WITH\s+pin_row\s+AS/i.test(q)) {
        return [{
          pin_id: '123456789012345',
          title: 'Velocity Test Pin',
          save_count: 500,
          daily_save_velocity: 18.2,
          clean_domain: 'recipes.example'
        }];
      }
      return [];
    });
    const dossier = await fetchUniversalPinDossier({ sql, pinId: '123456789012345', workspaceId: 1, bypassCache: true });
    assert.equal(dossier.success, true);
    const relQuery = relatedQueries.find((q) => /ws_rel_anchors/i.test(q));
    assert.ok(relQuery, 'Expected related pins CTE query in fetchUniversalPinDossier');
    assert.match(relQuery, /filtered_pin_ids/i, 'Velocity sort must compute workspace velocity across filtered_pin_ids before pagination');
    assert.match(relQuery, /sort_velocity\s+DESC\s+NULLS\s+LAST/i, 'Initial related_pins ORDER BY must sort by sort_velocity DESC NULLS LAST');
  });

  it('rethrows fatal PG SQLSTATE errors (42703/42P01) in queryBoardPinKpis instead of swallowing', async () => {
    const fatalSql = createMockSql(() => {
      throw Object.assign(new Error('column ump.missing_col does not exist'), { code: '42703' });
    });
    await assert.rejects(
      () => queryBoardPinKpis(fatalSql, { competitorId: 5, workspaceId: 1, hasFullSweep: true, normCreator: 'alpha', boardId: '9911', boardName: '' }),
      (err) => err?.code === '42703'
    );
    const transientSql = createMockSql(() => { throw new Error('ECONNRESET'); });
    assert.equal(await queryBoardPinKpis(transientSql, { competitorId: 5, workspaceId: 1, hasFullSweep: true, normCreator: 'alpha', boardId: '9911', boardName: '' }), null);
  });
});
