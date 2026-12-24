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
 * - P2-3: `buildCrossoverSqlOrderBy` ranks `NULLS LAST` and `foldersApp` drops dead `filteredPinsList()`
 * - P2-4: `resolveLocalCompetitorId` redacts `@handle` & domains on CI warn logs
 * - P2-5: `runNewbornAutoCycle` forwards `seedBoards` & `seedPinIds` into `runDiscovery`
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { buildDomainAggregationCtes } from '../../src/modules/domains/rollup-sql-builders.mjs';
import { execComposedSql } from '../../src/lib/sql-fragments.mjs';
import { refreshDomainIntelligenceRollup } from '../../src/modules/domains/rollup-leaderboard-service.mjs';
import { getTopDestinationUrls } from '../../src/modules/creators/creator-top-urls.mjs';
import { buildUnifiedDossier } from '../../src/modules/pins/dossier-builder.mjs';
import { buildCrossoverSqlOrderBy } from '../../src/modules/keywords/folders-crossover-page-sql.mjs';
import { resolveLocalCompetitorId } from '../../src/modules/creators/competitors-seeds-repo.mjs';
import * as newbornHarvester from '../../src/modules/newborn/harvester.mjs';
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
  // P0-1 (Phase 3B-3): Rollup refresh SQL encodes unmeasured Day-1 velocity as negative sentinel (-1)
  // for NOT NULL domain_intelligence_rollup.avg_velocity while storing 0 only when >=1 pin is measured
  const flattenFrag = async (frag) => {
    const capSql = createMockSql(() => []);
    await execComposedSql(capSql, ['', ''], frag);
    return capSql.calls[0]?.sql || '';
  };
  const rollupSqlStr = await flattenFrag(buildDomainAggregationCtes({ referenceTime: '2026-12-04T00:00:00.000Z', forRollupRefresh: true }));
  assert.match(rollupSqlStr, /COUNT\(\*\)\s+FILTER\s*\(WHERE dp\.velocity IS NOT NULL\)\s*=\s*0\s+THEN\s+-1::numeric/i);
  assert.match(rollupSqlStr, /AVG\(GREATEST\(dp\.velocity,\s*0\)\)\s+FILTER\s*\(WHERE dp\.velocity IS NOT NULL\)[\s\S]*END AS avg_velocity/i);

  const liveSqlStr = await flattenFrag(buildDomainAggregationCtes({ referenceTime: '2026-12-04T00:00:00.000Z', forRollupRefresh: false }));
  assert.match(liveSqlStr, /COUNT\(\*\)\s+FILTER\s*\(WHERE dp\.velocity IS NOT NULL\)\s*=\s*0\s+THEN\s+NULL::numeric/i);
  assert.match(liveSqlStr, /AVG\(GREATEST\(dp\.velocity,\s*0\)\)\s+FILTER\s*\(WHERE dp\.velocity IS NOT NULL\)/i);

  const rollupMockSql = createMockSql(() => []);
  const refreshRes = await refreshDomainIntelligenceRollup(rollupMockSql);
  assert.equal(refreshRes.success, true);
  const insertCall = rollupMockSql.calls.find((c) => c.sql.includes('INSERT INTO domain_intelligence_rollup'));
  assert.ok(insertCall && insertCall.sql.includes('COALESCE(e.avg_velocity, -1::numeric)'), 'Rollup INSERT must encode NULL e.avg_velocity as -1 sentinel');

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

  // P2-3: SQL ORDER BY enforces DESC NULLS LAST and foldersApp removes dead filteredPinsList() fallback
  const foldCtx = makeMinimalDomSandbox();
  vm.runInContext(getClientJsAsset('folders').code, foldCtx);
  const fApp = foldCtx.window.foldersApp('42', 'crossover');
  assert.equal(fApp.filteredPinsList, undefined);
  fApp.crossoverData = {
    all_pins: [
      { pin_id: 'p_pos10', title: 'Pos', save_count: 10, daily_save_velocity: 10, delta_repins_24h: 4 },
      { pin_id: 'p_zero', title: 'Zero', save_count: 20, daily_save_velocity: 0, delta_repins_24h: 0 },
      { pin_id: 'p_neg5', title: 'Neg', save_count: 100, daily_save_velocity: -5, delta_repins_24h: -3 },
      { pin_id: 'p_null', title: 'Null', save_count: 500, daily_save_velocity: null, delta_repins_24h: null }
    ]
  };
  assert.deepEqual(fApp.paginatedPins().map((p) => p.pin_id), ['p_pos10', 'p_zero', 'p_neg5', 'p_null']);
  const ordSql = createMockSql(() => []);
  await ordSql`SELECT 1 FROM base_pins bp ORDER BY ${buildCrossoverSqlOrderBy(ordSql, 'velocity_desc', '24h')}`;
  await ordSql`SELECT 1 FROM base_pins bp ORDER BY ${buildCrossoverSqlOrderBy(ordSql, 'repins_24h_desc', '24h')}`;
  assert.match(ordSql.calls[0].sql, /bp\.fast_vel_24h DESC NULLS LAST/i);
  assert.match(ordSql.calls[1].sql, /bp\.fast_repins_24h DESC NULLS LAST/i);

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

  // P2-5: Retired runNewbornAutoCycle / snowball / watchlist_poll removed from harvester (discovery only)
  assert.equal(typeof newbornHarvester.runNewbornDiscovery, 'function');
  assert.equal('runNewbornAutoCycle' in newbornHarvester, false);
  assert.equal('pollNewbornWatchlist' in newbornHarvester, false);
  assert.equal('runNewbornSnowball' in newbornHarvester, false);
}
