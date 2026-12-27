/**
 * tests/153-pr33-pins-related-and-newborn-payload-fortress.test.mjs
 *
 * Behavioral & adversarial regression suite for PR #33 Worker 2 (`pins-and-newborn`):
 * - P1-09: B-Tree `54000` prevention (`seed_query <= 240`, ASCII `<= 2048` / host `<= 253` `destination_url`)
 * - P1-13: Exact `VARCHAR(N)` clamps (`22001`) across `ingest-normalizer`, `catalog-hydration`, `batch-writer-joins`, `harvester-db`
 * - P1-14: Fatal PG SQLSTATE propagation + redacted `console.warn` in `four-pillar-sync`
 * - P2-27: Pre-dedup key collapse (`21000`) & numeric `pin_id` enforcement (`23503`/`23514`)
 * - P2-28: Numeric `SMALLINT`/`INT4`/`BIGINT` upper clamps & `NaN`/`Infinity`/`NOT NULL` guards
 * - P2-29: Strict `TIMESTAMPTZ` year/calendar bounds & `DATE` rollover rejection (`22007`/`22008`)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import {
  parseStrictNonNegMetric, parseStrictBigIntMetric, safeParseIsoTimestamp, mergeSerpPositionRow
} from '../src/modules/pins/ingest-normalizer-fields.mjs';
import { normalizePinResourceDetails, upsertMasterCatalogNonDestructiveTx } from '../src/modules/pins/catalog-hydration.mjs';
import {
  upsertSerpPositionsBatch, upsertCompetitorBoardPinsBatch, promoteUnresolvedGuestPinsBatch, upsertSerpDailyHistoryBatch
} from '../src/modules/pins/batch-writer-joins.mjs';
import { tombstoneMasterPins, applyLiveTombstoneOverrides } from '../src/modules/pins/tombstone.mjs';
import { syncPinAcrossAllFourPillars } from '../src/modules/pins/four-pillar-sync.mjs';
import { bulkCreateClusterSeedsService } from '../src/modules/related-pins/seed-writer.mjs';
import { extractCreatorAndLinkMeta, deduplicateAndSortCandidateEdges } from '../src/modules/related-pins/graph-writer-normalize.mjs';
import { upsertStagedCandidatesBatch } from '../src/modules/newborn/harvester-db.mjs';
import { persistStagedCandidatesTx } from '../src/modules/newborn/harvester-db-upsert-sql.mjs';
import { upsertClusterKeywords } from '../src/modules/newborn/cluster-keywords-repo.mjs';
import { parseSmartHuntInput } from '../src/modules/newborn/surface-normalizers-helpers.mjs';
import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const VALID_4DIGIT_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function unwrapJsonParam(val) {
  const raw = val && typeof val === 'object' && 'value' in val ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

function makePgErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

describe('153.1 [P1-09] B-Tree 54000 Fortress: seed_query <= 240 & ASCII destination_url', () => {
  it('caps parseSmartHuntInput queries/ideas/boards at <= 240 chars without splitting surrogate pairs', () => {
    const longAscii = parseSmartHuntInput('autumn porch decor '.repeat(30));
    assert.equal(longAscii.kind, 'query');
    assert.ok(longAscii.query.length <= 240);

    const emojiFlood = parseSmartHuntInput(`a${'🔥'.repeat(160)}`);
    assert.equal(emojiFlood.kind, 'query');
    assert.ok(emojiFlood.query.length <= 240);
    assert.equal(LONE_SURROGATE_RE.test(emojiFlood.query), false);

    const longIdea = parseSmartHuntInput(`https://www.pinterest.com/ideas/${'cozy-soup-'.repeat(35)}/9001234/`);
    assert.equal(longIdea.kind, 'idea');
    assert.ok(longIdea.query.length <= 240);

    const longBoard = parseSmartHuntInput(`https://www.pinterest.com/homedesigner/${'minimalist-living-'.repeat(20)}/`);
    assert.equal(longBoard.kind, 'board');
    assert.ok(longBoard.query.length <= 240);
    assert.ok(longBoard.board.board_slug.length <= 256);

    assert.equal(parseSmartHuntInput('\u0000\uD800   '), null);
  });

  it('caps seed_query <= 240 in harvester-db and routes emoji/overlong destination_url through sanitizeDestinationUrl', async () => {
    const sql = createMockSql(() => []);
    const res = await upsertStagedCandidatesBatch(sql, [{
      pin_id: '1530000000001', title: 'B-Tree Safe Candidate', seed_query: '🔥'.repeat(180),
      first_surface: 'pin_serp_capsules', save_count: 42
    }], { workspaceId: 1, runId: 77, rootSeedQuery: 'x'.repeat(400) });

    assert.equal(res.upserted, 1);
    const wnpRow = unwrapJsonParam(sql.calls.find((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql)).values[0])[0];
    const nrcRow = unwrapJsonParam(sql.calls.find((c) => /INSERT INTO newborn_run_candidates/i.test(c.sql)).values[0])[0];
    assert.ok(wnpRow.seed_query.length <= 240);
    assert.equal(LONE_SURROGATE_RE.test(wnpRow.seed_query), false);
    assert.ok(nrcRow.seed_query.length <= 240);

    const unicodeDest = `https://example.com/${'🔥'.repeat(900)}`;
    const hugeHost = `https://${'sub.'.repeat(70)}example.com/path`;
    const batch = prepareBatchIngestionPayload([
      { pin_id: '1530000000002', destination_url: unicodeDest },
      { pin_id: '1530000000003', destination_url: hugeHost }
    ]);
    const r2 = batch.rows.find((r) => r.pin_id === '1530000000002');
    const r3 = batch.rows.find((r) => r.pin_id === '1530000000003');
    assert.ok(r2.destination_url && r2.destination_url.length <= 2048);
    assert.ok(Buffer.byteLength(r2.destination_url.slice(0, 1024), 'utf8') <= 1024);
    assert.equal(r3.destination_url, null);

    const hyd = normalizePinResourceDetails({ pin_id: '1530000000002', destination_url: unicodeDest });
    assert.ok(hyd.destination_url.length <= 2048);
    assert.ok(Buffer.byteLength(hyd.destination_url.slice(0, 1024), 'utf8') <= 1024);
  });
});

describe('153.2 [P1-13] Exact VARCHAR(N) Clamping Across Pins, Hydration, Joins & Newborn', () => {
  it('enforces exact UMP & competitor_board_pins VARCHAR limits in ingest-normalizer', () => {
    const payload = prepareBatchIngestionPayload([{
      pin_id: '1530000000101',
      board_id: `b_${'9'.repeat(120)}`,
      board_name: `${'Autumn Porch Decor Ideas '.repeat(18)}🔥`,
      dominant_color: `#${'a'.repeat(90)}`,
      creator_username: `@${'c'.repeat(190)}`,
      pinner_username: `@${'p'.repeat(190)}`,
      origin_creator_username: `@${'o'.repeat(190)}`,
      upload_provenance: `PROV_${'X'.repeat(120)}`,
      competitor_id: 9,
      domain: 'blog.example.com',
      destination_url: 'https://blog.example.com/post'
    }], { pillar: `pillar_${'z'.repeat(80)}` });

    const row = payload.rows[0];
    assert.equal(row.board_id.length, 64);
    assert.ok(row.board_slug.length <= 256);
    assert.equal(LONE_SURROGATE_RE.test(row.board_slug), false);
    assert.equal(row.dominant_color.length, 32);
    assert.equal(row.first_discovered_pillar.length, 32);
    assert.equal(row.creator_username.length, 128);
    assert.equal(row.pinner_username.length, 128);
    assert.equal(row.origin_creator_username.length, 128);
    assert.equal(row.upload_provenance.length, 64);
    assert.equal(payload.competitorRows[0].board_id.length, 64);
  });

  it('clamps VARCHAR columns in catalog-hydration, batch-writer-joins, graph-writer-normalize & harvester-db', async () => {
    const norm = normalizePinResourceDetails({
      pin_id: '1530000000102', creator_username: 'u'.repeat(200), pinner_username: 'p'.repeat(200),
      origin_creator_username: 'o'.repeat(200), board_id: 'b'.repeat(100), board_slug: 's'.repeat(300),
      dominant_color: '#1234567890abcdef1234567890abcdef12345678'
    });
    assert.deepEqual([norm.creator_username.length, norm.pinner_username.length, norm.origin_creator_username.length, norm.board_id.length, norm.board_slug.length, norm.dominant_color], [128, 128, 128, 64, 256, '#888888']);

    const catSql = createMockSql(() => [{ cnt: 1 }]);
    await upsertMasterCatalogNonDestructiveTx(catSql, [{
      pin_id: '1530000000103', creator_username: 'c'.repeat(180), pinner_username: 'p'.repeat(180),
      origin_creator_username: 'o'.repeat(180), board_id: 'b'.repeat(90), board_slug: 's'.repeat(300), dominant_color: '#deadbeef'
    }], { skipGuestPromotion: true });
    const catRow = unwrapJsonParam(catSql.calls[0].values[0])[0];
    assert.deepEqual([catRow.creator_username.length, catRow.pinner_username.length, catRow.origin_creator_username.length, catRow.board_id.length, catRow.board_slug.length], [128, 128, 128, 64, 256]);

    const joinSql = createMockSql(() => []);
    await upsertCompetitorBoardPinsBatch(joinSql, [{
      pin_id: '1530000000104', competitor_id: 5, board_id: 'x'.repeat(110), board_slug: 'y'.repeat(320), dominant_color: 'z'.repeat(60)
    }]);
    const joinRow = unwrapJsonParam(joinSql.calls[0].values[0])[0];
    assert.deepEqual([joinRow.board_id.length, joinRow.board_slug.length, joinRow.dominant_color.length], [64, 256, 32]);

    const meta = extractCreatorAndLinkMeta({ creator_username: `@${'a'.repeat(160)}`, creator_name: 'N'.repeat(300) });
    assert.deepEqual([meta.creator_username.length, meta.creator_name.length], [100, 255]);

    const harvSql = createMockSql(() => []);
    await upsertStagedCandidatesBatch(harvSql, [{
      pin_id: '1530000000105', first_surface: 'surf_'.repeat(30), seed_query: 'q'.repeat(300)
    }], { workspaceId: 1 });
    const wnpRow = unwrapJsonParam(harvSql.calls.find((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql)).values[0])[0];
    assert.deepEqual([wnpRow.first_surface.length, wnpRow.seed_query.length, 'snowball_parent_pin_id' in wnpRow, 'snowball_hop' in wnpRow], [64, 240, false, false]);
  });
});

describe('153.3 [P1-14] four-pillar-sync Rethrows Fatal PG Errors & Warns Redacted on Non-Fatal', () => {
  it('rethrows fatal PG SQLSTATEs from reconcileArticleUrlGlobalSaves instead of swallowing', async () => {
    resetAllPinterestCircuitBreakers();
    const okCountFetch = async () => new Response('receiveCount({"url":"https://blog.example.com/fatal","count":42})', { status: 200 });
    await withMockedGlobalFetch(okCountFetch, async () => {
      for (const code of ['42P01', '22001', '21000', '54000', '25P02']) {
        const sql = createMockSql((q) => {
          if (/WITH pfx AS/i.test(q)) throw makePgErr(code, `Fatal PG error ${code}`);
          return [];
        });
        await assert.rejects(
          () => syncPinAcrossAllFourPillars({
            sql, pinId: '1530000000201', workspaceId: 1,
            scrapedPin: { id: '1530000000201', title: 'Fatal Probe', link: 'https://blog.example.com/fatal', save_count: 10 },
            fetchUniversalPinDossier: async () => ({ success: true })
          }),
          (err) => err?.code === code
        );
      }

      const writeBackSql = createMockSql((q) => {
        if (/UPDATE universal_master_pins ump[\s\S]*url_global_saves/i.test(q)) throw makePgErr('42703', 'column missing');
        return [];
      });
      await assert.rejects(
        () => syncPinAcrossAllFourPillars({
          sql: writeBackSql, pinId: '1530000000203', workspaceId: 1,
          scrapedPin: { id: '1530000000203', title: 'WriteBack Fatal', link: 'https://blog.example.com/wb-fatal', save_count: 10 },
          fetchUniversalPinDossier: async () => ({ success: true })
        }),
        (err) => err?.code === '42703'
      );
    });
  });

  it('logs a redacted warning and completes dossier refresh on non-fatal reconciliation write-back failure', async () => {
    resetAllPinterestCircuitBreakers();
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    const okCountFetch = async () => new Response('receiveCount({"url":"https://blog.example.com/transient","count":77})', { status: 200 });
    try {
      await withMockedGlobalFetch(okCountFetch, async () => {
        const sql = createMockSql((q) => {
          if (/UPDATE universal_master_pins ump[\s\S]*url_global_saves/i.test(q)) {
            const err = new Error('transient write failure cookie=_pinterest_sess=SECRET_TOKEN_XYZ');
            err.code = 'ECONNRESET';
            throw err;
          }
          return [];
        });
        const res = await syncPinAcrossAllFourPillars({
          sql, pinId: '1530000000202', workspaceId: 1,
          scrapedPin: { id: '1530000000202', title: 'Transient Probe', link: 'https://blog.example.com/transient', save_count: 10 },
          fetchUniversalPinDossier: async () => ({ success: true, pin_id: '1530000000202' })
        });
        assert.equal(res.success, true);
        assert.ok(warns.some((w) => w.includes('[four-pillar-sync]') && w.includes('1530000000202')));
        assert.equal(warns.some((w) => w.includes('SECRET_TOKEN_XYZ')), false);
      });
    } finally {
      console.warn = origWarn;
    }
  });
});

describe('153.4 [P2-27] Pre-Dedup NUL/Surrogate Collapse (21000) & Numeric pin_id Enforcement (23503/23514)', () => {
  it('collapses lone-surrogate & NUL colliding keys in cluster-keywords-repo before jsonb_to_recordset', async () => {
    const sql = createMockSql(() => []);
    const written = await upsertClusterKeywords(sql, {
      clusterId: 42, workspaceId: 1,
      keywords: [
        { keyword: 'cozy soup', sources: ['trends'] },
        { keyword: 'cozy soup\uD800', sources: ['typeahead'] },
        { keyword: 'cozy soup\u0000', sources: ['idea_page'] }
      ]
    });
    assert.equal(written, 1);
    const bound = unwrapJsonParam(sql.calls[0].values[2]);
    assert.equal(bound.length, 1);
    assert.equal(bound[0].normalized_keyword, 'cozy soup');
  });

  it('rejects non-numeric pin_ids and collapses surrogate-colliding keys in seed-writer', async () => {
    const emptySql = createMockSql(() => []);
    const dropped = await bulkCreateClusterSeedsService(emptySql, [
      { pin_id: 'e1_abc1234567' }, { pin_id: 'not-numeric' }, { pin_id: '12345' }, { pin_id: '1'.repeat(31) }
    ], { workspaceId: 1, folderId: 10 });
    assert.deepEqual(dropped, []);
    assert.equal(emptySql.calls.length, 0);

    const sql = createMockSql(() => [{ pin_id: '1530000000301', label: 'Clean', is_competitor: false, last_crawled_at: null }]);
    await bulkCreateClusterSeedsService(sql, [
      { pin_id: '1530000000301', label: 'First' },
      { pin_id: 'seed:1530000000301\u0000', label: 'Second' },
      { pin_id: '1530000000301\uD800', label: `${'L'.repeat(254)}🔥` },
      { pin_id: 'e1_poison' }
    ], { workspaceId: 1, folderId: 10 });
    const rows = unwrapJsonParam(sql.calls.find((c) => /INSERT INTO cluster_seeds/i.test(c.sql)).values[0]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].pin_id, '1530000000301');
    assert.ok(rows[0].label.length <= 255);
    assert.equal(LONE_SURROGATE_RE.test(rows[0].label), false);
  });

  it('drops non-numeric pin_ids in harvester-db and dedupes (workspace_id, pin_id) & (run_id, pin_id) in persistStagedCandidatesTx', async () => {
    const sql = createMockSql(() => []);
    const res = await upsertStagedCandidatesBatch(sql, [
      { pin_id: 'e1_obfuscated_bad', title: 'Bad E1' },
      { pin_id: 'short123', title: 'Short' },
      { pin_id: '1530000000302\u0000', title: 'Good Pin', save_count: 50 }
    ], { workspaceId: 2, runId: 99 });
    assert.equal(res.upserted, 1);
    const wnpCall = sql.calls.find((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql));
    assert.deepEqual(unwrapJsonParam(wnpCall.values[0]).map((r) => r.pin_id), ['1530000000302']);

    const txSql = createMockSql(() => []);
    const persistRes = await persistStagedCandidatesTx(txSql, {
      masterBatch: [{ pin_id: '1530000000303', title: 'Master' }, { pin_id: 'bad_id', title: 'Bad' }],
      wnpRecords: [
        { workspace_id: 2, pin_id: '1530000000303', stage: 'discovered', qualified: true, golden_score: 10 },
        { workspace_id: 2, pin_id: '1530000000303\uD800', stage: 'watchlist', qualified: true, golden_score: 88 },
        { workspace_id: 2, pin_id: 'e1_bad', stage: 'discovered', qualified: true, golden_score: 5 }
      ],
      runCandidatesRecords: [
        { workspace_id: 2, run_id: 55, pin_id: '1530000000303', seed_query: 'first' },
        { workspace_id: 2, run_id: 55, pin_id: '1530000000303\u0000', seed_query: 'second' },
        { workspace_id: 2, run_id: 55, pin_id: 'not-num', seed_query: 'drop' }
      ]
    });
    assert.equal(persistRes.total_pins, 1);
    const txWnp = unwrapJsonParam(txSql.calls.find((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql)).values[0]);
    const txNrc = unwrapJsonParam(txSql.calls.find((c) => /INSERT INTO newborn_run_candidates/i.test(c.sql)).values[0]);
    assert.deepEqual([txWnp.length, txWnp[0].stage, txNrc.length, txNrc[0].seed_query], [1, 'watchlist', 1, 'second']);
  });

  it('cleans dirty NUL/surrogate pin_id across masterBatch and wnpRecords in persistStagedCandidatesTx without mutating caller input', async () => {
    const rawMaster = { pin_id: '1530000000302\u0000', title: 'Dirty Master', save_count: 12 };
    const rawMasterIdOnly = { id: '1530000000304\uD800', title: 'Dirty Id-Only Master', save_count: 15 };
    const rawWnp1 = { workspace_id: 1, pin_id: '1530000000302\u0000', stage: 'discovered', qualified: true, golden_score: 20 };
    const rawWnp2 = { workspace_id: 1, pin_id: '1530000000304\uD800', stage: 'discovered', qualified: true, golden_score: 25 };

    const txSql = createMockSql(() => []);
    const res = await persistStagedCandidatesTx(txSql, {
      masterBatch: [rawMaster, rawMasterIdOnly],
      wnpRecords: [rawWnp1, rawWnp2]
    });
    assert.equal(res.total_pins, 2);

    const umpCall = txSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    const wnpCall = txSql.calls.find((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql));
    assert.ok(umpCall, 'masterBatch rows with dirty NUL/surrogate pin_ids must still reach UMP ingest');
    assert.deepEqual(unwrapJsonParam(umpCall.values[0]).map((r) => r.pin_id), ['1530000000302', '1530000000304']);
    assert.deepEqual(unwrapJsonParam(wnpCall.values[0]).map((r) => r.pin_id), ['1530000000302', '1530000000304']);
    assert.equal(rawMaster.pin_id, '1530000000302\u0000');
    assert.equal(rawMasterIdOnly.id, '1530000000304\uD800');
    assert.equal(rawMasterIdOnly.pin_id, undefined);
    assert.equal(rawWnp1.pin_id, '1530000000302\u0000');
  });
});

describe('153.5 [P2-28] Numeric Upper Clamps & NaN/Infinity/NOT NULL Safety', () => {
  it('clamps INT4, SMALLINT, and BIGINT bounds across ingest-normalizer, catalog-hydration, joins & graph-writer', async () => {
    assert.equal(parseStrictNonNegMetric(9e15), 2147483647);
    assert.equal(parseStrictNonNegMetric(1e30, true, { bigint: true }), Number.MAX_SAFE_INTEGER);
    assert.equal(parseStrictNonNegMetric(Infinity), null);
    assert.equal(parseStrictBigIntMetric(1e30, { nonNegative: true }), Number.MAX_SAFE_INTEGER);
    assert.equal(parseStrictBigIntMetric(-1e30, { nonNegative: false }), -Number.MAX_SAFE_INTEGER);
    assert.equal(parseStrictBigIntMetric(-1e30, { nonNegative: true }), 0);

    const serpMap = new Map();
    mergeSerpPositionRow(serpMap, { rank_position: 999999, guest_rank_position: 50000 }, { pid: '1530000000401', kwId: 1, wid: 1 });
    const serpEntry = Array.from(serpMap.values())[0];
    assert.deepEqual([serpEntry.rank_position, serpEntry.guest_rank_position], [32767, 32767]);

    const hyd = normalizePinResourceDetails({
      pin_id: '1530000000402', save_count: 1e25, repin_count: true, comment_count: 9e12,
      share_count: -5, reactions: { love: 2000000000, wow: 2000000000 }
    });
    assert.deepEqual([hyd.saves, hyd.repins, hyd.comment_count, hyd.share_count, hyd.reaction_count], [Number.MAX_SAFE_INTEGER, null, 2147483647, null, 2147483647]);

    const edges = deduplicateAndSortCandidateEdges([{
      seed_pin_id: '1530000000403', candidate_pin_id: '1530000000404', saves: 1e30, repins: Infinity
    }]);
    assert.deepEqual([edges[0].saves, edges[0].repins], [Number.MAX_SAFE_INTEGER, null]);

    const joinSql = createMockSql(() => []);
    await upsertSerpPositionsBatch(joinSql, [{ workspace_id: 1, keyword_id: 1, pin_id: '1530000000405', rank_position: 88888, guest_rank_position: 77777 }]);
    const posBound = unwrapJsonParam(joinSql.calls[1].values[0])[0];
    assert.deepEqual([posBound.rank_position, posBound.guest_rank_position], [32767, 32767]);

    const histSql = createMockSql(() => []);
    const histCount = await upsertSerpDailyHistoryBatch(histSql, [
      { workspace_id: 1, keyword_id: 1, pin_id: '1530000000405', auth_rank: 999999, guest_rank: 40000, recorded_date: '2026-03-15' },
      { workspace_id: 1, keyword_id: 1, pin_id: '1530000000406', auth_rank: 0, guest_rank: -1 }
    ]);
    assert.equal(histCount, 1);
    const histRow = unwrapJsonParam(histSql.calls[0].values[0])[0];
    assert.deepEqual([histRow.auth_rank, histRow.guest_rank], [32767, 32767]);

    const promoSql = createMockSql(() => [{ has_work: false }]);
    await promoteUnresolvedGuestPinsBatch(promoSql, [{
      pin_id: '1530000000407', image_signature: 'a'.repeat(32), save_count: 1e30, creator_username: 'u'.repeat(180)
    }], { constraintsAlreadyDeferred: true });
    assert.equal(promoSql.calls.length, 1);
  });

  it('guards consecutive_qualifying_days and golden_score against NaN/Infinity/strings/overflow in harvester-db', async () => {
    const sql = createMockSql(() => []);
    await upsertStagedCandidatesBatch(sql, [
      { pin_id: '1530000000410', consecutive_qualifying_days: 'bad-days', last_qualified_date: '2026-11-20', golden_score: 'NaN', save_count: 10 },
      { pin_id: '1530000000411', consecutive_qualifying_days: 9e12, last_qualified_date: '2026-11-20', golden_score: Infinity, save_count: 10 }
    ], { workspaceId: 1, nowMs: Date.parse('2026-11-20T12:00:00Z') });
    const rows = unwrapJsonParam(sql.calls.find((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql)).values[0]);
    const r0 = rows.find((r) => r.pin_id === '1530000000410');
    const r1 = rows.find((r) => r.pin_id === '1530000000411');
    assert.deepEqual([r0.consecutive_qualifying_days, r0.golden_score, r1.consecutive_qualifying_days, r1.golden_score], [0, 0, 2147483647, 0]);
    assert.deepEqual(['snowball_hop' in r0, 'snowball_parent_pin_id' in r0], [false, false]);
  });
});

describe('153.6 [P2-29] Strict TIMESTAMPTZ & Calendar-Validated DATE Guards (22007/22008)', () => {
  it('rejects out-of-range years and impossible calendar timestamps across normalizer, graph-writer & tombstone', async () => {
    assert.equal(safeParseIsoTimestamp('-000001-01-01T00:00:00.000Z'), null);
    assert.equal(safeParseIsoTimestamp('+275760-01-01T00:00:00.000Z'), null);
    assert.equal(safeParseIsoTimestamp('2026-02-31T00:00:00Z'), null);
    assert.equal(safeParseIsoTimestamp('not-a-timestamp'), null);
    assert.equal(safeParseIsoTimestamp(0), null);
    assert.equal(safeParseIsoTimestamp('2026-05-10T12:00:00Z'), '2026-05-10T12:00:00.000Z');

    const edges = deduplicateAndSortCandidateEdges([
      { seed_pin_id: '1530000000501', candidate_pin_id: '1530000000502', pin_created_at: '2026-02-31T00:00:00Z' },
      { seed_pin_id: '1530000000501', candidate_pin_id: '1530000000503', pin_created_at: '-000001-01-01T00:00:00Z' },
      { seed_pin_id: '1530000000501', candidate_pin_id: '1530000000504', pin_created_at: '2026-04-01T08:30:00Z' }
    ]);
    assert.equal(edges.find((e) => e.candidate_pin_id === '1530000000502').pin_created_at, null);
    assert.equal(edges.find((e) => e.candidate_pin_id === '1530000000503').pin_created_at, null);
    assert.equal(edges.find((e) => e.candidate_pin_id === '1530000000504').pin_created_at, '2026-04-01T08:30:00.000Z');

    const tombSql = createMockSql(() => [{ cnt: 1 }]);
    await tombstoneMasterPins(tombSql, [
      { pin_id: '1530000000505', status: 410, deleted_at: '2026-02-31T00:00:00Z' },
      { pin_id: '1530000000506', status: 404, deleted_at: '2026-08-15T00:00:00Z' }
    ], { inTransaction: true, displaceSerp: false, deletedAt: '+275760-01-01T00:00:00Z' });
    const tombRows = unwrapJsonParam(tombSql.calls[0].values[0]);
    const t5 = tombRows.find((r) => r.pin_id === '1530000000505');
    const t6 = tombRows.find((r) => r.pin_id === '1530000000506');
    assert.match(t5.deleted_at, VALID_4DIGIT_ISO_RE);
    assert.notEqual(t5.deleted_at.slice(0, 10), '2026-02-31');
    assert.equal(t6.deleted_at, '2026-08-15T00:00:00Z');

    const liveRows = [{ pin_id: '1530000000507', pin_status: 'deleted_410', deleted_at: '-000001-01-01T00:00:00Z', metadata: { is_deleted: true, deleted_at: 'garbage' } }];
    applyLiveTombstoneOverrides([], liveRows);
    assert.match(liveRows[0].deleted_at, VALID_4DIGIT_ISO_RE);
    assert.match(liveRows[0].metadata.deleted_at, VALID_4DIGIT_ISO_RE);
  });

  it('rejects impossible calendar DATE rollovers in cluster-keywords-repo and batch-writer-joins', async () => {
    const kwSql = createMockSql(() => []);
    await upsertClusterKeywords(kwSql, {
      clusterId: 77, workspaceId: 1,
      keywords: [
        { keyword: 'bad feb', predicted_peak_date: '2026-02-31', has_prediction: true },
        { keyword: 'non leap', predicted_peak_date: '2026-02-29', has_prediction: true },
        { keyword: 'good leap', predicted_peak_date: '2024-02-29', has_prediction: true },
        { keyword: 'good mar', predicted_peak_date: '2026-03-15', has_prediction: true }
      ]
    });
    const kwBound = unwrapJsonParam(kwSql.calls[0].values[2]);
    assert.equal(kwBound.find((r) => r.normalized_keyword === 'bad feb').predicted_peak_date, null);
    assert.equal(kwBound.find((r) => r.normalized_keyword === 'non leap').predicted_peak_date, null);
    assert.equal(kwBound.find((r) => r.normalized_keyword === 'good leap').predicted_peak_date, '2024-02-29');
    assert.equal(kwBound.find((r) => r.normalized_keyword === 'good mar').predicted_peak_date, '2026-03-15');

    const histSql = createMockSql(() => []);
    await upsertSerpDailyHistoryBatch(histSql, [
      { workspace_id: 1, keyword_id: 1, pin_id: '1530000000510', auth_rank: 3, recorded_date: '2026-02-31' },
      { workspace_id: 1, keyword_id: 1, pin_id: '1530000000511', auth_rank: 4, recorded_date: '2026-03-15' }
    ]);
    const histBound = unwrapJsonParam(histSql.calls[0].values[0]);
    assert.equal(histBound.find((r) => r.pin_id === '1530000000510').recorded_date, null);
    assert.equal(histBound.find((r) => r.pin_id === '1530000000511').recorded_date, '2026-03-15');
  });
});
