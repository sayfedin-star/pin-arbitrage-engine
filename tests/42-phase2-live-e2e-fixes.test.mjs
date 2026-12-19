import test from 'node:test';
import assert from 'node:assert/strict';

import { renderCreatorsProfileOverview } from '../src/ui/dashboard/creators-profile-overview.mjs';
import { hydrateAndPersistBoardPins } from '../src/modules/creators/boards-pins-hydrate.mjs';
import {
  prehydrateCreatorCatalogWithPidgets,
  processCreatorCatalogPin
} from '../scripts/lib/creator-velocity-pin-refresh.mjs';
import { fetchPinterestTrendsPopularPins } from '../src/modules/keywords/trends-popular-pins.mjs';
import { ingestPinsBatch } from '../src/modules/pins/repository.mjs';
import { persistStagedCandidatesTx } from '../src/modules/newborn/harvester-db-upsert-sql.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function makeJsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    bodyUsed: false,
    body: { cancel: async () => {} },
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  };
}

function makeColdSqlStub() {
  const fn = async () => [];
  fn.json = (val) => val;
  return fn;
}

test('Fix #1: Creators overview chart never nests <template> inside <svg> and renders HTML marker overlays', () => {
  const html = renderCreatorsProfileOverview();
  assert.ok(html.length > 500, 'Expected full creators overview HTML');
  assert.equal(/\bx-html\b/i.test(html), false, 'Must not contain x-html');
  assert.equal(/\binnerHTML\b/.test(html), false, 'Must not contain innerHTML');

  // Nesting-aware check across every <svg> ... </svg> region
  const tagRe = /<\/?(svg|template)\b[^>]*>/gi;
  let svgDepth = 0;
  let templatesInsideSvg = 0;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const raw = m[0];
    const tag = m[1].toLowerCase();
    const isClosing = raw.startsWith('</');
    const isSelfClosing = raw.endsWith('/>');
    if (tag === 'svg') {
      if (isClosing) svgDepth = Math.max(0, svgDepth - 1);
      else if (!isSelfClosing) svgDepth += 1;
    } else if (tag === 'template' && !isClosing && svgDepth > 0) {
      templatesInsideSvg += 1;
    }
  }
  assert.equal(templatesInsideSvg, 0, 'Must have 0 <template> elements nested inside <svg>');
  assert.match(html, /class="pointer-events-none absolute inset-0" aria-hidden="true"/);
  assert.match(html, /creatorChartData\.pointsA/);
  assert.match(html, /creatorChartData\.pointsB/);
  assert.match(html, /creatorChartData\.points \|\| \[\]/);
  assert.equal(/bottom-0\.5[^>]*\stext-slate-400 font-mono/.test(html), false, 'X-axis date labels must not use low-contrast light text-slate-400');
  assert.match(html, /bottom-0\.5 -translate-x-1\/2 text-\[10px\] text-slate-500 dark:text-slate-400 font-mono/);
});

