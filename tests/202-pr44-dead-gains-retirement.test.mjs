/**
 * tests/202-pr44-dead-gains-retirement.test.mjs
 *
 * PR #44 Pillar 2 — End-to-End Dead Gains Retirement Verification Suite (<= 490 NL, pure behavioral):
 * 1. `calculateRollingGainsFromSnapshots` retires `gains_5d/10d/15d` across all 4 return paths while preserving `gains_7d`
 * 2. `refreshRollingWindowGainsBatch` updates & stale-clears `gains_7d` only (zero dead-gain SQL or JSONB keys)
 * 3. Pin Repository (`ingest-normalizer`, `repository-daily-metrics`, `repository-insert-missing-sql`, `repository-upsert-sql`, `tombstone`)
 * 4. Pin Dossier (`dossier-domain-summary`, `dossier-normalizers`, `dossier-master-record-helpers`, `dossier-builder`, `dossier-reader`, `pin-dossier-schema`)
 * 5. Crawler / Harvester / Flush / Sync / Displaced null-reset objects (`creator-velocity-pin-refresh`, `keyword-velocity-flush`,
 *    `serp-crawler-deep-dna`, `harvester-hydration-batch`, `four-pillar-sync`, `displaced-helpers`)
 * 6. Live `gains_7d` preservation across Workspace Lateral SSOT, Campaign Tracking & Creator Tracked Pins
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { calculateRollingGainsFromSnapshots } from '../src/lib/math-rolling-gains.mjs';
import { refreshRollingWindowGainsBatch } from '../scripts/lib/keyword-fleet-gains.mjs';
import { processCreatorCatalogPin } from '../scripts/lib/creator-velocity-pin-refresh.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { formatDisplacedPinRow } from '../src/modules/keywords/displaced-helpers.mjs';
import { enrichSerpPinsDeepDna } from '../src/modules/keywords/serp-crawler-deep-dna.mjs';
import { runPinHydrationBatch } from '../src/modules/newborn/harvester-hydration-batch.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { loadPinMasterAndDomainSummary } from '../src/modules/pins/dossier-domain-summary.mjs';
import { synthesizeCanonicalMasterRecord } from '../src/modules/pins/dossier-normalizers.mjs';
import { fetchUniversalPinDossier } from '../src/modules/pins/dossier-reader.mjs';
import { syncPinAcrossAllFourPillars } from '../src/modules/pins/four-pillar-sync.mjs';
import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import { ingestPinsBatch } from '../src/modules/pins/repository.mjs';
import { tombstoneMasterPins } from '../src/modules/pins/tombstone.mjs';
import { PIN_DOSSIER_200_SCHEMA } from '../src/routes/schemas/pin-dossier-schema.mjs';
import {
  buildWorkspaceGains7dLateralSql,
  buildWorkspaceGains7dSelectSql
} from '../src/modules/workspaces/workspace-gains-lateral-sql.mjs';
import { getCampaignTrackedPinsSummary } from '../src/modules/workspaces/campaign-tracking-service.mjs';
import { listCreatorTrackedPins } from '../src/modules/creators/tracked-pins-repo-sql.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const RETIRED_GAIN_KEYS = ['gains_5d', 'gains_10d', 'gains_15d'];
const RETIRED_GAIN_SQL_RE = /\b(?:effective_|ws_)?gains_(?:5|10|15)d\b/i;

function assertNoRetiredGainKeys(obj, label) {
  assert.ok(obj && typeof obj === 'object', `${label}: expected object`);
  for (const key of RETIRED_GAIN_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(obj, key), false, `${label}: retired key ${key} must be absent`);
  }
}

function unwrapJsonParam(val) {
  const raw = (val && typeof val === 'object' && 'value' in val) ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

describe('202. PR #44 Pillar 2 — End-to-End Retirement of Dead gains_5d / gains_10d / gains_15d (Preserving gains_7d)', () => {
  it('1. calculateRollingGainsFromSnapshots retires gains_5d/10d/15d on every return path and preserves gains_7d math', () => {
    const expectedKeys = ['daily_repin_velocity', 'daily_save_velocity', 'delta_repins_24h', 'delta_saves_24h', 'gains_7d'];

    const emptyRes = calculateRollingGainsFromSnapshots([]);
    const singleRes = calculateRollingGainsFromSnapshots([{ recorded_date: '2026-11-10', save_count: 100, is_hydrated: true }]);
    const nullLatestRes = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-10', save_count: null, repin_count: null, is_hydrated: false },
      { recorded_date: '2026-11-03', save_count: 100, repin_count: 10, is_hydrated: true }
    ]);
    const validRes = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-03', save_count: 100, repin_count: 10, is_hydrated: true },
      { recorded_date: '2026-11-09', save_count: 320, repin_count: 28, is_hydrated: true },
      { recorded_date: '2026-11-10', save_count: 350, repin_count: 32, is_hydrated: true }
    ], '2026-11-10');

    for (const [name, res] of [['empty', emptyRes], ['single', singleRes], ['nullLatest', nullLatestRes], ['valid', validRes]]) {
      assert.deepEqual(Object.keys(res).sort(), expectedKeys, `${name}: must emit exact 5 live velocity/gain keys`);
      assertNoRetiredGainKeys(res, `calculateRollingGainsFromSnapshots(${name})`);
    }
    assert.deepEqual(
      [validRes.daily_save_velocity, validRes.delta_saves_24h, validRes.daily_repin_velocity, validRes.delta_repins_24h, validRes.gains_7d],
      [30, 30, 4, 4, 250]
    );

    // Short 2-day span must still gate gains_7d to null; 10M+ ceiling must suppress gains_7d to 0
    const shortSpan = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-08', save_count: 100, is_hydrated: true },
      { recorded_date: '2026-11-10', save_count: 160, is_hydrated: true }
    ], '2026-11-10');
    assert.equal(shortSpan.gains_7d, null);

    const ceilRes = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-03', save_count: 500, is_hydrated: true },
      { recorded_date: '2026-11-10', save_count: 10_000_001, is_hydrated: true }
    ], '2026-11-10');
    assert.deepEqual([ceilRes.daily_save_velocity, ceilRes.delta_saves_24h, ceilRes.gains_7d], [0, 0, 0]);
  });

  it('2. refreshRollingWindowGainsBatch selects, updates, and stale-clears gains_7d ONLY with zero dead-gain SQL or JSONB keys', async () => {
    const sql = createMockSql((q, vals) => {
      if (/WITH recent_pins AS/i.test(q)) {
        if (vals[1] === '') {
          return [
            { pin_id: '202000000001', is_hydrated: true, created_at_pinterest: '2026-06-01T00:00:00Z', gains_7d: null, delta_repins_24h: null, daily_repin_velocity: null },
            { pin_id: '202000000002', is_hydrated: false, created_at_pinterest: null, gains_7d: 99, delta_repins_24h: null, daily_repin_velocity: null }
          ];
        }
        return [];
      }
      if (/FROM pins_daily_metrics/i.test(q)) {
        return [
          { pin_id: '202000000001', recorded_date: '2026-11-10', save_count: 450, repin_count: 45, daily_save_velocity: 20, is_hydrated: true },
          { pin_id: '202000000001', recorded_date: '2026-11-09', save_count: 430, repin_count: 40, daily_save_velocity: 20, is_hydrated: true },
          { pin_id: '202000000001', recorded_date: '2026-11-03', save_count: 200, repin_count: 20, daily_save_velocity: 10, is_hydrated: true }
        ];
      }
      if (/WITH stale AS/i.test(q)) {
        return vals[0] === '' ? [{ pin_id: '202000000099' }] : [];
      }
      return [];
    });

    const updated = await refreshRollingWindowGainsBatch(sql, {
      nowUtc: '2026-11-10T12:00:00Z',
      clearStaleGlobal: true
    });
    assert.equal(updated, 3, 'Must update active pin (+250 gains_7d), clear unhydrated lingering gains_7d, and clear stale >15d pin');

    for (const c of sql.calls) {
      assert.doesNotMatch(c.sql, RETIRED_GAIN_SQL_RE, `refreshRollingWindowGainsBatch SQL must omit retired gains: ${c.sql.slice(0, 140)}`);
    }
    const updateCall = sql.calls.find((c) => /UPDATE universal_master_pins ump[\s\S]*jsonb_to_recordset/i.test(c.sql));
    assert.ok(updateCall);
    assert.match(updateCall.sql, /\bgains_7d\s*=\s*u\.gains_7d\b/i);
    const chunk = unwrapJsonParam(updateCall.values[0]);
    assert.equal(chunk.length, 2);
    assert.deepEqual(
      chunk.map((r) => [r.pin_id, r.gains_7d]),
      [['202000000001', 250], ['202000000002', null]]
    );
    for (const row of chunk) assertNoRetiredGainKeys(row, 'keyword-fleet-gains chunk row');

    const staleCall = sql.calls.find((c) => /WITH stale AS/i.test(c.sql));
    assert.ok(staleCall);
    assert.match(staleCall.sql, /ump\.gains_7d\s+IS\s+NOT\s+NULL/i);
    assert.match(staleCall.sql, /SET\s+gains_7d\s*=\s*NULL/i);
  });

  it('3. Pin repository, ingest normalizer, insert-missing-only & tombstone paths preserve gains_7d and strip gains_5d/10d/15d', async () => {
    // A. prepareBatchIngestionPayload drops legacy gains_5d/10d/15d on both initial build and duplicate merge
    const prepared = prepareBatchIngestionPayload([
      { pin_id: '202000000101', title: 'Live Pin', save_count: 300, gains_5d: 50, gains_7d: 70, gains_10d: 100, gains_15d: 150 },
      { pin_id: '202000000101', save_count: 350, gains_5d: 60, gains_7d: 120, gains_10d: 140, gains_15d: 180 },
      { pin_id: '202000000102', title: 'Dead Pin', is_deleted: true, gains_5d: 50, gains_7d: 90, gains_10d: 100, gains_15d: 150 }
    ]);
    const liveRow = prepared.rows.find((r) => r.pin_id === '202000000101');
    const deadRow = prepared.rows.find((r) => r.pin_id === '202000000102');
    assert.equal(liveRow.gains_7d, 120, 'Live duplicate merge must retain monotonic max gains_7d');
    assert.equal(deadRow.gains_7d, null, 'Tombstoned row must null gains_7d');
    assertNoRetiredGainKeys(liveRow, 'prepareBatchIngestionPayload(live)');
    assertNoRetiredGainKeys(deadRow, 'prepareBatchIngestionPayload(dead)');

    // B. Full upsert & Phase-1A insertMissingOnly SQL wire gains_7d with zero gains_5d/10d/15d
    for (const insertMissingOnly of [false, true]) {
      const ingestSql = createMockSql(() => [{ pin_id: '202000000101', is_insert: true }]);
      await ingestPinsBatch(ingestSql, [{
        pin_id: '202000000101', title: 'Live Pin', save_count: 350, gains_7d: 120,
        gains_5d: 50, gains_10d: 100, gains_15d: 150
      }], { inTransaction: true, skipSerpUpsert: true, skipGuestPromotion: true, insertMissingOnly });

      const umpCall = ingestSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
      assert.ok(umpCall, `insertMissingOnly=${insertMissingOnly} must execute UMP INSERT`);
      assert.match(umpCall.sql, /\bgains_7d\b/i);
      assert.doesNotMatch(umpCall.sql, RETIRED_GAIN_SQL_RE);
      const sentRows = unwrapJsonParam(umpCall.values[0]);
      assertNoRetiredGainKeys(sentRows[0], `ingestPinsBatch(insertMissingOnly=${insertMissingOnly})`);
      assert.equal(sentRows[0].gains_7d, 120);
    }

    // C. tombstoneMasterPins single-pin & batch modes null gains_7d with zero gains_5d/10d/15d
    for (const mode of ['single', 'batch']) {
      const tombSql = createMockSql(() => [{ cnt: 1 }]);
      const entries = mode === 'single'
        ? { pin_id: '202000000103', status: 404 }
        : [{ pin_id: '202000000103', status: 404 }, { pin_id: '202000000104', status: 410 }];
      await tombstoneMasterPins(tombSql, entries, { inTransaction: true, displaceSerp: false });
      const updCall = tombSql.calls.find((c) => /UPDATE universal_master_pins/i.test(c.sql));
      assert.ok(updCall, `tombstoneMasterPins(${mode}) must update UMP`);
      assert.match(updCall.sql, /\bgains_7d\s*=\s*NULL\b/i);
      assert.doesNotMatch(updCall.sql, RETIRED_GAIN_SQL_RE);
    }
  });

  it('4. Pin Dossier SQL, normalizers, builder, reader, Fastify schema & HTTP route retire gains_5d/10d/15d while preserving gains_7d', async () => {
    // A. Schema check
    const creativeProps = PIN_DOSSIER_200_SCHEMA.properties.creative.properties;
    assert.ok(creativeProps.gains_7d, 'PIN_DOSSIER_200_SCHEMA must retain creative.gains_7d');
    for (const key of RETIRED_GAIN_KEYS) {
      assert.equal(creativeProps[key], undefined, `PIN_DOSSIER_200_SCHEMA must omit creative.${key}`);
    }

    // B. loadPinMasterAndDomainSummary SQL selects gains_7d only
    const domSql = createMockSql(() => []);
    await loadPinMasterAndDomainSummary(domSql, '202000000201', 1);
    const masterSqlText = domSql.calls[0]?.sql || '';
    assert.match(masterSqlText, /\bgains_7d\b/i);
    assert.doesNotMatch(masterSqlText, RETIRED_GAIN_SQL_RE);

    // C. synthesizeCanonicalMasterRecord (Pillar-4 newborn fallback & tombstoned UMP)
    const nbFallback = synthesizeCanonicalMasterRecord({
      newbornContextRow: { pin_id: '202000000202', title: 'Newborn Pin', save_count: 150, metadata: {} },
      cleanPinId: '202000000202'
    });
    assert.equal(nbFallback.gains_7d, null);
    assertNoRetiredGainKeys(nbFallback, 'synthesizeCanonicalMasterRecord(newbornFallback)');

    const tombMaster = synthesizeCanonicalMasterRecord({
      pin: { pin_id: '202000000203', title: 'Dead Pin', save_count: 400, gains_7d: 90, metadata: { is_deleted: true } }
    });
    assert.equal(tombMaster.gains_7d, null);
    assertNoRetiredGainKeys(tombMaster, 'synthesizeCanonicalMasterRecord(tombstoned)');

    // D. buildUnifiedDossier emits gains_7d (live, ceiling=0, tombstoned=null) and NEVER emits gains_5d/10d/15d
    const liveDossier = buildUnifiedDossier({
      cleanPinId: '202000000204',
      wsAnchorDate: '2026-11-01',
      pin: {
        pin_id: '202000000204', title: 'Authentic 7d Pin', save_count: 420, repin_count: 50,
        gains_5d: 999, gains_7d: 220, gains_10d: 999, gains_15d: 999, is_hydrated: true, metadata: {}
      },
      trajectoryRows: [
        { snapshot_date: '2026-11-01', save_count: 200, repin_count: 20, is_hydrated: true },
        { snapshot_date: '2026-11-08', save_count: 420, repin_count: 50, is_hydrated: true }
      ]
    });
    assert.equal(liveDossier.creative.gains_7d, 220);
    assertNoRetiredGainKeys(liveDossier.creative, 'buildUnifiedDossier(live)');

    const deadDossier = buildUnifiedDossier({
      cleanPinId: '202000000205',
      wsAnchorDate: '2026-11-01',
      pin: {
        pin_id: '202000000205', title: 'Deleted Pin', save_count: 420, gains_7d: 220,
        is_hydrated: true, metadata: { is_deleted: true, deleted_status: 'archived_404' }
      },
      trajectoryRows: [
        { snapshot_date: '2026-11-01', save_count: 200, is_hydrated: true },
        { snapshot_date: '2026-11-08', save_count: 420, is_hydrated: true }
      ]
    });
    assert.equal(deadDossier.creative.gains_7d, null);
    assertNoRetiredGainKeys(deadDossier.creative, 'buildUnifiedDossier(tombstoned)');

    // E. Graph-candidate fallback inside fetchUniversalPinDossier + full Fastify HTTP serialization
    const fallbackSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-11-01T00:00:00Z' }];
      if (/WITH pin_row AS/i.test(q)) return [];
      if (/WITH ws_seeds AS/i.test(q)) {
        return [{
          seed_count: 0, has_crawled: false, nodes_json: [], reverse_edges_json: [],
          candidate_fallback_json: {
            candidate_pin_id: '202000000206', seed_pin_id: '202000000204', title: 'Graph Fallback',
            domain: 'shop.example', destination_url: 'https://shop.example/item', saves: 120, repins: 10
          }
        }];
      }
      return [];
    });
    const fbDossier = await fetchUniversalPinDossier({ sql: fallbackSql, pinId: '202000000206', workspaceId: 1, bypassCache: true });
    assert.equal(fbDossier.success, true);
    assert.equal(fbDossier.creative.gains_7d, null);
    assertNoRetiredGainKeys(fbDossier.creative, 'fetchUniversalPinDossier(graphFallback)');

    const httpSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-11-01T00:00:00Z' }];
      if (/WITH pin_row AS/i.test(q)) {
        return [{
          pin_id: '202000000207', title: 'Wire Dossier Pin', save_count: 500, repin_count: 60,
          gains_7d: 180, is_hydrated: true, visual_annotations: [], metadata: {}, taxonomy_cache_rows: []
        }];
      }
      if (/FROM pins_daily_metrics/i.test(q)) {
        return [
          { pin_id: '202000000207', snapshot_date: '2026-11-08', save_count: 500, repin_count: 60, is_hydrated: true },
          { pin_id: '202000000207', snapshot_date: '2026-11-01', save_count: 320, repin_count: 40, is_hydrated: true }
        ];
      }
      return [];
    });
    const app = await createPooledTestApp({ sql: httpSql });
    try {
      const res = await app.inject({
        method: 'GET', url: '/api/pins/202000000207',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.creative.gains_7d, 180);
      assertNoRetiredGainKeys(body.creative, 'GET /api/pins/:pin_id');
    } finally {
      await app.close();
    }
  });

  it('5. Crawler, harvester, flush, four-pillar-sync & displaced null-reset objects omit gains_5d/10d/15d and keep gains_7d', async () => {
    // A. creator-velocity-pin-refresh confirmed 404
    const collectors = { refreshedPins: [], metricSnapshots: [], masterPinsToSync: [] };
    await processCreatorCatalogPin(
      { pin_id: '202000000301', save_count: 500, metadata: {} },
      { fetchPinFromPinResourceFn: async () => ({ ok: false, status: 404, confirmed_deleted: true }), fetchPinFromPinterestFn: async () => null },
      collectors
    );
    assert.equal(collectors.masterPinsToSync[0].gains_7d, null);
    assertNoRetiredGainKeys(collectors.masterPinsToSync[0], 'processCreatorCatalogPin(404)');

    // B. keyword-velocity-flush active pin reset
    const flushSql = createMockSql(() => [{ pin_id: '202000000302', is_insert: false }]);
    await flushToUnifiedPostgres(
      [{ pin_id: '202000000302', keyword_id: 9, save_count: 200, has_explicit_saves: true, is_hydrated: true, was_live_scraped: true, metadata: {} }],
      { id: 9, workspace_id: 1 },
      null,
      { sql: flushSql }
    );
    const flushUmp = flushSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    const flushRow = unwrapJsonParam(flushUmp.values[0])[0];
    assert.equal(flushRow.gains_7d, null);
    assertNoRetiredGainKeys(flushRow, 'flushToUnifiedPostgres(active)');

    // C. serp-crawler-deep-dna cached-deleted & fetched-404 pins
    const cachedDeadPin = { pin_id: '202000000303', save_count: 100, metadata: {} };
    const fetchedDeadPin = { pin_id: '202000000304', save_count: 100, metadata: {} };
    await enrichSerpPinsDeepDna({
      preparedPins: [cachedDeadPin, fetchedDeadPin],
      baselineMap: new Map(),
      baselineSnapshotDate: '2026-11-09',
      masterCacheMap: new Map([['202000000303', { is_deleted: true, metadata: { is_deleted: true } }]]),
      recomputeVelocityAfterEnrich: () => {},
      fetchPinHybridFn: async () => ({ ok: false, status: 404, confirmed_deleted: true })
    });
    assert.equal(cachedDeadPin.gains_7d, null);
    assert.equal(fetchedDeadPin.gains_7d, null);
    assertNoRetiredGainKeys(cachedDeadPin, 'enrichSerpPinsDeepDna(cachedDead)');
    assertNoRetiredGainKeys(fetchedDeadPin, 'enrichSerpPinsDeepDna(fetched404)');

    // D. harvester-hydration-batch 404 candidate reset
    const harvSql = createMockSql(() => [{ cnt: 1 }]);
    const candMap = new Map([['202000000305', { pin_id: '202000000305', metadata: {} }]]);
    await runPinHydrationBatch(
      [{ pin_id: '202000000305' }],
      {
        sql: harvSql,
        router: { discoveryBreaker: { state: 'CLOSED', getRemainingCooldownMs: () => 0 } },
        rootPinCache: new Map(),
        nowMs: Date.parse('2026-11-10T00:00:00Z'),
        resolveRootPin: false,
        signal: null,
        candidateMap: candMap,
        attemptedHydrationPinIds: new Set(),
        funnel: { matched_repins: 0, hydrated_pins: 0 },
        ingestCandidate: () => {},
        reportProgress: async () => {},
        state: { cancelledTriggered: false, hydrationRateLimitedGlobal: false, salvageTriggered: false, stopReason: null },
        hydratePinFn: async () => ({ ok: false, status: 404, confirmed_deleted: true })
      }
    );
    const harvCand = candMap.get('202000000305');
    assert.equal(harvCand.gains_7d, null);
    assertNoRetiredGainKeys(harvCand, 'runPinHydrationBatch(404)');

    // E. four-pillar-sync confirmed 410
    const syncSql = createMockSql(() => []);
    await syncPinAcrossAllFourPillars({
      sql: syncSql,
      pinId: '202000000306',
      workspaceId: 1,
      scrapedPin: { pin_id: '202000000306', status: 410, confirmed_deleted: true, is_deleted: true },
      fetchUniversalPinDossier: async () => ({ pin_id: '202000000306', creative: { is_deleted: true, gains_7d: null } })
    });
    for (const c of syncSql.calls) {
      assert.doesNotMatch(c.sql, RETIRED_GAIN_SQL_RE, 'four-pillar-sync SQL must omit retired gains');
    }
    const syncUpsert = syncSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    const syncPayload = unwrapJsonParam(syncUpsert.values[0])[0];
    assert.equal(syncPayload.gains_7d, null);
    assertNoRetiredGainKeys(syncPayload, 'syncPinAcrossAllFourPillars(410)');

    // F. displaced-helpers nulls gains_7d on deleted row without adding retired gain keys
    const dispRow = formatDisplacedPinRow({
      pin_id: '202000000307', title: 'Deleted Displaced Pin', save_count: 900,
      gains_7d: 140, metadata: { is_deleted: true, deleted_status: 'archived_404' }
    });
    assert.equal(dispRow.gains_7d, null);
    assertNoRetiredGainKeys(dispRow, 'formatDisplacedPinRow(deleted)');
  });

  it('6. preserves live gains_7d SQL contracts across Workspace Lateral SSOT, Campaign Tracking & Creator Tracked Pins', async () => {
    const sql = createMockSql((q) => (/FROM keyword_folders/i.test(q) ? [{ id: 10, workspace_id: 2 }] : []));

    const latFrag = buildWorkspaceGains7dLateralSql(sql).text;
    const selFrag = buildWorkspaceGains7dSelectSql(sql).text;
    assert.match(latFrag, /\bws_gains_7d\b/i);
    assert.match(selFrag, /\bgains_7d\b/i);
    assert.doesNotMatch(latFrag, RETIRED_GAIN_SQL_RE);
    assert.doesNotMatch(selFrag, RETIRED_GAIN_SQL_RE);

    await getCampaignTrackedPinsSummary(sql, { folderId: 10, workspaceId: 2 });
    await listCreatorTrackedPins(sql, { workspaceId: 2, competitorId: 6 });

    const campQuery = sql.calls.find((c) => /WITH paged_ctp AS/i.test(c.sql))?.sql || '';
    const crQuery = sql.calls.find((c) => /FROM tracked_scope t/i.test(c.sql))?.sql || '';
    assert.match(campQuery, /\bws_gains_7d\b/i);
    assert.match(crQuery, /\bws_gains_7d\b/i);
    assert.doesNotMatch(campQuery, RETIRED_GAIN_SQL_RE);
    assert.doesNotMatch(crQuery, RETIRED_GAIN_SQL_RE);
  });
});
