/**
 * tests/72-phase2-tombstones-harvester.test.mjs
 *
 * Pillar 2A-Part1 Verification Suite (< 485 LOC, 0 node:fs):
 *  72A. Unified HTTP 404/410 Pin Tombstone Persistence Law across ALL server & CLI paths
 *       (four-pillar-sync, repository, annotations-recheck, catalog-hydration,
 *        keyword-velocity-flush, cluster-intel-enrichment, creator-velocity-pin-hydrate/refresh,
 *        displaced-and-tombstones & displaced-helpers)
 *  72B. Topic-Pure 5-Surface Taxonomy Due-Pin Policies & Background Harvesters
 *       (`all | active_serp | displaced_vault | newborn | related`, Include-Related inheritance,
 *        100% purge of Competitor Creators / Promoted Ads / Personal Watchlist,
 *        annotated tombstone coverage vs live-only velocity_sum vs 0-annotation dead-pin exclusion)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMockSql } from './helpers/mock-harness.mjs';
import { resolveCanonicalDeletedStatus } from '../src/lib/live-pin-sql.mjs';
import { displaceTombstonedSerpPositionsTx } from '../src/modules/pins/tombstone.mjs';
import {
  upsertMasterCatalogNonDestructiveTx
} from '../src/modules/pins/catalog-hydration.mjs';
import { syncPinAcrossAllFourPillars } from '../src/modules/pins/four-pillar-sync.mjs';
import { recheckPinAnnotationsZeroCookie } from '../src/modules/pins/annotations-recheck.mjs';
import { ingestPinsBatch } from '../src/modules/pins/repository.mjs';
import { ignoreAndRemoveSerpPinForTest as ignoreAndRemoveSerpPin, getKeywordDisplacedPins } from '../src/modules/keywords/displaced-and-tombstones.mjs';
import { formatDisplacedPinRow } from '../src/modules/keywords/displaced-helpers.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { enrichCandidatesWithPinMetrics } from '../scripts/lib/cluster-intel-enrichment.mjs';
import { fetchPinDetails } from '../scripts/lib/cluster-intel-enrichment-helpers.mjs';
import { hydrateCreatorCatalogPinSource } from '../scripts/lib/creator-velocity-pin-hydrate.mjs';
import { processCreatorCatalogPin } from '../scripts/lib/creator-velocity-pin-refresh.mjs';
import {
  normalizeTaxonomySurface,
  resolveTaxonomyScopePolicy,
  resolveTaxonomyProbePlan,
  buildTaxonomyProbePinsSql
} from '../src/modules/fanout/taxonomy-due-policy.mjs';
import {
  buildTaxonomyAnnSlugsCtesSql
} from '../src/modules/fanout/fanout-taxonomy-due-sql.mjs';
import { probeTaxonomyDue } from '../src/modules/fanout/fanout-due-probes.mjs';
import {
  resolveHarvestScopes,
  collectShardedGlobalDueTerms,
  queryFolderTaxonomyTotals
} from '../src/modules/keywords/taxonomy-harvester-queries.mjs';

const CANONICAL_TAXONOMY_SURFACES = ['all', 'active_serp', 'displaced_vault', 'newborn', 'related'];
const ALL_LIVE_VELOCITY_COLS = [
  'daily_save_velocity', 'daily_repin_velocity', 'delta_saves_24h', 'delta_repins_24h', 'gains_7d'
];
const FORBIDDEN_TAXONOMY_TABLES = [
  ['workspace_watchlist', /\bworkspace_watchlist\b/i],
  ['keyword_serp_promoted_pins', /\bkeyword_serp_promoted_pins\b/i],
  ['folder_competitor_items', /\bfolder_competitor_items\b/i],
  ['competitor_board_pins', /\bcompetitor_board_pins\b/i],
  ['workspace_creator_tracked_pins', /\bworkspace_creator_tracked_pins\b/i],
  ['competitor_seed_pins', /\bcompetitor_seed_pins\b/i]
];

function unwrapJsonParam(v) {
  const raw = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}
function assertAllLiveVelocitiesNulled(sqlText, label) {
  for (const col of ALL_LIVE_VELOCITY_COLS) {
    assert.match(sqlText, new RegExp(`${col}\\s*=\\s*NULL`, 'i'), `${label} must null ${col}`);
  }
  assert.doesNotMatch(sqlText, /\bgains_(?:5|10|15)d\b/i, `${label} must omit retired gains_5d/10d/15d`);
}
function assertPureTopicSql(sqlText, label) {
  for (const [name, re] of FORBIDDEN_TAXONOMY_TABLES) {
    assert.equal(re.test(sqlText), false, `${label} must NOT reference ${name}`);
  }
}
async function renderSqlFrag(fragFn) {
  const mockSql = createMockSql(() => []);
  await mockSql`SELECT * FROM (${fragFn(mockSql)}) _q;`;
  return mockSql.calls[0]?.sql || '';
}

describe('72A. Unified HTTP 404/410 Pin Tombstone Persistence Law across All Server & CLI Paths', () => {
  it('1. four-pillar-sync & ingestPinsBatch enforce 404/410 tombstone law and support HTTP 200 live self-heal', async () => {
    assert.equal(resolveCanonicalDeletedStatus({ status: 410 }), 'deleted_410');
    assert.equal(resolveCanonicalDeletedStatus({ status: 404 }), 'archived_404');
    assert.equal(resolveCanonicalDeletedStatus({ metadata: { deleted_status: 'deleted_404' } }), 'deleted_404');
    assert.equal(resolveCanonicalDeletedStatus({ status: 404 }, { prevStatus: 'deleted_410' }), 'deleted_410');

    // A. Confirmed HTTP 410 via four-pillar-sync
    const sync410Sql = createMockSql((q) => (/FROM\s+universal_master_pins/i.test(q)
      ? [{ metadata: { deleted_at: '2026-09-01T12:00:00.000Z', custom_note: 'keep' }, has_existing_anns: true }]
      : []));
    const res410 = await syncPinAcrossAllFourPillars({
      sql: sync410Sql,
      pinId: '720000000001',
      workspaceId: 1,
      scrapedPin: {
        pin_id: '720000000001', status: 410, confirmed_deleted: true, is_deleted: true,
        destination_url: 'https://example.com/should-skip-reconcile'
      },
      fetchUniversalPinDossier: async () => ({ pin_id: '720000000001', creative: { is_deleted: true } })
    });
    assert.equal(res410.syncVelocity, null);
    const sync410Upsert = sync410Sql.calls.find((c) => /INSERT\s+INTO\s+universal_master_pins/i.test(c.sql));
    assert.match(sync410Upsert.sql, /COALESCE\(cb\.is_confirmed_deleted,\s*FALSE\)\s*=\s*FALSE/i, 'upsert_daily CTE must skip tombstoned pins');
    const sync410Row = unwrapJsonParam(sync410Upsert.values[0])[0];
    assert.deepEqual([sync410Row.save_count, sync410Row.was_live_scraped, sync410Row.metadata.is_deleted, sync410Row.metadata.deleted_status], [null, true, true, 'deleted_410']);
    const sync410Update = sync410Sql.calls.find((c) => /UPDATE\s+universal_master_pins/i.test(c.sql))?.sql || '';
    assertAllLiveVelocitiesNulled(sync410Update, 'four-pillar-sync 410 UPDATE');
    assert.match(sync410Update, /last_scraped_at\s*=\s*NOW\(\)/i);
    assert.match(sync410Update, /NULLIF\(BTRIM\(metadata->>'deleted_at'\),\s*''\)/i);
    const sync410Disp = sync410Sql.calls.find((c) => /UPDATE\s+keyword_serp_positions/i.test(c.sql))?.sql || '';
    assert.match(sync410Disp, /is_displaced\s*=\s*TRUE/i);
    assert.match(sync410Disp, /guest_rank_position\s*=\s*NULL/i);

    // B. Manual HTTP 200 self-heal on a previously tombstoned pin (even when save_count is null)
    const healSql = createMockSql(() => []);
    await syncPinAcrossAllFourPillars({
      sql: healSql,
      pinId: '720000000001',
      workspaceId: 1,
      scrapedPin: { pin_id: '720000000001', title: 'Revived Autumn Table', visual_annotations: ['Autumn Table'], save_count: null },
      fetchUniversalPinDossier: async () => ({ pin_id: '720000000001', creative: { is_deleted: false } })
    });
    const healUpsert = healSql.calls.find((c) => /INSERT\s+INTO\s+universal_master_pins/i.test(c.sql));
    assert.equal(unwrapJsonParam(healUpsert.values[0])[0].was_live_scraped, false, 'isLiveSync HTTP 200 with save_count: null must NOT spoof was_live_scraped=true');
    assert.match(healUpsert.sql, /\(\$\d+\s*=\s*TRUE\s+OR\s+EXCLUDED\.last_scraped_at\s+IS\s+NOT\s+NULL\)\s+THEN\s+'live'/i);
    assert.match(healUpsert.sql, /ARRAY\['is_deleted','deleted_status','deleted_at'\]::text\[\]/i);
    assert.match(healUpsert.sql, /'archived_404',\s*'deleted_404',\s*'deleted_410'/i);

    // C. Batch ingestPinsBatch with confirmed 404 pin whose caller passed was_live_scraped: false
    const batchSql = createMockSql(() => []);
    await ingestPinsBatch(batchSql, [{
      pin_id: '720000000002', status: 404, confirmed_deleted: true, is_deleted: true,
      was_live_scraped: false, title: 'Stub Should Not Overwrite', save_count: null
    }], { skipSerpUpsert: true, pillar: 'keyword' });
    const batchUpsert = batchSql.calls.find((c) => /INSERT\s+INTO\s+universal_master_pins/i.test(c.sql));
    assert.equal(unwrapJsonParam(batchUpsert.values[0])[0].was_live_scraped, true, 'Confirmed 404 batch row must force was_live_scraped=true');
    assert.match(batchUpsert.sql, /OR\s+EXCLUDED\.last_scraped_at\s+IS\s+NOT\s+NULL/i);
    assert.match(batchUpsert.sql, /WHEN\s+COALESCE\(EXCLUDED\.metadata->>'is_deleted',\s*'false'\)\s*=\s*'true'\s+OR\s+EXCLUDED\.pin_status\s*<>\s*'live'\s+THEN\s+universal_master_pins\.creator_username/i);
    assert.ok(batchSql.calls.some((c) => /UPDATE\s+keyword_serp_positions[\s\S]*is_displaced\s*=\s*TRUE/i.test(c.sql)));
  });

  it('2. annotations-recheck & catalog-hydration enforce atomic 404/410 tombstones, batch race immunity & non-ghost guard', async () => {
    // A. annotations-recheck HTTP 410 runs atomically inside runInTx
    const txEvents = [];
    const baseRecheckSql = createMockSql(() => []);
    const txSql = Object.assign((s, ...v) => baseRecheckSql(s, ...v), {
      json: baseRecheckSql.json,
      begin: async (fn) => { txEvents.push('begin'); const out = await fn(baseRecheckSql); txEvents.push('commit'); return out; }
    });
    const r410 = await recheckPinAnnotationsZeroCookie({
      sql: txSql,
      pinId: '720000000003',
      workspaceId: 3,
      fetchPinResourceFn: async () => ({ ok: false, status: 410, confirmed_deleted: true, error: 'Gone' })
    });
    assert.deepEqual([r410.ok, r410.status, r410.confirmed_deleted, r410.is_deleted, r410.deleted_status], [false, 410, true, true, 'deleted_410']);
    assert.deepEqual(txEvents, ['begin', 'commit']);
    const recUpd = baseRecheckSql.calls.find((c) => /UPDATE\s+universal_master_pins/i.test(c.sql))?.sql || '';
    assertAllLiveVelocitiesNulled(recUpd, 'annotations-recheck 410');
    assert.match(recUpd, /last_scraped_at\s*=\s*NOW\(\)/i);
    assert.match(recUpd, /NULLIF\(BTRIM\(metadata->>'deleted_at'\),\s*''\)/i);
    assert.ok(baseRecheckSql.calls.some((c) => /UPDATE\s+keyword_serp_positions[\s\S]*is_displaced\s*=\s*TRUE/i.test(c.sql)));
    assert.equal(baseRecheckSql.calls.some((c) => /pins_daily_metrics/i.test(c.sql)), false);

    // B. catalog-hydration: confirmed 410 beats stale live row for same pin in same batch, never inserts ghost stub
    const catSql = createMockSql(() => [{ cnt: 1 }]);
    const upsertedCount = await upsertMasterCatalogNonDestructiveTx(catSql, [
      { pin_id: '720000000004', title: 'Stale Live Row', save_count: 500 },
      { pin_id: '720000000004', status: 410, confirmed_deleted: true, metadata: { deleted_at: '2026-08-15T00:00:00Z' } },
      { pin_id: '720000000005', title: 'Fresh Live Pin', save_count: 250, visual_annotations: ['Boho Decor'] }
    ]);
    assert.equal(upsertedCount, 2);
    const catTombUpd = catSql.calls.find((c) => /UPDATE\s+universal_master_pins\s+ump/i.test(c.sql));
    assertAllLiveVelocitiesNulled(catTombUpd.sql, 'catalog-hydration tombstone UPDATE');
    assert.match(catTombUpd.sql, /last_scraped_at\s*=\s*NOW\(\)/i);
    const catTombPayload = unwrapJsonParam(catTombUpd.values[0]);
    assert.deepEqual(
      [catTombPayload.length, catTombPayload[0].pin_id, catTombPayload[0].meta_patch.deleted_status, catTombPayload[0].meta_patch.deleted_at],
      [1, '720000000004', 'deleted_410', '2026-08-15T00:00:00Z']
    );
    const catLiveIns = catSql.calls.find((c) => /INSERT\s+INTO\s+universal_master_pins/i.test(c.sql));
    assert.deepEqual(unwrapJsonParam(catLiveIns.values[0]).map((r) => r.pin_id), ['720000000005']);
    assert.match(catLiveIns.sql, /WHERE[\s\S]*pin_status\s*=\s*'live'/i);

    // C. displaceTombstonedSerpPositionsTx edge cases
    const dispSql = createMockSql(() => []);
    assert.equal(await displaceTombstonedSerpPositionsTx(dispSql, ['', 'bad_id']), 0);
    assert.equal(dispSql.calls.length, 0);
    assert.equal(await displaceTombstonedSerpPositionsTx(dispSql, ['720000000006']), 1);
    assert.match(dispSql.calls[0].sql, /WHERE\s+pin_id\s*=\s*\$1/i);
    assert.equal(await displaceTombstonedSerpPositionsTx(dispSql, ['720000000008', '720000000007', '720000000007']), 2);
    assert.deepEqual(dispSql.calls[1].values[0], ['720000000007', '720000000008']);
  });

  it('3. CLI crawlers obey unified 404/410 tombstone law and manual user ignore remains strictly distinct', async () => {
    // A. keyword-velocity-flush deduplicates confirmed 410 against stale active row for same pin
    const flushSql = createMockSql(() => []);
    await flushToUnifiedPostgres([
      { pin_id: '720000000010', keyword_id: 9, save_count: 1200, was_live_scraped: true },
      { pin_id: '720000000010', keyword_id: 9, status: 410, confirmed_deleted: true, deleted_status: 'deleted_410' }
    ], { id: 9, workspace_id: 1 }, null, { sql: flushSql });
    assert.equal(flushSql.calls.some((c) => /INSERT\s+INTO\s+pins_daily_metrics/i.test(c.sql)), false);
    const flushTombCall = flushSql.calls.find((c) => /UPDATE\s+universal_master_pins\s+ump/i.test(c.sql));
    const flushTombUpd = flushTombCall?.sql || '';
    assertAllLiveVelocitiesNulled(flushTombUpd, 'keyword-velocity-flush stampDeletedPinsTx');
    assert.match(flushTombUpd, /last_scraped_at\s*=\s*NOW\(\)/i);
    assert.equal(unwrapJsonParam(flushTombCall.values[0])[0].meta_patch.deleted_status, 'deleted_410');
    assert.ok(flushSql.calls.some((c) => /UPDATE\s+keyword_serp_positions[\s\S]*is_displaced\s*=\s*TRUE/i.test(c.sql)));

    // B. cluster-intel-enrichment stamps last_scraped_at = NOW(), displaces SERP, distinguishes 404 vs 410, and prunes candidate_graph_nodes
    const det410Env = await fetchPinDetails('720000000011', null, { fetchPinFromPinResource: async () => ({ ok: false, status: 410, confirmed_deleted: true }) });
    const det410Err = await fetchPinDetails('720000000011', null, { fetchPinFromPinResource: async () => { throw Object.assign(new Error('Gone'), { status: 410 }); } });
    assert.deepEqual([det410Env.deleted_status, det410Err.deleted_status], ['deleted_410', 'deleted_410']);
    const enrichSql = createMockSql(() => []);
    const enrichRes = await enrichCandidatesWithPinMetrics('720000000019', {}, [{ candidate_pin_id: '720000000011', title: '' }], {
      sql: enrichSql,
      fetchPinsBatchFromPidgets: async () => new Map(),
      fetchPinDetails: async () => ({ notFound: true, status: 410, confirmed_deleted: true, is_deleted: true, deleted_status: 'deleted_410' })
    });
    assert.equal(enrichRes.archived404, 1);
    const enrichUpdCall = enrichSql.calls.find((c) => /UPDATE\s+universal_master_pins\s+ump/i.test(c.sql));
    assertAllLiveVelocitiesNulled(enrichUpdCall.sql, 'cluster-intel-enrichment 410');
    assert.match(enrichUpdCall.sql, /last_scraped_at\s*=\s*NOW\(\)/i);
    assert.equal(unwrapJsonParam(enrichUpdCall.values[0])[0].meta_patch.deleted_status, 'deleted_410');
    assert.ok(enrichSql.calls.some((c) => /UPDATE\s+keyword_serp_positions[\s\S]*is_displaced\s*=\s*TRUE/i.test(c.sql)));
    assert.ok(enrichSql.calls.some((c) => /DELETE\s+FROM\s+candidate_graph_nodes/i.test(c.sql)));

    // C. creator-velocity-pin-hydrate & refresh: thrown 410 tombstones cleanly, thrown 503 does not poison
    const thrown410 = await hydrateCreatorCatalogPinSource({ pin_id: '720000000012' }, {
      actuallyUsedPidgets: false,
      fetchPinFromPinResourceFn: async () => { throw Object.assign(new Error('Gone'), { status: 410 }); },
      fetchPinFromPinterestFn: async () => null
    });
    assert.deepEqual([thrown410.isConfirmedDeleted, thrown410.deletedStatus], [true, 'deleted_410']);
    const thrown503 = await hydrateCreatorCatalogPinSource({ pin_id: '720000000012' }, {
      actuallyUsedPidgets: false,
      fetchPinFromPinResourceFn: async () => { throw Object.assign(new Error('Upstream 503'), { status: 503 }); },
      fetchPinFromPinterestFn: async () => null
    });
    assert.equal(thrown503.isConfirmedDeleted, false);

    const collectors = { refreshedPins: [], metricSnapshots: [], masterPinsToSync: [] };
    const creatorOut = await processCreatorCatalogPin(
      { pin_id: '720000000013', save_count: 4200, title: 'Spring Floral Centerpiece', visual_annotations: ['Floral Centerpiece'], metadata: { origin_note: 'keep' } },
      {
        nowMs: Date.parse('2026-11-12T00:00:00.000Z'),
        fetchPinFromPinResourceFn: async () => ({ ok: false, status: 410, confirmed_deleted: true }),
        fetchPinFromPinterestFn: async () => null
      },
      collectors
    );
    assert.deepEqual([creatorOut.isDeleted, creatorOut.deletedStatus], [true, 'deleted_410']);
    assert.equal(collectors.metricSnapshots.length, 0);
    assert.equal(collectors.masterPinsToSync.length, 1);
    const syncedRec = collectors.masterPinsToSync[0];
    assert.deepEqual(
      [syncedRec.was_live_scraped, syncedRec.is_deleted, syncedRec.deleted_status, syncedRec.metadata.deleted_at, syncedRec.daily_save_velocity, syncedRec.gains_7d],
      [true, true, 'deleted_410', '2026-11-12T00:00:00.000Z', null, null]
    );
    assert.deepEqual(['gains_5d' in syncedRec, 'gains_10d' in syncedRec, 'gains_15d' in syncedRec], [false, false, false]);
    assert.deepEqual(syncedRec.visual_annotations, ['Floral Centerpiece']);

    // D. Manual user-ignored search pin removal is strictly distinct from HTTP 404/410 tombstones
    const ignSql = createMockSql((q) => {
      if (/kw_workspaces|FROM\s+workspace_keywords/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/DELETE\s+FROM\s+keyword_serp_positions/i.test(q)) return [{ keyword_id: 14, pin_id: '720000000014' }];
      return [];
    });
    const ignRes = await ignoreAndRemoveSerpPin(ignSql, { keywordId: 14, pinId: '720000000014', workspaceId: 1 });
    assert.equal(ignRes.deletedCount, 1);
    assert.ok(ignSql.calls.some((c) => /INSERT\s+INTO\s+keyword_ignored_pins/i.test(c.sql)));
    assert.ok(ignSql.calls.some((c) => /DELETE\s+FROM\s+keyword_serp_positions/i.test(c.sql)));
    assert.equal(ignSql.calls.some((c) => /universal_master_pins/i.test(c.sql)), false);

    // E. getKeywordDisplacedPins selects last_scraped_at & formatDisplacedPinRow nulls all 5 live velocity/gain fields
    const dispListSql = createMockSql((q) => (/COUNT\(\*\)::int AS total/i.test(q)
      ? [{ total: 1 }]
      : [{
          pin_id: '720000000015', keyword_id: 14, title: 'Removed Pin With Annotations', save_count: 9100, repin_count: 420,
          last_scraped_at: '2026-11-12T03:00:00.000Z', daily_save_velocity: 33, daily_repin_velocity: 5,
          delta_saves_24h: 33, delta_repins_24h: 5, gains_7d: 150,
          visual_annotations: ['Craft Room'], metadata: { is_deleted: true, deleted_status: 'deleted_410', deleted_at: '2026-11-10T00:00:00.000Z' }
        }]));
    const dispList = await getKeywordDisplacedPins(dispListSql, 14, { workspaceId: 1 });
    assert.ok(dispListSql.calls.some((c) => /ump\.last_scraped_at/i.test(c.sql)));
    const fmtRow = formatDisplacedPinRow(dispList.pins[0]);
    assert.deepEqual(
      [
        fmtRow.is_deleted, fmtRow.deleted_status, fmtRow.save_count, fmtRow.last_scraped_at,
        fmtRow.daily_save_velocity, fmtRow.daily_repin_velocity, fmtRow.delta_saves_24h, fmtRow.delta_repins_24h,
        fmtRow.gains_7d
      ],
      [true, 'deleted_410', 9100, '2026-11-12T03:00:00.000Z', null, null, null, null, null]
    );
    assert.deepEqual(['gains_5d' in fmtRow, 'gains_10d' in fmtRow, 'gains_15d' in fmtRow], [false, false, false]);
  });
});

describe('72B. Topic-Pure 5-Surface Taxonomy Due-Pin Policies & Background Harvesters', () => {
  it('1. locks canonical 5 surface IDs, rejects retired surfaces, and enforces Include-Related precedence', async () => {
    assert.deepEqual([...CANONICAL_TAXONOMY_SURFACES], ['all', 'active_serp', 'displaced_vault', 'newborn', 'related']);
    for (const s of CANONICAL_TAXONOMY_SURFACES) {
      assert.deepEqual(normalizeTaxonomySurface(`  ${s.toUpperCase()} `), { valid: true, surface: s, requested: s });
    }
    assert.deepEqual(normalizeTaxonomySurface(''), { valid: true, surface: 'all', requested: 'all' });
    for (const retired of ['organic_serp', 'creators', 'promoted_ads', 'vault', 'serp', 'watchlist', 'competitors', 42]) {
      assert.equal(normalizeTaxonomySurface(retired).valid, false, `Retired/invalid surface "${retired}" must fail closed`);
    }

    assert.equal(resolveTaxonomyScopePolicy({}, {}).includeRelated, true);
    assert.equal(resolveTaxonomyScopePolicy({}, { taxonomy_scope_include_related: false }).includeRelated, false);
    assert.equal(resolveTaxonomyScopePolicy({ taxonomy_scope_include_related: true }, { taxonomy_scope_include_related: false }).includeRelated, true);
    assert.equal(resolveTaxonomyScopePolicy({ taxonomy_scope_include_related: false }, { taxonomy_scope_include_related: true }).includeRelated, false);
    assert.equal(resolveTaxonomyScopePolicy({ taxonomy_scope_include_related: false }, { taxonomy_scope_include_related: false }, { explicitIncludeRelated: true }).includeRelated, true);
    assert.equal(resolveTaxonomyScopePolicy({ taxonomy_scope_include_related: true }, { taxonomy_scope_include_related: true }, { explicitIncludeRelated: false }).includeRelated, false);

    const mixedPlanSql = createMockSql((q) => {
      if (/FROM\s+workspace_settings\s+ws/i.test(q)) return [{ taxonomy_refresh_days: 7, taxonomy_scope_include_related: false, standalone_keyword_ids: [101] }];
      if (/FROM\s+keyword_folders\s+kf/i.test(q)) {
        return [
          { folder_id: 10, folder_meta: { taxonomy_scope_include_related: true }, folder_keyword_ids: [201] },
          { folder_id: 20, folder_meta: { taxonomy_scope_include_related: false }, folder_keyword_ids: [202] }
        ];
      }
      return [];
    });
    const mixedPlan = await resolveTaxonomyProbePlan(mixedPlanSql, { wid: 1 });
    assert.deepEqual([mixedPlan.activeFolderIds, mixedPlan.activeFolderRelatedIds, mixedPlan.standaloneIncludeRelated, mixedPlan.includeRelated], [[10, 20], [10], false, true]);
  });

  it('2. 100% purges Competitor Creators, Promoted Ads & Personal Watchlist across every due-pin & harvester SQL path', async () => {
    const rejectProbeSql = createMockSql(() => []);
    for (const bad of ['organic_serp', 'creators', 'promoted_ads', 'watchlist']) {
      assert.deepEqual(await probeTaxonomyDue(rejectProbeSql, { workspaceId: 1, surface: bad }), { due: 0, has_due: false, reason: 'invalid_surface' });
    }
    assert.equal(rejectProbeSql.calls.length, 0);

    const probeSql = createMockSql((q) => {
      if (/FROM\s+workspace_settings\s+ws/i.test(q)) return [{ taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, standalone_keyword_ids: [11] }];
      if (/FROM\s+keyword_folders\s+kf/i.test(q)) return [{ folder_id: 5, folder_meta: {}, folder_keyword_ids: [12] }];
      return [];
    });
    await probeTaxonomyDue(probeSql, { workspaceId: 1, surface: 'all' });
    for (const c of probeSql.calls) assertPureTopicSql(c.sql, 'probeTaxonomyDue(ws)');

    const scopeSql = createMockSql(() => []);
    await resolveHarvestScopes(scopeSql, { mode: 'scheduled_due' });
    for (const c of scopeSql.calls) assertPureTopicSql(c.sql, 'resolveHarvestScopes');

    const dummyPlan = {
      active: true, includeStandalone: true, activeFolderIds: [5, 6], activeFolderRelatedIds: [5],
      standaloneIncludeRelated: true, includeRelated: true, scopeAnnDaysMap: new Map([[0, 60], [5, 60], [6, 60]]),
      minAnnotationPins: 1, minAnnMappedDays: 60,
      presence: { hasIgnoredPins: true, hasCrawledSeeds: true, hasNewbornPins: true, hasTrackedPins: true, hasExpansions: true }
    };
    for (const surface of CANONICAL_TAXONOMY_SURFACES) {
      for (const includeRelated of [true, false]) {
        const pv = { ...dummyPlan, includeRelated, standaloneIncludeRelated: includeRelated, activeFolderRelatedIds: includeRelated ? [5] : [] };
        for (const args of [{ wid: 1, fid: 5 }, { wid: 1, kid: 9 }, { wid: 1 }]) {
          assertPureTopicSql(await renderSqlFrag((s) => buildTaxonomyProbePinsSql(s, { ...args, plan: pv, surface })), `probePins(${surface}, rel=${includeRelated})`);
        }
        const totalsSql = createMockSql(() => [{ total: 0, mapped: 0, standalone: 0, unmapped: 0, pending: 0 }]);
        await queryFolderTaxonomyTotals(totalsSql, { workspaceId: 1, folderId: 5, includeRelated, surface });
        assertPureTopicSql(totalsSql.calls[0].sql, `scopePins(campaign, ${surface}, rel=${includeRelated})`);
        const shardedSql = createMockSql((q) => {
          if (/FROM tracked_keywords tk/i.test(q)) {
            return [{ keyword_id: 9, keyword: 'cozy kitchen', workspace_id: 1, taxonomy_refresh_days: 7, taxonomy_scope_include_related: includeRelated, folder_meta: null }];
          }
          if (/FROM keyword_folders kf/i.test(q)) {
            return [{ folder_id: 5, workspace_id: 1, name: 'F', metadata: { taxonomy_scope_include_related: includeRelated }, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
          }
          if (/FROM workspaces w/i.test(q)) {
            return [{ workspace_id: 1, taxonomy_refresh_days: 7, taxonomy_scope_include_related: includeRelated }];
          }
          return [];
        });
        await collectShardedGlobalDueTerms(shardedSql, { mode: 'keyword_sync', workspaceId: 1, keywordId: 9 });
        await collectShardedGlobalDueTerms(shardedSql, { mode: 'scheduled_due', workspaceId: 1 });
        for (const c of shardedSql.calls) assertPureTopicSql(c.sql, `sharded(${surface}, rel=${includeRelated})`);
      }
    }

    const badSql = createMockSql(() => []);
    assert.throws(() => buildTaxonomyProbePinsSql(badSql, { wid: 1, fid: 5, plan: dummyPlan, surface: 'creators' }), { status: 400 });
    await assert.rejects(() => queryFolderTaxonomyTotals(badSql, { workspaceId: 1, folderId: 5, surface: 'organic_serp' }), { status: 400 });
    await assert.rejects(() => queryFolderTaxonomyTotals(badSql, { workspaceId: 1, folderId: 5, surface: 'watchlist' }), { status: 400 });
  });

  it('3. enforces exact 5-surface semantics, annotated tombstone coverage, live-only velocity_sum & 0-annotation dead-pin exclusion', async () => {
    const planRelOn = {
      active: true, includeRelated: true, minAnnotationPins: 1, minAnnMappedDays: 60,
      presence: { hasIgnoredPins: true, hasCrawledSeeds: true, hasNewbornPins: true, hasTrackedPins: true }
    };
    const planRelOff = { ...planRelOn, includeRelated: false };

    const activeSerpSql = await renderSqlFrag((s) => buildTaxonomyProbePinsSql(s, { wid: 1, fid: 5, plan: planRelOn, surface: 'active_serp' }));
    assert.match(activeSerpSql, /ksp\.is_displaced\s*=\s*FALSE/i);
    assert.match(activeSerpSql, /pin_status\s*=\s*'live'/i);
    assert.equal(/workspace_newborn_pins|candidate_graph_nodes/i.test(activeSerpSql), false);

    const vaultCovSql = await renderSqlFrag((s) => buildTaxonomyProbePinsSql(s, { wid: 1, fid: 5, plan: planRelOn, surface: 'displaced_vault' }));
    assert.match(vaultCovSql, /ksp\.is_displaced\s*=\s*TRUE/i);
    assert.match(vaultCovSql, /surface_name\s*=\s*'displaced_vault'/i);
    assert.match(vaultCovSql, /surface_name\s*=\s*'active_serp'[\s\S]*NOT\s*\([\s\S]*pin_status\s*=\s*'live'/i);

    const vaultScrapeSql = await renderSqlFrag((s) => buildTaxonomyProbePinsSql(s, { wid: 1, fid: 5, plan: planRelOn, surface: 'displaced_vault', dueForScrapeOnly: true }));
    assert.match(vaultScrapeSql, /ksp\.is_displaced\s*=\s*TRUE/i);
    assert.match(vaultScrapeSql, /pin_status\s*=\s*'live'/i);

    const newbornSqlCalls = createMockSql(() => [{ total: 0, mapped: 0, standalone: 0, unmapped: 0, pending: 0 }]);
    await queryFolderTaxonomyTotals(newbornSqlCalls, { workspaceId: 1, folderId: 5, surface: 'newborn' });
    const newbornSql = newbornSqlCalls.calls[0].sql;
    assert.match(newbornSql, /workspace_newborn_pins/i);
    assert.match(newbornSql, /ctp\.source_type\s*=\s*'newborn'/i);
    assert.equal(/keyword_serp_positions|candidate_graph_nodes/i.test(newbornSql), false);

    const relatedOnSqlCalls = createMockSql(() => [{ total: 0, mapped: 0, standalone: 0, unmapped: 0, pending: 0 }]);
    await queryFolderTaxonomyTotals(relatedOnSqlCalls, { workspaceId: 1, folderId: 5, includeRelated: true, surface: 'related' });
    const relatedOnSql = relatedOnSqlCalls.calls[0].sql;
    assert.match(relatedOnSql, /ctp\.source_type\s*=\s*'related'/i);
    assert.match(relatedOnSql, /campaign_pin_graph_seeds/i);
    assert.equal(/\^seed:/i.test(relatedOnSql), false);

    const relatedOffSqlCalls = createMockSql(() => [{ total: 0, mapped: 0, standalone: 0, unmapped: 0, pending: 0 }]);
    await queryFolderTaxonomyTotals(relatedOffSqlCalls, { workspaceId: 1, folderId: 5, includeRelated: false, surface: 'related' });
    const relatedOffSql = relatedOffSqlCalls.calls[0].sql;
    assert.match(relatedOffSql, /WHERE\s+FALSE/i);

    const allRelOffSql = await renderSqlFrag((s) => buildTaxonomyProbePinsSql(s, { wid: 1, fid: 5, plan: planRelOff, surface: 'all' }));
    assert.equal(/candidate_graph_nodes|campaign_pin_graph_seeds|source_type\s*=\s*'related'/i.test(allRelOffSql), false);

    const collectVaultSql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q)) {
        return [{ folder_id: 5, workspace_id: 1, name: 'F', metadata: { taxonomy_refresh_days: 7 }, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      }
      return [];
    });
    await collectShardedGlobalDueTerms(collectVaultSql, { mode: 'campaign_sync', workspaceId: 1, folderId: 5 });
    const vaultPinTagsSql = collectVaultSql.calls.find((c) => /FROM\s+pin_tags/i.test(c.sql))?.sql || '';
    assert.match(vaultPinTagsSql, /CASE\s+WHEN[\s\S]*THEN\s+ump\.daily_save_velocity\s+ELSE\s+NULL::double precision\s+END\s+AS\s+live_velocity/i);
    assert.equal(/COALESCE\(ump\.is_repin,\s*FALSE\)\s*=\s*FALSE\s+AND\s+\(ump\.metadata\s+IS\s+NULL/i.test(vaultPinTagsSql), false);

    const totalsActiveSql = createMockSql(() => [{ total: 0, mapped: 0, standalone: 0, unmapped: 0, pending: 0 }]);
    await queryFolderTaxonomyTotals(totalsActiveSql, { workspaceId: 1, folderId: 5, surface: 'active_serp' });
    assert.match(totalsActiveSql.calls[0].sql, /ump\.pin_status\s*=\s*'live'/i);
    assert.equal(/COALESCE\(ump\.is_repin,\s*FALSE\)\s*=\s*FALSE/i.test(totalsActiveSql.calls[0].sql), false);
    assertPureTopicSql(totalsActiveSql.calls[0].sql, 'queryFolderTaxonomyTotals(active_serp)');

    const mockSql = createMockSql(() => []);
    const scopePinsFrag = buildTaxonomyProbePinsSql(mockSql, { wid: 1, fid: 5, plan: planRelOn, surface: 'displaced_vault' });
    const annVaultCte = await renderSqlFrag((s) => {
      const cte = buildTaxonomyAnnSlugsCtesSql(s, {
        scopePinsSql: scopePinsFrag, annScopeKeys: [5], annScopeDays: [60], plan: planRelOn, tagSlugSql: s`drt.raw_tag`, surface: 'displaced_vault'
      });
      return s`WITH ${cte} SELECT * FROM ann_slugs`;
    });
    assert.equal(/ump\.is_repin\s+IS\s+NOT\s+TRUE\s+AND\s+\(ump\.metadata\s+IS\s+NULL/i.test(annVaultCte), false);

    // K1 fast-path parity: related w/ !hasSeeds && !hasTracked emits WHERE FALSE (0 SERP leak), and displaced_vault coverage preserves Active SERP resurrection
    const fpNoRelPlan = {
      active: true, includeRelated: true, activeFolderIds: [5], activeFolderKeywordIds: [11], folderKeywordIds: [11],
      presence: { hasIgnoredPins: false, hasDismissedPins: true, hasCrawledSeeds: false, hasNewbornPins: false, hasTrackedPins: false }
    };
    for (const args of [{ wid: 1, fid: 5 }, { wid: 1 }]) {
      const fpRelSql = await renderSqlFrag((s) => buildTaxonomyProbePinsSql(s, { ...args, plan: fpNoRelPlan, surface: 'related' }));
      assert.match(fpRelSql, /WHERE\s+FALSE/i);
      assert.equal(/keyword_serp_positions/i.test(fpRelSql), false);
      const fpVaultCov = await renderSqlFrag((s) => buildTaxonomyProbePinsSql(s, { ...args, plan: fpNoRelPlan, surface: 'displaced_vault' }));
      assert.match(fpVaultCov, /ksp\.is_displaced\s*=\s*FALSE\s+OR\s+NOT\s+EXISTS\s*\([\s\S]*campaign_dismissed_pins/i);
    }
  });
});