test('Fix #2a: hydrateAndPersistBoardPins hydrates BoardFeed pins with repin_count = null without clobbering saves (P2-1)', async () => {
  const pidgetsCalls = [];
  const persistedBatches = [];

  const pins = [
    { pin_id: '710513278754335641', title: '16 Easy High-Protein Dinner Recipes', save_count: 12195, repin_count: null, has_explicit_repins: false, is_hydrated: true },
    { pin_id: '710513278754151604', title: 'Already Hydrated Pin', save_count: 18989, repin_count: 18370, has_explicit_repins: true, is_hydrated: true },
    { pin_id: '710513278755116561', title: 'Degraded Pidgets Saves Guard Pin', save_count: 12195, repin_count: null, has_explicit_repins: false, is_hydrated: true }
  ];

  const hydrated = await hydrateAndPersistBoardPins(makeColdSqlStub(), 48, pins, {
    resolvedBoardId: '710513347420813537',
    cleanUsername: 'athleticlift',
    fetchPinsBatchFromPidgetsFn: async (ids) => {
      pidgetsCalls.push([...ids]);
      return new Map([
        ['710513278754335641', { pin_id: '710513278754335641', saves: null, save_count: null, has_explicit_saves: false, repins: 11169, repin_count: 11169, has_explicit_repins: true, title: '16 Easy High-Protein Dinner Recipes', is_hydrated: true }],
        ['710513278755116561', { pin_id: '710513278755116561', saves: 0, save_count: 0, has_explicit_saves: true, repins: 9800, repin_count: 9800, has_explicit_repins: true, title: 'Degraded Pidgets Saves Guard Pin', is_hydrated: true }]
      ]);
    },
    upsertCompetitorPinsFn: async (_sql, _id, batch) => { persistedBatches.push(batch); }
  });

  assert.deepEqual(
    pidgetsCalls[0].slice().sort(),
    ['710513278754335641', '710513278755116561'],
    'Should query Pidgets ONLY for pins missing repin_count'
  );
  assert.equal(persistedBatches.length, 1);
  assert.equal(hydrated[0].save_count, 12195, 'Must preserve existing save_count when Pidgets saves is null');
  assert.equal(hydrated[0].repin_count, 11169, 'Must hydrate authentic repin_count from Pidgets');
  assert.equal(hydrated[0].has_explicit_repins, true);
  assert.equal(hydrated[1].repin_count, 18370);
  assert.equal(hydrated[2].save_count, 12195, 'Must NOT clobber positive BoardFeed save_count with Pidgets saves=0');
  assert.equal(hydrated[2].repin_count, 9800, 'Must still hydrate authentic repin_count when saves=0 is rejected');
});

test('Fix #2b: Phase 2 creator pin refresh backfills NULL repin_count via 50-pin Pidgets without PinResource fan-out', async () => {
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
  const freshScrapedAt = new Date(nowMs - 60_000).toISOString();

  const slicePins = [
    { pin_id: '710513278754335641', competitor_id: 48, board_id: '710513347420813537', title: 'Pin Missing Repins (saves + repins)', ump_saves: 12195, ump_repins: null, ump_comments: 0, last_scraped_at: freshScrapedAt, created_at_pinterest: '2026-01-15T10:00:00.000Z', is_hydrated: true },
    { pin_id: '710513278755116561', competitor_id: 48, board_id: '710513347420813537', title: 'Pin Missing Repins (repins only)', ump_saves: 8420, ump_repins: null, ump_comments: 0, last_scraped_at: freshScrapedAt, created_at_pinterest: '2026-02-01T10:00:00.000Z', is_hydrated: true },
    { pin_id: '710513278754151604', competitor_id: 48, board_id: '710513347420813537', title: 'Already Fresh & Hydrated Pin', ump_saves: 18989, ump_repins: 18370, ump_comments: 2, last_scraped_at: freshScrapedAt, created_at_pinterest: '2026-01-10T10:00:00.000Z', visual_annotations: ['high protein dinner'], is_hydrated: true }
  ];

  const batchedIds = [];
  const pidgetsMap = await prehydrateCreatorCatalogWithPidgets(slicePins, {
    useUmpFields: true,
    useFreshnessGate: true,
    forceRefresh: false,
    includeAllValidPins: false,
    nowMs,
    dedupWindowMs: 12 * 3600 * 1000,
    batchPidgetsFn: async (ids) => {
      batchedIds.push(...ids);
      return new Map([
        ['710513278754335641', { pin_id: '710513278754335641', saves: 12210, save_count: 12210, has_explicit_saves: true, repins: 11169, repin_count: 11169, has_explicit_repins: true }],
        ['710513278755116561', { pin_id: '710513278755116561', saves: null, save_count: null, has_explicit_saves: false, repins: 7905, repin_count: 7905, has_explicit_repins: true }]
      ]);
    }
  });

  assert.deepEqual(
    batchedIds.sort(),
    ['710513278754335641', '710513278755116561'],
    'Only pins with NULL repins should bypass freshness dedup and enter Pidgets batch'
  );

  let pinResourceCalls = 0;
  let htmlScrapeCalls = 0;
  const refreshedPins = [];
  const masterPinsToSync = [];

  for (const pin of slicePins) {
    const res = await processCreatorCatalogPin(
      pin,
      {
        useUmpFields: true,
        useFreshnessGate: true,
        forceRefresh: false,
        requireDeepFields: false,
        pidgetsOnly: false,
        nowMs,
        dedupWindowMs: 12 * 3600 * 1000,
        pidgetsMap,
        fallbackUsername: 'athleticlift',
        fetchPinFromPinResourceFn: async () => {
          pinResourceCalls += 1;
          return null;
        },
        fetchPinFromPinterestFn: async () => {
          htmlScrapeCalls += 1;
          return { ok: false, pin: null };
        }
      },
      { refreshedPins, masterPinsToSync }
    );

    if (pin.pin_id === '710513278754151604') {
      assert.equal(res.fromCache, true, 'Already hydrated fresh pin should hit freshness cache');
      assert.equal(res.usedPidgets, false);
    } else {
      assert.equal(res.refreshed, true);
      assert.equal(res.usedPidgets, true, `Pin ${pin.pin_id} must backfill repins via Pidgets`);
      assert.equal(res.fromCache, false);
    }
  }

  assert.equal(pinResourceCalls, 0, 'Must NOT fan out to PinResource for Pidgets-backfillable repins');
  assert.equal(htmlScrapeCalls, 0, 'Must NOT trigger HTML fallback when Pidgets returns repins without saves');

  const synced1 = masterPinsToSync.find((r) => r.pin_id === '710513278754335641');
  const synced2 = masterPinsToSync.find((r) => r.pin_id === '710513278755116561');
  assert.equal(synced1?.saves, 12210);
  assert.equal(synced1?.repins, 11169);
  assert.equal(synced1?.delta_repins_24h, null, 'Same-day hydration from NULL repins must not invent phantom repin delta');
  assert.equal(synced2?.saves, 8420, 'Must preserve prevSaves when Pidgets omits saves');
  assert.equal(synced2?.repins, 7905);
  assert.equal(synced2?.was_live_scraped, false, 'Repin-only Pidgets must not mark stale carried-over saves as live-scraped');
  assert.equal(synced2?.delta_repins_24h, null, 'Same-day hydration from NULL repins must not invent phantom repin delta');
});

