/**
 * tests/62-v6-phase1-remediation-closure.test.mjs
 *
 * Offline Behavioral Regression Locks for Phase 1 Remediation Closure (Tracks A-D):
 *  1. P1-03 GitHub preflight token-only lock & P2-01 execution_mode resolution/overrides
 *  2. P1-04 single-mount intake modal (< 245 KiB SSR), P2-03 trackNewKeyword reset, P1-05 sync dedup
 *  3. P1-06 intake_batches priority, P2-02 direct paused-folder block, P2-06 Mode B pause gate
 *  4. P1-07 404/410 vs 429/5xx archival & P2-07 100-tag extraction (3 surfaces + limit:3 title)
 *  5. P1-09 optional lease, P2-05 isolated finally teardown (creator-metrics & domain-enrich), P2-09 PG_POOL_MAX
 *  6. P1-10 85-handle parity, P2-12/P2-13/P1-14 >= 10,000,001 both-endpoint suppression
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import vm from 'node:vm';

import { verifyGitHubDispatchPreflight, assertGitHubDispatchPreflight } from '../src/http/github-workflow-preflight.mjs';
import { runModularKeywordIntake } from '../src/modules/keywords/intake-orchestrator.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getKeywordsDashboardViewHtml } from '../src/ui/keywords/keywords-dashboard-view.mjs';
import { getKeywordsClientIntakeMembers } from '../src/ui/keywords/keywords-client-intake.mjs';
import { resolveStage0ExpansionConfig } from '../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { enrichCandidatesWithPinMetrics } from '../scripts/lib/cluster-intel-enrichment.mjs';
import { extractCanonicalAnnotations, resolveCanonicalPinTitle } from '../src/domain/pin-intelligence-titles.mjs';
import { calculateKeywordIntelligenceSummary } from '../src/modules/keywords/analytics.mjs';
import { buildNormalizedCatalogPins } from '../src/modules/keywords/folders-crossover-pins.mjs';
import {
  RESERVED_PINTEREST_HANDLES, SQL_BLOCKED_CREATOR_HANDLES, INVALID_CREATOR_HANDLE_PREFIXES, isValidCreatorHandle
} from '../src/domain/normalizers.mjs';
import { buildValidCreatorHandleWhereSql } from '../src/modules/fanout/creator-metrics-due-sql.mjs';
import { calculateDailyVelocity } from '../src/lib/math-scoring.mjs';
import { computeFourPillarSyncVelocities } from '../src/modules/pins/four-pillar-sync-helpers.mjs';
import { extractAuthenticRowGains, applyFailClosedPinAnchoring } from '../src/modules/keywords/folders-crossover-helpers.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch, createMockFetchRouter } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const execFileAsync = promisify(execFile);
const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const GH_ENV = { GITHUB_TOKEN: 'ghp_test_closure_token_999', GITHUB_REPOSITORY: 'owner/pae-repo', GITHUB_REF: 'main' };
const NO_GH_ENV = { GITHUB_TOKEN: '', GITHUB_PAT: '' };

function makeSyncRouteSql({ execMode = 'direct', keywordRows = [{ id: 11, keyword: 'oak stool' }], existingTracked = false } = {}) {
  let nextId = 200;
  return createMockSql((q, vals) => {
    if (/\bAS\s+owned\b/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z', pin_id: '123456789012' }];
    if (/FROM\s+workspaces\b/i.test(q)) return [{ id: 1, name: 'Default' }];
    if (/FROM\s+workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: execMode, pin_graph_rules: {}, extraction_targets: {} }];
    if (/FROM\s+newborn_settings\b/i.test(q)) return [{ workspace_id: 1, settings_json: {} }];
    if (/FROM\s+keyword_folders\b/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Decor', serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, serp_top_n: 25, pin_graph_rules: {}, metadata: {} }];
    if (/SELECT\s+id,\s*keyword,\s*canonical_keyword,\s*category,\s*metadata\s+FROM\s+tracked_keywords/i.test(q)) return [];
    if (/INSERT\s+INTO\s+tracked_keywords/i.test(q)) {
      const arr = JSON.parse(vals.find((v) => typeof v === 'string' && v.trim().startsWith('[')) || '[]');
      return arr.map((x) => ({ id: nextId++, keyword: x.keyword, canonical_keyword: x.keyword.replace(/\s+/g, '-'), category: x.category || 'General', metadata: {}, was_inserted: true }));
    }
    if (/FROM\s+tracked_keywords\b/i.test(q)) return existingTracked ? keywordRows : [];
    if (/FROM\s+workspace_keywords\b/i.test(q)) return keywordRows.map((r) => ({ keyword_id: r.id, id: r.id, is_active: true, metadata: {} }));
    if (/FROM\s+workspace_newborn_pins\s+wnp\s+(LEFT\s+)?JOIN\s+universal_master_pins\s+ump/i.test(q)) {
      return [{ workspace_id: 1, pin_id: '123456789012', stage: 'staged', folder_id: 7, seed_query: 'fresh velvet stool', title: 'Velvet Stool', save_count: 50, repin_count: 15, visual_annotations: ['Velvet Stool'], metadata: {}, crossover_blueprint: {}, missing_in_master: false }];
    }
    if (/INSERT\s+INTO\s+campaign_tracked_pins\b/i.test(q)) return [{ pin_id: '123456789012', folder_id: 7 }];
    if (/INSERT\s+INTO\s+newborn_runs\b/i.test(q)) return [{ id: 910, workspace_id: 1, run_type: 'discovery', status: 'queued', execution_mode: 'fleet', shards_total: 20 }];
    return [];
  });
}

async function runScriptWithHooks(scriptRelPath, args = [], extraEnv = {}) {
  const hookCode = [
    "import { registerHooks } from 'node:module';",
    'const trace = { poolMax: [], sqlEnded: 0, closeCalled: 0, events: [], leaseReqs: [] };',
    'globalThis.__PAE_SCRIPT_TRACE__ = trace;',
    'globalThis.fetch = async (url, init = {}) => {',
    "  trace.leaseReqs.push({ method: String(init?.method || 'GET').toUpperCase(), url: String(url) });",
    "  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });",
    '};',
    'registerHooks({',
    '  load(url, context, nextLoad) {',
    "    if (url.endsWith('/src/db/client.mjs')) {",
    '      return { format: "module", shortCircuit: true, source: `',
    '        export function jsonbParam(_sql, v) { return JSON.stringify(v); }',
    '        export async function runInTx(sql, fn) { return await fn(sql); }',
    '        export async function runInSavepoint(sql, _n, fn) { return await fn(sql); }',
    '        export function createSqlClient(_url, opts = {}) {',
    '          globalThis.__PAE_SCRIPT_TRACE__.poolMax.push(opts?.max ?? null);',
    '          const fn = (s, ...v) => { const p = Promise.resolve([{ cnt: 0, total: 0, has_due: false, has_work: false }]); p.__isSqlFragment = true; p.text = Array.isArray(s) ? s.join("") : String(s || ""); p.values = v; return p; };',
    '          fn.unsafe = () => Promise.resolve([]);',
    '          fn.json = (v) => JSON.stringify(v);',
    '          fn.begin = async (cb) => await cb(fn);',
    '          fn.end = async () => { globalThis.__PAE_SCRIPT_TRACE__.sqlEnded += 1; globalThis.__PAE_SCRIPT_TRACE__.events.push("sql_end"); };',
    '          return fn;',
    '        }',
    '      ` };',
    '    }',
    "    if (url.endsWith('/src/lib/net-guard.mjs')) {",
    '      return { format: "module", shortCircuit: true, source: `',
    '        export class SsrfBlockedError extends Error {}',
    '        export async function safeExternalFetch() { throw new SsrfBlockedError("mocked"); }',
    '        export async function connectSafeTcpSocket() { throw new SsrfBlockedError("mocked"); }',
    '        export async function closeSafeExternalFetch() {',
    '          globalThis.__PAE_SCRIPT_TRACE__.closeCalled += 1;',
    '          globalThis.__PAE_SCRIPT_TRACE__.events.push("close_throw");',
    '          throw new Error("simulated_close_safe_fetch_throw");',
    '        }',
    '      ` };',
    '    }',
    '    return nextLoad(url, context);',
    '  }',
    '});',
    "process.on('beforeExit', () => console.log('__PAE_TRACE__' + JSON.stringify(trace)));"
  ].join('\n');
  const importUrl = `data:text/javascript;base64,${Buffer.from(hookCode, 'utf8').toString('base64')}`;
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://postgres@127.0.0.1:15432/mock_unused',
    GITHUB_OUTPUT: '',
    GITHUB_STEP_SUMMARY: '',
    APP_PUBLIC_URL: '',
    API_SECRET_KEY: '',
    CF_ACCESS_CLIENT_ID: '',
    CF_ACCESS_CLIENT_SECRET: '',
    DB_HOSTNAME: '',
    INSTABOX_API_KEY: '',
    INSTABOX_MACHINE_ID: '',
    ...extraEnv
  };
  if (!('PG_POOL_MAX' in extraEnv)) delete env.PG_POOL_MAX;
  const { stdout, stderr } = await execFileAsync(process.execPath, ['--import', importUrl, scriptRelPath, ...args], { env, timeout: 15000 });
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('__PAE_TRACE__'));
  assert.ok(line, `Expected __PAE_TRACE__ from ${scriptRelPath}; stdout=${stdout}; stderr=${stderr}`);
  return JSON.parse(line.slice('__PAE_TRACE__'.length));
}

describe('62. V6 Phase 1 Remediation Closure (Offline Behavioral Locks)', () => {
  it('1. locks P1-03 GitHub token-only preflight and P2-01 execution_mode defaults & overrides', async () => {
    const appOnlyEnv = { GITHUB_APP_ID: '123456', GITHUB_APP_PRIVATE_KEY: '-----BEGIN KEY-----\nabc\n-----END KEY-----', GITHUB_REPOSITORY: 'owner/repo' };
    const pfReject = verifyGitHubDispatchPreflight(appOnlyEnv);
    assert.deepEqual([pfReject.ok, pfReject.status, pfReject.code, pfReject.missingToken], [false, 503, 'GITHUB_TOKEN_MISSING', true]);
    assert.throws(() => assertGitHubDispatchPreflight(appOnlyEnv), (e) => e.status === 503 && e.code === 'GITHUB_TOKEN_MISSING');
    const pfOk = verifyGitHubDispatchPreflight({ GITHUB_TOKEN: 'ghp_valid_123', GITHUB_REPOSITORY: 'owner/repo' });
    assert.deepEqual([pfOk.ok, pfOk.authSource, pfOk.githubRepo], [true, 'token', 'owner/repo']);

    // P2-01A: Option B2 — POST /api/keywords/sync defaults to fleet when execution_mode omitted, honors explicit execution_mode='direct' in test mode (0 GH calls)
    const directFetch = createMockFetchRouter([
      { match: /BaseSearchResource/, json: { resource_response: { data: { results: [] }, bookmark: '-end-' } } },
      { match: /api\.github\.com/, handler: () => { throw new Error('Direct mode must not call GitHub'); } }
    ]);
    const appDirect = await createPooledTestApp({ sql: makeSyncRouteSql({ execMode: 'direct', existingTracked: true }), env: NO_GH_ENV });
    const appFleet = await createPooledTestApp({ sql: makeSyncRouteSql({ execMode: 'fleet', existingTracked: false }), env: NO_GH_ENV });
    try {
      await withMockedGlobalFetch(directFetch, async () => {
        const rDefaultFleet503 = await appDirect.inject({ method: 'POST', url: '/api/keywords/sync', headers: AUTH_HDR, payload: { keyword_id: 11 } });
        assert.equal(rDefaultFleet503.statusCode, 503, 'Option B2: omitted execution_mode must default to fleet (503 when GH token missing)');
        const rDirectSync = await appDirect.inject({ method: 'POST', url: '/api/keywords/sync', headers: AUTH_HDR, payload: { keyword_id: 11, execution_mode: 'direct' } });
        assert.equal(rDirectSync.statusCode, 200);
        assert.equal(directFetch.requests.filter((r) => /github\.com/.test(r.url)).length, 0);

        // P2-01B: POST /api/newborn/promote & POST /api/folders/7/tracked-pins reject non-string execution_mode with 400
        assert.equal((await appFleet.inject({ method: 'POST', url: '/api/newborn/promote', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], folder_id: 7, execution_mode: 123 } })).statusCode, 400);
        assert.equal((await appFleet.inject({ method: 'POST', url: '/api/folders/7/tracked-pins', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], source_type: 'newborn', execution_mode: { bad: 1 } } })).statusCode, 400);

        // Explicit execution_mode='direct' succeeds in NODE_ENV=test (0 GH preflight 503)
        const promDirect = await appFleet.inject({ method: 'POST', url: '/api/newborn/promote', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], folder_id: 7, promote_top_annotation_as_keyword: true, keyword: 'fresh velvet stool', execution_mode: 'direct' } });
        assert.equal(promDirect.statusCode, 200);
        const trackDirect = await appFleet.inject({ method: 'POST', url: '/api/folders/7/tracked-pins', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], source_type: 'newborn', execution_mode: 'direct' } });
        assert.equal(trackDirect.statusCode, 200);

        // Explicit execution_mode='fleet' enforces 503 preflight
        const appDirectUntracked = await createPooledTestApp({ sql: makeSyncRouteSql({ execMode: 'direct', existingTracked: false }), env: NO_GH_ENV });
        try {
          assert.equal((await appDirectUntracked.inject({ method: 'POST', url: '/api/newborn/promote', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], folder_id: 7, promote_top_annotation_as_keyword: true, keyword: 'fresh velvet stool', execution_mode: 'fleet' } })).statusCode, 503);
          assert.equal((await appDirectUntracked.inject({ method: 'POST', url: '/api/folders/7/tracked-pins', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], source_type: 'newborn', execution_mode: 'fleet' } })).statusCode, 503);
        } finally { await appDirectUntracked.close(); }
      });
    } finally { await Promise.all([appDirect.close(), appFleet.close()]); }
  });

  it('2. locks P1-04 single-mount intake modal (<245 KiB SSR), P2-03 openIntakeModal/submitKeywordIntake [5,50] reset & P1-05 sync dedup', async () => {
    const dashHtml = getKeywordsDashboardViewHtml();
    const pageHtml = getKeywordsPageHtml();
    assert.equal((dashHtml.match(/x-show="isIntakeModalOpen"/g) || []).length, 0, 'P1-04: intake modal must NOT be inside dashboard view');
    const modalMatches = pageHtml.match(/x-show="isIntakeModalOpen"/g) || [];
    assert.equal(modalMatches.length, 1, 'P1-04: intake modal must be rendered exactly once at keywordStudio root');
    assert.ok(pageHtml.indexOf('x-show="isIntakeModalOpen"') > pageHtml.indexOf('</main>'), 'P1-04: intake modal must sit outside <main>/dashboard view');
    const pageBytes = Buffer.byteLength(pageHtml, 'utf8');
    assert.ok(pageBytes < 245 * 1024, `P1-04: Keywords SSR must stay < 245 KiB (got ${pageBytes} B)`);

    // P2-03: openIntakeModal resets stale unchecked intakeForm toggles & enforces [5, 50] SERP Top-N ceiling
    const posted = [];
    const mockFetch = async (url, init = {}) => {
      posted.push({ url, body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, json: async () => ({ success: true, keywords: [{ id: 1 }] }) };
    };
    const kwCtx = vm.runInNewContext(`({
      activeFolderId: null, isIntakeModalOpen: false, intakeSubmitting: false, intakeExpansionCandidates: [],
      appSettings: { default_serp_top_n: 30, pin_graph_rules: { min_repins: 1500 }, extraction_targets: {} },
      intakeForm: { keywordsText: 'stale', folder_id: '99', country: 'US', serp_top_n: 10, trackingMode: 'serp_only', run_expansion: false, extract_newborn_pins: false, surfaces: { search: false, boards: false, idea_page: false, home_feed: true } },
      getApiUrl: (p) => p, showToast: () => {}, fetchKeywords: async () => {}, fetchFolders: async () => {},
      ${getKeywordsClientIntakeMembers()}
    })`, { window: { apiFetch: mockFetch }, fetch: mockFetch, URLSearchParams });
    assert.equal(kwCtx.trackNewKeyword, undefined);
    kwCtx.openIntakeModal('ceramic bowl');
    assert.deepEqual([kwCtx.intakeForm.folder_id, kwCtx.intakeForm.trackingMode, kwCtx.intakeForm.run_expansion, kwCtx.intakeForm.extract_newborn_pins, kwCtx.intakeForm.serp_top_n], ['', 'newborn_and_serp', true, true, 30]);
    assert.deepEqual({ ...kwCtx.intakeForm.surfaces }, { search: true, boards: true, idea_page: true, home_feed: false });
    kwCtx.intakeForm.folder_id = '7';
    kwCtx.setIntakeSerpTopN(100);
    assert.equal(kwCtx.intakeForm.serp_top_n, 50, 'SERP Top-N must clamp strictly to [5, 50]');
    await kwCtx.submitKeywordIntake();
    assert.deepEqual([posted[0].url, posted[0].body.keywords, posted[0].body.run_expansion, posted[0].body.run_serp, posted[0].body.extract_newborn_pins, posted[0].body.serp_top_n], ['/api/keywords/intake', ['ceramic bowl'], true, true, true, 50]);

    // P1-05 + P2-3: POST /api/keywords/sync { keyword: 'rustic-vase' } requires campaign (400), and with folder_id preserves explicit hyphenated keyword cleanly (1 row, never 2)
    const sqlSync = makeSyncRouteSql({ execMode: 'fleet', existingTracked: false });
    const appSync = await createPooledTestApp({ sql: sqlSync, env: GH_ENV });
    try {
      assert.equal((await appSync.inject({ method: 'POST', url: '/api/keywords/sync', headers: AUTH_HDR, payload: { keyword: 'rustic-vase' } })).statusCode, 400);
      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        const res = await appSync.inject({ method: 'POST', url: '/api/keywords/sync', headers: AUTH_HDR, payload: { keyword: 'rustic-vase', folder_id: 7 } });
        assert.equal(res.statusCode, 202);
        const insCall = sqlSync.calls.find((c) => /INSERT\s+INTO\s+tracked_keywords/i.test(c.sql));
        const inserted = JSON.parse(insCall.values.find((v) => typeof v === 'string' && v.trim().startsWith('[')));
        assert.deepEqual(inserted.map((x) => x.keyword), ['rustic-vase'], 'P1-05/P2-3: must register strictly 1 explicit hyphenated keyword, never 2');
      });
    } finally { await appSync.close(); }
  });

  it('3. locks P1-06 intake_batches priority, P2-02 direct paused-folder block & P2-06 Mode B pause gate', async () => {
    // P1-06: resolveStage0ExpansionConfig prioritizes wk_metadata.intake_batches[batchId] over stale intake_ws_<wid>
    const rowsWithSyncBatch = [{
      id: 11, keyword: 'linen curtain',
      metadata: { intake_ws_1: { run_expansion: true, country: 'US' } },
      wk_metadata: { intake_batch_id: 'batch_sync_1', intake_batches: { batch_sync_1: { run_expansion: false, country: 'GB' } } }
    }];
    assert.deepEqual(resolveStage0ExpansionConfig({}, rowsWithSyncBatch, 1, 'batch_sync_1'), { shouldRun: false, country: 'GB', eligibleRows: [] });
    assert.deepEqual(resolveStage0ExpansionConfig({}, rowsWithSyncBatch, 1, 'unknown_batch'), { shouldRun: true, country: 'US', eligibleRows: rowsWithSyncBatch });

    // POST /api/keywords/sync { keyword_ids: [11] } stamps run_expansion: false inside intake_batches[batchId]
    const sqlBatchSync = makeSyncRouteSql({ execMode: 'fleet', existingTracked: true });
    const appBatchSync = await createPooledTestApp({ sql: sqlBatchSync, env: GH_ENV });
    try {
      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        const r = await appBatchSync.inject({ method: 'POST', url: '/api/keywords/sync', headers: AUTH_HDR, payload: { keyword_ids: [11] } });
        assert.equal(r.statusCode, 202);
        const stampCall = sqlBatchSync.calls.find((c) => /UPDATE\s+workspace_keywords[\s\S]*intake_batches/i.test(c.sql));
        const batchEntryVal = stampCall?.values.find((v) => typeof v === 'string' && v.includes('run_expansion'));
        assert.ok(batchEntryVal && batchEntryVal.includes('"run_expansion":false'));
      });
    } finally { await appBatchSync.close(); }

    // P2-02: Typed-switch paused folder (all 3 switches FALSE) blocks 4-source expansion in direct intake (0 outbound fetch calls)
    const pausedFolderSql = createMockSql((q, vals) => {
      if (/FROM\s+keyword_folders\b/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Paused Camp', serp_crawl_enabled: false, velocity_tracking_enabled: false, newborn_crawl_enabled: false, serp_top_n: 25, pin_graph_rules: {}, metadata: {} }];
      if (/FROM\s+workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: 'direct', pin_graph_rules: {}, extraction_targets: {} }];
      if (/INSERT\s+INTO\s+tracked_keywords/i.test(q)) { const a = JSON.parse(vals.find((v) => typeof v === 'string' && v.startsWith('[')) || '[]'); return a.map((x) => ({ id: 301, keyword: x.keyword, canonical_keyword: 'velvet-sofa', category: 'General', was_inserted: true })); }
      return [];
    });
    const spyFetch = createMockFetchRouter([]);
    await withMockedGlobalFetch(spyFetch, async () => {
      const out = await runModularKeywordIntake(pausedFolderSql, { keywords: ['velvet sofa'], workspaceId: 1, folder_id: 7, execution_mode: 'direct', run_expansion: true, run_serp: false, extract_newborn_pins: false });
      assert.deepEqual([out.expansions_summary.skipped, out.expansions_summary.reason, spyFetch.requests.length], [true, 'FOLDER_CRAWLING_PAUSED', 0]);
    });

    // P2-06: Stage-0 Mode B blocks 4-source expansion when keyword's linked folder is metadata-paused
    const pausedModeBSql = createMockSql((q) => {
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25 }];
      if (/has_active_campaign_folder/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: false, has_active_velocity: false, has_active_campaign_folder: false, has_workspace_keyword: true, has_active_workspace_keyword: true }];
      return [];
    });
    const modeBRes = await runKeywordFleetDispatch({ sql: pausedModeBSql, env: { TARGET_KEYWORD: 'velvet sofa', WORKSPACE_ID: '1', DYNAMIC_SHARD_SIZING: 'true' } });
    assert.deepEqual([modeBRes.taskCount, modeBRes.paused, modeBRes.blocked, modeBRes.expansionSummary], [0, true, true, null]);
  });

  it('4. locks P1-07 404/410 archival vs 429/5xx safety and P2-07 9-tag extraction across 3 surfaces + limit:3 title fallback', async () => {
    const cands = [
      { candidate_pin_id: '500000000001', title: '', ump_metadata: { is_deleted: true } },
      { candidate_pin_id: '500000000002', title: '', ump_metadata: { deleted_status: 'archived_404' } },
      { candidate_pin_id: '500000000003', title: '', ump_metadata: {} },
      { candidate_pin_id: '500000000004', title: '', ump_metadata: {} },
      { candidate_pin_id: '500000000005', title: '', ump_metadata: {} },
      { candidate_pin_id: '500000000006', title: '', ump_metadata: {} }
    ];
    const fetchedIds = [];
    const enrichSql = createMockSql(() => []);
    const enrichRes = await enrichCandidatesWithPinMetrics('999000000099', {}, cands, {
      sql: enrichSql,
      fetchPinsBatchFromPidgets: async () => new Map(),
      fetchPinDetails: async (id) => {
        fetchedIds.push(id);
        if (id === '500000000003') return { notFound: true, status: 404, confirmed_deleted: true, is_deleted: true, deleted_status: 'archived_404' };
        if (id === '500000000004') { const err = new Error('Gone'); err.status = 410; throw err; }
        if (id === '500000000005') return { notFound: false, status: 429, error: 'rate_limited' };
        const err5 = new Error('Upstream 503'); err5.status = 503; throw err5;
      }
    });
    assert.deepEqual(fetchedIds.sort(), ['500000000003', '500000000004', '500000000005', '500000000006'], 'Must exclude pre-deleted/archived_404 overrides');
    assert.equal(enrichRes.archived404, 2, 'Only confirmed 404 & 410 archived; never 429/503');
    assert.deepEqual(enrichRes.archived404PinIds, ['500000000003', '500000000004']);
    const archCall = enrichSql.calls.find((c) => /UPDATE\s+universal_master_pins\s+ump[\s\S]*daily_save_velocity\s*=\s*NULL/i.test(c.sql));
    assert.ok(archCall, 'Confirmed 404/410 must tombstone already-cataloged rows via UPDATE (never ghost-insert uncataloged rows)');
    assert.equal(enrichSql.calls.some((c) => /INSERT\s+INTO\s+universal_master_pins[\s\S]*archived_404/i.test(c.sql)), false, 'S2-1: uncataloged 404/410 candidates must never mint ghost universal_master_pins rows');
    const archRows = JSON.parse(archCall.values[0]);
    assert.deepEqual(archRows.map((r) => [r.pin_id, r.meta_patch.is_deleted, r.meta_patch.deleted_status]), [
      ['500000000003', true, 'archived_404'],
      ['500000000004', true, 'deleted_410']
    ]);
    const pruneCall = enrichSql.calls.find((c) => /DELETE\s+FROM\s+candidate_graph_nodes/i.test(c.sql));
    assert.ok(pruneCall, 'S2-1: confirmed 404/410 candidates must prune dead edges from candidate_graph_nodes');
    assert.equal(enrichSql.calls.filter((c) => /UPDATE\s+candidate_graph_nodes/i.test(c.sql)).length, 0);

    // P2-07: 9 canonical tags across pin-intelligence-titles, analytics & folders-crossover-pins + limit:3 title fallback
    const tags25 = Array.from({ length: 25 }, (_, i) => `ceramic motif ${String(i + 1).padStart(3, '0')}`);
    const extracted = extractCanonicalAnnotations(tags25);
    assert.deepEqual([extracted.length, extracted[0], extracted[8]], [9, 'ceramic motif 001', 'ceramic motif 009']);
    const synthTitle = resolveCanonicalPinTitle({ title: '', visual_annotations: tags25 });
    assert.equal(synthTitle.split('•').map((s) => s.trim()).length, 3, 'Synthetic title fallback must keep limit: 3');

    const analyticsSummary = calculateKeywordIntelligenceSummary([
      { pin_id: '1', rank_position: 1, title: 'Decor 1', save_count: 100, visual_annotations: tags25 },
      { pin_id: '2', rank_position: 2, title: 'Decor 2', save_count: 120, visual_annotations: ['ceramic motif 009'] }
    ]);
    assert.equal(analyticsSummary.visual_annotations[0]?.tag, 'ceramic motif 009', 'analytics.mjs must extract tag #9');
    assert.equal(analyticsSummary.visual_annotations[0]?.count, 2);

    const { allPins } = buildNormalizedCatalogPins({
      folder: { id: 7, name: 'Decor' }, folderKeywords: [{ id: 1, keyword: 'decor' }], totalKeywords: 1,
      pinRows: [{ pin_id: '600000000001', keyword_id: 1, keyword_text: 'decor', rank_position: 1, title: 'Decor Pin', save_count: 100, visual_annotations: tags25 }],
      displacedRows: [], repinWindowRows: []
    });
    assert.equal(allPins[0]._canonical_tags.length, 9, 'folders-crossover-pins.mjs must extract up to 9 canonical tags');
  });

  it('5. locks InstaBox-free crawlers, P2-05 isolated finally teardown & P2-09 taxonomy-harvester PG_POOL_MAX', async () => {
    // P1-09 + P2-05: creator-profile-metrics.mjs --plan (no key -> 0 lease reqs; throwing closeSafeExternalFetch still runs sql.end)
    const crNoKey = await runScriptWithHooks('scripts/creator-profile-metrics.mjs', ['--plan', '--workspace-id=1']);
    assert.deepEqual([crNoKey.leaseReqs.length, crNoKey.closeCalled, crNoKey.sqlEnded], [0, 1, 1]);

    // Crawlers are 100% InstaBox-free: even with INSTABOX_API_KEY + INSTABOX_MACHINE_ID set, 0 lease requests are emitted
    const crWithKey = await runScriptWithHooks('scripts/creator-profile-metrics.mjs', ['--plan', '--workspace-id=1'], {
      INSTABOX_API_KEY: 'ib_test_key', INSTABOX_MACHINE_ID: 'mach_test_01'
    });
    assert.deepEqual(crWithKey.leaseReqs, [], 'Crawlers must be 100% InstaBox-free (0 activity-lease HTTP calls)');
    assert.deepEqual([crWithKey.closeCalled, crWithKey.sqlEnded], [1, 1]);

    // P2-05: domain-enrich.mjs --plan --mode=whois -> isolated finally runs both sql.end & closeSafeExternalFetch even when close throws
    const domTrace = await runScriptWithHooks('scripts/domain-enrich.mjs', ['--plan', '--mode=whois', '--workspace-id=1']);
    assert.ok(domTrace.closeCalled >= 1 && domTrace.sqlEnded >= 1);
    assert.deepEqual([...new Set(domTrace.events)].sort(), ['close_throw', 'sql_end'], 'domain-enrich isolated teardown must run both sql.end and closeSafeExternalFetch');

    // P2-09: taxonomy-harvester.mjs honors clamped PG_POOL_MAX (unset -> 1, 3 -> 3, 99 -> 4)
    const [taxDef, tax3, tax99] = await Promise.all([
      runScriptWithHooks('scripts/taxonomy-harvester.mjs', ['--stage0', '--mode=workspace_sync', '--workspace-id=1']),
      runScriptWithHooks('scripts/taxonomy-harvester.mjs', ['--stage0', '--mode=workspace_sync', '--workspace-id=1'], { PG_POOL_MAX: '3' }),
      runScriptWithHooks('scripts/taxonomy-harvester.mjs', ['--stage0', '--mode=workspace_sync', '--workspace-id=1'], { PG_POOL_MAX: '99' })
    ]);
    assert.deepEqual([taxDef.poolMax[0], tax3.poolMax[0], tax99.poolMax[0]], [1, 3, 4]);
  });

  it('6. locks P1-10 85-handle parity and P2-12/P2-13/P1-14 >= 10,000,001 both-endpoint ceiling suppression', async () => {
    // P1-10: 85 RESERVED_PINTEREST_HANDLES bound into SQL while SQL_BLOCKED_CREATOR_HANDLES stays 66
    assert.deepEqual([RESERVED_PINTEREST_HANDLES.size, SQL_BLOCKED_CREATOR_HANDLES.length], [85, 66]);
    const frag = buildValidCreatorHandleWhereSql(createMockSql());
    const boundArr = frag.values.find(Array.isArray);
    assert.equal(boundArr.length, 85);
    assert.deepEqual(boundArr, [...RESERVED_PINTEREST_HANDLES].sort());
    for (const h of RESERVED_PINTEREST_HANDLES) assert.equal(isValidCreatorHandle(h), false);
    for (const pfx of INVALID_CREATOR_HANDLE_PREFIXES) {
      assert.equal(isValidCreatorHandle(`${pfx}sample`), false);
      assert.ok(String(frag.values[0]).includes(pfx));
    }
    assert.equal(isValidCreatorHandle('studio.ceramic-1'), true);

    // P2-12: calculateDailyVelocity & computeFourPillarSyncVelocities suppress >= 10,000,001 on both endpoints (10,000,001 & 10,500,000)
    for (const [prevS, curS, prevR, curR] of [
      [10_000_001, 10_005_000, 10_000_001, 10_002_000],
      [9_999_000, 10_500_000, 9_999_000, 10_500_000],
      [10_500_000, 10_505_000, 10_500_000, 10_501_000]
    ]) {
      assert.equal(calculateDailyVelocity({
        currentSaves: curS, baselineSaves: prevS,
        currentRepins: curR, baselineRepins: prevR,
        currentDate: '2026-12-11', baselineDate: '2026-12-10', prevIsHydrated: true
      }), 0, `P2-12 calculateDailyVelocity must suppress save transition ${prevS}->${curS} to 0`);
      const velS = computeFourPillarSyncVelocities({
        nowDate: new Date('2026-12-11T12:00:00.000Z'), todayUtcStr: '2026-12-11',
        baselineSaves: prevS, baselineDate: '2026-12-10', baselineIsHydrated: true, baselineRepins: 20,
        newSaves: curS, hasExplicitScrapedSaves: true, newRepins: 25,
        cleanCreatedAtIso: '2026-01-01T00:00:00.000Z', targetRows: [], displacedRows: []
      });
      assert.deepEqual([velS.syncVelocityVal, velS.syncSavesDelta], [0, 0], `P2-12 must suppress saves ${prevS}->${curS}`);
    }

    // P2-13: four-pillar-sync-helpers suppresses >= 10,000,001 on both newRepins & baselineRepins (10,000,001 & 10,500,000)
    for (const [baseR, newR] of [[10_000_001, 10_000_500], [9_999_900, 10_500_000], [10_500_000, 10_500_900]]) {
      const vel = computeFourPillarSyncVelocities({
        nowDate: new Date('2026-12-11T12:00:00.000Z'), todayUtcStr: '2026-12-11',
        baselineSaves: 500, baselineDate: '2026-12-10', baselineIsHydrated: true, baselineRepins: baseR,
        newSaves: 550, hasExplicitScrapedSaves: true, newRepins: newR,
        cleanCreatedAtIso: '2026-01-01T00:00:00.000Z', targetRows: [], displacedRows: []
      });
      assert.deepEqual([vel.syncRepinVelocity, vel.syncRepinsDelta], [0, 0], `P2-13 must suppress repins ${baseR}->${newR}`);
    }

    // P1-14: folders-crossover-helpers defense-in-depth suppresses >= 10,000,001 while preserving Day-1 null (gains_5d/10d/15d retired)
    const safeNum = (v, fb = 0) => (v == null ? fb : Number(v));
    const gCeil = extractAuthenticRowGains({ save_count: 10_500_000, gains_3d: 90, gains_7d: 5000, delta_saves_24h: 400 }, safeNum);
    assert.deepEqual([gCeil.gains_3d, gCeil.gains_7d, gCeil.gains_24h, gCeil.gains_5d, gCeil.gains_10d, gCeil.gains_15d], [0, 0, 0, undefined, undefined, undefined]);
    const day1Pin = { _ws_anchor_date: '2026-12-11', save_count: 10_500_000, repin_count: 10_500_000, daily_save_velocity: 900, delta_saves_24h: 900, gains_7d: 5000 };
    applyFailClosedPinAnchoring(day1Pin, { rr: null, repinWindowDegraded: false, todayStr: '2026-12-11', safeNum });
    assert.deepEqual([day1Pin.daily_save_velocity, day1Pin.gains_7d], [null, null], 'Day-1 null must stay null even on 10M+ pin');
  });
});
