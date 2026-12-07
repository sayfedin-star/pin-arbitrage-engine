/**
 * tests/helpers/t17-phase5-remediation-tests.mjs
 *
 * Behavioral regression tests for Phase 5 Stage 2 remediation invariants:
 * - Tailwind CSS selector-boundary parsing (no `.p-2` vs `.p-2\.5` shadowing)
 * - Public-repo CI redaction across Stage-0 matrix JSON (newborn + creator), `src/modules/**` logs,
 *   and Stage-1 targeted multi-keyword Mode A scoping parity
 * - `ci.yml` `workflow_dispatch` contract parity (`mode` choice + undeclared key rejection)
 * - Creator Phase 1A barrier transient DB error retry resilience
 * - Strict `/^\d+$/` + safe-integer workspace ID parsing in `keyword-fleet-dispatch-queries.mjs`
 * - End-to-end `NULL` velocity & negative delta preservation across `/api/pins/:id`, `/api/domains`,
 *   `creator-top-urls`, `pinDetailApp`, `foldersApp`, `radarApp`, and `dashboardApp`
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  escapeCssSelectorToken,
  extractCompiledClassSelectors,
  verifyVendorTailwindCoverage
} from '../../scripts/build-ui-css.mjs';
import {
  dispatchGitHubWorkflow,
  validateWorkflowChoiceInputs
} from '../../src/http/github-workflow.mjs';
import { runNewbornFleetDispatch } from '../../scripts/lib/newborn-fleet-dispatch.mjs';
import { parseNewbornFleetArgs } from '../../scripts/newborn-fleet.mjs';
import { runCreatorFleetDispatch } from '../../scripts/creator-fleet.mjs';
import { runSingleAccountSwarm } from '../../scripts/lib/creator-velocity-phase2.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import { runGlobalKeywordSweepMode } from '../../scripts/lib/keyword-velocity-mode-a.mjs';
import { parseOptionalWorkspaceId as parseKeywordDispatchWid } from '../../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { fetchKeywordTypeahead } from '../../src/modules/keywords/typeahead.mjs';
import { getTopDestinationUrls, getTopDestinationUrlPins } from '../../src/modules/creators/creator-top-urls.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';

export function runTailwindSelectorBoundaryTests() {
  const sampleCss = '.p-2\\.5{padding:.625rem}.flex-1{flex:1 1 0%}.dark .dark\\:bg-slate-900{background:#0f172a}.after\\:content-\\[\\\'\\\'\\]::after{content:""}@media (min-width:768px){.md\\:\\!ml-20{margin-left:5rem!important}}';
  const compiled = extractCompiledClassSelectors(sampleCss);
  assert.equal(compiled.has(escapeCssSelectorToken('p-2.5')), true);
  assert.equal(compiled.has(escapeCssSelectorToken('p-2')), false, 'Prefix .p-2 must NOT false-match .p-2\\.5');
  assert.equal(compiled.has(escapeCssSelectorToken('flex-1')), true);
  assert.equal(compiled.has(escapeCssSelectorToken('flex')), false, 'Prefix .flex must NOT false-match .flex-1');
  assert.equal(compiled.has(escapeCssSelectorToken('dark:bg-slate-900')), true);
  assert.equal(compiled.has(escapeCssSelectorToken("after:content-['']")), true);
  assert.equal(compiled.has(escapeCssSelectorToken('md:!ml-20')), true);

  const live = verifyVendorTailwindCoverage(process.cwd());
  assert.equal(live.ok, true);
  assert.ok(live.checkedUtilities >= 800, `Expected >= 800 multi-source UI utilities verified, got ${live.checkedUtilities}`);
  assert.ok(live.compiledSelectorsCount >= 830, `Expected >= 830 compiled selectors parsed, got ${live.compiledSelectorsCount}`);
}

export async function runCiPrivacyMatrixAndWorkflowContractTests() {
  const ciEnv = { GITHUB_ACTIONS: 'true' };

  // 1. ci.yml workflow_dispatch contract parity
  assert.equal(validateWorkflowChoiceInputs('ci.yml', { mode: 'verify_only' }).ok, true);
  assert.equal(validateWorkflowChoiceInputs('ci.yml', { mode: 'deploy_and_verify' }).ok, true);
  assert.equal(validateWorkflowChoiceInputs('ci.yml', { mode: 'bogus_mode' }).ok, false);
  const rejectedLegacy = await dispatchGitHubWorkflow(
    { GITHUB_TOKEN: 'ghp_test_only_not_real' },
    { workflowFile: 'ci.yml', inputs: { run_live_smoke: 'true' } }
  );
  assert.equal(rejectedLegacy.ok, false);
  assert.equal(rejectedLegacy.status, 400);
  const missingTokenValidMode = await dispatchGitHubWorkflow(
    {},
    { workflowFile: 'ci.yml', inputs: { mode: 'verify_only' } }
  );
  assert.equal(missingTokenValidMode.status, 503, 'Valid ci.yml mode must pass contract validation and reach token gate');

  // 2. Newborn Stage-0 matrix JSON must redact plaintext queries/boards/profile in CI
  const nbSql = createMockSql((q) => {
    if (q.includes('FROM workspaces')) return [{ id: 1 }];
    if (q.includes('FROM workspace_settings')) return [{ newborn_settings: { auto_track_enabled: true } }];
    if (q.includes('COUNT(*)::int AS total')) return [{ total: 0 }];
    return [];
  });
  const nbRes = await runNewbornFleetDispatch({
    sql: nbSql,
    env: ciEnv,
    parsedArgs: {
      targetMode: 'discovery',
      force: true,
      profileId: 'secret-keto-profile',
      seedQueries: ['summer nails 2026', 'keto garlic pasta'],
      seedBoards: [{ clean_path: 'topsecretpin/secret-niche-q4', url: 'https://www.pinterest.com/topsecretpin/secret-niche-q4/' }],
      seedPinIds: [],
      shards: 2
    }
  });
  const nbJson = JSON.stringify(nbRes.matrixTasks);
  assert.equal(nbRes.matrixTasks.length, 2);
  assert.equal(nbRes.matrixTasks[0].slice_inputs, true);
  for (const leak of ['summer nails 2026', 'keto garlic pasta', 'topsecretpin', 'secret-niche-q4', 'secret-keto-profile']) {
    assert.equal(nbJson.toLowerCase().includes(leak), false, `Newborn matrix_tasks must not leak "${leak}"`);
  }
  const parsedWorkerArgs = parseNewbornFleetArgs([], {
    NEWBORN_MODE: 'discovery',
    NEWBORN_QUERY: 'summer nails 2026,keto garlic pasta',
    NEWBORN_SLICE_INPUTS: 'true',
    WORKER_INDEX: '1',
    WORKER_TOTAL: '2'
  });
  assert.equal(parsedWorkerArgs.sliceInputs, true);
  assert.deepEqual(parsedWorkerArgs.seedQueries, ['summer nails 2026', 'keto garlic pasta']);

  // 3. Creator Stage-0 matrix JSON must redact target_boards in CI (Mode A & Mode B)
  const crSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles') && q.includes('WHERE LOWER')) {
      return [{ id: 88, username: 'topsecretpin', display_name: 'Top Secret', total_pins: 200, is_active: true }];
    }
    if (q.includes('FROM competitor_profiles')) {
      return [{ id: 88, username: 'topsecretpin', total_pins: 200 }];
    }
    if (q.includes('FROM workspace_watchlist') && q.includes('is_paused')) return [];
    if (q.includes('FROM folder_competitor_items')) return [];
    return [{ total: 0, active_watchlist_creators: 0, paused_watchlist_creators: 0, full_sweep_due_creators: 0 }];
  });
  const crRes = await runCreatorFleetDispatch({
    sql: crSql,
    env: {
      ...ciEnv,
      TARGET_ACCOUNT: '@topsecretpin',
      TARGET_BOARDS: 'https://www.pinterest.com/topsecretpin/keto-garlic-pasta/,Secret Niche Q4'
    },
    pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
  });
  const crJson = JSON.stringify(crRes.matrixTasks);
  for (const leak of ['topsecretpin', 'keto-garlic-pasta', 'Secret Niche Q4']) {
    assert.equal(crJson.includes(leak), false, `Creator matrix_tasks must not leak "${leak}"`);
  }

  // 4. Keyword Mode A multi-keyword CI redaction preserves scoped_keywords & skips unrelated pools
  const kwSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspace_settings')) return [{ default_serp_top_n: 20 }];
    if (q.includes('COUNT(*)::int AS total_linked_count')) {
      return [{ linked_count: 0, total_linked_count: 0, has_active_serp: true, has_active_velocity: true }];
    }
    if (q.includes('FROM tracked_keywords WHERE LOWER(keyword)')) {
      const term = String(vals[0] || '');
      return [{ id: term.includes('keto') ? 101 : 102, keyword: term, category: 'General', target_pin_count: 20, is_active: true, metadata: {} }];
    }
    return [];
  });
  const kwDispatch = await runKeywordFleetDispatch({
    sql: kwSql,
    env: {
      ...ciEnv,
      TARGET_KEYWORD: 'keto garlic pasta,summer nails 2026',
      RUN_KEYWORD_EXPANSION: 'false'
    }
  });
  assert.ok(kwDispatch.matrixTasks.length >= 1);
  assert.equal(kwDispatch.matrixTasks[0].target_keyword, '');
  assert.equal(kwDispatch.matrixTasks[0].scoped_keywords, true);

  const modeASql = createMockSql(() => []);
  await runGlobalKeywordSweepMode({
    sql: modeASql,
    cfg: {
      workerIndex: 0,
      workerTotal: 1,
      hasExplicitKeywordIdsEnv: true,
      hasExplicitAllKeywordIdsEnv: true,
      hasExplicitAllSerpKeywordIdsEnv: true,
      scopedKeywordsEnv: true,
      rawTargetKeyword: '',
      targetKeyword: '',
      keywordIdInput: 101,
      keywordIdsInput: [],
      serpKeywordIdsInput: [],
      allKeywordIdsInput: [],
      allSerpKeywordIdsInput: [],
      velocityKeywordIdsInput: [],
      workspaceIdInput: null,
      crawlScope: 'all_pins',
      cookie: null,
      stepSummaryPath: null,
      explicitMaxSerpPins: 20,
      maxCatalogInspect: 0,
      enableSerpHarvest: false
    }
  });
  const queriedTables = modeASql.calls.map((c) => c.sql).join('\n');
  assert.equal(queriedTables.includes('campaign_tracked_pins'), false, 'Targeted Mode A run must not sweep campaign_tracked_pins');
  assert.equal(queriedTables.includes('workspace_watchlist'), false, 'Targeted Mode A run must not sweep workspace_watchlist');
  assert.equal(queriedTables.includes('workspace_newborn_pins'), false, 'Targeted Mode A run must not sweep workspace_newborn_pins');

  // 5. Strict /^\d+$/ workspace ID validation in keyword-fleet-dispatch-queries.mjs
  for (const badWid of ['1e2', '0x10', '+1', '1.0', '9007199254740993', '0', '-3']) {
    assert.throws(() => parseKeywordDispatchWid(badWid), RangeError, `Must reject malformed WORKSPACE_ID "${badWid}"`);
  }
  assert.equal(parseKeywordDispatchWid('42'), 42);
  assert.equal(parseKeywordDispatchWid('all'), null);

  // 6. src/modules/** CI redaction on typeahead warning logs
  const prevGha = process.env.GITHUB_ACTIONS;
  const prevWarn = console.warn;
  const warnLines = [];
  process.env.GITHUB_ACTIONS = 'true';
  console.warn = (...args) => warnLines.push(args.join(' '));
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Network fail for "keto garlic pasta" on myhiddenblog.nl'); };
  try {
    const ta = await fetchKeywordTypeahead('keto garlic pasta', { forceRefresh: true });
    assert.equal(ta.success, false);
  } finally {
    globalThis.fetch = prevFetch;
    console.warn = prevWarn;
    if (prevGha === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = prevGha;
  }
  const combinedWarn = warnLines.join('\n');
  assert.equal(combinedWarn.includes('keto garlic pasta'), false, 'src/modules typeahead warn must not leak keyword in CI');
  assert.equal(combinedWarn.includes('myhiddenblog.nl'), false, 'src/modules typeahead warn must not leak .nl domain in CI');
}

export async function runCreatorBarrierRetryTest() {
  let barrierPolls = 0;
  let reachedBoardsQuery = false;
  const barrierSql = createMockSql((q) => {
    if (q.includes('SELECT id, username') && q.includes('FROM competitor_profiles')) {
      return [{ id: 55, username: 'retry_creator', metadata: {}, tracking_mode: 'full' }];
    }
    if (q.includes("metadata->'phase1_runs'") || q.includes("metadata->>'phase1_status' AS status")) {
      barrierPolls++;
      if (barrierPolls === 1) {
        const err = new Error('transient ECONNRESET');
        err.code = 'ECONNRESET';
        throw err;
      }
      return [{ id: 55, status: 'boards_ready', run_id: 'run_retry_test_1' }];
    }
    if (q.includes('FROM competitor_boards')) {
      reachedBoardsQuery = true;
      return [];
    }
    return [];
  });

  await runSingleAccountSwarm(
    barrierSql,
    {
      targetAccountInput: 'retry_creator',
      accountIdInput: 55,
      workerIndex: 1,
      workerTotal: 4,
      crawlMode: 'sharded_boards',
      env: { GITHUB_ACTIONS: 'true', CRAWL_RUN_ID: 'run_retry_test_1' }
    },
    { syncCompetitorBoardPinsFn: async () => ({}) }
  );
  assert.ok(barrierPolls >= 2, `Expected barrier retry after transient DB error, saw ${barrierPolls} poll(s)`);
  assert.equal(reachedBoardsQuery, true, 'Worker 1 must reach Phase 1B after barrier poll recovers');
}

export async function runNullVelocityAndSignedDeltaTests() {
  // 1. Live /api/pins/:id and /api/domains preserve NULL velocity on wire
  const nullSql = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-11-01T00:00:00Z' }];
    if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
      return [{
        pin_id: '1098245059167667976',
        title: 'Unhydrated Pin',
        save_count: null,
        repin_count: null,
        daily_save_velocity: null,
        is_hydrated: false,
        clean_domain: 'example.com',
        domain: 'example.com'
      }];
    }
    if (q.includes('FROM domain_intelligence_rollup')) {
      return [{
        domain: 'example.com',
        total_pins: 5,
        avg_velocity: null,
        total_count: 1
      }];
    }
    return [];
  });

  const app = makeTestApp({ sql: nullSql });
  try {
    const pinRes = await app.inject({
      method: 'GET',
      url: '/api/pins/1098245059167667976',
      headers: { 'x-api-key': TEST_API_KEY }
    });
    assert.equal(pinRes.statusCode, 200);
    const pinBody = pinRes.json();
    assert.equal(pinBody.creative.save_count, null, '/api/pins/:id must preserve null save_count');
    assert.equal(pinBody.creative.repin_count, null, '/api/pins/:id must preserve null repin_count');
    assert.equal(pinBody.creative.daily_save_velocity, null, '/api/pins/:id must preserve null daily_save_velocity');

    const domRes = await app.inject({
      method: 'GET',
      url: '/api/domains?limit=10',
      headers: { 'x-api-key': TEST_API_KEY }
    });
    assert.equal(domRes.statusCode, 200);
    const domBody = domRes.json();
    assert.equal(domBody.domains[0].avg_velocity, null, '/api/domains must preserve null avg_velocity');
  } finally {
    await app.close();
  }

  // 2. creator-top-urls preserves null velocity_24h
  const topUrlSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles')) return [{ id: 12, username: 'demo', website_url: 'https://demo.com' }];
    if (q.includes('AS clean_slug') && q.includes('AS total_count')) {
      return [{
        clean_slug: '/recipe',
        sample_url: 'https://demo.com/recipe',
        domain: 'demo.com',
        pin_count: 2,
        total_saves: 0,
        velocity_24h: null,
        total_count: 1
      }];
    }
    if (q.includes('FROM paged p')) {
      return [{
        pin_id: '1098245059167667976',
        title: 'Demo',
        destination_url: 'https://demo.com/recipe',
        clean_domain: 'demo.com',
        daily_save_velocity: null,
        delta_saves_24h: null,
        total_count: 1
      }];
    }
    return [];
  });
  const topUrls = await getTopDestinationUrls(topUrlSql, 12, { workspaceId: 1 });
  assert.equal(topUrls.urls[0].velocity_24h, null);
  const topUrlPins = await getTopDestinationUrlPins(topUrlSql, 12, { workspaceId: 1, slug: '/recipe' });
  assert.equal(topUrlPins.pins[0].velocity_24h, null);

  // 3. Frontend VM checks: pinDetailApp, foldersApp, radarApp, dashboardApp
  const safeSetTimeout = (fn, ms, ...args) => {
    const t = setTimeout(fn, ms, ...args);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  const makeSandbox = () => {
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
  };

  const pinCtx = makeSandbox();
  vm.runInContext(getClientJsAsset('pin-details').code, pinCtx);
  const pApp = pinCtx.window.pinDetailApp('1098245059167667976');
  pApp.dossier = {
    creative: { save_count: null, repin_count: null, daily_save_velocity: null, created_at_pinterest: '2026-11-20T00:00:00Z' },
    trajectory: {
      order: 'desc',
      is_day1_baseline: false,
      anchor_date: '2026-12-01',
      daily_rows: [
        { snapshot_date: '2026-12-02', save_count: null, daily_save_velocity: null, is_hydrated: false },
        { snapshot_date: '2026-12-01', save_count: null, daily_save_velocity: null, is_hydrated: false }
      ]
    }
  };
  assert.equal(pApp.formatNumber(null), '—');
  assert.equal(pApp.formatLive24hVelocity(), '—');
  assert.equal(pApp.formatLifetimeVelocityCaption(), 'Lifetime: —');
  assert.equal(pApp.format24hSaveDelta(), '—');
  assert.equal(pApp.formatDayDelta(pApp.dossier.trajectory.daily_rows[0]), '—');
  pApp.dossier.creative = { save_count: null, daily_save_velocity: 'not-a-number', created_at: null };
  assert.equal(pApp.formatLifetimeVelocityCaption(), 'Lifetime: —');

  const foldCtx = makeSandbox();
  vm.runInContext(getClientJsAsset('folders').code, foldCtx);
  const fApp = foldCtx.window.foldersApp('42', 'crossover');
  assert.equal(fApp.getPinWindowGain({ daily_save_velocity: -7.2 }), -7);
  assert.equal(fApp.formatPinWindowPrimary({ daily_save_velocity: -7.2 }), '-7/d');

  const radarCtx = makeSandbox();
  radarCtx.window.apiFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      breakout_pins: [{ pin_id: '1098245059167667976', daily_save_velocity: null, delta_saves_24h: null }],
      kpis: { total_active_serp_pins: 1, total_24h_saves_velocity: null }
    })
  });
  vm.runInContext(getClientJsAsset('radar').code, radarCtx);
  const rApp = radarCtx.window.radarApp();
  await rApp.loadPulse();
  assert.equal(rApp.pulseSummary.total_gain, null);
  assert.equal(rApp.fmtSigned(rApp.pulseSummary.total_gain), '—');
  assert.equal(rApp.fmtNum('   '), '—');

  const dashCtx = makeSandbox();
  vm.runInContext(getClientJsAsset('dashboard').code, dashCtx);
  const dApp = dashCtx.window.dashboardApp();
  assert.equal(dApp.formatCeilingMetric('   '), '—');
}