test('Fix #2c: Phase 2 guards cross-day repin-only saves (P1-1), missing-repin loop cooldown (P1-2) & NULL repins truth (P1-3)', async () => {
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
  const twoDaysAgo = new Date(nowMs - 48 * 3600 * 1000).toISOString();
  const oneMinAgo = new Date(nowMs - 60_000).toISOString();

  // P1-1a: Cross-day pin with repin-only Pidgets MUST still call PinResource for live saves & merge Pidgets repins
  const crossDayPin = {
    pin_id: '710513278755116570',
    competitor_id: 48,
    ump_saves: 8420,
    ump_repins: null,
    prev_velocity: 120,
    last_scraped_at: twoDaysAgo,
    last_updated_at: twoDaysAgo,
    created_at_pinterest: '2026-01-10T10:00:00.000Z',
    is_hydrated: true
  };
  const crossPidgets = new Map([['710513278755116570', {
    pin_id: '710513278755116570',
    saves: null,
    save_count: null,
    has_explicit_saves: false,
    repins: 7905,
    repin_count: 7905,
    has_explicit_repins: true
  }]]);
  let crossPinResCalls = 0;
  const c1 = { refreshedPins: [], metricSnapshots: [], masterPinsToSync: [] };
  const r1 = await processCreatorCatalogPin(crossDayPin, {
    useUmpFields: true,
    useFreshnessGate: true,
    nowMs,
    pidgetsMap: crossPidgets,
    fetchPinFromPinResourceFn: async () => {
      crossPinResCalls += 1;
      return { saves: 8660, has_explicit_saves: true, repins: null, has_explicit_repins: false };
    },
    fetchPinFromPinterestFn: async () => ({ ok: false, pin: null })
  }, c1);
  assert.equal(crossPinResCalls, 1, 'Cross-day repin-only Pidgets must still refresh live saves via PinResource');
  assert.equal(r1.usedPidgets, false);
  assert.equal(c1.masterPinsToSync[0].saves, 8660);
  assert.equal(c1.masterPinsToSync[0].repins, 7905, 'Must merge Pidgets repins when PinResource omits repins');
  assert.equal(c1.masterPinsToSync[0].daily_save_velocity, 120, 'Must compute authentic cross-day velocity');

  // P1-1b: When deep fallback is capped, repin-only Pidgets must preserve velocity as NULL and skip metricSnapshots
  const c1b = { refreshedPins: [], metricSnapshots: [], masterPinsToSync: [] };
  const r1b = await processCreatorCatalogPin(crossDayPin, {
    useUmpFields: true,
    useFreshnessGate: true,
    nowMs,
    pidgetsMap: crossPidgets,
    tryConsumeDeepFallbackFn: () => false
  }, c1b);
  assert.equal(r1b.usedPidgets, true);
  assert.equal(c1b.metricSnapshots.length, 0, 'Must NOT write stale carried-over saves to metricSnapshots');
  assert.equal(c1b.masterPinsToSync[0].daily_save_velocity, null, 'Must NOT zero daily_save_velocity on repin-only backfill');
  assert.equal(c1b.masterPinsToSync[0].was_live_scraped, false);
  assert.equal(c1b.masterPinsToSync[0].repins, 7905);

  // P1-2: Fresh pin with Pidgets is_missing must NOT fan out to PinResource/HTML and must stamp 24h cooldown
  const missingPin = {
    pin_id: '710513278755116571',
    competitor_id: 48,
    ump_saves: 5000,
    ump_repins: null,
    last_scraped_at: oneMinAgo,
    created_at_pinterest: '2026-01-10T10:00:00.000Z',
    is_hydrated: true
  };
  let p2PinRes = 0;
  let p2Html = 0;
  const c2 = { refreshedPins: [], metricSnapshots: [], masterPinsToSync: [] };
  const r2 = await processCreatorCatalogPin(missingPin, {
    useUmpFields: true,
    useFreshnessGate: true,
    nowMs,
    pidgetsMap: new Map([['710513278755116571', { pin_id: '710513278755116571', is_missing: true }]]),
    fetchPinFromPinResourceFn: async () => { p2PinRes += 1; return null; },
    fetchPinFromPinterestFn: async () => { p2Html += 1; return { ok: false, pin: null }; }
  }, c2);
  assert.equal(r2.fromCache, true);
  assert.equal(p2PinRes, 0, 'Fresh pin must NOT fan out to PinResource when Pidgets returns is_missing');
  assert.equal(p2Html, 0, 'Fresh pin must NOT fan out to HTML when Pidgets returns is_missing');
  assert.ok(c2.masterPinsToSync[0]?.metadata?.repin_backfill_checked_at, 'Must stamp 24h repin_backfill_checked_at cooldown');
  assert.equal(c2.masterPinsToSync[0].repins, null, 'Must keep repins NULL');
  const nextRunIds = [];
  await prehydrateCreatorCatalogWithPidgets([{ ...missingPin, ump_metadata: c2.masterPinsToSync[0].metadata }], {
    useUmpFields: true,
    useFreshnessGate: true,
    nowMs: nowMs + 300_000,
    batchPidgetsFn: async (ids) => { nextRunIds.push(...ids); return new Map(); }
  });
  assert.deepEqual(nextRunIds, [], 'Cooldown must prevent re-querying unresolvable NULL-repin pin on subsequent runs');

  // P1-3: PinResource returning saves without repins must NEVER fabricate repin_count = 0
  const c3 = { refreshedPins: [], metricSnapshots: [], masterPinsToSync: [] };
  await processCreatorCatalogPin({ ...crossDayPin, pin_id: '710513278755116572' }, {
    useUmpFields: true,
    useFreshnessGate: false,
    nowMs,
    pidgetsMap: new Map(),
    fetchPinFromPinResourceFn: async () => ({ saves: 8500, has_explicit_saves: true, repins: null, has_explicit_repins: false }),
    fetchPinFromPinterestFn: async () => ({ ok: false, pin: null })
  }, c3);
  assert.equal(c3.refreshedPins[0].repins, null, 'refreshedPins must keep repins NULL (never fabricated 0)');
  assert.equal(c3.metricSnapshots[0].repins, null, 'metricSnapshots must keep repins NULL (never fabricated 0)');
  assert.equal(c3.masterPinsToSync[0].repins, null, 'masterPinsToSync must keep repins NULL (never fabricated 0)');
  assert.equal(c3.masterPinsToSync[0].delta_repins_24h, null);

  // P1-2b: ingestPinsBatch ON CONFLICT WHERE must persist repin_backfill_checked_at metadata on was_live_scraped=false rows
  const capturedSql = [];
  const txMock = async (strings) => {
    capturedSql.push(strings.join('?'));
    return [{ pin_id: '710513278755116571', is_insert: false }];
  };
  txMock.json = (v) => v;
  const sqlMock = async (strings) => {
    capturedSql.push(strings.join('?'));
    return [];
  };
  sqlMock.json = (v) => v;
  sqlMock.begin = async (cb) => cb(txMock);
  await ingestPinsBatch(sqlMock, [c2.masterPinsToSync[0]], { pillar: 'creator_hub' });
  const upsertSql = capturedSql.find((s) => s.includes('INSERT INTO universal_master_pins')) || '';
  assert.match(
    upsertSql,
    /EXCLUDED\.metadata->>'repin_backfill_checked_at' IS DISTINCT FROM universal_master_pins\.metadata->>'repin_backfill_checked_at'/,
    'ingestPinsBatch ON CONFLICT WHERE must persist repin_backfill_checked_at cooldown on cached carryover rows'
  );
});

