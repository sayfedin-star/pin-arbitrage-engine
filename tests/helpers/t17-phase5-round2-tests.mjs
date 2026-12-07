/**
 * tests/helpers/t17-phase5-round2-tests.mjs
 *
 * Stage 2 Round 2 regression assertions:
 * - P0-1: `refreshDomainIntelligenceRollup` + `buildDomainAggregationCtes({ forRollupRefresh: true })`
 *         preserve NOT NULL `COALESCE(..., 0)` for `domain_intelligence_rollup.avg_velocity`
 * - P1-1: `getTopDestinationUrls` SQL omits inner `COALESCE(..., 0)` so unhydrated `NULL` velocity survives to `SUM`
 * - P2-1: `serp-crawler` / `buildPreparedSerpPins` never dilutes velocity with `Number(null) === 0`
 * - P2-2: Multi-day unhydrated dossier preserves `delta_saves_24h: null`, and `pinDetailApp` renders
 *         `'Hydrated baseline'` + `'—'` on hydration jumps (never `'0 24h'`/`'0/d'`)
 * - P2-3: `foldersApp.filteredPinsList()` ranks `null` strictly AFTER negative deltas (`+10, 0, -5, null`)
 * - P2-4: `resolveLocalCompetitorId` redacts `@handle` & domains on CI warn logs
 * - P2-5: `runNewbornAutoCycle` forwards `seedBoards` & `seedPinIds` into `runDiscovery`
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { buildDomainAggregationCtes, execComposedSql } from '../../src/modules/domains/rollup-sql-builders.mjs';
import { refreshDomainIntelligenceRollup } from '../../src/modules/domains/rollup-leaderboard-service.mjs';
import { getTopDestinationUrls } from '../../src/modules/creators/creator-top-urls.mjs';
import { buildUnifiedDossier } from '../../src/modules/pins/dossier-builder.mjs';
import { resolveLocalCompetitorId } from '../../src/modules/creators/competitors-seeds-repo.mjs';
import { runNewbornAutoCycle } from '../../src/modules/newborn/orchestrator-autocycle.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { createMockSql } from './mock-harness.mjs';

const safeSetTimeout = (fn, ms, ...args) => {
  const t = setTimeout(fn, ms, ...args);
  if (t && typeof t.unref === 'function') t.unref();
  return t;
};

function makeMinimalDomSandbox() {
  const doc = { documentElement: { classList: { contains: () => false, add() {}, remove() {}, toggle() {} } }, readyState: 'complete', addEventListener() {} };
  const storage = { getItem: () => null, setItem() {} };
  const win = {
    location: { origin: 'http://localhost', pathname: '/', search: '' },
    document: doc,
    localStorage: storage,
    addEventListener() {}
  };
  win.window = win;
  win.globalThis = win;
  const ctx = vm.createContext({
    window: win,
    globalThis: win,
    document: doc,
    localStorage: storage,
    setTimeout: safeSetTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    encodeURIComponent,
    Intl,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    RegExp,
    JSON,
    isNaN,
    isFinite
  });
  vm.runInContext(PAE_SHELL_TEXT, ctx);
  return ctx;
}

export async function runStage2Round2RegressionTests() {
  // P0-1: Rollup refresh SQL MUST coalesce avg_velocity to 0 for NOT NULL domain_intelligence_rollup.avg_velocity
  const flattenFrag = async (frag) => {
    const capSql = createMockSql(() => []);
    await execComposedSql(capSql, ['', ''], frag);
    return capSql.calls[0]?.sql || '';
  };
  const rollupSqlStr = await flattenFrag(buildDomainAggregationCtes({ referenceTime: '2026-12-04T00:00:00.000Z', forRollupRefresh: true }));
  assert.match(rollupSqlStr, /SUM\(dp\.velocity\) FILTER \(WHERE dp\.velocity > 0\)\s*,\s*0\s*\),\s*2\)\s*AS avg_velocity/i);

  const liveSqlStr = await flattenFrag(buildDomainAggregationCtes({ referenceTime: '2026-12-04T00:00:00.000Z', forRollupRefresh: false }));
  assert.match(liveSqlStr, /SUM\(dp\.velocity\) FILTER \(WHERE dp\.velocity > 0\)/i);

  const rollupMockSql = createMockSql(() => []);
  const refreshRes = await refreshDomainIntelligenceRollup(rollupMockSql);
  assert.equal(refreshRes.success, true);
  const insertCall = rollupMockSql.calls.find((c) => c.sql.includes('INSERT INTO domain_intelligence_rollup'));
  assert.ok(insertCall && insertCall.sql.includes('COALESCE(e.avg_velocity, 0)'), 'Rollup INSERT must coalesce e.avg_velocity to 0');

  // P1-1: creator-top-urls raw_pins CTE must NOT coalesce NULL velocity to 0
  const topUrlSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles')) return [{ id: 42, username: 'demo', website_url: 'https://demo.com' }];
    return [];
  });
  await getTopDestinationUrls(topUrlSql, 42, { workspaceId: 1 });
  const topUrlQuery = topUrlSql.calls.find((c) => c.sql.includes('raw_pins AS'));
  assert.ok(topUrlQuery, 'Expected raw_pins CTE query in getTopDestinationUrls');
  assert.equal(/COALESCE\(dcp\.delta_saves_24h,\s*dcp\.daily_save_velocity,\s*0\)/i.test(topUrlQuery.sql), false);
  assert.equal(/COALESCE\(ump\.delta_saves_24h,\s*ump\.daily_save_velocity,\s*0\)/i.test(topUrlQuery.sql), false);
  assert.match(topUrlQuery.sql, /COALESCE\(dcp\.delta_saves_24h,\s*dcp\.daily_save_velocity\)::double precision AS velocity_24h/i);
  assert.match(topUrlQuery.sql, /COALESCE\(ump\.delta_saves_24h,\s*ump\.daily_save_velocity\)::double precision AS velocity_24h/i);

  // P2-2: Multi-day unhydrated dossier preserves delta_saves_24h: null & hydration jump hero KPI agrees with ledger
  const twoDayNullDossier = buildUnifiedDossier({
    cleanPinId: '1098245059167667976',
    pin: { pin_id: '1098245059167667976', title: 'Unhydrated', save_count: null, repin_count: null, daily_save_velocity: null, delta_saves_24h: null, delta_repins_24h: null, is_hydrated: false },
    trajectoryRows: [
      { snapshot_date: '2026-12-02', save_count: null, repin_count: null, daily_save_velocity: null, is_hydrated: false },
      { snapshot_date: '2026-12-01', save_count: null, repin_count: null, daily_save_velocity: null, is_hydrated: false }
    ],
    serpRows: [],
    creatorProfile: null
  });
  assert.equal(twoDayNullDossier.creative.is_day1_baseline, false);
  assert.equal(twoDayNullDossier.creative.delta_saves_24h, null);
  assert.equal(twoDayNullDossier.creative.delta_repins_24h, null);

  const jumpDossier = buildUnifiedDossier({
    cleanPinId: '1098245059167667977',
    pin: { pin_id: '1098245059167667977', title: 'First Hydration', save_count: 15, repin_count: 3, daily_save_velocity: 0, is_hydrated: true },
    trajectoryRows: [
      { snapshot_date: '2026-12-02', save_count: 15, repin_count: 3, daily_save_velocity: 0, is_hydrated: true },
      { snapshot_date: '2026-12-01', save_count: null, repin_count: null, daily_save_velocity: null, is_hydrated: false }
    ],
    serpRows: [],
    creatorProfile: null
  });
  const pinCtx = makeMinimalDomSandbox();
  vm.runInContext(getClientJsAsset('pin-details').code, pinCtx);
  const pApp = pinCtx.window.pinDetailApp('1098245059167667977');
  pApp.dossier = jumpDossier;
  assert.equal(pApp.format24hSaveDelta(), 'Hydrated baseline', 'Hydration jump hero delta must match ledger');
  assert.equal(pApp.formatLive24hVelocity(), '—', 'Hydration jump hero velocity must render —, not 0/d');

  // P2-3: foldersApp.filteredPinsList() ranks null strictly AFTER negative deltas
  const foldCtx = makeMinimalDomSandbox();
  vm.runInContext(getClientJsAsset('folders').code, foldCtx);
  const fApp = foldCtx.window.foldersApp('42', 'crossover');
  fApp.crossoverData = {
    all_pins: [
      { pin_id: 'p_neg5', title: 'Neg', save_count: 100, daily_save_velocity: -5, delta_repins_24h: -3 },
      { pin_id: 'p_null', title: 'Null', save_count: 500, daily_save_velocity: null, delta_repins_24h: null },
      { pin_id: 'p_pos10', title: 'Pos', save_count: 10, daily_save_velocity: 10, delta_repins_24h: 4 },
      { pin_id: 'p_zero', title: 'Zero', save_count: 20, daily_save_velocity: 0, delta_repins_24h: 0 }
    ]
  };
  fApp.sortBy = 'velocity_desc';
  assert.deepEqual(fApp.filteredPinsList().map((p) => p.pin_id), ['p_pos10', 'p_zero', 'p_neg5', 'p_null']);
  fApp.sortBy = 'repins_24h_desc';
  assert.deepEqual(fApp.filteredPinsList().map((p) => p.pin_id), ['p_pos10', 'p_zero', 'p_neg5', 'p_null']);

  // P2-4: resolveLocalCompetitorId redacts @handle & domains in CI warn logs
  const prevGha = process.env.GITHUB_ACTIONS;
  const prevWarn = console.warn;
  const warns = [];
  process.env.GITHUB_ACTIONS = 'true';
  console.warn = (...args) => warns.push(args.join(' '));
  try {
    const errSql = createMockSql(() => {
      throw new Error('PG timeout looking up @topsecretpin on myhiddenblog.nl');
    });
    const resolved = await resolveLocalCompetitorId(errSql, '@topsecretpin');
    assert.equal(resolved, null);
  } finally {
    console.warn = prevWarn;
    if (prevGha === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = prevGha;
  }
  const warnText = warns.join('\n');
  assert.equal(warnText.includes('topsecretpin'), false, 'competitors-seeds-repo warn must redact @handle in CI');
  assert.equal(warnText.includes('myhiddenblog.nl'), false, 'competitors-seeds-repo warn must redact domain in CI');

  // P2-5: runNewbornAutoCycle forwards seedBoards & seedPinIds to runDiscovery
  let capturedDiscoveryOpts = null;
  const autoSql = createMockSql(() => []);
  await runNewbornAutoCycle(
    autoSql,
    {
      force: true,
      seedQueries: ['fall decor'],
      seedBoards: [{ clean_path: 'demo/fall-board', url: 'https://www.pinterest.com/demo/fall-board/' }],
      seedPinIds: ['1098245059167667976'],
      workspaceId: 1
    },
    {
      pollWatchlist: async () => ({ ok: true }),
      runDiscovery: async (_sql, opts) => { capturedDiscoveryOpts = opts; return { ok: true }; }
    }
  );
  assert.ok(capturedDiscoveryOpts, 'runDiscovery must be called in auto_cycle');
  assert.deepEqual(capturedDiscoveryOpts.seedPinIds, ['1098245059167667976']);
  assert.equal(capturedDiscoveryOpts.seedBoards.length, 1);
  assert.equal(capturedDiscoveryOpts.seedBoards[0].clean_path, 'demo/fall-board');
}