test('Fix #3: Clean-Slate Zero-Cookie Trends popular-pins strictly uses term_images /736x/ collage (0 BaseSearch, 0 Pidgets, 0 /pin/:id)', async () => {
  const sig = (n) => `${String(n).padStart(2, '0')}abcdef0123456789abcdef01234567`;
  const rawImages = [
    'https://evil.example.com/blocked.jpg',
    'javascript:alert(1)',
    ...Array.from({ length: 12 }, (_, i) => {
      const size = i % 3 === 0 ? '236x' : (i % 3 === 1 ? '474x' : '564x');
      return `https://i.pinimg.com/${size}/11/22/33/${sig(i + 1)}.jpg`;
    })
  ];

  const outboundCalls = [];
  const fetchStub = async (url, opts = {}) => {
    const u = String(url);
    outboundCalls.push({ url: u, method: opts.method, zone: opts.zone });
    assert.equal(opts.zone, 'ZERO_COOKIE', 'Trends popular-pins request must stay strictly in ZERO_COOKIE zone');
    assert.equal(u.includes('BaseSearchResource'), false, 'Must NEVER call BaseSearchResource');
    assert.equal(u.includes('widgets.pinterest.com'), false, 'Must NEVER call Pidgets');
    assert.ok(u.includes('trends.pinterest.com/term_images/'), `Unexpected outbound URL: ${u}`);
    return makeJsonResponse({ 'holiday appetizers': rawImages });
  };

  const coldSql = makeColdSqlStub();
  const result = await fetchPinterestTrendsPopularPins(coldSql, 'holiday appetizers', 'US', true, {
    workspaceId: 3,
    skipCacheWrite: true,
    fetchImpl: fetchStub
  });

  assert.equal(result.success, true);
  assert.equal(result.source, 'trends_collage');
  assert.equal(outboundCalls.length, 1);
  assert.equal(outboundCalls[0].method, 'POST');
  assert.equal(result.collage_images.length, 9, 'Must strictly cap collage_images at 9');
  assert.equal(result.popular_pins.length, 9);
  assert.equal(result.effective_popular_pins.length, 9);
  for (const pin of result.popular_pins) {
    assert.equal(pin.pin_id, '', 'Collage entries must emit empty pin_id');
    assert.equal(pin.source, 'trends_collage');
    assert.equal(pin.saves, null);
    assert.equal(pin.save_count, null);
    assert.ok(pin.image_url.startsWith('https://i.pinimg.com/736x/'), `Expected upgraded /736x/ URL, got ${pin.image_url}`);
    assert.equal(pin.link, 'https://www.pinterest.com/search/pins/?q=holiday%20appetizers');
    assert.equal(pin.link.includes('/pin/'), false, 'Must emit 0 /pin/:id links');
  }
});

test('Track C: persistStagedCandidatesTx chunks large batches into deterministic 300-row atomic UMP -> WNP -> NRC transactions', async () => {
  const unwrap = (v) => { const r = v && typeof v === 'object' && 'value' in v ? v.value : v; return typeof r === 'string' ? JSON.parse(r) : r; };
  const runProbe = async (count) => {
    const txBatches = [];
    const baseSql = createMockSql((q, vals) => {
      const cur = txBatches[txBatches.length - 1];
      if (/INSERT INTO universal_master_pins/i.test(q)) {
        const rows = unwrap(vals[0]);
        cur.order.push('ump');
        cur.ump = rows.map((r) => r.pin_id);
        return rows.map((r) => ({ pin_id: r.pin_id, is_insert: true }));
      }
      if (/INSERT INTO workspace_newborn_pins/i.test(q)) { cur.order.push('wnp'); cur.wnp = unwrap(vals[0]).map((r) => r.pin_id); return []; }
      if (/INSERT INTO newborn_run_candidates/i.test(q)) { cur.order.push('nrc'); cur.nrc = unwrap(vals[0]).map((r) => r.pin_id); return []; }
      return [];
    });
    const origBegin = baseSql.begin;
    baseSql.begin = async (fn) => { txBatches.push({ order: [], ump: [], wnp: [], nrc: [] }); return origBegin(fn); };

    const masterBatch = [];
    const wnpRecords = [];
    const runCandidatesRecords = [];
    for (let i = count; i >= 1; i--) {
      const pid = String(950000000000 + i);
      masterBatch.push({ pin_id: pid, title: `Pin ${i}`, save_count: 100 + i, is_hydrated: true });
      wnpRecords.push({ workspace_id: 2, pin_id: pid, stage: 'discovered', qualified: true, first_surface: 'pin_serp_capsules', discovered_surfaces: ['pin_serp_capsules'], golden_score: 70, is_golden_pin: true, is_rookie_outlier: false, consecutive_qualifying_days: 1, metadata: {} });
      runCandidatesRecords.push({ workspace_id: 2, run_id: 88, pin_id: pid, seed_query: 'cozy soup', matched_queries: ['cozy soup'], surface: 'pin_serp_capsules', surfaces: ['pin_serp_capsules'], qualified_in_run: true });
    }
    const res = await persistStagedCandidatesTx(baseSql, { masterBatch, wnpRecords, runCandidatesRecords });
    return { res, txBatches };
  };

  const r650 = await runProbe(650);
  assert.deepEqual([r650.res.chunks, r650.res.chunk_size, r650.res.total_pins], [3, 300, 650]);
  assert.deepEqual(r650.txBatches.map((b) => b.wnp.length), [300, 300, 50]);
  for (const b of r650.txBatches) {
    assert.deepEqual(b.order, ['ump', 'wnp', 'nrc'], 'Every chunk must enforce UMP -> WNP -> NRC ordering');
    assert.deepEqual(b.ump, b.wnp, 'Every chunk must align exact UMP and WNP pin_ids');
    assert.deepEqual(b.wnp, b.nrc, 'Every chunk must align exact WNP and NRC pin_ids');
  }
  assert.deepEqual((await runProbe(300)).txBatches.map((b) => b.wnp.length), [300]);
  assert.deepEqual((await runProbe(301)).txBatches.map((b) => b.wnp.length), [300, 1]);
});
